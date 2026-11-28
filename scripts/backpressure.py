#!/usr/bin/env python3
"""Aggregate real verification evidence into Shen Prolog facts and run the backpressure gate."""
import json
import os
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
EVIDENCE_DIR = ROOT / "evidence"
FACTS_SHEN = EVIDENCE_DIR / "facts.shen"
GOALS_SHEN = ROOT / "spec" / "goals.shen"
SCD_REPO = Path(os.environ.get("SEMANTIC_CO_DESIGN", "/Users/reuben/projects/semantic-co-design"))


def shen_val(v):
    if isinstance(v, bool):
        return "true" if v else "false"
    if isinstance(v, (int, float)):
        return str(int(v) if isinstance(v, int) or v.is_integer() else round(v, 3))
    return f'"{v}"'


def collect_facts():
    EVIDENCE_DIR.mkdir(parents=True, exist_ok=True)
    facts = {}
    for path in sorted(EVIDENCE_DIR.glob("*.json")):
        data = json.loads(path.read_text())
        if isinstance(data, dict):
            facts.update(data)
    lines = ["(set *evidence-facts* ["]
    for k, v in sorted(facts.items()):
        lines.append(f"  [{k} {shen_val(v)}]")
    lines.append("])")
    FACTS_SHEN.write_text("\n".join(lines) + "\n")
    return facts


def main():
    facts = collect_facts()
    print(f"[backpressure] Loaded {len(facts)} evidence facts from {EVIDENCE_DIR}")
    shen_jit = os.environ.get("SHEN_JIT")
    if shen_jit:
        cmd = [shen_jit, "eval", "-l", str(FACTS_SHEN), "-l", str(GOALS_SHEN), "-e", "(run-backpressure)"]
    else:
        cmd = [
            "nix", "develop", str(SCD_REPO), "-c",
            "shen-jit", "eval", "-l", str(FACTS_SHEN), "-l", str(GOALS_SHEN),
            "-e", "(run-backpressure)",
        ]
    proc = subprocess.run(cmd)
    sys.exit(proc.returncode)


if __name__ == "__main__":
    main()
