/* Opens a shot-clock model folder in the browser: the JSON, the weights inside the TensorFlow SavedModel, and the order
   of its answers. No TensorFlow: the weights file is a "tensor bundle" (a small sorted table plus raw numbers), read here.
   Works in the page, in workers and in Node (test/parity.mjs compares it with TensorFlow). */
(function (root) {
  'use strict';
  // ---------------------------------------------------------------- values
  const VALUES70 = []; for (let i = 0; i < 50; i++) VALUES70.push((i / 10).toFixed(1)); for (let i = 5; i < 25; i++) VALUES70.push(String(i));
  // Order of the 70 answers when the JSON doesn't list them (checked against TensorFlow on eight models): the text
  // without its dot and leading zeros, decimals first when equal -> 0.0, 0.1, 1.0, 10, 1.1, 11, ...
  const key = s => s.replace('.', '').replace(/^0+/, '');
  const ENGINE70 = VALUES70.slice().sort((a, b) => { const x = key(a), y = key(b); return x < y ? -1 : x > y ? 1 : (a.includes('.') ? 0 : 1) - (b.includes('.') ? 0 : 1); });
  // "10.0" and "10" are the same number on screen; below 5 the clock really shows the ".0"
  const canon = s => { const m = /^(\d+)\.0$/.exec(s); return m && +m[1] >= 5 ? m[1] : s; };
  const isValue = s => /^\d{1,2}(\.\d)?$/.test(s);
  const byClock = (a, b) => (b - a) || ((a.includes('.') ? 1 : 0) - (b.includes('.') ? 1 : 0));   // 24 ... 5, 4.9 ... 0.0

  function classOrder(params, n) {
    if (Array.isArray(params.classes) && params.classes.length === n) return { classes: params.classes.map(c => canon(String(c))), from: 'json' };
    if (n === 70) return { classes: ENGINE70.slice(), from: 'engine' };
    throw new Error(`This model has ${n} answers and its JSON doesn't say which numbers they are ("classes").`);
  }

  // ---------------------------------------------------------------- tensor bundle
  function varint(u, p) { let r = 0, m = 1, b; do { b = u[p.i++]; r += (b & 127) * m; m *= 128; } while (b & 128); return r; }
  function block(u, off, size) {
    if (u[off + size] !== 0) throw new Error('The weights index is compressed, which this page cannot read.');
    const dv = new DataView(u.buffer, u.byteOffset + off, size), nr = dv.getUint32(size - 4, true), end = off + size - 4 - 4 * nr;
    const out = [], p = { i: off }; let last = [];
    while (p.i < end) {
      const sh = varint(u, p), un = varint(u, p), vl = varint(u, p);
      const k = last.slice(0, sh).concat(Array.from(u.subarray(p.i, p.i + un))); p.i += un;
      out.push([String.fromCharCode(...k), u.subarray(p.i, p.i + vl)]); p.i += vl; last = k;
    }
    return out;
  }
  function entry(v) {                                   // BundleEntryProto
    const e = { dtype: 0, shape: [], shard: 0, offset: 0, size: 0 }, p = { i: 0 };
    while (p.i < v.length) {
      const t = varint(v, p), f = t >> 3, w = t & 7;
      if (w === 0) { const x = varint(v, p); if (f === 1) e.dtype = x; else if (f === 3) e.shard = x; else if (f === 4) e.offset = x; else if (f === 5) e.size = x; }
      else if (w === 5) p.i += 4; else if (w === 1) p.i += 8;
      else if (w === 2) {
        const n = varint(v, p), end = p.i + n;
        if (f === 2) while (p.i < end) {                // TensorShapeProto { repeated Dim dim = 2 { int64 size = 1 } }
          const tt = varint(v, p);
          if (tt === 18) { const l = varint(v, p), de = p.i + l; let s = 0; while (p.i < de) { const t3 = varint(v, p); if (t3 === 8) s = varint(v, p); else p.i = de; } e.shape.push(s); }
          else varint(v, p);
        }
        p.i = end;
      } else throw new Error('Unreadable weights index.');
    }
    return e;
  }
  function readBundle(indexBuf, dataBuf) {
    const u = new Uint8Array(indexBuf), n = u.length;
    if (n < 48 || new DataView(u.buffer, u.byteOffset).getUint32(n - 8, true) !== 0x8b80fb57) throw new Error('variables.index is not a TensorFlow weights index.');
    const p = { i: n - 48 }; varint(u, p); varint(u, p); const io = varint(u, p), is = varint(u, p), out = new Map();
    for (const [, h] of block(u, io, is)) { const q = { i: 0 }, o = varint(h, q), s = varint(h, q); for (const [k, v] of block(u, o, s)) if (k) out.set(k, entry(v)); }
    return {
      names: [...out.keys()],
      get(name) {
        const e = out.get(name); if (!e) return null;
        if (e.dtype !== 1) throw new Error('Weights are not 32-bit floats.');
        if (e.offset + e.size > dataBuf.byteLength) throw new Error('The weights file is cut short (variables.data-00000-of-00001).');
        return { shape: e.shape, data: new Float32Array(dataBuf.slice(e.offset, e.offset + e.size)) };
      },
    };
  }

  // The three convolutions and two dense layers every shot-clock model has
  function readNet(indexBuf, dataBuf, pw, ph) {
    const B = readBundle(indexBuf, dataBuf), L = [];
    for (let i = 0; i < 12; i++) {
      const base = `layer_with_weights-${i}/`, k = B.get(base + 'kernel/.ATTRIBUTES/VARIABLE_VALUE'), b = B.get(base + 'bias/.ATTRIBUTES/VARIABLE_VALUE');
      if (!k) break; L.push({ k, b });
    }
    const S = L.map(l => l.k.shape.join('x')), bad = why => new Error(`This model isn't built like the shot-clock models this page knows (${why}; layers: ${S.join(', ') || 'none found'}).`);
    if (L.length !== 5 || L.some(l => !l.b)) throw bad('expected 3 convolutions and 2 dense layers');
    const [a, b, c, d, e] = L.map(l => l.k.shape);
    if (a.length !== 4 || b.length !== 4 || c.length !== 4 || d.length !== 2 || e.length !== 2 || [a, b, c].some(s => s[0] !== 3 || s[1] !== 3)) throw bad('unexpected layer shapes');
    const f = v => (((((v - 2) >> 1) - 2) >> 1) - 2) >> 1;
    if (a[2] !== 1 || b[2] !== a[3] || c[2] !== b[3] || d[0] !== f(ph) * f(pw) * c[3] || e[0] !== d[1])
      throw bad(`the weights don't fit the JSON's processing_size ${pw} x ${ph}`);
    return { ph, pw, f1: a[3], f2: b[3], f3: c[3], d: d[1], n: e[1], w: L.flatMap(l => [l.k.data, l.b.data]) };
  }

  function readParams(text) {
    const cfg = JSON.parse(text), p = cfg.params;
    if (!p || !p.rect || !p.processing_size) return null;
    const num = (v, d) => (v === undefined || v === null || isNaN(+v) ? d : +v);
    return {
      config: cfg, pw: Math.round(num(p.processing_size.w)), ph: Math.round(num(p.processing_size.h)),
      rect: { x: num(p.rect.x), y: num(p.rect.y), w: num(p.rect.w), h: num(p.rect.h) },
      bin: Math.round(num(p.binary_threshold, 128)), cc: num(p.cross_correlation_threshold, 0.6), det: num(p.detection_threshold, 0.5),
      red: !!p.preprocess_with_red_channel, channel: cfg.channel || '', params: p,
    };
  }
  // DigitTemplates file name -> the number it shows ("0.0_1.png" -> "0.0"; "5.0" in a whole-number model -> "5")
  function templateValue(name, classes) {
    const s = name.replace(/\.[^.]+$/, '').replace(/_\d+$/, ''); if (!isValue(s)) return null;
    for (const v of [canon(s), s, s.replace(/\.0$/, '')]) if (classes.includes(v)) return v;
    return canon(s);
  }

  const api = { VALUES70, ENGINE70, canon, isValue, byClock, classOrder, readBundle, readNet, readParams, templateValue };
  if (typeof module !== 'undefined' && module.exports) module.exports = api; else root.SavedModel = api;
})(typeof self !== 'undefined' ? self : this);
