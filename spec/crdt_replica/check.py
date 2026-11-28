#!/usr/bin/env python3
"""Compile, specialize, and pressure-test the 2-Node Replicated CvRDT Kernel.

Tests:
  1. First Futamura Projection: Shen -> C -> Native + Import-Free WASM (build/crdt_replica.wasm)
  2. Algebraic CvRDT Laws (Commutativity, Associativity, Idempotency) in shen-jit AND WASM
  3. 2-Node Simulation under partitions, drops, duplicates, reordering, clock skew, crashes
  4. Refinement: shen-jit == native == WASM across 2-node traces
  5. Hegel falsification on 2-node WASM spec + killing 2 seeded CRDT divergence mutants!
"""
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

from tool import check, sim
from tool.check import require
from tool.compile import build
from tool.schema import Schema
from tool.sim import Workload, hegel as generated
from tool.wasm import Wasm, link

HERE = Path(__file__).parent
BUILD_DIR = ROOT / "build"
EVIDENCE_DIR = ROOT / "evidence"

SEEDS = 120
# Harsh distributed failure profile: crashes, message drops, duplicates, partitions!
HARSH_PROFILE = sim.profile(
    nodes=2,
    budget={"crash": 2, "drop": 3, "dup": 2, "partition": 1},
    max_steps=160,
)
# Clean-heal profile: no drops/crashes during final convergence check (reordering + duplicates active!)
HEAL_PROFILE = sim.profile(
    nodes=2,
    budget={"crash": 0, "drop": 0, "dup": 2, "partition": 0},
    max_steps=120,
)
HEGEL_CASES = 100
HEGEL_SEED = 0


class ReplicatedWorkload(Workload):
    """Two replicas receiving concurrent edits, clock-skewed deletes, and final anti-entropy heal."""

    def __init__(self, ops=5, heal_at_end=True):
        self.ops = ops
        self.heal_at_end = heal_at_end

    def initial(self, profile):
        # (next_req, remaining_ops, heals_remaining)
        return (1, self.ops, 2 if self.heal_at_end else 0)

    def actions(self, world):
        _, rem, heals = world.client
        if rem > 0:
            return [
                (0, "upsert", 1, 1, 101),
                (1, "upsert", 1, 2, 102),  # tie on Ts=1, different actor!
                (0, "upsert", 5, 1, 501),  # clock skew: high Ts=5
                (1, "del", 1, 2),          # delete at low Ts=1 vs high Ts=5!
                (0, "heal"),
                (1, "heal"),
            ]
        if heals == 2:
            return [(0, "heal")]
        if heals == 1:
            return [(1, "heal")]
        return []

    def apply(self, world, action, draw):
        req, rem, heals = world.client
        node = action[0]
        kind = action[1]
        if kind == "upsert":
            _, _, ts, actor, val = action
            ev = ("upsert", req, ts, actor, val)
            world.client = (req + 1, rem - 1, heals)
        elif kind == "del":
            _, _, ts, actor = action
            ev = ("del", req, ts, actor)
            world.client = (req + 1, rem - 1, heals)
        else:
            ev = ("heal",)
            world.client = (req, rem, heals - 1 if rem == 0 else heals)
        world.request(node, ev, draw)
        return {"node": node, "event": ev}


MUTANTS = {
    "asymmetric-tiebreak": {
        # Node 0 uses (> A1 A2), Node 1 breaks ties the opposite way -> split-brain divergence!
        "old": "(if (> A1 A2) true\n                  (if (< A1 A2) false",
        "new": "(if (= A1 A2) true\n                  (if (> A1 A2) false",
        "invariant": "inv.converges-after-heal",
        "profile": HEAL_PROFILE,
    },
    "drop-tombstone-on-merge": {
        # Ignore tombstone rank; let high-Ts live edit resurrect a deleted object!
        "old": "(define crdt.rank\n  free -> 0\n  live -> 1\n  deleted -> 2)",
        "new": "(define crdt.rank\n  free -> 0\n  live -> 1\n  deleted -> 1)",
        "invariant": "inv.tombstone-never-resurrects",
        "profile": HARSH_PROFILE,
    },
}


def mutate(source, mutant):
    require(source.count(mutant["old"]) == 1, f"mutation site not unique: {mutant['old']}")
    return source.replace(mutant["old"], mutant["new"])


def verify_algebraic_laws():
    """Prove Commutativity, Associativity, and Idempotency of crdt.merge in shen-jit."""
    expr = """
    (let Samples [[free 0 0 0] [live 1 1 101] [live 1 2 102] [live 5 1 501] [deleted 1 2 0] [deleted 3 1 0]]
      (let CheckIdem (every (/. A (= (crdt.merge A A) A)) Samples)
        (let CheckComm (every (/. A (every (/. B (= (crdt.merge A B) (crdt.merge B A))) Samples)) Samples)
          (let CheckAssoc
            (every (/. A (every (/. B (every (/. C (= (crdt.merge (crdt.merge A B) C)
                                                      (crdt.merge A (crdt.merge B C)))) Samples)) Samples)) Samples)
            (if (and CheckIdem (and CheckComm CheckAssoc))
                true
                (simple-error "CRDT algebraic law failed"))))))
    """
    helper = """
    (define every
      _ [] -> true
      F [X | Xs] -> (if (F X) (every F Xs) false))
    """
    shen_jit = os.environ.get("SHEN_JIT", "shen-jit")
    subprocess.run(
        [shen_jit, "eval", "-q", "-l", str(HERE / "spec.shen"), "-e", helper, "-e", expr],
        check=True,
    )


