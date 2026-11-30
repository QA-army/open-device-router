"""Print the installed Xcode developer directory whose simulator SDK fits this iOS runtime."""
import os
from pathlib import Path
import re
import subprocess
import sys

runtime = re.fullmatch(r"com\.apple\.CoreSimulator\.SimRuntime\.iOS-(\d+)-(\d+)(?:-\d+)?", sys.argv[1])
if not runtime:
    sys.exit(f"Unrecognized simulator runtime: {sys.argv[1]}")
major, minor = map(int, runtime.groups())
choices = []
developers = {p.resolve() for p in Path("/Applications").glob("Xcode*.app/Contents/Developer")}
for developer in sorted(developers):
    sdk = subprocess.run(
        ["xcrun", "--sdk", "iphonesimulator", "--show-sdk-version"],
        env={**os.environ, "DEVELOPER_DIR": str(developer)},
        text=True, capture_output=True, timeout=30,
    )
    version = re.fullmatch(r"(\d+)\.(\d+)(?:\.\d+)?", sdk.stdout.strip())
    if sdk.returncode == 0 and version and int(version[1]) == major:
        distance = abs(int(version[2]) - minor)
        choices.append((distance, -int(version[2]), str(developer)))
if not choices:
    sys.exit(f"No installed Xcode supplies an iOS {major} simulator SDK for {sys.argv[1]}")
print(min(choices)[2])
