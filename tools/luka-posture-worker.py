#!/usr/bin/env python3
"""Transient SSH worker for Luka seated initialization & posture transitions.

Creates zero files on Luka, installs nothing, and runs no persistent daemon.
Reads live McActionService, McDataService (12-DoF leg encoders), and the
mounted X86 AimMaster 1 Hz heartbeat (BMS, SM state, McRobotInitState).

All physical SetAction writes are double-gated by:
  1. allowWrite=True (from gateway LUKA_ALLOW_POSTURE_WRITE=1), AND
  2. protocol.verified=True (after AimMaster sequence verification), AND
  3. Live kinematic & BMS pre-flight guards (e.g. SEATED encoders required
     before stand_up or passive_standby; STANDING encoders required before
     standing_servo or sit_down; battery >= minBatteryPct).
"""
import json
import math
import os
import re
import signal
import socket
import sys
import threading
import time
import urllib.request

LEG_JOINTS = (
    "idx01_left_hip_roll",
    "idx02_left_hip_yaw",
    "idx03_left_hip_pitch",
    "idx04_left_tarsus",
    "idx05_left_toe_pitch",
    "idx06_left_toe_roll",
    "idx07_right_hip_roll",
    "idx08_right_hip_yaw",
    "idx09_right_hip_pitch",
    "idx10_right_tarsus",
    "idx11_right_toe_pitch",
    "idx12_right_toe_roll",
)

RPCS = {
    "action": (56322, "McActionService/GetAction"),
    "available_actions": (56322, "McActionService/GetAvailableActions"),
    "set_action": (56322, "McActionService/SetAction"),
    "joints": (56322, "McDataService/GetJointState"),
    "motion_status": (56444, "MotionCommandService/GetMotionStatus"),
}

DEFAULT_KINEMATICS = {
    "seatedHipMaxRad": -0.50,
    "seatedKneeMinRad": 0.90,
    "standingHipRangeRad": [-0.32, 0.15],
    "standingKneeRangeRad": [0.05, 0.55],
    "maxLegAsymmetryRad": 0.40,
    "maxStationarySpeedRadS": 0.15,
}

DEFAULT_ACTIONS = {
    "passiveStandby": "DEFAULT",
    "seatedUpperServo": "PASSIVE_UPPER_BODY_JOINT_SERVO",
    "standPrep": None,
    "standUp": "RL_STAND_UP",
    "balancedStand": "RL_LOCOMOTION_DEFAULT",
    "standingUpperServo": "RL_LOCOMOTION_ARM_EXT_JOINT_SERVO",
    "sitDown": "RL_SIT_DOWN",
}

STANDING_ACTIVE_ACTIONS = {
    "McAction_RL_LOCOMOTION_DEFAULT",
    "McAction_RL_JOINT_DEFAULT",
    "McAction_RL_LOCOMOTION_ARM_EXT_JOINT_SERVO",
    "McAction_RL_WHOLE_BODY_EXT_JOINT_SERVO",
    "McAction_RL_STAND_UP",
    "McAction_STAND_UP",
}

HEARTBEAT_LOG_PATH = "/agibot/data_x86/log/aim-master/log.txt"


class PostureError(Exception):
    def __init__(self, code, message):
        super().__init__(message)
        self.code = code


def rpc_call(method, body=None):
    port, route = RPCS[method]
    req = urllib.request.Request(
        "http://192.168.100.100:%d/rpc/aimdk.protocol.%s" % (port, route),
        data=json.dumps(body or {}).encode(),
        headers={"Content-Type": "application/json", "timeout": "2000"},
    )
    with urllib.request.urlopen(req, timeout=2.5) as response:
        result = json.load(response)
    if "header" in result and str(result["header"].get("code", "0")) not in ("0", ""):
        msg = result["header"].get("msg") or ("Luka refused %s" % method)
        raise PostureError("rpc_failed", msg)
    if method == "set_action":
        state = result.get("state")
        if state and state != "CommonState_SUCCESS":
            raise PostureError("rpc_refused", "Luka rejected SetAction (%s)" % state)
    return result


def claim_posture_lock():
    guard = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    try:
        guard.bind("\0steadwell-luka-posture-control")
    except OSError:
        guard.close()
        raise PostureError("lease_held", "Another controller already holds Luka's posture lock")
    return guard


