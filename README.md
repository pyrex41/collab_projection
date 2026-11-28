# CollabCanvas — Semantic Futamura Projection

A real-time multiplayer collaborative design canvas and AI Canvas Agent built using **Semantic Futamura Projection** (`semantic-co-design`) and **declarative logic programming backpressure** (Shen Prolog + Maude + Hegel).

## Architecture Overview

Instead of hand-writing conflict resolution and layout math in JavaScript, we write the core behavioral specifications once in **pure Shen**, verify them formally, and specialize them via the **First Futamura Projection** (`semantic-co-design/tool/pe.py` + `tool/wasm.py`) into **import-free WebAssembly modules** executed identically by both the collaborative server and the browser client:

1. **Declarative Logic Programming Backpressure Gate (`spec/goals.shen`)**
   - Written in Shen's built-in Prolog (`defprolog`).
   - Encodes every MVP requirement, rubric criterion, conflict/persistence scenario, feature tier count (`>=3 Tier 1`, `>=2 Tier 2`, `>=1 Tier 3`), AI command breadth (`>=8` across 4 categories, `<2000ms`), and geometric layout constraints (`valid_login_form`, `valid_horizontal_row`, `pairwise_disjoint`).
   - Consumes evidence facts emitted by automated checks (`evidence/*.json` -> `evidence/facts.shen`) and fails deterministically until `(prolog? (all_goals_satisfied))` holds.

2. **Multiplayer Sync & Conflict Resolution Kernel (`spec/sync_kernel/`)**
   - Pure Shen state machine (`spec.shen`) implementing **deterministic LWW (Last-Write-Wins) on `(Ts, Actor)` total order**, **monotonic tombstones** (Delete-vs-Edit safety — deleted objects never resurrect), **unique object IDs** (Create Collision safety), and a **durable commit boundary** (`disk-write` acknowledged before `applied`, full reload on `restart`).
   - Specialized to `build/sync_kernel.wasm` (import-free WebAssembly) and verified across 4 rungs:
     - `shen-jit` step-by-step refinement (`shen-jit == native == WASM`)
     - Deterministic simulator (`tool/sim`, 150 seeds with crashes/drops/dups) + 4 Shen invariants + 3 liveness witnesses
     - **Maude** exhaustive state-space search (`tool/maude`) with 0 traps and 100% simulator agreement
     - **Hegel** property-based falsification & shrinking (`tool/sim/hegel`), killing all 3 seeded mutants (`ack-before-durable`, `resurrect-deleted`, `allow-stale-overwrite`).

3. **Canvas & AI Layout Engine (`spec/canvas_engine/`)**
   - Pure Shen specification (`spec.shen`) compiled via First Futamura Projection into `build/canvas_engine.wasm` (3.3 KB import-free WASM).
   - Provides O(1) per-object LWW conflict resolution (`lww`), snap-to-grid (`snap`), alignment (`align`), row/column auto-layout (`autolayout`), grid placement (`grid`), and pairwise disjointness (`disjoint`).
   - Loaded identically in Node.js (`server/wasmEngine.js`) and the browser (`public/wasmClient.js`).

4. **Thin Collaborative Host & AI Agent (`server/`)**
   - `server/index.js`: HTTP + WebSocket (`/ws`) server with scrypt + HMAC-SHA256 authentication, protected routes, live cursors, presence awareness, and offline-queue reconciliation.
   - `server/store.js`: SQLite (`node:sqlite`, WAL mode) persistence for users, LWW objects/tombstones, comments, and version snapshots.
   - `server/aiAgent.js`: AI Canvas Agent supporting 12+ natural language commands across creation, manipulation, layout, and complex multi-step compositions (login form, navigation bar, card layout), verified for pairwise disjointness in WASM and Prolog.

5. **60 FPS Multiplayer Canvas Client (`public/`)**
   - HTML5 Canvas with smooth pan/zoom, rectangles, circles, lines, formatted text, multi-select (Shift+click & drag marquee), move/resize/rotate transforms, layers panel, color palette, undo/redo, keyboard shortcuts, PNG/SVG export, grouping, copy/paste, WASM snap-to-grid, WASM alignment, WASM auto-layout, comments, and version history.

## Conflict Resolution Strategy

We use **Deterministic Last-Write-Wins (LWW) with Monotonic Tombstones**, formally specified in `spec/sync_kernel/spec.shen` and compiled to WASM:
- Every mutation carries `(ts, actor)` where `ts` is a monotonic timestamp and `actor` is the user's unique numeric ID.
- Upserts to a live object apply iff `(ts, actor) > (curTs, curActor)`.
- Deletes at `ts >= curTs` transition the object to `deleted` (tombstone); once tombstoned, subsequent edits return `tombstoned` and never resurrect ghost objects.
- Because both the server and browser run the exact same compiled `canvas_engine.wasm`, all replicas converge deterministically to identical state.

## Local Setup & Running

### Prerequisites
- Node.js 24+ (for built-in `node:sqlite` and `WebAssembly`)
- Nix (optional, only needed to recompile Shen specs or run `shen-jit` / Maude / Hegel verification via `semantic-co-design`)

### Run Locally
```sh
npm install
npm start
# Open http://127.0.0.1:3000 in 2+ browser windows
```

### Run Full Verification & Prolog Backpressure Gate
```sh
npm run verify:sync     # Specialize & formally verify sync_kernel (sim, Maude, Hegel, mutants)
npm run verify:canvas   # Specialize & verify canvas_engine WASM
npm run verify:e2e      # Live multi-user E2E, conflict, persistence, perf, AI & Prolog layout tests
npm run backpressure    # Run Shen Prolog declarative completeness gate (spec/goals.shen)
```

### Deploy
Ready to deploy via `Dockerfile` or `render.yaml` on Render, Fly.io, or any Docker host.
