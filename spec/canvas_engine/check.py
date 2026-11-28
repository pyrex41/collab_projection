#!/usr/bin/env python3
"""Compile, specialize, and verify the Canvas & AI Layout Engine (Shen -> C -> Import-Free WASM)."""
import json
import os
import shutil
import subprocess
import sys
from pathlib import Path
from tempfile import TemporaryDirectory

ROOT = Path(__file__).resolve().parent.parent.parent
SCD_REPO = Path(os.environ.get("SEMANTIC_CO_DESIGN", "/Users/reuben/projects/semantic-co-design"))
sys.path.insert(0, str(SCD_REPO))

from tool.check import require
from tool.compile import build
from tool.schema import Schema
from tool.wasm import Wasm, link

HERE = Path(__file__).parent
BUILD_DIR = ROOT / "build"
EVIDENCE_DIR = ROOT / "evidence"

TEST_CASES = [
    # LWW conflict resolution
    (("lww", "free", 0, 0, "upsert", 10, 1), ("decision", "applied", "live", 10, 1)),
    (("lww", "live", 10, 1, "upsert", 10, 2), ("decision", "applied", "live", 10, 2)),
    (("lww", "live", 10, 2, "upsert", 10, 1), ("decision", "stale", "live", 10, 2)),
    (("lww", "live", 10, 2, "upsert", 9, 99), ("decision", "stale", "live", 10, 2)),
    (("lww", "live", 10, 2, "del", 10, 1), ("decision", "applied", "deleted", 10, 1)),
    (("lww", "deleted", 10, 1, "upsert", 99, 99), ("decision", "tombstoned", "deleted", 10, 1)),
    # Snap-to-grid
    (("snap", 23, 37, 20), ("point", 20, 40)),
    (("snap", 110, 149, 20), ("point", 120, 140)),
    # Alignment
    (("align", "left", 100, 50, 200, 100, 300, 200, 80, 40), ("box", 100, 200, 80, 40)),
    (("align", "right", 100, 50, 200, 100, 300, 200, 80, 40), ("box", 220, 200, 80, 40)),
    (("align", "centerx", 100, 50, 200, 100, 300, 200, 80, 40), ("box", 160, 200, 80, 40)),
    (("align", "top", 100, 50, 200, 100, 300, 200, 80, 40), ("box", 300, 50, 80, 40)),
    (("align", "bottom", 100, 50, 200, 100, 300, 200, 80, 40), ("box", 300, 110, 80, 40)),
    (("align", "centery", 100, 50, 200, 100, 300, 200, 80, 40), ("box", 300, 80, 80, 40)),
    # Auto-layout
    (("autolayout", "row", 100, 200, 0, 16, 120, 40), ("box", 100, 200, 120, 40)),
    (("autolayout", "row", 100, 200, 2, 16, 120, 40), ("box", 372, 200, 120, 40)),
    (("autolayout", "col", 100, 200, 3, 12, 240, 40), ("box", 100, 356, 240, 40)),
    # 3x3 Grid
    (("grid", 100, 100, 0, 3, 20, 80, 80), ("box", 100, 100, 80, 80)),
    (("grid", 100, 100, 4, 3, 20, 80, 80), ("box", 200, 200, 80, 80)),
    (("grid", 100, 100, 8, 3, 20, 80, 80), ("box", 300, 300, 80, 80)),
    # Disjointness
    (("disjoint", 0, 0, 100, 50, 100, 0, 100, 50), ("verdict", 1)),
    (("disjoint", 0, 0, 100, 50, 50, 25, 100, 50), ("verdict", 0)),
    # Off-screen viewport AABB culling (1=visible, 0=culled)
    (("cull", 0, 0, 1280, 800, 100, 100, 80, 60), ("verdict", 1)),
    (("cull", 0, 0, 1280, 800, 5000, 5000, 80, 60), ("verdict", 0)),
    (("cull", 0, 0, 1280, 800, -200, 100, 80, 60), ("verdict", 0)),
    (("cull", 0, 0, 1280, 800, -40, 100, 80, 60), ("verdict", 1)),
    # Batch translation with optional snap
    (("translate", 100, 200, 35, -15, 0), ("point", 135, 185)),
    (("translate", 100, 200, 35, -15, 20), ("point", 140, 180)),
]


def shen_atom(x):
    return str(x) if isinstance(x, int) else x


def shen_list(xs):
    return "[" + " ".join(shen_atom(x) for x in xs) + "]"


def check_shen_refinement(spec_path):
    """Run all test cases directly in shen-jit and verify exact match."""
    checks = []
    for ev, exp in TEST_CASES:
        checks.append(
            f"(if (= (ce.step [0] {shen_list(ev)}) [[0] [{shen_list(exp)}]]) "
            f"true (simple-error \"refinement mismatch\"))"
        )
    expr = "(do " + " ".join(checks) + " true)"
    shen_jit = os.environ.get("SHEN_JIT", "shen-jit")
    subprocess.run([shen_jit, "eval", "-q", "-l", str(spec_path), "-e", expr], check=True)


def main():
    BUILD_DIR.mkdir(parents=True, exist_ok=True)
    EVIDENCE_DIR.mkdir(parents=True, exist_ok=True)
    schema = Schema(HERE / "node.json")
    init_state = (0,)
    evidence = {}

    with TemporaryDirectory(prefix="collab-ce-") as tmp:
        work = Path(tmp)
        native = build(schema, work / "ce")
        wasm_path = link(work / "ce" / "node.c", work / "ce" / "node.wasm", 4000)
        wasm_node = Wasm(schema, wasm_path)
        shutil.copy2(wasm_path, BUILD_DIR / "canvas_engine.wasm")
        shutil.copy2(HERE / "node.json", BUILD_DIR / "canvas_engine.json")
        print(f"[canvas_engine] Compiled native + import-free WASM ({wasm_path.stat().st_size} bytes): {native.stats}")
        evidence["canvas_engine_compiled_wasm"] = True

        for ev, expected in TEST_CASES:
            _, n_effs = native.step(init_state, ev)
            _, w_effs = wasm_node.step(init_state, ev)
            require(n_effs == (expected,), f"native mismatch on {ev}: got {n_effs}, want {(expected,)}")
            require(w_effs == (expected,), f"wasm mismatch on {ev}: got {w_effs}, want {(expected,)}")

        check_shen_refinement(HERE / "spec.shen")
        print(f"[canvas_engine] Verified {len(TEST_CASES)} test cases: shen-jit == native == WASM")
        evidence["canvas_engine_refinement_verified"] = True
        evidence["canvas_engine_culling_wasm"] = True

    (EVIDENCE_DIR / "canvas_engine.json").write_text(json.dumps(evidence, indent=2) + "\n")
    print(f"[canvas_engine] Wrote evidence to {EVIDENCE_DIR / 'canvas_engine.json'}")


if __name__ == "__main__":
    main()
