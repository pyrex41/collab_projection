# CollabCanvas — Semantic Futamura Projection

A real-time multiplayer collaborative design canvas and AI Canvas Agent built in **two turns** using **Semantic Futamura Projection** (`semantic-co-design`), **declarative Shen Prolog backpressure** (`tizoc/shen-jit v0.13`), **Maude** exhaustive model checking, **Hegel** property-based falsification, and **Nix flakes + NixOS VM machine tests**.

## Live Demo & Screenshots

- **30-Second Video Demo**: [`demo/demo.mp4`](demo/demo.mp4) (captured live against local Chrome via `rodney` CLI + concurrent WebSocket peer `Bob (Peer)` + `ffmpeg`, reproducible via `node scripts/capture_demo.mjs`).
- **Performance Deep-Dive & Comparison vs `pyrex41/ph-beam`**: [`ANALYSIS.md`](ANALYSIS.md).

| Auth & Futamura WASM Ready | Multiplayer Cursor + AI Login Form |
|---|---|
| ![Login](demo/01_login.png) | ![AI Login Form](demo/02_ai_login_form.png) |

| AI Navbar, 3x3 Grid & Peer Shape | Inspector, Comments & Version History |
|---|---|
| ![AI Navbar and Grid](demo/03_ai_navbar_and_grid.png) | ![Multiplayer and Comments](demo/04_multiplayer_and_comments.png) |

| 10,018 Objects Live with WASM Off-Screen Culling |
|---|
| ![10k+ Objects Culled](demo/05_scale_10k_culled.png) |

## Architecture Overview

Instead of hand-writing conflict resolution, replication, and layout/culling math in JavaScript, the core behavioral semantics are authored once in **pure Shen**, formally verified, and specialized via the **First Futamura Projection** (`semantic-co-design/tool/pe.py` + `tool/wasm.py`) into **import-free WebAssembly modules** executed identically by both the collaborative server and the browser client:

1. **Declarative Logic-Programming Backpressure Gate (`spec/goals.shen`)**
   - Written in Shen's built-in Prolog (`defprolog`, evaluated on `tizoc/shen-jit v0.13`).
   - Encodes every MVP requirement, rubric criterion, conflict/persistence scenario, feature tier count (`>=3 Tier 1`, `>=2 Tier 2`, `>=1 Tier 3`), AI command breadth (`>=8` across 4 categories, `<2000ms`), 10k+ scale & culling targets, hardened 2-node CRDT proofs, Nix flake evaluation, and geometric layout constraints (`valid_login_form`, `valid_horizontal_row`, `pairwise_disjoint`).
   - Consumes machine-verified evidence (`evidence/*.json` -> `evidence/facts.shen`) and fails deterministically until `(prolog? (all_goals_satisfied))` proves true across all **9 goal sections (75 facts)**.

2. **Multiplayer Sync & Durable Commit Kernel (`spec/sync_kernel/` -> `build/sync_kernel.wasm`, 26 KB)**
   - Pure Shen state machine implementing deterministic LWW `(Ts, Actor)` ordering, monotonic tombstones, unique object IDs, and durable `disk-write` commit boundaries with crash recovery on `restart`.
   - Verified via `shen-jit` step-by-step refinement (210 distinct pairs), 150-seed simulation + 4 invariants + 3 liveness witnesses, **Maude** exhaustive search (1,655 states == 74 observations, 0 traps), and **Hegel** mutant killing (`ack-before-durable`, `resurrect-deleted`, `allow-stale-overwrite`).

3. **Hardened 2-Node Replicated CvRDT Kernel (`spec/crdt_replica/` -> `build/crdt_replica.wasm`, 8.5 KB)**
   - True mathematical join-semilattice over `(Rank, Ts, Actor, Val)` where `Rank(deleted) = 2 > Rank(live) = 1 > Rank(free) = 0`, guaranteeing tombstone finality even under arbitrary clock skew.
   - Proven **idempotent, commutative, and associative** directly in `tizoc/shen-jit v0.13`.
   - Verified across 240 simulated 2-node traces under partitions, drops, duplicates, reordering, clock skew, and crashes, plus **Hegel** falsification killing `asymmetric-tiebreak` (shrunk to 12 steps) and `drop-tombstone-on-merge` (shrunk to 9 steps).

