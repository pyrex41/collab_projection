/**
 * Runtime loader for the Futamura-specialized import-free WebAssembly module
 * compiled from spec/canvas_engine/spec.shen via semantic-co-design.
 *
 * Zero hand-written conflict resolution or layout arithmetic: every LWW
 * decision, snap-to-grid, alignment, auto-layout, grid placement, and
 * disjointness check executes inside the verified WASM binary.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const BUILD_DIR = path.resolve(__dirname, '..', 'build');

export class CanvasWasmEngine {
  constructor(instance, manifest) {
    this.instance = instance;
    this.manifest = manifest;
    const { memory, node_in, node_out, node_call, node_failure } = instance.exports;
    this.memory = memory;
    this.inPtr = node_in();
    this.outPtr = node_out();
    this.call = node_call;
    this.failure = node_failure;

    // Build symbol <-> integer code tables matching semantic-co-design/tool/schema.py:
    // 1-based codes: manifest.symbols, then event tags, then effect tags.
    this.symToCode = new Map();
    this.codeToSym = new Map();
    let code = 1;
    const addSym = (s) => {
      if (!this.symToCode.has(s)) {
        this.symToCode.set(s, code);
        this.codeToSym.set(code, s);
        code++;
      }
    };
    for (const s of manifest.symbols) addSym(s);
    for (const ev of Object.keys(manifest.events)) addSym(ev);
    for (const ef of Object.keys(manifest.effects)) addSym(ef);

    this.stateWidth = manifest.state.length; // 1
    this.maxEventFields = Math.max(
      ...Object.values(manifest.events).map((e) => (e.fields || []).length)
    );
    this.inputWidth = this.stateWidth + 1 + this.maxEventFields;
  }

  static async load(wasmPath = path.join(BUILD_DIR, 'canvas_engine.wasm'),
                    manifestPath = path.join(BUILD_DIR, 'canvas_engine.json')) {
    const bytes = fs.readFileSync(wasmPath);
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    const { instance } = await WebAssembly.instantiate(bytes, {});
    return new CanvasWasmEngine(instance, manifest);
  }

  _step(eventTag, fields) {
    const evSpec = this.manifest.events[eventTag];
    if (!evSpec) throw new Error(`Unknown WASM event: ${eventTag}`);
    const row = new BigInt64Array(this.inputWidth);
    row[0] = 0n; // state = [0]
    row[1] = BigInt(this.symToCode.get(eventTag));
    const types = evSpec.fields || [];
    for (let i = 0; i < types.length; i++) {
      const v = fields[i];
      if (types[i] === 'sym') {
        const c = this.symToCode.get(v);
        if (!c) throw new Error(`Unknown WASM symbol: ${v}`);
        row[2 + i] = BigInt(c);
      } else {
        row[2 + i] = BigInt(Math.round(Number(v)));
      }
    }
    const inView = new BigInt64Array(this.memory.buffer, this.inPtr, this.inputWidth);
    inView.set(row);
    const written = this.call(BigInt(this.inputWidth));
    if (written < 0n) {
      throw new Error(`WASM step trapped (code=${written}, failure=${this.failure()}) on ${eventTag}`);
    }
    const outView = new BigInt64Array(this.memory.buffer, this.outPtr, Number(written));
    // out: [state0, effectCount, effectTag, ...effectFields]
    const effectTag = this.codeToSym.get(Number(outView[2]));
    const efSpec = this.manifest.effects[effectTag];
    const res = [effectTag];
    for (let i = 0; i < efSpec.fields.length; i++) {
      const raw = Number(outView[3 + i]);
      res.push(efSpec.fields[i] === 'sym' ? this.codeToSym.get(raw) : raw);
    }
    return res;
  }

  /** O(1) LWW + Tombstone decision in Futamura-compiled WASM */
  lwwDecide(curStatus, curTs, curActor, opKind, opTs, opActor) {
    const [, outcome, status, ts, actor] = this._step('lww', [
      curStatus, curTs, curActor, opKind, opTs, opActor,
    ]);
    return { outcome, status, ts, actor };
  }

  snap(x, y, grid) {
    const [, sx, sy] = this._step('snap', [x, y, grid]);
    return { x: sx, y: sy };
  }

  align(mode, anchor, box) {
    const [, x, y, w, h] = this._step('align', [
      mode, anchor.x, anchor.y, anchor.w, anchor.h, box.x, box.y, box.w, box.h,
    ]);
    return { x, y, w, h };
  }

  autoLayout(dir, startX, startY, index, gap, w, h) {
    const [, x, y, ow, oh] = this._step('autolayout', [dir, startX, startY, index, gap, w, h]);
    return { x, y, w: ow, h: oh };
  }

  gridSlot(startX, startY, index, cols, gap, w, h) {
    const [, x, y, ow, oh] = this._step('grid', [startX, startY, index, cols, gap, w, h]);
    return { x, y, w: ow, h: oh };
  }

  checkDisjoint(a, b) {
    const [, ok] = this._step('disjoint', [a.x, a.y, a.w, a.h, b.x, b.y, b.w, b.h]);
    return ok === 1;
  }

  /** Off-screen viewport AABB culling in Futamura-compiled WASM (true = visible) */
  cull(vp, box) {
    const [, ok] = this._step('cull', [vp.x, vp.y, vp.w, vp.h, box.x, box.y, box.w, box.h]);
    return ok === 1;
  }

  /** Batch translation with optional grid snap in Futamura-compiled WASM */
  translate(x, y, dx, dy, grid = 0) {
    const [, ox, oy] = this._step('translate', [x, y, dx, dy, grid]);
    return { x: ox, y: oy };
  }
}
