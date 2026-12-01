"""Write coarse progress for the simulator this benchmark job created."""
from datetime import datetime
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import time

KNOWN_PHASES = {"Booting", "Waiting on Data Migration", "Waiting on System App", "Waiting on BackBoard", "Finished"}


def owned_label(udid, set_args):
    owner = os.environ["ODR_SIMBENCH_OWNER"]
    uuid = r"[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}"
    if not re.fullmatch(uuid, owner):
        return None
    raw = subprocess.check_output(
        ["/usr/bin/xcrun", "simctl", *set_args, "list", "devices", "-j"],
        stderr=subprocess.DEVNULL, timeout=15,
    )
    prefix = "odr-simbench-" + owner + "-"
    for devices in json.loads(raw)["devices"].values():
        for device in devices:
            name = device["name"]
            if device["udid"] == udid and name.startswith(prefix):
                label = name[len(prefix):]
                if re.fullmatch(r"cold-\d+|warm|p\d+-\d+", label):
                    return label
    return None


def resources(directory):
    sample = {
        "load_1m": round(os.getloadavg()[0], 2),
        "disk_free_mib": shutil.disk_usage(directory).free // (1024 * 1024),
    }
    try:
        data = subprocess.check_output(["/usr/bin/vm_stat"], text=True, timeout=3, stderr=subprocess.DEVNULL)
        page_size = re.search(r"page size of (\d+) bytes", data)
        swapouts = re.search(r"^Swapouts:\s+(\d+)\.", data, re.M)
        if swapouts:
            sample["swapouts_pages"] = int(swapouts[1])
        free_pages = re.search(r"^Pages free:\s+(\d+)\.", data, re.M)
        if page_size and free_pages:
            sample["free_pages_mib"] = int(page_size[1]) * int(free_pages[1]) // (1024 * 1024)
    except (OSError, subprocess.SubprocessError):
        pass
    return sample


def spool_lines(spool, producer):
    done = Path(str(spool) + ".done")
    deadline = time.monotonic() + 12 * 60
    with spool.open() as source:
        while time.monotonic() < deadline:
            # The shell that started this observer execs Apple in place. Reparenting marks
            # the end of that exact producer, even if its PID is later reused.
            complete = os.getppid() != producer
            position = source.tell()
            line = source.readline()
            if line.endswith("\n") or (line and complete):
                yield line
            elif complete:
                done.touch()
                return
            else:
                source.seek(position)
                time.sleep(0.1)


def finish_observers():
    private = Path(os.environ["ODR_SIMBENCH_CAPTURE_MAP"])
    spools = list(private.glob("boot.????????"))
    deadline = time.monotonic() + 30
    while True:
        pending = sum(not Path(str(path) + ".observed").is_file() for path in spools)
        if not pending or time.monotonic() >= deadline:
            break
        time.sleep(0.2)
    summary = Path(os.environ["ODR_SIMBENCH_DIAGNOSTICS"]) / "observers.json"
    summary.write_text(json.dumps({"started": len(spools), "pending_after_trial": pending}) + "\n")


def observe(spool, producer, udid, set_args):
    label = owned_label(udid, set_args)
    if not label:
        return
    directory = Path(os.environ["ODR_SIMBENCH_DIAGNOSTICS"])
    private = os.environ.get("ODR_SIMBENCH_CAPTURE_MAP")
    if private:
        target = Path(private) / udid
        target.mkdir(mode=0o700, exist_ok=True)
        (target / "label").write_text(label)
    last_stage, last_elapsed, last_migration = None, -30, None
    latest = None
    start = spool.stat().st_birthtime
    with (directory / (label + ".jsonl")).open("x") as target:
        lines = spool_lines(spool, producer)
        for line in lines:
            progress = re.search(r" Status=(\d+), isTerminal=(YES|NO), Elapsed=(\d+):(\d+)(?::(\d+))?\.", line)
            if progress is None:
                continue
            stage, terminal, *parts = progress.groups()
            reported_phase = next(lines, "").strip()
            phase = reported_phase if reported_phase in KNOWN_PHASES else "Other"
            migration = None
            if phase == "Waiting on Data Migration":
                # Keep only an Apple system identifier. The remainder of the diagnostic is unstructured.
                reason = re.match(r"Reason:Running plugin (com\.apple\.[A-Za-z0-9_.-]{1,100}) \(", next(lines, "").strip())
                if reason:
                    migration = reason[1]
            elapsed = 0
            for value in parts:
                if value is not None:
                    elapsed = 60 * elapsed + int(value)
            entry = {"status_code": int(stage), "phase": phase, "terminal": terminal == "YES", "elapsed_s": elapsed}
            timestamp = re.match(r"^\[(\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2} [+-]\d{4})\]", line)
            if timestamp:
                reported = datetime.strptime(timestamp[1], "%Y-%m-%d %H:%M:%S %z").timestamp()
                entry["command_start_to_status_s"] = round(reported - start, 1)
                entry["observer_delay_s"] = round(time.time() - reported, 1)
            if migration:
                entry["system_migration"] = migration
            latest = entry
            first_identified_migration = migration and not last_migration
            if stage == last_stage and elapsed < last_elapsed + 30 and terminal == "NO" and not first_identified_migration:
                continue
            entry.update(resources(directory))
            target.write(json.dumps(entry, separators=(",", ":")) + "\n")
            target.flush()
            last_stage, last_elapsed, last_migration = stage, elapsed, migration
    if latest is not None and Path(str(spool) + ".done").is_file():
        # Apple timestamps its messages before writing them. This records the final write to the
        # private command output independently of when the observer was scheduled to parse it.
        latest["command_start_to_last_output_write_s"] = round(spool.stat().st_mtime - start, 1)
        (directory / (label + "-last.json")).write_text(json.dumps(latest) + "\n")


if __name__ == "__main__":
    # A diagnostic error must not change the timed command or expose command output.
    if sys.argv[1:] == ["--finish"]:
        finish_observers()
    else:
        spool = Path(sys.argv[1])
        try:
            observe(spool, int(sys.argv[2]), sys.argv[3], sys.argv[4:])
        except (KeyError, OSError, ValueError, subprocess.SubprocessError):
            pass
        finally:
            Path(str(spool) + ".observed").touch()
