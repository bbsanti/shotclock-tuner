// Proves the browser reader matches TensorFlow + OpenCV.  node test/parity.mjs PARITY.json   (made by make_parity.py)
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url), here = import.meta.dirname;
const Reader = require('../js/reader.js'), SM = require('../js/savedmodel.js');
const J = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
const u8 = s => new Uint8Array(Buffer.from(s, 'base64')), f32 = s => { const b = Buffer.from(s, 'base64'); return new Float32Array(b.buffer.slice(b.byteOffset, b.byteOffset + b.length)); };
const ab = f => { const b = fs.readFileSync(f); return b.buffer.slice(b.byteOffset, b.byteOffset + b.length); };
const wasm = fs.readFileSync(path.join(here, '../js/reader.wasm'));
let fail = 0;
const R = await Reader.create(wasm);
{ const g = R.grey(u8(J.rgb), false), w = u8(J.grey); let d = 0; g.forEach((v, i) => { if (v !== w[i]) d++; }); console.log('grey: pixels that differ', d); fail += d; }
for (const M of J.models) {
  const P = SM.readParams(fs.readFileSync(path.join(M.folder, M.json), 'utf8'));
  const net = SM.readNet(ab(path.join(M.folder, 'variables/variables.index')), ab(path.join(M.folder, 'variables/variables.data-00000-of-00001')), P.pw, P.ph);
  const classes = SM.classOrder(P.params, net.n).classes;
  R.setModel({ net, classes, templates: M.templates.map((t, i) => ({ value: String(i), w: t.w, h: t.h, g: u8(t.g) })) });
  let rs = 0, mp = 0, am = 0, mt = 0, ms = 0;
  for (const c of M.cases) {
    const r = R.boxes(u8(c.crop), 1, c.w, c.h, { x: 0, y: 0, w: c.w, h: c.h }), e = u8(c.resized); if (r.some((v, i) => v !== e[i])) rs++;
    const t0 = performance.now(), a = R.read(r, 1, c.thr, { probs: true }); ms += performance.now() - t0;
    const pr = f32(c.probs); let b = 0; pr.forEach((v, i) => { mp = Math.max(mp, Math.abs(v - a.probs[i])); if (v > pr[b]) b = i; }); if (b !== a.top[0]) am++;
    mt = Math.max(mt, Math.abs(R.match(r, 1, P.pw, P.ph, c.thr, R.tpls(c.thr)).score[0] - c.ncc));
  }
  const ok = !rs && !am && mp < 1e-4 && mt < 2e-3; if (!ok) fail++;
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${M.name}: ${M.cases.length} cases, ${net.n} answers | resize differs ${rs} | top answer differs ${am} | max prob diff ${mp.toExponential(1)} | max template diff ${mt.toExponential(1)} | ${(ms / M.cases.length).toFixed(2)} ms per read`);
}
process.exit(fail ? 1 : 0);