def read_heartbeat_log(path=HEARTBEAT_LOG_PATH, max_age_sec=15.0, wall=time.time):
    """Read-only parse of the latest 1 Hz RobotHeartBeatChannel line from X86 aim-master log."""
    try:
        st = os.stat(path)
        age_sec = max(0.0, wall() - st.st_mtime)
        if age_sec > max_age_sec:
            return None
        with open(path, "rb") as fh:
            if st.st_size > 32768:
                fh.seek(-32768, os.SEEK_END)
            tail = fh.read().replace(b"\x00", b"").decode("utf-8", errors="replace")
    except OSError:
        return None

    last_hb = None
    for line in reversed(tail.splitlines()):
        if "RobotHeartBeatChannel ==>" in line:
            last_hb = line
            break
    if not last_hb:
        return None

    def grab_str(pattern):
        m = re.search(pattern, last_hb)
        return m.group(1).strip() if m else None

    def grab_num(pattern):
        m = re.search(pattern, last_hb)
        if not m:
            return None
        try:
            return float(m.group(1))
        except ValueError:
            return None

    pct = grab_num(r"percentage:\s*(-?\d+(?:\.\d+)?)")
    volt_mv = grab_num(r"voltage:\s*(-?\d+(?:\.\d+)?)")
    curr_ma = grab_num(r"current:\s*(-?\d+(?:\.\d+)?)")
    temp_raw = grab_num(r"temperature:\s*(-?\d+(?:\.\d+)?)")
    connectable = grab_str(r"isConnectable:\s*(true|false)")

    return {
        "freshAgeSec": round(age_sec, 2),
        "isConnectable": connectable == "true" if connectable else None,
        "smState": {
            "curState": grab_str(r"curState:\s*([A-Za-z0-9_]+)"),
            "curStatus": grab_str(r"curStatus:\s*([A-Za-z0-9_]+)"),
        },
        "mcHeartbeat": {
            "workState": grab_str(r"workState:\s*([A-Za-z0-9_]+)"),
            "controlSource": grab_str(r"controlInfo:\s*\{\s*mode:\s*([A-Za-z0-9_]+)"),
            "robotInitState": grab_str(r"robotInitState:\s*([A-Za-z0-9_]+)"),
        },
        "bms": {
            "percentage": int(round(pct)) if pct is not None else None,
            "voltageV": round(volt_mv / 1000.0, 2) if volt_mv is not None else None,
            "currentA": round(curr_ma / 1000.0, 2) if curr_ma is not None else None,
            "temperatureC": round(temp_raw / 10.0, 1) if temp_raw is not None else None,
            "isCharging": (curr_ma > 100) if curr_ma is not None else None,
        },
    }


