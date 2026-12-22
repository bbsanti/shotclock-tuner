/* Shot-clock reader: the parts that have to be fast and exact, compiled to WebAssembly (see build.sh).
   Every step matches the desktop tuner (OpenCV + TensorFlow); test/parity.mjs proves it.
     grey      OpenCV COLOR_RGB2GRAY (integer), or the red channel for models with preprocess_with_red_channel
     resize    OpenCV INTER_LINEAR on uint8 (fixed point)
     cnn       Rescaling 1/255 -> 3x [Conv 3x3 relu valid -> MaxPool 2] -> Dense relu -> Dense (logits)
     ncc       TM_CCOEFF_NORMED on black/white pictures, done with bit counting
   No libc: JavaScript owns the memory layout and passes pointers. */
typedef unsigned char u8;
typedef unsigned int u32;
typedef unsigned long long u64;
#define EXPORT(name) __attribute__((export_name(#name))) name
typedef float v4 __attribute__((vector_size(16), aligned(4)));

void EXPORT(grey)(const u8 *rgb, u8 *out, int n, int red) {
  if (red) { for (int i = 0; i < n; i++) out[i] = rgb[3 * i]; return; }
  for (int i = 0; i < n; i++) out[i] = (rgb[3 * i] * 9798 + rgb[3 * i + 1] * 19235 + rgb[3 * i + 2] * 3735 + 16384) >> 15;
}

/* crop (x,y,w,h) out of a sw-wide picture */
static void crop(const u8 *src, int sw, int x, int y, int w, int h, u8 *dst) {
  for (int r = 0; r < h; r++) for (int c = 0; c < w; c++) dst[r * w + c] = src[(y + r) * sw + x + c];
}

static void coefs(int sn, int dn, int clampx, int *i0, int *i1, int *a0, int *a1) {
  double scale = (double)sn / dn;
  for (int d = 0; d < dn; d++) {
    float f = (float)((d + 0.5) * scale - 0.5);
    int s = (int)__builtin_floorf(f);
    f -= (float)s;
    if (clampx && s < 0) { s = 0; f = 0; }
    if (clampx && s >= sn - 1) { s = sn - 1; f = 0; }
    a0[d] = (int)__builtin_nearbyintf((1.0f - f) * 2048.0f);
    a1[d] = (int)__builtin_nearbyintf(f * 2048.0f);
    int s1 = s + 1;
    i0[d] = s < 0 ? 0 : s > sn - 1 ? sn - 1 : s;
    i1[d] = s1 < 0 ? 0 : s1 > sn - 1 ? sn - 1 : s1;
  }
}

/* tmp: at least sh*dw + 4*(dw+dh) ints */
void EXPORT(resize)(const u8 *src, int sw, int sh, u8 *dst, int dw, int dh, int *tmp) {
  if (sw == dw && sh == dh) { for (int i = 0; i < sw * sh; i++) dst[i] = src[i]; return; }
  if (sw == 2 * dw && sh == 2 * dh) {          /* OpenCV swaps in the area filter for an exact half */
    for (int y = 0; y < dh; y++) for (int x = 0; x < dw; x++) {
      const u8 *p = src + 2 * y * sw + 2 * x;
      dst[y * dw + x] = (p[0] + p[1] + p[sw] + p[sw + 1] + 2) >> 2;
    }
    return;
  }
  int *xi0 = tmp, *xi1 = xi0 + dw, *xa0 = xi1 + dw, *xa1 = xa0 + dw;
  int *yi0 = xa1 + dw, *yi1 = yi0 + dh, *yb0 = yi1 + dh, *yb1 = yb0 + dh, *H = yb1 + dh;
  coefs(sw, dw, 1, xi0, xi1, xa0, xa1);
  coefs(sh, dh, 0, yi0, yi1, yb0, yb1);
  for (int y = 0; y < sh; y++) for (int x = 0; x < dw; x++)
    H[y * dw + x] = src[y * sw + xi0[x]] * xa0[x] + src[y * sw + xi1[x]] * xa1[x];
  for (int y = 0; y < dh; y++) {
    const int *r0 = H + yi0[y] * dw, *r1 = H + yi1[y] * dw;
    for (int x = 0; x < dw; x++) {
      int v = ((((r0[x] >> 4) * yb0[y]) >> 16) + (((r1[x] >> 4) * yb1[y]) >> 16) + 2) >> 2;
      dst[y * dw + x] = v < 0 ? 0 : v > 255 ? 255 : v;
    }
  }
}

