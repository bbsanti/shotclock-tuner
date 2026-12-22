// Frames read in the page against desktop ffmpeg: node test/codecs.mjs OUT_FOLDER VIDEO [VIDEO ...]
import { serve, browser } from './cdp.mjs';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
const [out, ...videos] = process.argv.slice(2), FF = process.env.FFMPEG || 'ffmpeg', S = await serve(path.resolve(import.meta.dirname, '..'), 8931), B = await browser({ profile: path.join(out, 'chrome') });
try {
  await B.goto(S.url);
  for (const v of videos) {
    await B.files('#videoinput', [v]); await new Promise(r => setTimeout(r, 300)); await B.waitFor(`document.querySelector('#videoinfo').className.includes('err') || !document.querySelector('#range').hidden`, 120000);
    const i = await B.eval(`(() => { const v = Tuner.S.video; return v ? { W: v.W, H: v.H, fps: v.fps, n: v.frames, m: v.matrix, codec: v.codec } : { e: document.querySelector('#videoinfo').textContent }; })()`); if (i.e) { console.log(path.basename(v), i.e); continue; }
    const N = Math.min(i.n, Math.round(i.fps * 20)), rg = { x: Math.round(i.W * 0.4) & ~1, y: Math.round(i.H * 0.8) & ~1, w: 90, h: 60 }, sz = rg.w * rg.h * 3;
    const r = JSON.parse(await B.eval(`(async () => { const o = {}, px = {}, t = performance.now(), rg = ${JSON.stringify(rg)}, n = await Tuner.S.video.region(rg, 0, ${N}, 8, (f, u) => { for (let i = 0; i < u.length / ${sz}; i++) { let h = 0; for (let k = 0; k < ${sz}; k++) h = (h * 31 + u[i * ${sz} + k]) | 0; o[f + i] = h; if ((f + i) % 37 === 0) px[f + i] = Array.from(u.subarray(i * ${sz}, (i + 1) * ${sz})); } }); return JSON.stringify({ n, px, s: (performance.now() - t) / 1000, h: Array.from({ length: n }, (_, i) => o[i]) }); })()`));
    const raw = spawnSync(FF, ['-v', 'error', '-i', v, '-an', '-frames:v', String(N), '-vf', `${i.m}format=rgb24,crop=${rg.w}:${rg.h}:${rg.x}:${rg.y}`, '-f', 'rawvideo', '-'], { maxBuffer: 4e9 }).stdout;
    const ref = []; for (let q = 0; q + sz <= raw.length; q += sz) { let h = 0; for (let k = 0; k < sz; k++) h = (h * 31 + raw[q + k]) | 0; ref.push(h); }
    const d = r.h.map((h, k) => h === ref[k] ? -1 : k).filter(k => k >= 0), shift = s => r.h.filter((h, k) => h === ref[k + s]).length;
    // not identical: how far off, and is it the same moment? (mean difference against the frame before, the same and after)
    const mean = o => { let t = 0, c = 0, m = 0; for (const [f, p] of Object.entries(r.px)) { const q = (+f + o) * sz; if (q < 0 || q + sz > raw.length) continue; for (let k = 0; k < sz; k++) { const e = Math.abs(p[k] - raw[q + k]); t += e; c++; if (e > m) m = e; } } return `${(t / c).toFixed(2)} (max ${m})`; };
    if (d.length) console.log(`   mean difference: same frame ${mean(0)}, before ${mean(-1)}, after ${mean(1)}`);
    console.log(`${path.basename(v)}  ${i.codec} ${i.W}x${i.H} ${i.fps.toFixed(3)}: ${r.n} frames here, ${ref.length} there, ${d.length} differ${d.length ? ` (first ${d.slice(0, 5)}; one frame early ${shift(-1)}, late ${shift(1)})` : ''}, ${(r.n / r.s).toFixed(0)} fps`);
  }
  console.log('errors', B.errors);
} catch (e) { console.log('FAILED', e.stack, B.errors); } finally { await B.close(); S.close(); }
