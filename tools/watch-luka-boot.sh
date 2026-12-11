#!/bin/sh
# watch-luka-boot.sh — 100% read-only real-time diagnostic stream over SSH to Orin (192.168.88.88).
# Captures an immediate snapshot (0x6100000046 decode, AimMaster Wi-Fi clients, X86 rc/mc logs)
# and then streams live AP/MQTT/SM/HDS/SETTING/X86-RC + X86 link events to Terminal AND /tmp/luka-live-stream.txt.
#
# Press Ctrl-C anytime to stop; everything captured stays saved in /tmp/luka-live-stream.txt.
# Modifies nothing on Luka.

set -u

OUT="${1:-/tmp/luka-live-stream.txt}"
KEY="${LUKA_SSH_KEY:-$HOME/.ssh/lukakey}"
USER_NAME="${LUKA_USER:-agi}"
ORIN_IP="${LUKA_ORIN_IP:-192.168.88.88}"

: > "$OUT"
echo "=== Luka Live Diagnostic Stream (saving to $OUT · Ctrl-C to stop) ===" | tee -a "$OUT"
echo "Started: $(date -u '+%Y-%m-%dT%H:%M:%SZ') | Target: $USER_NAME@$ORIN_IP" | tee -a "$OUT"

if ! ping -c 1 -W 800 "$ORIN_IP" >/dev/null 2>&1; then
  GW=$(route -n get default 2>/dev/null | awk '/gateway:/{print $2}')
  if [ -n "$GW" ] && ping -c 1 -W 800 "$GW" >/dev/null 2>&1; then
    ORIN_IP="$GW"
  else
    echo "ERROR: Cannot reach $ORIN_IP. Join Luka's Robot-... Wi-Fi hotspot first, then re-run." | tee -a "$OUT"
    exit 1
  fi
fi

REMOTE_STREAM='
set -u
export PYTHONUNBUFFERED=1

echo ""
echo "================ [SNAPSHOT BEFORE STREAM] ================"
echo "--- 1. Decode HDS Exception 0x6100000046 & Policy 98 ---"
grep -rn -i -C 3 "6100000046" /agibot/software/v0/ /agibot/data/param/ 2>/dev/null | head -n 40 || true

echo "--- 2. Current Wi-Fi clients on ap_orin (AimMaster tablet?) ---"
iw dev ap_orin station dump 2>/dev/null | grep -E "Station|signal:|connected time" || true
ip neigh show dev ap_orin 2>/dev/null || true

echo "--- 3. Recent Mosquitto MQTT connections ---"
tail -n 25 /agibot/log/mosquitto/mosquitto.log 2>/dev/null || true

echo "--- 4. X86 logs via /agibot/data_x86/log ---"
ls -la /agibot/data_x86/log 2>&1 | head -n 30
find -L /agibot/data_x86/log -maxdepth 3 -type f -printf "%TY-%Tm-%Td %TH:%TM %s %p\n" 2>/dev/null | sort -r | head -n 25

echo "--- 5. X86 RC / AimMaster / MC recent errors ---"
for sub in rc aim-master mc gateway setting hds; do
  for f in $(find -L /agibot/data_x86/log -maxdepth 3 -type f -ipath "*${sub}*" -mmin -180 2>/dev/null | sort -r | head -n 2); do
    echo ">>> $f"
    tail -n 120 "$f" 2>/dev/null | grep -iE "err|warn|fail|fault|alarm|connect|aimmaster|aim-master|wifi|reset|boot|ready|state|unknown|manual|refus|timeout" | tail -n 12
    tail -n 5 "$f" 2>/dev/null | sed "s/^/    /"
  done
done

echo ""
echo "================ [LIVE STREAMING — READY FOR X86 RESET] ================"
echo "Watching: X86 link (192.168.100.100), AP/DHCP, MQTT, SM, HDS (new codes), SETTING, X86 RC"
echo ""

cleanup() {
  kill $(jobs -p) 2>/dev/null || true
}
trap cleanup EXIT INT TERM

