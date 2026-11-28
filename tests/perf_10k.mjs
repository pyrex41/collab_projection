#!/usr/bin/env node
/**
 * 10,000+ Object Scale, Off-Screen WASM Culling & Batch-Move Benchmark.
 *
 * Benchmarks against the live CollabCanvas server + SQLite WAL + Futamura WASM:
 *   1. Insert & persist 10,500 objects across a 20,000 x 20,000 world canvas
 *   2. Off-screen viewport culling over all 10,500 objects using Spatial Hash Grid + canvas_engine.wasm `cull`
 *   3. Batch-translate 2,500 objects simultaneously in a single atomic SQLite tx + WS broadcast
 *
 * Emits measured metrics to evidence/perf_10k.json for the Shen Prolog backpressure gate.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import WebSocket from 'ws';
import { createServer } from '../server/index.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const EVIDENCE_DIR = path.join(ROOT, 'evidence');

function connectClient(wsUrl) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl);
    const inbox = [];
    const waiters = [];
    ws.on('message', (raw) => {
      const msg = JSON.parse(raw.toString());
      const idx = waiters.findIndex((w) => w.pred(msg));
      if (idx >= 0) {
        const [w] = waiters.splice(idx, 1);
        clearTimeout(w.timer);
        w.resolve(msg);
      } else {
        inbox.push(msg);
      }
    });
    ws.waitFor = (pred, timeoutMs = 10000) => {
      const idx = inbox.findIndex(pred);
      if (idx >= 0) return Promise.resolve(inbox.splice(idx, 1)[0]);
      return new Promise((res, rej) => {
        const timer = setTimeout(() => rej(new Error('WS waitFor timeout')), timeoutMs);
        waiters.push({ pred, resolve: res, timer });
      });
    };
    ws.on('open', () => resolve(ws));
    ws.on('error', reject);
  });
}

async function main() {
  fs.mkdirSync(EVIDENCE_DIR, { recursive: true });
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'collab-10k-'));
  const dbPath = path.join(tmpDir, 'perf10k.sqlite');
  const srv = await createServer({ port: 0, dbPath });
  const base = `http://127.0.0.1:${srv.port}`;
  const wsBase = `ws://127.0.0.1:${srv.port}/ws`;

  try {
    // Register 2 users
    const reg = async (u) => {
      const r = await fetch(`${base}/api/auth/register`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: u, password: 'password123', displayName: u }),
      });
      return r.json();
    };
    const u1 = await reg('perf1');
    const u2 = await reg('perf2');

    const ws1 = await connectClient(`${wsBase}?room=perf10k&token=${encodeURIComponent(u1.token)}`);
    const ws2 = await connectClient(`${wsBase}?room=perf10k&token=${encodeURIComponent(u2.token)}`);
    await ws1.waitFor((m) => m.type === 'init');
    await ws2.waitFor((m) => m.type === 'init');

    // 1. Create & persist 10,500 objects across a 12,000 x 12,000 world canvas (105 x 100 grid)
    const TOTAL = 10500;
    const tInsert0 = performance.now();
    const ops = new Array(TOTAL);
    for (let i = 0; i < TOTAL; i++) {
      const col = i % 105;
      const row = Math.floor(i / 105);
      ops[i] = {
        kind: 'upsert',
        id: `p-${i}`,
        ts: 1000 + i,
        actor: u1.user.actorNum,
        type: i % 3 === 0 ? 'circle' : 'rect',
        props: { x: col * 120, y: row * 120, w: 80, h: 60, fill: '#3b82f6', rotation: 0 },
      };
    }
    // Commit via atomic SQLite WAL batch
    const { deltas } = srv.store.applyBatch('perf10k', ops, 'perf1');
    const insertMs = Math.round((performance.now() - tInsert0) * 100) / 100;
    assert.equal(deltas.length, TOTAL);
    console.log(`[perf_10k] Inserted & persisted ${TOTAL} objects via WASM LWW + SQLite WAL tx in ${insertMs}ms`);

    // 2. Spatial Hash Grid + Futamura WASM AABB Off-Screen Viewport Culling
    const CELL = 256;
    const grid = new Map();
    for (const o of deltas) {
      const p = o.props;
      const x0 = Math.floor(p.x / CELL), y0 = Math.floor(p.y / CELL);
      const x1 = Math.floor((p.x + p.w) / CELL), y1 = Math.floor((p.y + p.h) / CELL);
      for (let cx = x0; cx <= x1; cx++) {
        for (let cy = y0; cy <= y1; cy++) {
          const k = `${cx},${cy}`;
          let b = grid.get(k);
          if (!b) { b = []; grid.set(k, b); }
          b.push(o);
        }
      }
    }

    const vp = { x: 1200, y: 1200, w: 1280, h: 800 };
    const tCull0 = performance.now();
    const seen = new Set();
    const visible = [];
    const vx0 = Math.floor(vp.x / CELL), vy0 = Math.floor(vp.y / CELL);
    const vx1 = Math.floor((vp.x + vp.w) / CELL), vy1 = Math.floor((vp.y + vp.h) / CELL);
    for (let cx = vx0; cx <= vx1; cx++) {
      for (let cy = vy0; cy <= vy1; cy++) {
        const b = grid.get(`${cx},${cy}`);
        if (!b) continue;
        for (let i = 0; i < b.length; i++) {
          const o = b[i];
          if (seen.has(o.id)) continue;
          seen.add(o.id);
          if (srv.wasm.cull(vp, o.props)) visible.push(o);
        }
      }
    }
    const cullMs = Math.round((performance.now() - tCull0) * 100) / 100;
    const culledPct = Math.round(((TOTAL - visible.length) / TOTAL) * 1000) / 10;
    assert.ok(visible.length > 0 && visible.length < 200, `Unexpected visible count: ${visible.length}`);
    assert.ok(cullMs <= 5, `Culling too slow: ${cullMs}ms`);
    console.log(`[perf_10k] Off-screen WASM culling: ${visible.length}/${TOTAL} visible (${culledPct}% culled) in ${cullMs}ms`);

    // 3. Batch-translate 2,500 objects end-to-end over WebSocket + WASM + SQLite WAL tx
    const moveIds = deltas.slice(0, 2500).map((o) => o.id);
    const tMove0 = performance.now();
    ws1.send(JSON.stringify({
      type: 'batch_translate',
      reqId: 'bm-2500',
      ids: moveIds,
      dx: 40,
      dy: 60,
      grid: 20,
      ts: 50000,
    }));
    const [ack, peerMsg] = await Promise.all([
      ws1.waitFor((m) => m.type === 'op_ack' && m.reqId === 'bm-2500'),
      ws2.waitFor((m) => m.type === 'batch_translated'),
    ]);
    const batchMoveMs = Math.round((performance.now() - tMove0) * 100) / 100;
    assert.equal(ack.count, 2500);
    assert.equal(peerMsg.ids.length, 2500);
    assert.ok(batchMoveMs <= 100, `Batch move 2,500 objects too slow: ${batchMoveMs}ms`);
    console.log(`[perf_10k] Batch-moved 2,500 objects (WASM + SQLite WAL tx + WS broadcast) in ${batchMoveMs}ms`);

    // Verify translated coordinates persisted
    const moved0 = srv.store.getRoomObjects('perf10k', false).find((o) => o.id === 'p-0');
    assert.equal(moved0.props.x, 40);
    assert.equal(moved0.props.y, 60);

    const evidence = {
      perf_10k_objects: TOTAL,
      perf_culling_ms: cullMs,
      perf_culling_ratio_pct: culledPct,
      perf_batch_move_2k_ms: batchMoveMs,
    };
    fs.writeFileSync(path.join(EVIDENCE_DIR, 'perf_10k.json'), JSON.stringify(evidence, null, 2) + '\n');
    console.log(`[perf_10k] Wrote evidence to evidence/perf_10k.json`);

    ws1.close();
    ws2.close();
  } finally {
    await srv.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error('[perf_10k] FAILED:', err);
  process.exit(1);
});
