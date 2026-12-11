#!/usr/bin/env python3
"""Unit tests for tools/luka-posture-worker.py."""
import importlib.util
import os
import tempfile
import unittest
from pathlib import Path

WORKER_PATH = Path(__file__).resolve().parent / "luka-posture-worker.py"
spec = importlib.util.spec_from_file_location("luka_posture_worker", WORKER_PATH)
worker = importlib.util.module_from_spec(spec)
spec.loader.exec_module(worker)


class DummyGuard:
    def __init__(self):
        self.closed = False

    def close(self):
        self.closed = True


def make_legs(hip_l=-0.876, hip_r=-0.892, knee_l=1.456, knee_r=1.285, vel=0.004):
    """Defaults are actual measured Luka seated angles from 2026-12-08 20:19:44."""
    return [
        {"name": "idx01_left_hip_roll", "position": 0.023, "velocity": vel, "effort": 0.1},
        {"name": "idx02_left_hip_yaw", "position": 0.387, "velocity": vel, "effort": 0.1},
        {"name": "idx03_left_hip_pitch", "position": hip_l, "velocity": vel, "effort": 0.2},
        {"name": "idx04_left_tarsus", "position": knee_l, "velocity": vel, "effort": -0.2},
        {"name": "idx05_left_toe_pitch", "position": 0.131, "velocity": vel, "effort": 0.1},
        {"name": "idx06_left_toe_roll", "position": -0.440, "velocity": vel, "effort": 0.1},
        {"name": "idx07_right_hip_roll", "position": 0.123, "velocity": vel, "effort": -0.1},
        {"name": "idx08_right_hip_yaw", "position": -0.334, "velocity": vel, "effort": 0.1},
        {"name": "idx09_right_hip_pitch", "position": hip_r, "velocity": vel, "effort": -0.2},
        {"name": "idx10_right_tarsus", "position": knee_r, "velocity": vel, "effort": 0.2},
        {"name": "idx11_right_toe_pitch", "position": -0.025, "velocity": vel, "effort": -0.4},
        {"name": "idx12_right_toe_roll", "position": 0.102, "velocity": vel, "effort": 0.1},
    ]


SAMPLE_HEARTBEAT_LINE = (
    "mqtt: receiver: RobotHeartBeatChannel ==> {robotInfo: {sn: A210041BA00716}, "
    "batteryState: {voltage: 46490, current: -4204, capacity: 5140, temperature: 311, percentage: 58, power: 206698}, "
    "robotState: {connectableState: {isConnectable: true}}, "
    "smState: {curState: Manual, curStatus: SystemStatus_IN_READY}, "
    "mcState: {workState: McWorkState_ENABLED, actionInfo: {status: McActionStatus_RUNNING}, "
    "controlInfo: {mode: ControlSource_SAFE}, robotInitState: McRobotInitState_SITTING}}\n"
)