/* n frames (each sw*sh) -> the picture the model gets before thresholding (each pw*ph) */
void EXPORT(boxes)(const u8 *frames, int n, int sw, int sh, int x, int y, int w, int h, u8 *out, int pw, int ph, u8 *cbuf, int *tmp) {
  for (int i = 0; i < n; i++) {
    if (w == pw && h == ph) crop(frames + (long)i * sw * sh, sw, x, y, w, h, out + i * pw * ph);
    else { crop(frames + (long)i * sw * sh, sw, x, y, w, h, cbuf); resize(cbuf, w, h, out + i * pw * ph, pw, ph, tmp); }
  }
}

/* ------------------------------------------------------------------ network */
typedef struct {
  int ph, pw, f1, f2, f3, d, n;                              /* filters of the 3 convs, dense units, classes */
  const float *k1, *b1, *k2, *b2, *k3, *b3, *k4, *b4, *k5, *b5;   /* Keras layouts: (3,3,in,out), (in,out) */
} Net;

/* sum of v[i] * k[at[i] .. at[i]+F) over m entries, added to b; 16 outputs at a time stay in registers */
static void blend(const float *restrict b, const float *restrict k, const int *restrict at, const float *restrict v, int m, int F, float *restrict o) {
  int f = 0;
#define L(p) (*(const v4 *)(p))
  for (; f + 16 <= F; f += 16) {
    v4 a0 = L(b + f), a1 = L(b + f + 4), a2 = L(b + f + 8), a3 = L(b + f + 12);
    for (int i = 0; i < m; i++) { const float *q = k + at[i] + f; float w = v[i]; a0 += w * L(q); a1 += w * L(q + 4); a2 += w * L(q + 8); a3 += w * L(q + 12); }
    *(v4 *)(o + f) = a0; *(v4 *)(o + f + 4) = a1; *(v4 *)(o + f + 8) = a2; *(v4 *)(o + f + 12) = a3;
  }
#undef L
  for (; f < F; f++) { float a = b[f]; for (int i = 0; i < m; i++) a += v[i] * k[at[i] + f]; o[f] = a; }
}

/* conv 3x3 valid + relu, then maxpool 2x2, straight into out (Ho/2 x Wo/2 x F). Zero inputs are skipped.
   row: 2*W*F floats; idx/val: 9*C entries; nz: H*W+1 starts, nc/nv: H*W*C lists of the non-zero inputs */
static void conv_pool(const float *restrict in, const u8 *bin, int H, int W, int C, const float *k, const float *b, int F,
                      float *restrict row, float *restrict out, int *restrict idx, float *restrict val, int *restrict nz, int *restrict nc, float *restrict nv) {
  int Hp = (H - 2) / 2, Wp = (W - 2) / 2, n = 0;
  for (int i = 0; i < H * W; i++) {
    nz[i] = n;
    if (bin) { nc[n] = 0; nv[n] = 1; n += bin[i] != 0; }
    else for (int c = 0; c < C; c++) { float v = in[i * C + c]; nc[n] = c * F; nv[n] = v; n += v != 0; }
  }
  nz[H * W] = n;
  for (int yp = 0; yp < Hp; yp++) {
    for (int s = 0; s < 2; s++) for (int x = 0; x < 2 * Wp; x++) {
      int y = 2 * yp + s, m = 0;
      for (int ky = 0; ky < 3; ky++) for (int kx = 0; kx < 3; kx++) {
        int at = (y + ky) * W + x + kx, kk = (ky * 3 + kx) * C * F;
        for (int j = nz[at]; j < nz[at + 1]; j++) { idx[m] = kk + nc[j]; val[m++] = nv[j]; }
      }
      blend(b, k, idx, val, m, F, row + (s * 2 * Wp + x) * F);
    }
    for (int xp = 0; xp < Wp; xp++) {
      const float *a = row + 2 * xp * F, *c = a + 2 * Wp * F;
      float *o = out + (yp * Wp + xp) * F;
      for (int f = 0; f < F; f++) {
        float p = a[f] > a[F + f] ? a[f] : a[F + f], q = c[f] > c[F + f] ? c[f] : c[F + f];
        p = p > q ? p : q;
        o[f] = p > 0 ? p : 0;                                /* relu then max == max then relu */
      }
    }
  }
}
static void dense(const float *restrict in, int n, const float *k, const float *b, int m, float *restrict out, int *restrict idx, float *restrict val) {
  int c = 0;
  for (int i = 0; i < n; i++) { idx[c] = i * m; val[c] = in[i]; c += in[i] > 0; }
  blend(b, k, idx, val, c, m, out);
}

