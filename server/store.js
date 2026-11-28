/**
 * Durable SQLite store + Authentication + WASM-governed LWW State Machine.
 * Uses Node.js built-in `node:sqlite` (WAL mode) and `node:crypto` (scrypt + HMAC-SHA256).
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const USER_COLORS = [
  '#ef4444', '#f97316', '#eab308', '#22c55e', '#14b8a6',
  '#3b82f6', '#6366f1', '#a855f7', '#ec4899', '#06b6d4',
];

export class CollabStore {
  constructor(dbPath, wasmEngine, secret = process.env.SESSION_SECRET || 'collab-projection-dev-secret') {
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    this.db = new DatabaseSync(dbPath);
    this.wasm = wasmEngine;
    this.secret = secret;
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;

      CREATE TABLE IF NOT EXISTS users (
        id TEXT PRIMARY KEY,
        username TEXT UNIQUE NOT NULL,
        display_name TEXT NOT NULL,
        password_hash TEXT NOT NULL,
        salt TEXT NOT NULL,
        color TEXT NOT NULL,
        actor_num INTEGER UNIQUE NOT NULL,
        created_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS objects (
        room_id TEXT NOT NULL,
        id TEXT NOT NULL,
        status TEXT NOT NULL,
        ts INTEGER NOT NULL,
        actor INTEGER NOT NULL,
        last_editor TEXT NOT NULL,
        z_index INTEGER NOT NULL DEFAULT 0,
        type TEXT NOT NULL,
        props_json TEXT NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (room_id, id)
      );

      CREATE TABLE IF NOT EXISTS comments (
        id TEXT PRIMARY KEY,
        room_id TEXT NOT NULL,
        object_id TEXT,
        author TEXT NOT NULL,
        text TEXT NOT NULL,
        x REAL NOT NULL,
        y REAL NOT NULL,
        created_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS versions (
        id TEXT PRIMARY KEY,
        room_id TEXT NOT NULL,
        label TEXT NOT NULL,
        author TEXT NOT NULL,
        snapshot_json TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
    `);

    // Pre-prepared statements for high-throughput 10k+ object & batch operations
    this._stmtGetObj = this.db.prepare('SELECT * FROM objects WHERE room_id = ? AND id = ?');
    this._stmtDelObj = this.db.prepare(`
      UPDATE objects
      SET status = 'deleted', ts = ?, actor = ?, last_editor = ?, updated_at = ?
      WHERE room_id = ? AND id = ?
    `);
    this._stmtUpsertObj = this.db.prepare(`
      INSERT INTO objects (room_id, id, status, ts, actor, last_editor, z_index, type, props_json, updated_at)
      VALUES (?, ?, 'live', ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(room_id, id) DO UPDATE SET
        status = 'live',
        ts = excluded.ts,
        actor = excluded.actor,
        last_editor = excluded.last_editor,
        z_index = excluded.z_index,
        type = excluded.type,
        props_json = excluded.props_json,
        updated_at = excluded.updated_at
    `);
    this._stmtMaxZ = this.db.prepare('SELECT COALESCE(MAX(z_index), 0) AS m FROM objects WHERE room_id = ?');
  }

  close() {
    this.db.close();
  }

  // ---- Authentication & Sessions ----

  _hashPassword(password, salt) {
    return crypto.scryptSync(password, salt, 32).toString('hex');
  }

  signToken(user) {
    const payload = Buffer.from(JSON.stringify({
      id: user.id,
      username: user.username,
      displayName: user.display_name || user.displayName,
      color: user.color,
      actorNum: user.actor_num || user.actorNum,
      iat: Date.now(),
    })).toString('base64url');
    const sig = crypto.createHmac('sha256', this.secret).update(payload).digest('base64url');
    return `${payload}.${sig}`;
  }

  verifyToken(token) {
    if (!token || typeof token !== 'string') return null;
    const parts = token.split('.');
    if (parts.length !== 2) return null;
    const [payload, sig] = parts;
    const expected = crypto.createHmac('sha256', this.secret).update(payload).digest('base64url');
    if (sig.length !== expected.length) return null;
    if (!crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expected))) return null;
    try {
      return JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    } catch {
      return null;
    }
  }

  registerUser(username, password, displayName) {
    const clean = String(username || '').trim().toLowerCase();
    if (clean.length < 2 || clean.length > 32) {
      throw new Error('Username must be 2-32 characters');
    }
    if (!password || String(password).length < 4) {
      throw new Error('Password must be at least 4 characters');
    }
    const existing = this.db.prepare('SELECT id FROM users WHERE username = ?').get(clean);
    if (existing) throw new Error('Username already exists');

    const countRow = this.db.prepare('SELECT COALESCE(MAX(actor_num), 0) AS m FROM users').get();
    const actorNum = Number(countRow.m) + 1;
    const id = crypto.randomUUID();
    const salt = crypto.randomBytes(16).toString('hex');
    const hash = this._hashPassword(String(password), salt);
    const color = USER_COLORS[(actorNum - 1) % USER_COLORS.length];
    const name = String(displayName || username).trim().slice(0, 40) || clean;

    this.db.prepare(`
      INSERT INTO users (id, username, display_name, password_hash, salt, color, actor_num, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(id, clean, name, hash, salt, color, actorNum, Date.now());

    const user = { id, username: clean, displayName: name, color, actorNum };
    return { user, token: this.signToken(user) };
  }

  loginUser(username, password) {
    const clean = String(username || '').trim().toLowerCase();
    const row = this.db.prepare('SELECT * FROM users WHERE username = ?').get(clean);
    if (!row) throw new Error('Invalid credentials');
    const hash = this._hashPassword(String(password || ''), row.salt);
    if (!crypto.timingSafeEqual(Buffer.from(hash), Buffer.from(row.password_hash))) {
      throw new Error('Invalid credentials');
    }
    const user = {
      id: row.id,
      username: row.username,
      displayName: row.display_name,
      color: row.color,
      actorNum: row.actor_num,
    };
    return { user, token: this.signToken(user) };
  }

  // ---- WASM-Governed Canvas Object Mutations ----

  applyOp(roomId, op, editorName) {
    const { kind, id, ts, actor } = op;
    if (!id || !kind) return { outcome: 'invalid' };
    const existing = this._stmtGetObj.get(roomId, id);

    const curStatus = existing ? existing.status : 'free';
    const curTs = existing ? Number(existing.ts) : 0;
    const curActor = existing ? Number(existing.actor) : 0;

    // Delegate conflict resolution 100% to Futamura-compiled WASM!
    const decision = this.wasm.lwwDecide(
      curStatus, curTs, curActor,
      kind === 'delete' ? 'del' : 'upsert',
      Number(ts), Number(actor)
    );

    if (decision.outcome !== 'applied') {
      return {
        outcome: decision.outcome,
        object: existing ? this._rowToObject(existing) : null,
      };
    }

    const now = Date.now();
    if (decision.status === 'deleted') {
      this._stmtDelObj.run(decision.ts, decision.actor, editorName, now, roomId, id);
      return {
        outcome: 'applied',
        object: { id, status: 'deleted', ts: decision.ts, actor: decision.actor, lastEditor: editorName },
      };
    }

    // Merge props for partial updates (e.g. concurrent resize + recolor + move)
    const prevProps = existing ? JSON.parse(existing.props_json) : {};
    const mergedProps = { ...prevProps, ...(op.props || {}) };
    const type = op.type || (existing ? existing.type : 'rect');
    const zIndex = op.zIndex !== undefined
      ? Number(op.zIndex)
      : (existing ? Number(existing.z_index) : this._nextZIndex(roomId));

    this._stmtUpsertObj.run(roomId, id, decision.ts, decision.actor, editorName, zIndex, type, JSON.stringify(mergedProps), now);

    return {
      outcome: 'applied',
      object: {
        id,
        status: 'live',
        ts: decision.ts,
        actor: decision.actor,
        lastEditor: editorName,
        zIndex,
        type,
        props: mergedProps,
        updatedAt: now,
      },
    };
  }

  /** Atomic high-throughput batch commit (handles 10k+ inserts / 2k+ moves in one WAL tx) */
  applyBatch(roomId, ops, editorName) {
    const deltas = [];
    const results = [];
    let nextZ = this._nextZIndex(roomId);
    this.db.exec('BEGIN IMMEDIATE');
    try {
      for (const op of ops) {
        const withZ = op.zIndex === undefined && op.kind !== 'delete' ? { ...op, zIndex: nextZ++ } : op;
        const r = this.applyOp(roomId, withZ, editorName);
        results.push({ id: op.id, outcome: r.outcome });
        if (r.outcome === 'applied' && r.object) deltas.push(r.object);
      }
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
    return { deltas, results };
  }

  /** Batch-translate thousands of objects in one SQLite tx via Futamura-compiled WASM */
  batchTranslate(roomId, ids, dx, dy, grid, ts, actorNum, editorName) {
    const deltas = [];
    const now = Date.now();
    this.db.exec('BEGIN IMMEDIATE');
    try {
      for (let i = 0; i < ids.length; i++) {
        const id = ids[i];
        const existing = this._stmtGetObj.get(roomId, id);
        if (!existing || existing.status !== 'live') continue;
        const decision = this.wasm.lwwDecide(
          existing.status, Number(existing.ts), Number(existing.actor),
          'upsert', Number(ts), Number(actorNum)
        );
        if (decision.outcome !== 'applied') continue;
        const props = JSON.parse(existing.props_json);
        const pt = this.wasm.translate(props.x || 0, props.y || 0, dx, dy, grid || 0);
        props.x = pt.x;
        props.y = pt.y;
        this._stmtUpsertObj.run(
          roomId, id, decision.ts, decision.actor, editorName,
          Number(existing.z_index), existing.type, JSON.stringify(props), now
        );
        deltas.push({
          id, status: 'live', ts: decision.ts, actor: decision.actor,
          lastEditor: editorName, zIndex: Number(existing.z_index),
          type: existing.type, props, updatedAt: now,
        });
      }
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
    return deltas;
  }

  _nextZIndex(roomId) {
    const r = this._stmtMaxZ.get(roomId);
    return Number(r.m) + 1;
  }

  _rowToObject(row) {
    return {
      id: row.id,
      status: row.status,
      ts: Number(row.ts),
      actor: Number(row.actor),
      lastEditor: row.last_editor,
      zIndex: Number(row.z_index),
      type: row.type,
      props: JSON.parse(row.props_json),
      updatedAt: Number(row.updated_at),
    };
  }

  getRoomObjects(roomId, includeDeleted = false) {
    const sql = includeDeleted
      ? 'SELECT * FROM objects WHERE room_id = ? ORDER BY z_index ASC, id ASC'
      : "SELECT * FROM objects WHERE room_id = ? AND status = 'live' ORDER BY z_index ASC, id ASC";
    return this.db.prepare(sql).all(roomId).map((r) => this._rowToObject(r));
  }

  // ---- Tier 3: Comments & Version History ----

  addComment(roomId, { objectId, author, text, x, y }) {
    const id = crypto.randomUUID();
    const createdAt = Date.now();
    this.db.prepare(`
      INSERT INTO comments (id, room_id, object_id, author, text, x, y, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(id, roomId, objectId || null, author, String(text).slice(0, 500), Number(x) || 0, Number(y) || 0, createdAt);
    return { id, roomId, objectId: objectId || null, author, text: String(text).slice(0, 500), x: Number(x) || 0, y: Number(y) || 0, createdAt };
  }

  getComments(roomId) {
    return this.db.prepare('SELECT * FROM comments WHERE room_id = ? ORDER BY created_at ASC').all(roomId).map((r) => ({
      id: r.id, roomId: r.room_id, objectId: r.object_id, author: r.author,
      text: r.text, x: r.x, y: r.y, createdAt: r.created_at,
    }));
  }

  saveVersion(roomId, label, author) {
    const id = crypto.randomUUID();
    const createdAt = Date.now();
    const objects = this.getRoomObjects(roomId, false);
    this.db.prepare(`
      INSERT INTO versions (id, room_id, label, author, snapshot_json, created_at)
      VALUES (?, ?, ?, ?, ?, ?)
    `).run(id, roomId, String(label || 'Snapshot').slice(0, 80), author, JSON.stringify(objects), createdAt);
    return { id, roomId, label, author, count: objects.length, createdAt };
  }

  getVersions(roomId) {
    return this.db.prepare('SELECT id, room_id, label, author, created_at, snapshot_json FROM versions WHERE room_id = ? ORDER BY created_at DESC LIMIT 30').all(roomId).map((r) => ({
      id: r.id, roomId: r.room_id, label: r.label, author: r.author,
      count: JSON.parse(r.snapshot_json).length, createdAt: r.created_at,
    }));
  }

  restoreVersion(roomId, versionId, actorNum, editorName) {
    const row = this.db.prepare('SELECT * FROM versions WHERE room_id = ? AND id = ?').get(roomId, versionId);
    if (!row) throw new Error('Version not found');
    const snapshot = JSON.parse(row.snapshot_json);
    const nowTs = Date.now();
    // Tombstone current live objects not in snapshot, and restore snapshot objects with fresh IDs or bumped ts
    const current = this.getRoomObjects(roomId, false);
    const snapIds = new Set(snapshot.map((o) => o.id));
    for (const obj of current) {
      if (!snapIds.has(obj.id)) {
        this.applyOp(roomId, { kind: 'delete', id: obj.id, ts: nowTs, actor: actorNum }, editorName);
      }
    }
    for (const obj of snapshot) {
      // If an object was previously deleted, give it a restored clone ID so tombstone monotonicity is preserved!
      const ex = this.db.prepare('SELECT status FROM objects WHERE room_id = ? AND id = ?').get(roomId, obj.id);
      const targetId = ex && ex.status === 'deleted' ? `${obj.id}-r${nowTs}` : obj.id;
      this.applyOp(roomId, {
        kind: 'upsert',
        id: targetId,
        ts: nowTs + 1,
        actor: actorNum,
        type: obj.type,
        zIndex: obj.zIndex,
        props: obj.props,
      }, editorName);
    }
    return this.getRoomObjects(roomId, false);
  }
}
