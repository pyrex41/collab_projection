\\ ============================================================================
\\ CollabCanvas 2-Node Replicated CvRDT Kernel (Pure Shen -> Import-Free WASM)
\\
\\ Mathematical Join-Semilattice over (Rank, Ts, Actor, Val):
\\   Rank(free)    = 0
\\   Rank(live)    = 1
\\   Rank(deleted) = 2   (Tombstone dominates live even under clock skew!)
\\
\\ Properties:
\\   - Commutative, Associative, Idempotent join (crdt.merge)
\\   - Strong Eventual Consistency across partitions, drops, duplicates,
\\     reordering, clock skew, and crashes/restarts
\\
\\ State: [NodeId Loaded [Status Ts Actor Val] NextToken]
\\ ============================================================================

(define crdt.init
  NodeId _ -> [NodeId 0 [free 0 0 0] 0])

(define crdt.peer
  0 -> 1
  _ -> 0)

(define crdt.rank
  free -> 0
  live -> 1
  deleted -> 2)

\\ Strict total-order comparison on (Rank, Ts, Actor, Val): returns true if A >= B
(define crdt.ge?
  [S1 T1 A1 V1] [S2 T2 A2 V2] ->
    (let R1 (crdt.rank S1)
      (let R2 (crdt.rank S2)
        (if (> R1 R2) true
          (if (< R1 R2) false
            (if (> T1 T2) true
              (if (< T1 T2) false
                (if (> A1 A2) true
                  (if (< A1 A2) false
                    (not (< V1 V2)))))))))))

\\ Join-semilattice merge: commutative, associative, idempotent!
(define crdt.merge
  A B -> (if (crdt.ge? A B) A B))

(define crdt.same?
  [S1 T1 A1 V1] [S2 T2 A2 V2] ->
    (and (= S1 S2) (and (= T1 T2) (and (= A1 A2) (= V1 V2)))))

(define crdt.step
  [NodeId _ _ _] [restart] ->
    [[NodeId 0 [free 0 0 0] 0] [[read 0 0]]]
  [NodeId _ Cur Next] [loaded _ _ 1 S T A V] ->
    (let Merged (crdt.merge Cur [S T A V])
      [[NodeId 1 Merged Next]
       [[gossip (crdt.peer NodeId) (hd Merged) (hd (tl Merged)) (hd (tl (tl Merged))) (hd (tl (tl (tl Merged))))]]])
  [NodeId _ Cur Next] [loaded _ _ _ _ _ _ _] ->
    [[NodeId 1 Cur Next] []]
  [NodeId 0 Cur Next] [upsert _ _ _ _] ->
    [[NodeId 0 Cur Next] []]
  [NodeId 1 Cur Next] [upsert Req Ts Actor Val] ->
    (crdt.apply NodeId Cur Next Req [live Ts Actor Val])
  [NodeId 0 Cur Next] [del _ _ _] ->
    [[NodeId 0 Cur Next] []]
  [NodeId 1 Cur Next] [del Req Ts Actor] ->
    (crdt.apply NodeId Cur Next Req [deleted Ts Actor 0])
  [NodeId 0 Cur Next] [recv _ _ _ _ _] ->
    [[NodeId 0 Cur Next] []]
  [NodeId 1 Cur Next] [recv _ S T A V] ->
    (crdt.on-gossip NodeId Cur Next [S T A V])
  [NodeId 1 [S T A V] Next] [heal] ->
    [[NodeId 1 [S T A V] Next]
     [[gossip (crdt.peer NodeId) S T A V]]]
  State [heal] -> [State []]
  State [written _] -> [State []])

(define crdt.apply
  NodeId Cur Next Req Incoming ->
    (let Merged (crdt.merge Cur Incoming)
      (crdt.emit-local NodeId Cur Merged Next Req)))

(define crdt.emit-local
  NodeId Cur [S T A V] Next Req ->
    (if (crdt.same? Cur [S T A V])
        [[NodeId 1 Cur Next] [[reply Req S T A V]]]
        [[NodeId 1 [S T A V] (+ Next 1)]
         [[write Next 0 S T A V]
          [gossip (crdt.peer NodeId) S T A V]
          [reply Req S T A V]]]))

(define crdt.on-gossip
  NodeId Cur Next Incoming ->
    (let Merged (crdt.merge Cur Incoming)
      (crdt.emit-gossip NodeId Cur Incoming Merged Next)))

\\ Anti-entropy catch-up: if peer sent stale state (Cur > Incoming), push Cur back!
(define crdt.emit-gossip
  NodeId Cur Incoming [S T A V] Next ->
    (if (crdt.same? Cur [S T A V])
        (if (crdt.same? Incoming [S T A V])
            [[NodeId 1 Cur Next] []]
            [[NodeId 1 Cur Next] [[gossip (crdt.peer NodeId) S T A V]]])
        [[NodeId 1 [S T A V] (+ Next 1)]
         [[write Next 0 S T A V]]]))
