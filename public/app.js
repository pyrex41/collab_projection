import { BrowserWasmEngine } from './wasmClient.js';

const PALETTE = ['#ef4444', '#f97316', '#eab308', '#22c55e', '#14b8a6', '#3b82f6', '#6366f1', '#a855f7', '#111827', '#f8fafc'];
const state = {
  wasm: null,
  token: localStorage.getItem('collab_token') || null,
  user: null,
  roomId: new URLSearchParams(location.search).get('room') || 'default',
  ws: null,
  connected: false,
  tool: 'select',
  snapGrid: 20,
  objects: new Map(), // id -> object (includes live & deleted tombstones)
  spatialGrid: new Map(), // "cx,cy" -> Set<id> for O(1) viewport culling at 10k+ objects
  liveCache: null,
  comments: [],
  versions: [],
  presence: [],
  cursors: new Map(),
  selectedIds: new Set(),
  clipboard: [],
  undoStack: [],
  redoStack: [],
  offlineQueue: [],
  camera: { x: 0, y: 0, zoom: 1 },
  drag: null,
  marquee: null,
  clock: Date.now() * 10,
};

const canvas = document.getElementById('canvas');
const ctx = canvas.getContext('2d');

function nextTs() {
  state.clock = Math.max(state.clock + 1, Date.now() * 10);
  return state.clock;
}

const CELL_SIZE = 256;

function rebuildSpatialIndex() {
  state.spatialGrid.clear();
  const live = [];
  for (const o of state.objects.values()) {
    if (o.status !== 'live') continue;
    live.push(o);
    const p = o.props;
    const x0 = Math.floor(p.x / CELL_SIZE);
    const y0 = Math.floor(p.y / CELL_SIZE);
    const x1 = Math.floor((p.x + (p.w || 0)) / CELL_SIZE);
    const y1 = Math.floor((p.y + (p.h || 0)) / CELL_SIZE);
    for (let cx = x0; cx <= x1; cx++) {
      for (let cy = y0; cy <= y1; cy++) {
        const key = `${cx},${cy}`;
        let bucket = state.spatialGrid.get(key);
        if (!bucket) { bucket = []; state.spatialGrid.set(key, bucket); }
        bucket.push(o);
      }
    }
  }
  live.sort((a, b) => (a.zIndex - b.zIndex) || a.id.localeCompare(b.id));
  state.liveCache = live;
}

function liveObjects() {
  if (!state.liveCache) rebuildSpatialIndex();
  return state.liveCache;
}

function visibleObjects(vp) {
  if (!state.liveCache) rebuildSpatialIndex();
  const seen = new Set();
  const out = [];
  const x0 = Math.floor(vp.x / CELL_SIZE);
  const y0 = Math.floor(vp.y / CELL_SIZE);
  const x1 = Math.floor((vp.x + vp.w) / CELL_SIZE);
  const y1 = Math.floor((vp.y + vp.h) / CELL_SIZE);
  for (let cx = x0; cx <= x1; cx++) {
    for (let cy = y0; cy <= y1; cy++) {
      const bucket = state.spatialGrid.get(`${cx},${cy}`);
      if (!bucket) continue;
      for (let i = 0; i < bucket.length; i++) {
        const o = bucket[i];
        if (seen.has(o.id)) continue;
        seen.add(o.id);
        const p = o.props;
        // Exact AABB viewport culling delegated to Futamura-compiled WASM!
        if (!state.wasm || state.wasm.cull(vp, { x: p.x, y: p.y, w: p.w || 0, h: p.h || 0 })) {
          out.push(o);
        }
      }
    }
  }
  out.sort((a, b) => (a.zIndex - b.zIndex) || a.id.localeCompare(b.id));
  return out;
}

function screenToWorld(sx, sy) {
  return {
    x: (sx - state.camera.x) / state.camera.zoom,
    y: (sy - state.camera.y) / state.camera.zoom,
  };
}

