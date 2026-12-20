"use strict";
// gbm.js - gradient-boosted decision trees (logistic loss), pure JavaScript, no dependencies.
// Small shallow trees, shrinkage, row subsampling and early stopping on the LAST part of the training window
// (time-ordered, so it never peeks forward). It learns only from the rows you give it: nothing is invented.
const sig = z => 1 / (1 + Math.exp(-z));

function rng(seed) {
  let a = seed >>> 0;
  return () => { a |= 0; a = a + 0x6D2B79F5 | 0; let t = Math.imul(a ^ a >>> 15, 1 | a); t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t; return ((t ^ t >>> 14) >>> 0) / 4294967296; };
}
function makeBins(X, nb) {
  const d = X[0].length, thr = [];
  for (let j = 0; j < d; j++) {
    const v = X.map(r => r[j]).sort((a, b) => a - b), cuts = [];
    for (let q = 1; q < nb; q++) { const x = v[Math.floor(q * v.length / nb)]; if (!cuts.length || x > cuts[cuts.length - 1]) cuts.push(x); }
    thr.push(cuts);
  }
  return thr;
}
function binOf(cuts, x) { // first bin b with x <= cuts[b]; cuts.length means "above every cut"
  let lo = 0, hi = cuts.length;
  while (lo < hi) { const mid = (lo + hi) >> 1; if (x <= cuts[mid]) hi = mid; else lo = mid + 1; }
  return lo;
}
function build(idx, g, h, Xb, thr, d, depth, o) {
  let G = 0, H = 0;
  for (const i of idx) { G += g[i]; H += h[i]; }
  const leaf = { v: -G / (H + o.l2) * o.lr };
  if (depth === 0 || idx.length < 2 * o.minLeaf) return leaf;
  const base = G * G / (H + o.l2);
  let best = null;
  for (let j = 0; j < d; j++) {
    const nbin = thr[j].length + 1;
    if (nbin < 2) continue;
    const hg = new Float64Array(nbin), hh = new Float64Array(nbin), hc = new Int32Array(nbin);
    for (const i of idx) { const b = Xb[i * d + j]; hg[b] += g[i]; hh[b] += h[i]; hc[b]++; }
    let GL = 0, HL = 0, CL = 0;
    for (let s = 0; s < nbin - 1; s++) {
      GL += hg[s]; HL += hh[s]; CL += hc[s];
      const CR = idx.length - CL;
      if (CL < o.minLeaf || CR < o.minLeaf) continue;
      const gain = GL * GL / (HL + o.l2) + (G - GL) * (G - GL) / (H - HL + o.l2) - base;
      if (!best || gain > best.gain) best = { gain, j, s };
    }
  }
  if (!best || best.gain <= o.minGain) return leaf;
  const L = [], R = [];
  for (const i of idx) (Xb[i * d + best.j] <= best.s ? L : R).push(i);
  return { j: best.j, s: best.s, t: thr[best.j][best.s], l: build(L, g, h, Xb, thr, d, depth - 1, o), r: build(R, g, h, Xb, thr, d, depth - 1, o) };
}
const walk = (n, x) => { while (n.l) n = x[n.j] <= n.t ? n.l : n.r; return n.v; };
const walkBin = (n, Xb, i, d) => { while (n.l) n = Xb[i * d + n.j] <= n.s ? n.l : n.r; return n.v; };

function fit(X, y, opts = {}) {
  const o = Object.assign({ rounds: 150, lr: 0.05, depth: 2, minLeaf: 40, l2: 10, minGain: 1e-3, bins: 24, valFrac: 0.15, patience: 20, subsample: 0.8, seed: 7 }, opts);
  const n = X.length, d = X[0].length;
  const nVal = n >= 300 ? Math.floor(n * o.valFrac) : 0, nTr = n - nVal;
  const thr = makeBins(X.slice(0, nTr), o.bins);
  const Xb = new Uint8Array(n * d);
  for (let i = 0; i < n; i++) for (let j = 0; j < d; j++) Xb[i * d + j] = binOf(thr[j], X[i][j]);
  let m = 0;
  for (let i = 0; i < nTr; i++) m += y[i];
  m = Math.min(0.98, Math.max(0.02, m / nTr));
  const init = Math.log(m / (1 - m));
  const F = new Float64Array(n).fill(init), g = new Float64Array(n), h = new Float64Array(n);
  const rand = rng(o.seed), trees = [];
  let bestLoss = Infinity, bestN = 0, since = 0;
  for (let r = 0; r < o.rounds; r++) {
    for (let i = 0; i < nTr; i++) { const p = sig(F[i]); g[i] = p - y[i]; h[i] = Math.max(p * (1 - p), 1e-4); }
    const idx = [];
    for (let i = 0; i < nTr; i++) if (o.subsample >= 1 || rand() < o.subsample) idx.push(i);
    const tree = build(idx, g, h, Xb, thr, d, o.depth, o);
    trees.push(tree);
    for (let i = 0; i < n; i++) F[i] += walkBin(tree, Xb, i, d);
    if (nVal) {
      let loss = 0;
      for (let i = nTr; i < n; i++) { const p = Math.min(1 - 1e-6, Math.max(1e-6, sig(F[i]))); loss -= y[i] ? Math.log(p) : Math.log(1 - p); }
      loss /= nVal;
      if (loss < bestLoss - 1e-5) { bestLoss = loss; bestN = trees.length; since = 0; }
      else if (++since >= o.patience) break;
    } else bestN = trees.length;
  }
  trees.length = Math.max(1, bestN);
  return { init, trees, rounds: trees.length, nTrain: nTr, valLogLoss: nVal ? +bestLoss.toFixed(5) : null };
}
function logit(model, x) { let f = model.init; for (const t of model.trees) f += walk(t, x); return f; }
function prob(model, x) { return Math.min(1 - 1e-4, Math.max(1e-4, sig(logit(model, x)))); }

module.exports = { fit, logit, prob };