4. **Canvas Geometry, AABB Culling & O(1) LWW Engine (`spec/canvas_engine/` -> `build/canvas_engine.wasm`, 3.9 KB)**
   - Pure Shen specification compiled to import-free WASM and loaded identically in Node.js (`server/wasmEngine.js`) and the browser (`public/wasmClient.js`).
   - Implements `lww`, `snap`, `align`, `autolayout`, `grid`, `disjoint`, `cull` (off-screen viewport AABB culling), and `translate` (batch translation + snap), with 28/28 `shen-jit == native == WASM` refinement checks.

5. **Thin Collaborative Host, SQLite WAL Batch Engine & 60 FPS Client (`server/`, `public/`)**
   - `server/store.js` + `server/index.js`: `node:sqlite` (WAL mode + cached prepared statements + atomic `BEGIN IMMEDIATE` batch commits), `scrypt` + HMAC-SHA256 auth, WebSocket `/ws` live cursors/presence, and compact `batch_translate`.
   - `server/aiAgent.js`: 12+ AI commands across creation, manipulation, layout, and complex multi-step compositions, verified by WASM disjointness and Shen Prolog layout proofs.
   - `public/app.js`: 60 FPS HTML5 Canvas with a 256px Spatial Hash Grid + `canvas_engine.wasm` off-screen culling, pan/zoom, 4 shape types + formatted text, multi-select, transforms, 7 Tier 1 + 3 Tier 2 + 3 Tier 3 Figma features, and offline-queue reconnection.

6. **Nix Flake, `tizoc/shen-jit v0.13` & NixOS VM Machine Tests (`flake.nix`, `nix/`)**
   - `nix/shen-jit.nix`: Pins `tizoc/shen-jit v0.13` across `aarch64-darwin`, `aarch64-linux`, and `x86_64-linux`.
   - `nix/vm.nix` + `nix/vm-test.py`: Multi-VM NixOS test (`checks.<linux>.collab-vm`) testing real `systemctl kill -s KILL` + SQLite WAL crash recovery, `iptables` network partitions, and `tc netem` delay/packet loss.

## Measured Performance & Verification Results

| Check | Result |
|---|---|
| 6 concurrent users cursor / object sync | **0.47 ms** / **0.74 ms** (targets: <50 ms / <100 ms) |
| 10,500 objects insert & persist (WASM LWW + SQLite WAL tx) | **43.81 ms** |
| Off-screen WASM AABB culling over 10,500 objects | **77 / 10,500 visible (99.3% culled) in 0.31 ms** |
| Batch-move 2,500 objects (WASM + SQLite WAL tx + WS broadcast) | **26.57 ms** |
| AI Canvas Agent (12 commands + simultaneous multi-user AI) | **0.97 ms max latency** (target: <2,000 ms) |
| Shen Prolog Backpressure Gate (`spec/goals.shen`) | **9/9 goal sections PASS (75/75 evidence facts)** |

## Conflict Resolution Strategy

Conflict resolution uses a **Deterministic LWW Join-Semilattice with Monotonic Tombstones** (`(Rank, Ts, Actor, Val)`), formally specified in Shen (`spec/sync_kernel/spec.shen`, `spec/crdt_replica/spec.shen`, `spec/canvas_engine/spec.shen`) and compiled to import-free WASM:
- Every mutation carries `(ts, actor)`. Live updates apply iff `(ts, actor) > (curTs, curActor)`.
- Tombstones (`deleted`) strictly dominate `live` (`Rank(deleted) = 2 > Rank(live) = 1`), preventing ghost resurrection under concurrent Delete-vs-Edit or arbitrary clock skew.
- Both server and browser execute the exact same compiled `canvas_engine.wasm`, guaranteeing deterministic convergence.

## How This Was Built (Two-Turn Process & Verbatim Prompts)

### Turn 1 (`a530f8f`) — Core Architecture, Futamura WASM & Prolog Backpressure

**Verbatim Prompt 1:**
> I want to use this semantic futamura idea in its purest form, repo gives an idea here. Use logic programming to declaratively define the constraints and goals and use that as deterministic backpressure to gauge success and completeness. https://github.com/pyrex41/semantic-co-design should give you the tools and framework to do this

