#!/bin/sh
# extract-aimmaster-stand-seq.sh — 100% read-only extractor for Luka's AimMaster
# seated-initialization -> stand-up -> sit-down protocol & historical transition trace.
#
# Reads ONLY:
#   1) Installed AimDK protos & mc examples under /agibot/dev/AimDK/ (never executes anything, never opens password.md)
#   2) Active HTTP RPC services & MQTT topics used by rc / mc / aim-master
#   3) Historical transition lines in /agibot/data_x86/log/{mc,rc,aim-master} from prior successful stand-ups
#
# Run while MacBook Wi-Fi is connected to `Robot-...` (192.168.88.88).
# Output saved to /tmp/luka-stand-protocol.txt

set -u

OUT="${1:-/tmp/luka-stand-protocol.txt}"
KEY="${LUKA_SSH_KEY:-$HOME/.ssh/lukakey}"
USER_NAME="${LUKA_USER:-agi}"
ORIN_IP="${LUKA_ORIN_IP:-192.168.88.88}"

if ! ping -c 1 -W 600 "$ORIN_IP" >/dev/null 2>&1; then
  GW=$(route -n get default 2>/dev/null | awk '/gateway:/{print $2}')
  if [ -n "$GW" ] && ping -c 1 -W 600 "$GW" >/dev/null 2>&1; then
    ORIN_IP="$GW"
  else
    echo "ERROR: Orin ($ORIN_IP) unreachable. Connect MacBook Wi-Fi to Robot-... first."
    exit 1
  fi
fi

: > "$OUT"
echo "=== Luka Read-Only Seated-Init & Stand-Up Protocol Extraction ===" | tee -a "$OUT"
echo "Timestamp: $(date -u '+%Y-%m-%dT%H:%M:%SZ') | Target: $USER_NAME@$ORIN_IP" | tee -a "$OUT"

REMOTE_SCRIPT='
set -u

echo ""
echo "=== 1. INSTALLED AIMDK SDK MC / RC / SM PROTOS ==="
SDK_DIR=$(ls -d /agibot/dev/AimDK/agibot_a2_aimdk* 2>/dev/null | sort -r | head -n 1)
echo "SDK_DIR=${SDK_DIR:-NONE}"
if [ -n "${SDK_DIR:-}" ]; then
  find "$SDK_DIR/protocol/protobuf" -type f \( -ipath "*/mc/*" -o -ipath "*/rc/*" -o -ipath "*/sm/*" -o -ipath "*control_source*" \) ! -iname "password.md" 2>/dev/null | sort
  echo ""
  echo "--- Key MC / SM / RC proto definitions ---"
  for p in $(find "$SDK_DIR/protocol/protobuf" -type f \( -ipath "*/mc/*action*" -o -ipath "*/mc/*init*" -o -ipath "*/mc/*service*" -o -ipath "*/mc/*state*" -o -ipath "*/mc/*source*" -o -ipath "*/mc/*loco*" -o -ipath "*/sm/*" -o -ipath "*/rc/*" \) ! -iname "password.md" 2>/dev/null | sort); do
    echo ">>> PROTO: $p"
    cat "$p" 2>/dev/null | head -n 220
  done

  echo ""
  echo "=== 2. INSTALLED AIMDK EXAMPLES (mc / sm / motion_player) ==="
  find "$SDK_DIR/examples" -maxdepth 3 -type f ! -iname "password.md" 2>/dev/null | sort
  for ex in $(find "$SDK_DIR/examples" -maxdepth 3 -type f \( -ipath "*/mc/*" -o -ipath "*/sm/*" \) \( -name "*.py" -o -name "*.sh" \) ! -iname "password.md" 2>/dev/null | sort); do
    echo ">>> EXAMPLE: $ex"
    cat "$ex" 2>/dev/null | head -n 140
  done
fi

echo ""
echo "=== 3. LIVE AVAILABLE ACTIONS & CURRENT MC / SM / BMS STATE ==="
curl -s -m 2 -X POST http://192.168.100.100:56322/rpc/aimdk.protocol.McActionService/GetAvailableActions -H "Content-Type: application/json" -d "{}" 2>/dev/null || true
echo ""
curl -s -m 2 -X POST http://192.168.100.100:56322/rpc/aimdk.protocol.McActionService/GetAction -H "Content-Type: application/json" -d "{}" 2>/dev/null || true
echo ""

echo ""
echo "=== 4. X86 RC & MC CONFIGS (PORTS, RPC ROUTES, MQTT TOPICS, CONTROL SOURCE) ==="
find /agibot/software/v0/config -maxdepth 3 -type f \( -ipath "*rc*" -o -ipath "*mc*" -o -ipath "*sm*" \) 2>/dev/null | sort
for cfg in $(find /agibot/software/v0/config -maxdepth 3 -type f \( -ipath "*rc*" -o -ipath "*sm*" \) 2>/dev/null | sort | head -n 10); do
  echo ">>> CFG: $cfg"
  cat "$cfg" 2>/dev/null | head -n 140
done

echo ""
echo "=== 5. HISTORICAL STAND-UP / SIT-DOWN / INIT TRACES IN X86 LOGS ==="
echo "--- 5a. motion_control.log SetAction / Stand / Sit / InitState / InputSource history ---"
grep -h -iE "SetAction|STAND_UP|RL_STAND|SIT_DOWN|RL_SIT|RobotInitState|SITTING|HANGING|InputSource|ControlSource|RL_LOCOMOTION|RL_JOINT_DEFAULT" /agibot/data_x86/log/mc/motion_control.log* /agibot/data_x86/log/mc/_std_*.log 2>/dev/null | grep -v "GetJointState" | tail -n 120 || true

echo ""
echo "--- 5b. rc.log action / mode / mqtt / controller commands ---"
grep -h -iE "SetAction|Action|Stand|Sit|InitState|ControlSource|Manual|Activate|mqtt|Connect|master|ipad|remote" /agibot/data_x86/log/rc/rc.log* 2>/dev/null | grep -v "Regex get exception" | tail -n 120 || true

echo ""
echo "--- 5c. aim-master MQTT request@ topics (what AimMaster actually sends!) ---"
grep -h -E "mqtt: (request|send|publish)|SetAction|Stand|Sit|InitState|connectable" /agibot/data_x86/log/aim-master/log*.txt 2>/dev/null | grep -v "GetMicSourceRequest" | tail -n 100 || true

echo ""
echo "=== 6. ORIN a2remote / RELAY SCRIPTS (HOW MQTT BRIDGES TO MC) ==="
ps -ef | grep -iE "a2remote|relay|aimrt|rc" | grep -v grep || true
find /home/agi /agibot -maxdepth 4 -iname "*a2remote*" -o -iname "*joint_relay*" 2>/dev/null | head -n 20 || true
'

ssh -T -o BatchMode=yes -o ConnectTimeout=6 -o StrictHostKeyChecking=accept-new -i "$KEY" "$USER_NAME@$ORIN_IP" "$REMOTE_SCRIPT" >> "$OUT" 2>&1
chmod +x /Users/toby/a2-cockpit/tools/extract-aimmaster-stand-seq.sh 2>/dev/null || true
echo "SUCCESS: Saved $(wc -l < "$OUT") lines to $OUT"
echo "Switch back to your normal Wi-Fi and tell Antigravity: read $OUT"
