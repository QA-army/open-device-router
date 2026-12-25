#!/usr/bin/env bash
# Checks whether the device layer can see and drive MobileWorld's emulator from the host.
# MobileWorld relays the emulator's ADB on container port 5556. ODR's local driver uses agent-device,
# so this probe asks agent-device for the device list, one screenshot and one tap on that serial.
# Output: $OUT/probe.json plus the raw logs. It never fails the job; the JSON says what worked.
set -uo pipefail
SERIAL="${1:-localhost:5556}"
OUT="${2:-probe-out}"
mkdir -p "$OUT"
adb connect "$SERIAL" > "$OUT/adb-connect.txt" 2>&1
adb devices -l > "$OUT/adb-devices.txt" 2>&1
adb -s "$SERIAL" shell getprop ro.product.model > "$OUT/adb-model.txt" 2>&1
adb -s "$SERIAL" exec-out screencap -p > "$OUT/adb-frame.png" 2>/dev/null
npx --yes agent-device@0.22.13 devices --json > "$OUT/agent-device-devices.json" 2> "$OUT/agent-device-devices.err"
devices_rc=$?
t0=$(date +%s%3N)
npx --yes agent-device@0.22.13 screenshot "$OUT/frame.png" --platform android --serial "$SERIAL" --json > "$OUT/screenshot.json" 2> "$OUT/screenshot.err"
shot_rc=$?
t1=$(date +%s%3N)
npx --yes agent-device@0.22.13 press 540 1200 --platform android --serial "$SERIAL" --json > "$OUT/tap.json" 2> "$OUT/tap.err"
tap_rc=$?
npx --yes agent-device@0.22.13 close --platform android --serial "$SERIAL" --json > "$OUT/close.json" 2> "$OUT/close.err"
shot_bytes=$(stat -c %s "$OUT/frame.png" 2>/dev/null || echo 0)
listed=$(grep -c "$SERIAL" "$OUT/agent-device-devices.json" 2>/dev/null); listed=${listed:-0}
cat > "$OUT/probe.json" <<JSON
{"serial":"$SERIAL","devices_rc":$devices_rc,"serial_listed":$([ "$listed" -gt 0 ] && echo true || echo false),"screenshot_rc":$shot_rc,"screenshot_bytes":$shot_bytes,"screenshot_ms":$((t1-t0)),"tap_rc":$tap_rc}
JSON
cat "$OUT/probe.json"
# Echo the raw outputs, since artifacts are not always reachable from where results are read.
for f in adb-connect.txt adb-devices.txt adb-model.txt agent-device-devices.json agent-device-devices.err screenshot.json screenshot.err tap.json tap.err close.json close.err; do
  echo "----- $f"; head -c 3000 "$OUT/$f" 2>/dev/null; echo
done
echo "----- adb-frame.png bytes: $(stat -c %s "$OUT/adb-frame.png" 2>/dev/null || echo 0)"
