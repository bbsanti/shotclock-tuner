"""Reference answers from TensorFlow + OpenCV for every model given, for test/parity.mjs.
usage: python make_parity.py OUT.json MODEL_FOLDER [MODEL_FOLDER ...]   (needs tensorflow 2.17, opencv-python and pillow)"""
import base64, json, os, sys
from pathlib import Path
os.environ.setdefault("TF_CPP_MIN_LOG_LEVEL", "3")
import cv2, numpy as np, tensorflow as tf
from PIL import Image

b64 = lambda a: base64.b64encode(np.ascontiguousarray(a).tobytes()).decode()
rng = np.random.default_rng(5)
out = []
for folder in map(Path, sys.argv[2:]):
    js = next(j for j in sorted(folder.glob("*.json")) if '"params"' in j.read_text())
    p = json.loads(js.read_text())["params"]
    pw, ph = p["processing_size"]["w"], p["processing_size"]["h"]
    m = tf.saved_model.load(str(folder)); sig = m.signatures["serving_default"]
    key = next(iter(sig.structured_input_signature[1])); ok = next(iter(sig.structured_outputs))
    tpl = [np.array(Image.open(f).convert("RGB")) for f in sorted((folder / "DigitTemplates").iterdir()) if f.suffix.lower() in (".bmp", ".png", ".jpg")]
    tpl = [cv2.cvtColor(t, cv2.COLOR_RGB2GRAY) for t in tpl][:70]
    cases = []
    for k in range(40):                         # digit pictures pasted at random spots/sizes on noisy grounds, cut out at random box sizes
        w, h = int(rng.integers(pw * 0.6, pw * 1.9)), int(rng.integers(ph * 0.6, ph * 1.9))
        if k % 4 == 0: w, h = pw, ph
        if k == 1: w, h = 2 * pw, 2 * ph
        g = rng.integers(0, 90, (h, w)).astype(np.uint8)
        t = tpl[int(rng.integers(len(tpl)))]; s = min(w / t.shape[1], h / t.shape[0], 1.6)
        t = cv2.resize(t, (max(2, int(t.shape[1] * s)), max(2, int(t.shape[0] * s))))[:h, :w]
        y, x = int(rng.integers(0, h - t.shape[0] + 1)), int(rng.integers(0, w - t.shape[1] + 1))
        g[y:y + t.shape[0], x:x + t.shape[1]] = np.maximum(g[y:y + t.shape[0], x:x + t.shape[1]], t)
        r = cv2.resize(g, (pw, ph), interpolation=cv2.INTER_LINEAR) if (w, h) != (pw, ph) else g
        thr = int(rng.integers(60, 220)); b = (r > thr)
        pr = sig(**{key: tf.constant(np.where(b, 255, 0)[None, ..., None].astype(np.float32))})[ok].numpy()[0]
        best = -1.0
        for q in tpl:
            q = (q > thr).astype(np.float32)
            if 0 < q.mean() < 1 and q.shape[0] <= ph and q.shape[1] <= pw:
                v = cv2.matchTemplate(b.astype(np.float32), q, cv2.TM_CCOEFF_NORMED); best = max(best, float(v[np.isfinite(v)].max()))
        cases.append(dict(w=w, h=h, thr=thr, crop=b64(g), resized=b64(r), probs=b64(pr.astype(np.float32)), ncc=best))
    out.append(dict(name=folder.name, folder=str(folder), json=js.name, templates=[dict(w=t.shape[1], h=t.shape[0], g=b64(t)) for t in tpl], cases=cases))
    print(folder.name, pw, ph, len(tpl), "templates,", pr.shape[0], "answers")
rgb = rng.integers(0, 256, (4000, 3)).astype(np.uint8)
Path(sys.argv[1]).write_text(json.dumps(dict(models=out, rgb=b64(rgb), grey=b64(cv2.cvtColor(rgb[None], cv2.COLOR_RGB2GRAY)[0]))))
