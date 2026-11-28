\\ ============================================================================
\\ 2-Node Replicated CvRDT Invariants (Pure Shen)
\\
\\ A step is [Kind Node Event Effects [Up States Disks]].
\\ Each node's state is [NodeId Loaded [Status Ts Actor Val] Next].
\\ Each node's disk has at most one row [0 Status Ts Actor Val] (or empty []).
\\ ============================================================================

(define inv.rank
  free -> 0
  live -> 1
  deleted -> 2)

(define inv.reg-ge?
  [S1 T1 A1 V1] [S2 T2 A2 V2] ->
    (let R1 (inv.rank S1)
      (let R2 (inv.rank S2)
        (if (> R1 R2) true
          (if (< R1 R2) false
            (if (> T1 T2) true
              (if (< T1 T2) false
                (if (> A1 A2) true
                  (if (< A1 A2) false
                    (>= V1 V2))))))))))

(define inv.disk-reg
  [] -> [free 0 0 0]
  [[0 S T A V] | _] -> [S T A V])

\\ ---- Invariant 1: Tombstone never resurrects on any replica ----

(define inv.tombstone-never-resurrects
  Steps -> (inv.check-dead Steps false false))

(define inv.check-dead
  [] _ _ -> true
  [[_ _ _ _ [_ _ [D0 D1]]] | Steps] Dead0 Dead1 ->
    (let R0 (inv.disk-reg D0)
      (let R1 (inv.disk-reg D1)
        (let S0 (hd R0)
          (let S1 (hd R1)
            (if (or (and Dead0 (= S0 live)) (and Dead1 (= S1 live)))
                [violated tombstone-resurrected R0 R1]
                (inv.check-dead Steps (or Dead0 (= S0 deleted)) (or Dead1 (= S1 deleted))))))))
  [_ | Steps] Dead0 Dead1 -> (inv.check-dead Steps Dead0 Dead1))

\\ ---- Invariant 2: Durable state is monotonically non-decreasing in the lattice ----

(define inv.lattice-monotonic
  [[_ _ _ _ [_ _ [B0 B1]]] [K N E F [U S [A0 A1]]] | Steps] ->
    (if (and (inv.reg-ge? (inv.disk-reg A0) (inv.disk-reg B0))
             (inv.reg-ge? (inv.disk-reg A1) (inv.disk-reg B1)))
        (inv.lattice-monotonic [[K N E F [U S [A0 A1]]] | Steps])
        [violated lattice-regressed [B0 B1] [A0 A1]])
  _ -> true)

\\ ---- Invariant 3: Strong Eventual Consistency (Exact Quiescent Convergence) ----
\\ Tracks every [gossip Dest S T A V] emitted and clears it when Dest receives
\\ [recv _ S T A V]. At EVERY step where both nodes are up, loaded, and have
\\ zero undelivered gossip in flight, R0 MUST equal R1!

(define inv.remove-all
  _ [] -> []
  X [X | Xs] -> (inv.remove-all X Xs)
  X [Y | Xs] -> [Y | (inv.remove-all X Xs)])

(define inv.add-unique
  X Xs -> (if (element? X Xs) Xs [X | Xs]))

(define inv.collect-gossip
  _ [] Acc -> Acc
  Dest [[gossip Dest S T A V] | Effs] Acc ->
    (inv.collect-gossip Dest Effs (inv.add-unique [S T A V] Acc))
  Dest [_ | Effs] Acc -> (inv.collect-gossip Dest Effs Acc))

(define inv.sec-walk
  [] _ _ -> true
  [[deliver Node [recv _ S T A V] Effs [[true true] [[0 1 R0 _] [1 1 R1 _]] _]] | Steps] U0 U1 ->
    (let N0 (inv.collect-gossip 0 Effs (if (= Node 0) (inv.remove-all [S T A V] U0) U0))
      (let N1 (inv.collect-gossip 1 Effs (if (= Node 1) (inv.remove-all [S T A V] U1) U1))
        (if (and (= N0 []) (= N1 []))
            (if (= R0 R1) (inv.sec-walk Steps N0 N1) [violated diverged R0 R1])
            (inv.sec-walk Steps N0 N1))))
  [[_ _ _ Effs _] | Steps] U0 U1 ->
    (let N0 (inv.collect-gossip 0 Effs U0)
      (let N1 (inv.collect-gossip 1 Effs U1)
        (inv.sec-walk Steps N0 N1))))

(define inv.converges-after-heal
  Steps -> (inv.sec-walk Steps [] []))
