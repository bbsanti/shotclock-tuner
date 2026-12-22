// The whole page in headless Chrome: node test/page.mjs OUT_FOLDER VIDEO MODEL_FOLDER [--best]
import { serve, browser } from './cdp.mjs';
import path from 'node:path';
import fs from 'node:fs';
const [out, video, model, ...opt] = process.argv.slice(2), root = path.resolve(import.meta.dirname, '..');
const tag = path.basename(video).replace(/\.\w+$/, '') + '_' + path.basename(model), S = await serve(root, 8931), B = await browser({ profile: path.join(out, 'chrome') });
fs.mkdirSync(path.join(out, 'shots'), { recursive: true }); const shot = (n, full) => B.shot(path.join(out, 'shots', `${tag}_${n}.png`), full);
try {
  await B.goto(S.url); let t = Date.now(); const lap = n => { console.log(`${n}: ${((Date.now() - t) / 1000).toFixed(1)} s`); t = Date.now(); };
  await B.files('#videoinput', [video]); await B.waitFor(`document.querySelector('#videoinfo').className.includes('err') || !document.querySelector('#range').hidden`, 120000); console.log(await B.eval(`document.querySelector('#videoinfo').textContent`)); lap('open');
  await B.files('#modelinput', [model]); await B.waitFor(`/pictures/.test(document.querySelector('#modelinfo').textContent) || document.querySelector('#modelinfo').className.includes('err')`, 60000); console.log(await B.eval(`document.querySelector('#modelinfo').textContent`)); lap('model'); await shot('1_start');
  await B.eval(`document.querySelector('#go').click()`); let last = '';
  for (;;) {
    const s = await B.eval(`({v: Tuner.S.view, t: document.querySelector('#busytext').textContent, ev: !!Tuner.S.ev, toast: document.querySelector('#toast').hidden ? '' : document.querySelector('#toast').textContent})`);
    if (s.t !== last && s.v === 'busy') { console.log(`  ${((Date.now() - t) / 1000).toFixed(1)} s  ${s.t}`); last = s.t; }
    if (s.v !== 'busy' && (s.v !== 'bench' || s.ev)) { console.log('view:', s.v, s.toast); break; } await new Promise(r => setTimeout(r, 200));
  }
  lap('run'); const state = () => B.eval(`(() => { const S = Tuner.S, e = S.ev, a = S.an; return a && { frames: a.n, looks: a.looks.length, box0: a.box0, score0: a.score0, colour: a.keys.length, set: S.set, right: e.right, n: e.n, wrong: e.wrong, blank: e.blank, junk: e.junkShown + '/' + e.junkN, readSeconds: a.readSeconds, banners: [...document.querySelectorAll('.banner')].map(b => b.textContent), numbers: document.querySelector('#numinfo').textContent, misread: [...e.per].filter(([, p]) => p.right < p.n).map(([v, p]) => v + ': ' + [...p.reads].map(r => r.join(' x')).join(', ')) }; })()`);
  console.log(JSON.stringify(await state(), null, 1)); await new Promise(r => setTimeout(r, 300)); await shot('2_bench'); await shot('2_full', true);
  if (opt.includes('--best') && (await state())) { await B.eval(`Tuner.findBest()`); lap('best'); console.log(await B.eval(`document.querySelector('#bestnote').innerText`)); const s = await state(); console.log(s.right, '/', s.n, JSON.stringify(s.set)); await shot('3_best'); }
  console.log('errors:', B.errors);
} catch (e) { console.log('FAILED', e.message, B.errors); await shot('fail'); } finally { await B.close(); S.close(); }
