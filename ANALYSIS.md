# Performance Analysis & Comparison (`collab_projection` vs `pyrex41/ph-beam`)

This document records:
1. A technical breakdown of **`collab_projection`**'s measured performance, headroom, and remaining scaling bottlenecks.
2. An independent comparison against **`pyrex41/ph-beam`** (an earlier Elixir/Phoenix LiveView + PixiJS implementation of CollabCanvas built by earlier AI models).

---

## Part 1: Performance Analysis (`collab_projection`)

### 1. Measured Benchmarks
From `tests/verify_all.mjs` and `tests/perf_10k.mjs` on local loopback (Node.js 26, `node:sqlite` WAL mode, `build/canvas_engine.wasm`):

| Workload | Measured | Target | Margin |
|---|---:|---:|---|
| Cursor sync (6 concurrent WS users) | **0.47 ms** | < 50 ms | ~106× headroom |
| Object sync (6 concurrent WS users) | **0.74 ms** | < 100 ms | ~135× headroom |
| 10,500-object insert & persist (WASM LWW + SQLite WAL tx) | **43.81 ms** (~240k ops/s) | 10,000+ objects | Single atomic WAL tx |
| Off-screen WASM AABB culling over 10,500 objects | **0.31 ms** (77 visible, **99.3% culled**) | ≤ 5 ms, ≥ 90% culled | ~16× headroom |
| Batch-move 2,500 objects (WASM + SQLite WAL tx + WS broadcast) | **26.57 ms** | ≤ 100 ms | ~3.8× headroom |
| AI Canvas Agent (12 commands, max latency) | **0.97 ms** | < 2,000 ms | Deterministic WASM planner |

### 2. Why It Is Fast
- **Atomic SQLite WAL batching (`server/store.js`)**: Cached prepared statements (`_stmtGetObj`, `_stmtUpsertObj`, `_stmtDelObj`) and `BEGIN IMMEDIATE ... COMMIT` transactions avoid per-object autocommit fsync overhead (~50× speedup).
- **Two-stage Spatial Hash Grid + WASM AABB culling (`public/app.js`, `spec/canvas_engine/spec.shen`)**: A 256 px spatial hash grid narrows candidate objects to overlapping viewport cells before calling `canvas_engine.wasm`'s `cull` (`0.31 ms` across 10.5k objects).
- **Compact `batch_translate` wire protocol (`server/index.js`)**: Moving 2,500 objects broadcasts `{ ids, dx, dy, grid, ts, actor }` rather than 2,500 full JSON object payloads.
- **Capped sidebar DOM (`public/app.js`)**: `refreshPanels()` renders at most 80 layer rows instead of creating 10,000+ DOM nodes on every state delta.

### 3. Real Remaining Bottlenecks & Next Scaling Cliffs
Pushing past 10k objects toward **50k–100k+ objects** or **50+ concurrent users** would hit these limits next:
1. **Per-call JS ↔ WASM `BigInt64Array` boundary overhead**: Each `lwwDecide` / `cull` / `translate` call currently crosses JS → WASM one item at a time. At 100k+ objects, a bulk WASM buffer ABI (passing `N` items per call) would be ~10–20× faster.
2. **Full `rebuildSpatialIndex()` on every mutation**: `state.liveCache = null` currently rebuilds the entire spatial grid in O(N) after any single edit (~3–5 ms at 10k objects). Incremental cell updates (removing/inserting only mutated object IDs) would make single-object drags O(1).
3. **Initial room hydration (`init` JSON payload)**: Sending 10,500 objects as one JSON array on connect/reload is ~2–3 MB. At 50k+ objects, viewport-first chunked hydration or binary encoding (MessagePack/FlatBuffers) would be required.
4. **Zoomed-out worst case**: When a user zooms all the way out so all 10,500 objects are *inside* the viewport, culling cannot hide them and Canvas 2D draw calls become the bottleneck (~40–80 ms/frame). Fixing that requires level-of-detail (LOD) or WebGL instanced rendering.
5. **Single-process SQLite writer**: `node:sqlite` WAL handles ~240k batched ops/s on one node, but horizontal multi-region scaling would require wiring the verified 2-node `crdt_replica.wasm` gossip protocol between multiple server instances.

---

## Part 2: Comparison — `collab_projection` vs `pyrex41/ph-beam`

Both repositories solve the same **CollabCanvas** specification, built ~1 year apart with contrasting paradigms: **`pyrex41/ph-beam`** is a feature-rich Elixir/Phoenix LiveView + PixiJS + multi-LLM web application, whereas **`collab_projection`** is a minimal, formally verified **Semantic Futamura Projection** system where core sync, CRDT, and geometry/culling semantics are written once in pure Shen, model-checked/falsified, and compiled to import-free WASM shared identically by server and browser.

### 1. Stack & Architecture

