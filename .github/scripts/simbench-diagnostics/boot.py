"""Write coarse progress for the simulator this benchmark job created."""
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys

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


def observe():
    label = owned_label(sys.argv[1], sys.argv[2:])
    if not label:
        return
    directory = Path(os.environ["ODR_SIMBENCH_DIAGNOSTICS"])
    private = os.environ.get("ODR_SIMBENCH_CAPTURE_MAP")
    if private:
        target = Path(private) / sys.argv[1]
        target.mkdir(mode=0o700, exist_ok=True)
        (target / "label").write_text(label)
    last_stage, last_elapsed = None, -30
    with (directory / (label + ".jsonl")).open("x") as target:
        for line in sys.stdin:
            progress = re.search(r" Status=(\d+), isTerminal=(YES|NO), Elapsed=(\d+):(\d+)(?::(\d+))?\.", line)
            if progress is None:
                continue
            stage, terminal, *parts = progress.groups()
            reported_phase = next(sys.stdin, "").strip()
            phase = reported_phase if reported_phase in KNOWN_PHASES else "Other"
            elapsed = 0
            for value in parts:
                if value is not None:
                    elapsed = 60 * elapsed + int(value)
            if stage == last_stage and elapsed < last_elapsed + 30 and terminal == "NO":
                continue
            entry = {"status_code": int(stage), "phase": phase, "terminal": terminal == "YES", "elapsed_s": elapsed}
            entry.update(resources(directory))
            target.write(json.dumps(entry, separators=(",", ":")) + "\n")
            target.flush()
            last_stage, last_elapsed = stage, elapsed


if __name__ == "__main__":
    # A diagnostic error must not change the timed command or expose command output.
    try:
        observe()
    except (KeyError, OSError, ValueError, subprocess.SubprocessError):
        pass
