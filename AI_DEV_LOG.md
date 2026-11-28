# AI Development Log — CollabCanvas (Semantic Futamura Projection)

## 1. Tools & Workflow
- **Framework**: `semantic-co-design` (Shen partial evaluator `tool/pe.py`, C/WASM backend `tool/wasm.py`, deterministic simulator `tool/sim`, Maude translator `tool/maude.py`, Hegel property-based falsifier `tool/sim/hegel.py`).
- **Logic Programming Backpressure**: Shen's built-in Prolog (`defprolog` in `shen-jit 0.11`) in `spec/goals.shen` acting as a deterministic completeness oracle. Every build and test suite emits machine-verified evidence facts (`evidence/*.json`), and development iterates strictly until `(prolog? (all_goals_satisfied))` proves true.
- **Runtime**: Node.js 26 (`node:sqlite`, `ws`, native `WebAssembly`) + vanilla HTML5 Canvas loading the exact same Futamura-compiled import-free WASM binary (`build/canvas_engine.wasm`).

## 2. Effective Prompting & Specification Strategies
1. **Declarative Backpressure First**: Encoding the entire rubric as Shen Prolog goals (`goal_futamura`, `goal_mvp`, `goal_conflict_and_persistence`, `goal_advanced_features`, `goal_ai_agent`) before writing application code prevented feature drift and gave an immediate red-to-green checklist.
2. **Separating Pure Semantics from Thin Drivers**: Keeping conflict resolution (`sync.shen`), layout geometry (`canvas_engine/spec.shen`), and layout validity (`valid_login_form`, `valid_horizontal_row`) in pure Shen/Prolog let the specializer compile them to 3.3 KB–26 KB import-free WASM modules while keeping the Node/browser host thin and auditable.
3. **Mutant-Driven Verification**: Seeding three realistic multiplayer bugs (`ack-before-durable`, `resurrect-deleted`, `allow-stale-overwrite`) and requiring Hegel to automatically falsify and shrink every mutant proved our invariants had real teeth.
4. **Refinement as a Compiler Guard**: Running `check.refinement` immediately caught a subtle operator semantics mismatch (`>=` vs `<` in the partial evaluator) and a Delete-vs-Edit tie-break edge case in `inv.lww-monotonic` before a single line of server code was written.

## 3. Code Analysis
- **Specification & Formal Verification (~35%)**: `spec/goals.shen`, `spec/sync_kernel/{spec,invariants}.shen`, `spec/canvas_engine/spec.shen`, and verification harnesses.
- **Generated / Specialized Artifacts (Compiled from Shen)**: `build/sync_kernel.wasm` (26 KB, 876 lines of residual C) and `build/canvas_engine.wasm` (3.3 KB, 374 lines of residual C).
- **Thin Host, UI & E2E Tests (~65%)**: `server/` (HTTP/WS/SQLite/Auth/AI), `public/` (60 FPS Canvas UI + WASM loader), and `tests/verify_all.mjs`.
- Approximately 95% AI-assisted under human architectural direction and deterministic Prolog/Maude/Hegel backpressure.

## 4. Strengths & Limitations
- **Strengths**: Partial evaluation + formal invariants caught real concurrency bugs (LWW tie-breaking during Delete-vs-Edit) in seconds; compiling once to import-free WASM eliminated server/client drift completely; Prolog backpressure made "done" binary and auditable.
- **Limitations**: Fixed-shape state vectors in `tool/pe.py` require factoring unbounded collections (500+ canvas objects) into an O(1) per-object state machine (`canvas_engine.wasm`) paired with a multi-slot durable kernel (`sync_kernel.wasm`) for exhaustive Maude search.

## 5. Key Learnings
- **Deterministic backpressure beats ad-hoc testing**: Pairing an LLM coding agent with a Shen Prolog completeness gate, Maude model checker, and Hegel falsifier turns open-ended software engineering into a closed-loop proof search.
- **Executable specs scale to real web apps**: Import-free WASM is an ideal target for the First Futamura Projection — the exact same verified binary runs in `wasmtime`, Node.js, and the browser with zero runtime dependencies.
