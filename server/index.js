/**
 * CollabCanvas Thin Collaborative Host (HTTP + WebSocket + Auth + SQLite + WASM).
 * All conflict resolution & layout math is delegated to build/canvas_engine.wasm.
 */
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebSocketServer } from 'ws';
import { CanvasWasmEngine } from './wasmEngine.js';
import { CollabStore } from './store.js';
import { AiCanvasAgent } from './aiAgent.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const PUBLIC_DIR = path.join(ROOT, 'public');
const BUILD_DIR = path.join(ROOT, 'build');

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.wasm': 'application/wasm',
  '.svg': 'image/svg+xml',
};

function readBody(req) {
  return new Promise((resolve, reject) => {
    let data = '';
    req.on('data', (chunk) => {
      data += chunk;
      if (data.length > 2 * 1024 * 1024) reject(new Error('Body too large'));
    });
    req.on('end', () => {
      try { resolve(data ? JSON.parse(data) : {}); }
      catch { reject(new Error('Invalid JSON')); }
    });
    req.on('error', reject);
  });
}

function sendJson(res, status, obj, extraHeaders = {}) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', ...extraHeaders });
  res.end(JSON.stringify(obj));
}

function extractToken(req) {
  const auth = req.headers.authorization || '';
  if (auth.startsWith('Bearer ')) return auth.slice(7).trim();
  const cookie = req.headers.cookie || '';
  const m = cookie.match(/(?:^|;\s*)collab_token=([^;]+)/);
  return m ? decodeURIComponent(m[1]) : null;
}

