# SPDX-License-Identifier: MIT
"""Print steps, score and token usage per task from a MobileWorld traj_logs directory.

Reads <dir>/<task>/traj.json and result.txt, the same files MobileWorld's site/bundle_trajs.py reads.
Writes summary.json next to the logs and prints a table. Prices are not applied here.
"""

import json
import os
import sys


def main(root: str) -> None:
    rows = []
    for task in sorted(os.listdir(root)) if os.path.isdir(root) else []:
        path = os.path.join(root, task)
        traj_file = os.path.join(path, "traj.json")
        if not os.path.isdir(path) or "_backup_" in task or not os.path.exists(traj_file):
            continue
        with open(traj_file) as f:
            data = json.load(f)
        entry = data.get("0", data)
        usage = entry.get("token_usage", {}) or {}
        result = ""
        result_file = os.path.join(path, "result.txt")
        if os.path.exists(result_file):
            with open(result_file) as f:
                result = f.read().strip()
        score = None
        for line in result.splitlines():
            if line.lower().startswith("score:"):
                try:
                    score = float(line.split(":", 1)[1])
                except ValueError:
                    pass
        rows.append({
            "task": task,
            "steps": len(entry.get("traj", [])),
            "score": score,
            "prompt_tokens": usage.get("prompt_tokens", 0) or 0,
            "completion_tokens": usage.get("completion_tokens", 0) or 0,
            "cached_tokens": usage.get("cached_tokens", 0) or 0,
        })
    total = {k: sum(r[k] for r in rows) for k in ("steps", "prompt_tokens", "completion_tokens", "cached_tokens")}
    passed = sum(1 for r in rows if (r["score"] or 0) >= 1)
    summary = {"tasks": len(rows), "passed": passed, "totals": total, "rows": rows}
    if os.path.isdir(root):
        with open(os.path.join(root, "summary.json"), "w") as f:
            json.dump(summary, f, indent=2)
    print(f"{'task':45s} {'steps':>5s} {'score':>5s} {'prompt':>10s} {'compl':>8s}")
    for r in rows:
        print(f"{r['task']:45s} {r['steps']:5d} {str(r['score']):>5s} {r['prompt_tokens']:10d} {r['completion_tokens']:8d}")
    print(f"tasks={len(rows)} passed={passed} steps={total['steps']} prompt_tokens={total['prompt_tokens']} "
          f"completion_tokens={total['completion_tokens']} cached_tokens={total['cached_tokens']}")


if __name__ == "__main__":
    main(sys.argv[1] if len(sys.argv) > 1 else "out/traj_logs/sample")
