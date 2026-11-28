/**
 * Browser-side loader for the Futamura-compiled import-free canvas_engine.wasm.
 * Identical ABI and semantics to server/wasmEngine.js.
 */
export class BrowserWasmEngine {
  constructor(instance, manifest) {
    this.manifest = manifest;
    const { memory, node_in, node_out, node_call } = instance.exports;
    this.memory = memory;
    this.inPtr = node_in();
    this.outPtr = node_out();
    this.call = node_call;
    this.symToCode = new Map();
    this.codeToSym = new Map();
    let code = 1;
    const add = (s) => {
      if (!this.symToCode.has(s)) {
        this.symToCode.set(s, code);
        this.codeToSym.set(code, s);
        code++;
      }
    };
    for (const s of manifest.symbols) add(s);
    for (const ev of Object.keys(manifest.events)) add(ev);
    for (const ef of Object.keys(manifest.effects)) add(ef);
    this.inputWidth = manifest.state.length + 1 + Math.max(
      ...Object.values(manifest.events).map((e) => (e.fields || []).length)
    );
  }

  static async load() {
    const [wasmRes, manifestRes] = await Promise.all([
      fetch('/wasm/canvas_engine.wasm'),
      fetch('/wasm/canvas_engine.json'),
    ]);
    const bytes = await wasmRes.arrayBuffer();
    const manifest = await manifestRes.json();
    const { instance } = await WebAssembly.instantiate(bytes, {});
    return new BrowserWasmEngine(instance, manifest);
  }

  _step(eventTag, fields) {
    const ev = this.manifest.events[eventTag];
    const row = new BigInt64Array(this.inputWidth);
    row[0] = 0n;
    row[1] = BigInt(this.symToCode.get(eventTag));
    (ev.fields || []).forEach((t, i) => {
      row[2 + i] = t === 'sym'
        ? BigInt(this.symToCode.get(fields[i]))
        : BigInt(Math.round(Number(fields[i])));
    });
    new BigInt64Array(this.memory.buffer, this.inPtr, this.inputWidth).set(row);
    const written = Number(this.call(BigInt(this.inputWidth)));
    const out = new BigInt64Array(this.memory.buffer, this.outPtr, written);
    const efTag = this.codeToSym.get(Number(out[2]));
    const ef = this.manifest.effects[efTag];
    return [efTag, ...ef.fields.map((t, i) => {
      const v = Number(out[3 + i]);
      return t === 'sym' ? this.codeToSym.get(v) : v;
    })];
  }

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

  cull(vp, box) {
    const [, ok] = this._step('cull', [vp.x, vp.y, vp.w, vp.h, box.x, box.y, box.w, box.h]);
    return ok === 1;
  }

  translate(x, y, dx, dy, grid = 0) {
    const [, ox, oy] = this._step('translate', [x, y, dx, dy, grid]);
    return { x: ox, y: oy };
  }
}
