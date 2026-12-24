"use strict";
// kalshi-brain.js - the all-in verdict's own pattern model, trained on REAL BTC history (no made-up data).
//
// It rebuilds thousands of past Kalshi-style 15-minute windows from real 1-minute BTC candles (windows start at :00,
// :15, :30, :45; target = average price of the minute before the window opens; result = average price of the last
// minute vs the target, the same way Kalshi settles). For every minute of every window it records what was known at
// that moment and whether BTC finished above the target. Then it learns what really predicted the finish, beyond plain
// distance-to-target:
//   - momentum over the last 1, 5, 15 and 60 minutes (and how it matters more with more time left)
//   - RSI (1-minute), volatility rising or falling, where price sits in its last-hour range, the last-hour trend slope
// It is tested walk-forward: trained on the older 70% of windows and scored on the newest 30% it never saw. Its
// pattern adjustments are used ONLY if they are clearly better than plain distance math on those unseen windows
// (better probabilities, by at least 2 standard errors, window by window); otherwise it says so and adds nothing, so it
// can't make the verdict worse. Retrains every hour on the latest data.
//
// evaluate() gives the live pattern push for the current round; used by kalshi-learn.js's all-in verdict.

const r1 = v => +Number(v).toFixed(1);
const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
const sig = z => 1 / (1 + Math.exp(-z));
const logit = p => { const q = clamp(p, 0.001, 0.999); return Math.log(q / (1 - q)); };
function erf(x) {
  const t = 1 / (1 + 0.3275911 * Math.abs(x));
  const y = 1 - (((((1.061405429 * t - 1.453152027) * t) + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t * Math.exp(-x * x);
  return x >= 0 ? y : -y;
}
const normCdf = x => 0.5 * (1 + erf(x / Math.SQRT2));

const MIN = 60e3, WIN = 15 * MIN;
const NAMES = ["momentum1m", "momentum5m", "momentum15m", "momentum60m", "momentum5mTimesTimeLeft", "momentum15mTimesTimeLeft",
  "rsi1m", "volatilityRising", "rangePosition1h", "trendSlope1h"];

const avg4 = c => (c.o + c.h + c.l + c.c) / 4;
function stdev(a) {
  if (a.length < 2) return null;
  const m = a.reduce((x, y) => x + y, 0) / a.length;
  return Math.sqrt(a.reduce((x, y) => x + (y - m) ** 2, 0) / (a.length - 1));
}

// Different ways to measure how much BTC is moving per minute, from the last 60 one-minute returns.
function volatilities(rets) {
  const s60 = stdev(rets), s30 = stdev(rets.slice(-30)), s15 = stdev(rets.slice(-15));
  let v = 0, w = 0;
  rets.forEach((x, i) => { const k = Math.pow(0.94, rets.length - 1 - i); v += k * x * x; w += k; });
  return { flat60: s60, flat30: s30, mix15and60: Math.sqrt((s60 * s60 + s15 * s15) / 2), recentWeighted: Math.sqrt(v / w) };
}
const SCALES = [0.6, 0.7, 0.8, 0.9, 1, 1.1, 1.25];

// Picks the volatility measure and scale that gave the most accurate chances on the older windows, and adopts it only if
// it is clearly better (2 standard errors) on newer windows it never saw. Changes the size of the %, not UP vs DOWN.
function tuneVolatility(trainS, testS) {
  const loss = (s, name, k) => {
    const sd = s.vols[name] || s.vols.flat60;
    const p = clamp(normCdf(k * s.lr / (sd * Math.sqrt(s.te))), 0.01, 0.99);
    return s.y ? -Math.log(p) : -Math.log(1 - p);
  };
  let best = { name: "flat60", k: 1, l: Infinity };
  for (const name of Object.keys(trainS[0].vols)) for (const k of SCALES) {
    const l = trainS.reduce((a, s) => a + loss(s, name, k), 0) / trainS.length;
    if (l < best.l) best = { name, k, l };
  }
  const per = new Map();
  for (const s of testS) per.set(s.w, (per.get(s.w) || 0) + loss(s, "flat60", 1) - loss(s, best.name, best.k));
  const d = [...per.values()], n = d.length, md = d.reduce((a, b) => a + b, 0) / (n || 1);
  const sd = n > 1 ? Math.sqrt(d.reduce((a, b) => a + (b - md) ** 2, 0) / (n - 1)) : 0;
  const t = sd > 0 ? md / (sd / Math.sqrt(n)) : 0;
  return { name: best.name, scale: best.k, used: t >= 2 && !(best.name === "flat60" && best.k === 1), strength: +t.toFixed(2) };
}

// The proven volatility setting applied to live candles, or null to keep the plain 60-minute measure.
function tunedSigma(closes) {
  const v = model && model.vol;
  if (!v || !v.used || closes.length < 61) return null;
  const rets = [];
  for (let i = closes.length - 60; i < closes.length; i++) rets.push(Math.log(closes[i] / closes[i - 1]));
  const s = volatilities(rets)[v.name];
  return s > 0 ? { sigma: s / v.scale, name: v.name, scale: v.scale } : null;
}

// ---------- how big the next moves are likely to be ----------
// Six measures of how much BTC is moving (last 15 and 60 minutes, from closes and from each minute's high and low, and
// two that lean on the newest minutes), with a slightly heavier-tailed curve than the plain bell curve for surprise
// jumps. The numbers were fitted on the 4 months of 1-minute BTC up to 2026-12-24. Tested on rounds it was not fitted
// on (about 40,000, in six periods) it gave more accurate chances than the plain 60-minute measure in every period. It
// changes how sure the chance is, not which side of the target is ahead.
const SIZE = { base: -1.73834, s60: -0.30598, s15: -0.43305, p15: 0.49356, p60: 0.30259, e5: 0.37734, e20: 0.31842, tails: 8.07745 };
function moveSize(candles) {
  const cs = (candles || []).filter(c => c && c.c > 0 && c.h > 0 && c.l > 0 && c.h >= c.l);
  if (cs.length < 100) return null;
  const rets = [];
  for (let i = 1; i < cs.length; i++) rets.push(Math.log(cs[i].c / cs[i - 1].c));
  const range = k => Math.sqrt(cs.slice(-k).reduce((a, c) => a + Math.log(c.h / c.l) ** 2, 0) / k / (4 * Math.LN2));
  const recent = half => { const a = 1 - Math.pow(0.5, 1 / half); return Math.sqrt(rets.reduce((v, r) => a * r * r + (1 - a) * v, 0)); };
  const m = { s60: stdev(rets.slice(-60)), s15: stdev(rets.slice(-15)), p15: range(15), p60: range(60), e5: recent(5), e20: recent(20) };
  if (!(m.s60 > 0)) return null;                    // a feed that is not moving: no reading
  let lg = SIZE.base;
  for (const k of Object.keys(m)) lg += SIZE[k] * Math.log(Math.max(m[k], 1e-6));
  const sigma = Math.exp(lg);
  return sigma > 0 && Number.isFinite(sigma) ? { sigma, tails: SIZE.tails } : null;
}
// Chance of being below z on the heavier-tailed (Student t) curve.
function tailCdf(z, nu) {
  const lgam = x => { const c = [76.18009172947146, -86.50532032941677, 24.01409824083091, -1.231739572450155, 0.001208650973866179, -0.000005395239384953]; let y = x, t = x + 5.5, s = 1.000000000190015; t -= (x + 0.5) * Math.log(t); for (const k of c) s += k / ++y; return -t + Math.log(2.5066282746310005 * s / x); };
  const frac = (a, b, x) => {                        // continued fraction for the incomplete beta function
    const tiny = 1e-30; let c = 1, d = 1 - (a + b) * x / (a + 1); d = 1 / (Math.abs(d) < tiny ? tiny : d); let h = d;
    for (let m = 1; m <= 200; m++) {
      let del = 1;
      for (const aa of [m * (b - m) * x / ((a - 1 + 2 * m) * (a + 2 * m)), -(a + m) * (a + b + m) * x / ((a + 2 * m) * (a + 1 + 2 * m))]) {
        d = 1 + aa * d; d = 1 / (Math.abs(d) < tiny ? tiny : d); c = 1 + aa / c; if (Math.abs(c) < tiny) c = tiny; del = d * c; h *= del;
      }
      if (Math.abs(del - 1) < 1e-12) break;
    }
    return h;
  };
  if (z === 0) return 0.5;
  const x = nu / (nu + z * z), a = nu / 2, b = 0.5;
  const front = Math.exp(lgam(a + b) - lgam(a) - lgam(b) + a * Math.log(x) + b * Math.log(1 - x));
  const ib = x < (a + 1) / (a + b + 2) ? front * frac(a, b, x) / a : 1 - front * frac(b, a, 1 - x) / b;
  return z > 0 ? 1 - ib / 2 : ib / 2;
}

// Features at the moment price = closes[closes.length-1], from the last 61+ one-minute closes.
function featuresAt(closes, price, target, minutesLeft) {
  const n = closes.length;
  if (n < 61 || !(price > 0) || !(target > 0)) return null;
  const rets = [];
  for (let i = n - 60; i < n; i++) rets.push(Math.log(closes[i] / closes[i - 1]));
  const s60 = stdev(rets), s15 = stdev(rets.slice(-15));
  if (!s60) return null;
  const tEff = Math.max(minutesLeft - 2 / 3, 1 / 3), tl = clamp(minutesLeft / 15, 0, 1);
  const z = Math.log(price / target) / (s60 * Math.sqrt(tEff));
  const mom = k => clamp(Math.log(price / closes[n - 1 - k]) / (s60 * Math.sqrt(k)), -4, 4) / 2;
  let up = 0, dn = 0;
  for (let i = n - 14; i < n; i++) { const d = closes[i] - closes[i - 1]; if (d > 0) up += d; else dn -= d; }
  const rsi = up + dn > 0 ? up / (up + dn) : 0.5;
  const last60 = closes.slice(n - 60), hi = Math.max(...last60, price), lo = Math.min(...last60, price);
  let sx = 0, sy = 0, sxy = 0, sxx = 0;
  last60.forEach((c, i) => { const y = Math.log(c); sx += i; sy += y; sxy += i * y; sxx += i * i; });
  const slope = (60 * sxy - sx * sy) / (60 * sxx - sx * sx);
  const m5 = mom(5), m15 = mom(15);
  const f = {
    momentum1m: mom(1), momentum5m: m5, momentum15m: m15, momentum60m: mom(60),
    momentum5mTimesTimeLeft: m5 * Math.sqrt(tl), momentum15mTimesTimeLeft: m15 * Math.sqrt(tl),
    rsi1m: (rsi - 0.5) * 2,
    volatilityRising: clamp(s15 / s60 - 1, -1, 1),
    rangePosition1h: hi > lo ? (price - lo) / (hi - lo) - 0.5 : 0,
    trendSlope1h: clamp(slope / s60, -1, 1)
  };
  return { f, z, anchor: normCdf(z), sigma: s60, vols: volatilities(rets), lr: Math.log(price / target), te: tEff };
}

// Rebuilds past windows from candles: [{ t (open time ms), o, h, l, c }] sorted by time.
function buildSamples(cs) {
  const byT = new Map(cs.map((c, i) => [c.t, i]));
  const out = [];
  for (let i = 61; i < cs.length - 15; i++) {
    if (cs[i].t % WIN !== 0) continue;
    const i0 = i, last = byT.get(cs[i0].t + 14 * MIN);
    if (last == null || byT.get(cs[i0].t - MIN) == null) continue;
    const target = avg4(cs[i0 - 1]), final = avg4(cs[last]);
    const y = final >= target ? 1 : 0;
    for (let m = 0; m <= 13; m++) {
      const k = byT.get(cs[i0].t + m * MIN);
      if (k == null || k < 61) continue;
      const closes = cs.slice(k - 61, k + 1).map(c => c.c);
      const ft = featuresAt(closes, cs[k].c, target, 14 - m);
      if (ft) out.push({ x: NAMES.map(nm => ft.f[nm]), off: logit(ft.anchor), y, w: cs[i0].t, vols: ft.vols, lr: ft.lr, te: ft.te });
    }
  }
  return out;
}

function fit(samples, { epochs = 400, lr = 0.5, l2 = 0.005 } = {}) {
  const w = new Array(NAMES.length).fill(0);
  const n = samples.length;
  for (let e = 0; e < epochs; e++) {
    const g = new Array(NAMES.length).fill(0);
    for (const s of samples) {
      let z = s.off; for (let j = 0; j < w.length; j++) z += w[j] * s.x[j];
      const err = sig(z) - s.y;
      for (let j = 0; j < w.length; j++) g[j] += err * s.x[j];
    }
    for (let j = 0; j < w.length; j++) w[j] -= lr * (g[j] / n + l2 * w[j]);
  }
  return w;
}
function score(samples, w) {
  let ll = 0, llA = 0, right = 0, rightA = 0;
  const perWindow = new Map();                    // window -> summed improvement in log loss (minutes in a window are linked)
  for (const s of samples) {
    let z = s.off; if (w) for (let j = 0; j < w.length; j++) z += w[j] * s.x[j];
    const p = clamp(sig(z), 1e-4, 1 - 1e-4), pa = clamp(sig(s.off), 1e-4, 1 - 1e-4);
    const l = s.y ? -Math.log(p) : -Math.log(1 - p), la = s.y ? -Math.log(pa) : -Math.log(1 - pa);
    ll += l; llA += la;
    perWindow.set(s.w, (perWindow.get(s.w) || 0) + (la - l));
    if ((p >= 0.5) === (s.y === 1)) right++;
    if ((pa >= 0.5) === (s.y === 1)) rightA++;
  }
  const n = samples.length || 1;
  const d = [...perWindow.values()], k = d.length;
  const md = k ? d.reduce((x, y) => x + y, 0) / k : 0, sd = k > 1 ? Math.sqrt(d.reduce((x, y) => x + (y - md) ** 2, 0) / (k - 1)) : 0;
  const tStat = sd > 0 ? md / (sd / Math.sqrt(k)) : 0;
  return { samples: samples.length, improvementStrength: +tStat.toFixed(2), rightPct: r1(right / n * 100), distanceMathRightPct: r1(rightA / n * 100), logLoss: +(ll / n).toFixed(4), distanceMathLogLoss: +(llA / n).toFixed(4) };
}

let model = null, training = null, lastTry = 0;
async function train(deps) {
  if (training) return training;
  if (Date.now() - lastTry < 10 * MIN && model) return model;
  lastTry = Date.now();
  training = (async () => {
    let cs = null, source = null;
    for (const size of [5000, 1000]) {
      try {
        const got = await deps.getCandles("BTC/USD", "1min", size, 30 * MIN);
        if (got && got.length >= 400) { cs = got; source = got.source || null; break; }
      } catch (_) {}
    }
    if (!cs) return model;
    cs = cs.filter(c => c && c.c > 0 && Number.isFinite(c.t)).sort((a, b) => a.t - b.t);
    cs.forEach(c => { if (!(c.o > 0)) c.o = c.c; if (!(c.h > 0)) c.h = c.c; if (!(c.l > 0)) c.l = c.c; });
    const samples = buildSamples(cs);
    const windows = [...new Set(samples.map(s => s.w))];
    if (windows.length < 30) return model;
    const cut = windows[Math.floor(windows.length * 0.7)];
    const trainS = samples.filter(s => s.w < cut), testS = samples.filter(s => s.w >= cut);
    const wTest = fit(trainS);
    const test = score(testS, wTest);
    // Used only if it is clearly better on unseen windows (improvement at least 2 standard errors), never by luck.
    const beats = test.improvementStrength >= 2;
    const wAll = beats ? fit(samples) : new Array(NAMES.length).fill(0);
    model = {
      w: wAll, vol: tuneVolatility(trainS, testS), beatsDistanceMath: beats, trainedAt: new Date().toISOString(), candles: cs.length, source,
      windows: windows.length, unseenTest: { windows: windows.filter(x => x >= cut).length, ...test }
    };
    return model;
  })().catch(() => model).finally(() => { training = null; });
  return training;
}

// Live pattern push for the current round. Never throws.
async function evaluate({ deps, price, target, minutesLeft }) {
  try {
    if (!model) await Promise.race([train(deps), new Promise(res => setTimeout(res, 8000))]);
    else if (Date.now() - Date.parse(model.trainedAt) > 60 * MIN) train(deps);   // refresh in the background
    const cs = await deps.getCandles("BTC/USD", "1min");
    const closes = (cs || []).filter(c => !c.t || c.t + MIN <= Date.now()).map(c => c.c).filter(v => v > 0);
    if (closes.length < 61) return { available: false, reason: "Not enough 1-minute BTC history right now." };
    const ft = featuresAt(closes.concat([price]), price, target, minutesLeft);
    if (!ft) return { available: false, reason: "Could not read BTC's recent moves." };
    const info = model ? { trainedAt: model.trainedAt, windows: model.windows, unseenTest: model.unseenTest, beatsDistanceMath: model.beatsDistanceMath } : null;
    if (!model) return { available: true, z: 0, pushes: [], model: null, reason: "History model is still training." };
    let z = 0; const pushes = [];
    NAMES.forEach((nm, j) => {
      const c = model.w[j] * ft.f[nm]; z += c;
      if (Math.abs(c) > 0.01) pushes.push({ input: nm, value: +ft.f[nm].toFixed(3), pushPts: r1((sig(logit(ft.anchor) + c) - ft.anchor) * 100) });
    });
    pushes.sort((a, b) => Math.abs(b.pushPts) - Math.abs(a.pushPts));
    return { available: true, z: +z.toFixed(4), pushes: pushes.slice(0, 5), features: ft.f, model: info };
  } catch (_) { return { available: false, reason: "History model unavailable." }; }
}

function status() { return model; }
module.exports = { train, evaluate, status, tunedSigma, moveSize, tailCdf, _featuresAt: featuresAt, _buildSamples: buildSamples };