/* bw: n pictures of ph*pw bytes, 0 or 1. out: n*classes logits. scratch: cnn_scratch() floats */
static int maxf(const Net *t) { int m = t->f1 > t->f2 ? t->f1 : t->f2; return m > t->f3 ? m : t->f3; }
static int lists(const Net *t) { int a = t->ph * t->pw, b = (t->ph / 2) * (t->pw / 2) * t->f1, c = (t->ph / 4) * (t->pw / 4) * t->f2; a = a > b ? a : b; return (a > c ? a : c) + 64; }
static int entries(const Net *t) { int a = 9 * maxf(t), b = (t->ph / 8) * (t->pw / 8) * t->f3; a = a > b ? a : b; return (a > t->d ? a : t->d) + 64; }
int EXPORT(cnn_scratch)(const Net *t) {
  return 2 * t->pw * maxf(t) + (t->ph / 2) * (t->pw / 2) * t->f1 + (t->ph / 4) * (t->pw / 4) * t->f2 + (t->ph / 8) * (t->pw / 8) * t->f3 + t->d
    + 2 * entries(t) + 2 * lists(t) + t->ph * t->pw + 128;
}
void EXPORT(cnn)(const Net *t, const u8 *bw, int n, float *out, float *scratch) {
  int h1 = (t->ph - 2) / 2, w1 = (t->pw - 2) / 2, h2 = (h1 - 2) / 2, w2 = (w1 - 2) / 2, h3 = (h2 - 2) / 2, w3 = (w2 - 2) / 2;
  float *row = scratch, *a = row + 2 * t->pw * maxf(t), *b = a + h1 * w1 * t->f1, *c = b + h2 * w2 * t->f2, *d = c + h3 * w3 * t->f3;
  float *val = d + t->d, *nv = val + entries(t); int *idx = (int *)(nv + lists(t)), *nc = idx + entries(t), *nz = nc + lists(t);
  for (int i = 0; i < n; i++) {
    conv_pool(0, bw + (long)i * t->ph * t->pw, t->ph, t->pw, 1, t->k1, t->b1, t->f1, row, a, idx, val, nz, nc, nv);
    conv_pool(a, 0, h1, w1, t->f1, t->k2, t->b2, t->f2, row, b, idx, val, nz, nc, nv);
    conv_pool(b, 0, h2, w2, t->f2, t->k3, t->b3, t->f3, row, c, idx, val, nz, nc, nv);
    dense(c, h3 * w3 * t->f3, t->k4, t->b4, t->d, d, idx, val);
    dense(d, t->d, t->k5, t->b5, t->n, out + (long)i * t->n, idx, val);
  }
}

/* ------------------------------------------------------------------ templates */
typedef struct { int w, h, n, s, off; float var; } Tpl;       /* off: first word in the shared bit array (2 per row) */

/* pack one black/white template (bytes) into bits; returns 0 when it is all one colour */
int EXPORT(tpl_pack)(const u8 *g, int w, int h, int thr, Tpl *t, u64 *bits, int off) {
  int s = 0;
  if (w > 128) return 0;
  for (int r = 0; r < h; r++) {
    u64 a = 0, b = 0;
    for (int c = 0; c < w; c++) if (g[r * w + c] > thr) { s++; if (c < 64) a |= 1ull << c; else b |= 1ull << (c - 64); }
    bits[off + 2 * r] = a; bits[off + 2 * r + 1] = b;
  }
  t->w = w; t->h = h; t->n = w * h; t->s = s; t->off = off;
  t->var = (float)(s - (double)s * s / t->n);
  return s > 0 && s < t->n;
}