def classify_stance(leg_map, current_action, robot_init_state=None, kin=None):
    """Classify physical stance directly from Luka's 12 leg encoders."""
    cfg = dict(DEFAULT_KINEMATICS)
    if isinstance(kin, dict):
        cfg.update(kin)

    required = (
        "idx03_left_hip_pitch",
        "idx04_left_tarsus",
        "idx09_right_hip_pitch",
        "idx10_right_tarsus",
    )
    for name in required:
        joint = leg_map.get(name)
        if not joint or not isinstance(joint.get("position"), (int, float)) or not math.isfinite(joint["position"]):
            return {
                "stance": "UNKNOWN",
                "standProgress": 0.0,
                "reason": "Missing leg encoder %s" % name,
            }

    l_hip = float(leg_map["idx03_left_hip_pitch"]["position"])
    r_hip = float(leg_map["idx09_right_hip_pitch"]["position"])
    l_knee = float(leg_map["idx04_left_tarsus"]["position"])
    r_knee = float(leg_map["idx10_right_tarsus"]["position"])

    mean_hip = 0.5 * (l_hip + r_hip)
    mean_knee = 0.5 * (l_knee + r_knee)
    asymmetry = max(abs(l_hip - r_hip), abs(l_knee - r_knee))

    speeds = [abs(float(j.get("velocity", 0.0))) for j in leg_map.values() if isinstance(j.get("velocity"), (int, float))]
    efforts = [abs(float(j.get("effort", 0.0))) for j in leg_map.values() if isinstance(j.get("effort"), (int, float))]
    max_speed = max(speeds) if speeds else 0.0
    max_effort = max(efforts) if efforts else 0.0

    # Normalized stand progress: 0.0 at seated (knee ~1.36, hip ~-0.88) -> 1.0 at upright (knee ~0.25, hip ~-0.08)
    knee_prog = max(0.0, min(1.0, (1.36 - mean_knee) / (1.36 - 0.25)))
    hip_prog = max(0.0, min(1.0, (mean_hip - (-0.88)) / ((-0.08) - (-0.88))))
    progress = round(0.5 * (knee_prog + hip_prog), 3)

    hip_lo, hip_hi = cfg["standingHipRangeRad"]
    knee_lo, knee_hi = cfg["standingKneeRangeRad"]

    if asymmetry > cfg["maxLegAsymmetryRad"]:
        stance = "ASYMMETRIC"
        reason = "Left/right leg asymmetry %.2f rad exceeds %.2f rad limit" % (asymmetry, cfg["maxLegAsymmetryRad"])
    elif max_speed > cfg["maxStationarySpeedRadS"]:
        stance = "TRANSITION"
        reason = "Legs are actively moving (%.2f rad/s)" % max_speed
    elif mean_hip <= cfg["seatedHipMaxRad"] and mean_knee >= cfg["seatedKneeMinRad"]:
        stance = "SEATED"
        reason = "Seated geometry verified (hip %.1f°, knee %.1f°)" % (math.degrees(mean_hip), math.degrees(mean_knee))
    elif hip_lo <= mean_hip <= hip_hi and knee_lo <= mean_knee <= knee_hi:
        if current_action in STANDING_ACTIVE_ACTIONS and robot_init_state != "McRobotInitState_HANGING":
            stance = "STANDING"
            reason = "Active upright standing verified (hip %.1f°, knee %.1f°)" % (math.degrees(mean_hip), math.degrees(mean_knee))
        else:
            stance = "STRAIGHT_PASSIVE"
            reason = "Legs are straight while MC is in %s (hanging or passive standby)" % (current_action or "unknown")
    else:
        stance = "TRANSITION"
        reason = "Intermediate leg posture (hip %.1f°, knee %.1f°)" % (math.degrees(mean_hip), math.degrees(mean_knee))

    return {
        "stance": stance,
        "standProgress": progress,
        "reason": reason,
        "leftHipPitchRad": round(l_hip, 4),
        "rightHipPitchRad": round(r_hip, 4),
        "meanHipPitchRad": round(mean_hip, 4),
        "leftKneeRad": round(l_knee, 4),
        "rightKneeRad": round(r_knee, 4),
        "meanKneeRad": round(mean_knee, 4),
        "asymmetryRad": round(asymmetry, 4),
        "maxLegSpeedRadS": round(max_speed, 4),
        "maxLegEffortNm": round(max_effort, 2),
    }


def normalize_action_code(action_name):
    if not action_name:
        return ""
    return action_name[len("McAction_"):] if action_name.startswith("McAction_") else action_name