// ---- WASM-governed local optimistic mutation + offline queue ----
function applyLocalAndSend(ops, recordUndo = true) {
  if (!ops.length) return;
  if (recordUndo) {
    const before = ops.map((op) => {
      const ex = state.objects.get(op.id);
      return ex ? structuredClone(ex) : { id: op.id, status: 'free' };
    });
    state.undoStack.push({ before, after: structuredClone(ops) });
    if (state.undoStack.length > 50) state.undoStack.shift();
    state.redoStack = [];
  }

  for (const op of ops) {
    const ex = state.objects.get(op.id);
    const decision = state.wasm.lwwDecide(
      ex ? ex.status : 'free', ex ? ex.ts : 0, ex ? ex.actor : 0,
      op.kind === 'delete' ? 'del' : 'upsert', op.ts, state.user.actorNum
    );
    if (decision.outcome === 'applied') {
      if (decision.status === 'deleted') {
        state.objects.set(op.id, { ...(ex || {}), id: op.id, status: 'deleted', ts: decision.ts, actor: decision.actor, lastEditor: state.user.displayName });
      } else {
        state.objects.set(op.id, {
          id: op.id, status: 'live', ts: decision.ts, actor: decision.actor,
          lastEditor: state.user.displayName,
          zIndex: op.zIndex ?? (ex ? ex.zIndex : liveObjects().length + 1),
          type: op.type || (ex ? ex.type : 'rect'),
          props: { ...(ex ? ex.props : {}), ...(op.props || {}) },
        });
      }
    }
  }

  const msg = { type: 'batch', reqId: crypto.randomUUID(), ops, sentAt: Date.now() };
  if (state.ws && state.ws.readyState === WebSocket.OPEN) {
    state.ws.send(JSON.stringify(msg));
  } else {
    state.offlineQueue.push(msg);
    updateConnStatus('offline');
  }
  state.liveCache = null;
  refreshPanels();
}

function mergeRemoteObjects(objs) {
  for (const obj of objs) {
    const ex = state.objects.get(obj.id);
    const decision = state.wasm.lwwDecide(
      ex ? ex.status : 'free', ex ? ex.ts : 0, ex ? ex.actor : 0,
      obj.status === 'deleted' ? 'del' : 'upsert', obj.ts, obj.actor
    );
    if (decision.outcome === 'applied' || !ex || obj.ts >= ex.ts) {
      state.objects.set(obj.id, obj);
    }
  }
  state.liveCache = null;
  refreshPanels();
}

// ---- WebSocket & Reconnection ----
function updateConnStatus(mode) {
  const el = document.getElementById('conn-status');
  const q = state.offlineQueue.length;
  if (mode === 'connected') {
    el.innerHTML = `<span class="status-dot status-connected"></span>Connected (${state.user?.displayName || ''})`;
  } else if (mode === 'reconnecting') {
    el.innerHTML = `<span class="status-dot status-reconnecting"></span>Reconnecting${q ? ` (${q} queued)` : ''}`;
  } else {
    el.innerHTML = `<span class="status-dot status-offline"></span>Offline${q ? ` (${q} queued)` : ''}`;
  }
}

function connectWS() {
  const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
  const ws = new WebSocket(`${proto}//${location.host}/ws?room=${encodeURIComponent(state.roomId)}&token=${encodeURIComponent(state.token)}`);
  state.ws = ws;
  updateConnStatus('reconnecting');

  ws.onopen = () => {
    state.connected = true;
    updateConnStatus('connected');
    // Flush any operations queued during network drop!
    while (state.offlineQueue.length > 0) {
      ws.send(JSON.stringify(state.offlineQueue.shift()));
    }
  };

  ws.onmessage = (ev) => {
    const msg = JSON.parse(ev.data);
    if (msg.type === 'init' || msg.type === 'full_sync') {
      state.objects.clear();
      for (const o of msg.objects) state.objects.set(o.id, o);
      if (msg.comments) state.comments = msg.comments;
      if (msg.versions) state.versions = msg.versions;
      state.liveCache = null;
      refreshPanels();
    } else if (msg.type === 'state_delta') {
      mergeRemoteObjects(msg.objects);
      if (msg.summary) document.getElementById('ai-feedback').textContent = msg.summary;
    } else if (msg.type === 'batch_translated') {
      for (const id of msg.ids || []) {
        const o = state.objects.get(id);
        if (!o || o.status !== 'live') continue;
        const pt = state.wasm.translate(o.props.x, o.props.y, msg.dx, msg.dy, msg.grid || 0);
        o.props.x = pt.x; o.props.y = pt.y;
        o.ts = msg.ts; o.actor = msg.actor; o.lastEditor = msg.lastEditor;
      }
      state.liveCache = null;
      refreshPanels();
    } else if (msg.type === 'cursor') {
      state.cursors.set(msg.userId, msg);
    } else if (msg.type === 'presence') {
      state.presence = msg.users;
      renderPresence();
    } else if (msg.type === 'comment_added') {
      state.comments.push(msg.comment);
      refreshPanels();
    }
  };

  ws.onclose = () => {
    state.connected = false;
    updateConnStatus('reconnecting');
    setTimeout(connectWS, 1500);
  };
}

