# AI Development Log — CollabCanvas (Semantic Futamura Projection)

## 1. Tools & Workflow
- **Framework**: `semantic-co-design` (Shen partial evaluator `tool/pe.py`, C/WASM backend `tool/wasm.py`, deterministic simulator `tool/sim`, Maude translator `tool/maude.py`, Hegel property-based falsifier `tool/sim/hegel.py`).
- **Shen Runtime**: `tizoc/shen-jit v0.13` pinned via Nix flake (`nix/shen-jit.nix`, `flake.nix`).
- **Logic Programming Backpressure**: Shen's built-in Prolog (`defprolog`) in `spec/goals.shen` acting as a deterministic completeness oracle across 9 goal sections (75 machine-verified evidence facts).
- **Runtime & Deployment**: Node.js 24+/26 (`node:sqlite` WAL mode, `ws`, native `WebAssembly`), vanilla HTML5 Canvas loading the exact same Futamura-compiled `build/canvas_engine.wasm`, Docker (`Dockerfile`, `render.yaml`), and NixOS VM machine tests (`nix/vm.nix`, `nix/vm-test.py`).

## 2. Verbatim User Prompts & Iterative Process

### Turn 1 Prompt (`a530f8f`)
> I want to use this semantic futamura idea in its purest form, repo gives an idea here. Use logic programming to declaratively define the constraints and goals and use that as deterministic backpressure to gauge success and completeness. https://github.com/pyrex41/semantic-co-design should give you the tools and framework to do this

**Turn 1 Process**:
1. Encoded the entire CollabCanvas spec and rubric as Shen Prolog goals (`spec/goals.shen`) before writing application code, establishing an immediate red-to-green backpressure loop.
2. Authored pure Shen specs for multiplayer sync (`spec/sync_kernel/spec.shen`) and canvas geometry/LWW (`spec/canvas_engine/spec.shen`), specialized them to import-free WASM, and verified them via `shen-jit` refinement, 150-seed simulation, Maude exhaustive search (1,655 states), and Hegel mutant killing.
3. Built the thin Node.js/SQLite/WebSocket server, 12-command AI Canvas Agent, 60 FPS browser Canvas UI loading `canvas_engine.wasm`, and live E2E test suite, satisfying all 7 initial Prolog goal sections (64 facts).

### Turn 2 Prompt (`0b447e9`)
> OK now i want you to dig into performance. What about 10k+ objects? culling objects off screen? batch moving thousands of objects? We probably need more failure modes to really pressure test the CRDT model too (though maybe not, with the right invariants and design). For any shen, use tizoc/shen-jit latest. Use nix / flakes, and consider the nix machine tests too. Nix is very usefull (see Geoff Huntley's blog on this)

**Turn 2 Process**:
1. Added two new Prolog goal sections (`goal_scale_10k` and `goal_crdt_hardened`) to `spec/goals.shen` to enforce 10k+ scale, <=5 ms culling (>=90% culled), <=100 ms 2k+ batch moves, 2-node CvRDT convergence, and Nix flake/VM evaluation.
2. Authored `spec/crdt_replica/spec.shen` (a 2-node CvRDT join-semilattice over `(Rank, Ts, Actor, Val)` compiled to 8.5 KB import-free WASM) and proved idempotency, commutativity, and associativity in `tizoc/shen-jit v0.13`.
3. Ran Hegel property-based falsification under partitions, drops, duplicates, clock skew, and crashes; Hegel caught a real anti-entropy catch-up bug missed by 240 random seeds. After fixing stale-gossip catch-up push, Hegel verified the spec and killed both seeded divergence mutants (`asymmetric-tiebreak`, `drop-tombstone-on-merge`).
4. Added `cull` (AABB viewport intersection) and `translate` to `spec/canvas_engine/spec.shen` -> `build/canvas_engine.wasm`, upgraded `server/store.js` with cached prepared statements and atomic SQLite WAL batch transactions (`applyBatch`, `batchTranslate`), and added a 256px Spatial Hash Grid + WASM culling to `public/app.js`.
5. Benchmarked 10,500 objects (43.81 ms insert, 0.31 ms WASM culling at 99.3% culled, 26.57 ms 2,500-object batch move), created `flake.nix` + `nix/shen-jit.nix` (v0.13) + `nix/vm.nix` (`checks.x86_64-linux.collab-vm`), and closed all 9 Prolog goal sections (75 facts).

## 3. Code Analysis
- **Specifications, Prolog Goals & Formal Harnesses (~35%)**: `spec/goals.shen`, `spec/sync_kernel/`, `spec/crdt_replica/`, `spec/canvas_engine/`, `scripts/backpressure.py`.
- **Specialized Artifacts (Compiled from Shen)**: `build/sync_kernel.wasm` (26 KB), `build/crdt_replica.wasm` (8.5 KB), `build/canvas_engine.wasm` (3.9 KB).
- **Thin Host, UI, Benchmarks & Nix Packaging (~65%)**: `server/`, `public/`, `tests/{verify_all,perf_10k}.mjs`, `flake.nix`, `nix/`.
- Approximately 95% AI-assisted under human architectural direction and deterministic Prolog/Maude/Hegel backpressure.

## 4. Strengths & Limitations
- **Strengths**: Declarative Prolog backpressure + refinement + Maude + Hegel caught three real bugs automatically before deployment (`>=` vs `<` partial-evaluator semantics, Delete-vs-Edit tie-break monotonicity, and 2-node CRDT anti-entropy stale-gossip catch-up). Compiling once to import-free WASM eliminated server/browser logic drift completely.
- **Limitations**: Running the NixOS VM machine test (`checks.x86_64-linux.collab-vm`) requires a Linux host with KVM; on macOS arm64 the derivation evaluates cleanly and all non-VM checks run natively.

## 5. Key Learnings
- **Logic programming makes "done" binary and auditable**: Encoding requirements and geometric laws in Shen Prolog turns open-ended agent iteration into a closed-loop proof search.
- **Property-based shrinking finds what random seeds miss**: Hegel found a subtle multi-node crash+gossip divergence in seconds that passed 240 seeded simulation runs.
- **Nix flakes + import-free WASM lock down the whole stack**: Pinning `tizoc/shen-jit v0.13`, Maude, Clang, LLD, and NixOS VM tests in `flake.nix` makes both formal verification and deployment reproducible.
