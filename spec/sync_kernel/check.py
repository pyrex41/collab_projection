#!/usr/bin/env python3
"""Compile, specialize, simulate, model-check (Maude), and falsify (Hegel) the sync kernel.

Uses semantic-co-design's `tool` framework directly and emits:
  - build/sync_kernel.wasm  (import-free WebAssembly module for server & browser!)
  - build/sync_kernel.json  (manifest copy for runtime loading)
  - evidence/sync_kernel.json (facts for the Prolog backpressure gate)
"""
import json
import os
import shutil
import sys
from pathlib import Path
from tempfile import TemporaryDirectory

ROOT = Path(__file__).resolve().parent.parent.parent
SCD_REPO = Path(os.environ.get("SEMANTIC_CO_DESIGN", "/Users/reuben/projects/semantic-co-design"))
sys.path.insert(0, str(SCD_REPO))

from tool import check, maude, sim
from tool.check import require
from tool.compile import build
from tool.schema import Schema
from tool.sim import Workload, hegel as generated
from tool.wasm import Wasm, link

HERE = Path(__file__).parent
BUILD_DIR = ROOT / "build"
EVIDENCE_DIR = ROOT / "evidence"

SEEDS = 150
SEEDED = sim.profile(budget={"crash": 2, "drop": 2, "dup": 1}, max_steps=120)
BOUND = sim.profile(timed=False, budget={"crash": 1, "drop": 0, "dup": 0})
HEGEL_CASES = 120
HEGEL_SEED = 0

# Bounded action set exercising:
#  - Simultaneous edits (same obj, ts=1/2, actor=1/2)
#  - Stale overwrites (ts=1 after ts=2)
#  - Delete-vs-Edit (del at ts=2 vs upsert at ts=1 or ts=2)
#  - Create collision (obj=1 and obj=2)
ACTIONS_FULL = (
    ("upsert", 1, 1, 1, 101),
    ("upsert", 1, 2, 2, 202),
    ("upsert", 2, 1, 2, 102),
    ("del", 1, 2, 1),
)
ACTIONS_BOUND = (
    ("upsert", 1, 1, 1, 101),
    ("upsert", 1, 2, 2, 202),
    ("del", 1, 2, 1),
)


class CanvasWorkload(Workload):
    def __init__(self, ops=6, actions=ACTIONS_FULL):
        self.ops = ops
        self.action_set = actions

    def initial(self, profile):
        return (1, self.ops)  # (next_req_id, remaining)

    def actions(self, world):
        return list(self.action_set) if world.client[1] > 0 else []

    def apply(self, world, action, draw):
        req, remaining = world.client
        if action[0] == "upsert":
            _, obj_id, ts, actor, val = action
            event = ("upsert", req, obj_id, ts, actor, val)
        else:
            _, obj_id, ts, actor = action
            event = ("del", req, obj_id, ts, actor)
        world.request(0, event, draw)
        world.client = (req + 1, remaining - 1)
        return {"node": 0, "event": event}


def maude_workload(ops):
    rules = ["  op client : Nat Nat -> Thing [ctor] ."]
    for idx, action in enumerate(ACTIONS_BOUND):
        if action[0] == "upsert":
            _, obj_id, ts, actor, val = action
            ev = (f"cons(q('upsert), cons(i(N), cons(i({obj_id}), "
                  f"cons(i({ts}), cons(i({actor}), cons(i({val}), nil))))))")
        else:
            _, obj_id, ts, actor = action
            ev = (f"cons(q('del), cons(i(N), cons(i({obj_id}), "
                  f"cons(i({ts}), cons(i({actor}), nil)))))")
        rules.append(
            f"  rl [act-{idx}] : {{ client(N, s(M:Nat)) R }} => "
            f"{{ client(s(N), M:Nat) ev(0, {ev}) R }} ."
        )
    return {"rules": "\n".join(rules), "init": f"client(1, {ops})"}


MUTANTS = {
    "ack-before-durable": {
        "old": "[[write Next Slot NewStatus ObjId Ts Actor Val]]",
        "new": "[[write Next Slot NewStatus ObjId Ts Actor Val] [ack Req applied ObjId Ts Actor Val]]",
        "invariant": "inv.ack-is-durable",
    },
    "resurrect-deleted": {
        "old": "[_ deleted CurTs CurActor CurVal] State Req ObjId _ _ _ ->\n    [State [[ack Req tombstoned ObjId CurTs CurActor CurVal]]]",
        "new": "[Slot deleted CurTs CurActor CurVal] State Req ObjId Ts Actor Val ->\n    (sync.begin-write Slot State Req live ObjId Ts Actor Val)",
        "invariant": "inv.tombstone-final",
    },
    "allow-stale-overwrite": {
        "old": "(if (sync.newer? Ts Actor CurTs CurActor)\n        (sync.begin-write Slot State Req live ObjId Ts Actor Val)\n        [State [[ack Req stale ObjId CurTs CurActor CurVal]]])",
        "new": "(sync.begin-write Slot State Req live ObjId Ts Actor Val)",
        "invariant": "inv.lww-monotonic",
    },
}


