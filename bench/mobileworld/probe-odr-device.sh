#!/usr/bin/env bash
# Checks whether the device layer can see and drive MobileWorld's emulator from the host.
# A second ADB server on MobileWorld's 5556 relay sees the emulator as offline, because the
# container's own ADB server already holds the emulator's transport. So this probe relays the
# container's ADB server (5037) instead and points the host adb client at it. ODR's local driver
# uses agent-device, so the probe then asks agent-device to open Settings, take one screenshot,
# tap once and close. Output: $OUT/probe.json plus raw logs, echoed to the job log.
# It never fails the job; the JSON says what worked.
set -uo pipefail
CONTAINER="${1:-mobile_world_env_0}"
OUT="${2:-probe-out}"
AD="npx --yes agent-device@0.22.13"
mkdir -p "$OUT"
{
  echo "socat: $(docker exec "$CONTAINER" sh -c 'command -v socat' 2>&1)"
  echo "adb in container: $(docker exec "$CONTAINER" sh -c 'command -v adb; adb version | head -2' 2>&1)"
  echo "listeners:"; docker exec "$CONTAINER" sh -c 'ss -ltn 2>/dev/null || netstat -ltn 2>/dev/null' 2>&1 | head -30
} > "$OUT/container-diag.txt" 2>&1
# Use the container's own adb binary, so the client never restarts the container's server over a version mismatch.
ADB_IN=$(docker exec "$CONTAINER" sh -c 'command -v adb' 2>/dev/null)
mkdir -p "$OUT/bin"
if [ -n "$ADB_IN" ] && docker cp -L "$CONTAINER:$ADB_IN" "$OUT/bin/adb" 2>>"$OUT/container-diag.txt"; then export PATH="$PWD/$OUT/bin:$PATH"; fi
echo "host adb: $(command -v adb) $(adb version 2>&1 | head -1)" >> "$OUT/container-diag.txt"
docker exec -d "$CONTAINER" sh -c 'socat TCP-LISTEN:5038,fork,reuseaddr,bind=0.0.0.0 TCP:127.0.0.1:5037 > /tmp/odr-socat.log 2>&1'
IP=$(docker inspect -f '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}' "$CONTAINER")
for i in $(seq 1 10); do (exec 3<>"/dev/tcp/$IP/5038") 2>/dev/null && break; sleep 1; done
{ echo "relay reachable after ${i}s"; docker exec "$CONTAINER" sh -c 'cat /tmp/odr-socat.log; (ss -ltn 2>/dev/null || netstat -ltn) | grep -E "5037|5038"' ; } >> "$OUT/container-diag.txt" 2>&1
export ADB_SERVER_SOCKET="tcp:$IP:5038"
adb devices -l > "$OUT/adb-devices.txt" 2>&1
SERIAL=$(awk '/^emulator-[0-9]+[[:space:]]+device/{print $1; exit}' "$OUT/adb-devices.txt")
SERIAL=${SERIAL:-emulator-5554}
adb -s "$SERIAL" shell getprop ro.product.model > "$OUT/adb-model.txt" 2>&1
$AD devices --json > "$OUT/agent-device-devices.json" 2> "$OUT/agent-device-devices.err"; devices_rc=$?
$AD open com.android.settings --platform android --serial "$SERIAL" --json > "$OUT/open.json" 2> "$OUT/open.err"; open_rc=$?
t0=$(date +%s%3N)
$AD screenshot "$OUT/frame.png" --platform android --serial "$SERIAL" --json > "$OUT/screenshot.json" 2> "$OUT/screenshot.err"; shot_rc=$?
t1=$(date +%s%3N)
$AD press 540 1200 --platform android --serial "$SERIAL" --json > "$OUT/tap.json" 2> "$OUT/tap.err"; tap_rc=$?
t2=$(date +%s%3N)
$AD close --platform android --serial "$SERIAL" --json > "$OUT/close.json" 2> "$OUT/close.err"; close_rc=$?
shot_bytes=$(stat -c %s "$OUT/frame.png" 2>/dev/null || echo 0)
listed=$(grep -c "$SERIAL" "$OUT/agent-device-devices.json" 2>/dev/null); listed=${listed:-0}
cat > "$OUT/probe.json" <<JSON
{"adb_server":"$ADB_SERVER_SOCKET","serial":"$SERIAL","devices_rc":$devices_rc,"serial_listed":$([ "$listed" -gt 0 ] && echo true || echo false),"open_rc":$open_rc,"screenshot_rc":$shot_rc,"screenshot_bytes":$shot_bytes,"screenshot_ms":$((t1-t0)),"tap_rc":$tap_rc,"tap_ms":$((t2-t1)),"close_rc":$close_rc}
JSON
cat "$OUT/probe.json"
# Echo the raw outputs, since artifacts are not always reachable from where results are read.
for f in container-diag.txt adb-devices.txt adb-model.txt agent-device-devices.json agent-device-devices.err open.json open.err screenshot.json screenshot.err tap.json tap.err close.json close.err; do
  echo "----- $f"; head -c 2500 "$OUT/$f" 2>/dev/null; echo
done
