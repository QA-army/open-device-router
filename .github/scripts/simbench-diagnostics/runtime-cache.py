"""Record a runtime-wide Xcode cache check before any device in the experiment boots."""
import argparse
import json
from pathlib import Path
import platform
import re
import subprocess
import time


def simctl(*args):
    return subprocess.check_output(["/usr/bin/xcrun", "simctl", *args], text=True, timeout=30)


def booted_count():
    devices = json.loads(simctl("list", "devices", "booted", "-j"))["devices"]
    return sum(len(group) for group in devices.values())


def cache_files(directory):
    # A different Xcode cache layout is unknown. Only positive observations establish presence.
    return {
        p.name: p.stat().st_size for p in sorted(directory.glob("dyld_sim_shared_cache_*"))
        if re.fullmatch(r"dyld_sim_shared_cache_(arm64e?|x86_64h?)", p.name) and p.is_file()
    }


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("runtime")
    parser.add_argument("receipt", type=Path)
    parser.add_argument("--observe-only", action="store_true")
    args = parser.parse_args()
    runtimes = json.loads(simctl("list", "runtimes", "-j"))["runtimes"]
    rt = next(r for r in runtimes if r["identifier"] == args.runtime and r["isAvailable"])
    host_build = subprocess.check_output(["/usr/bin/sw_vers", "-buildVersion"], text=True).strip()
    folder = Path("/Library/Developer/CoreSimulator/Caches/dyld") / host_build / (args.runtime + "." + rt["buildversion"])
    record = {
        "runtime": args.runtime, "runtime_build": rt["buildversion"], "host_build": host_build,
        "architecture": platform.machine(), "observed_only": args.observe_only,
        "booted_before_setup": booted_count(), "known_cache_files_before": cache_files(folder),
    }
    args.receipt.parent.mkdir(parents=True, exist_ok=True)
    start = time.monotonic()
    try:
        if not args.observe_only:
            if record["booted_before_setup"]:
                raise RuntimeError("Expected a fresh hosted VM with zero booted devices")
            subprocess.run(
                ["/usr/bin/xcrun", "simctl", "runtime", "dyld_shared_cache", "update", args.runtime],
                timeout=600, check=True,
            )
            record["update_completed"] = True
    finally:
        record["setup_ms"] = round(1000 * (time.monotonic() - start))
        record["known_cache_files_after"] = cache_files(folder)
        record["booted_after_setup"] = booted_count()
        args.receipt.write_text(json.dumps(record, indent=2) + "\n")
    if not args.observe_only and record["booted_after_setup"]:
        raise RuntimeError("A device booted during runtime cache preparation")


if __name__ == "__main__":
    main()