static inline u64 bitsat(const u64 *row, int dx) {
  int k = dx >> 6, r = dx & 63;
  return r ? (row[k] >> r) | (row[k + 1] << (64 - r)) : row[k];
}
/* picture bytes -> row bit arrays (ws words per row, zero padded) and an integral image */
static void prep(const u8 *g, int W, int H, int thr, u64 *bits, int ws, int *I) {
  for (int c = 0; c <= W; c++) I[c] = 0;
  for (int r = 0; r < H; r++) {
    u64 *b = bits + (long)r * ws;
    for (int k = 0; k < ws; k++) b[k] = 0;
    int run = 0; int *p = I + (long)r * (W + 1), *q = p + W + 1;
    q[0] = 0;
    for (int c = 0; c < W; c++) { if (g[(long)r * W + c] > thr) { b[c >> 6] |= 1ull << (c & 63); run++; } q[c + 1] = p[c + 1] + run; }
  }
}
static inline int cross(const u64 *img, int ws, int dy, int dx, const Tpl *t, const u64 *tb) {
  const u64 *q = tb + t->off; int s = 0;
  const u64 *row = img + (long)dy * ws;
  if (t->w <= 64) for (int r = 0; r < t->h; r++, row += ws) s += __builtin_popcountll(bitsat(row, dx) & q[2 * r]);
  else for (int r = 0; r < t->h; r++, row += ws) s += __builtin_popcountll(bitsat(row, dx) & q[2 * r]) + __builtin_popcountll(bitsat(row, dx + 64) & q[2 * r + 1]);
  return s;
}

/* Best score of every template anywhere in each of n pictures (W*H bytes, thresholded here).
   out: n*nt floats, -1 where the template doesn't fit. work: H*(ws)+... see ncc_work() bytes */
int EXPORT(ncc_work)(int W, int H) { int ws = (W >> 6) + 4; return 8 * ws * H + 4 * (W + 1) * (H + 1) + 64; }
void EXPORT(ncc)(const u8 *g, int n, int W, int H, int thr, const Tpl *ts, int nt, const u64 *tb, float *out, u8 *work) {
  int ws = (W >> 6) + 4; u64 *bits = (u64 *)work; int *I = (int *)(work + 8 * (long)ws * H);
  for (int i = 0; i < n; i++) {
    prep(g + (long)i * W * H, W, H, thr, bits, ws, I);
    for (int k = 0; k < nt; k++) {
      const Tpl *t = ts + k; float best = -1;
      if (t->w <= W && t->h <= H) for (int dy = 0; dy + t->h <= H; dy++) {
        const int *a = I + (long)dy * (W + 1), *b = I + (long)(dy + t->h) * (W + 1);
        for (int dx = 0; dx + t->w <= W; dx++) {
          int s = b[dx + t->w] - a[dx + t->w] - b[dx] + a[dx];
          float e = (float)t->s * s / t->n, var = s - (float)s * s / t->n;
          if (var < 1e-6f) { if (best < 0) best = 0; continue; }
          float den = __builtin_sqrtf(t->var * var);
          int mc = s < t->s ? s : t->s;
          if (mc - e <= best * den) continue;                /* cannot beat the best so far */
          float sc = (cross(bits, ws, dy, dx, t, tb) - e) / den;
          if (sc > best) best = sc;
        }
      }
      out[i * nt + k] = best;
    }
  }
}

/* Where do the templates match in one big picture? map (W*H bytes): best score*250 of any template centred there,
   0 below `floor`, looking at every step-th pixel; already widened by 2 px each way. tmp: W*H bytes */
