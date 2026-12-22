// The whole analysis on a real recording, without a browser (local ffmpeg decodes, Pillow opens the templates).
// node test/clip.mjs VIDEO MODEL_FOLDER [--quick]      -> the numbers found, then the suggested settings
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawnSync } from 'node:child_process';
import { Worker } from 'node:worker_threads';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url), here = import.meta.dirname;
const A = require('../js/analyse.js'), SM = require('../js/savedmodel.js'), Reader = require('../js/reader.js');

const [video, folder] = process.argv.slice(2), FF = process.env.FFMPEG || 'ffmpeg', PY = process.env.PYTHON || 'python';
const ab = f => { const b = fs.readFileSync(f); return b.buffer.slice(b.byteOffset, b.byteOffset + b.length); };
const ff = args => spawnSync(FF, ['-v', 'error', ...args, '-f', 'rawvideo', '-'], { maxBuffer: 4e9 }).stdout;
const clock = t0 => ((performance.now() - t0) / 1000).toFixed(1) + ' s';

const info = spawnSync(FF, ['-hide_banner', '-i', video], { encoding: 'utf8' }).stderr;
const [W, H] = info.match(/Video:.*?[ ,](\d{3,5})x(\d{3,5})/).slice(1).map(Number), rate = +info.match(/([\d.]+) fps/)[1];
const fps = [24000 / 1001, 25, 30000 / 1001, 30, 50, 60000 / 1001, 60].sort((a, b) => Math.abs(a - rate) - Math.abs(b - rate))[0];
const dm = info.match(/Duration: (\d+):(\d+):([\d.]+)/), dur = +dm[1] * 3600 + +dm[2] * 60 + +dm[3];

const js = fs.readdirSync(folder).find(f => f.endsWith('.json') && fs.readFileSync(path.join(folder, f), 'utf8').includes('"params"'));
const P = SM.readParams(fs.readFileSync(path.join(folder, js), 'utf8'));
const net = SM.readNet(ab(path.join(folder, 'variables/variables.index')), ab(path.join(folder, 'variables/variables.data-00000-of-00001')), P.pw, P.ph);
const classes = SM.classOrder(P.params, net.n).classes;
const tj = JSON.parse(spawnSync(PY, ['-c', `
import sys, json, base64, cv2, numpy as np
from PIL import Image
from pathlib import Path
o = []
for f in sorted((Path(sys.argv[1]) / 'DigitTemplates').iterdir()):
    if f.suffix.lower() in ('.bmp', '.png', '.jpg'):
        a = np.array(Image.open(f).convert('RGB')); g = a[..., 0] if sys.argv[2] == '1' else cv2.cvtColor(a, cv2.COLOR_RGB2GRAY)
        o.append(dict(name=f.name, w=g.shape[1], h=g.shape[0], g=base64.b64encode(np.ascontiguousarray(g).tobytes()).decode()))
print(json.dumps(o))`, folder, P.red ? '1' : '0'], { encoding: 'utf8', maxBuffer: 1e9 }).stdout);
const templates = tj.map(t => ({ value: SM.templateValue(t.name, classes), w: t.w, h: t.h, g: new Uint8Array(Buffer.from(t.g, 'base64')) })).filter(t => t.value);
const M = { ...P, net, classes, templates };

const wasm = fs.readFileSync(path.join(here, '../js/reader.wasm'));
const pool = new A.Pool(Math.max(2, os.cpus().length >> 1), () => new Worker(path.join(here, '../js/worker.js')));
await pool.all('init', { wasm });
await pool.all('model', { model: { net, classes, templates, red: P.red } });
const R = await Reader.create(wasm);
console.log(`${path.basename(video)} ${W}x${H} ${fps.toFixed(3)} fps ${dur} s | ${path.basename(folder)}: ${classes.length} answers, ${templates.length} templates, box ${JSON.stringify(A.rectPx(P.rect, W, H))}, bin ${P.bin}`);

const full = Array.from({ length: 12 }, (_, k) => ff(['-ss', String(dur * (k + 0.5) / 12), '-i', video, '-frames:v', '1', '-vf', 'format=rgb24'])).filter(o => o.length === W * H * 3).map(o => ({ g: R.grey(new Uint8Array(o), P.red), w: W, h: H }));
let t0 = performance.now();
const cand = await A.locate(pool, M, full);
console.log('clock at', cand.slice(0, 3).map(c => `${c.x},${c.y} ${c.w}x${c.h} (${c.score.toFixed(2)} at ${c.thr})`).join(' | ') || 'NOT FOUND', clock(t0));
if (!cand.length) process.exit(1);
const box0 = cand[0], region = A.regionFor(M, box0, W, H), rgb = ff(['-i', video, '-vf', `format=rgb24,crop=${region.w}:${region.h}:${region.x}:${region.y}`]);
const g = R.grey(new Uint8Array(rgb.buffer, rgb.byteOffset, rgb.length), P.red), an = { n: g.length / region.w / region.h, fps, start: 0, W, H, region, box0, g };
t0 = performance.now();
await A.grabNumbers(pool, M, an);
console.log(`${an.n} frames, ${an.segs.length} stretches, ${an.looks.length} looks, change limit ${an.changeT}`, clock(t0));
console.log(A.numbers(an, classes).map(x => `${x.value}${x.sure ? '' : '?'}:${x.frames}${x.looks.length > 1 ? '/' + x.looks.length : ''}`).join('  '));
console.log('odd steps:', A.oddSteps(an, classes).map(o => `${o.from}>${o.to}@${o.frame}`).join(' ') || 'none', '| frames not grouped', an.segs.filter(s => s.look < 0).reduce((a, s) => a + s.b - s.a, 0));

const show = (n, e) => console.log(`${n}: right ${e.right}/${e.n} (${(100 * e.right / e.n).toFixed(1)}%), wrong ${e.wrong}, blank ${e.blank}, junk shown ${e.junkShown}/${e.junkN}, template: clock 1% ${e.clockP1.toFixed(2)} junk max ${e.junkMax.toFixed(2)}, longest gap ${e.gap} | ${[...e.confusions].sort((a, b) => b[1] - a[1]).slice(0, 10).map(([k, v]) => k + ' x' + v).join(', ')}`);
const cur = { box: A.rectPx(P.rect, W, H), thr: P.bin, cc: P.cc, det: P.det };
if (A.inside(cur.box, region)) show('current  ', A.score(an, M, await A.readAll(pool, an, cur.box, cur.thr), cur)); else console.log('current box is outside the clock area');
if (!process.argv.includes('--quick')) {
  t0 = performance.now();
  const o = await A.optimise(pool, M, an), b = o.best;
  show('suggested', A.score(an, M, await A.readAll(pool, an, b.box, b.thr), b));
  console.log('box', JSON.stringify(cur.box), '->', JSON.stringify(b.box), '| thr', cur.thr, '->', b.thr, '| cc', cur.cc, '->', b.cc, '| det', cur.det, '->', b.det, '| room', JSON.stringify(o.room), clock(t0));
  if (o.notes.length) console.log(o.notes.join('\n'));
}
if (process.env.DUMP) fs.writeFileSync(process.env.DUMP, JSON.stringify({ region, box0, segs: an.segs, looks: an.looks.map(l => ({ ...l, tpl: [...l.tpl], cnn: [...l.cnn] })), classes }));
pool.close();
