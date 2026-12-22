/* From a recording to a list of numbers and the settings that read them all.
   Runs on a Pool of workers (worker.js); nothing here touches the page. */
(function (root) {
  'use strict';
  const NODE = typeof module !== 'undefined' && module.exports;
  const SM = NODE ? require('./savedmodel.js') : root.SavedModel;
  const NO_CLOCK = 'no clock', IGNORE = 'ignore', TPL_CLOCK = 0.65, PATCH = 6;

  class Cancelled extends Error { constructor() { super('Cancelled'); this.cancelled = true; } }

  // ---------------------------------------------------------------- worker pool
  class Pool {
    constructor(n, make) {
      this.ws = Array.from({ length: n }, () => make()); this.wait = new Map(); this.id = 0;
      for (const w of this.ws) {
        const f = d => { const p = this.wait.get(d.id); this.wait.delete(d.id); if (p) d.e ? p.rej(new Error(d.e)) : p.res(d.r); };
        if (w.on) w.on('message', f); else w.onmessage = e => f(e.data);
      }
    }
    get n() { return this.ws.length; }
    to(i, op, a, transfer = []) { return new Promise((res, rej) => { const id = ++this.id; this.wait.set(id, { res, rej }); this.ws[i].postMessage({ id, op, a }, transfer); }); }
    all(op, a) { return Promise.all(this.ws.map((_, i) => this.to(i, op, a))); }
    /* run many jobs, each on whichever worker is free. A job may be a function that builds it just in time */
    async map(jobs, op, { transfer = null, done = null, stop = null } = {}) {
      const out = new Array(jobs.length); let next = 0, fin = 0;
      await Promise.all(this.ws.map(async (_, i) => {
        while (next < jobs.length) {
          if (stop && stop()) throw new Cancelled();
          const k = next++, j = typeof jobs[k] === 'function' ? jobs[k]() : jobs[k];
          out[k] = await this.to(i, op, j, transfer ? transfer(j) : []);
          fin++; if (done) done(fin / jobs.length);
        }
      }));
      return out;
    }
    close() { for (const w of this.ws) w.terminate(); }
  }

  // ---------------------------------------------------------------- boxes
  const rectPx = (r, W, H) => ({ x: Math.trunc(r.x * W), y: Math.trunc(r.y * H), w: Math.trunc(r.w * W), h: Math.trunc(r.h * H) });
  // the JSON value that lands on the same pixel whether the engine rounds down or to nearest
  function toNorm(px, size) {
    for (const d of [4, 5, 6]) { const v = +((px + 0.3) / size).toFixed(d); if (Math.trunc(v * size) === px && Math.round(v * size) === px) return v; }
    return +((px + 0.3) / size).toFixed(6);
  }
  function rectNorm(box, W, H, keep) {
    const o = {};
    for (const [k, s] of [['x', W], ['y', H], ['w', W], ['h', H]]) o[k] = keep && Math.trunc(keep[k] * s) === box[k] ? keep[k] : toNorm(box[k], s);
    return o;
  }
  const shift = (b, r) => ({ x: b.x - r.x, y: b.y - r.y, w: b.w, h: b.h });
  const inside = (b, r) => b.x >= r.x && b.y >= r.y && b.x + b.w <= r.x + r.w && b.y + b.h <= r.y + r.h;

  // ---------------------------------------------------------------- 1. find the clock
  /* Share of neighbouring sample frames in which the picture inside the box differs. A team's score matches the digit
     templates just as well as the shot clock does, but it stays the same */
  function changes(frames, b) {
    const W = frames[0].w, x1 = Math.min(W, b.x + b.w), y1 = Math.min(frames[0].h, b.y + b.h); let d = 0;
    for (let i = 1; i < frames.length; i++) {
      const p = frames[i - 1].g, q = frames[i].g; let n = 0;
      for (let y = b.y; y < y1; y++) for (let x = b.x; x < x1; x++) if (Math.abs(p[y * W + x] - q[y * W + x]) > 45) n++;
      if (n >= 0.008 * b.w * b.h) d++;
    }
    return frames.length > 1 ? d / (frames.length - 1) : 1;
  }
  /* Look for the model's digits inside one window of the sample frames. Returns the best spots {score, x, y, w, h} */
  async function scan(pool, M, frames, win, bw, bh, thr, { step = 1, top = 3, stop = null, done = null } = {}) {
    const { w: W } = frames[0], { x: x0, y: y0, w, h } = win, out = [];
    const cuts = frames.map(f => () => { const o = new Uint8Array(w * h); for (let r = 0; r < h; r++) o.set(f.g.subarray((y0 + r) * W + x0, (y0 + r) * W + x0 + w), r * w); return { g: o, w, h, thr, sx: bw / M.pw, sy: bh / M.ph, floor: 0.4, step }; });
    const maps = await pool.map(cuts, 'locate', { stop, done, transfer: j => [j.g.buffer] });
    // a spot counts when it matches in most frames: the 60th percentile over the frames
    const n = maps.length, S = new Uint8Array(w * h), v = new Uint8Array(n), k = Math.floor(0.6 * (n - 1));
    for (let i = 0; i < S.length; i++) {
      let any = 0; for (let j = 0; j < n; j++) { v[j] = maps[j][i]; if (v[j]) any++; }
      if (any < n - k) continue;
      v.sort(); S[i] = v[k];
    }
    for (let r = 0; r < top; r++) {
      let m = 0, at = 0; for (let i = 0; i < S.length; i++) if (S[i] > m) { m = S[i]; at = i; }
      if (!m) break;
      const px = at % w, py = (at / w) | 0; let sx = 0, sy = 0, cnt = 0;      // middle of the flat top (the maps are widened 2 px each way)
      for (let y = Math.max(0, py - 6); y <= Math.min(h - 1, py + 6); y++) for (let x = Math.max(0, px - 6); x <= Math.min(w - 1, px + 6); x++) if (S[y * w + x] >= m - 2) { sx += x; sy += y; cnt++; }
      const c = { score: m / 250, x: Math.max(0, Math.round(x0 + sx / cnt - bw / 2)), y: Math.max(0, Math.round(y0 + sy / cnt - bh / 2)), w: bw, h: bh, thr };
      c.moves = changes(frames, c); out.push(c);
      for (let y = Math.max(0, py - (bh >> 1)); y <= Math.min(h - 1, py + (bh >> 1)); y++) S.fill(0, y * w + Math.max(0, px - (bw >> 1)), y * w + Math.min(w, px + (bw >> 1) + 1));
    }
    return out;
  }
  const covers = (b, p, m = 3) => p.x >= b.x - m && p.x < b.x + b.w + m && p.y >= b.y - m && p.y < b.y + b.h + m;
  const windowAt = (cx, cy, rx, ry, W, H) => { const x = Math.max(0, Math.round(cx - rx)), y = Math.max(0, Math.round(cy - ry)); return { x, y, w: Math.min(W, Math.round(cx + rx)) - x, h: Math.min(H, Math.round(cy + ry)) - y }; };

  /* frames: [{g (grey), w, h}] whole pictures. near: {x,y} to look around; else the model's own box first, then wider,
     then the whole picture. Returns candidates, best first (with near: only boxes covering that point); below 0.65
     the model's digits don't really match */
  async function locate(pool, M, frames, { near = null, progress = () => {}, stop = null } = {}) {
    const { w: W, h: H } = frames[0], cur = rectPx(M.rect, W, H), c = near || { x: cur.x + cur.w / 2, y: cur.y + cur.h / 2 }, found = [];
    const thrs = [M.bin, ...[150, 110, 190].filter(t => Math.abs(t - M.bin) > 20)], rank = o => o.score - (o.w === cur.w ? 0 : 0.03) - (o.moves < 0.2 ? 0.3 : 0);
    const add = l => { found.push(...l); found.sort((a, b) => rank(b) - rank(a)); return found.length ? rank(found[0]) : 0; };
    const ok = win => win.w > cur.w && win.h > cur.h;
    if (near) {   // the person clicked on the clock: only boxes that cover that point count, best first
      const win = windowAt(c.x, c.y, 1.8 * cur.w, 1.8 * cur.h, W, H), scales = [1, 0.9, 1.1, 0.8, 1.25, 0.67, 1.5]; let i = 0;
      const best = () => { const h = found.filter(o => covers(o, near)); return h.length ? rank(h[0]) : 0; };
      all: for (const s of scales) { for (const t of thrs) { progress(i++ / (scales.length * thrs.length)); if (ok(win)) { add(await scan(pool, M, frames, win, Math.round(cur.w * s), Math.round(cur.h * s), t, { stop })); if (best() >= 0.88) break all; } } if (best() >= 0.8) break; }
      return found.filter(o => covers(o, near));
    }
    for (const [rx, ry, f] of [[cur.w + 50, cur.h + 40, 0.1], [320, 200, 0.4]]) {
      const win = windowAt(c.x, c.y, rx, ry, W, H); if (!ok(win)) continue;
      for (const t of thrs) if (add(await scan(pool, M, frames, win, cur.w, cur.h, t, { stop })) >= 0.85) return found;
      progress(f); if (found.length && rank(found[0]) >= 0.78) return found;
      if (f < 0.2) for (const s of [1.1, 0.9, 1.25, 0.8]) for (const t of thrs.slice(0, 2)) if (add(await scan(pool, M, frames, win, Math.round(cur.w * s), Math.round(cur.h * s), t, { stop })) >= 0.82) return found;
    }
    // whole picture: every second pixel first, then a close look at the best few spots, also a little larger and smaller
    const some = frames.filter((_, i) => frames.length <= 8 || i % 2 === 0), rough = [], sizes = [1, 0.67, 1.5]; let i = 0;
    for (const s of sizes) for (const t of thrs.slice(0, 2)) rough.push(...await scan(pool, M, some, { x: 0, y: 0, w: W, h: H }, Math.round(cur.w * s), Math.round(cur.h * s), t, { step: 2, top: 5, stop, done: q => progress(0.4 + 0.45 * (i + q) / 6) })), i++;
    rough.sort((a, b) => rank(b) - rank(a)); let j = 0;
    for (const r of rough.slice(0, 8)) { add(await scan(pool, M, frames, windowAt(r.x + r.w / 2, r.y + r.h / 2, r.w * 0.8, r.h * 0.8, W, H), r.w, r.h, r.thr, { top: 1, stop })); progress(0.85 + 0.15 * ++j / 8); }
    return found;
  }

  /* the part of the picture worth keeping: the clock, the model's own box if it is close by, and room to move */
  function regionFor(M, box, W, H) {
    const mx = 24 + Math.ceil(0.4 * box.w), my = 20 + Math.ceil(0.5 * box.h), c = rectPx(M.rect, W, H);
    let x0 = box.x - mx, y0 = box.y - my, x1 = box.x + box.w + mx, y1 = box.y + box.h + my;
    if (Math.abs(c.x - box.x) <= 90 && Math.abs(c.y - box.y) <= 90) { x0 = Math.min(x0, c.x - 6); y0 = Math.min(y0, c.y - 6); x1 = Math.max(x1, c.x + c.w + 6); y1 = Math.max(y1, c.y + c.h + 6); }
    x0 = Math.max(0, x0) & ~1; y0 = Math.max(0, y0) & ~1; x1 = Math.min(W, (x1 + 1) & ~1); y1 = Math.min(H, (y1 + 1) & ~1);
    return { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
  }

  // ---------------------------------------------------------------- 2. grab the numbers
  function otsu(pics) {
    const h = new Float64Array(256); for (const v of pics) h[v]++;
    let n = 0, sum = 0; for (let i = 0; i < 256; i++) { n += h[i]; sum += i * h[i]; }
    let w0 = 0, s0 = 0, best = -1, thr = 128, lo = 0, hi = 0;
    for (let i = 0; i < 255; i++) {
      w0 += h[i]; s0 += i * h[i]; if (!w0 || w0 === n) continue;
      const m0 = s0 / w0, m1 = (sum - s0) / (n - w0), v = w0 * (n - w0) * (m1 - m0) ** 2;
      if (v > best) { best = v; thr = i; lo = m0; hi = m1; }
    }
    return { thr, lo, hi };
  }

  /* an: {n, fps, start, W, H, region, box0, g: Uint8Array n*rw*rh (grey)} -> adds an.segs [{a,b,look}] and an.looks */
  async function grabNumbers(pool, M, an, { progress = () => {}, stop = null } = {}) {
    const { region: rg, n } = an, sz = rg.w * rg.h, b0 = shift(an.box0, rg);
    const per = Math.ceil(n / pool.n);                 // each worker gets its own slice, plus the frame before it
    await Promise.all(pool.ws.map((_, i) => {
      const s = Math.min(n, i * per), e = Math.min(n, s + per), lead = s > 0 && e > s ? 1 : 0, g = an.g.slice((s - lead) * sz, e * sz);
      return pool.to(i, 'frames', { start: s, n: e - s, lead, w: rg.w, h: rg.h, g }, [g.buffer]);
    }));
    const area = { x: Math.max(0, b0.x - 3), y: Math.max(0, b0.y - 3) };
    area.w = Math.min(rg.w, b0.x + b0.w + 3) - area.x; area.h = Math.min(rg.h, b0.y + b0.h + 3) - area.y;
    const pic = i => { const o = new Uint8Array(area.w * area.h), f = i * sz; for (let r = 0; r < area.h; r++) o.set(an.g.subarray(f + (area.y + r) * rg.w + area.x, f + (area.y + r) * rg.w + area.x + area.w), r * area.w); return o; };
    // how strongly do the digits stand out? the middle value over sample frames, so odd frames don't matter
    const con = [], ks = Math.min(n, 60); for (let k = 0; k < ks; k++) { const o = otsu(pic(Math.floor((k + 0.5) * n / ks))); con.push(o.hi - o.lo); }
    con.sort((a, b) => a - b);
    const T = Math.round(Math.min(60, Math.max(14, 0.33 * con[con.length >> 1]))); an.changeT = T; an.area = area;
    progress(0.05, 'Finding where the clock changes');
    const cuts = (await pool.all('cuts', { area, T, need: PATCH })).flat().sort((a, b) => a - b), edge = [0, ...cuts.filter(c => c > 0), n], segs = [];
    for (let i = 0; i + 1 < edge.length; i++) if (edge[i + 1] > edge[i]) segs.push({ a: edge[i], b: edge[i + 1], look: -1 });
    if (stop && stop()) throw new Cancelled();
    // identical looks together, longest first
    const len = i => segs[i].b - segs[i].a, order = segs.map((s, i) => i).filter(i => len(i) >= 2).sort((i, j) => len(j) - len(i)).slice(0, 4000);
    const asz = area.w * area.h, pics = new Uint8Array(order.length * asz); order.forEach((i, k) => pics.set(pic((segs[i].a + segs[i].b) >> 1), k * asz));
    progress(0.15, 'Grouping what the clock showed');
    const gr = order.length ? await pool.to(0, 'group', { pics, n: order.length, w: area.w, h: area.h, T, need: PATCH, max: 900 }, [pics.buffer]) : { id: [], n: 0 };
    order.forEach((i, k) => { segs[i].look = gr.id[k]; });
    const looks = Array.from({ length: gr.n }, (_, i) => ({ id: i, segs: [], frames: 0 }));
    segs.forEach((s, i) => { if (s.look >= 0) { looks[s.look].segs.push(i); looks[s.look].frames += s.b - s.a; } });
    // read every look many ways
    const cur = shift(rectPx(M.rect, an.W, an.H), rg), bases = [b0];
    if (inside(cur, { x: 0, y: 0, w: rg.w, h: rg.h }) && (cur.x !== b0.x || cur.y !== b0.y || cur.w !== b0.w)) bases.push(cur);
    const thrs = [...new Set([100, 130, 160, 190, 215, M.bin])], mid = q => (q.a + q.b) >> 1;
    const ev = await pool.map(looks.map(l => () => {
      const s = l.segs.map(i => segs[i]).sort((x, y) => (y.b - y.a) - (x.b - x.a)), f = [...new Set(s.length > 1 ? s.slice(0, 3).map(mid) : [mid(s[0]), s[0].a, s[0].b - 1])];
      const g = new Uint8Array(f.length * sz); f.forEach((i, k) => g.set(an.g.subarray(i * sz, (i + 1) * sz), k * sz)); l.rep = f[0];
      return { pics: g, n: f.length, w: rg.w, h: rg.h, area, bases, thrs, bin: M.bin };
    }), 'evidence', { transfer: j => [j.pics.buffer], stop, done: f => progress(0.2 + 0.78 * f, 'Reading every number') });
    const top = a => { let t = 0; for (let j = 0; j < a.length; j++) if (a[j] > a[t]) t = j; return t; };
    looks.forEach((l, i) => { l.tpl = ev[i].tpl; l.cnn = ev[i].cnn; l.tplTop = top(l.tpl); l.tplScore = l.tpl[l.tplTop]; l.cnnTop = top(l.cnn); l.clock = l.tplScore >= TPL_CLOCK; });
    an.segs = segs; an.looks = looks;
    countdown(M, an); progress(1, 'Done');
    return an;
  }

  /* The clock counts down one step at a time, so the order of what it showed settles doubtful reads: the most likely
     path through the recording (Viterbi). Whether there is a clock at all is the templates' call only; the network
     names a number with 100% confidence for a picture of the floor. Sets look.value and look.sure */
  function countdown(M, an) {
    const cl = M.classes, vals = [...new Set(cl)].sort(SM.byClock), nv = vals.length, NC = nv, first = vals.map(v => cl.indexOf(v));
    const segs = an.segs, ns = segs.length; if (!ns) return;
    const drawn = new Set(M.templates.map(t => t.value)), blind = vals.map(v => !drawn.has(v));      // numbers without a digit picture: only the network can name them
    const emit = segs.map(s => {
      const e = new Float32Array(nv + 1), l = s.look >= 0 ? an.looks[s.look] : null;
      if (!l) { e.fill(-0.5); return e; }
      for (let v = 0; v < nv; v++) e[v] = l.clock ? Math.log(0.01 + l.cnn[first[v]]) + (blind[v] ? -1 : 14 * (Math.max(-0.2, l.tpl[first[v]]) - l.tplScore)) : -9;
      e[NC] = l.clock ? -14 : 0; return e;
    });
    const move = (p, q) => {
      if (p === q) return -0.3;
      if (p === NC || q === NC) return -2.5;
      if (q === p + 1) return 0;
      if (q < p) return q === 0 || vals[q] === '24' || vals[q] === '14' ? -2.5 : -3.5;     // reset upwards
      return -6 - 0.02 * (q - p);                                                           // numbers skipped
    };
    const back = []; let cur = emit[0].slice();
    for (let t = 1; t < ns; t++) {
      const nx = new Float32Array(nv + 1), bk = new Int16Array(nv + 1);
      for (let q = 0; q <= nv; q++) { let b = -1e9, k = 0; for (let p = 0; p <= nv; p++) { const s = cur[p] + move(p, q); if (s > b) { b = s; k = p; } } nx[q] = b + emit[t][q]; bk[q] = k; }
      back.push(bk); cur = nx;
    }
    let s = 0; for (let q = 0; q <= nv; q++) if (cur[q] > cur[s]) s = q;
    const path = new Array(ns); path[ns - 1] = s; for (let t = ns - 1; t > 0; t--) path[t - 1] = s = back[t - 1][s];
    const votes = an.looks.map(() => new Map());
    segs.forEach((g, t) => { if (g.look >= 0) { const v = path[t] === NC ? NO_CLOCK : vals[path[t]], m = votes[g.look]; m.set(v, (m.get(v) || 0) + g.b - g.a); } });
    an.looks.forEach((l, i) => {
      const top = [...votes[i]].sort((a, b) => b[1] - a[1]); l.value = l.proposal = top.length ? top[0][0] : NO_CLOCK;
      l.sure = l.value === NO_CLOCK ? !l.clock : top.length === 1 && cl[l.tplTop] === l.value && (cl[l.cnnTop] === l.value || l.tplScore >= 0.9);
    });
  }

  /* one card per number: every look with the same value */
  function numbers(an, classes) {
    const by = new Map(), rank = v => v === NO_CLOCK ? 1e6 : v === IGNORE ? 1e6 + 1 : -v + (v.includes('.') ? 0.001 : 0);
    for (const l of an.looks) { if (!by.has(l.value)) by.set(l.value, []); by.get(l.value).push(l); }
    return [...by].map(([value, looks]) => {
      looks.sort((a, b) => b.frames - a.frames);
      return { value, looks, frames: looks.reduce((s, l) => s + l.frames, 0), rep: looks[0].rep, sure: looks.every(l => l.sure), readable: value === NO_CLOCK || value === IGNORE || classes.includes(value) };
    }).sort((a, b) => rank(a.value) - rank(b.value));
  }
  /* per frame: the number, NO_CLOCK, or null (not scored) */
  function truth(an) {
    const t = new Array(an.n).fill(null);
    for (const s of an.segs) if (s.look >= 0) { const v = an.looks[s.look].value; if (v !== IGNORE) for (let i = s.a; i < s.b; i++) t[i] = v; }
    return t;
  }
  /* steps of the countdown that skip a number: usually a wrong label, or a number the recording never shows */
  function oddSteps(an, classes) {
    const vals = [...new Set(classes)].sort(SM.byClock), seq = [], out = [];
    for (const s of an.segs) {
      const v = s.look >= 0 ? an.looks[s.look].value : null; if (v === null && s.b - s.a <= 3) continue;
      const l = seq[seq.length - 1]; if (l && l.v === v) l.b = s.b; else seq.push({ v, a: s.a, b: s.b });
    }
    for (let i = 1; i < seq.length; i++) { const p = vals.indexOf(seq[i - 1].v), q = vals.indexOf(seq[i].v); if (p >= 0 && q > p + 1) out.push({ from: vals[p], to: vals[q], frame: seq[i].a }); }
    return out;
  }

  // ---------------------------------------------------------------- 3. score settings
  async function readAll(pool, an, box, thr) {
    const parts = await pool.all('readAll', { box: shift(box, an.region), thr }), top = new Uint8Array(an.n), p = new Float32Array(an.n), ncc = new Float32Array(an.n);
    for (const q of parts) if (q.n) { top.set(q.top, q.start); p.set(q.p, q.start); ncc.set(q.ncc, q.start); }
    return { top, p, ncc };
  }
  /* rd: readAll's answer. set: {cc, det}. state per frame: 0 not scored, 1 right, 2 wrong, 3 nothing shown, 4 no clock and quiet, 5 no clock but a number shown */
  function score(an, M, rd, set, tr = truth(an)) {
    const o = { n: 0, right: 0, wrong: 0, blank: 0, junkN: 0, junkShown: 0, junkMax: -1, clockMin: 1, clockP1: 1, gap: 0, per: new Map(), confusions: new Map(), state: new Uint8Array(an.n) }, nccs = [];
    let gap = 0, last = -2;
    for (let i = 0; i < an.n; i++) {
      const t = tr[i]; if (t === null) continue;
      const v = M.classes[rd.top[i]], shown = rd.p[i] >= set.det && rd.ncc[i] >= set.cc;
      if (t === NO_CLOCK) { o.junkN++; if (shown) o.junkShown++; if (rd.ncc[i] > o.junkMax) o.junkMax = rd.ncc[i]; o.state[i] = shown ? 5 : 4; continue; }
      o.n++; nccs.push(rd.ncc[i]);
      let e = o.per.get(t); if (!e) o.per.set(t, e = { n: 0, right: 0, wrong: 0, blank: 0, reads: new Map() });
      e.n++; e.reads.set(v, (e.reads.get(v) || 0) + 1);
      if (v !== t) { const k = t + '>' + v; o.confusions.set(k, (o.confusions.get(k) || 0) + 1); }
      const good = shown && v === t;
      if (good) { o.right++; e.right++; o.state[i] = 1; } else if (shown) { o.wrong++; e.wrong++; o.state[i] = 2; } else { o.blank++; e.blank++; o.state[i] = 3; }
      gap = good ? 0 : last === i - 1 ? gap + 1 : 1; if (gap > o.gap) o.gap = gap; last = i;
    }
    nccs.sort((a, b) => a - b); if (nccs.length) { o.clockMin = nccs[0]; o.clockP1 = nccs[Math.floor(0.01 * (nccs.length - 1))]; }
    return o;
  }

  // ---------------------------------------------------------------- 4. find the best settings
  async function optimise(pool, M, an, { progress = () => {}, stop = null } = {}) {
    const rg = an.region, sz = rg.w * rg.h, tr = truth(an), by = new Map(), notes = [];
    tr.forEach((v, i) => { if (v && v !== NO_CLOCK && M.classes.includes(v)) { if (!by.has(v)) by.set(v, []); by.get(v).push(i); } });
    if (!by.size) throw new Error('No frame has a number this model knows, so there is nothing to tune on.');
    const missing = [...new Set(tr)].filter(v => v && v !== NO_CLOCK && !M.classes.includes(v));
    if (missing.length) notes.push(`This model has no answer for ${missing.join(', ')}, so those were left out.`);
    const samp = []; for (const [v, l] of by) { const k = Math.min(3, l.length); for (let j = 0; j < k; j++) samp.push([l[Math.floor((j + 0.5) * l.length / k)], M.classes.indexOf(v)]); }
    let seed = 7; for (let i = samp.length - 1; i > 0; i--) { seed = (seed * 48271) % 2147483647; const j = seed % (i + 1); [samp[i], samp[j]] = [samp[j], samp[i]]; }   // fixed shuffle: the first quarter is a fair mix
    const g = new Uint8Array(samp.length * sz), t8 = new Uint8Array(samp.length); samp.forEach(([i, c], k) => { g.set(an.g.subarray(i * sz, (i + 1) * sz), k * sz); t8[k] = c; });
    await pool.all('samples', { n: samp.length, w: rg.w, h: rg.h, g, truth: t8 });
    const cur = { box: rectPx(M.rect, an.W, an.H), thr: M.bin, cc: M.cc, det: M.det };
    const range = (a, b, s) => { const o = []; for (let v = a; v <= b; v += s) o.push(v); return o; };

    const grid = async (cx, cy, w, h, d, thrs, f0, f1, text) => {
      const pos = []; for (const dy of d) for (const dx of d) pos.push(shift({ x: cx + dx, y: cy + dy, w, h }, rg));
      const jobs = []; for (let i = 0; i < pos.length; i += 3) jobs.push({ boxes: pos.slice(i, i + 3), thrs });
      const r = await pool.map(jobs, 'grid', { stop, done: f => progress(f0 + (f1 - f0) * f, text) }), acc = new Float32Array(pos.length * thrs.length), conf = new Float32Array(acc.length);
      let at = 0; for (const q of r) { acc.set(q.acc, at); conf.set(q.conf, at); at += q.acc.length; }
      let b = 0; for (let i = 0; i < acc.length; i++) if (acc[i] + 1e-3 * conf[i] > acc[b] + 1e-3 * conf[b]) b = i;
      const k = b % thrs.length, q = (b - k) / thrs.length;
      return { acc, conf, best: { acc: acc[b], dx: d[q % d.length], dy: d[(q / d.length) | 0], thr: thrs[k] }, at: (x, y, t) => (x < 0 || y < 0 || x >= d.length || y >= d.length ? -1 : acc[(y * d.length + x) * thrs.length + t]) };
    };

    // coarse: box position and threshold around the clock, following the best if it sits on the edge
    let { x: cx, y: cy, w, h } = an.box0, resized = false, G; const w0 = w, h0 = h, thrA = range(50, 230, 20);
    for (let it = 0; it < 3; it++) {
      G = await grid(cx, cy, w, h, range(-10, 10, 2), thrA, 0.02 + it * 0.1, 0.12 + it * 0.1, 'Trying box positions and thresholds');
      cx += G.best.dx; cy += G.best.dy; if (Math.abs(G.best.dx) < 10 && Math.abs(G.best.dy) < 10) break;
    }
    // only when nothing at this size reads every number: other box sizes
    if (G.best.acc < 0.995) {
      let top = { acc: G.best.acc + Math.max(0.02, 2 / samp.length) }; const sizes = [];
      for (const a of [0.9, 1, 1.1, 1.2]) for (const b of [0.9, 1, 1.1, 1.2]) if (a !== 1 || b !== 1) sizes.push([Math.round(w0 * a), Math.round(h0 * b)]);
      if (cur.box.w !== w0 || cur.box.h !== h0) sizes.unshift([cur.box.w, cur.box.h]);
      for (let k = 0; k < sizes.length; k++) {
        const [sw, sh] = sizes[k], x = cx - ((sw - w) >> 1), y = cy - ((sh - h) >> 1), t = G.best.thr;
        const z = await grid(x, y, sw, sh, range(-6, 6, 2), [Math.max(30, t - 20), t, Math.min(240, t + 20)], 0.32 + 0.18 * k / sizes.length, 0.32 + 0.18 * (k + 1) / sizes.length, 'Trying larger and smaller boxes');
        if (z.best.acc > top.acc) top = { acc: z.best.acc, x: x + z.best.dx, y: y + z.best.dy, w: sw, h: sh };
      }
      if (top.w) { cx = top.x; cy = top.y; w = top.w; h = top.h; resized = true; notes.push(`The numbers read better with another box size here (${w} x ${h} px, scaled to ${M.pw} x ${M.ph}). The scorebug is probably a different size than the model was made for.`); }
    }
    // fine: every pixel and every 10th threshold. Among settings with the most room to spare, the one closest to today's
    const thrB = [...new Set([...range(40, 240, 10), cur.thr])].filter(v => v > 20 && v < 251).sort((a, b) => a - b), r = 5, d = range(-r, r, 1), same = w === cur.box.w && h === cur.box.h; let pick;
    for (let it = 0; it < 2; it++) {
      G = await grid(cx, cy, w, h, d, thrB, 0.5 + 0.2 * it, 0.7 + 0.2 * it, 'Fine search around the best box');
      const lim = G.best.acc - 1e-6, ok = (x, y, t) => G.at(x, y, t) >= lim, pts = [];
      for (let y = 0; y < d.length; y++) for (let x = 0; x < d.length; x++) for (let t = 0; t < thrB.length; t++) {
        if (!ok(x, y, t)) continue;
        let rp = 0; grow: while (rp < r) { const q = rp + 1; for (let a = -q; a <= q; a++) for (let b = -q; b <= q; b++) if (!ok(x + a, y + b, t)) break grow; rp++; }
        let lo = t, hi = t; while (lo > 0 && ok(x, y, lo - 1)) lo--; while (hi < thrB.length - 1 && ok(x, y, hi + 1)) hi++;
        pts.push({ x, y, t, lo, hi, rp: Math.min(rp, 4), tr: Math.min(thrB[t] - thrB[lo], thrB[hi] - thrB[t], 30), c: G.conf[(y * d.length + x) * thrB.length + t] });
      }
      const slack = p => Math.min(p.rp / 3, p.tr / 15, 1), ts = Math.max(...pts.map(slack)), el = pts.filter(p => slack(p) >= ts - 1e-9);
      const cost = p => {
        const X = cx + d[p.x], Y = cy + d[p.y], t = thrB[p.t];
        return same ? [(X !== cur.box.x) + (Y !== cur.box.y) + (t !== cur.thr), Math.abs(X - cur.box.x) + Math.abs(Y - cur.box.y) + Math.abs(t - cur.thr) / 10, -p.rp, -p.tr, -p.c] : [0, 0, -p.rp, -p.tr, -p.c];
      };
      el.sort((a, b) => { const A = cost(a), B = cost(b); for (let i = 0; i < 5; i++) if (Math.abs(A[i] - B[i]) > 1e-9) return A[i] - B[i]; return 0; });
      pick = el[0];
      if (it === 0 && (Math.abs(d[pick.x]) >= r - 1 || Math.abs(d[pick.y]) >= r - 1)) { cx += d[pick.x]; cy += d[pick.y]; continue; }
      break;
    }
    const lim = G.best.acc - 1e-6, ok = (x, y) => G.at(x, y, pick.t) >= lim, run = f => { let k = 0; while (f(k + 1)) k++; return k; };
    const room = { left: run(k => ok(pick.x - k, pick.y)), right: run(k => ok(pick.x + k, pick.y)), up: run(k => ok(pick.x, pick.y - k)), down: run(k => ok(pick.x, pick.y + k)), thr: [thrB[pick.lo], thrB[pick.hi]], tried: r };
    const best = { box: { x: cx + d[pick.x], y: cy + d[pick.y], w, h }, thr: thrB[pick.t], cc: cur.cc, det: cur.det };
    progress(0.92, 'Checking every frame');
    const rd = await readAll(pool, an, best.box, best.thr), ev = score(an, M, rd, { cc: -1, det: 0 }, tr), p1 = ev.clockP1;
    // template check: between the best score of pictures without a clock and the worst real clock
    if (ev.junkN >= 10) {
      const j = ev.junkMax;
      if (p1 - j >= 0.04) { if (!(cur.cc >= j + 0.05 && cur.cc <= p1 - 0.05)) best.cc = +Math.min(Math.max(Math.round((p1 + j) / 2 / 0.05) * 0.05, j + 0.02), p1 - 0.02).toFixed(2); }
      else {
        let bc = 1e9; for (let c = 40; c <= 95; c++) { let e = 0; for (let i = 0; i < an.n; i++) if (tr[i] === NO_CLOCK) e += rd.ncc[i] >= c / 100; else if (tr[i]) e += rd.ncc[i] < c / 100; if (e < bc) { bc = e; best.cc = c / 100; } }
        notes.push('Pictures without a clock match the templates about as well as real numbers do, so cross_correlation_threshold cannot fully separate them.');
      }
    } else {
      if (cur.cc > p1 - 0.05) best.cc = Math.floor((p1 - 0.1) * 20) / 20;
      notes.push('The recording has almost no frames without a scorebug, so cross_correlation_threshold was only checked against real numbers.');
    }
    // detection: keep it unless a wrong number gets through
    const count = q => { let bad = 0, lost = 0; for (let i = 0; i < an.n; i++) if (tr[i] && tr[i] !== NO_CLOCK && rd.ncc[i] >= best.cc) { const good = M.classes[rd.top[i]] === tr[i]; if (rd.p[i] >= q) bad += !good; else lost += good; } return { q, bad, lost }; };
    const now = count(cur.det);
    if (now.bad || now.lost > 0.01 * ev.n) {
      const l = range(50, 95, 5).map(v => count(v / 100)), z = l.filter(v => !v.bad && v.lost <= 0.02 * ev.n);
      best.det = z.length ? z[0].q : l.sort((a, b) => 5 * a.bad + a.lost - 5 * b.bad - b.lost)[0].q;
    }
    progress(1, 'Done');
    return { best, current: cur, room, resized, notes, samples: samp.length, sampleAccuracy: G.best.acc };
  }

  const api = { Pool, Cancelled, NO_CLOCK, IGNORE, TPL_CLOCK, rectPx, rectNorm, toNorm, locate, regionFor, shift, inside, grabNumbers, countdown, numbers, truth, oddSteps, readAll, score, optimise, otsu };
  if (NODE) module.exports = api; else root.Analyse = api;
})(typeof self !== 'undefined' ? self : this);