export async function createServer({
  port = Number(process.env.PORT || 3000),
  dbPath = path.join(ROOT, 'data', 'collab.sqlite'),
} = {}) {
  const wasm = await CanvasWasmEngine.load();
  const store = new CollabStore(dbPath, wasm);
  const ai = new AiCanvasAgent(wasm);

  // Room -> Set of { ws, user, cursor, selection }
  const rooms = new Map();
  const getRoom = (id) => {
    if (!rooms.has(id)) rooms.set(id, new Set());
    return rooms.get(id);
  };

  function broadcast(roomId, msg, exceptWs = null) {
    const raw = JSON.stringify(msg);
    for (const peer of getRoom(roomId)) {
      if (peer.ws !== exceptWs && peer.ws.readyState === 1) {
        peer.ws.send(raw);
      }
    }
  }

  function broadcastPresence(roomId) {
    const users = [...getRoom(roomId)].map((p) => ({
      id: p.user.id,
      displayName: p.user.displayName,
      color: p.user.color,
      actorNum: p.user.actorNum,
      cursor: p.cursor,
      selection: p.selection,
    }));
    broadcast(roomId, { type: 'presence', users });
  }

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
    const pathname = url.pathname;

    try {
      // ---- Health ----
      if (pathname === '/health') {
        return sendJson(res, 200, { ok: true, wasm: 'canvas_engine.wasm' });
      }

      // ---- Auth Endpoints ----
      if (pathname === '/api/auth/register' && req.method === 'POST') {
        const body = await readBody(req);
        const { user, token } = store.registerUser(body.username, body.password, body.displayName);
        return sendJson(res, 201, { user, token }, {
          'Set-Cookie': `collab_token=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Lax`,
        });
      }
      if (pathname === '/api/auth/login' && req.method === 'POST') {
        const body = await readBody(req);
        const { user, token } = store.loginUser(body.username, body.password);
        return sendJson(res, 200, { user, token }, {
          'Set-Cookie': `collab_token=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Lax`,
        });
      }
      if (pathname === '/api/auth/logout' && req.method === 'POST') {
        return sendJson(res, 200, { ok: true }, {
          'Set-Cookie': 'collab_token=; Path=/; HttpOnly; Max-Age=0; SameSite=Lax',
        });
      }
      if (pathname === '/api/auth/me' && req.method === 'GET') {
        const user = store.verifyToken(extractToken(req));
        if (!user) return sendJson(res, 401, { error: 'Unauthorized' });
        return sendJson(res, 200, { user });
      }

      // ---- Protected Room API Routes ----
      const roomMatch = pathname.match(/^\/api\/rooms\/([a-zA-Z0-9_-]+)\/(state|ai|comments|versions)(?:\/([a-zA-Z0-9_-]+)\/restore)?$/);
      if (roomMatch) {
        const user = store.verifyToken(extractToken(req));
        if (!user) return sendJson(res, 401, { error: 'Unauthorized' });
        const [, roomId, resource, subId] = roomMatch;

        if (resource === 'state' && req.method === 'GET') {
          return sendJson(res, 200, {
            roomId,
            objects: store.getRoomObjects(roomId, false),
            comments: store.getComments(roomId),
            versions: store.getVersions(roomId),
          });
        }
        if (resource === 'ai' && req.method === 'POST') {
          const t0 = performance.now();
          const body = await readBody(req);
          const objects = store.getRoomObjects(roomId, false);
          const result = await ai.plan(body.prompt, {
            objects,
            selectedIds: body.selectedIds || [],
            viewportCenter: body.viewportCenter || { x: 480, y: 320 },
            actorNum: user.actorNum,
          });
          const applied = [];
          for (const op of result.ops) {
            const r = store.applyOp(roomId, op, `${user.displayName} (AI)`);
            if (r.outcome === 'applied') applied.push(r.object);
          }
          if (applied.length > 0) {
            broadcast(roomId, { type: 'state_delta', objects: applied, source: 'ai', summary: result.summary });
          }
          const latencyMs = Math.round((performance.now() - t0) * 100) / 100;
          return sendJson(res, 200, {
            commandType: result.commandType,
            summary: result.summary,
            objects: applied,
            latencyMs,
          });
        }
        if (resource === 'comments') {
          if (req.method === 'GET') return sendJson(res, 200, { comments: store.getComments(roomId) });
          if (req.method === 'POST') {
            const body = await readBody(req);
            const comment = store.addComment(roomId, { ...body, author: user.displayName });
            broadcast(roomId, { type: 'comment_added', comment });
            return sendJson(res, 201, { comment });
          }
        }
        if (resource === 'versions') {
          if (req.method === 'GET') return sendJson(res, 200, { versions: store.getVersions(roomId) });
          if (req.method === 'POST' && subId) {
            const objects = store.restoreVersion(roomId, subId, user.actorNum, user.displayName);
            broadcast(roomId, { type: 'full_sync', objects });
            return sendJson(res, 200, { objects });
          }
          if (req.method === 'POST') {
            const body = await readBody(req);
            const version = store.saveVersion(roomId, body.label, user.displayName);
            return sendJson(res, 201, { version });
          }
        }
      }

      // ---- Serve Futamura-compiled WASM modules to browser ----
      if (pathname.startsWith('/wasm/')) {
        const fname = path.basename(pathname);
        const fpath = path.join(BUILD_DIR, fname);
        if (fs.existsSync(fpath)) {
          res.writeHead(200, { 'Content-Type': MIME[path.extname(fname)] || 'application/octet-stream' });
          return fs.createReadStream(fpath).pipe(res);
        }
      }

      // ---- Static Frontend ----
      const rel = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
      const fpath = path.join(PUBLIC_DIR, rel);
      if (fpath.startsWith(PUBLIC_DIR) && fs.existsSync(fpath) && fs.statSync(fpath).isFile()) {
        res.writeHead(200, { 'Content-Type': MIME[path.extname(fpath)] || 'application/octet-stream' });
        return fs.createReadStream(fpath).pipe(res);
      }

      sendJson(res, 404, { error: 'Not found' });
    } catch (err) {
      sendJson(res, 400, { error: err.message || 'Bad request' });
    }
  });

  // ---- WebSocket Real-Time Multiplayer ----
  const wss = new WebSocketServer({ server, path: '/ws' });
  wss.on('connection', (ws, req) => {
    const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
    const token = url.searchParams.get('token') || extractToken(req);
    const roomId = (url.searchParams.get('room') || 'default').replace(/[^a-zA-Z0-9_-]/g, '');
    const user = store.verifyToken(token);
    if (!user) {
      ws.close(4001, 'Unauthorized');
      return;
    }

    const peer = { ws, user, cursor: null, selection: [] };
    getRoom(roomId).add(peer);

    // Send initial authoritative state on connect/reconnect
    ws.send(JSON.stringify({
      type: 'init',
      roomId,
      user,
      objects: store.getRoomObjects(roomId, true),
      comments: store.getComments(roomId),
      versions: store.getVersions(roomId),
    }));
    broadcastPresence(roomId);

    ws.on('message', async (raw) => {
      let msg;
      try { msg = JSON.parse(raw.toString()); } catch { return; }

      if (msg.type === 'cursor') {
        peer.cursor = { x: msg.x, y: msg.y };
        broadcast(roomId, {
          type: 'cursor',
          userId: user.id,
          displayName: user.displayName,
          color: user.color,
          x: msg.x,
          y: msg.y,
          sentAt: msg.sentAt || Date.now(),
        }, ws);
        return;
      }

      if (msg.type === 'selection') {
        peer.selection = Array.isArray(msg.ids) ? msg.ids : [];
        broadcastPresence(roomId);
        return;
      }

      if (msg.type === 'op' || msg.type === 'batch') {
        const ops = (msg.type === 'batch' ? (msg.ops || []) : [msg.op]).map((op) => ({
          ...op, actor: user.actorNum,
        }));
        const { deltas, results } = ops.length > 1
          ? store.applyBatch(roomId, ops, user.displayName)
          : (() => {
              const r = store.applyOp(roomId, ops[0], user.displayName);
              return {
                deltas: r.outcome === 'applied' && r.object ? [r.object] : [],
                results: [{ id: ops[0]?.id, outcome: r.outcome }],
              };
            })();
        if (deltas.length > 0) {
          broadcast(roomId, { type: 'state_delta', objects: deltas, sentAt: msg.sentAt || Date.now() });
        }
        ws.send(JSON.stringify({ type: 'op_ack', reqId: msg.reqId, results }));
        return;
      }

      if (msg.type === 'batch_translate') {
        const deltas = store.batchTranslate(
          roomId, msg.ids || [], Number(msg.dx || 0), Number(msg.dy || 0),
          Number(msg.grid || 0), Number(msg.ts || Date.now()), user.actorNum, user.displayName
        );
        if (deltas.length > 0) {
          broadcast(roomId, {
            type: 'batch_translated',
            ids: deltas.map((d) => d.id),
            dx: Number(msg.dx || 0),
            dy: Number(msg.dy || 0),
            grid: Number(msg.grid || 0),
            ts: Number(msg.ts || Date.now()),
            actor: user.actorNum,
            lastEditor: user.displayName,
            sentAt: msg.sentAt || Date.now(),
          });
        }
        ws.send(JSON.stringify({ type: 'op_ack', reqId: msg.reqId, count: deltas.length }));
        return;
      }

      if (msg.type === 'sync_request') {
        ws.send(JSON.stringify({
          type: 'full_sync',
          objects: store.getRoomObjects(roomId, true),
        }));
      }
    });

    ws.on('close', () => {
      getRoom(roomId).delete(peer);
      broadcastPresence(roomId);
    });
  });

  await new Promise((resolve) => server.listen(port, '127.0.0.1', resolve));
  const addr = server.address();
  return {
    server,
    wss,
    store,
    wasm,
    port: addr.port,
    close: () => new Promise((resolve) => {
      for (const c of wss.clients) c.terminate();
      wss.close(() => server.close(() => { store.close(); resolve(); }));
    }),
  };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  createServer().then(({ port }) => {
    console.log(`[CollabCanvas] Listening on http://127.0.0.1:${port} (Futamura WASM engine active)`);
  });
}