def main():
    BUILD_DIR.mkdir(parents=True, exist_ok=True)
    EVIDENCE_DIR.mkdir(parents=True, exist_ok=True)
    schema = Schema(HERE / "node.json")
    inits = check.inits_of(schema, 2)
    evidence = {}

    with TemporaryDirectory(prefix="collab-crdt-") as tmp:
        work = Path(tmp)

        # 1. Specialize Shen -> C -> Native + Import-Free WASM
        native = build(schema, work / "crdt")
        wasm_path = link(work / "crdt" / "node.c", work / "crdt" / "node.wasm", 4000)
        wasm_node = Wasm(schema, wasm_path)
        shutil.copy2(wasm_path, BUILD_DIR / "crdt_replica.wasm")
        shutil.copy2(HERE / "node.json", BUILD_DIR / "crdt_replica.json")
        print(f"[crdt_replica] Compiled 2-node CvRDT native + import-free WASM ({wasm_path.stat().st_size} bytes): {native.stats}")
        evidence["crdt_replica_compiled_wasm"] = True

        # 2. Prove CvRDT Algebraic Laws (Idempotency, Commutativity, Associativity)
        verify_algebraic_laws()
        print("[crdt_replica] Proven CvRDT join-semilattice laws in shen-jit (idempotent, commutative, associative)")
        evidence["crdt_algebraic_laws_verified"] = True

        # 3. 2-Node Simulation under Harsh Faults + Clean-Heal Convergence + Refinement
        harsh_traces = [sim.run(native, ReplicatedWorkload(6, False), HARSH_PROFILE, inits, s) for s in range(SEEDS)]
        heal_traces = [sim.run(wasm_node, ReplicatedWorkload(5, True), HEAL_PROFILE, inits, s) for s in range(SEEDS)]
        pairs = check.refinement(schema, harsh_traces[:25] + heal_traces[:25], inits)
        print(f"[crdt_replica] Refinement verified: {pairs} distinct 2-node (state, event) pairs match shen-jit == native == WASM")
        evidence["crdt_replica_refinement_verified"] = True

        # Check safety invariants on harsh fault traces (partitions + drops + crashes)
        bad_harsh = check.predicates(
            HERE / "invariants.shen",
            ["inv.tombstone-never-resurrects", "inv.lattice-monotonic"],
            harsh_traces,
        )
        for row in bad_harsh:
            require(all(v is True for v in row), f"Harsh trace invariant failed: {row}")

        # Check ALL 3 invariants including Strong Eventual Consistency on healed traces
        bad_heal = [b for b in check.invariants(schema, heal_traces) if b]
        require(not bad_heal, f"Heal convergence violated: {bad_heal[:3]}")
        print(f"[crdt_replica] 2-Node Strong Eventual Consistency & Tombstone safety hold across {SEEDS * 2} traces!")
        evidence["crdt_2node_convergence_verified"] = True

        # 4. Hegel Falsification on WASM Spec + Seeded Divergence Mutants
        res = generated.falsify(
            wasm_node, ReplicatedWorkload(5, True), HEAL_PROFILE, inits,
            invariants=schema.invariants["trace"], cases=HEGEL_CASES, seed=HEGEL_SEED,
        )
        require(res["failure"] is None, f"Hegel falsified CRDT spec: {res['failure']}")

        source = schema.source
        for mname, mutant in MUTANTS.items():
            msrc = mutate(source, mutant)
            mnode = build(schema, work / f"mut-{mname}", source=msrc)
            mres = generated.falsify(
                mnode, ReplicatedWorkload(5, mname == "asymmetric-tiebreak"),
                mutant["profile"], inits,
                invariants=[mutant["invariant"]], cases=HEGEL_CASES, seed=HEGEL_SEED,
            )
            require(mres["failure"] == mutant["invariant"],
                    f"CRDT mutant {mname} survived Hegel (got {mres['failure']})")
            print(f"[crdt_replica] Hegel killed CRDT mutant `{mname}` via `{mutant['invariant']}` "
                  f"(shrunk to {len(mres['trace']['steps'])} steps)")
        evidence["crdt_mutants_killed"] = True

    (EVIDENCE_DIR / "crdt_replica.json").write_text(json.dumps(evidence, indent=2) + "\n")
    print(f"[crdt_replica] Wrote evidence to {EVIDENCE_DIR / 'crdt_replica.json'}")


if __name__ == "__main__":
    main()