void EXPORT(locate)(const u8 *g, int W, int H, int thr, const Tpl *ts, int nt, const u64 *tb, float floor_, int step, u8 *map, u8 *tmp, u8 *work) {
  int ws = (W >> 6) + 4; u64 *bits = (u64 *)work; int *I = (int *)(work + 8 * (long)ws * H);
  prep(g, W, H, thr, bits, ws, I);
  for (long i = 0; i < (long)W * H; i++) tmp[i] = 0;
  for (int k = 0; k < nt; k++) {
    const Tpl *t = ts + k; int cx = t->w / 2, cy = t->h / 2;
    for (int dy = 0; dy + t->h <= H; dy += step) {
      const int *a = I + (long)dy * (W + 1), *b = I + (long)(dy + t->h) * (W + 1);
      u8 *o = tmp + (long)(dy + cy) * W + cx;
      for (int dx = 0; dx + t->w <= W; dx += step) {
        int s = b[dx + t->w] - a[dx + t->w] - b[dx] + a[dx];
        int mc = s < t->s ? s : t->s;
        float e = (float)t->s * s / t->n, num = mc - e;
        if (num <= 0) continue;
        float var = s - (float)s * s / t->n, need = o[dx] ? (o[dx] + 1) * 0.004f : floor_;
        float d2 = t->var * var;
        if (num * num < need * need * d2) continue;
        float sc = (cross(bits, ws, dy, dx, t, tb) - e) / __builtin_sqrtf(d2);
        if (sc >= need) { int q = (int)(sc * 250.0f); if (q > o[dx]) o[dx] = q; }
      }
    }
  }
  /* 5x5 dilation: rows into work, then columns */
  u8 *h = work;
  for (int y = 0; y < H; y++) for (int x = 0; x < W; x++) {
    u8 m = 0; for (int d = -2; d <= 2; d++) if (x + d >= 0 && x + d < W && tmp[(long)y * W + x + d] > m) m = tmp[(long)y * W + x + d];
    h[(long)y * W + x] = m;
  }
  for (int y = 0; y < H; y++) for (int x = 0; x < W; x++) {
    u8 m = 0; for (int d = -2; d <= 2; d++) if (y + d >= 0 && y + d < H && h[(long)(y + d) * W + x] > m) m = h[(long)(y + d) * W + x];
    map[(long)y * W + x] = m;
  }
}

/* ------------------------------------------------------------------ did the picture change?
   Biggest count of clearly changed pixels in any 3x3 patch. A digit that swaps one stroke (8 -> 9) changes a solid
   patch; noise and edge shimmer change thin lines. A pixel only counts when it lies outside what the other picture has
   there or one row up or down, because converted interlaced video hops by a line on every frame.
   sad (optional): summed difference. */
int EXPORT(patch_change)(const u8 *restrict a, const u8 *restrict b, int W, int H, int T, int *sad, u8 *restrict m) {
  int s = 0, best = 0;
  for (int y = 0; y < H; y++) {
    const u8 *a1 = a + y * W, *b1 = b + y * W, *a0 = y ? a1 - W : a1, *a2 = y < H - 1 ? a1 + W : a1, *b0 = y ? b1 - W : b1, *b2 = y < H - 1 ? b1 + W : b1;
    for (int x = 0; x < W; x++) {
      int p = a1[x], q = b1[x], al = p, ah = p, bl = q, bh = q;
      al = a0[x] < al ? a0[x] : al; al = a2[x] < al ? a2[x] : al; ah = a0[x] > ah ? a0[x] : ah; ah = a2[x] > ah ? a2[x] : ah;
      bl = b0[x] < bl ? b0[x] : bl; bl = b2[x] < bl ? b2[x] : bl; bh = b0[x] > bh ? b0[x] : bh; bh = b2[x] > bh ? b2[x] : bh;
      s += p > q ? p - q : q - p;
      m[y * W + x] = (p > bh + T) | (p < bl - T) | (q > ah + T) | (q < al - T);
    }
  }
  if (sad) *sad = s;
  for (int y = 0; y + 3 <= H; y++) for (int x = 0; x + 3 <= W; x++) {
    const u8 *p = m + y * W + x, *q = p + W, *r = q + W;
    int c = p[0] + p[1] + p[2] + q[0] + q[1] + q[2] + r[0] + r[1] + r[2];
    if (c > best) best = c;
  }
  return best;
}