# 1) Live X86 link & AimDK health watcher (prints on every state change!)
(
  prev=""
  while true; do
    p_ok="DOWN"; a_ok="DOWN"; act="-"
    ping -c 1 -W 1 192.168.100.100 >/dev/null 2>&1 && p_ok="UP"
    if [ "$p_ok" = "UP" ]; then
      resp=$(curl -s -m 1 -X POST http://192.168.100.100:56322/rpc/aimdk.protocol.McActionService/GetAction -H "Content-Type: application/json" -d "{}" 2>/dev/null || true)
      if printf "%s" "$resp" | grep -q "current_action"; then
        a_ok="UP"
        act=$(printf "%s" "$resp" | sed -n "s/.*\"current_action\":\"\([^\"]*\)\".*/\1/p")
      fi
    fi
    cur="ping=$p_ok aimdk=$a_ok action=$act"
    if [ "$cur" != "$prev" ]; then
      printf "[%s] [X86-LINK] %s\n" "$(date +%H:%M:%S)" "$cur"
      prev="$cur"
    fi
    sleep 1
  done
) &

# 2) AP / DHCP / AimMaster Wi-Fi association stream
journalctl -u agibot_ap.service -f -n 0 --no-pager 2>/dev/null | grep --line-buffered -iE "STA|CONNECTED|DISCONNECTED|OFFER|ACK|EAPOL|DEAUTH|DISASSOC" | sed -u "s/^/[AP] /" &

# 3) MQTT broker connections (AimMaster connects here)
tail -n 0 -F /agibot/log/mosquitto/mosquitto.log 2>/dev/null | sed -u "s/^/[MQTT] /" &

# 4) State Manager transitions
tail -n 0 -F /agibot/log/sm/sm.log 2>/dev/null | sed -u "s/^/[SM] /" &

# 5) Setting (ResetOrinWifiState etc., filtering noisy 5G modem connect error)
tail -n 0 -F /agibot/log/setting1/setting1.log 2>/dev/null | grep --line-buffered -v "GetTZNetState" | sed -u "s/^/[SETTING] /" &

# 6) HDS (suppress repetitive 1Hz 0x6100000046 spam so any NEW fault/recovery pops out immediately)
tail -n 0 -F /agibot/log/hds/hds.log 2>/dev/null | grep --line-buffered -v "0x6100000046 is block by fallback" | sed -u "s/^/[HDS] /" &

# 7) Gateway state & RPC calls (suppress noisy SSD/CPU/nginx-timeout spam)
tail -n 0 -F /agibot/log/gateway/gateway.log 2>/dev/null | grep --line-buffered -vE "SSDHealthMonitor|CpuUsage|Tempature|GetMicSourceRequest|=> rsp: \{\"code\":0|Push to nginx report failed|CloudEventService\.ReportEvent failed|publish mqtt msg failed" | sed -u "s/^/[GW] /" &

# 8) X86 AimMaster & RC live log tails
if [ -f /agibot/data_x86/log/aim-master/log.txt ]; then
  echo "[AIM-MASTER] Tailing /agibot/data_x86/log/aim-master/log.txt"
  tail -n 0 -F /agibot/data_x86/log/aim-master/log.txt 2>/dev/null | sed -u "s/^/[AIM-MASTER] /" &
fi
X86_RC=$(find -L /agibot/data_x86/log -maxdepth 3 -type f -ipath "*/rc/*" 2>/dev/null | head -n 1)
if [ -n "$X86_RC" ]; then
  echo "[X86-RC] Tailing $X86_RC"
  tail -n 0 -F "$X86_RC" 2>/dev/null | sed -u "s/^/[X86-RC] /" &
fi

wait
'

ssh -T -o ConnectTimeout=6 -o ServerAliveInterval=5 -o ServerAliveCountMax=3 -o StrictHostKeyChecking=accept-new -i "$KEY" "$USER_NAME@$ORIN_IP" "$REMOTE_STREAM" 2>&1 | tee -a "$OUT"
echo ""
echo "Stream stopped. Full capture saved to $OUT ($(wc -l < "$OUT") lines)."
echo "Switch back to your AT&T Wi-Fi and tell Antigravity: read $OUT"