def mutate(source, mutant):
    require(source.count(mutant["old"]) == 1, f"mutation site not unique: {mutant['old']}")
    return source.replace(mutant["old"], mutant["new"])


def main():
    BUILD_DIR.mkdir(parents=True, exist_ok=True)
    EVIDENCE_DIR.mkdir(parents=True, exist_ok=True)
    schema = Schema(HERE / "node.json")
    inits = check.inits_of(schema, 1)
    evidence = {}

    with TemporaryDirectory(prefix="collab-sync-") as tmp:
        work = Path(tmp)

        # 1. Specialize Shen -> C -> Native + Import-Free WASM
        native = build(schema, work / "spec")
        wasm_path = link(work / "spec" / "node.c", work / "spec" / "node.wasm", 4000)
        wasm_node = Wasm(schema, wasm_path)
        shutil.copy2(wasm_path, BUILD_DIR / "sync_kernel.wasm")
        shutil.copy2(HERE / "node.json", BUILD_DIR / "sync_kernel.json")
        print(f"[sync_kernel] Compiled native + import-free WASM ({wasm_path.stat().st_size} bytes): {native.stats}")
        evidence["sync_kernel_compiled_wasm"] = True

        # 2. Deterministic Simulation + Native == WASM == shen-jit Refinement
        traces_native = [sim.run(native, CanvasWorkload(6), SEEDED, inits, s) for s in range(SEEDS)]
        traces_wasm = [sim.run(wasm_node, CanvasWorkload(6), SEEDED, inits, s) for s in range(25)]
        require([sim.dumps(t) for t in traces_wasm] == [sim.dumps(t) for t in traces_native[:25]],
                "WASM and native traces diverged!")
        pairs = check.refinement(schema, traces_native[:40], inits)
        print(f"[sync_kernel] Refinement verified: {pairs} distinct (state, event) pairs match shen-jit == native == WASM")
        evidence["sync_kernel_refinement_verified"] = True

        # 3. Declarative Shen State & Trace Invariants + Witnesses
        bad = [b for b in check.invariants(schema, traces_native) if b]
        require(not bad, f"Invariant violations: {bad[:3]}")
        witness_names = ["wit.stale-rejected", "wit.delete-beats-edit", "wit.survives-crash"]
        found = check.predicates(schema.directory / schema.invariants["file"], witness_names, traces_native)
        counts = {name: sum(row[i] is True for row in found) for i, name in enumerate(witness_names)}
        for name, cnt in counts.items():
            require(cnt > 0, f"Witness not reached in simulation: {name}")
        print(f"[sync_kernel] All invariants hold across {SEEDS} seeds; witnesses reached: {counts}")
        evidence["sync_kernel_invariants_verified"] = True

        # 4. Maude Exhaustive Model Checking & Simulator Agreement
        modules = maude.step_module(schema.source)
        mpairs = check.maude_refinement(modules, schema, traces_native[:20])
        explored, reached, facts = check.maude_agreement(
            schema, native, CanvasWorkload(2, ACTIONS_BOUND), maude_workload(2), BOUND, inits
        )
        require(facts["maude_trap"] is None, f"Maude found a trap: {facts['maude_trap']}")
        require(explored == reached,
                f"Maude and simulator disagree: {len(reached - explored)} / {len(explored - reached)}")
        print(f"[sync_kernel] Maude verified: {mpairs} step pairs refine; "
              f"exhaustive search {facts['maude_states']} Maude states == {len(reached)} observations (0 traps)")
        evidence["sync_kernel_maude_verified"] = True

        # 5. Hegel Property-Based Falsification on WASM Spec + Seeded Mutants
        res = generated.falsify(
            wasm_node, CanvasWorkload(6), SEEDED, inits,
            invariants=schema.invariants["state"] + schema.invariants["trace"],
            cases=HEGEL_CASES, seed=HEGEL_SEED,
        )
        require(res["failure"] is None, f"Hegel falsified spec: {res['failure']}")
        print(f"[sync_kernel] Hegel verified WASM spec across {HEGEL_CASES} generated schedules (0 failures)")
        evidence["sync_kernel_hegel_verified"] = True

        source = schema.source
        for mname, mutant in MUTANTS.items():
            msrc = mutate(source, mutant)
            mnode = build(schema, work / f"mut-{mname}", source=msrc)
            mres = generated.falsify(
                mnode, CanvasWorkload(6), SEEDED, inits,
                invariants=[mutant["invariant"]], cases=HEGEL_CASES, seed=HEGEL_SEED,
            )
            require(mres["failure"] == mutant["invariant"],
                    f"Mutant {mname} survived Hegel (got {mres['failure']})")
            print(f"[sync_kernel] Hegel killed mutant `{mname}` via `{mutant['invariant']}` "
                  f"(shrunk to {len(mres['trace']['steps'])} steps)")
        evidence["sync_kernel_mutants_killed"] = True

    (EVIDENCE_DIR / "sync_kernel.json").write_text(json.dumps(evidence, indent=2) + "\n")
    print(f"[sync_kernel] Wrote evidence to {EVIDENCE_DIR / 'sync_kernel.json'}")


if __name__ == "__main__":
    main()