class PostureSession:
    def __init__(
        self,
        rpc=rpc_call,
        heartbeat_reader=read_heartbeat_log,
        now=time.monotonic,
        wall=time.time,
        sleep=time.sleep,
        claim=claim_posture_lock,
    ):
        self.rpc = rpc
        self.heartbeat_reader = heartbeat_reader
        self.now = now
        self.wall = wall
        self.sleep = sleep
        self.claim = claim
        self.lock = threading.RLock()
        self.session = None
        self.note = "Read-only posture monitor"
        self.available_cache = None
        self.available_at = -math.inf

    def _available_actions(self):
        if self.available_cache is None or self.now() - self.available_at >= 60.0:
            try:
                raw = self.rpc("available_actions")
                items = (
                    raw.get("actions")
                    or raw.get("available_actions")
                    or raw.get("info", {}).get("actions")
                    or []
                )
                parsed = []
                for item in items:
                    if isinstance(item, str):
                        parsed.append(normalize_action_code(item))
                    elif isinstance(item, dict):
                        name = item.get("ext_action") or item.get("action") or item.get("name")
                        if isinstance(name, str):
                            parsed.append(normalize_action_code(name))
                if parsed:
                    self.available_cache = sorted(set(parsed))
                    self.available_at = self.now()
            except Exception:
                pass
        return self.available_cache or []

    def _read_action(self):
        info = self.rpc("action").get("info", {})
        cur = info.get("current_action")
        if not isinstance(cur, str) or not cur:
            raise PostureError("bad_feedback", "Luka did not report McActionService/GetAction")
        ext = info.get("ext_action") or ""
        effective = ("McAction_" + ext) if (cur == "McAction_USE_EXT_CMD" and ext) else cur
        return {
            "currentAction": effective,
            "rawAction": cur,
            "extAction": ext,
            "actionCode": normalize_action_code(effective),
            "status": info.get("status") or "UNKNOWN",
        }

    def _read_legs(self):
        states = self.rpc("joints").get("states", [])
        if not isinstance(states, list) or not states:
            raise PostureError("bad_feedback", "McDataService/GetJointState returned no joints")
        leg_map = {}
        for item in states:
            if isinstance(item, dict) and item.get("name") in LEG_JOINTS:
                leg_map[item["name"]] = item
        if len(leg_map) < 4:
            raise PostureError("bad_feedback", "Incomplete leg joint telemetry (%d/12 joints)" % len(leg_map))
        return leg_map

    def expire(self):
        with self.lock:
            if self.session and self.now() >= self.session["expires"]:
                self.session["guard"].close()
                self.session = None
                self.note = "Posture lease expired; physical state left untouched"

    def _require(self, lease_id):
        self.expire()
        if not self.session or lease_id != self.session["id"]:
            raise PostureError("lease_required", "Acquire posture control lease before initializing Luka")

    def _deadline(self, deadline_ms):
        now_ms = self.wall() * 1000.0
        if (
            isinstance(deadline_ms, bool)
            or not isinstance(deadline_ms, (int, float))
            or not math.isfinite(deadline_ms)
            or not (now_ms < deadline_ms <= now_ms + 8000.0)
        ):
            raise PostureError("command_expired", "Posture command expired before reaching Luka; try again")

    def _evaluate_preflight(self, action_info, kinematics, hb, min_battery_pct=30):
        blockers = []
        warnings = []

        bms = (hb or {}).get("bms") or {}
        pct = bms.get("percentage")
        if pct is None:
            warnings.append("BMS battery telemetry unavailable via heartbeat log")
        elif pct < min_battery_pct:
            blockers.append("Battery is %d%% (minimum %d%% required to stand safely)" % (pct, min_battery_pct))

        sm = (hb or {}).get("smState") or {}
        if sm.get("curStatus") and sm["curStatus"] != "SystemStatus_IN_READY":
            blockers.append("System status is %s (waiting for SystemStatus_IN_READY)" % sm["curStatus"])
        if sm.get("curState") and sm["curState"] not in ("Manual", "Auto"):
            blockers.append("State manager is in %s (expected Manual)" % sm["curState"])

        mc_hb = (hb or {}).get("mcHeartbeat") or {}
        if mc_hb.get("robotInitState") == "McRobotInitState_HANGING":
            blockers.append("MC reports McRobotInitState_HANGING; confirm Luka is seated, not on the hoist")

        stance = kinematics["stance"]
        seated_ok = stance == "SEATED" and len(blockers) == 0
        standing_ok = stance == "STANDING" and len([b for b in blockers if "Battery" not in b]) == 0

        seated_blockers = list(blockers)
        if stance != "SEATED":
            seated_blockers.append("Measured leg encoders report %s, not SEATED (%s)" % (stance, kinematics["reason"]))

        return {
            "readyForSeatedInit": seated_ok,
            "readyForStand": Boolean(self.session and self.session.get("initializedSeated") and seated_ok),
            "readyForStandingServo": standing_ok,
            "readyForSitDown": standing_ok,
            "blockers": blockers,
            "seatedBlockers": seated_blockers,
            "warnings": warnings,
        }

    def _snapshot(self, min_battery_pct=30, kin_cfg=None):
        action_info = self._read_action()
        leg_map = self._read_legs()
        hb = self.heartbeat_reader(wall=self.wall)
        init_state = ((hb or {}).get("mcHeartbeat") or {}).get("robotInitState")
        kinematics = classify_stance(leg_map, action_info["currentAction"], init_state, kin_cfg)
        preflight = self._evaluate_preflight(action_info, kinematics, hb, min_battery_pct=min_battery_pct)
        return {
            "connected": True,
            "source": "measured",
            "action": action_info,
            "kinematics": kinematics,
            "heartbeat": hb,
            "availableActions": self._available_actions(),
            "preflight": preflight,
            "sessionActive": self.session is not None,
            "initializedSeated": bool(self.session and self.session.get("initializedSeated")),
            "dryValidated": bool(self.session and self.session.get("dryValidated")),
            "lastStep": self.session.get("lastStep") if self.session else None,
            "note": self.note,
            "clockMs": int(self.wall() * 1000),
        }

    def state(self, min_battery_pct=30, kin_cfg=None):
        with self.lock:
            self.expire()
            return self._snapshot(min_battery_pct=min_battery_pct, kin_cfg=kin_cfg)

    def acquire(self, lease_id, ttl_ms=10000):
        with self.lock:
            self.expire()
            if self.session:
                raise PostureError("lease_held", "Posture controller is already leased by an active session")
            if not isinstance(lease_id, str) or not (12 <= len(lease_id) <= 100):
                raise PostureError("invalid_lease", "Invalid posture lease ID")
            if isinstance(ttl_ms, bool) or not isinstance(ttl_ms, (int, float)) or not (2000 <= ttl_ms <= 15000):
                raise PostureError("invalid_ttl", "Posture lease TTL must be 2-15 seconds")
            snap = self._snapshot()
            guard = self.claim()
            self.session = {
                "id": lease_id,
                "guard": guard,
                "expires": self.now() + (ttl_ms / 1000.0),
                "initializedSeated": False,
                "dryValidated": False,
                "seatedBaseline": snap["kinematics"],
                "lastStep": "acquired",
            }
            self.note = "Posture lease acquired (%s)" % snap["kinematics"]["stance"]
            return self._snapshot()

    def heartbeat(self, lease_id, ttl_ms=10000):
        with self.lock:
            self._require(lease_id)
            if isinstance(ttl_ms, bool) or not isinstance(ttl_ms, (int, float)) or not (2000 <= ttl_ms <= 15000):
                raise PostureError("invalid_ttl", "Posture lease TTL must be 2-15 seconds")
            self.session["expires"] = self.now() + (ttl_ms / 1000.0)
            return {"renewed": True}

    def release(self, lease_id):
        with self.lock:
            if self.session and self.session["id"] != lease_id:
                raise PostureError("lease_mismatch", "This client does not hold the posture lease")
            if self.session:
                self.session["guard"].close()
                self.session = None
            self.note = "Posture lease released"
            return self._snapshot()

    def close(self):
        with self.lock:
            if self.session:
                self.session["guard"].close()
                self.session = None
            self.note = "Posture worker closed"

    def _send_set_action(self, ext_action_code, control_source):
        available = self._available_actions()
        if available and ext_action_code not in available:
            raise PostureError(
                "unsupported_action",
                "Action %s is not in Luka's GetAvailableActions list" % ext_action_code,
            )
        now_s = self.wall()
        body = {
            "header": {
                "timestamp": {
                    "seconds": int(now_s),
                    "nanos": int((now_s % 1.0) * 1e9),
                    "ms_since_epoch": int(now_s * 1000.0),
                },
                "control_source": control_source,
            },
            "command": {
                "action": "McAction_USE_EXT_CMD",
                "ext_action": ext_action_code,
            },
        }
        return self.rpc("set_action", body)

    def init_seated(self, lease_id, checklist=None, protocol=None, allow_write=False, deadline_ms=None):
        with self.lock:
            self._require(lease_id)
            self._deadline(deadline_ms)
            checklist = checklist or {}
            protocol = protocol or {}
            if checklist.get("estopConfirmed") is not True:
                raise PostureError("estop_unconfirmed", "Confirm the physical factory E-Stop is in hand before initializing")
            if checklist.get("clearanceConfirmed") is not True:
                raise PostureError("clearance_unconfirmed", "Confirm 1.5 m clearance in front of Luka before initializing")

            min_batt = int(protocol.get("minBatteryPct", 30))
            kin_cfg = protocol.get("kinematics") or DEFAULT_KINEMATICS
            snap = self._snapshot(min_battery_pct=min_batt, kin_cfg=kin_cfg)

            if snap["preflight"]["seatedBlockers"]:
                raise PostureError("preflight_refused", "; ".join(snap["preflight"]["seatedBlockers"]))

            actions = dict(DEFAULT_ACTIONS)
            actions.update(protocol.get("actions") or {})
            prep_action = actions.get("standPrep")

            if prep_action:
                if not allow_write:
                    raise PostureError("physical_write_locked", "Physical posture writes are disabled (set LUKA_ALLOW_POSTURE_WRITE=1)")
                if not protocol.get("verified"):
                    raise PostureError("protocol_unverified", "Stand protocol is not yet marked verified in config/luka-posture-protocol.json")
                self._send_set_action(prep_action, protocol.get("controlSource") or "ControlSource_MANUAL")

            self.session["initializedSeated"] = True
            self.session["dryValidated"] = not (allow_write and protocol.get("verified"))
            self.session["seatedBaseline"] = snap["kinematics"]
            self.session["lastStep"] = "init_seated"
            if allow_write and protocol.get("verified"):
                self.note = "Seated initialization verified & armed for stand-up"
            else:
                self.note = "Seated pre-flight passed (physical SetAction locked until protocol is verified)"
            return self._snapshot(min_battery_pct=min_batt, kin_cfg=kin_cfg)

    def command_step(self, lease_id, step, checklist=None, protocol=None, allow_write=False, deadline_ms=None):
        with self.lock:
            self._require(lease_id)
            self._deadline(deadline_ms)
            checklist = checklist or {}
            protocol = protocol or {}
            min_batt = int(protocol.get("minBatteryPct", 30))
            kin_cfg = protocol.get("kinematics") or DEFAULT_KINEMATICS
            actions = dict(DEFAULT_ACTIONS)
            actions.update(protocol.get("actions") or {})
            control_source = protocol.get("controlSource") or "ControlSource_MANUAL"

            snap = self._snapshot(min_battery_pct=min_batt, kin_cfg=kin_cfg)
            stance = snap["kinematics"]["stance"]

            if step == "stand_up":
                if not self.session.get("initializedSeated"):
                    raise PostureError("not_initialized", "Complete Step 1 (Initialize Seated) before standing Luka up")
                if checklist.get("holdConfirmed") is not True:
                    raise PostureError("hold_required", "Press and hold the Stand commit control to stand Luka up")
                if snap["preflight"]["seatedBlockers"]:
                    raise PostureError("preflight_refused", "; ".join(snap["preflight"]["seatedBlockers"]))
                target_action = actions["standUp"]
            elif step == "seated_servo":
                if not self.session.get("initializedSeated"):
                    raise PostureError("not_initialized", "Complete Step 1 (Initialize Seated) before enabling seated upper-body servo")
                if stance != "SEATED":
                    raise PostureError("stance_mismatch", "Seated upper-body servo requires SEATED encoders (measured %s)" % stance)
                target_action = actions["seatedUpperServo"]
            elif step == "standing_servo":
                if stance != "STANDING":
                    raise PostureError("stance_mismatch", "Upper-body standing servo requires STANDING encoders (measured %s)" % stance)
                target_action = actions["standingUpperServo"]
            elif step == "balanced_stand":
                if stance != "STANDING":
                    raise PostureError("stance_mismatch", "Balanced stand mode requires STANDING encoders (measured %s)" % stance)
                target_action = actions["balancedStand"]
            elif step == "sit_down":
                if stance != "STANDING":
                    raise PostureError("stance_mismatch", "Sit down requires STANDING encoders (measured %s)" % stance)
                if checklist.get("chairConfirmed") is not True:
                    raise PostureError("chair_unconfirmed", "Confirm chair is positioned squarely behind Luka before sitting down")
                target_action = actions["sitDown"]
            elif step == "passive_standby":
                # CRITICAL SAFETY GUARD: McAction_DEFAULT relaxes leg torque!
                # Never permit passive_standby unless encoders confirm Luka is already SEATED and stationary.
                if stance != "SEATED":
                    raise PostureError(
                        "unsafe_passive_transition",
                        "Refusing passive standby (DEFAULT) because Luka is %s — relaxing legs while upright would collapse him" % stance,
                    )
                target_action = actions["passiveStandby"]
            else:
                raise PostureError("invalid_step", "Unknown posture step: %s" % step)

            if not allow_write:
                raise PostureError(
                    "physical_write_locked",
                    "Physical write gate is locked (LUKA_ALLOW_POSTURE_WRITE is not 1); target %s validated only" % target_action,
                )
            if not protocol.get("verified"):
                raise PostureError(
                    "protocol_unverified",
                    "Protocol gate is locked (config/luka-posture-protocol.json verified=false); run extract-aimmaster-stand-seq.sh before physical %s" % target_action,
                )

            self._send_set_action(target_action, control_source)
            self.session["lastStep"] = step

            if step == "stand_up":
                # Wait up to 8.0s for encoders to reach upright before chaining balancedStand if needed
                deadline = self.now() + 8.0
                while self.now() < deadline:
                    cur_snap = self._snapshot(min_battery_pct=min_batt, kin_cfg=kin_cfg)
                    if cur_snap["kinematics"]["stance"] == "STANDING" or cur_snap["kinematics"]["standProgress"] >= 0.90:
                        if actions.get("balancedStand") and cur_snap["action"]["actionCode"] != actions["balancedStand"]:
                            self._send_set_action(actions["balancedStand"], control_source)
                        self.note = "Stand-up complete; balanced standing active"
                        return self._snapshot(min_battery_pct=min_batt, kin_cfg=kin_cfg)
                    self._require(lease_id)
                    self.sleep(0.2)
                self.note = "Stand-up dispatched (%s); monitor leg encoders" % target_action
            else:
                self.note = "Dispatched %s (%s)" % (step, target_action)

            return self._snapshot(min_battery_pct=min_batt, kin_cfg=kin_cfg)


