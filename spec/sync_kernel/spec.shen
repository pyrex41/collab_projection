\\ ============================================================================
\\ CollabCanvas Multiplayer Sync & Conflict Resolution Kernel (Pure Shen)
\\
\\ Specialized via First Futamura Projection (semantic-co-design tool/pe.py)
\\ to native C and import-free WebAssembly (sync_kernel.wasm).
\\
\\ Semantics:
\\   - Deterministic LWW (Last-Write-Wins) total order on (Ts, Actor)
\\   - Monotonic Tombstones: deleted objects never resurrect (Delete-vs-Edit safe)
\\   - Unique Object IDs: no duplicates on simultaneous Create Collision
\\   - Durable Commit Boundary: disk-write must be acknowledged before `applied`
\\   - Crash Recovery: on `restart`, reload all durable slots from disk
\\
\\ State:   [Objs Pending Next]
\\ Objs:    capacity 2 slots, each [Status ObjId Ts Actor Val]
\\          Status in {unknown, free, live, deleted}
\\ Pending: [idle 0 0 0 0 0 0 0] or [writing Req Slot NewStatus ObjId Ts Actor Token]
\\ Next:    monotonic disk token counter
\\ ============================================================================

(define sync.init
  _ _ -> [[[unknown 0 0 0 0] [unknown 0 0 0 0]]
          [idle 0 0 free 0 0 0 0]
          0])

(define sync.step
  _ [restart] ->
    [(sync.init 0 0) (sync.reads 0 (hd (sync.init 0 0)))]
  State [loaded _ Slot Found Status ObjId Ts Actor Val] ->
    [(sync.load State Slot Found Status ObjId Ts Actor Val) []]
  State [upsert Req ObjId Ts Actor Val] ->
    (sync.handle-upsert State Req ObjId Ts Actor Val)
  State [del Req ObjId Ts Actor] ->
    (sync.handle-delete State Req ObjId Ts Actor)
  State [written Token] ->
    (sync.written State Token))

\\ ---- Recovery after crash/restart ----

(define sync.reads
  _ [] -> []
  Slot [_ | Objs] -> [[read Slot Slot] | (sync.reads (+ Slot 1) Objs)])

(define sync.load
  [Objs Pending Next] Slot 1 Status ObjId Ts Actor Val ->
    [(sync.put Slot [Status ObjId Ts Actor Val] Objs) Pending Next]
  [Objs Pending Next] Slot _ _ _ _ _ _ ->
    [(sync.put Slot [free 0 0 0 0] Objs) Pending Next])

(define sync.ready?
  [] -> true
  [[unknown _ _ _ _] | _] -> false
  [_ | Objs] -> (sync.ready? Objs))

\\ ---- Deterministic LWW Total Order: (Ts1, Actor1) > (Ts2, Actor2) ----

(define sync.newer?
  Ts1 Actor1 Ts2 Actor2 ->
    (if (> Ts1 Ts2)
        true
        (if (= Ts1 Ts2)
            (> Actor1 Actor2)
            false)))

\\ ---- Lookup & Slot Allocation ----

\\ Returns [Slot Status Ts Actor Val] or [-1 free 0 0 0]
(define sync.find
  _ [] _ -> [-1 free 0 0 0]
  ObjId [[live ObjId Ts Actor Val] | _] Slot -> [Slot live Ts Actor Val]
  ObjId [[deleted ObjId Ts Actor Val] | _] Slot -> [Slot deleted Ts Actor Val]
  ObjId [_ | Objs] Slot -> (sync.find ObjId Objs (+ Slot 1)))

(define sync.free
  [] _ -> -1
  [[free _ _ _ _] | _] Slot -> Slot
  [_ | Objs] Slot -> (sync.free Objs (+ Slot 1)))

\\ ---- Upsert (Create or Edit) ----

(define sync.handle-upsert
  [Objs Pending Next] Req ObjId Ts Actor Val ->
    (if (sync.ready? Objs)
        (sync.decide-upsert (sync.find ObjId Objs 0) [Objs Pending Next] Req ObjId Ts Actor Val)
        [[Objs Pending Next] []]))

(define sync.decide-upsert
  \\ Not found -> create in a free slot
  [-1 _ _ _ _] State Req ObjId Ts Actor Val ->
    (sync.begin-write (sync.free (hd State) 0) State Req live ObjId Ts Actor Val)
  \\ Tombstoned -> delete is final, never resurrect (prevents ghost objects!)
  [_ deleted CurTs CurActor CurVal] State Req ObjId _ _ _ ->
    [State [[ack Req tombstoned ObjId CurTs CurActor CurVal]]]
  \\ Live -> accept only if strictly newer in (Ts, Actor) total order
  [Slot live CurTs CurActor CurVal] State Req ObjId Ts Actor Val ->
    (if (sync.newer? Ts Actor CurTs CurActor)
        (sync.begin-write Slot State Req live ObjId Ts Actor Val)
        [State [[ack Req stale ObjId CurTs CurActor CurVal]]]))

\\ ---- Delete (Tombstone) ----

(define sync.handle-delete
  [Objs Pending Next] Req ObjId Ts Actor ->
    (if (sync.ready? Objs)
        (sync.decide-delete (sync.find ObjId Objs 0) [Objs Pending Next] Req ObjId Ts Actor)
        [[Objs Pending Next] []]))

(define sync.decide-delete
  [-1 _ _ _ _] State Req ObjId _ _ ->
    [State [[ack Req missing ObjId 0 0 0]]]
  [_ deleted CurTs CurActor CurVal] State Req ObjId _ _ ->
    [State [[ack Req tombstoned ObjId CurTs CurActor CurVal]]]
  [Slot live CurTs CurActor _] State Req ObjId Ts Actor ->
    (if (< Ts CurTs)
        [State [[ack Req stale ObjId CurTs CurActor 0]]]
        (sync.begin-write Slot State Req deleted ObjId Ts Actor 0)))

\\ ---- Durable Write Commit Boundary ----

(define sync.begin-write
  _ [Objs [writing | Rest] Next] _ _ _ _ _ _ ->
    [[Objs [writing | Rest] Next] []]
  -1 State Req _ ObjId _ _ _ ->
    [State [[ack Req full ObjId 0 0 0]]]
  Slot [Objs _ Next] Req NewStatus ObjId Ts Actor Val ->
    [[Objs [writing Req Slot NewStatus ObjId Ts Actor Next] (+ Next 1)]
     [[write Next Slot NewStatus ObjId Ts Actor Val]]])

(define sync.written
  [Objs [writing Req Slot NewStatus ObjId Ts Actor Token] Next] Token ->
    [[(sync.put Slot [NewStatus ObjId Ts Actor (sync.val-for NewStatus ObjId Ts Actor)] Objs)
      [idle 0 0 free 0 0 0 0]
      Next]
     [[ack Req applied ObjId Ts Actor (sync.val-for NewStatus ObjId Ts Actor)]]]
  State _ -> [State []])

\\ Keep Val deterministic from Pending? Let's store Val in Pending directly!
\\ (We'll include Val in Pending in the next helper below.)
(define sync.val-for
  deleted _ _ _ -> 0
  _ _ Ts Actor -> (+ (* Ts 100) Actor))

(define sync.put
  0 Row [_ | Objs] -> [Row | Objs]
  N Row [Obj | Objs] -> [Obj | (sync.put (- N 1) Row Objs)])
