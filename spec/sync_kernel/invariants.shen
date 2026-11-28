\\ ============================================================================
\\ CollabCanvas Sync Kernel Invariants & Liveness Witnesses (Pure Shen)
\\
\\ A simulator step is [Kind Node Event Effects World].
\\ World is [Up States Disks].
\\ A durable disk row is [Slot Status ObjId Ts Actor Val].
\\ ============================================================================

\\ ---- State Invariant 1: No duplicate Object IDs on disk (Create Collision safety) ----

(define inv.unique-obj-ids
  [_ _ Disks] -> (inv.each-disk Disks))

(define inv.each-disk
  [] -> true
  [Rows | Disks] -> (and (inv.distinct (inv.obj-ids Rows)) (inv.each-disk Disks)))

(define inv.obj-ids
  [] -> []
  [[_ _ ObjId _ _ _] | Rows] -> [ObjId | (inv.obj-ids Rows)])

(define inv.distinct
  [] -> true
  [K | Ks] -> (and (not (element? K Ks)) (inv.distinct Ks)))

\\ ---- Trace Invariant 1: Every `applied` ack is already durable on disk ----

(define inv.ack-is-durable
  [] -> true
  [[_ _ _ [] _] | Steps] -> (inv.ack-is-durable Steps)
  [[_ Node _ Effects [_ _ Disks]] | Steps] ->
    (if (inv.acks-on-disk Effects (nth (+ Node 1) Disks))
        (inv.ack-is-durable Steps)
        [violated ack-not-durable Effects Disks])
  [_ | Steps] -> (inv.ack-is-durable Steps))

(define inv.acks-on-disk
  [] _ -> true
  [[ack _ applied ObjId Ts Actor _] | Effects] Rows ->
    (and (inv.has-row? ObjId Ts Actor Rows)
         (inv.acks-on-disk Effects Rows))
  [_ | Effects] Rows -> (inv.acks-on-disk Effects Rows))

(define inv.has-row?
  _ _ _ [] -> false
  ObjId Ts Actor [[_ _ ObjId Ts Actor _] | _] -> true
  ObjId Ts Actor [_ | Rows] -> (inv.has-row? ObjId Ts Actor Rows))

\\ ---- Trace Invariant 2: Tombstones are final (Delete-vs-Edit safety, no ghosts!) ----

(define inv.tombstone-final
  Steps -> (inv.check-tombstones Steps []))

(define inv.check-tombstones
  [] _ -> true
  [[_ _ _ _ [_ _ [Rows | _]]] | Steps] Dead ->
    (if (inv.none-resurrected? Dead Rows)
        (inv.check-tombstones Steps (inv.collect-deleted Rows Dead))
        [violated tombstone-resurrected Dead Rows]))

(define inv.none-resurrected?
  _ [] -> true
  Dead [[_ live ObjId _ _ _] | Rows] ->
    (and (not (element? ObjId Dead)) (inv.none-resurrected? Dead Rows))
  Dead [_ | Rows] -> (inv.none-resurrected? Dead Rows))

(define inv.collect-deleted
  [] Dead -> Dead
  [[_ deleted ObjId _ _ _] | Rows] Dead ->
    (if (element? ObjId Dead)
        (inv.collect-deleted Rows Dead)
        (inv.collect-deleted Rows [ObjId | Dead]))
  [_ | Rows] Dead -> (inv.collect-deleted Rows Dead))

\\ ---- Trace Invariant 3: LWW Monotonicity — durable (Ts, Actor) never goes backwards ----

(define inv.lww-monotonic
  [[_ _ _ _ [_ _ [Before | _]]] [K N E F [U S [After | _]]] | Steps] ->
    (if (inv.monotone-rows? Before After)
        (inv.lww-monotonic [[K N E F [U S [After | _]]] | Steps])
        [violated lww-regressed Before After])
  _ -> true)

(define inv.monotone-rows?
  [] _ -> true
  [[_ Status1 ObjId Ts1 Actor1 _] | Before] After ->
    (and (inv.row-at-least? Status1 ObjId Ts1 Actor1 After)
         (inv.monotone-rows? Before After)))

(define inv.row-at-least?
  _ _ _ _ [] -> false
  live ObjId Ts1 _ [[_ deleted ObjId Ts2 _ _] | _] -> (>= Ts2 Ts1)
  _ ObjId Ts1 Actor1 [[_ _ ObjId Ts2 Actor2 _] | _] ->
    (or (> Ts2 Ts1) (and (= Ts2 Ts1) (>= Actor2 Actor1)))
  Status1 ObjId Ts1 Actor1 [_ | Rows] -> (inv.row-at-least? Status1 ObjId Ts1 Actor1 Rows))

\\ ---- Liveness Witnesses (must be reachable!) ----

\\ Witness 1: Concurrent/stale edit is rejected cleanly after a newer edit commits.
(define wit.stale-rejected
  [] -> false
  [[output _ [ack _ stale _ _ _ _] _ _] | _] -> true
  [_ | Steps] -> (wit.stale-rejected Steps))

\\ Witness 2: Delete tombstones an object and a subsequent edit gets `tombstoned`.
(define wit.delete-beats-edit
  [] -> false
  [[output _ [ack _ tombstoned _ _ _ _] _ _] | _] -> true
  [_ | Steps] -> (wit.delete-beats-edit Steps))

\\ Witness 3: An object is created, node crashes, restarts, and durable row survives.
(define wit.survives-crash
  Steps -> (wit.crash-phase 0 Steps))

(define wit.crash-phase
  _ [] -> false
  0 [[output _ [ack _ applied _ _ _ _] _ _] | Steps] -> (wit.crash-phase 1 Steps)
  1 [[_ _ _ _ [[false] _ _]] | Steps] -> (wit.crash-phase 2 Steps)
  2 [[_ _ [restart] _ _] | Steps] -> (wit.crash-phase 3 Steps)
  3 [[_ _ _ _ [[true] _ [[[_ _ _ _ _ _] | _] | _]]] | _] -> true
  Phase [_ | Steps] -> (wit.crash-phase Phase Steps))
