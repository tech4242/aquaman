#!/usr/bin/env bash
# Runs the app's tests and prints how many of its lines they reach, by file.
# Fails when a test fails or the total is under 90 percent. Sources/Aquaman
# (it only starts the app) and Sources/Snapshots (a tool) are not counted.
set -euo pipefail
cd "$(dirname "$0")"
swift test --enable-code-coverage
python3 - "$(swift test --show-codecov-path | tail -1)" <<'PY'
import json, sys
total = reached = 0
for f in sorted(json.load(open(sys.argv[1]))["data"][0]["files"], key=lambda f: f["filename"]):
    if "/Sources/AquamanKit/" not in f["filename"]: continue
    n = f["summary"]["lines"]
    total += n["count"]; reached += n["covered"]
    print(f"{f['filename'].rsplit('/', 1)[1]:26}{n['covered']:5} of {n['count']:<5}{n['percent']:6.1f} %")
print(f"{'all':26}{reached:5} of {total:<5}{100 * reached / total:6.1f} %")
sys.exit(reached / total < 0.9)
PY
