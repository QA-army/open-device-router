#!/usr/bin/env bash
# Checks whether the device layer can see and drive MobileWorld's emulator from the host, over many rounds.
#
# MobileWorld's image ships no socat, so its ADB relay on 5556 never listens, and the container's ADB
# server binds 127.0.0.1 only. So the host gets an `adb` wrapper that runs the container's own adb through
# `docker exec`: same server, same transport, no version mismatch. File arguments to install/push are
# copied into the container first, so agent-device's helper APK installs too.
#
# Each round asks agent-device (ODR's local driver) to open Settings, take a screenshot, tap once and
# close. A slow first boot often leaves an "Application Not Responding" dialog for the launcher on screen,
# and agent-device refuses to tap through a system dialog. So before the tap, and once more after a
# refusal, the probe reads the platform alert and dismisses it. Every dismissal is counted, so the result
# shows how often the device needed one.
#
# Output: $OUT/probe.json (summary) and $OUT/rounds.ndjson (one line per round), echoed to the job log.
# It never fails the job; the JSON says what worked.
set -uo pipefail
CONTAINER="${1:-mobile_world_env_0}"
OUT="${2:-probe-out}"
ROUNDS="${3:-20}"
AD="npx --yes agent-device@0.22.13"
mkdir -p "$OUT/bin" "$OUT/sdk/platform-tools" "$OUT/rounds"
ADB_IN=$(docker exec "$CONTAINER" sh -c 'command -v adb' 2>/dev/null)
cat > "$OUT/bin/adb" <<WRAP
#!/usr/bin/env bash
# adb on the host = the container's adb. Host files named in install/push are copied in first.
c="$CONTAINER"; adb_in="${ADB_IN:-adb}"
args=(); verb=""; skip=0
for a in "\$@"; do
  if [ \$skip -eq 1 ]; then args+=("\$a"); skip=0; continue; fi
  case "\$a" in -s|-H|-P|-t) args+=("\$a"); skip=1; continue;; esac
  [ -z "\$verb" ] && case "\$a" in -*) ;; *) verb="\$a";; esac
  if [ -f "\$a" ] && case "\$verb" in install|install-multiple|install-multi-package|push) true;; *) false;; esac; then
    dest="/tmp/odr-xfer/\$(basename "\$a")"
    docker exec "\$c" mkdir -p /tmp/odr-xfer >/dev/null 2>&1
    docker cp "\$a" "\$c:\$dest" >/dev/null 2>&1 && a="\$dest"
  fi
  args+=("\$a")
done
exec docker exec -i "\$c" "\$adb_in" "\${args[@]}"
WRAP
chmod +x "$OUT/bin/adb"
# agent-device prepends $ANDROID_HOME/platform-tools to PATH, and the runner's ANDROID_HOME holds a
# real adb that sees no device. Point it at a minimal SDK folder whose adb is the wrapper.
cp "$OUT/bin/adb" "$OUT/sdk/platform-tools/adb"
export ANDROID_HOME="$PWD/$OUT/sdk" ANDROID_SDK_ROOT="$PWD/$OUT/sdk"
export PATH="$PWD/$OUT/sdk/platform-tools:$PWD/$OUT/bin:$PATH"

adb devices -l > "$OUT/adb-devices.txt" 2>&1
SERIAL=$(awk '/^emulator-[0-9]+[[:space:]]+device/{print $1; exit}' "$OUT/adb-devices.txt")
SERIAL=${SERIAL:-emulator-5554}
SEL=(--platform android --serial "$SERIAL")
$AD devices --json > "$OUT/agent-device-devices.json" 2>&1
listed=$(grep -c "\"$SERIAL\"" "$OUT/agent-device-devices.json" 2>/dev/null); listed=${listed:-0}
adb -s "$SERIAL" shell dumpsys window 2>/dev/null | grep -m1 mCurrentFocus > "$OUT/focus-at-start.txt"

now() { date +%s%3N; }
ok() { python3 -I -c 'import json,sys; d=json.load(open(sys.argv[1])); sys.exit(0 if d.get("success") else 1)' "$1" 2>/dev/null; }
dismiss_if_alert() { # $1 = file prefix. Prints 1 if an alert was dismissed, else 0.
  $AD alert get "${SEL[@]}" --json > "$1-alert-get.json" 2>&1
  if grep -qiE '"status": *"(present|shown|visible)"|Not Responding|"title"' "$1-alert-get.json" && ! grep -qiE '"status": *"none"' "$1-alert-get.json"; then
    $AD alert dismiss "${SEL[@]}" --json > "$1-alert-dismiss.json" 2>&1
    sleep 1; echo 1
  else echo 0; fi
}

