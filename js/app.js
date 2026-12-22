/* The page: open files, grab the numbers, move the settings, save the result. */
(function () {
  'use strict';
  const A = Analyse, SM = SavedModel, $ = id => document.getElementById(id), NC = A.NO_CLOCK, IG = A.IGNORE;
  const S = { file: null, video: null, models: [], M: null, pool: null, R: null, wasm: null, an: null, samples: null, set: null, rd: null, ev: null, tr: null, frame: 0, past: [], stop: false, best: null, view: 'start' };
  const clamp = (v, a, b) => Math.min(b, Math.max(a, v)), pct = (a, b) => b ? (100 * a / b).toFixed(a === b ? 0 : a / b > 0.995 ? 2 : 1).replace(/^100\.0+$/, '99.99') + '%' : '–', nf = n => n.toLocaleString('en-US'), r4 = v => +(+v).toFixed(4);
  const css = n => getComputedStyle(document.documentElement).getPropertyValue(n).trim();
  const time = (s, d = 2) => { s = Math.max(0, s); const m = Math.floor(s / 60); return m + ':' + (s - 60 * m).toFixed(d).padStart(d ? 3 + d : 2, '0'); };
  const parseTime = t => { const p = String(t).trim().split(':').map(Number); return !t.trim() || p.some(isNaN) ? NaN : p.reduce((a, b) => a * 60 + b, 0); };
  function el(tag, props = {}, ...kids) { const e = document.createElement(tag); for (const [k, v] of Object.entries(props)) k === 'class' ? e.className = v : k.startsWith('on') ? e.addEventListener(k.slice(2), v) : k in e && k !== 'list' ? e[k] = v : e.setAttribute(k, v); e.append(...kids.filter(k => k !== null && k !== undefined && k !== false)); return e; }
  let toastT; function toast(t, ms = 6000) { $('toast').textContent = t; $('toast').hidden = false; clearTimeout(toastT); toastT = setTimeout(() => { $('toast').hidden = true; }, ms); }
  function show(v) { S.view = v; for (const k of ['start', 'busy', 'pick', 'bench']) $(k).hidden = k !== v; $('again').hidden = v === 'start' || v === 'busy'; }
  function busy(t, f) { if (S.view !== 'busy') show('busy'); $('busytext').textContent = t; $('busybar').style.width = (100 * clamp(f || 0, 0, 1)).toFixed(1) + '%'; }
  const stopped = () => S.stop, check = () => { if (S.stop) throw new A.Cancelled(); };

  // ---------------------------------------------------------------- opening files
  async function openVideo(file) {
    if (!file) return; const info = $('videoinfo'); info.className = 'info'; info.textContent = file.name + ': opening…'; $('range').hidden = true;
    if (S.video) S.video.close(); S.video = null; S.file = null; ready();
    try {
      await loadVideoCore(f => { info.textContent = `Downloading the video decoder (only this once): ${Math.round(100 * f)}%`; });
      info.textContent = file.name + ': opening…'; const slow = setTimeout(() => { info.textContent = file.name + ': still opening. Very long recordings can take minutes; a short clip is quicker.'; }, 8000); let v; try { v = await new Video(file).probe(); } finally { clearTimeout(slow); } S.video = v; S.file = file;
      info.textContent = `${file.name}  ·  ${v.W} × ${v.H}, ${+v.fps.toFixed(2)} fps, ${time(v.duration, 0)}`;
      $('from').value = '0:00'; $('to').value = time(Math.min(v.duration, 300), v.duration < 300 ? 2 : 0); $('range').hidden = false; rangeInfo();
    } catch (e) { info.className = 'info err'; info.textContent = `${file.name}: ${e.message}`; }
    ready();
  }
  function range() { const v = S.video, a = parseTime($('from').value), b = parseTime($('to').value); if (!v || isNaN(a) || isNaN(b)) return null; const f0 = Math.round(clamp(a, 0, v.duration) * v.fps), f1 = Math.min(v.frames, Math.round(clamp(b, 0, v.duration + 1) * v.fps)); return f1 - f0 >= 20 ? { f0, f1 } : null; }
  function rangeInfo() { const r = range(); $('rangeinfo').textContent = r ? (S.video.duration > 300 && r.f1 - r.f0 >= 299 * S.video.fps ? 'The first 5 minutes. Pick a stretch where the clock runs down.' : '') : 'Give times like 0:30 and 2:00, at least a second apart.'; ready(); }

  // A model folder, from a folder picker, a file input or a drop: {name, path, files: Map(relative path -> () => File)}
  const SKIP = /^(art|digittemplates\w*|assets|variables|backup|#recycle|\..*)$/i;
  async function* walkHandle(dir, path = '', depth = 0) { for await (const [n, h] of dir.entries()) { if (h.kind === 'file') yield [path + n, () => h.getFile()]; else if (depth < 7 && (!/^(art|assets|#recycle|\..*)$/i.test(n))) yield* walkHandle(h, path + n + '/', depth + 1); } }
  async function* walkEntry(dir, path = '', depth = 0) { const r = dir.createReader(); for (;;) { const l = await new Promise((a, b) => r.readEntries(a, b)); if (!l.length) return; for (const h of l) { if (h.isFile) yield [path + h.name, () => new Promise((a, b) => h.file(a, b))]; else if (depth < 7 && !/^(art|assets|#recycle|\..*)$/i.test(h.name)) yield* walkEntry(h, path + h.name + '/', depth + 1); } } }
  async function openModels(source, rootName) {
    const info = $('modelinfo'); info.className = 'info'; info.textContent = 'Looking for models…'; $('modelstart').hidden = true; S.models = []; ready();
    try {
      const all = new Map(); let n = 0; for await (const [p, f] of source) { all.set(p, f); if (++n % 200 === 0) info.textContent = `Looking for models… ${nf(n)} files`; }
      const dirs = [...all.keys()].filter(p => /(^|\/)saved_model\.pb$/.test(p)).map(p => p.slice(0, -'saved_model.pb'.length)).filter(d => !d.split('/').slice(0, -1).some(x => SKIP.test(x)) || d === '');
      const no = [];
      for (const d of dirs) {
        const name = d ? d.split('/').slice(-2)[0] : rootName, kids = [...all].filter(([p]) => p.startsWith(d)).map(([p, f]) => [p.slice(d.length), f]), js = kids.filter(([p]) => /^[^/]+\.json$/i.test(p)).sort((a, b) => (b[0] === name + '.json') - (a[0] === name + '.json'));
        let P = null, jn = ''; for (const [p, f] of js) { try { P = SM.readParams(await (await f()).text()); } catch { P = null; } if (P) { jn = p; break; } }
        const tpl = kids.filter(([p]) => /^DigitTemplates\/[^/]+\.(bmp|png|jpe?g)$/i.test(p)), get = p => (kids.find(([q]) => q === p) || [])[1], ix = get('variables/variables.index'), dt = get('variables/variables.data-00000-of-00001');
        if (!P) no.push(`${name}: no JSON with "params"`); else if (!ix || !dt) no.push(`${name}: the "variables" folder is missing`); else if (!tpl.length) no.push(`${name}: no DigitTemplates pictures`); else S.models.push({ name, path: d, jsonName: jn, P, tpl, ix, dt });
      }
      if (!dirs.length) throw new Error('No model found in this folder (it should hold a saved_model.pb).');
      if (!S.models.length) throw new Error(no.join('; '));
      S.models.sort((a, b) => a.path.localeCompare(b.path)); fillModels($('modelstart')); await useModel(S.models[0], false);
      if (no.length) toast('Skipped ' + no.join('; '));
    } catch (e) { info.className = 'info err'; info.textContent = e.message; }
    ready();
  }
  function fillModels(sel) { sel.replaceChildren(...S.models.map((m, i) => el('option', { value: i }, m.name))); sel.hidden = S.models.length < 2; }
  async function pixels(file, red) {
    const b = await createImageBitmap(file, { colorSpaceConversion: 'none', premultiplyAlpha: 'none' }), c = new OffscreenCanvas(b.width, b.height), x = c.getContext('2d', { willReadFrequently: true });
    x.drawImage(b, 0, 0); const d = x.getImageData(0, 0, b.width, b.height).data, g = new Uint8Array(b.width * b.height);
    for (let i = 0; i < g.length; i++) g[i] = red ? d[4 * i] : (d[4 * i] * 9798 + d[4 * i + 1] * 19235 + d[4 * i + 2] * 3735 + 16384) >> 15;
    return { w: b.width, h: b.height, g };
  }
  async function loadModel(m) {
    if (m.net) return m; const P = m.P, net = SM.readNet(await (await m.ix()).arrayBuffer(), await (await m.dt()).arrayBuffer(), P.pw, P.ph), { classes } = SM.classOrder(P.params, net.n), templates = [];
    for (const [p, f] of m.tpl) { const value = SM.templateValue(p.split('/').pop(), classes); if (!value || !classes.includes(value)) continue; try { templates.push({ value, ...await pixels(await f(), P.red) }); } catch { /* not a picture */ } }
    if (!templates.length) throw new Error(`${m.name}: none of the DigitTemplates could be opened.`);
    return Object.assign(m, P, { net, classes, templates });
  }
  async function useModel(m, toWorkers = true) {
    const info = $('modelinfo'); await loadModel(m); S.M = m; const i = S.models.indexOf(m); $('modelstart').value = i;
    info.className = 'info'; info.textContent = `${m.name}  ·  ${m.classes.length} numbers, ${m.templates.length} digit pictures` + (S.models.length > 1 ? `  ·  ${S.models.length} models in this folder` : '');
    if (toWorkers) { await engine(); const model = { net: m.net, classes: m.classes, templates: m.templates, red: m.red }; await S.pool.all('model', { model }); S.R.setModel(model); }
  }
  async function engine() {
    if (S.pool) return; const r = await fetch('js/reader.wasm'); if (!r.ok) throw new Error('js/reader.wasm is missing from this site.'); const wasm = new Uint8Array(await r.arrayBuffer());
    S.pool = new A.Pool(clamp(Math.round((navigator.hardwareConcurrency || 4) / 2), 2, 12), () => new Worker('js/worker.js')); await S.pool.all('init', { wasm }); S.R = await Reader.create(wasm);
  }
  function ready() { $('go').disabled = !(S.video && S.models.length && S.M && range()); }

  // ---------------------------------------------------------------- the run
  const engines = () => clamp(Math.round((navigator.hardwareConcurrency || 4) / 2), 2, (navigator.deviceMemory || 8) <= 4 ? 3 : 10);
  async function guard(f, back = 'start') {
    S.stop = false; try { await f(); } catch (e) { if (S.stop || e.cancelled) toast('Cancelled'); else { console.warn(e); toast(e.message || String(e), 12000); } if (S.video && S.video.closed) S.video = null, reopen(); show(S.an && back === 'bench' ? 'bench' : back === 'bench' ? 'start' : back); }
  }
  async function reopen() { const f = S.file; if (f) { const a = $('from').value, b = $('to').value; await openVideo(f); $('from').value = a; $('to').value = b; rangeInfo(); } }
  const run = () => guard(async () => {
    const v = S.video, r = range(); S.an = null; S.best = null; S.past = []; busy('Starting', 0); await useModel(S.M); check();
    const n = v.W > 2000 ? 8 : 12, at = Array.from({ length: n }, (_, k) => Math.floor(r.f0 + (k + 0.5) * (r.f1 - r.f0) / n));
    const pics = await v.pictures(at, f => busy('Reading a few frames', 0.05 + 0.1 * f)); check(); if (pics.length < 2) throw new Error('No pictures could be read from the recording.');
    S.samples = pics.map(p => ({ f: p.f, rgb: p.rgb, g: S.R.grey(p.rgb, S.M.red), w: v.W, h: v.H })); S.span = r;
    const c = await A.locate(S.pool, S.M, S.samples, { progress: f => busy('Looking for the shot clock', 0.15 + 0.1 * f), stop: stopped }); check(); S.cands = c;
    if (!c.length || c[0].score < A.TPL_CLOCK || c[0].moves < 0.05) return pickView(c.length ? "I couldn't find these digits with confidence. If the scorebug is a different design, this may be the wrong model." : "I couldn't find the shot clock. Click on it.");
    await grab(c[0]);
  });
  async function grab(box) {
    const v = S.video, r = S.span, M = S.M, rg = A.regionFor(M, box, v.W, v.H), sz = rg.w * rg.h, N = r.f1 - r.f0; if (N * sz > 1.6e9) throw new Error('That stretch is too long to hold in memory. Choose a shorter one.');
    const g = new Uint8Array(N * sz), key = new Map(), b = A.shift(box, rg), bs = b.w * b.h, t0 = performance.now(), cut = (G, i) => { const o = new Uint8Array(bs); for (let r = 0; r < b.h; r++) { const q = i * sz + (b.y + r) * rg.w + b.x; o.set(G.subarray(q, q + b.w), r * b.w); } return o; };
    const n = await v.region(rg, r.f0, r.f1, engines(), (f, rgb) => {
      const c = rgb.length / 3 / sz, at = f - r.f0, G = S.R.grey(rgb, M.red); g.set(G, at * sz); let last = -1, was = null;
      for (let i = 0; i < c; i++) {                                 // keep the colour picture only when the clock looks different
        const now = cut(g, at + i); if (was && i - last < 12 && S.R.change(was, now, b.w, b.h, 20).patch < 4) continue;
        key.set(at + i, rgb.slice(i * sz * 3, (i + 1) * sz * 3)); last = i; was = now;
      }
    }, f => busy('Reading the recording', 0.25 + 0.5 * f), stopped); check();
    const an = { n: n - r.f0, fps: v.fps, start: r.f0, W: v.W, H: v.H, region: rg, box0: { x: box.x, y: box.y, w: box.w, h: box.h }, score0: box.score, g: g.subarray(0, (n - r.f0) * sz), key, keys: null, readSeconds: (performance.now() - t0) / 1000 };
    if (an.n < 20) throw new Error('Hardly any frames could be read from this stretch.'); an.keys = [...key.keys()].sort((x, y) => x - y);
    await A.grabNumbers(S.pool, M, an, { progress: (f, t) => busy(t, 0.75 + 0.25 * f), stop: stopped }); check(); v.rest();
    if (!an.looks.length) return pickView('The picture at that spot changes in every frame, so it is probably not the clock. Click on the shot clock.');
    S.an = an; S.tr = A.truth(an); S.set = own(); S.past = []; S.best = null; bench();
    await rescore(true); const bad = S.ev.state.findIndex(s => s === 2 || s === 3); pickFrame(bad >= 0 ? bad : an.looks.slice().sort((x, y) => y.frames - x.frames)[0].rep);
  }
  const own = () => { const M = S.M, an = S.an, b = A.rectPx(M.rect, an.W, an.H); return { box: fit(A.inside(b, an.region) ? b : { ...an.box0, w: b.w, h: b.h }), thr: M.bin, cc: M.cc, det: M.det, own: A.inside(b, an.region) }; };
  const fit = b => { const r = S.an.region, w = clamp(Math.round(b.w), 6, r.w), h = clamp(Math.round(b.h), 6, r.h); return { w, h, x: clamp(Math.round(b.x), r.x, r.x + r.w - w), y: clamp(Math.round(b.y), r.y, r.y + r.h - h) }; };

  // ---------------------------------------------------------------- pointing at the clock
  function pickView(text) { show('pick'); $('picktext').textContent = text; const t = $('picktime'); t.max = S.samples.length - 1; t.value = S.samples.length >> 1; $('pickback').textContent = S.an ? 'Back' : 'Back to the files'; drawPick(); }
  function drawPick() {
    const s = S.samples[+$('picktime').value], c = $('pickcanvas'); c.width = s.w; c.height = s.h; const x = c.getContext('2d'); x.putImageData(rgba(s.rgb, s.w, s.h), 0, 0); x.lineWidth = Math.max(2, s.w / 640); x.font = `${Math.round(s.w / 70)}px system-ui`;
    const k = S.an ? S.an.box0 : (S.cands || [])[0]; if (k) { x.strokeStyle = '#ffd400'; x.strokeRect(k.x - 1, k.y - 1, k.w + 2, k.h + 2); }
  }
  const pickAt = (px, py) => guard(async () => {
    busy('Looking around that spot', 0.1); const c = await A.locate(S.pool, S.M, S.samples, { near: { x: px, y: py }, progress: f => busy('Looking around that spot', 0.1 + 0.15 * f), stop: stopped }); check();
    const r = A.rectPx(S.M.rect, S.video.W, S.video.H), good = c.length && c[0].score >= 0.6; await grab(good ? c[0] : { x: Math.round(clamp(px - r.w / 2, 0, S.video.W - r.w)), y: Math.round(clamp(py - r.h / 2, 0, S.video.H - r.h)), w: r.w, h: r.h, score: c.length ? c[0].score : 0 });
  }, 'pick');
  const rgba = (rgb, w, h) => { const d = new ImageData(w, h), o = d.data; for (let i = 0, j = 0; j < o.length; i += 3, j += 4) { o[j] = rgb[i]; o[j + 1] = rgb[i + 1]; o[j + 2] = rgb[i + 2]; o[j + 3] = 255; } return d; };

  // ---------------------------------------------------------------- workbench
  function bench() {
    show('bench'); $('files').textContent = `${S.file.name}  ·  ${S.M.name}`; fillModels($('modelbench')); $('modelbench').hidden = false; $('modelbench').value = S.models.indexOf(S.M); $('modelbox').hidden = S.models.length < 2;
    buildSettings(); buildNumbers(); $('bestnote').hidden = true; $('best').textContent = 'Find the best settings';
  }
  function colour(i) { const k = S.an.keys; let a = 0, b = k.length - 1; while (a < b) { const m = (a + b + 1) >> 1; if (k[m] <= i) a = m; else b = m - 1; } return S.an.key.get(k[a]); }
  const cache = new Map(); function picture(i) { const r = S.an.region; let c = cache.get(i); if (!c) { c = new OffscreenCanvas(r.w, r.h); c.getContext('2d').putImageData(rgba(colour(i), r.w, r.h), 0, 0); if (cache.size > 400) cache.clear(); cache.set(i, c); } return c; }

  // read every frame with the settings on screen; only the newest request counts
  let want = 0, running = false;
  async function rescore(now = false) {
    const id = ++want; if (!now) { await new Promise(r => setTimeout(r, 40)); if (id !== want) return; } while (running) { await new Promise(r => setTimeout(r, 15)); if (id !== want) return; }
    running = true; const an = S.an, s = S.set; try { const k = JSON.stringify(s.box) + s.thr + S.M.name; if (!S.rd || S.rd.k !== k) { const rd = await A.readAll(S.pool, an, s.box, s.thr); rd.k = k; if (S.an !== an) return; S.rd = rd; } } finally { running = false; }
    if (id !== want) return; S.ev = A.score(an, S.M, S.rd, s, S.tr); drawScore(); drawNumbers(); drawTimeline(); banners();
  }
  function change(next, undo = true) { if (undo) { S.past.push(S.set); if (S.past.length > 100) S.past.shift(); } S.set = { ...S.set, ...next, box: fit(next.box || S.set.box) }; $('undo').disabled = !S.past.length; syncSettings(); drawFrame(); drawJson(); rescore(); }

  function pickFrame(i) { S.frame = clamp(Math.round(i), 0, S.an.n - 1); drawFrame(); drawTimeline(); markCard(); }
  const Z = () => clamp(Math.floor(900 / S.an.region.w), 3, 12);
  function drawFrame() {
    const an = S.an, r = an.region, s = S.set, M = S.M, z = Z(), c = $('scene'), x = c.getContext('2d'), i = S.frame; c.width = r.w * z; c.height = r.h * z; x.imageSmoothingEnabled = false; x.drawImage(picture(i), 0, 0, c.width, c.height);
    const old = A.rectPx(M.rect, an.W, an.H), R = (b, col, dash, lw) => { x.setLineDash(dash); x.lineWidth = lw; x.strokeStyle = '#000a'; x.strokeRect((b.x - r.x) * z, (b.y - r.y) * z, b.w * z, b.h * z); x.strokeStyle = col; x.lineWidth = lw - 1.5; x.strokeRect((b.x - r.x) * z, (b.y - r.y) * z, b.w * z, b.h * z); };
    if (old.x !== s.box.x || old.y !== s.box.y || old.w !== s.box.w || old.h !== s.box.h) R(old, '#ff6b60', [8, 6], 4); R(s.box, '#35e08b', [], 5);
    x.setLineDash([]); const hx = (s.box.x + s.box.w - r.x) * z, hy = (s.box.y + s.box.h - r.y) * z; x.fillStyle = '#35e08b'; x.strokeStyle = '#000a'; x.lineWidth = 1.5; x.fillRect(hx - 8, hy - 8, 16, 16); x.strokeRect(hx - 8, hy - 8, 16, 16);
    // the same steps the engine takes, on this one frame
    const sz = r.w * r.h, g = an.g.subarray(i * sz, (i + 1) * sz), crop = S.R.boxes(g, 1, r.w, r.h, A.shift(s.box, r)), a = S.R.read(crop, 1, s.thr, { probs: true }), t = S.R.tpls(s.thr), m = S.R.match(crop, 1, M.pw, M.ph, s.thr, t);
    const paint = (id, f) => { const q = $(id); q.width = M.pw; q.height = M.ph; const d = new ImageData(M.pw, M.ph); for (let k = 0; k < crop.length; k++) { d.data[4 * k] = d.data[4 * k + 1] = d.data[4 * k + 2] = f(crop[k]); d.data[4 * k + 3] = 255; } q.getContext('2d').putImageData(d, 0, 0); };
    paint('grey', v => v); paint('bw', v => v > s.thr ? 255 : 0); $('psize').textContent = s.box.w === M.pw && s.box.h === M.ph ? `${M.pw} × ${M.ph}` : `${s.box.w} × ${s.box.h} scaled to ${M.pw} × ${M.ph}`;
    const p = a.probs, ord = [...p.keys()].sort((u, v) => p[v] - p[u]).slice(0, 3), read = M.classes[a.top[0]], truth = S.tr[i], okP = a.p[0] >= s.det, ncc = Math.max(0, m.score[0]), okT = m.score[0] >= s.cc, shown = okP && okT;
    $('tops').replaceChildren(...ord.map(k => el('div', { class: 'ans' }, el('b', {}, M.classes[k]), bar(p[k], s.det, p[k] < s.det), el('span', {}, (100 * p[k]).toFixed(1) + '%'))));
    const tm = $('tplmeter'); tm.firstElementChild.style.width = 100 * ncc + '%'; tm.firstElementChild.className = okT ? '' : 'low'; tm.lastElementChild.style.left = 100 * s.cc + '%'; $('tpltext').textContent = `Best match ${ncc.toFixed(2)}${m.which[0] >= 0 ? ` (picture of ${t.values[m.which[0]]})` : ''}, needs ${s.cc.toFixed(2)}`;
    const air = $('air'), clock = truth && truth !== NC, good = clock ? shown && read === truth : !shown; $('airnum').textContent = shown ? read : '–'; air.className = 'air ' + (truth === null ? '' : good ? 'ok' : 'bad') + (shown ? '' : ' quiet');
    $('airwhy').textContent = shown ? (truth === null ? 'The digits are changing in this frame, so it isn\'t scored' : clock ? (good ? 'Right' : `Wrong: the clock shows ${truth}`) : 'Wrong: there is no clock here') : (!okT ? `Nothing shown: it thinks ${read}, but the digit pictures don't match well enough` : `Nothing shown: it is only ${(100 * a.p[0]).toFixed(0)}% sure of ${read}`) + (truth === null ? '' : clock ? `. The clock shows ${truth}` : '. Right, there is no clock here');
    $('timelabel').textContent = `${time((an.start + i) / an.fps)}  ·  frame ${nf(an.start + i)}`;
  }
  const bar = (v, mark, low) => { const b = el('div', { class: 'meter' }, el('i', { class: low ? 'low' : '' }), el('u')); b.firstChild.style.width = 100 * v + '%'; b.lastChild.style.left = 100 * mark + '%'; return b; };

  function drawTimeline() {
    if (!S.ev) return; const c = $('timeline'), w = c.clientWidth * devicePixelRatio | 0, h = 40 * devicePixelRatio | 0; if (!w) return; c.width = w; c.height = h; const x = c.getContext('2d'), st = S.ev.state, n = st.length, col = ['', css('--ok'), css('--bad'), css('--blank'), css('--quiet'), '#b14be0'], rank = [0, 2, 5, 4, 1, 3];
    x.fillStyle = css('--soft'); x.fillRect(0, 0, w, h);
    for (let p = 0; p < w; p++) { const a = Math.floor(p * n / w), b = Math.max(a + 1, Math.floor((p + 1) * n / w)); let k = 0; for (let i = a; i < b; i++) if (rank[st[i]] > rank[k]) k = st[i]; if (k) { x.fillStyle = col[k]; x.fillRect(p, k === 1 || k === 4 ? h * 0.35 : 0, 1, h); } }
    const px = (S.frame + 0.5) * w / n; x.fillStyle = css('--ink'); x.fillRect(Math.round(px) - 1, 0, 3, h);
  }
  function jump(dir) { const st = S.ev.state, bad = i => st[i] === 2 || st[i] === 3 || st[i] === 5; let i = S.frame; const cur = bad(i) ? S.tr[i] + st[i] : null; while (i >= 0 && i < st.length && bad(i) && S.tr[i] + st[i] === cur) i += dir; while (i >= 0 && i < st.length && !bad(i)) i += dir; if (i < 0 || i >= st.length) toast(S.ev.state.some((_, k) => bad(k)) ? 'No more mistakes that way.' : 'No mistakes with these settings.', 2500); else pickFrame(i); }

  function drawScore() {
    const e = S.ev, all = e.n + e.junkN, ok = e.right + e.junkN - e.junkShown, line = (n, t) => n ? el('div', { class: 'small' }, `${nf(n)} frame${n === 1 ? '' : 's'} ${t}`) : null;
    $('score').replaceChildren(el('div', { class: 'pct ' + (ok === all ? 'ok' : 'bad') }, pct(ok, all)), el('div', { class: 'small muted' }, `${nf(ok)} of ${nf(all)} frames right with these settings`), ...[line(e.wrong, 'show the wrong number'), line(e.blank, 'show nothing although the clock is there'), line(e.junkShown, 'show a number when there is no clock'), e.gap > 1 ? el('div', { class: 'small' }, `Longest stretch without the right number: ${(e.gap / S.an.fps).toFixed(2)} s`) : null].filter(Boolean));
    S.right = ok === all;
  }
  function banners() {
    const l = [], an = S.an, clock = an.looks.filter(k => k.value !== NC && k.value !== IG), uns = A.numbers(an, S.M.classes).filter(n => !n.sure && n.value !== NC && n.value !== IG), odd = A.oddSteps(an, S.M.classes), B = (cls, ...t) => l.push(el('div', { class: 'banner ' + cls }, ...t));
    const share = uns.reduce((a, n) => a + n.frames, 0) / Math.max(1, clock.reduce((a, k) => a + k.frames, 0));
    const drawn = new Set(S.M.templates.map(t => t.value)), blind = [...new Set(S.M.classes)].filter(v => !drawn.has(v)).sort(SM.byClock);
    if (!clock.length) B('err', 'No shot-clock numbers were found at this spot. Is it the right spot, and the right model for this scorebug?');
    else if (share > 0.5 || (an.score0 && an.score0 < 0.72)) B('err', `This model's digit pictures don't match this clock well. It may be the wrong model for this scorebug, so check every number below.`);
    else if (uns.length) B('', `Please check ${uns.length === 1 ? 'the number' : 'the numbers'} marked "check": ${uns.slice(0, 14).map(n => n.value).join(', ')}${uns.length > 14 ? '…' : ''}. The two ways of reading ${uns.length === 1 ? 'it' : 'them'} disagreed.`);
    if (blind.length) B('', `This model has no digit picture for ${blind.join(', ')} in its DigitTemplates folder, so the double-check compares ${blind.length === 1 ? 'it' : 'them'} with other numbers.`);
    if (odd.length && clock.length) B('', `The countdown skips a step at ${odd.slice(0, 4).map(o => `${time((an.start + o.frame) / an.fps)} (${o.from} to ${o.to})`).join(', ')}${odd.length > 4 ? ` and ${odd.length - 4} more places` : ''}. Either the recording was cut there or a number is mislabelled.`);
    if (!S.best && S.ev && S.right && S.set.own && same(S.set, own()) && clock.length && share <= 0.5) B('good', "The model's own settings already read every checked frame right. No change is needed for this recording.");
    if (!own().own && clock.length) B('', "The model's box is somewhere else in the picture. The green box starts on the clock that was found here.");
    $('banners').replaceChildren(...l);
  }
  const same = (a, b) => a.box.x === b.box.x && a.box.y === b.box.y && a.box.w === b.box.w && a.box.h === b.box.h && a.thr === b.thr && a.cc === b.cc && a.det === b.det;

  // ---- numbers
  const options = v => { const l = [...new Set([...S.M.classes, ...S.an.looks.map(k => k.value).filter(SM.isValue)])].sort(SM.byClock); return [...l, NC, IG].map(o => el('option', { value: o, selected: o === v }, o)); };
  function drawPic(c, look) { const r = S.an.region, b = A.shift(S.an.box0, r), m = 5, x = Math.max(0, b.x - m), y = Math.max(0, b.y - m), w = Math.min(r.w - x, b.w + 2 * m), h = Math.min(r.h - y, b.h + 2 * m); c.width = w * 3; c.height = h * 3; const q = c.getContext('2d'); q.imageSmoothingEnabled = false; q.drawImage(picture(look.rep), x, y, w, h, 0, 0, w * 3, h * 3); }
  function buildNumbers() {
    S.cards = A.numbers(S.an, S.M.classes).map(n => {
      const c = el('canvas'), sel = el('select', { 'aria-label': 'What the clock shows', onclick: e => e.stopPropagation(), onchange: e => relabel(n.looks, e.target.value) }, ...options(n.value)), info = el('div', { class: 'r' });
      const card = el('div', { class: 'num', onclick: () => pickFrame(worst(n)) }, c, el('div', { class: 'v' }, sel, !n.sure && n.value !== NC && n.value !== IG ? el('span', { class: 'flag' }, 'check') : null), info, n.looks.length > 1 ? el('button', { type: 'button', class: 'link', onclick: e => { e.stopPropagation(); lookDialog(n); } }, `${n.looks.length} versions`) : null);
      drawPic(c, n.looks[0]); return { n, card, info };
    });
    $('numbers').replaceChildren(...S.cards.map(c => c.card)); const k = S.cards.filter(c => c.n.value !== NC && c.n.value !== IG).length, miss = [...new Set(S.M.classes)].sort(SM.byClock).filter(v => !S.cards.some(c => c.n.value === v));
    $('numinfo').textContent = `${k} different numbers` + (miss.length && k ? `. Not in this recording: ${miss.length > 12 ? miss.slice(0, 10).join(', ') + ` and ${miss.length - 10} more` : miss.join(', ')}` : ''); if (S.ev) drawNumbers();
  }
  function worst(n) { const st = S.ev && S.ev.state; if (st) for (const l of n.looks) for (const s of l.segs) { const g = S.an.segs[s]; for (let i = g.a; i < g.b; i++) if (st[i] === 2 || st[i] === 3 || st[i] === 5) return i; } return n.looks[0].rep; }
  function drawNumbers() {
    if (!S.cards) return; const e = S.ev, only = $('onlybad').checked;
    for (const { n, card, info } of S.cards) {
      let bad = false, t; const p = e.per.get(n.value);
      if (n.value === NC) { bad = e.junkShown > 0; t = [bad ? el('b', { class: 'bad' }, `shows a number in ${nf(e.junkShown)}`) : el('b', { class: 'ok' }, 'stays quiet'), el('br'), `${nf(n.frames)} frames`]; }
      else if (n.value === IG) t = ['not scored']; else if (!p) t = ['not scored'];
      else { bad = p.right < p.n; const r = [...p.reads].filter(([v]) => v !== n.value).sort((a, b) => b[1] - a[1])[0]; t = [bad ? el('b', { class: 'bad' }, (p.right > p.n / 2 ? 'sometimes ' : '') + (p.wrong && r ? `reads ${r[0]}` : 'shows nothing')) : el('b', { class: 'ok' }, `reads ${n.value}`), el('br'), bad ? `${nf(p.right)} of ${nf(p.n)} right` : `${nf(p.n)} frames`]; }
      info.replaceChildren(...t); card.className = 'num ' + (n.value === IG ? '' : bad ? 'bad' : 'ok'); card.hidden = only && !bad && (n.sure || n.value === NC || n.value === IG);
    }
    markCard();
  }
  function markCard() { const s = S.an.segs.find(g => S.frame >= g.a && S.frame < g.b), v = s && s.look >= 0 ? S.an.looks[s.look].value : null; for (const c of S.cards || []) c.card.classList.toggle('sel', c.n.value === v); }
  function relabel(looks, v) { for (const l of looks) { l.value = v; l.sure = true; } S.tr = A.truth(S.an); S.best = null; $('bestnote').hidden = true; buildNumbers(); drawFrame(); rescore(); }
  function lookDialog(n) {
    $('lookstitle').textContent = n.value === NC ? 'Pictures without a clock' : `Pictures read as ${n.value}`;
    $('looklist').replaceChildren(...n.looks.map(l => { const c = el('canvas'); drawPic(c, l); return el('div', { class: 'num' }, c, el('div', { class: 'v' }, el('select', { onchange: e => relabel([l], e.target.value) }, ...options(l.value))), el('div', { class: 'r' }, `${nf(l.frames)} frames, ${time((S.an.start + l.rep) / S.an.fps)}`)); })); $('looks').showModal();
  }

  // ---- settings
  const DEF = [['x', 'rect x', 's-box', 'left edge'], ['y', 'rect y', 's-box', 'top edge'], ['w', 'rect w', 's-box', 'width'], ['h', 'rect h', 's-box', 'height'], ['thr', 'binary_threshold', 's-thr', 'Pixels brighter than this turn white, the rest black.'], ['det', 'detection_threshold', 's-thr', 'How sure the model must be before a number is shown.'], ['cc', 'cross_correlation_threshold', 's-thr', "How well the picture must match a saved digit. This keeps things that aren't a clock off air."]];
  const ui = {};
  function buildSettings() {
    const r = S.an.region; $('s-box').replaceChildren(); $('s-thr').replaceChildren();
    for (const [k, name, where, help] of DEF) {
      const boxy = 'xywh'.includes(k), lim = k === 'x' ? [r.x, r.x + r.w - 6, 1] : k === 'y' ? [r.y, r.y + r.h - 6, 1] : k === 'w' ? [6, r.w, 1] : k === 'h' ? [6, r.h, 1] : k === 'thr' ? [0, 255, 1] : [0, 1, 0.01];
      const get = () => boxy ? S.set.box[k] : S.set[k], put = (v, u) => { if (v === '' || isNaN(+v)) return syncSettings(); v = clamp(+v, lim[0], lim[1]); if (v === get()) return syncSettings(); change(boxy ? { box: { ...S.set.box, [k]: v } } : { [k]: v }, u); };
      let hold = false; const sl = el('input', { type: 'range', min: lim[0], max: lim[1], step: lim[2], 'aria-label': name, oninput: e => { put(e.target.value, !hold); hold = true; }, onchange: () => { hold = false; } }), nu = el('input', { type: 'number', class: 'num', min: lim[0], max: lim[1], step: lim[2], 'aria-label': name + ' value', onchange: e => put(e.target.value, true) }), h = el('div', { class: 'h' });
      const row = el('div', { class: 'set' }, el('div', { class: 't' }, el('code', {}, name), nu), sl, h); $(where).append(row); ui[k] = { get, sl, nu, h, row, help, boxy };
    }
    syncSettings(); drawJson();
  }
  function syncSettings() {
    const M = S.M, an = S.an, o = A.rectPx(M.rect, an.W, an.H), n = A.rectNorm(S.set.box, an.W, an.H, M.rect), was = { ...o, thr: M.bin, det: M.det, cc: M.cc };
    for (const [k, u] of Object.entries(ui)) { const v = u.get(); u.sl.value = v; if (document.activeElement !== u.nu || +u.nu.value !== v) u.nu.value = v; const ch = Math.abs(v - was[k]) > 1e-9; u.row.classList.toggle('changed', ch); u.h.textContent = u.boxy ? `${u.help}, ${v} px = ${r4(n[k])} in the JSON${ch ? `. Today ${r4(M.rect[k])} (${v - was[k] > 0 ? '+' : ''}${v - was[k]} px)` : ''}` : `${u.help}${ch ? ` Today ${was[k]}.` : ''}`; }
  }
  function config() { const M = S.M, c = JSON.parse(JSON.stringify(M.config)), n = A.rectNorm(S.set.box, S.an.W, S.an.H, M.rect), p = c.params; for (const k of 'xywh') p.rect[k] = n[k]; if (S.set.thr !== M.bin) p.binary_threshold = S.set.thr; if (S.set.cc !== M.cc) p.cross_correlation_threshold = +S.set.cc.toFixed(2); if (S.set.det !== M.det) p.detection_threshold = +S.set.det.toFixed(2); return c; }
  function drawJson() { const a = JSON.stringify(S.M.config, null, 4).split('\n'), b = JSON.stringify(config(), null, 4).split('\n'); $('json').replaceChildren(...b.flatMap((l, i) => { const m = l.length - l.trimStart().length; return a[i] === l ? [l + '\n'] : [l.slice(0, m), el('mark', {}, l.trim()), '\n']; })); }

  const findBest = () => { if (S.finding) { S.stop = true; return; } S.finding = true; S.stop = false; const b = $('best'), an = S.an; b.textContent = 'Cancel'; $('bestnote').hidden = false; const bar = el('i'), txt = el('div', {}, 'Starting'); $('bestnote').replaceChildren(txt, el('div', { class: 'bar' }, bar));
    return (async () => {
      const before = A.score(an, S.M, await A.readAll(S.pool, an, own().box, S.M.bin), own(), S.tr), o = await A.optimise(S.pool, S.M, an, { progress: (f, t) => { txt.textContent = t; bar.style.width = 100 * f + '%'; }, stop: stopped }); if (S.an !== an) return;
      S.best = o; change({ box: o.best.box, thr: o.best.thr, cc: o.best.cc, det: o.best.det }); await rescore(true); const e = S.ev, M = S.M, okN = x => x.right + x.junkN - x.junkShown, all = e.n + e.junkN, was = own(), ch = [];
      const n = A.rectNorm(S.set.box, an.W, an.H, M.rect); for (const k of 'xywh') if (n[k] !== M.rect[k]) ch.push(`rect ${k}: ${r4(M.rect[k])} → ${n[k]}${was.own ? ` (${S.set.box[k] - was.box[k] > 0 ? '+' : ''}${S.set.box[k] - was.box[k]} px)` : ''}`); if (S.set.thr !== M.bin) ch.push(`binary_threshold: ${M.bin} → ${S.set.thr}`); if (S.set.det !== M.det) ch.push(`detection_threshold: ${M.det} → ${S.set.det}`); if (S.set.cc !== M.cc) ch.push(`cross_correlation_threshold: ${M.cc} → ${S.set.cc}`);
      const q = o.room, more = v => v >= q.tried ? v + '+' : v, okBefore = was.own && okN(before) === all, bad = [...e.per].filter(([, p]) => p.right < p.n).map(([v]) => v).sort(SM.byClock);
      $('bestnote').replaceChildren(...[el('b', {}, !ch.length ? "The model's settings are already the best ones found." : okBefore ? "The model's settings already read everything here. These only leave more room for error." : `${was.own ? pct(okN(before), all) : 'Box off the clock'} → ${pct(okN(e), all)} right`), ch.length ? el('ul', {}, ...ch.map(c => el('li', {}, c))) : el('br'),
        `The box can move ${more(q.left)} px left, ${more(q.right)} right, ${more(q.up)} up and ${more(q.down)} down, and the threshold can be anywhere from ${q.thr[0]} to ${q.thr[1]}, before it reads any worse.`, bad.length ? el('p', {}, el('b', {}, `Still not always right: ${bad.join(', ')}. `), 'No setting tried here fixes that, so the model itself may need these numbers from this feed.') : null, ...o.notes.map(t => el('p', { class: 'small muted' }, t))].filter(Boolean));
      const w = S.ev.state.findIndex(s => s === 2 || s === 3); if (w >= 0) pickFrame(w); else drawFrame();
    })().catch(e => { $('bestnote').hidden = true; if (!e.cancelled) { console.warn(e); toast(e.message); } }).finally(() => { S.finding = false; S.stop = false; b.textContent = 'Find the best settings'; }); };

  // ---- saving
  function save(name, data, type) { const a = el('a', { href: URL.createObjectURL(new Blob([data], { type })), download: name }); document.body.append(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(a.href), 20000); }
  const stem = () => S.file.name.replace(/\.[^.]+$/, '');
  function report() {
    const an = S.an, M = S.M, e = S.ev, s = S.set, o = A.rectPx(M.rect, an.W, an.H), n = A.rectNorm(s.box, an.W, an.H, M.rect), L = [], row = (a, b, c) => L.push(`${a.padEnd(30)}${String(b).padStart(18)}${String(c).padStart(18)}${b !== c ? '   <- change' : ''}`);
    L.push(`Recording: ${S.file.name} (${an.W}x${an.H}, ${an.fps.toFixed(3)} fps), ${time(an.start / an.fps)} to ${time((an.start + an.n) / an.fps)}`, `Model: ${M.name}`, '', `${''.padEnd(30)}${'model today'.padStart(18)}${'these settings'.padStart(18)}`);
    row('box, pixels', `${o.x},${o.y} ${o.w}x${o.h}`, `${s.box.x},${s.box.y} ${s.box.w}x${s.box.h}`); for (const k of 'xywh') row('rect ' + k, r4(M.rect[k]), r4(n[k])); row('binary_threshold', M.bin, s.thr); row('cross_correlation_threshold', M.cc, s.cc); row('detection_threshold', M.det, s.det);
    L.push('', `With these settings: ${nf(e.right)} of ${nf(e.n)} clock frames right, ${nf(e.wrong)} show a wrong number, ${nf(e.blank)} show nothing.`, `Frames without a clock: ${nf(e.junkN)}, of which ${nf(e.junkShown)} show a number.`, '', 'Number   frames   right   misread as'); for (const [v, p] of [...e.per].sort((a, b) => SM.byClock(a[0], b[0]))) L.push(`${v.padEnd(7)}${String(p.n).padStart(8)}${String(p.right).padStart(8)}   ${[...p.reads].filter(([r]) => r !== v).map(([r, k]) => `${r} x${k}`).join(', ')}`);
    return L.join('\r\n') + '\r\n';
  }
  function zip(files) {   // plain stored zip
    const T = zip.t || (zip.t = Uint32Array.from({ length: 256 }, (_, n) => { for (let k = 0; k < 8; k++) n = n & 1 ? 0xEDB88320 ^ (n >>> 1) : n >>> 1; return n; })), out = [], cen = []; let at = 0; const enc = new TextEncoder();
    for (const [name, d] of files) { const nb = enc.encode(name); let c = -1; for (const b of d) c = T[(c ^ b) & 255] ^ (c >>> 8); c = (c ^ -1) >>> 0; const h = new DataView(new ArrayBuffer(30)); [[0, 0x04034b50, 4], [4, 20, 2], [6, 0x800, 2], [12, 0x5A21, 2], [14, c, 4], [18, d.length, 4], [22, d.length, 4], [26, nb.length, 2]].forEach(([o, v, s]) => s === 4 ? h.setUint32(o, v, true) : h.setUint16(o, v, true)); const e = new DataView(new ArrayBuffer(46)); [[0, 0x02014b50, 4], [4, 20, 2], [6, 20, 2], [8, 0x800, 2], [14, 0x5A21, 2], [16, c, 4], [20, d.length, 4], [24, d.length, 4], [28, nb.length, 2], [42, at, 4]].forEach(([o, v, s]) => s === 4 ? e.setUint32(o, v, true) : e.setUint16(o, v, true)); out.push(new Uint8Array(h.buffer), nb, d); cen.push(new Uint8Array(e.buffer), nb); at += 30 + nb.length + d.length; }
    const cs = cen.reduce((a, b) => a + b.length, 0), z = new DataView(new ArrayBuffer(22)); z.setUint32(0, 0x06054b50, true); z.setUint16(8, files.length, true); z.setUint16(10, files.length, true); z.setUint32(12, cs, true); z.setUint32(16, at, true); return new Blob([...out, ...cen, new Uint8Array(z.buffer)], { type: 'application/zip' });
  }
  async function saveZip() {
    const an = S.an, r = an.region, s = S.set, M = S.M, files = [], b = A.shift(s.box, r), png = async c => new Uint8Array(await (await c.convertToBlob({ type: 'image/png' })).arrayBuffer());
    for (const { n } of S.cards) { if (n.value === IG) continue; for (const [k, l] of (n.value === NC ? n.looks.slice(0, 20) : n.looks).entries()) {
      const name = n.value.replace(' ', '_') + (k ? '_' + (k + 1) : '') + '.png', c = new OffscreenCanvas(b.w, b.h); c.getContext('2d').drawImage(picture(l.rep), -b.x, -b.y); files.push(['colour/' + name, await png(c)]);
      const g = S.R.boxes(an.g.subarray(l.rep * r.w * r.h, (l.rep + 1) * r.w * r.h), 1, r.w, r.h, b), q = new OffscreenCanvas(M.pw, M.ph), d = new ImageData(M.pw, M.ph); g.forEach((v, i) => { d.data[4 * i] = d.data[4 * i + 1] = d.data[4 * i + 2] = v > s.thr ? 255 : 0; d.data[4 * i + 3] = 255; }); q.getContext('2d').putImageData(d, 0, 0); files.push(['what_the_model_gets/' + name, await png(q)]); } }
    save(stem() + '_shotclock_numbers.zip', await zip(files).arrayBuffer(), 'application/zip');
  }

  // ---------------------------------------------------------------- wiring
  // The button is a <label> for the file input, so the browser opens its own file window even where a scripted click is refused.
  { const info = $('videoinfo'), inp = $('videoinput'); let prev = null, slow;
    const settle = () => { clearTimeout(slow); if (prev) { info.className = prev.c; info.textContent = prev.t; } prev = null; };
    const fromDisk = () => { info.className = 'info err'; info.textContent = 'This page was opened from a file on disk, which blocks the video decoder. Open https://bbsanti.github.io/shotclock-tuner/ instead.'; toast(info.textContent, 10000); };
    $('pickvideo').addEventListener('click', e => {
      if (location.protocol === 'file:') { e.preventDefault(); return fromDisk(); }
      if (S.view !== 'start' || prev) return; prev = { c: info.className, t: info.textContent }; info.className = 'info'; info.textContent = 'Opening the file window…';
      slow = setTimeout(() => { if (prev) info.textContent = "Still waiting for the file window. It may be behind this window or on another screen, and slow network drives can delay it. You can also drag the recording onto this page."; }, 4000);
    });
    $('pickvideo').onkeydown = e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); $('pickvideo').click(); } };
    inp.addEventListener('cancel', settle);
    inp.onchange = e => { const f = e.target.files[0]; clearTimeout(slow); prev = null; e.target.value = ''; if (f) openVideo(f); else settle(); };
  }
  const fromInput = l => (async function* () { for (const f of l) { const p = (f.webkitRelativePath || f.name).split('/'); yield [p.slice(1).join('/') || p[0], async () => f]; } })();
  $('pickmodel').onclick = async () => { if (!window.showDirectoryPicker) return $('modelinput').click(); let d; try { d = await showDirectoryPicker({ id: 'shotclock-model' }); } catch (e) { if (e.name !== 'AbortError') $('modelinput').click(); return; } openModels(walkHandle(d), d.name); };
  $('modelinput').onchange = e => { const l = [...e.target.files]; if (l.length) openModels(fromInput(l), (l[0].webkitRelativePath || '').split('/')[0] || 'model'); e.target.value = ''; };
  $('from').oninput = $('to').oninput = rangeInfo; $('go').onclick = run; $('cancel').onclick = () => { S.stop = true; if (S.video && S.view === 'busy') S.video.close(); };
  $('modelstart').onchange = e => useModel(S.models[+e.target.value], false).catch(x => { $('modelinfo').className = 'info err'; $('modelinfo').textContent = x.message; }).then(ready);
  $('modelbench').onchange = e => { const m = S.models[+e.target.value], red = S.M.red; guard(async () => { await loadModel(m); if (m.red !== red) { await useModel(m, false); return run(); } await useModel(m); S.set = own(); S.past = []; S.best = null; S.rd = null; bench(); await rescore(true); const bad = S.ev.state.findIndex(s => s === 2 || s === 3); if (bad >= 0) S.frame = bad; drawFrame(); drawTimeline(); }, 'bench'); };
  document.addEventListener('dragover', e => { e.preventDefault(); for (const d of document.querySelectorAll('.drop')) d.classList.add('over'); });
  document.addEventListener('dragleave', e => { if (!e.relatedTarget) for (const d of document.querySelectorAll('.drop')) d.classList.remove('over'); });
  document.addEventListener('drop', e => { e.preventDefault(); for (const d of document.querySelectorAll('.drop')) d.classList.remove('over'); if (S.view !== 'start') return; for (const it of [...e.dataTransfer.items]) { const n = it.webkitGetAsEntry && it.webkitGetAsEntry(); if (n && n.isDirectory) openModels(walkEntry(n), n.name); else { const f = it.getAsFile(); if (f) openVideo(f); } } });
  $('again').onclick = () => { $('files').textContent = ''; show('start'); if (!S.video || S.video.closed) reopen(); };
  $('picktime').oninput = drawPick; $('pickback').onclick = () => show(S.an ? 'bench' : 'start'); $('repick').onclick = () => pickView('Click on the shot clock in the picture. The yellow box is the spot that was used.');
  $('pickcanvas').onclick = e => { const c = e.target, r = c.getBoundingClientRect(); pickAt((e.clientX - r.left) * c.width / r.width, (e.clientY - r.top) * c.height / r.height); };
  $('best').onclick = findBest; $('reset').onclick = () => change(own()); $('undo').onclick = () => { if (S.past.length) { const p = S.past.pop(); change(p, false); } }; $('onlybad').onchange = drawNumbers;
  $('copy').onclick = async () => { try { await navigator.clipboard.writeText(JSON.stringify(config(), null, 4)); toast('Copied', 1500); } catch { toast("Couldn't copy. Use Save JSON."); } };
  $('savejson').onclick = () => save(S.M.jsonName.replace(/\.json$/i, '') + '_suggested.json', JSON.stringify(config(), null, 4), 'application/json'); $('savereport').onclick = () => save(stem() + '_shotclock_report.txt', report(), 'text/plain'); $('savezip').onclick = () => saveZip().catch(e => toast(e.message));
  $('prevbad').onclick = () => jump(-1); $('nextbad').onclick = () => jump(1);
  { const t = $('timeline'), go = e => { const r = t.getBoundingClientRect(); pickFrame((e.clientX - r.left) / r.width * S.an.n - 0.5); }; t.onpointerdown = e => { t.setPointerCapture(e.pointerId); go(e); }; t.onpointermove = e => { if (e.buttons) go(e); }; t.onkeydown = e => { const d = { ArrowLeft: -1, ArrowRight: 1, PageUp: -30, PageDown: 30 }[e.key]; if (d) { e.preventDefault(); pickFrame(S.frame + d); } }; }
  { const c = $('scene'); let drag = null; const at = e => { const r = c.getBoundingClientRect(), g = S.an.region; return [g.x + (e.clientX - r.left) / r.width * g.w, g.y + (e.clientY - r.top) / r.height * g.h]; }, corner = (x, y) => { const b = S.set.box, k = 14 / c.getBoundingClientRect().width * S.an.region.w; return Math.abs(x - b.x - b.w) < k && Math.abs(y - b.y - b.h) < k; };
    c.onpointerdown = e => { const [x, y] = at(e); c.setPointerCapture(e.pointerId); drag = { x, y, b: S.set.box, size: corner(x, y), first: true }; };
    c.onpointermove = e => { const [x, y] = at(e); if (!drag) { c.style.cursor = corner(x, y) ? 'nwse-resize' : 'grab'; return; } const dx = Math.round(x - drag.x), dy = Math.round(y - drag.y), b = drag.b, r = S.an.region, n = drag.size ? { ...b, w: clamp(b.w + dx, 6, r.x + r.w - b.x), h: clamp(b.h + dy, 6, r.y + r.h - b.y) } : { ...b, x: b.x + dx, y: b.y + dy }, f = fit(n), o = S.set.box; if (f.x === o.x && f.y === o.y && f.w === o.w && f.h === o.h) return; change({ box: n }, drag.first); drag.first = false; };
    c.onpointerup = c.onpointercancel = () => { drag = null; }; c.onkeydown = e => { const d = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] }[e.key]; if (d) { e.preventDefault(); change({ box: { ...S.set.box, x: S.set.box.x + d[0], y: S.set.box.y + d[1] } }); } }; }
  addEventListener('resize', () => { if (S.view === 'bench') drawTimeline(); }); matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => { if (S.view === 'bench') drawTimeline(); });
  if (location.protocol === 'file:') { $('videoinfo').className = 'info err'; $('videoinfo').textContent = 'This page was opened from a file on disk, which blocks the video decoder. Open https://bbsanti.github.io/shotclock-tuner/ instead.'; }
  document.documentElement.dataset.ready = '1';
  window.Tuner = { S, openVideo, openModels, fromInput, run, pickAt, pickFrame, change, findBest, config, report, relabel };
})();
