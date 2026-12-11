#!/bin/sh
# pull-orin-logs.sh — 100% read-only X86 (/agibot/data_x86/log) + HDS 0x6100000046 + MQTT/RC diagnostic collector.
# Run in Terminal while connected to Luka's `Robot-...` hotspot.
# Installs/modifies nothing on the robot. Output saved to /tmp/luka-x86-rc-diag.txt

set -u

OUT="${1:-/tmp/luka-x86-rc-diag.txt}"
KEY="${LUKA_SSH_KEY:-$HOME/.ssh/lukakey}"
USER_NAME="${LUKA_USER:-agi}"

ORIN_IP=""
for cand in 192.168.88.88 "$(route -n get default 2>/dev/null | awk '/gateway:/{print $2}')" 192.168.88.1; do
  [ -z "$cand" ] && continue
  if ping -c 1 -W 500 "$cand" >/dev/null 2>&1; then
    ORIN_IP="$cand"
    break
  fi
done

echo "=== Luka X86 RC / AimMaster / HDS 0x6100000046 Read-Only Diagnostics ===" | tee "$OUT"
echo "Timestamp: $(date -u '+%Y-%m-%dT%H:%M:%SZ') | Orin: ${ORIN_IP:-NONE}" >> "$OUT"

if [ -z "$ORIN_IP" ]; then
  echo "ERROR: Orin AP (192.168.88.88) not reachable. Join Robot-... Wi-Fi first." | tee -a "$OUT"
  exit 1
fi

REMOTE_DIAG='
echo "=== 1. DECODE 0x320000011C & CHECK a2remote / ipad / nginx / listening ports ==="
grep -rn -i -C 4 "320000011C" /agibot/software/v0/ /agibot/data/param/ 2>/dev/null | head -n 30 || true
echo "--- a2remote / ipad / relay / nginx processes & ports ---"
ps -ef | grep -iE "remote|ipad|relay|aim-master|aimmaster|nginx|mosquitto|gateway" | grep -v grep || true
ss -tulpn 2>/dev/null | grep -E "1883|5000|8080|51049|56666|59201|59301|remote|nginx|mosquitto|gateway" || true
echo "--- a2remote / relay log files ---"
for f in $(find -L /agibot/log /agibot/data/log /var/log -maxdepth 3 -type f 2>/dev/null | grep -iE "remote|ipad|relay|master|nginx" | head -n 15); do
  echo ">>> $f"
  tail -n 30 "$f" 2>/dev/null || true
done
echo "--- nginx.conf ---"
cat /agibot/data/nginx/conf/nginx.conf 2>/dev/null | head -n 120 || true
echo ""
echo "=== 2. X86 AIM-MASTER NON-HEARTBEAT LINES (/agibot/data_x86/log/aim-master/log.txt) ==="
ls -lh /agibot/data_x86/log/aim-master/ 2>&1 || true
if [ -f /agibot/data_x86/log/aim-master/log.txt ]; then
  grep -vE "RobotHeartBeatChannel|GetMicSourceRequest|AMMqttLogMixin|AGIMqttLogFilter|onPongCallback|face_video_widget|结束播放|准备播放下一次|^$" /agibot/data_x86/log/aim-master/log.txt 2>/dev/null | tail -n 80 || true
fi
echo ""
echo "=== 3. WHO IS CONNECTED TO ap_orin & WHY TABLET DISCONNECTS ==="
iw dev ap_orin station dump 2>/dev/null | grep -E "Station|signal:|connected time|inactive time" || true
ip neigh show dev ap_orin 2>/dev/null || true
ps -ef | grep -iE "hostapd|udhcpd|ap\.sh" | grep -v grep || true
grep -iE "ssid|max_num_sta|channel|hw_mode|wpa|rsn|ignore_broadcast|ap_isolate" /etc/hostapd* /agibot/software/v0/*/*hostapd* /tmp/*hostapd* 2>/dev/null | head -n 40 || true
journalctl -u agibot_ap.service -n 100 --no-pager 2>/dev/null || true
echo ""
echo "=== 4. X86 <-> ORIN ETHERNET LINK HEALTH (eth_to_x86) ==="
ip -s link show eth_to_x86 2>/dev/null || true
dmesg -T 2>/dev/null | grep -iE "eth_to_x86|link is|r8169|eqos|cifs|192\.168\.100" | tail -n 40 || true
echo ""
echo "=== 5. X86 SETTING0 (WHY enable_wifi FLIPPED) & HEALTH_MONITOR0 & ELINK ==="
grep -n -C 2 -iE "enable_wifi|wifi|reset|err|warn|fail" /agibot/data_x86/log/setting0/setting0.log 2>/dev/null | tail -n 35 || true
echo "--- health_monitor0.log ---"
tail -n 40 /agibot/data_x86/log/health_monitor0/health_monitor0.log 2>/dev/null || true
echo "--- elink_log_dump.log ---"
tail -n 30 /agibot/data_x86/log/hal_ethercat/elink_log_dump.log 2>/dev/null || true
echo ""
echo "=== 6. MOSQUITTO MQTT & GATEWAY CONNECTION STATUS ==="
tail -n 35 /agibot/log/mosquitto/mosquitto.log 2>/dev/null || true
echo "--- gateway non-timeout errors (why robot_state=unknown / mqtt disconnected) ---"
tail -n 400 /agibot/log/gateway/gateway.log 2>/dev/null | grep -vE "Push to nginx|ReportEvent failed|publish mqtt msg failed|SSDHealthMonitor|CpuUsage|Tempature|GetMicSource|MCRobotState" | tail -n 40 || true
'

echo "Connecting to $USER_NAME@$ORIN_IP..." | tee -a "$OUT"
ssh -T -o BatchMode=yes -o ConnectTimeout=6 -o StrictHostKeyChecking=accept-new -i "$KEY" "$USER_NAME@$ORIN_IP" "$REMOTE_DIAG" >> "$OUT" 2>&1
echo "SUCCESS: Saved to $OUT ($(wc -l < "$OUT") lines). Switch back to AT&T Wi-Fi and say: read $OUT"
