/* Friendly wrapper around reader.wasm (src/reader.c). One Reader per thread. */
(function (root) {
  'use strict';
  class Reader {
    constructor(instance) {
      this.x = instance.exports; this.mem = this.x.memory;
      this.perm = (this.x.__heap_base.value + 15) & ~15; this.top = this.perm;
      this.net = 0; this.tplCache = new Map(); this.model = null;
    }
    static async create(wasmModuleOrBytes) {
      const r = await WebAssembly.instantiate(wasmModuleOrBytes, {});
      return new Reader(r.instance || r);
    }
    // ---- memory: things that stay (weights, templates) then a scratch area reused by every call
    _need(end) { const have = this.mem.buffer.byteLength; if (end > have) this.mem.grow(Math.ceil((end - have) / 65536) + 16); }
    _keep(bytes) { const p = this.perm; this.perm = (p + bytes + 15) & ~15; this._need(this.perm); return p; }
    _begin() { this.top = this.perm; }
    _tmp(bytes) { const p = this.top; this.top = (p + bytes + 15) & ~15; this._need(this.top); return p; }
    u8(p, n) { return new Uint8Array(this.mem.buffer, p, n); }
    f32(p, n) { return new Float32Array(this.mem.buffer, p, n); }

    /* model: {net (SavedModel.readNet), classes, templates: [{value, w, h, g}], red} */
    setModel(model) {
      this.model = model; this.tplCache.clear(); this.perm = (this.x.__heap_base.value + 15) & ~15;
      const n = model.net, ptr = n.w.map(a => { const p = this._keep(a.length * 4); this.f32(p, a.length).set(a); return p; });
      this.net = this._keep(17 * 4);
      new Int32Array(this.mem.buffer, this.net, 17).set([n.ph, n.pw, n.f1, n.f2, n.f3, n.d, n.n, ...ptr]);
      this.scratchFloats = this.x.cnn_scratch(this.net);
      this.pw = n.pw; this.ph = n.ph; this.nc = n.n;
    }

    /* Templates turned black and white at thr, optionally resized to (sx, sy). opt.sane drops ones that no longer look like digits */
    tpls(thr, sx = 1, sy = 1, sane = false) {
      const key = thr + '|' + sx.toFixed(3) + '|' + sy.toFixed(3) + '|' + sane;
      let c = this.tplCache.get(key); if (c) return c;
      const list = []; let rows = 0;
      for (const t of this.model.templates) {
        let { w, h, g } = t;
        if (Math.abs(sx - 1) > 1e-3 || Math.abs(sy - 1) > 1e-3) { const W = Math.max(3, Math.round(w * sx)), H = Math.max(3, Math.round(h * sy)); g = this.resize(g, w, h, W, H); w = W; h = H; }
        if (w > 128) continue;
        if (sane) { let s = 0; for (const v of g) if (v > thr) s++; const f = s / g.length; if (f < 0.04 || f > 0.75) continue; }
        list.push({ value: t.value, w, h, g }); rows += h;
      }
      const bits = this._keep(rows * 16), rec = this._keep(Math.max(1, list.length) * 24), values = []; let off = 0, n = 0;
      for (const t of list) {
        this._begin(); const p = this._tmp(t.g.length); this.u8(p, t.g.length).set(t.g);
        if (this.x.tpl_pack(p, t.w, t.h, thr, rec + 24 * n, bits, off)) { values.push(t.value); n++; off += 2 * t.h; }
      }
      c = { bits, rec, n, values }; this.tplCache.set(key, c); return c;
    }

    resize(g, w, h, W, H) {
      if (w === W && h === H) return g;
      this._begin(); const a = this._tmp(g.length), b = this._tmp(W * H), t = this._tmp(4 * (h * W + 4 * (W + H)));
      this.u8(a, g.length).set(g); this.x.resize(a, w, h, b, W, H, t); return this.u8(b, W * H).slice();
    }
    grey(rgb, red) {
      const n = rgb.length / 3; this._begin(); const a = this._tmp(rgb.length), b = this._tmp(n);
      this.u8(a, rgb.length).set(rgb); this.x.grey(a, b, n, red ? 1 : 0); return this.u8(b, n).slice();
    }

    /* frames: Uint8Array of n grey pictures (fw*fh each); box in the same pixels -> n pictures of pw*ph */
    boxes(frames, n, fw, fh, box) {
      this._begin(); const { pw, ph } = this, a = this._tmp(frames.length), o = this._tmp(n * pw * ph), c = this._tmp(box.w * box.h), t = this._tmp(4 * (box.h * pw + 4 * (pw + ph)));
      this.u8(a, frames.length).set(frames); this.x.boxes(a, n, fw, fh, box.x, box.y, box.w, box.h, o, pw, ph, c, t);
      return this.u8(o, n * pw * ph).slice();
    }
    /* crops: n grey pictures of pw*ph -> {top: Uint8 index, p: Float32, probs?: Float32 n*classes, pt?: probability of truth[i]} */
    read(crops, n, thr, { probs = false, truth = null } = {}) {
      const { pw, ph, nc } = this, sz = pw * ph, top = new Uint8Array(n), p = new Float32Array(n), all = probs ? new Float32Array(n * nc) : null, pt = truth ? new Float32Array(n) : null;
      const step = 64, e = new Float64Array(nc);
      for (let at = 0; at < n; at += step) {
        const m = Math.min(step, n - at); this._begin();
        const b = this._tmp(m * sz), o = this._tmp(m * nc * 4), s = this._tmp(this.scratchFloats * 4), B = this.u8(b, m * sz), off = at * sz;
        for (let i = 0; i < m * sz; i++) B[i] = crops[off + i] > thr ? 1 : 0;
        this.x.cnn(this.net, b, m, o, s);
        const z = this.f32(o, m * nc);
        for (let i = 0; i < m; i++) {
          let mx = -Infinity, am = 0, sum = 0; const r = i * nc;
          for (let j = 0; j < nc; j++) if (z[r + j] > mx) { mx = z[r + j]; am = j; }
          for (let j = 0; j < nc; j++) sum += e[j] = Math.exp(z[r + j] - mx);
          top[at + i] = am; p[at + i] = 1 / sum;
          if (all) for (let j = 0; j < nc; j++) all[(at + i) * nc + j] = e[j] / sum;
          if (pt) pt[at + i] = truth[at + i] < 255 ? e[truth[at + i]] / sum : 0;
        }
      }
      return { top, p, probs: all, pt };
    }
    /* best template in each of n grey pictures (w*h) -> {score, which (index into set.values), all?: n*set.n} */
    match(pics, n, w, h, thr, set, all = false) {
      const score = new Float32Array(n), which = new Int16Array(n), full = all ? new Float32Array(n * set.n) : null, step = 256;
      for (let at = 0; at < n; at += step) {
        const m = Math.min(step, n - at); this._begin();
        const a = this._tmp(m * w * h), o = this._tmp(4 * m * Math.max(1, set.n)), t = this._tmp(this.x.ncc_work(w, h));
        this.u8(a, m * w * h).set(pics.subarray(at * w * h, (at + m) * w * h));
        this.x.ncc(a, m, w, h, thr, set.rec, set.n, set.bits, o, t);
        const r = this.f32(o, m * set.n); if (full) full.set(r, at * set.n);
        for (let i = 0; i < m; i++) { let b = -1, k = -1; for (let j = 0; j < set.n; j++) if (r[i * set.n + j] > b) { b = r[i * set.n + j]; k = j; } score[at + i] = b; which[at + i] = k; }
      }
      return { score, which, all: full };
    }
    locate(g, w, h, thr, set, floor = 0.4, step = 1) {
      this._begin(); const a = this._tmp(w * h), m = this._tmp(w * h), t = this._tmp(w * h), k = this._tmp(this.x.ncc_work(w, h));
      this.u8(a, w * h).set(g); this.x.locate(a, w, h, thr, set.rec, set.n, set.bits, floor, step, m, t, k); return this.u8(m, w * h).slice();
    }
    /* how much two pictures differ: {patch 0..9, sad} */
    change(a, b, w, h, T) {
      this._begin(); const n = w * h, p = this._tmp(n), q = this._tmp(n), s = this._tmp(4), m = this._tmp(n);
      this.u8(p, n).set(a); this.u8(q, n).set(b); const patch = this.x.patch_change(p, q, w, h, T, s, m);
      return { patch, sad: new Int32Array(this.mem.buffer, s, 1)[0] };
    }
  }
  if (typeof module !== 'undefined' && module.exports) module.exports = Reader; else root.Reader = Reader;
})(typeof self !== 'undefined' ? self : this);
