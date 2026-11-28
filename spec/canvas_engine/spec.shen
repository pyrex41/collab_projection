\\ ============================================================================
\\ CollabCanvas O(1) LWW Resolver & Geometric Layout Engine (Pure Shen)
\\
\\ Specialized via First Futamura Projection (semantic-co-design tool/pe.py)
\\ into import-free WebAssembly (build/canvas_engine.wasm) shared by BOTH
\\ the collaborative server (AI agent & sync) and the browser canvas client!
\\ ============================================================================

(define ce.init
  _ _ -> [0])

(define ce.step
  State [lww CurStatus CurTs CurActor OpKind OpTs OpActor] ->
    [State [(ce.lww CurStatus CurTs CurActor OpKind OpTs OpActor)]]
  State [snap X Y Grid] ->
    [State [(ce.snap X Y Grid)]]
  State [align Mode AX AY AW AH X Y W H] ->
    [State [(ce.align Mode AX AY AW AH X Y W H)]]
  State [autolayout Dir StartX StartY Index Gap W H] ->
    [State [(ce.autolayout Dir StartX StartY Index Gap W H)]]
  State [grid StartX StartY Index Cols Gap W H] ->
    [State [(ce.grid StartX StartY Index Cols Gap W H)]]
  State [disjoint X1 Y1 W1 H1 X2 Y2 W2 H2] ->
    [State [(ce.disjoint X1 Y1 W1 H1 X2 Y2 W2 H2)]]
  State [cull VX VY VW VH X Y W H] ->
    [State [(ce.cull VX VY VW VH X Y W H)]]
  State [translate X Y DX DY Grid] ->
    [State [(ce.translate X Y DX DY Grid)]])

\\ ---- 1. O(1) Per-Object LWW + Tombstone Conflict Resolver ----
\\ Matches sync_kernel semantics:
\\   - free + upsert -> applied live
\\   - free + del    -> missing free
\\   - deleted + *   -> tombstoned deleted (never resurrects!)
\\   - live + upsert -> applied if (OpTs, OpActor) > (CurTs, CurActor) else stale
\\   - live + del    -> applied deleted if OpTs >= CurTs else stale

(define ce.newer?
  Ts1 A1 Ts2 A2 ->
    (if (> Ts1 Ts2) true (if (= Ts1 Ts2) (> A1 A2) false)))

(define ce.lww
  free _ _ upsert OpTs OpActor -> [decision applied live OpTs OpActor]
  free _ _ del _ _ -> [decision missing free 0 0]
  deleted CurTs CurActor _ _ _ -> [decision tombstoned deleted CurTs CurActor]
  live CurTs CurActor upsert OpTs OpActor ->
    (if (ce.newer? OpTs OpActor CurTs CurActor)
        [decision applied live OpTs OpActor]
        [decision stale live CurTs CurActor])
  live CurTs CurActor del OpTs OpActor ->
    (if (< OpTs CurTs)
        [decision stale live CurTs CurActor]
        [decision applied deleted OpTs OpActor]))

\\ ---- 2. Integer division & modulo helpers (pure Shen, no floating point) ----

(define ce.div-pos
  N D _ -> (/ (- N (shen.mod N D)) D))

(define ce.snap-pos
  V Grid ->
    (let Half (ce.div-pos Grid 2 0)
      (* (ce.div-pos (+ V Half) Grid 0) Grid)))

(define ce.snap1
  V Grid ->
    (if (< Grid 2)
        V
        (if (< V 0)
            (- 0 (ce.snap-pos (- 0 V) Grid))
            (ce.snap-pos V Grid))))

(define ce.snap
  X Y Grid -> [point (ce.snap1 X Grid) (ce.snap1 Y Grid)])

\\ ---- 3. Alignment Tools (Tier 2) ----

(define ce.half
  N -> (if (< N 0) (- 0 (ce.div-pos (- 0 N) 2 0)) (ce.div-pos N 2 0)))

(define ce.align
  left AX _ _ _ _ Y W H -> [box AX Y W H]
  right AX _ AW _ _ Y W H -> [box (- (+ AX AW) W) Y W H]
  centerx AX _ AW _ _ Y W H -> [box (+ AX (ce.half (- AW W))) Y W H]
  top _ AY _ _ X _ W H -> [box X AY W H]
  bottom _ AY _ AH X _ W H -> [box X (- (+ AY AH) H) W H]
  centery _ AY _ AH X _ W H -> [box X (+ AY (ce.half (- AH H))) W H])

\\ ---- 4. Auto-Layout (Tier 3) & AI Row/Stack Positioning ----

(define ce.autolayout
  row StartX StartY Index Gap W H ->
    [box (+ StartX (* Index (+ W Gap))) StartY W H]
  col StartX StartY Index Gap W H ->
    [box StartX (+ StartY (* Index (+ H Gap))) W H])

\\ ---- 5. Grid Layout (AI 3x3 grid & multi-column layouts) ----

(define ce.grid
  StartX StartY Index Cols Gap W H ->
    (let SafeCols (if (< Cols 1) 1 Cols)
      (let Row (ce.div-pos Index SafeCols 0)
        (let Col (- Index (* Row SafeCols))
          [box (+ StartX (* Col (+ W Gap)))
               (+ StartY (* Row (+ H Gap)))
               W H]))))

\\ ---- 6. Pairwise Disjointness Constraint (Non-Overlapping Check) ----

(define ce.disjoint
  X1 Y1 W1 H1 X2 Y2 W2 H2 ->
    (if (or (not (> (+ X1 W1) X2))
            (or (not (> (+ X2 W2) X1))
                (or (not (> (+ Y1 H1) Y2))
                    (not (> (+ Y2 H2) Y1)))))
        [verdict 1]
        [verdict 0]))

\\ ---- 7. Off-Screen Viewport AABB Culling (1 = visible, 0 = culled) ----

(define ce.cull
  VX VY VW VH X Y W H ->
    (if (or (< (+ X W) VX)
            (or (> X (+ VX VW))
                (or (< (+ Y H) VY)
                    (> Y (+ VY VH)))))
        [verdict 0]
        [verdict 1]))

\\ ---- 8. Batch Translation with Optional Grid Snap ----

(define ce.translate
  X Y DX DY Grid ->
    (ce.snap (+ X DX) (+ Y DY) Grid))