**Process:**
1. Inspected `CollabCanvas (1).pdf`, `CollabCanvas Rubric (1).pdf`, and `semantic-co-design`'s partial evaluator (`tool/pe.py`), C/WASM backend (`tool/wasm.py`), deterministic simulator (`tool/sim`), Maude translator (`tool/maude.py`), and Hegel falsifier (`tool/sim/hegel.py`).
2. Authored `spec/goals.shen` first using Shen's built-in Prolog (`defprolog`) so every rubric and geometric layout requirement acted as red-to-green deterministic backpressure.
3. Authored and specialized `spec/sync_kernel/spec.shen` -> `build/sync_kernel.wasm` (26 KB) and `spec/canvas_engine/spec.shen` -> `build/canvas_engine.wasm` (3.3 KB). During verification, `check.refinement` immediately caught a `>=` vs `<` operator mismatch and `inv.lww-monotonic` caught a Delete-vs-Edit tie-break edge case before any server code was written.
4. Built the thin Node.js/SQLite/WebSocket host (`server/`), 12-command AI Canvas Agent (`server/aiAgent.js`), 60 FPS WASM-backed Canvas UI (`public/`), and full E2E verification suite (`tests/verify_all.mjs`), closing all 7 initial Prolog goal sections (64 facts).

### Turn 2 (`0b447e9`) — 10k+ Performance, Hardened 2-Node CvRDT, `shen-jit v0.13` & NixOS VM Tests

**Verbatim Prompt 2:**
> OK now i want you to dig into performance. What about 10k+ objects? culling objects off screen? batch moving thousands of objects? We probably need more failure modes to really pressure test the CRDT model too (though maybe not, with the right invariants and design). For any shen, use tizoc/shen-jit latest. Use nix / flakes, and consider the nix machine tests too. Nix is very usefull (see Geoff Huntley's blog on this)

**Process:**
1. Extended `spec/goals.shen` with two new declarative Prolog goal groups (`goal_scale_10k` and `goal_crdt_hardened`) so the gate went red until all 10k+ performance, culling, 2-node CRDT, and Nix flake/VM goals were proven.
2. Authored a 2-node replicated CvRDT kernel (`spec/crdt_replica/spec.shen` -> `build/crdt_replica.wasm`, 8.5 KB) with a formal `(Rank, Ts, Actor, Val)` join-semilattice and proved idempotency, commutativity, and associativity in `tizoc/shen-jit v0.13`.
3. Under Hegel property-based falsification, Hegel discovered a real anti-entropy edge case that 240 random seeds missed: a crashed/restarted node gossiping stale state to a newer peer did not trigger a catch-up reply. Adding catch-up push on stale `recv` and an exact in-flight-gossip SEC invariant resolved it, and Hegel then killed both seeded divergence mutants (`asymmetric-tiebreak` and `drop-tombstone-on-merge`).
4. Added `cull` (AABB viewport intersection) and `translate` directly to `spec/canvas_engine/spec.shen` -> `build/canvas_engine.wasm`, added SQLite WAL atomic transactions (`applyBatch`, `batchTranslate`) + Spatial Hash Grid culling in `public/app.js`, and benchmarked 10,500 objects + 2,500-object batch moves in `tests/perf_10k.mjs`.
5. Created `flake.nix`, `nix/shen-jit.nix` (pinning `tizoc/shen-jit v0.13`), and `nix/vm.nix` + `nix/vm-test.py` (multi-VM NixOS test with real `SIGKILL`, `iptables` partitions, and `tc netem` loss), and closed all 9 Prolog goal sections (75 facts) on `shen-jit v0.13`.

## Local Setup & Commands

```sh
npm install
npm start                 # Start CollabCanvas on http://127.0.0.1:3000

# Formal Verification, Benchmarks & Prolog Backpressure Gate
npm run verify:sync       # Specialize & verify sync_kernel (sim, Maude, Hegel, mutants)
npm run verify:crdt       # Specialize & verify 2-node CvRDT (laws, SEC, Hegel, mutants)
npm run verify:canvas     # Specialize & verify canvas_engine WASM (including AABB culling)
npm run verify:e2e        # Live multi-user E2E, conflict, persistence, AI & Prolog layout checks
npm run verify:perf10k    # 10,500-object scale, WASM culling & 2,500-object batch-move benchmark
npm run backpressure      # Run Shen Prolog declarative completeness gate (spec/goals.shen)

# Nix Flake & NixOS VM Machine Test
nix develop               # Dev shell with tizoc/shen-jit v0.13, Maude, Clang, LLD, Node 24
nix build .#checks.aarch64-darwin.prolog-goals-syntax
nix build .#checks.x86_64-linux.collab-vm -L   # On Linux with KVM
```