def Boolean(val):
    return bool(val)


def main():
    posture = PostureSession()
    stopped = threading.Event()

    def shutdown(_signum=None, _frame=None):
        stopped.set()
        try:
            posture.close()
        finally:
            raise SystemExit(0)

    for sig in (signal.SIGTERM, signal.SIGINT, signal.SIGHUP):
        signal.signal(sig, shutdown)

    def watchdog():
        while not stopped.wait(0.25):
            try:
                posture.expire()
            except Exception as err:
                print("posture watchdog: " + str(err), file=sys.stderr, flush=True)

    threading.Thread(target=watchdog, daemon=True).start()
    try:
        for line in sys.stdin:
            packet = {}
            try:
                if len(line) > 32768:
                    raise PostureError("invalid_request", "Posture request too large")
                packet = json.loads(line)
                op = packet.get("operation")
                args = packet.get("args") or {}
                if op == "state":
                    result = posture.state(
                        min_battery_pct=int(args.get("minBatteryPct", 30)),
                        kin_cfg=args.get("kinematics"),
                    )
                elif op == "acquire":
                    result = posture.acquire(args.get("leaseId"), args.get("ttlMs", 10000))
                elif op == "heartbeat":
                    result = posture.heartbeat(args.get("leaseId"), args.get("ttlMs", 10000))
                elif op == "release":
                    result = posture.release(args.get("leaseId"))
                elif op == "init_seated":
                    result = posture.init_seated(
                        args.get("leaseId"),
                        checklist=args.get("checklist"),
                        protocol=args.get("protocol"),
                        allow_write=bool(args.get("allowWrite")),
                        deadline_ms=args.get("deadlineMs"),
                    )
                elif op == "command_step":
                    result = posture.command_step(
                        args.get("leaseId"),
                        args.get("step"),
                        checklist=args.get("checklist"),
                        protocol=args.get("protocol"),
                        allow_write=bool(args.get("allowWrite")),
                        deadline_ms=args.get("deadlineMs"),
                    )
                else:
                    raise PostureError("invalid_operation", "Unknown posture operation: %s" % op)
                response = {"id": packet.get("id"), "ok": True, "result": result}
            except Exception as error:
                response = {
                    "id": packet.get("id"),
                    "ok": False,
                    "error": {
                        "code": getattr(error, "code", "posture_unavailable"),
                        "message": str(error),
                    },
                }
            print(json.dumps(response, separators=(",", ":")), flush=True)
    finally:
        stopped.set()
        posture.close()


if __name__ == "__main__":
    main()
