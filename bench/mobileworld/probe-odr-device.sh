#!/usr/bin/env bash
# Checks whether the device layer can see and drive MobileWorld's emulator from the host.
# MobileWorld's image ships no socat, so its ADB relay on 5556 never listens, and the container's
# ADB server binds 127.0.0.1 only. So the host gets an `adb` wrapper that runs the container's own
# adb through `docker exec`: same server, same transport, no version mismatch. ODR's local driver
# uses agent-device, so the probe then asks agent-device to open Settings, take one screenshot,
# tap once and close. Output: $OUT/probe.json plus raw logs, echoed to the job log.
# It never fails the job; the JSON says what worked.
set -uo pipefail
CONTAINER="${1:-mobile_world_env_0}"
OUT="${2:-probe-out}"
AD="npx --yes agent-device@0.22.13"
mkdir -p "$OUT/bin"
ADB_IN=$(docker exec "$CONTAINER" sh -c 'command -v adb' 2>/dev/null)
cat > "$OUT/bin/adb" <<WRAP
#!/bin/sh
exec docker exec -i "$CONTAINER" "${ADB_IN:-adb}" "\$@"
WRAP
chmod +x "$OUT/bin/adb"
# agent-device prepends $ANDROID_HOME/platform-tools to PATH, and the runner's ANDROID_HOME holds a
# real adb that sees no device. Point it at a minimal SDK folder whose adb is the wrapper.
mkdir -p "$OUT/sdk/platform-tools" && cp "$OUT/bin/adb" "$OUT/sdk/platform-tools/adb"
export ANDROID_HOME="$PWD/$OUT/sdk" ANDROID_SDK_ROOT="$PWD/$OUT/sdk"
export PATH="$PWD/$OUT/sdk/platform-tools:$PWD/$OUT/bin:$PATH"
echo "adb wrapper -> $CONTAINER:${ADB_IN:-adb}; $(adb version 2>&1 | head -1)" > "$OUT/container-diag.txt"
adb devices -l > "$OUT/adb-devices.txt" 2>&1
SERIAL=$(awk '/^emulator-[0-9]+[[:space:]]+device/{print $1; exit}' "$OUT/adb-devices.txt")
SERIAL=${SERIAL:-emulator-5554}
adb -s "$SERIAL" shell getprop ro.product.model > "$OUT/adb-model.txt" 2>&1
adb -s "$SERIAL" exec-out screencap -p > "$OUT/adb-frame.png" 2>/dev/null
echo "adb exec-out frame bytes: $(stat -c %s "$OUT/adb-frame.png" 2>/dev/null || echo 0)" >> "$OUT/container-diag.txt"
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
{"adb":"docker-exec-wrapper","serial":"$SERIAL","devices_rc":$devices_rc,"serial_listed":$([ "$listed" -gt 0 ] && echo true || echo false),"open_rc":$open_rc,"screenshot_rc":$shot_rc,"screenshot_bytes":$shot_bytes,"screenshot_ms":$((t1-t0)),"tap_rc":$tap_rc,"tap_ms":$((t2-t1)),"close_rc":$close_rc}
JSON
cat "$OUT/probe.json"
# Echo the raw outputs, since artifacts are not always reachable from where results are read.
for f in container-diag.txt adb-devices.txt adb-model.txt agent-device-devices.json agent-device-devices.err open.json open.err screenshot.json screenshot.err tap.json tap.err close.json close.err; do
  echo "----- $f"; head -c 2000 "$OUT/$f" 2>/dev/null; echo
done
