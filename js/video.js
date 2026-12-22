/* Reads recordings in the page with ffmpeg.wasm: ProRes, MXF, H.264, anything ffmpeg decodes. The file is read in
   place from disk (WORKERFS), never copied whole and never uploaded. Several engines decode different parts at once. */
(function (root) {
  'use strict';
  const VER = '0.12.6', CDNS = [`https://unpkg.com/@ffmpeg/core@${VER}/dist/umd`, `https://cdn.jsdelivr.net/npm/@ffmpeg/core@${VER}/dist/umd`];
  const FILES = [['ffmpeg-core.js', 'text/javascript'], ['ffmpeg-core.wasm', 'application/wasm']], CACHE = 'shotclock-ffmpeg-' + VER, KEY = `https://ffmpeg-core.local/${VER}/`;
  const RATES = [24000 / 1001, 24, 25, 30000 / 1001, 30, 48, 50, 60000 / 1001, 60, 100, 120000 / 1001, 120];
  /* The decoder asks for a file in thousands of small pieces, and on a network drive every request waits. This swaps its
     read function for one that fetches 4 MB at a time and remembers the last few pieces (one 1.3 GB clip on a NAS: 157 s before, 23 s after) */
  const SLOW = 'read:function(stream,buffer,offset,length,position){if(position>=stream.node.size)return 0;var chunk=stream.node.contents.slice(position,position+length);var ab=WORKERFS.reader.readAsArrayBuffer(chunk);buffer.set(new Uint8Array(ab),offset);return chunk.size}';
  const FAST = 'read:' + function (stream, buffer, offset, length, position) {
    var n = stream.node, S = n.size, B = 4194304, c = n.blk || (n.blk = []), done = 0; if (position >= S) return 0; length = Math.min(length, S - position);
    while (done < length) {
      var p = position + done, k = Math.floor(p / B), e = null;
      for (var i = 0; i < c.length; i++) if (c[i].k === k) { e = c.splice(i, 1)[0]; break; }
      if (!e) e = { k: k, d: new Uint8Array(WORKERFS.reader.readAsArrayBuffer(n.contents.slice(k * B, Math.min(S, (k + 1) * B)))) };
      c.unshift(e); if (c.length > 6) c.pop();
      var o = p - k * B, m = Math.min(length - done, e.d.length - o); if (m <= 0) break;
      buffer.set(e.d.subarray(o, o + m), offset + done); done += m;
    }
    return done;
  }.toString();
  let core = null;

  async function download(url, on) {
    const r = await fetch(url); if (!r.ok) throw new Error(`${url}: HTTP ${r.status}`);
    const total = +r.headers.get('content-length') || 0, rd = r.body.getReader(), parts = []; let got = 0;
    for (;;) { const s = await rd.read(); if (s.done) break; parts.push(s.value); got += s.value.length; on(got, total); }
    if (!got) throw new Error(`${url}: empty download`);
    const u = new Uint8Array(got); let at = 0; for (const p of parts) { u.set(p, at); at += p.length; } return u;
  }
  /* The decoder is 31 MB. It is downloaded once and kept in the browser's own storage */
  function loadCore(on = () => {}) {
    if (!core) core = (async () => {
      const cache = await (typeof caches !== 'undefined' ? caches.open(CACHE).catch(() => null) : null), urls = [];
      for (const [f, mime] of FILES) {
        const hit = cache && await cache.match(KEY + f); let u = hit ? new Uint8Array(await hit.arrayBuffer()) : null, err;
        for (const c of CDNS) { if (u && u.length) break; try { u = await download(`${c}/${f}`, (g, t) => on(f.endsWith('.wasm') ? g / (t || 32e6) : 0)); if (cache) await cache.put(KEY + f, new Response(u, { headers: { 'content-type': mime } })).catch(() => {}); } catch (e) { err = e; } }
        if (!u || !u.length) throw new Error('The video decoder could not be downloaded. Check the internet connection and try again. (' + (err && err.message) + ')');
        if (f.endsWith('.js')) { const t = new TextDecoder().decode(u); if (t.split(SLOW).length === 2) u = t.replace(SLOW, () => FAST); else console.warn('Unknown decoder version: reading from network drives will be slow'); }
        urls.push(URL.createObjectURL(new Blob([u], { type: mime })));
      }
      return { coreURL: urls[0], wasmURL: urls[1] };
    })().catch(e => { core = null; throw e; });
    return core;
  }

  class Video {
    constructor(file) { this.file = file; this.eng = []; this.closed = false; }
    async _engine() {
      const ff = new FFmpegWASM.FFmpeg(), e = { ff, log: [], busy: false };
      ff.on('log', m => { e.log.push(m.message); if (e.log.length > 200) e.log.shift(); });
      await ff.load(await loadCore()); await ff.createDir('/in');
      // same bytes under a plain name: odd characters in file names don't matter then
      await ff.mount('WORKERFS', { files: [new File([this.file], 'rec' + (/\.[A-Za-z0-9]{1,5}$/.exec(this.file.name) || [''])[0].toLowerCase())] }, '/in');
      this.path = '/in/rec' + (/\.[A-Za-z0-9]{1,5}$/.exec(this.file.name) || [''])[0].toLowerCase();
      return e;
    }
    async _pool(n) { while (this.eng.length < n && !this.closed) this.eng.push(...await Promise.all(Array.from({ length: Math.min(3, n - this.eng.length) }, () => this._engine()))); }
    _drop(e) { const i = this.eng.indexOf(e); if (i >= 0) this.eng.splice(i, 1); try { e.ff.terminate(); } catch { /* gone already */ } }
    close() { this.closed = true; for (const e of this.eng.slice()) this._drop(e); }

    /* one ffmpeg run -> raw bytes. A failed run spoils the engine, so it is thrown away and tried once more */
    async _raw(args, need, tries = 2) {
      for (let k = 0; ; k++) {
        let e = this.eng.find(x => !x.busy); if (!e) { await this._pool(this.eng.length + 1); e = this.eng.find(x => !x.busy); if (!e) throw new Error('No video engine free'); }
        e.busy = true; e.log.length = 0; let why = '';
        try {
          const code = await Promise.race([e.ff.exec(['-hide_banner', '-nostdin', ...args, '-f', 'rawvideo', '-y', '/out.raw']), new Promise((_, j) => setTimeout(() => j(new Error('the decoder stopped responding')), 180000))]);
          const u = code === 0 ? await e.ff.readFile('/out.raw') : null;
          if (u && u.length >= Math.min(1, need)) { await e.ff.deleteFile('/out.raw'); e.busy = false; return u; }
          why = e.log.filter(l => /error|invalid|not found|unable|fail/i.test(l)).slice(-2).join(' ') || 'no pictures came out';
        } catch (x) { why = String((x && x.message) || x); }
        this._drop(e); if (this.closed) throw new Error('Cancelled'); if (k + 1 >= tries) throw new Error('This part of the recording could not be read: ' + why);
      }
    }

    async probe() {
      await this._pool(1); const e = this.eng[0]; e.busy = true; e.log.length = 0;
      await e.ff.exec(['-hide_banner', '-nostdin', '-i', this.path]); const t = e.log.join('\n'); e.busy = false;
      const v = /Stream #[^\n]*Video:[^\n]*/.exec(t); if (!v) { this._drop(e); throw new Error('No video found in this file' + (/moov atom not found/.test(t) ? ' (the recording was cut off before it was finished: "moov atom not found")' : '') + '.'); }
      const wh = /[ ,](\d{2,5})x(\d{2,5})[ ,[]/.exec(v[0] + ' '), fr = /([\d.]+) fps/.exec(v[0]) || /([\d.]+) tbr/.exec(v[0]), d = /Duration: (\d+):(\d+):([\d.]+)/.exec(t); if (!wh || !fr) throw new Error('Could not read the picture size or frame rate.');
      let fps = +fr[1]; const near = RATES.slice().sort((a, b) => Math.abs(a - fps) - Math.abs(b - fps))[0]; if (Math.abs(near - fps) < 0.02) fps = near;
      this.W = +wh[1]; this.H = +wh[2]; this.fps = fps; this.duration = d ? +d[1] * 3600 + +d[2] * 60 + +d[3] : 0; this.codec = (/Video: (\w+)/.exec(v[0]) || [])[1] || ''; this.frames = Math.max(1, Math.round(this.duration * fps));
      this.intra = /prores|dnxhd|mjpeg|v210|rawvideo|jpeg2000/.test(this.codec);
      // HD pictures whose file doesn't say which colour matrix they use are bt709; ffmpeg would guess the old SD one
      const par = (/\((tv|pc)[^)]*\)|\(([^)]*bt[^)]*)\)/.exec(v[0]) || [''])[0]; this.matrix = this.H >= 700 && !/bt709|bt2020|smpte|gbr/.test(par.replace(/unknown\/.*$/, 'unknown')) ? 'scale=in_color_matrix=bt709,' : '';
      return this;
    }
    // Asking for a time just before a frame lands on that frame; asking for its exact time can land on the next one
    _seek(f) { return f > 0 ? ['-ss', ((f - 0.3) / this.fps).toFixed(5)] : []; }

    /* whole pictures -> [{f, rgb}] */
    async pictures(frames, on = () => {}) {
      const out = []; let i = 0, done = 0; const n = Math.min(frames.length, 6); await this._pool(n);
      await Promise.all(Array.from({ length: n }, async () => { while (i < frames.length) { const k = i++, f = frames[k]; try { const u = await this._raw([...this._seek(f), '-i', this.path, '-an', '-sn', '-frames:v', '1', '-vf', this.matrix + 'format=rgb24'], 1); if (u.length === this.W * this.H * 3) out[k] = { f, rgb: u }; } catch (e) { if (this.closed) throw e; } on(++done / frames.length); } }));
      return out.filter(Boolean);
    }
    /* every frame of [a, b) cut to region. sink(firstFrame, rgbBytes) gets each piece as it arrives, in any order */
    async region(rg, a, b, engines, sink, on = () => {}, stop = null) {
      const step = this.intra ? 48 : Math.round(4 * this.fps), jobs = []; for (let f = a; f < b; f += step) jobs.push([f, Math.min(step, b - f)]);
      const n = Math.min(engines, jobs.length), sz = rg.w * rg.h * 3; let i = 0, got = 0, short = b; await this._pool(n);
      // cut a slightly larger, aligned piece first and convert only that: same pixels as converting the whole picture
      const X = Math.max(0, rg.x - 16) & ~15, Y = Math.max(0, rg.y - 16) & ~15, W = Math.min(this.W, (rg.x + rg.w + 31) & ~15) - X, H = Math.min(this.H, (rg.y + rg.h + 31) & ~15) - Y;
      const vf = `crop=${W}:${H}:${X}:${Y}:exact=1,${this.matrix}format=rgb24,crop=${rg.w}:${rg.h}:${rg.x - X}:${rg.y - Y}`;
      await Promise.all(Array.from({ length: n }, async () => {
        while (i < jobs.length) {
          if (stop && stop()) throw new Error('Cancelled'); const [f, c] = jobs[i++]; if (f >= short) continue;
          const last = f + c >= b; let u;
          try { u = await this._raw([...this._seek(f), '-i', this.path, '-an', '-sn', '-frames:v', String(c), '-vf', vf], 1); } catch (e) { if (last && !this.closed) { short = Math.min(short, f); continue; } throw e; }
          const k = Math.floor(u.length / sz); if (k < c) short = Math.min(short, f + k); if (k) sink(f, u.subarray(0, k * sz)); got += c; on(got / (b - a), got);
        }
      }));
      return Math.min(b, short);     // the recording can be a few frames shorter than its header says
    }
    /* free the engines but keep one for single pictures */
    async rest() { for (const e of this.eng.slice(1)) if (!e.busy) this._drop(e); }
  }
  root.Video = Video; root.loadVideoCore = loadCore;
})(self);