: > "$OUT/rounds.ndjson"
for r in $(seq 1 "$ROUNDS"); do
  p="$OUT/rounds/r$r"; dismissals=0
  t0=$(now); $AD open com.android.settings "${SEL[@]}" --json > "$p-open.json" 2>&1; ok "$p-open.json"; open_ok=$?; t1=$(now)
  $AD screenshot "$p-frame.png" "${SEL[@]}" --json > "$p-shot.json" 2>&1; ok "$p-shot.json"; shot_ok=$?; t2=$(now)
  shot_bytes=$(stat -c %s "$p-frame.png" 2>/dev/null || echo 0)
  d=$(dismiss_if_alert "$p-pre"); dismissals=$((dismissals + d))
  t3=$(now); $AD press 540 1200 "${SEL[@]}" --json > "$p-tap.json" 2>&1; ok "$p-tap.json"; tap_ok=$?; t4=$(now)
  tap_tries=1
  while [ $tap_ok -ne 0 ] && [ $tap_tries -lt 3 ] && grep -q "system dialog is blocking" "$p-tap.json"; do
    cp "$p-tap.json" "$p-blocked$tap_tries.json"
    $AD alert dismiss "${SEL[@]}" --json > "$p-retry$tap_tries-dismiss.json" 2>&1; dismissals=$((dismissals + 1))
    # If agent-device found no button to press on the ANR dialog, fall back to Back, which closes it.
    ok "$p-retry$tap_tries-dismiss.json" || { adb -s "$SERIAL" shell input keyevent 4 >/dev/null 2>&1; echo back > "$p-retry$tap_tries-fallback.txt"; }
    sleep 1
    t3=$(now); $AD press 540 1200 "${SEL[@]}" --json > "$p-tap.json" 2>&1; ok "$p-tap.json"; tap_ok=$?; t4=$(now)
    tap_tries=$((tap_tries + 1))
  done
  $AD close "${SEL[@]}" --json > "$p-close.json" 2>&1; ok "$p-close.json"; close_ok=$?
  b() { [ "$1" -eq 0 ] && echo true || echo false; }
  echo "{\"round\":$r,\"open\":$(b $open_ok),\"open_ms\":$((t1-t0)),\"screenshot\":$(b $shot_ok),\"screenshot_ms\":$((t2-t1)),\"screenshot_bytes\":$shot_bytes,\"tap\":$(b $tap_ok),\"tap_ms\":$((t4-t3)),\"tap_tries\":$tap_tries,\"dialogs_dismissed\":$dismissals,\"close\":$(b $close_ok)}" >> "$OUT/rounds.ndjson"
  tail -1 "$OUT/rounds.ndjson"
done

python3 -I - "$OUT" "$SERIAL" "$listed" <<'PY'
import json, statistics, sys
out, serial, listed = sys.argv[1], sys.argv[2], int(sys.argv[3])
rows = [json.loads(l) for l in open(f"{out}/rounds.ndjson") if l.strip()]
def rate(k): return sum(1 for r in rows if r[k])
def med(k, cond): v = [r[k] for r in rows if r[cond]]; return round(statistics.median(v)) if v else None
s = {"serial": serial, "serial_listed": listed > 0, "rounds": len(rows),
     "open_ok": rate("open"), "screenshot_ok": rate("screenshot"), "tap_ok": rate("tap"), "close_ok": rate("close"),
     "all_ok": sum(1 for r in rows if r["open"] and r["screenshot"] and r["tap"] and r["close"]),
     "rounds_needing_dismiss": sum(1 for r in rows if r["dialogs_dismissed"] > 0),
     "taps_ok_first_try": sum(1 for r in rows if r["tap"] and r["tap_tries"] == 1),
     "screenshot_ms_median": med("screenshot_ms", "screenshot"), "tap_ms_median": med("tap_ms", "tap")}
json.dump(s, open(f"{out}/probe.json", "w"))
print("PROBE_SUMMARY " + json.dumps(s))
PY
echo "----- focus at start"; cat "$OUT/focus-at-start.txt"
# Echo the first failure of each kind, since artifacts are not always reachable from where results are read.
for f in $(ls "$OUT"/rounds/*-blocked*.json "$OUT"/rounds/*-retry*-dismiss.json "$OUT"/rounds/*-pre-alert-dismiss.json 2>/dev/null | head -6); do
  echo "----- $(basename "$f")"; head -c 1500 "$f"; echo
done
echo "----- Back fallbacks used: $(ls "$OUT"/rounds/*-fallback.txt 2>/dev/null | wc -l)"
for k in open shot tap close pre-alert-get pre-alert-dismiss; do
  f=$(grep -l '"success": false' "$OUT"/rounds/*-$k.json 2>/dev/null | head -1)
  [ -n "$f" ] && { echo "----- first failing $k: $(basename "$f")"; head -c 1500 "$f"; echo; }
done
f=$(ls "$OUT"/rounds/*-pre-alert-get.json 2>/dev/null | head -1); [ -n "$f" ] && { echo "----- sample alert get"; head -c 800 "$f"; echo; }