// ---- 60 FPS Canvas Render Loop ----
function render() {
  const dpr = window.devicePixelRatio || 1;
  const rect = canvas.getBoundingClientRect();
  if (canvas.width !== Math.round(rect.width * dpr) || canvas.height !== Math.round(rect.height * dpr)) {
    canvas.width = Math.round(rect.width * dpr);
    canvas.height = Math.round(rect.height * dpr);
  }
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, rect.width, rect.height);

  ctx.save();
  ctx.translate(state.camera.x, state.camera.y);
  ctx.scale(state.camera.zoom, state.camera.zoom);

  // Subtle grid
  const step = 20;
  const left = -state.camera.x / state.camera.zoom;
  const top = -state.camera.y / state.camera.zoom;
  const right = left + rect.width / state.camera.zoom;
  const bottom = top + rect.height / state.camera.zoom;
  ctx.strokeStyle = '#e2e8f0';
  ctx.lineWidth = 1 / state.camera.zoom;
  ctx.beginPath();
  for (let x = Math.floor(left / step) * step; x < right; x += step) {
    ctx.moveTo(x, top); ctx.lineTo(x, bottom);
  }
  for (let y = Math.floor(top / step) * step; y < bottom; y += step) {
    ctx.moveTo(left, y); ctx.lineTo(right, y);
  }
  ctx.stroke();

  // Render only viewport-visible objects (Spatial Hash Grid + WASM AABB culling)
  const vp = { x: left, y: top, w: right - left, h: bottom - top };
  const visible = visibleObjects(vp);
  for (const obj of visible) {
    const p = obj.props;
    const cx = p.x + p.w / 2;
    const cy = p.y + p.h / 2;
    ctx.save();
    ctx.translate(cx, cy);
    ctx.rotate(((p.rotation || 0) * Math.PI) / 180);
    ctx.translate(-p.w / 2, -p.h / 2);

    if (obj.type === 'circle') {
      ctx.fillStyle = p.fill || '#ef4444';
      ctx.beginPath();
      ctx.ellipse(p.w / 2, p.h / 2, Math.abs(p.w) / 2, Math.abs(p.h) / 2, 0, 0, Math.PI * 2);
      ctx.fill();
      if (p.stroke) { ctx.strokeStyle = p.stroke; ctx.lineWidth = 2; ctx.stroke(); }
    } else if (obj.type === 'line') {
      ctx.strokeStyle = p.fill || p.stroke || '#334155';
      ctx.lineWidth = Math.max(3, p.h || 3);
      ctx.beginPath(); ctx.moveTo(0, p.h / 2); ctx.lineTo(p.w, p.h / 2); ctx.stroke();
    } else if (obj.type === 'text') {
      ctx.fillStyle = p.fill || '#111827';
      ctx.font = `${p.fontWeight || 'normal'} ${p.fontSize || 20}px Inter, sans-serif`;
      ctx.textBaseline = 'top';
      ctx.fillText(p.text || 'Text', 4, 6);
    } else {
      ctx.fillStyle = p.fill || '#3b82f6';
      ctx.fillRect(0, 0, p.w, p.h);
      if (p.stroke) { ctx.strokeStyle = p.stroke; ctx.lineWidth = 1.5; ctx.strokeRect(0, 0, p.w, p.h); }
      if (p.label) {
        ctx.fillStyle = p.textColor || '#1e293b';
        ctx.font = '14px Inter, sans-serif';
        ctx.textBaseline = 'middle';
        ctx.fillText(p.label, 12, p.h / 2);
      }
    }

    if (state.selectedIds.has(obj.id)) {
      ctx.strokeStyle = '#2563eb';
      ctx.lineWidth = 2 / state.camera.zoom;
      ctx.strokeRect(-2, -2, p.w + 4, p.h + 4);
      // Resize handle (bottom-right)
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(p.w - 4, p.h - 4, 8, 8);
      ctx.strokeRect(p.w - 4, p.h - 4, 8, 8);
    }
    ctx.restore();
  }

  // Comments pins
  for (const c of state.comments) {
    ctx.fillStyle = '#f59e0b';
    ctx.beginPath(); ctx.arc(c.x, c.y, 8, 0, Math.PI * 2); ctx.fill();
    ctx.fillStyle = '#111827';
    ctx.font = 'bold 10px sans-serif';
    ctx.fillText('💬', c.x - 6, c.y + 4);
  }

  // Marquee selection
  if (state.marquee) {
    const m = state.marquee;
    ctx.fillStyle = 'rgba(59,130,246,0.12)';
    ctx.strokeStyle = '#2563eb';
    ctx.lineWidth = 1 / state.camera.zoom;
    ctx.fillRect(m.x, m.y, m.w, m.h);
    ctx.strokeRect(m.x, m.y, m.w, m.h);
  }

  // Multiplayer cursors
  for (const cur of state.cursors.values()) {
    ctx.fillStyle = cur.color || '#ef4444';
    ctx.beginPath();
    ctx.moveTo(cur.x, cur.y);
    ctx.lineTo(cur.x + 12, cur.y + 8);
    ctx.lineTo(cur.x + 5, cur.y + 10);
    ctx.lineTo(cur.x + 2, cur.y + 16);
    ctx.closePath();
    ctx.fill();
    ctx.font = '600 11px Inter, sans-serif';
    const w = ctx.measureText(cur.displayName).width + 10;
    ctx.fillRect(cur.x + 10, cur.y + 12, w, 18);
    ctx.fillStyle = '#ffffff';
    ctx.fillText(cur.displayName, cur.x + 15, cur.y + 24);
  }

  ctx.restore();
  requestAnimationFrame(render);
}

