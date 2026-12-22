/* One worker of the pool: owns a Reader, a slice of the recording's clock area and the tuning samples.
   Runs as a Web Worker in the page and as a worker_thread in the Node tests. */
'use strict';
const NODE = typeof importScripts === 'undefined';
if (NODE) { globalThis.Reader = require('./reader.js'); } else importScripts('reader.js');
const port = NODE ? require('node:worker_threads').parentPort : self;

let R = null, F = null, S = null;   // reader, frames {start, n, lead, w, h, g}, samples {n, w, h, g, truth}
const TPL_THRS = [100, 130, 160, 190, 220];

const whiteShare = (g, thr) => { let s = 0; for (let i = 0; i < g.length; i++) if (g[i] > thr) s++; return s / g.length; };
function cut(g, w, box) {
  const o = new Uint8Array(box.w * box.h);
  for (let r = 0; r < box.h; r++) o.set(g.subarray((box.y + r) * w + box.x, (box.y + r) * w + box.x + box.w), r * box.w);
  return o;
}

const ops = {
  async init({ wasm }) { R = await Reader.create(wasm); return { ok: true }; },
  model({ model }) { R.setModel(model); return { ok: true }; },

  /* one sample frame: where do the digit templates match? Only templates with a sensible share of white at this
     threshold, the same ones `evidence` trusts: a nearly blank template "matches" plain background at 0.9 */
  locate({ g, w, h, thr, sx, sy, floor, step }) { const m = R.locate(g, w, h, thr, R.tpls(thr, sx, sy, true), floor, step || 1); return { r: m, t: [m.buffer] }; },

  /* this worker's slice of the recording; g holds one extra frame in front when lead is 1 */
  frames(f) { F = f; return { ok: true }; },
  /* frames where the picture inside `area` clearly changes (some 3x3 patch has >= need pixels past T) */
  cuts({ area, T, need }) {
    const sz = F.w * F.h, at = i => cut(F.g.subarray((i + F.lead) * sz, (i + F.lead + 1) * sz), F.w, area), out = [];
    const differs = (a, b) => R.change(a, b, area.w, area.h, T).patch >= need;
    let prev = F.lead && F.n ? at(-1) : null, first = prev;
    for (let i = 0; i < F.n; i++) {
      const a = at(i);
      if (prev && (differs(prev, a) || differs(first, a))) { out.push(F.start + i); first = a; }
      if (!first) first = a;
      prev = a;
    }
    return out;
  },
  /* group pictures that look the same. pics: n*w*h, already in the order to try */
  group({ pics, n, w, h, T, need, max }) {
    const sz = w * h, reps = [], id = new Int32Array(n).fill(-1);
    for (let i = 0; i < n; i++) {
      const a = pics.subarray(i * sz, (i + 1) * sz), near = [];
      for (let j = 0; j < reps.length; j++) {
        const b = reps[j]; let s = 0;
        for (let k = 0; k < sz; k++) { const d = a[k] - b[k]; s += d < 0 ? -d : d; }
        near.push([s, j]);
      }
      near.sort((x, y) => x[0] - y[0]);
      for (const [, j] of near.slice(0, 4)) if (R.change(a, reps[j], w, h, T).patch < need) { id[i] = j; break; }
      if (id[i] < 0 && reps.length < max) { id[i] = reps.length; reps.push(a.slice()); }
    }
    return { id, n: reps.length };
  },

  /* What does one look show? Two separate opinions: the templates (anywhere in the area, several thresholds) and
     the network (9 positions x several thresholds around each box). pics: n region pictures of the same look */
  evidence({ pics, n, w, h, area, bases, thrs, bin }) {
    const nc = R.nc, sz = w * h, classes = R.model.classes, tpl = new Float32Array(nc).fill(-1), cnn = new Float32Array(nc);
    const sx = bases[0].w / R.pw, sy = bases[0].h / R.ph, asz = area.w * area.h, small = new Uint8Array(n * asz);
    for (let i = 0; i < n; i++) small.set(cut(pics.subarray(i * sz, (i + 1) * sz), w, area), i * asz);
    for (const thr of new Set([...TPL_THRS, bin])) {
      const share = whiteShare(small, thr);
      if (share < 0.03 || share > 0.62) continue;                    // nearly all black or white tells nothing
      const set = R.tpls(thr, sx, sy, true);
      if (!set.n) continue;
      const m = R.match(small, n, area.w, area.h, thr, set, true);
      for (let j = 0; j < set.n; j++) {
        const c = classes.indexOf(set.values[j]);
        if (c < 0) continue;
        let s = 0; for (let i = 0; i < n; i++) s += m.all[i * set.n + j];
        if (s / n > tpl[c]) tpl[c] = s / n;
      }
    }
    let sum = 0;
    for (const b of bases) for (const dx of [-2, 0, 2]) for (const dy of [-2, 0, 2]) {
      const box = { x: b.x + dx, y: b.y + dy, w: b.w, h: b.h };
      if (box.x < 0 || box.y < 0 || box.x + box.w > w || box.y + box.h > h) continue;
      const c = R.boxes(pics, n, w, h, box);
      for (const thr of thrs) {
        const share = whiteShare(c, thr);
        if (share < 0.03 || share > 0.7) continue;
        const p = R.read(c, n, thr, { probs: true }).probs;
        for (let i = 0; i < n * nc; i++) cnn[i % nc] += p[i];
        sum += n;
      }
    }
    if (sum) for (let j = 0; j < nc; j++) cnn[j] /= sum;
    return { r: { tpl, cnn }, t: [tpl.buffer, cnn.buffer] };
  },

  samples(s) { S = s; return { ok: true }; },
  /* share of samples read right and mean confidence, for each box x threshold. A quarter of the samples goes first;
     settings that are already hopeless on those are not read any further */
  grid({ boxes, thrs }) {
    const sz = S.w * S.h, acc = new Float32Array(boxes.length * thrs.length).fill(-1), conf = new Float32Array(acc.length);
    if (!S.parts) {
      const pick = f => {
        const l = []; for (let i = 0; i < S.n; i++) if (f(i)) l.push(i);
        const g = new Uint8Array(l.length * sz), t = new Uint8Array(l.length);
        l.forEach((i, k) => { g.set(S.g.subarray(i * sz, (i + 1) * sz), k * sz); t[k] = S.truth[i]; });
        return { g, t, n: l.length };
      };
      S.parts = [pick(i => i % 4 === 0), pick(i => i % 4 !== 0)];
    }
    const go = (part, thr, crops) => {
      const r = R.read(crops, part.n, thr, { truth: part.t }); let ok = 0, c = 0;
      for (let i = 0; i < part.n; i++) { if (r.top[i] === part.t[i]) ok++; c += r.pt[i]; }
      return [ok, c];
    };
    const [first, rest] = S.parts;
    boxes.forEach((b, i) => {
      if (b.x < 0 || b.y < 0 || b.x + b.w > S.w || b.y + b.h > S.h) return;
      const c1 = R.boxes(first.g, first.n, S.w, S.h, b); let c2 = null;
      thrs.forEach((thr, k) => {
        let [ok, c] = go(first, thr, c1), n = first.n;
        if (ok >= 0.8 * n && rest.n) {
          if (!c2) c2 = R.boxes(rest.g, rest.n, S.w, S.h, b);
          const [o2, k2] = go(rest, thr, c2); ok += o2; c += k2; n += rest.n;
        } else if (rest.n) ok = Math.min(ok, 0.79 * n);
        acc[i * thrs.length + k] = ok / n; conf[i * thrs.length + k] = c / n;
      });
    });
    return { r: { acc, conf }, t: [acc.buffer, conf.buffer] };
  },

  /* read pictures with one setting: the network's answer, how sure it is, best template score */
  readPics({ pics, n, w, h, box, thr }) {
    const c = R.boxes(pics, n, w, h, box), a = R.read(c, n, thr), m = R.match(c, n, R.pw, R.ph, thr, R.tpls(thr));
    return { r: { top: a.top, p: a.p, ncc: m.score }, t: [a.top.buffer, a.p.buffer, m.score.buffer] };
  },
  /* the same for every frame this worker holds */
  readAll({ box, thr }) {
    if (!F || !F.n) return { n: 0 };
    const sz = F.w * F.h, o = ops.readPics({ pics: F.g.subarray(F.lead * sz, (F.lead + F.n) * sz), n: F.n, w: F.w, h: F.h, box, thr });
    o.r.start = F.start; o.r.n = F.n; return o;
  },
};

async function onmsg(m) {
  try {
    const o = await ops[m.op](m.a), wrapped = o && o.t;
    port.postMessage({ id: m.id, r: wrapped ? o.r : o }, wrapped ? o.t : []);
  } catch (e) { port.postMessage({ id: m.id, e: String((e && e.message) || e) }); }
}
if (NODE) port.on('message', onmsg); else port.onmessage = e => onmsg(e.data);