class PostureWorkerTests(unittest.TestCase):
    def setUp(self):
        self.mono = 100.0
        self.wall = 1796779825.0
        self.current_action = "McAction_DEFAULT"
        self.ext_action = ""
        self.legs = make_legs()
        self.pct = 58
        self.init_state = "McRobotInitState_SITTING"
        self.sm_status = "SystemStatus_IN_READY"
        self.sent_actions = []
        self.stand_auto_converge = True

        def fake_rpc(method, body=None):
            if method == "available_actions":
                return {
                    "actions": [
                        "DEFAULT",
                        "PASSIVE_UPPER_BODY_JOINT_SERVO",
                        "RL_STAND_UP",
                        "RL_LOCOMOTION_DEFAULT",
                        "RL_LOCOMOTION_ARM_EXT_JOINT_SERVO",
                        "RL_SIT_DOWN",
                    ]
                }
            if method == "action":
                return {
                    "header": {"code": "0"},
                    "info": {
                        "current_action": self.current_action,
                        "ext_action": self.ext_action,
                        "status": "McActionStatus_RUNNING",
                    },
                }
            if method == "joints":
                return {"header": {"code": "0"}, "states": self.legs}
            if method == "set_action":
                ext = body["command"]["ext_action"]
                src = body["header"]["control_source"]
                self.sent_actions.append((ext, src))
                self.current_action = "McAction_" + ext
                self.ext_action = ext
                if ext == "RL_STAND_UP" and self.stand_auto_converge:
                    # Simulate encoders rising to upright on stand_up
                    self.legs = make_legs(hip_l=-0.084, hip_r=-0.085, knee_l=0.253, knee_r=0.255)
                elif ext == "RL_SIT_DOWN":
                    self.legs = make_legs()
                return {"header": {"code": "0"}, "state": "CommonState_SUCCESS"}
            raise AssertionError("Unexpected RPC " + method)

        def fake_hb(wall=None):
            return {
                "freshAgeSec": 0.4,
                "isConnectable": True,
                "smState": {"curState": "Manual", "curStatus": self.sm_status},
                "mcHeartbeat": {
                    "workState": "McWorkState_ENABLED",
                    "controlSource": "ControlSource_SAFE",
                    "robotInitState": self.init_state,
                },
                "bms": {
                    "percentage": self.pct,
                    "voltageV": 48.2,
                    "currentA": -4.1,
                    "temperatureC": 31.1,
                    "isCharging": False,
                },
            }

        self.session = worker.PostureSession(
            rpc=fake_rpc,
            heartbeat_reader=fake_hb,
            now=lambda: self.mono,
            wall=lambda: self.wall,
            sleep=lambda dt: setattr(self, "mono", self.mono + dt),
            claim=lambda: DummyGuard(),
        )

    def test_parses_real_aim_master_heartbeat_line(self):
        with tempfile.NamedTemporaryFile("wb", delete=False) as tf:
            tf.write(b"\x00\x00noise line\n" + SAMPLE_HEARTBEAT_LINE.encode("utf-8"))
            path = tf.name
        try:
            now_wall = os.stat(path).st_mtime + 0.5
            parsed = worker.read_heartbeat_log(path=path, wall=lambda: now_wall)
            self.assertIsNotNone(parsed)
            self.assertTrue(parsed["isConnectable"])
            self.assertEqual(parsed["smState"]["curState"], "Manual")
            self.assertEqual(parsed["smState"]["curStatus"], "SystemStatus_IN_READY")
            self.assertEqual(parsed["mcHeartbeat"]["robotInitState"], "McRobotInitState_SITTING")
            self.assertEqual(parsed["bms"]["percentage"], 58)
            self.assertAlmostEqual(parsed["bms"]["voltageV"], 46.49, places=2)
            self.assertAlmostEqual(parsed["bms"]["currentA"], -4.20, places=2)
        finally:
            os.unlink(path)

    def test_classifies_seated_vs_standing_vs_hanging_passive(self):
        snap = self.session.state()
        self.assertEqual(snap["kinematics"]["stance"], "SEATED")
        self.assertLess(snap["kinematics"]["standProgress"], 0.15)
        self.assertTrue(snap["preflight"]["readyForSeatedInit"])

        # Straight legs in McAction_DEFAULT -> STRAIGHT_PASSIVE (not balanced standing!)
        self.legs = make_legs(hip_l=-0.084, hip_r=-0.084, knee_l=0.253, knee_r=0.253)
        snap_passive = self.session.state()
        self.assertEqual(snap_passive["kinematics"]["stance"], "STRAIGHT_PASSIVE")
        self.assertFalse(snap_passive["preflight"]["readyForSeatedInit"])
        self.assertFalse(snap_passive["preflight"]["readyForSitDown"])

        # Straight legs in RL_LOCOMOTION_DEFAULT -> STANDING
        self.current_action = "McAction_RL_LOCOMOTION_DEFAULT"
        snap_stand = self.session.state()
        self.assertEqual(snap_stand["kinematics"]["stance"], "STANDING")
        self.assertGreater(snap_stand["kinematics"]["standProgress"], 0.90)
        self.assertTrue(snap_stand["preflight"]["readyForSitDown"])

    def test_blocks_low_battery_and_hanging_init_state(self):
        self.pct = 25
        lease_id = "lease-low-batt-12345"
        self.session.acquire(lease_id, 10000)
        with self.assertRaises(worker.PostureError) as ctx:
            self.session.init_seated(
                lease_id,
                checklist={"estopConfirmed": True, "clearanceConfirmed": True},
                protocol={"minBatteryPct": 30},
                deadline_ms=self.wall * 1000 + 3000,
            )
        self.assertEqual(ctx.exception.code, "preflight_refused")
        self.assertIn("Battery is 25%", str(ctx.exception))

        self.pct = 65
        self.init_state = "McRobotInitState_HANGING"
        with self.assertRaises(worker.PostureError) as ctx2:
            self.session.init_seated(
                lease_id,
                checklist={"estopConfirmed": True, "clearanceConfirmed": True},
                protocol={"minBatteryPct": 30},
                deadline_ms=self.wall * 1000 + 3000,
            )
        self.assertEqual(ctx2.exception.code, "preflight_refused")
        self.assertIn("McRobotInitState_HANGING", str(ctx2.exception))

    def test_double_gates_physical_writes_until_verified(self):
        lease_id = "lease-gate-check-1234"
        self.session.acquire(lease_id, 10000)
        dl = self.wall * 1000 + 3000

        # Step 1 (init_seated without standPrep) succeeds in read-only pre-flight validation
        res = self.session.init_seated(
            lease_id,
            checklist={"estopConfirmed": True, "clearanceConfirmed": True},
            protocol={"verified": False},
            allow_write=False,
            deadline_ms=dl,
        )
        self.assertTrue(res["initializedSeated"])
        self.assertTrue(res["dryValidated"])

        # Step 2 (stand_up) refuses if allow_write is False
        with self.assertRaises(worker.PostureError) as ctx1:
            self.session.command_step(
                lease_id,
                "stand_up",
                checklist={"holdConfirmed": True},
                protocol={"verified": True},
                allow_write=False,
                deadline_ms=dl,
            )
        self.assertEqual(ctx1.exception.code, "physical_write_locked")
        self.assertEqual(self.sent_actions, [])

        # Step 2 (stand_up) refuses if protocol.verified is False even when allow_write is True
        with self.assertRaises(worker.PostureError) as ctx2:
            self.session.command_step(
                lease_id,
                "stand_up",
                checklist={"holdConfirmed": True},
                protocol={"verified": False},
                allow_write=True,
                deadline_ms=dl,
            )
        self.assertEqual(ctx2.exception.code, "protocol_unverified")
        self.assertEqual(self.sent_actions, [])

    def test_never_relaxes_to_passive_standby_while_standing(self):
        lease_id = "lease-anti-collapse-1"
        self.current_action = "McAction_RL_LOCOMOTION_DEFAULT"
        self.legs = make_legs(hip_l=-0.084, hip_r=-0.084, knee_l=0.253, knee_r=0.253)
        self.session.acquire(lease_id, 10000)
        with self.assertRaises(worker.PostureError) as ctx:
            self.session.command_step(
                lease_id,
                "passive_standby",
                protocol={"verified": True},
                allow_write=True,
                deadline_ms=self.wall * 1000 + 3000,
            )
        self.assertEqual(ctx.exception.code, "unsafe_passive_transition")
        self.assertEqual(self.sent_actions, [])

    def test_full_verified_seated_to_stand_servo_and_sit_lifecycle(self):
        lease_id = "lease-full-cycle-1234"
        proto = {"verified": True, "controlSource": "ControlSource_MANUAL", "minBatteryPct": 30}
        dl = self.wall * 1000 + 4000

        self.session.acquire(lease_id, 10000)
        self.session.init_seated(
            lease_id,
            checklist={"estopConfirmed": True, "clearanceConfirmed": True},
            protocol=proto,
            allow_write=True,
            deadline_ms=dl,
        )

        stood = self.session.command_step(
            lease_id,
            "stand_up",
            checklist={"holdConfirmed": True},
            protocol=proto,
            allow_write=True,
            deadline_ms=dl,
        )
        self.assertEqual(stood["kinematics"]["stance"], "STANDING")
        self.assertEqual(stood["action"]["actionCode"], "RL_LOCOMOTION_DEFAULT")
        self.assertEqual(
            self.sent_actions[:2],
            [("RL_STAND_UP", "ControlSource_MANUAL"), ("RL_LOCOMOTION_DEFAULT", "ControlSource_MANUAL")],
        )

        servo = self.session.command_step(
            lease_id,
            "standing_servo",
            protocol=proto,
            allow_write=True,
            deadline_ms=dl,
        )
        self.assertEqual(servo["action"]["actionCode"], "RL_LOCOMOTION_ARM_EXT_JOINT_SERVO")

        sat = self.session.command_step(
            lease_id,
            "sit_down",
            checklist={"chairConfirmed": True},
            protocol=proto,
            allow_write=True,
            deadline_ms=dl,
        )
        self.assertEqual(sat["kinematics"]["stance"], "SEATED")

        passive = self.session.command_step(
            lease_id,
            "passive_standby",
            protocol=proto,
            allow_write=True,
            deadline_ms=dl,
        )
        self.assertEqual(passive["action"]["actionCode"], "DEFAULT")


if __name__ == "__main__":
    unittest.main()