// ---- Pointer & Keyboard Interactions ----
function hitTest(wx, wy) {
  const list = liveObjects();
  for (let i = list.length - 1; i >= 0; i--) {
    const o = list[i];
    const p = o.props;
    if (wx >= p.x && wx <= p.x + p.w && wy >= p.y && wy <= p.y + p.h) return o;
  }
  return null;
}

canvas.addEventListener('pointerdown', (e) => {
  if (!state.user) return;
  const rect = canvas.getBoundingClientRect();
  const sx = e.clientX - rect.left;
  const sy = e.clientY - rect.top;
  const w = screenToWorld(sx, sy);

  if (state.tool === 'pan' || e.button === 1) {
    state.drag = { mode: 'pan', sx, sy, cx: state.camera.x, cy: state.camera.y };
    return;
  }

  if (state.tool === 'comment') {
    const text = prompt('Add comment:');
    if (text) {
      fetch(`/api/rooms/${state.roomId}/comments`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${state.token}` },
        body: JSON.stringify({ text, x: Math.round(w.x), y: Math.round(w.y) }),
      });
    }
    setTool('select');
    return;
  }

  if (['rect', 'circle', 'line', 'text'].includes(state.tool)) {
    const pt = state.snapGrid ? state.wasm.snap(w.x, w.y, state.snapGrid) : { x: Math.round(w.x), y: Math.round(w.y) };
    const id = `obj-${crypto.randomUUID().slice(0, 8)}`;
    const color = document.getElementById('prop-color').value;
    const props = state.tool === 'text'
      ? { x: pt.x, y: pt.y, w: 160, h: 36, text: 'Double-click or edit', fontSize: 20, fontWeight: 'normal', fill: '#111827', rotation: 0 }
      : state.tool === 'line'
      ? { x: pt.x, y: pt.y, w: 160, h: 4, fill: color, stroke: color, rotation: 0 }
      : { x: pt.x, y: pt.y, w: 120, h: 90, fill: color, stroke: '#1e293b', rotation: 0 };
    applyLocalAndSend([{ kind: 'upsert', id, ts: nextTs(), actor: state.user.actorNum, type: state.tool, props }]);
    state.selectedIds = new Set([id]);
    setTool('select');
    refreshPanels();
    return;
  }

  const hit = hitTest(w.x, w.y);
  if (hit) {
    // Check resize handle on bottom-right corner
    const p = hit.props;
    const onResize = Math.abs(w.x - (p.x + p.w)) < 12 && Math.abs(w.y - (p.y + p.h)) < 12;
    if (!e.shiftKey && !state.selectedIds.has(hit.id)) {
      state.selectedIds = new Set([hit.id]);
      if (hit.props.groupId) {
        liveObjects().filter((o) => o.props.groupId === hit.props.groupId).forEach((o) => state.selectedIds.add(o.id));
      }
    } else if (e.shiftKey) {
      if (state.selectedIds.has(hit.id)) state.selectedIds.delete(hit.id);
      else state.selectedIds.add(hit.id);
    }
    const origins = [...state.selectedIds].map((id) => {
      const o = state.objects.get(id);
      return { id, x: o.props.x, y: o.props.y, w: o.props.w, h: o.props.h };
    });
    state.drag = { mode: onResize ? 'resize' : 'move', startW: w, origins, targetId: hit.id };
    refreshPanels();
  } else {
    if (!e.shiftKey) state.selectedIds.clear();
    state.marquee = { x: w.x, y: w.y, w: 0, h: 0, ox: w.x, oy: w.y };
    refreshPanels();
  }
});

let lastCursorSent = 0;
canvas.addEventListener('pointermove', (e) => {
  const rect = canvas.getBoundingClientRect();
  const sx = e.clientX - rect.left;
  const sy = e.clientY - rect.top;
  const w = screenToWorld(sx, sy);

  if (state.ws && state.ws.readyState === WebSocket.OPEN && performance.now() - lastCursorSent > 16) {
    lastCursorSent = performance.now();
    state.ws.send(JSON.stringify({ type: 'cursor', x: Math.round(w.x), y: Math.round(w.y), sentAt: Date.now() }));
  }

  if (state.drag) {
    if (state.drag.mode === 'pan') {
      state.camera.x = state.drag.cx + (sx - state.drag.sx);
      state.camera.y = state.drag.cy + (sy - state.drag.sy);
    } else if (state.drag.mode === 'move') {
      const dx = w.x - state.drag.startW.x;
      const dy = w.y - state.drag.startW.y;
      const ops = state.drag.origins.map((orig) => {
        const obj = state.objects.get(orig.id);
        const pt = state.snapGrid
          ? state.wasm.snap(orig.x + dx, orig.y + dy, state.snapGrid)
          : { x: Math.round(orig.x + dx), y: Math.round(orig.y + dy) };
        return { kind: 'upsert', id: orig.id, ts: nextTs(), actor: state.user.actorNum, type: obj.type, props: { ...obj.props, x: pt.x, y: pt.y } };
      });
      applyLocalAndSend(ops, false);
    } else if (state.drag.mode === 'resize') {
      const orig = state.drag.origins.find((o) => o.id === state.drag.targetId);
      const obj = state.objects.get(orig.id);
      const nw = Math.max(20, Math.round(orig.w + (w.x - state.drag.startW.x)));
      const nh = Math.max(16, Math.round(orig.h + (w.y - state.drag.startW.y)));
      applyLocalAndSend([{ kind: 'upsert', id: orig.id, ts: nextTs(), actor: state.user.actorNum, type: obj.type, props: { ...obj.props, w: nw, h: nh } }], false);
    }
  } else if (state.marquee) {
    state.marquee.x = Math.min(state.marquee.ox, w.x);
    state.marquee.y = Math.min(state.marquee.oy, w.y);
    state.marquee.w = Math.abs(w.x - state.marquee.ox);
    state.marquee.h = Math.abs(w.y - state.marquee.oy);
  }
});

window.addEventListener('pointerup', () => {
  if (state.marquee) {
    const m = state.marquee;
    for (const o of liveObjects()) {
      const p = o.props;
      if (p.x + p.w >= m.x && p.x <= m.x + m.w && p.y + p.h >= m.y && p.y <= m.y + m.h) {
        state.selectedIds.add(o.id);
      }
    }
    state.marquee = null;
    refreshPanels();
  }
  state.drag = null;
});

canvas.addEventListener('wheel', (e) => {
  e.preventDefault();
  const rect = canvas.getBoundingClientRect();
  const mx = e.clientX - rect.left;
  const my = e.clientY - rect.top;
  const factor = e.deltaY < 0 ? 1.1 : 0.9;
  const nextZoom = Math.min(4, Math.max(0.2, state.camera.zoom * factor));
  state.camera.x = mx - (mx - state.camera.x) * (nextZoom / state.camera.zoom);
  state.camera.y = my - (my - state.camera.y) * (nextZoom / state.camera.zoom);
  state.camera.zoom = nextZoom;
}, { passive: false });

// ---- Keyboard Shortcuts (Tier 1) ----
window.addEventListener('keydown', (e) => {
  if (['INPUT', 'TEXTAREA'].includes(document.activeElement.tagName)) return;
  const meta = e.metaKey || e.ctrlKey;
  if (meta && e.key.toLowerCase() === 'z') {
    e.preventDefault();
    if (e.shiftKey) doRedo(); else doUndo();
  } else if (meta && e.key.toLowerCase() === 'd') {
    e.preventDefault(); doDuplicate();
  } else if (meta && e.key.toLowerCase() === 'c') {
    state.clipboard = [...state.selectedIds].map((id) => structuredClone(state.objects.get(id))).filter(Boolean);
  } else if (meta && e.key.toLowerCase() === 'v' && state.clipboard.length) {
    const ops = state.clipboard.map((o) => ({
      kind: 'upsert', id: `obj-${crypto.randomUUID().slice(0, 8)}`, ts: nextTs(), actor: state.user.actorNum,
      type: o.type, props: { ...o.props, x: o.props.x + 20, y: o.props.y + 20 },
    }));
    applyLocalAndSend(ops);
  } else if (e.key === 'Delete' || e.key === 'Backspace') {
    doDelete();
  } else if (['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight'].includes(e.key) && state.selectedIds.size) {
    e.preventDefault();
    const step = e.shiftKey ? 10 : 2;
    const dx = e.key === 'ArrowRight' ? step : e.key === 'ArrowLeft' ? -step : 0;
    const dy = e.key === 'ArrowDown' ? step : e.key === 'ArrowUp' ? -step : 0;
    const ops = [...state.selectedIds].map((id) => {
      const o = state.objects.get(id);
      return { kind: 'upsert', id, ts: nextTs(), actor: state.user.actorNum, type: o.type, props: { ...o.props, x: o.props.x + dx, y: o.props.y + dy } };
    });
    applyLocalAndSend(ops);
  }
});

function doUndo() {
  const entry = state.undoStack.pop();
  if (!entry) return;
  const ops = entry.before.map((b) =>
    b.status === 'free'
      ? { kind: 'delete', id: b.id, ts: nextTs(), actor: state.user.actorNum }
      : { kind: 'upsert', id: b.id, ts: nextTs(), actor: state.user.actorNum, type: b.type, props: b.props }
  );
  state.redoStack.push(entry);
  applyLocalAndSend(ops, false);
}

function doRedo() {
  const entry = state.redoStack.pop();
  if (!entry) return;
  const ops = entry.after.map((op) => ({ ...op, ts: nextTs(), actor: state.user.actorNum }));
  state.undoStack.push(entry);
  applyLocalAndSend(ops, false);
}

function doDuplicate() {
  const ops = [...state.selectedIds].map((id) => {
    const o = state.objects.get(id);
    if (!o) return null;
    return { kind: 'upsert', id: `obj-${crypto.randomUUID().slice(0, 8)}`, ts: nextTs(), actor: state.user.actorNum, type: o.type, props: { ...o.props, x: o.props.x + 24, y: o.props.y + 24 } };
  }).filter(Boolean);
  applyLocalAndSend(ops);
}

function doDelete() {
  const ops = [...state.selectedIds].map((id) => ({ kind: 'delete', id, ts: nextTs(), actor: state.user.actorNum }));
  state.selectedIds.clear();
  applyLocalAndSend(ops);
}

// ---- Panels & Inspector ----
function setTool(t) {
  state.tool = t;
  ['select', 'pan', 'rect', 'circle', 'line', 'text', 'comment'].forEach((k) => {
    document.getElementById(`tool-${k}`)?.classList.toggle('active', k === t);
  });
}

function renderPresence() {
  const bar = document.getElementById('presence-bar');
  bar.innerHTML = state.presence.map((u) => `<span class="avatar" style="background:${u.color}">${u.displayName}</span>`).join('');
}

function refreshPanels() {
  const list = liveObjects();
  document.getElementById('layer-count').textContent = list.length;
  const shown = [...list].reverse().slice(0, 80);
  const more = list.length > 80 ? `<div style="font-size:11px;color:#94a3b8;padding:4px 8px;">… +${list.length - 80} more objects (WASM culled)</div>` : '';
  document.getElementById('layers-list').innerHTML = shown.map((o) => `
    <div class="layer-item ${state.selectedIds.has(o.id) ? 'selected' : ''}" data-id="${o.id}">
      <span>${o.type} ${o.props.label || o.props.text || o.id.slice(0, 8)}</span>
      <span style="color:#94a3b8;font-size:10px;">z:${o.zIndex}</span>
    </div>
  `).join('') + more;
  document.querySelectorAll('.layer-item').forEach((el) => {
    el.onclick = () => { state.selectedIds = new Set([el.dataset.id]); refreshPanels(); };
  });

  const first = [...state.selectedIds].map((id) => state.objects.get(id)).find(Boolean);
  if (first) {
    document.getElementById('last-editor-info').textContent = `Last edited by: ${first.lastEditor || '—'}`;
    document.getElementById('prop-x').value = Math.round(first.props.x);
    document.getElementById('prop-y').value = Math.round(first.props.y);
    document.getElementById('prop-w').value = Math.round(first.props.w);
    document.getElementById('prop-h').value = Math.round(first.props.h);
    document.getElementById('prop-rot').value = Math.round(first.props.rotation || 0);
    document.getElementById('prop-font').value = first.props.fontSize || 20;
    document.getElementById('prop-text').value = first.props.text || first.props.label || '';
    if (first.props.fill?.startsWith('#')) document.getElementById('prop-color').value = first.props.fill;
  } else {
    document.getElementById('last-editor-info').textContent = '';
  }

  document.getElementById('comments-list').innerHTML = state.comments.map((c) =>
    `<div class="comment-card"><b>${c.author}</b>: ${c.text}</div>`
  ).join('');
  document.getElementById('versions-list').innerHTML = state.versions.map((v) =>
    `<div class="version-card"><div><b>${v.label}</b> (${v.count} objs)</div><button data-restore="${v.id}" style="margin-top:4px;">Restore</button></div>`
  ).join('');
  document.querySelectorAll('[data-restore]').forEach((btn) => {
    btn.onclick = () => fetch(`/api/rooms/${state.roomId}/versions/${btn.dataset.restore}/restore`, {
      method: 'POST', headers: { Authorization: `Bearer ${state.token}` },
    });
  });
}

// ---- Wire Controls ----
['select', 'pan', 'rect', 'circle', 'line', 'text', 'comment'].forEach((t) => {
  document.getElementById(`tool-${t}`).onclick = () => setTool(t);
});
document.getElementById('btn-undo').onclick = doUndo;
document.getElementById('btn-redo').onclick = doRedo;
document.getElementById('btn-duplicate').onclick = doDuplicate;
document.getElementById('btn-delete').onclick = doDelete;
document.getElementById('btn-snap').onclick = (e) => {
  state.snapGrid = state.snapGrid ? 0 : 20;
  e.target.textContent = `Snap: ${state.snapGrid ? 'ON' : 'OFF'}`;
};

// Palette swatches
document.getElementById('color-palette').innerHTML = PALETTE.map((c) => `<div class="swatch" style="background:${c}" data-color="${c}"></div>`).join('');
document.querySelectorAll('.swatch').forEach((el) => {
  el.onclick = () => {
    document.getElementById('prop-color').value = el.dataset.color;
    updateSelectedProp('fill', el.dataset.color);
  };
});
document.getElementById('prop-color').oninput = (e) => updateSelectedProp('fill', e.target.value);
document.getElementById('btn-bold').onclick = () => {
  const f = [...state.selectedIds].map((id) => state.objects.get(id)).find(Boolean);
  if (f) updateSelectedProp('fontWeight', f.props.fontWeight === 'bold' ? 'normal' : 'bold');
};
['x', 'y', 'w', 'h', 'rot', 'font'].forEach((k) => {
  const key = k === 'rot' ? 'rotation' : k === 'font' ? 'fontSize' : k;
  document.getElementById(`prop-${k}`).onchange = (e) => updateSelectedProp(key, Number(e.target.value));
});
document.getElementById('prop-text').onchange = (e) => {
  const ops = [...state.selectedIds].map((id) => {
    const o = state.objects.get(id);
    return { kind: 'upsert', id, ts: nextTs(), actor: state.user.actorNum, type: o.type, props: { ...o.props, [o.type === 'text' ? 'text' : 'label']: e.target.value } };
  });
  applyLocalAndSend(ops);
};

function updateSelectedProp(key, value) {
  const ops = [...state.selectedIds].map((id) => {
    const o = state.objects.get(id);
    if (!o) return null;
    return { kind: 'upsert', id, ts: nextTs(), actor: state.user.actorNum, type: o.type, props: { ...o.props, [key]: value } };
  }).filter(Boolean);
  applyLocalAndSend(ops);
}

// Grouping
document.getElementById('btn-group').onclick = () => {
  const gid = `grp-${crypto.randomUUID().slice(0, 6)}`;
  updateSelectedProp('groupId', gid);
};
document.getElementById('btn-ungroup').onclick = () => updateSelectedProp('groupId', null);

// WASM Alignment (Tier 2)
document.querySelectorAll('[data-align]').forEach((btn) => {
  btn.onclick = () => {
    const sel = [...state.selectedIds].map((id) => state.objects.get(id)).filter(Boolean);
    if (sel.length < 2) return;
    const anchor = { x: sel[0].props.x, y: sel[0].props.y, w: sel[0].props.w, h: sel[0].props.h };
    const ops = sel.slice(1).map((o) => {
      const res = state.wasm.align(btn.dataset.align, anchor, { x: o.props.x, y: o.props.y, w: o.props.w, h: o.props.h });
      return { kind: 'upsert', id: o.id, ts: nextTs(), actor: state.user.actorNum, type: o.type, props: { ...o.props, x: res.x, y: res.y } };
    });
    applyLocalAndSend(ops);
  };
});

// Z-index (Tier 2)
document.getElementById('btn-front').onclick = () => {
  const maxZ = Math.max(0, ...liveObjects().map((o) => o.zIndex));
  const ops = [...state.selectedIds].map((id, i) => {
    const o = state.objects.get(id);
    return { kind: 'upsert', id, ts: nextTs(), actor: state.user.actorNum, type: o.type, zIndex: maxZ + i + 1, props: o.props };
  });
  applyLocalAndSend(ops);
};
document.getElementById('btn-back').onclick = () => {
  const minZ = Math.min(0, ...liveObjects().map((o) => o.zIndex));
  const ops = [...state.selectedIds].map((id, i) => {
    const o = state.objects.get(id);
    return { kind: 'upsert', id, ts: nextTs(), actor: state.user.actorNum, type: o.type, zIndex: minZ - i - 1, props: o.props };
  });
  applyLocalAndSend(ops);
};

// WASM Auto-Layout (Tier 3)
function runAutoLayout(dir) {
  const sel = [...state.selectedIds].map((id) => state.objects.get(id)).filter(Boolean);
  if (sel.length < 2) return;
  const startX = sel[0].props.x, startY = sel[0].props.y;
  const maxW = Math.max(...sel.map((o) => o.props.w));
  const maxH = Math.max(...sel.map((o) => o.props.h));
  const ops = sel.map((o, idx) => {
    const box = state.wasm.autoLayout(dir, startX, startY, idx, 16, maxW, maxH);
    return { kind: 'upsert', id: o.id, ts: nextTs(), actor: state.user.actorNum, type: o.type, props: { ...o.props, x: box.x, y: box.y } };
  });
  applyLocalAndSend(ops);
}
document.getElementById('btn-autolayout-row').onclick = () => runAutoLayout('row');
document.getElementById('btn-autolayout-col').onclick = () => runAutoLayout('col');

// Export PNG & SVG (Tier 1)
document.getElementById('btn-export-png').onclick = () => {
  const a = document.createElement('a');
  a.download = 'collabcanvas.png';
  a.href = canvas.toDataURL('image/png');
  a.click();
};
document.getElementById('btn-export-svg').onclick = () => {
  const els = liveObjects().map((o) => {
    const p = o.props;
    if (o.type === 'circle') return `<ellipse cx="${p.x + p.w / 2}" cy="${p.y + p.h / 2}" rx="${p.w / 2}" ry="${p.h / 2}" fill="${p.fill}" />`;
    if (o.type === 'text') return `<text x="${p.x}" y="${p.y + (p.fontSize || 20)}" fill="${p.fill}" font-size="${p.fontSize || 20}">${p.text || ''}</text>`;
    return `<rect x="${p.x}" y="${p.y}" width="${p.w}" height="${p.h}" fill="${p.fill}" />`;
  }).join('');
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="800">${els}</svg>`;
  const a = document.createElement('a');
  a.download = 'collabcanvas.svg';
  a.href = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svg);
  a.click();
};

// Version History (Tier 3)
document.getElementById('btn-save-version').onclick = async () => {
  const label = document.getElementById('version-label').value || `Snapshot ${new Date().toLocaleTimeString()}`;
  const res = await fetch(`/api/rooms/${state.roomId}/versions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${state.token}` },
    body: JSON.stringify({ label }),
  });
  if (res.ok) {
    const { version } = await res.json();
    state.versions.unshift(version);
    refreshPanels();
  }
};

// AI Canvas Agent
async function runAI() {
  const input = document.getElementById('ai-input');
  const prompt = input.value.trim();
  if (!prompt || !state.token) return;
  document.getElementById('ai-feedback').textContent = 'Planning...';
  const res = await fetch(`/api/rooms/${state.roomId}/ai`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${state.token}` },
    body: JSON.stringify({ prompt, selectedIds: [...state.selectedIds] }),
  });
  const data = await res.json();
  document.getElementById('ai-feedback').textContent = res.ok
    ? `${data.summary} (${data.latencyMs}ms)`
    : `Error: ${data.error}`;
  input.value = '';
}
document.getElementById('ai-send').onclick = runAI;
document.getElementById('ai-input').onkeydown = (e) => { if (e.key === 'Enter') runAI(); };

// ---- Auth ----
async function doAuth(endpoint) {
  const username = document.getElementById('auth-username').value;
  const password = document.getElementById('auth-password').value;
  const displayName = document.getElementById('auth-display').value;
  const res = await fetch(endpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username, password, displayName }),
  });
  const data = await res.json();
  if (!res.ok) {
    document.getElementById('auth-error').textContent = data.error || 'Auth failed';
    return;
  }
  state.token = data.token;
  state.user = data.user;
  localStorage.setItem('collab_token', data.token);
  document.getElementById('auth-modal').classList.add('hidden');
  connectWS();
}
document.getElementById('btn-login').onclick = () => doAuth('/api/auth/login');
document.getElementById('btn-register').onclick = () => doAuth('/api/auth/register');

// ---- Boot ----
(async () => {
  state.wasm = await BrowserWasmEngine.load();
  document.getElementById('wasm-badge').textContent = 'Futamura WASM Ready';
  if (state.token) {
    const res = await fetch('/api/auth/me', { headers: { Authorization: `Bearer ${state.token}` } });
    if (res.ok) {
      state.user = (await res.json()).user;
      document.getElementById('auth-modal').classList.add('hidden');
      connectWS();
    }
  }
  requestAnimationFrame(render);
})();