| Dimension | `pyrex41/ph-beam` | `collab_projection` |
|---|---|---|
| **Backend** | Elixir 1.15+ / Phoenix 1.8 / LiveView 1.1 / Bandit | Node.js 24+ (`node:http`, `node:sqlite`, `node:crypto`) + `ws` |
| **Core Semantics** | Hand-written Elixir (`canvases.ex`, `ai/layout.ex`) + JS (`canvas_manager.js`) | Pure **Shen** specs (`spec/sync_kernel/`, `spec/crdt_replica/`, `spec/canvas_engine/`) specialized via First Futamura Projection into **3 import-free WASM modules** (`26 KB`, `8.5 KB`, `3.9 KB`) shared identically by server & browser |
| **Frontend & Rendering** | PixiJS v8 (WebGL 2D), Vite 7, Tailwind CSS 4.1, LiveView JS hooks | Zero-build vanilla ES modules + HTML5 Canvas 2D + 256 px Spatial Hash Grid + WASM AABB culling |
| **Sync & Conflict Model** | **Pessimistic object locking** (`locked_by`, `locked_at`, 10-min TTL) + Phoenix PubSub & Presence | **Deterministic LWW Join-Semilattice CvRDT with Monotonic Tombstones** (`(Rank, Ts, Actor, Val)`), proven idempotent/commutative/associative and shared via `canvas_engine.wasm` |
| **Persistence & Auth** | SQLite via Ecto 3.13 (16 migrations); Auth0 (`ueberauth_auth0`) | Built-in `node:sqlite` WAL + cached prepared statements + `BEGIN IMMEDIATE` batches; `scrypt` + HMAC-SHA256 |
| **Deployment / Nix** | 112-LOC `Dockerfile` + Fly.io `fly.toml`; **no Nix** | 10-LOC `Dockerfile`, `render.yaml`, **`flake.nix`** pinning `tizoc/shen-jit v0.13`, and **NixOS multi-VM tests** (`nix/vm.nix`) |

### 2. Codebase Size, Complexity & Structure

| Metric | `pyrex41/ph-beam` (`collab_canvas/`) | `collab_projection` |
|---|---|---|
| **Files / LOC** | 206 files, **~45,000+ LOC** (incl. `4,228` LOC `canvas_live.ex`, `4,394` LOC `canvas_manager.js`, `2,594` LOC `ai/agent.ex` + `1,931` LOC `.backup` in tree) | **35 files**, **~4,757 LOC** (~10× smaller; largest file `public/app.js` at 822 LOC) |
| **Dependencies** | 22 Hex + 11 npm deps | **1 npm dep** (`ws`), zero frontend bundler/framework deps |
| **Separation of Concerns** | Phoenix contexts conceptually clean, but `canvas_live.ex` and `canvas_manager.js` grew into >4k-line god-files | Strict **spec vs. thin host** boundary: ~924 LOC pure Shen specs compiled to WASM; thin Node/browser I/O shells |

### 3. Verification, Performance & AI Agent

| Dimension | `pyrex41/ph-beam` | `collab_projection` |
|---|---|---|
| **Formal Verification & Backpressure** | None (24 ExUnit files with 104/114 AI tests passing per `TEST_SUMMARY.md`, 45 Vitest, Puppeteer scripts) | **Maude** exhaustive search (1,655 states, 0 traps), `shen-jit v0.13` algebraic laws & step refinement, **Hegel** shrinking falsification (caught a real stale-gossip anti-entropy bug; killed 5 seeded mutants), NixOS VM chaos tests (`SIGKILL`, `iptables DROP`, `tc netem`), and a **75-fact Shen Prolog backpressure gate** (`spec/goals.shen`) |
| **Scale & Viewport Culling** | Targeted 500–2,000 objects; **viewport culling disabled in production** (`canvas_manager.js:143-144`: *"Disable culling for now - it was causing objects to disappear during interactions"*) | Active 2-stage Spatial Hash Grid + `canvas_engine.wasm` AABB culling (**99.3% culled in 0.31 ms** across 10,500 objects), **43.81 ms** 10.5k SQLite WAL insert, **26.57 ms** 2,500-object batch move |
| **AI Agent** | Real multi-provider LLM function calling (**Claude 3.5 Sonnet, GPT-4o, Groq Llama 3.3 70B**), 19 tools, free-form phrasing, semantic positioning, voice input | **0.97 ms** deterministic WASM-backed planner across 12+ rubric command patterns with runtime WASM disjointness + Shen Prolog layout proofs (no external LLM HTTP client wired yet) |

### 4. Bottom-Line Tradeoffs
- **Where `collab_projection` is stronger**: ~10× smaller and cleaner architecture; zero server/client logic drift via shared Futamura WASM; true CRDT convergence under partitions, clock skew, and crashes; working 10k+ culling and batch moves; reproducible Nix flake + NixOS VM chaos tests; and deterministic Prolog backpressure.
- **Where `pyrex41/ph-beam` is stronger**: real multi-provider LLM function calling + voice input; richer Figma product surface (reusable Components/Instances, Shared Styles/Palettes, per-user persisted viewports, server-persisted undo history, Auth0 SSO); OTP/BEAM supervision & telemetry; and **PixiJS v8 WebGL rendering** (which scales better than Canvas 2D when thousands of objects are *simultaneously visible* in a zoomed-out viewport).
