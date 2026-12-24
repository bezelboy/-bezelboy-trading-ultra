// learner.js - BezelBoy strategy + learning layer.
//
// Answers one question: "Will the price be ABOVE or BELOW the current price when the timeframe ends?"
//
// What it does (all from real Twelve Data / exchange candles, nothing generated):
//  1. Reads the market the way a discretionary trader does, with coded detectors for:
//     liquidity sweeps, break of structure / change of character, fair value gaps, order blocks,
//     RSI divergence, candlestick patterns, trend continuation and mean-reversion extremes,
//     plus top-down bias from a higher timeframe and hour-of-day (session) bias.
//  2. Feeds those readings, together with predict.js's 13 indicator features, into a regularized
//     model that LEARNS from real history how much each reading actually matters for this pair and
//     timeframe. Recent candles count more, so it adapts as the market changes.
//  3. Tests itself honestly: trained on the first 70% of history, scored once on the unseen last 30%,
//     and compared with predict.js's plain model so you can see if the strategies really add edge.
//  4. Logs every prediction, checks it against the real price when the time is up, and learns from the
//     misses: if live results are worse than the model's confidence, it automatically shrinks its
//     confidence until the live record catches up.
//  5. Permanent learned memory (see learned-memory.js): learns from EVERY finished prediction, right or wrong,
//     forever: a bias correction and strategy reliability per pair and timeframe, and the weights behind the
//     reversal chance. It starts identical to the plain model and phases in as real results arrive.
//  6. Market state (see market-blend.js): before answering it reads the stable/volatile meter (with whipsaw),
//     volume and live movement. That reading only TRIMS the displayed confidence and feeds the REVERSAL CHANCE.
//     It never changes the UP/DOWN call. The direction is decided first, from the model alone.
//  7. Upgrades (each has an on/off switch, see flags.js, and each is A/B tracked, see ab.js):
//       - gradient-boosted trees averaged with the logistic model (gbm.js), only if they help on unseen data
//       - walk-forward validation and a multiple-testing guard (validation.js): adjust confidence, the
//         "edge demonstrated" grade and strategy weights. They never turn a call into "NO CALL"
//       - confidence calibration from real results (calibration.js): "60% confident" should mean 60% right
//       - order-book / trade-flow, funding / open interest / liquidations (orderflow.js, derivatives.js): crypto only,
//         feed the reversal chance and trim confidence when they work against the call
//       - CPI / FOMC / NFP event filter (events.js): flags and trims confidence, never skips a call
//       - cost-aware outcomes after spread and fees (outcomes.js)
//
// Buttons:
//   /api/predict           "Predict price direction": the direction call (unchanged behaviour).
//   /api/predict-reversal  "Predict direction + reversal chance": runs the SAME direction call first, then adds the
//                          direction's accuracy and the chance the price ends on the other side of the entry price.
//
// Install: in server.js, call registerLearner(...) BEFORE registerPredict(...). It takes over
// /api/predict and /api/predictions with the same response fields, and adds /api/predict-reversal, /api/learning
// and the upgrade endpoints (see upgrades-api.js).
//
// A short-term direction call is close to a coin flip on most markets. If no edge is shown on unseen
// data, this file says so instead of pretending.

const fs = require("fs");
const path = require("path");
const base = require("./predict");
const blend = require("./market-blend");
const memory = require("./learned-memory");
const kctx = require("./kalshi-context");
const flags = require("./flags");
const gbmLib = require("./gbm");
const calibration = require("./calibration");
const upgrades = require("./upgrades");
const outcomes = require("./outcomes");
const revprice = require("./reversal-price");
const orderflow = require("./orderflow");
const msapi = require("./market-state-api");
const ab = require("./ab");

const IV_MS = { "1min": 60e3, "5min": 300e3, "15min": 900e3, "30min": 1800e3, "45min": 2700e3, "1h": 3600e3, "4h": 14400e3 };
// Top-down: the higher timeframe that sets the bias for each trading timeframe.
const HTF = { "1min": "15min", "5min": "1h", "15min": "1h", "30min": "4h", "45min": "4h", "1h": "4h" };
const HTF_MS = { "15min": 900e3, "1h": 3600e3, "4h": 14400e3 };

const LOG_FILE = path.join(__dirname, "learner-predictions.json");
const BASE_N = 13; // predict.js feature count
const EXPERTS = [
  "Liquidity sweep", "Structure break (BOS/CHoCH)", "Fair value gap retest", "Order block retest",
  "RSI divergence", "Candle pattern", "Trend continuation", "Mean-reversion extreme"
];
const STAT_NAMES = EXPERTS.concat(["Higher-timeframe bias"]);
const FEATURE_NAMES = base.FEATURE_NAMES.concat(EXPERTS, ["Higher-timeframe bias", "Hour-of-day bias"]);

const fmt = v => +Number(v).toPrecision(6);
const sigm = z => 1 / (1 + Math.exp(-z));
const NONE = { v: 0, why: "" };

// ---------- indicator series ----------
function emaS(v, p) {
  const out = new Array(v.length).fill(null);
  if (v.length < p) return out;
  const k = 2 / (p + 1);
  let prev = 0;
  for (let i = 0; i < p; i++) prev += v[i];
  prev /= p;
  out[p - 1] = prev;
  for (let i = p; i < v.length; i++) { prev = v[i] * k + prev * (1 - k); out[i] = prev; }
  return out;
}
function rsiS(c, p = 14) {
  const out = new Array(c.length).fill(null);
  if (c.length <= p) return out;
  let g = 0, l = 0;
  for (let i = 1; i <= p; i++) { const d = c[i] - c[i - 1]; if (d >= 0) g += d; else l -= d; }
  g /= p; l /= p;
  out[p] = l === 0 ? 100 : 100 - 100 / (1 + g / l);
  for (let i = p + 1; i < c.length; i++) {
    const d = c[i] - c[i - 1];
    g = (g * (p - 1) + Math.max(d, 0)) / p;
    l = (l * (p - 1) + Math.max(-d, 0)) / p;
    out[i] = l === 0 ? 100 : 100 - 100 / (1 + g / l);
  }
  return out;
}
function trueRange(cs, i) {
  const c = cs[i], q = cs[i - 1];
  return Math.max(c.h - c.l, Math.abs(c.h - q.c), Math.abs(c.l - q.c));
}
function atrS(cs, p = 14) {
  const out = new Array(cs.length).fill(null);
  if (cs.length <= p) return out;
  let a = 0;
  for (let i = 1; i <= p; i++) a += trueRange(cs, i);
  a /= p; out[p] = a;
  for (let i = p + 1; i < cs.length; i++) { a = (a * (p - 1) + trueRange(cs, i)) / p; out[i] = a; }
  return out;
}
function adxS(cs, p = 14) {
  const n = cs.length, out = new Array(n).fill(null);
  if (n < 2 * p + 2) return out;
  const parts = i => {
    const c = cs[i], q = cs[i - 1];
    const up = c.h - q.h, dn = q.l - c.l;
    return [up > dn && up > 0 ? up : 0, dn > up && dn > 0 ? dn : 0, trueRange(cs, i)];
  };
  let sP = 0, sN = 0, sTR = 0;
  for (let i = 1; i <= p; i++) { const [a, b, t] = parts(i); sP += a; sN += b; sTR += t; }
  const dx = () => {
    if (sTR === 0) return 0;
    const pd = 100 * sP / sTR, nd = 100 * sN / sTR;
    return pd + nd === 0 ? 0 : 100 * Math.abs(pd - nd) / (pd + nd);
  };
  const dxs = new Array(n).fill(0);
  dxs[p] = dx();
  for (let i = p + 1; i < n; i++) {
    const [a, b, t] = parts(i);
    sTR = sTR - sTR / p + t; sP = sP - sP / p + a; sN = sN - sN / p + b;
    dxs[i] = dx();
  }
  let a = 0;
  for (let i = p; i < 2 * p; i++) a += dxs[i];
  a /= p; out[2 * p - 1] = a;
  for (let i = 2 * p; i < n; i++) { a = (a * (p - 1) + dxs[i]) / p; out[i] = a; }
  return out;
}
function bbS(c, p = 20) {
  const out = new Array(c.length).fill(null);
  for (let i = p - 1; i < c.length; i++) {
    let m = 0;
    for (let j = i - p + 1; j <= i; j++) m += c[j];
    m /= p;
    let v = 0;
    for (let j = i - p + 1; j <= i; j++) v += (c[j] - m) ** 2;
    const sd = Math.sqrt(v / p);
    out[i] = sd === 0 ? 0.5 : (c[i] - (m - 2 * sd)) / (4 * sd);
  }
  return out;
}

// ---------- shared context (indicators + swing pivots), forward-looking-free ----------
function makeCtx(cs) {
  const n = cs.length, k = 3;
  const o = [], h = [], l = [], c = [];
  for (const x of cs) { o.push(x.o); h.push(x.h); l.push(x.l); c.push(x.c); }
  const lastPH = new Array(n).fill(-1), prevPH = new Array(n).fill(-1);
  const lastPL = new Array(n).fill(-1), prevPL = new Array(n).fill(-1);
  let lph = -1, pph = -1, lpl = -1, ppl = -1;
  for (let i = 0; i < n; i++) {
    const j = i - k; // a pivot at j is only known once k more candles have closed
    if (j >= k) {
      let isH = true, isL = true;
      for (let q = 1; q <= k; q++) {
        if (!(h[j] > h[j - q]) || !(h[j] >= h[j + q])) isH = false;
        if (!(l[j] < l[j - q]) || !(l[j] <= l[j + q])) isL = false;
      }
      if (isH) { pph = lph; lph = j; }
      if (isL) { ppl = lpl; lpl = j; }
    }
    lastPH[i] = lph; prevPH[i] = pph; lastPL[i] = lpl; prevPL[i] = ppl;
  }
  return {
    n, o, h, l, c, lastPH, prevPH, lastPL, prevPL,
    atr: atrS(cs), rsi: rsiS(c), e9: emaS(c, 9), e21: emaS(c, 21), e50: emaS(c, 50), adx: adxS(cs), bb: bbS(c)
  };
}

// ---------- strategy detectors: each returns { v: +1 (next move UP) | -1 (DOWN) | 0, why } ----------

// Liquidity sweep / stop hunt: price spikes beyond a recent high or low (where stops sit), then closes back inside.
function eSweep(x, i) {
  const L = 20;
  if (i < L + 1) return NONE;
  let ph = -Infinity, pl = Infinity;
  for (let q = i - L; q < i; q++) { if (x.h[q] > ph) ph = x.h[q]; if (x.l[q] < pl) pl = x.l[q]; }
  const rng = x.h[i] - x.l[i];
  if (!(rng > 0)) return NONE;
  const top = Math.max(x.o[i], x.c[i]), bot = Math.min(x.o[i], x.c[i]);
  if (x.h[i] > ph && x.c[i] < ph && (x.h[i] - top) / rng >= 0.35)
    return { v: -1, why: `Liquidity sweep: price ran above the recent high (${fmt(ph)}) and closed back below it, a likely stop hunt` };
  if (x.l[i] < pl && x.c[i] > pl && (bot - x.l[i]) / rng >= 0.35)
    return { v: 1, why: `Liquidity sweep: price ran below the recent low (${fmt(pl)}) and closed back above it, a likely stop hunt` };
  return NONE;
}

// Break of structure (trend continuation) / change of character (first break against the trend).
function structEvent(x, t) {
  if (t < 1) return null;
  const lh = x.lastPH[t], ph2 = x.prevPH[t], ll = x.lastPL[t], pl2 = x.prevPL[t];
  let trend = 0;
  if (lh >= 0 && ph2 >= 0 && ll >= 0 && pl2 >= 0) {
    if (x.h[lh] > x.h[ph2] && x.l[ll] > x.l[pl2]) trend = 1;
    else if (x.h[lh] < x.h[ph2] && x.l[ll] < x.l[pl2]) trend = -1;
  }
  if (lh >= 0 && x.c[t] > x.h[lh] && x.c[t - 1] <= x.h[lh]) return { v: 1, type: trend === -1 ? "CHoCH" : "BOS", level: x.h[lh] };
  if (ll >= 0 && x.c[t] < x.l[ll] && x.c[t - 1] >= x.l[ll]) return { v: -1, type: trend === 1 ? "CHoCH" : "BOS", level: x.l[ll] };
  return null;
}
function eStructure(x, i) {
  let e = structEvent(x, i);
  if (!e) {
    const p = structEvent(x, i - 1); // a break one candle ago still counts if it is holding
    if (p && ((p.v > 0 && x.c[i] > p.level) || (p.v < 0 && x.c[i] < p.level))) e = p;
  }
  if (!e) return NONE;
  const name = e.type === "CHoCH" ? "Change of character" : "Break of structure";
  return { v: e.v, why: `${name}: closed ${e.v > 0 ? "above the last swing high" : "below the last swing low"} (${fmt(e.level)}), ${e.v > 0 ? "bullish" : "bearish"}` };
}

// Fair value gap: a 3-candle imbalance. Price often returns to fill part of it and then continues.
function eFVG(x, i) {
  if (i < 35) return NONE;
  const A = x.atr[i];
  if (!A) return NONE;
  for (let j = i - 1; j >= Math.max(2, i - 30); j--) {
    if (x.l[j] > x.h[j - 2] && x.l[j] - x.h[j - 2] >= 0.3 * A) { // bullish gap
      const lo = x.h[j - 2], hi = x.l[j];
      let ok = true;
      for (let m = j + 1; m < i; m++) if (x.c[m] < lo) { ok = false; break; }
      if (ok && x.l[i] <= hi && x.c[i] >= lo && x.c[i] > x.o[i])
        return { v: 1, why: `Fair value gap: price retested the bullish imbalance zone (${fmt(lo)}-${fmt(hi)}) and held with a bullish close` };
    } else if (x.h[j] < x.l[j - 2] && x.l[j - 2] - x.h[j] >= 0.3 * A) { // bearish gap
      const lo = x.h[j], hi = x.l[j - 2];
      let ok = true;
      for (let m = j + 1; m < i; m++) if (x.c[m] > hi) { ok = false; break; }
      if (ok && x.h[i] >= lo && x.c[i] <= hi && x.c[i] < x.o[i])
        return { v: -1, why: `Fair value gap: price retested the bearish imbalance zone (${fmt(lo)}-${fmt(hi)}) and was rejected with a bearish close` };
    }
  }
  return NONE;
}

// Order block: the last opposite candle before a strong impulse. Price often reacts when it returns to it.
function eOB(x, i) {
  if (i < 45) return NONE;
  for (let j = i - 4; j >= i - 40; j--) {
    const A = x.atr[j];
    if (!A) continue;
    if (x.c[j] < x.o[j]) { // bearish candle, bullish order block if an up-impulse follows
      let imp = false;
      for (let m = 1; m <= 3; m++) if (x.c[j + m] > x.h[j] && x.c[j + m] - x.c[j] >= 1.5 * A) { imp = true; break; }
      if (!imp) continue;
      let ok = true;
      for (let m = j + 4; m < i; m++) if (x.c[m] < x.l[j]) { ok = false; break; }
      if (ok && x.l[i] <= x.h[j] && x.c[i] > x.l[j] && x.c[i] > x.o[i])
        return { v: 1, why: `Order block: price returned to the bullish demand zone (${fmt(x.l[j])}-${fmt(x.h[j])}) and bounced` };
    } else if (x.c[j] > x.o[j]) { // bullish candle, bearish order block if a down-impulse follows
      let imp = false;
      for (let m = 1; m <= 3; m++) if (x.c[j + m] < x.l[j] && x.c[j] - x.c[j + m] >= 1.5 * A) { imp = true; break; }
      if (!imp) continue;
      let ok = true;
      for (let m = j + 4; m < i; m++) if (x.c[m] > x.h[j]) { ok = false; break; }
      if (ok && x.h[i] >= x.l[j] && x.c[i] < x.h[j] && x.c[i] < x.o[i])
        return { v: -1, why: `Order block: price returned to the bearish supply zone (${fmt(x.l[j])}-${fmt(x.h[j])}) and was rejected` };
    }
  }
  return NONE;
}

// RSI divergence: price makes a new extreme but momentum does not confirm it.
function eDiv(x, i) {
  const pl = x.lastPL[i], pl0 = x.prevPL[i], ph = x.lastPH[i], ph0 = x.prevPH[i];
  if (pl >= 0 && pl0 >= 0 && i - pl <= 8 && pl - pl0 <= 40 && x.rsi[pl] != null && x.rsi[pl0] != null &&
      x.l[pl] < x.l[pl0] && x.rsi[pl] > x.rsi[pl0] + 2)
    return { v: 1, why: "Bullish RSI divergence: price made a lower low but RSI made a higher low" };
  if (ph >= 0 && ph0 >= 0 && i - ph <= 8 && ph - ph0 <= 40 && x.rsi[ph] != null && x.rsi[ph0] != null &&
      x.h[ph] > x.h[ph0] && x.rsi[ph] < x.rsi[ph0] - 2)
    return { v: -1, why: "Bearish RSI divergence: price made a higher high but RSI made a lower high" };
  return NONE;
}

// Candlestick patterns, only counted when the candle is big enough to matter (relative to ATR).
function eCandle(x, i) {
  if (i < 5) return NONE;
  const A = x.atr[i];
  if (!A) return NONE;
  const rng = x.h[i] - x.l[i];
  if (!(rng > 0)) return NONE;
  const body = Math.abs(x.c[i] - x.o[i]);
  const upW = x.h[i] - Math.max(x.o[i], x.c[i]), loW = Math.min(x.o[i], x.c[i]) - x.l[i];
  const pBody = Math.abs(x.c[i - 1] - x.o[i - 1]);
  const downMove = x.c[i - 1] < x.c[i - 4], upMove = x.c[i - 1] > x.c[i - 4];
  if (x.c[i - 1] < x.o[i - 1] && x.c[i] > x.o[i] && x.c[i] >= x.o[i - 1] && x.o[i] <= x.c[i - 1] && body > pBody && body >= 0.5 * A)
    return { v: 1, why: "Bullish engulfing candle" };
  if (x.c[i - 1] > x.o[i - 1] && x.c[i] < x.o[i] && x.c[i] <= x.o[i - 1] && x.o[i] >= x.c[i - 1] && body > pBody && body >= 0.5 * A)
    return { v: -1, why: "Bearish engulfing candle" };
  if (body > 0 && loW >= 2 * body && upW <= 0.5 * body && downMove && rng >= 0.6 * A)
    return { v: 1, why: "Hammer after a drop (lower prices rejected)" };
  if (body > 0 && upW >= 2 * body && loW <= 0.5 * body && upMove && rng >= 0.6 * A)
    return { v: -1, why: "Shooting star after a rise (higher prices rejected)" };
  const b2 = Math.abs(x.c[i - 2] - x.o[i - 2]);
  if (x.c[i - 2] < x.o[i - 2] && b2 >= 0.8 * A && pBody <= 0.3 * A && x.c[i] > x.o[i] && x.c[i] > (x.o[i - 2] + x.c[i - 2]) / 2)
    return { v: 1, why: "Morning star reversal pattern" };
  if (x.c[i - 2] > x.o[i - 2] && b2 >= 0.8 * A && pBody <= 0.3 * A && x.c[i] < x.o[i] && x.c[i] < (x.o[i - 2] + x.c[i - 2]) / 2)
    return { v: -1, why: "Evening star reversal pattern" };
  return NONE;
}

// Trend continuation: aligned EMAs with real trend strength.
function eTrend(x, i) {
  if (x.adx[i] == null || x.e50[i] == null || x.adx[i] < 22) return NONE;
  if (x.e9[i] > x.e21[i] && x.e21[i] > x.e50[i] && x.c[i] > x.e21[i])
    return { v: 1, why: `Uptrend: EMA9 > EMA21 > EMA50 with ADX ${x.adx[i].toFixed(0)}` };
  if (x.e9[i] < x.e21[i] && x.e21[i] < x.e50[i] && x.c[i] < x.e21[i])
    return { v: -1, why: `Downtrend: EMA9 < EMA21 < EMA50 with ADX ${x.adx[i].toFixed(0)}` };
  return NONE;
}

// Mean reversion: stretched price in a ranging (low ADX) market tends to snap back.
function eMeanRev(x, i) {
  if (x.adx[i] == null || x.adx[i] >= 25 || x.rsi[i] == null || x.bb[i] == null) return NONE;
  if (x.bb[i] >= 1 && x.rsi[i] >= 68) return { v: -1, why: `Overextended in a ranging market (RSI ${x.rsi[i].toFixed(0)}, above the upper Bollinger band)` };
  if (x.bb[i] <= 0 && x.rsi[i] <= 32) return { v: 1, why: `Overextended in a ranging market (RSI ${x.rsi[i].toFixed(0)}, below the lower Bollinger band)` };
  return NONE;
}

const EXPERT_FNS = [eSweep, eStructure, eFVG, eOB, eDiv, eCandle, eTrend, eMeanRev];

// ---------- top-down bias and session bias ----------
function makeHtf(htf, ms) {
  if (!htf || htf.length < 60) return null;
  const c = htf.map(x => x.c), e21 = emaS(c, 21), e50 = emaS(c, 50);
  const bias = htf.map((_, k) => e50[k] == null ? 0 : (c[k] > e21[k] && e21[k] > e50[k] ? 1 : (c[k] < e21[k] && e21[k] < e50[k] ? -1 : 0)));
  return { t: htf.map(x => x.t), bias, ms };
}
// Bias from the last higher-timeframe candle that had fully CLOSED by `endMs` (no peeking ahead).
function htfBiasAt(H, endMs) {
  if (!H) return 0;
  let lo = 0, hi = H.t.length - 1, ans = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (H.t[mid] + H.ms <= endMs) { ans = mid; lo = mid + 1; } else hi = mid - 1;
  }
  return ans < 0 ? 0 : H.bias[ans];
}
const hourOf = ms => Math.floor(ms / 3600e3) % 24;
function hourTable(items) {
  const t = Array.from({ length: 24 }, () => ({ n: 0, up: 0 }));
  for (const it of items) { t[it.hr].n++; t[it.hr].up += it.y; }
  return t;
}
const hourBias = (t, hr) => (t[hr].up + 25) / (t[hr].n + 50) - 0.5; // shrunk toward 0 until an hour has lots of data

// ---------- learning model: weighted, regularized logistic regression ----------
function fitWeighted(X, y, { iters = 250, lr = 0.3, l2 = 0.05, halfLife = 2000 } = {}) {
  const m = X.length, d = X[0].length;
  const mean = new Array(d).fill(0), std = new Array(d).fill(0);
  for (const x of X) for (let j = 0; j < d; j++) mean[j] += x[j] / m;
  for (const x of X) for (let j = 0; j < d; j++) std[j] += (x[j] - mean[j]) ** 2 / m;
  for (let j = 0; j < d; j++) std[j] = Math.sqrt(std[j]) || 1;
  const Z = X.map(x => x.map((v, j) => (v - mean[j]) / std[j]));
  // Recent candles count more (half-life in samples), so the model keeps adapting to the market.
  const sw = new Array(m);
  let tot = 0;
  for (let k = 0; k < m; k++) { sw[k] = Math.pow(0.5, (m - 1 - k) / halfLife); tot += sw[k]; }
  for (let k = 0; k < m; k++) sw[k] *= m / tot;
  const w = new Array(d).fill(0);
  let b = 0;
  for (let it = 0; it < iters; it++) {
    const gw = new Array(d).fill(0);
    let gb = 0;
    for (let k = 0; k < m; k++) {
      const z = Z[k];
      let s = b;
      for (let j = 0; j < d; j++) s += w[j] * z[j];
      const e = (1 / (1 + Math.exp(-s)) - y[k]) * sw[k];
      for (let j = 0; j < d; j++) gw[j] += e * z[j];
      gb += e;
    }
    for (let j = 0; j < d; j++) w[j] -= lr * (gw[j] / m + l2 * w[j]);
    b -= lr * gb / m;
  }
  return { mean, std, w, b };
}

// ---------- dataset from closed candles ----------
function buildItems(closed, htf, interval) {
  const ivMs = IV_MS[interval];
  const ctx = makeCtx(closed);
  const H = makeHtf(htf, HTF_MS[HTF[interval]]);
  const rows = base.buildFeatures(closed);
  const items = [];
  for (let i = 60; i < closed.length - 1; i++) {
    if (!rows[i] || closed[i + 1].c === closed[i].c) continue;
    const votes = EXPERT_FNS.map(f => f(ctx, i).v);
    const hb = htfBiasAt(H, closed[i].t + ivMs);
    items.push({
      x: rows[i].concat(votes, [hb]), // BASE_N base features, 8 strategy votes, 1 higher-timeframe bias
      hr: hourOf(closed[i].t + ivMs), y: closed[i + 1].c > closed[i].c ? 1 : 0, i
    });
  }
  return items;
}
// For TRAINING rows the hour bias leaves out the row's own result (leave-one-out), so the model can't
// learn from its own answer. Unseen/live rows use the full table.
const withHour = (items, table, loo = false) => items.map(it => {
  const t = table[it.hr];
  const b = loo ? ((t.up - it.y) + 25) / ((t.n - 1) + 50) - 0.5 : hourBias(table, it.hr);
  return it.x.concat(b);
});

function expertStats(items, from, to) {
  return STAT_NAMES.map((name, e) => {
    let fired = 0, hits = 0;
    for (let k = from; k < to; k++) {
      const v = items[k].x[BASE_N + e];
      if (!v) continue;
      fired++;
      if ((v > 0) === (items[k].y === 1)) hits++;
    }
    const [lo, hi] = base.wilson(hits, fired);
    return { name, fired, hitRatePct: fired ? +(hits / fired * 100).toFixed(1) : null, ci95: [lo, hi] };
  });
}

const pct = (k, n) => (n ? +((k / n) * 100).toFixed(1) : null);

function scoreP(P, Y, majority) {
  const n = Y.length;
  let hits = 0, baseHits = 0;
  const bands = [
    { band: "50-55%", lo: 0.5, hi: 0.55, n: 0, hits: 0 },
    { band: "55-60%", lo: 0.55, hi: 0.6, n: 0, hits: 0 },
    { band: "60%+", lo: 0.6, hi: 1.01, n: 0, hits: 0 }
  ];
  const ge55 = { n: 0, hits: 0 };
  for (let k = 0; k < n; k++) {
    const p = P[k], call = p >= 0.5 ? 1 : 0, conf = Math.max(p, 1 - p), hit = call === Y[k] ? 1 : 0;
    hits += hit;
    if (majority === Y[k]) baseHits++;
    for (const b of bands) if (conf >= b.lo && conf < b.hi) { b.n++; b.hits += hit; }
    if (conf >= 0.55) { ge55.n++; ge55.hits += hit; }
  }
  const [lo, hi] = base.wilson(hits, n), [lo55, hi55] = base.wilson(ge55.hits, ge55.n);
  return {
    unseenSamples: n, unseenHits: hits, unseenAccuracyPct: pct(hits, n), ci95: [lo, hi], alwaysGuessMajorityPct: pct(baseHits, n),
    edgeDemonstrated: n >= 300 && lo > 50,
    confidentCalls: { minConfidencePct: 55, n: ge55.n, accuracyPct: pct(ge55.hits, ge55.n), ci95: [lo55, hi55], edgeDemonstrated: ge55.n >= 100 && lo55 > 50 },
    byConfidence: bands.map(b => ({ band: b.band, n: b.n, accuracyPct: pct(b.hits, b.n), ci95: base.wilson(b.hits, b.n) }))
  };
}

// Train on the first 70%, score once on the unseen last 30%; compare against predict.js's plain model.
function evaluateItems(items) {
  const m = items.length;
  if (m < 400) return { ok: false, error: "Not enough history to test the model (need ~400+ candles)." };
  const split = Math.floor(m * 0.7);
  const train = items.slice(0, split), test = items.slice(split + 1);
  const table = hourTable(train);
  const ytr = train.map(it => it.y), yte = test.map(it => it.y);
  const model = fitWeighted(withHour(train, table, true), ytr);
  const Xte = withHour(test, table);
  const P = Xte.map(x => base.probUp(model, x));
  const majority = ytr.reduce((a, b) => a + b, 0) / split >= 0.5 ? 1 : 0;
  const ens = scoreP(P, yte, majority);

  // Baseline: predict.js's plain 13-feature model on the same split, to see whether strategies add anything.
  const bModel = base.fitLogit(train.map(it => it.x.slice(0, BASE_N)), ytr);
  const bHits = test.reduce((a, it, k) => a + ((base.probUp(bModel, it.x.slice(0, BASE_N)) >= 0.5 ? 1 : 0) === yte[k] ? 1 : 0), 0);
  const bAcc = pct(bHits, test.length), [bLo, bHi] = base.wilson(bHits, test.length);
  const diff = +(ens.unseenAccuracyPct - bAcc).toFixed(1);
  const se = Math.sqrt(0.5 / test.length) * 100;

  const res = {
    ok: true, trainSamples: split, ...ens,
    baselineModel: { unseenAccuracyPct: bAcc, ci95: [bLo, bHi] },
    strategiesVsBaselinePoints: diff,
    strategiesClearlyHelp: diff > 1.96 * se,
    strategyStatsLearningWindow: expertStats(items, 0, split),
    strategyStatsUnseen: expertStats(items, split + 1, m)
  };
  // Hidden (not sent to the browser): what upgrades.trainExtras needs to build on this same unseen test.
  Object.defineProperty(res, "_h", { value: { P, yte, model, table, train, test }, enumerable: false, configurable: true, writable: true });
  return res;
}

// ---------- model cache ----------
const modelCache = new Map();
const ttlFor = interval => Math.max(120e3, Math.min(10 * 60e3, IV_MS[interval]));

function trainFor(closed, htf, interval, key) {
  const items = buildItems(closed, htf, interval);
  if (items.length < 400) return { error: "Not enough history for this pair and timeframe." };
  const evalResult = evaluateItems(items);
  const table = hourTable(items);
  const model = fitWeighted(withHour(items, table, true), items.map(it => it.y));
  // Upgrades: gradient-boosted trees, walk-forward, multiple-testing guard, strategy weights, calibration evidence.
  const extras = upgrades.trainExtras(items, evalResult, { withHour, hourTable, fitWeighted, probUp: base.probUp, BASE_N, STAT_NAMES, table, key });
  return {
    model, table, evalResult, samples: items.length, htfUsed: Boolean(makeHtf(htf, 1)), ...extras,
    window: { from: new Date(closed[items[0].i].t).toISOString(), to: new Date(closed[items[items.length - 1].i + 1].t).toISOString() }
  };
}

// ---------- prediction ledger ----------
let log = [];
try { log = JSON.parse(fs.readFileSync(LOG_FILE, "utf8")); } catch (_) {}
const UP_URL = process.env.UPSTASH_REDIS_REST_URL, UP_TOKEN = process.env.UPSTASH_REDIS_REST_TOKEN, UP_KEY = "bezelboy_learner_log";
let saveTimer = null;
let logLoaded = !(UP_URL && UP_TOKEN);
function saveLog() {
  try { fs.writeFileSync(LOG_FILE, JSON.stringify(log.slice(-1000))); } catch (_) {}
  if (!UP_URL || !UP_TOKEN || !logLoaded) return;
  clearTimeout(saveTimer); // optional permanent memory (Upstash Redis), so live learning survives Render restarts
  saveTimer = setTimeout(async () => {
    try { await fetch(`${UP_URL}/set/${UP_KEY}`, { method: "POST", headers: { Authorization: `Bearer ${UP_TOKEN}` }, body: JSON.stringify(log.slice(-1000)) }); } catch (_) {}
  }, 2000);
}
async function loadRemoteLog() {
  if (logLoaded) return;
  try {
    const r = await fetch(`${UP_URL}/get/${UP_KEY}`, { headers: { Authorization: `Bearer ${UP_TOKEN}` } });
    const j = await r.json();
    if (!r.ok || !j || j.error) throw new Error("storage read failed");
    if (j && typeof j.result === "string") {
      const arr = JSON.parse(j.result);
      // keep the saved history and add anything predicted while it was loading
      if (Array.isArray(arr)) { const have = new Set(arr.map(p => p.id)); log = arr.concat(log.filter(p => !have.has(p.id))); }
    }
    logLoaded = true;
  } catch (_) { const t = setTimeout(loadRemoteLog, 30e3); if (t.unref) t.unref(); }
}

let lastResolveAt = 0;
async function resolveDue(deps, force) {
  const now = Date.now();
  if (!force && now - lastResolveAt < 30e3) return;
  lastResolveAt = now;
  const due = log.filter(p => !p.outcome && now >= p.resolvesAt + 120e3);
  if (!due.length) {
    const a = memory.learnResolved(log), b = kctx.learnResolved(log, IV_MS);
    if (a || b) saveLog(); // learn from anything finished that has not been learned yet
    return;
  }
  for (const symbol of [...new Set(due.map(p => p.symbol))]) {
    // Up to 1000 candles come from the exchanges (where the entry price came from); 5000 only for older calls.
    const mine = due.filter(x => x.symbol === symbol), oldest = Math.min(...mine.map(x => x.resolvesAt));
    let c, partial = false;
    try {
      c = await deps.getCandles(symbol, "1min", 1000, 60e3);
      if (!c.length || c[0].t > oldest) {
        // if the long history cannot be read, still grade everything the exchange candles cover; older calls wait
        try { c = await deps.getCandles(symbol, "1min", 5000, 120e3); } catch (_) { partial = true; }
      }
    } catch (_) { continue; }
    for (const p of mine) {
      if (!c.length) continue;                                                   // nothing came back: try again later
      if (c[0].t > p.resolvesAt) { if (!partial) p.outcome = "VOID"; continue; }  // too old to check
      const ex = c.find(x => x.t >= p.resolvesAt - 30e3);          // nearest minute, at most 30 s off
      if (!ex) continue;                                                         // not available yet
      if (ex.t - p.resolvesAt > 5 * 60e3) { p.outcome = "VOID"; continue; }      // market was closed
      p.exitPrice = ex.o;
      if (ex.o === p.price) p.outcome = "DRAW";
      else p.outcome = (p.direction === "UP") === (ex.o > p.price) ? "WIN" : "LOSS";
      if (flags.on("COSTAWARE")) outcomes.annotate(p); // move in the called direction minus spread and fees
      try { revprice.check(p, c); } catch (_) {} // did price reach the named reversal price?
    }
  }
  memory.learnResolved(log); // every right and wrong call teaches the permanent memory
  kctx.learnResolved(log, IV_MS);
  saveLog();
}

function tally(list) {
  const done = list.filter(p => p.outcome === "WIN" || p.outcome === "LOSS");
  const wins = done.filter(p => p.outcome === "WIN").length;
  const [lo, hi] = base.wilson(wins, done.length);
  return {
    predictions: list.length, resolved: done.length, wins, losses: done.length - wins,
    pending: list.filter(p => !p.outcome).length, hitRatePct: pct(wins, done.length), ci95: [lo, hi]
  };
}
function scoreboard() {
  const out = { overall: tally(log), byTimeframe: {}, confidentCalls: tally(log.filter(p => p.confidence >= 0.55)) };
  for (const iv of Object.keys(IV_MS)) {
    const l = log.filter(p => p.interval === iv);
    if (l.length) out.byTimeframe[iv] = tally(l);
  }
  return out;
}
// How each strategy has done in real, resolved predictions.
function liveStrategyStats(list) {
  const stats = {};
  for (const p of list) {
    if (p.outcome !== "WIN" && p.outcome !== "LOSS" || !p.strategies) continue;
    const wentUp = (p.outcome === "WIN") === (p.direction === "UP");
    for (const s of p.strategies) {
      if (!s.vote) continue;
      const st = stats[s.name] || (stats[s.name] = { fired: 0, right: 0 });
      st.fired++;
      if ((s.vote > 0) === wentUp) st.right++;
    }
  }
  return Object.entries(stats).map(([name, s]) => ({ name, fired: s.fired, hitRatePct: pct(s.right, s.fired), ci95: base.wilson(s.right, s.fired) }));
}

// Learning from losses: if live results trail the model's own confidence, shrink the confidence to match.
function liveShrink(symbol, interval) {
  const done = log.filter(p => p.symbol === symbol && p.interval === interval && (p.outcome === "WIN" || p.outcome === "LOSS"));
  if (done.length < 20) return { s: 1, n: done.length };
  const wins = done.filter(p => p.outcome === "WIN").length;
  const cbar = done.reduce((a, p) => a + p.confidence, 0) / done.length;
  if (cbar <= 0.5) return { s: 1, n: done.length };
  const k = 30; // prior: assume the model is right until live evidence says otherwise
  const hAdj = (wins + k * cbar) / (done.length + k);
  return { s: Math.max(0, Math.min(1, (hAdj - 0.5) / (cbar - 0.5))), n: done.length, liveHitRatePct: pct(wins, done.length), avgConfidencePct: +(cbar * 100).toFixed(1) };
}

// ---------- live data ----------
async function getSeries(deps, symbol, interval) {
  // The long history comes from the backup data service. If it is out of credits or down, use the 1000 candles the
  // exchanges give, so a prediction still comes out of real data instead of an error.
  let hist;
  try { hist = await deps.getCandles(symbol, interval, 5000, ttlFor(interval)); }
  catch (_) { hist = await deps.getCandles(symbol, interval, 1000, ttlFor(interval)); }
  const recent = await deps.getCandles(symbol, interval, 200, 30e3);
  const first = recent.length ? recent[0].t : Infinity;
  return hist.filter(c => c.t < first).concat(recent);
}
async function getHtf(deps, symbol, interval) {
  const h = HTF[interval];
  if (!h) return null;
  try { return await deps.getCandles(symbol, h, 1500, ttlFor(interval)); } catch (_) {}
  try { return await deps.getCandles(symbol, h, 1000, ttlFor(interval)); } catch (_) { return null; }
}

async function loadMarket(deps, symbol, interval) {
  const series = await getSeries(deps, symbol, interval);
  if (series.length < 120) throw new Error("Not enough market data for this pair and timeframe.");
  const htf = await getHtf(deps, symbol, interval);
  const now = Date.now(), last = series[series.length - 1], ivMs = IV_MS[interval];
  const forming = now < last.t + ivMs;
  return { series, last, htf, now, stale: now - last.t > ivMs * 3, closed: forming ? series.slice(0, -1) : series };
}
function modelFor(symbol, interval, mk) {
  const key = symbol + "|" + interval;
  let cached = modelCache.get(key);
  if (!cached || mk.now - cached.at > ttlFor(interval)) {
    const t = trainFor(mk.closed, mk.htf, interval, key);
    if (t.error) throw new Error(t.error);
    cached = { at: mk.now, ...t };
    modelCache.set(key, cached);
  }
  return cached;
}

function verdictText(ev) {
  if (!ev || !ev.ok) return "No model test available.";
  const base_ = `${ev.unseenAccuracyPct}% on ${ev.unseenSamples} unseen candles (95% range ${ev.ci95[0]}-${ev.ci95[1]}%)`;
  const vs = ev.strategiesClearlyHelp ? " The strategy readings clearly beat the plain indicator model." : " The strategy readings did not clearly beat the plain indicator model.";
  const g = ev.upgrades && ev.upgrades.guard && ev.upgrades.guard.demotedByGuard
    ? ` This looked like an edge until the multiple-testing guard counted the ${ev.upgrades.testedMarkets} markets tested so far (the bar rises with every market tried), and it did not hold up.` : "";
  if (ev.edgeDemonstrated) return `Edge demonstrated on unseen data: ${base_}.${vs} Still confirm it on the live scoreboard.`;
  if (ev.confidentCalls.edgeDemonstrated) return `Overall no edge (${base_}), but the more confident calls did beat 50% on unseen data: ${ev.confidentCalls.accuracyPct}% over ${ev.confidentCalls.n} calls. Treat low-confidence calls as coin flips.${g}`;
  return `No demonstrable edge for this pair and timeframe: ${base_}. The UP/DOWN call is a lean, not a signal.${g}`;
}

function liveSnapshot(closed, htf, interval, cached) {
  const ivMs = IV_MS[interval], L = closed.length - 1;
  const ctx = makeCtx(closed);
  const rows = base.buildFeatures(closed);
  const row = rows[L];
  if (!row) throw new Error("Not enough recent candles to compute indicators.");
  const found = EXPERT_FNS.map(f => f(ctx, L));
  const hb = htfBiasAt(makeHtf(htf, HTF_MS[HTF[interval]]), closed[L].t + ivMs);
  const hr = hourOf(closed[L].t + ivMs);
  const hbias = hourBias(cached.table, hr);
  const x = row.concat(found.map(f => f.v), [hb, hbias]);
  return { x, found, hb, hbias };
}

const clampP = p => Math.min(1 - 1e-6, Math.max(1e-6, p));
const stripInternal = o => (o && typeof o === "object" ? Object.fromEntries(Object.entries(o).filter(([k]) => k[0] !== "_")) : o);

// The value of a promise, or null if it takes longer than ms.
const within = (ms, p) => new Promise(res => { const t = setTimeout(() => res(null), ms); Promise.resolve(p).then(v => { clearTimeout(t); res(v); }, () => { clearTimeout(t); res(null); }); });

async function predictLive(deps, symbol, interval, opts = {}) {
  const mk = await loadMarket(deps, symbol, interval);
  if (mk.stale) return { stale: true, dataTimestamp: new Date(mk.last.t).toISOString() };
  // Market state (stable/volatile meter with whipsaw, volume, live movement): read fresh, in parallel while the model
  // below loads. It is only used AFTER the direction is decided. Never throws.
  const msPromise = blend.fetchSafe(symbol, interval);
  // Event filter, order flow, funding / open interest / liquidations: read fresh, in parallel. Never throws.
  const exPromise = upgrades.fetchExtras(symbol, IV_MS[interval], mk.now);
  // Candles with real traded volume (crypto and stocks) for the reversal levels; the same source the market-state button uses. Never throws.
  const volPromise = flags.on("REVERSALPRICE") ? within(4000, msapi.loadCandles(deps, symbol, interval, Date.now()).then(v => (v && v.volumeFeed ? v.all : null)).catch(() => null)) : Promise.resolve(null);
  const cached = modelFor(symbol, interval, mk);
  const snap = liveSnapshot(mk.closed, mk.htf, interval, cached);

  // "Price now" is a live quote fetched at this exact moment (never cached). If the quote service fails,
  // fall back to the latest candle close and say so, rather than silently showing an older number.
  let price = mk.last.c, priceSource = "Latest candle close (live quote unavailable)", priceFetchedAt = Date.now(), priceWarning = null;
  if (deps.getLivePrice) {
    try {
      const lp = await deps.getLivePrice(symbol);
      price = lp.price; priceFetchedAt = lp.at;
      priceSource = "Live quote" + (lp.exchange ? " (" + lp.exchange + ")" : " (Twelve Data)");
      if (Math.abs(lp.price - mk.last.c) / mk.last.c > 0.02) {
        priceWarning = "The live quote and the latest candle differ by more than 2%. Check /api/price-check before trusting this prediction.";
      }
    } catch (_) { priceWarning = "Live quote was unavailable, so the latest candle close is shown instead."; }
  }

  // The bot's Kalshi information, read BEFORE the direction is decided (BTC/USD only, see kalshi-context.js).
  const kxFeatures = await kctx.collect(deps, symbol, price);

  // ---- 1) DIRECTION FIRST, from the model (plus what learned-memory.js has learned from real results) ----
  const p0 = clampP(base.probUp(cached.model, snap.x));
  const shrink = liveShrink(symbol, interval);
  const votesByName = {};
  EXPERTS.forEach((name, e) => { votesByName[name] = snap.found[e].v; });
  votesByName["Higher-timeframe bias"] = snap.hb;
  const ms = await msPromise;
  const ex = await exPromise;
  const calibrator = flags.on("CALIBRATION") ? upgrades.calibratorFor(log, symbol, interval, cached) : null;
  const gbmP = cached.gbm && cached.gbmWeight > 0 ? gbmLib.prob(cached.gbm, snap.x) : null;
  const z0 = Math.log(p0 / (1 - p0));

  // The whole pipeline as a function, so the same prediction can be recomputed with any upgrade switched off (A/B tracking).
  const pipe = off => {
    const isOn = f => flags.on(f) && !off.has(f);
    let z = z0;
    if (isOn("MTGUARD")) z += upgrades.strategyAdjust(cached.model, cached.stratMult, snap.x, BASE_N); // weights of unproven strategies reduced
    if (isOn("GBM") && gbmP != null) z = (1 - cached.gbmWeight) * z + cached.gbmWeight * Math.log(clampP(gbmP) / (1 - clampP(gbmP)));
    if (isOn("WALKFORWARD")) z *= cached.valFactor;                       // confidence factor from walk-forward validation
    const zShrunk = z * shrink.s;                                          // live results trail the model: shrink confidence
    const learnedDir = memory.directionAdjust(symbol, interval, zShrunk, votesByName, blend.apply(zShrunk, ms).log); // identical until real results exist
    const kx = kctx.apply(interval, learnedDir.z, kxFeatures);       // changes nothing until it has proven it helps
    const zf = kx.z, up = zf >= 0, pModel = sigm(zf);
    // ---- 2) THEN the market state, event / order-flow / derivatives trims: confidence only. Never change `up`. ----
    const mixed = blend.apply(zf, ms);
    const tr = upgrades.trims(ex, up, off);
    const pT = tr.factor < 1 ? sigm(upgrades.logit(mixed.p) * tr.factor) : mixed.p;
    const confRaw = Math.max(pT, 1 - pT);
    // ---- 3) LAST: calibration from real results ("60% confident" should mean 60% right). Cannot flip the call. ----
    const calInfo = isOn("CALIBRATION") && calibrator ? calibration.apply(calibrator, confRaw) : null;
    const conf = calInfo ? calInfo.c : confRaw;
    return { zShrunk, learnedDir, kx, up, pModel, mixed, tr, confRaw, conf, calInfo, p: up ? conf : 1 - conf };
  };
  const main = pipe(new Set());
  const abMap = {};
  const tryOff = (name, relevant) => {
    if (!relevant || !flags.on(name)) return;
    const alt = pipe(new Set([name]));
    if (Math.abs(alt.p - main.p) > 1e-6) abMap[name] = +alt.p.toFixed(4);
  };
  tryOff("GBM", gbmP != null);
  tryOff("MTGUARD", cached.stratMult.some(m => m !== 1));
  tryOff("WALKFORWARD", cached.valFactor !== 1);
  tryOff("CALIBRATION", Boolean(calibrator));
  tryOff("EVENTS", Boolean(ex.events));
  tryOff("ORDERFLOW", Boolean(ex.orderflow && ex.orderflow.available));
  tryOff("DERIVATIVES", Boolean(ex.derivs && ex.derivs.available));

  const up = main.up, pModel = main.pModel, mixed = main.mixed, p = main.p, confidence = main.conf;
  const rev = upgrades.extendReversal(blend.reversal(ms, {
    up, confidence: Math.max(pModel, 1 - pModel), votes: snap.found.map(f => f.v), htf: snap.hb
  }, memory.reversalParams()), ex, up);
  kctx.applyReversal(interval, rev, kxFeatures, up);     // changes nothing until it has proven it helps
  // Where this market most likely turns back: from the same fresh candles, after the direction is decided. Never throws.
  let rp = null;
  if (flags.on("REVERSALPRICE")) {     // automatic and auto-trade picks too, not only your taps
    const lrn = revprice.learnFrom(log, symbol, interval);
    const volCandles = await volPromise;
    try { rp = revprice.compute({ candles: mk.closed, price, up, symbol, htf: mk.htf, htfName: HTF[interval], learn: lrn, volCandles }); } catch (e) { rp = { available: false, reason: "Could not be worked out: " + e.message }; }
    if (rp && rp.available) {
      // Order book at the candidate levels (crypto), exact counts on the market's candles, expected end price. Never throws.
      try {
        if (rp.candidates && rp.candidates.length) {
          const d = await within(3000, orderflow.depthAt(symbol, rp.candidates.slice(0, 4).map(c => ({ price: c.price, type: c.type })), price));
          if (d) revprice.rerank(rp, d);
        }
      } catch (_) {}
      let c1 = null;
      if (!opts.auto) try { c1 = await deps.getCandles(symbol, "1min", 1500, 30e3).catch(() => deps.getCandles(symbol, "1min", 1000, 30e3)); } catch (_) {}
      rp.hits = revprice.reversalHitsFor(log, symbol, interval);
      if (!opts.auto) try { rp.recentMarket = revprice.recent({ tf: mk.closed, c1, rp }); } catch (_) { rp.recentMarket = { available: false, reason: "Could not be counted right now." }; }
      try {
        rp.expectedEnd = revprice.endPrice({ candles: mk.closed, price, up, conf: confidence, scale: lrn.moveScale });
        rp.expectedEnd.scoreboardCheck = revprice.verdictFor(log, symbol, interval);
        rp.expectedEnd.hits = revprice.hitsFor(log, symbol, interval);
      } catch (_) { rp.expectedEnd = { available: false, reason: "Could not be worked out right now." }; }
      try { revprice.applyShift(rp, log, symbol, interval); } catch (_) {} // learned from how far off earlier prices were
    }
    if (rev.info) rev.info.priceLevels = rp;
  }

  // Plain-language reasons: active strategy readings first, then the strongest model drivers.
  const active = snap.found.map((f, e) => ({ name: EXPERTS[e], v: f.v, why: f.why })).filter(f => f.v);
  const aligned = f => (f.v > 0) === up;
  const lines = active.sort((a, b) => (aligned(b) ? 1 : 0) - (aligned(a) ? 1 : 0))
    .slice(0, 4).map(f => f.why + (aligned(f) ? "" : " (against the call)"));
  const htfName = HTF[interval];
  if (htfName) lines.push(`Higher-timeframe (${htfName}) trend: ${snap.hb > 0 ? "bullish" : snap.hb < 0 ? "bearish" : "neutral"}${snap.hb !== 0 && (snap.hb > 0) !== up ? " (against the call)" : ""}`);
  const drivers = snap.x.map((v, j) => ({ name: FEATURE_NAMES[j], c: cached.model.w[j] * (v - cached.model.mean[j]) / cached.model.std[j] }))
    .sort((a, b) => Math.abs(b.c) - Math.abs(a.c)).slice(0, 2)
    .map(d => `${d.name} leans ${d.c >= 0 ? "UP" : "DOWN"}${(d.c >= 0) === up ? "" : " (against the call)"}`);

  const upLines = [];
  if (flags.on("GBM") && gbmP != null) upLines.push(`Gradient-boosted trees lean ${gbmP >= 0.5 ? "UP" : "DOWN"} (${(Math.max(gbmP, 1 - gbmP) * 100).toFixed(1)}%)${(gbmP >= 0.5) === up ? ", agreeing with the call" : ", against the call"}. They are blended in at ${Math.round(cached.gbmWeight * 100)}% weight because they beat the plain model on unseen data.`);
  if (flags.on("WALKFORWARD") && cached.valFactor < 1 && cached.evalResult.upgrades) upLines.push("Walk-forward check: " + cached.evalResult.upgrades.valReason);
  if (main.calInfo && main.calInfo.adjusted && Math.abs(main.calInfo.c - main.calInfo.raw) >= 0.005) {
    const cal = calibration.describe(calibrator);
    upLines.push(`Calibration: raw confidence ${(main.calInfo.raw * 100).toFixed(1)}% became ${(main.calInfo.c * 100).toFixed(1)}%, because in real results calls this confident were right about ${(main.calInfo.target * 100).toFixed(1)}% of the time (${cal.liveResultsThisMarket} live and ${cal.heldOutTestCalls} held-out results, applied at ${cal.strengthPct}% strength).`);
  }

  const strategies = EXPERTS.map((name, e) => ({
    name, signal: snap.found[e].v > 0 ? "UP" : snap.found[e].v < 0 ? "DOWN" : "none",
    why: snap.found[e].why || null, weight: +cached.model.w[BASE_N + e].toFixed(3)
  })).concat([{
    name: "Higher-timeframe bias", signal: snap.hb > 0 ? "UP" : snap.hb < 0 ? "DOWN" : "none",
    why: htfName ? `${htfName} trend` : "not available", weight: +cached.model.w[BASE_N + 8].toFixed(3)
  }]);

  const ev = cached.evalResult;
  const upgradesInfo = {
    features: Object.fromEntries(flags.status().map(f => [f.feature, f.on])),
    calibration: main.calInfo ? { rawConfidencePct: +(main.calInfo.raw * 100).toFixed(1), calibratedConfidencePct: +(main.calInfo.c * 100).toFixed(1), strengthPct: Math.round(main.calInfo.lambda * 100) } : { applied: false, note: "Not enough real results yet, or switched off." },
    gbm: gbmP != null ? { leans: gbmP >= 0.5 ? "UP" : "DOWN", confidencePct: +(Math.max(gbmP, 1 - gbmP) * 100).toFixed(1), weightPct: Math.round(cached.gbmWeight * 100) } : { used: false, detail: ev && ev.upgrades ? ev.upgrades.gbm : null },
    validation: ev && ev.upgrades ? { testedMarkets: ev.upgrades.testedMarkets, adjustedZ: ev.upgrades.adjustedZ, confidenceFactor: flags.on("WALKFORWARD") ? cached.valFactor : 1, walkForward: ev.upgrades.walkForward && ev.upgrades.walkForward.ok ? { pooledAccuracyPct: ev.upgrades.walkForward.pooled.accuracyPct, windowsAbove50: `${ev.upgrades.walkForward.foldsAbove50}/${ev.upgrades.walkForward.nFolds}` } : null } : null,
    events: ex.events ? { available: ex.events.available, flagged: ex.events.flagged, next: ex.events.next || null, confidenceFactor: ex.events.factor } : null,
    orderFlow: stripInternal(ex.orderflow), derivatives: stripInternal(ex.derivs),
    confidenceTrims: main.tr.parts, abComparedFeatures: Object.keys(abMap)
  };

  return {
    stale: false, up, p, p0, zBase: main.zShrunk, confidence, confRaw: main.confRaw, price, priceSource, priceFetchedAt, priceWarning, last: mk.last,
    reasons: lines.concat(drivers, mixed.lines, main.tr.lines, upLines), strategies, shrink, evalResult: ev, trainSamples: cached.samples,
    trainedAt: new Date(cached.at).toISOString(), htfInterval: htfName || null, htfBias: snap.hb,
    marketState: mixed.info, msLog: mixed.log, learnedDir: main.learnedDir,
    kalshiInput: main.kx.info, kxLog: kxFeatures ? { f: kxFeatures, base: +main.learnedDir.z.toFixed(4) } : null, rev, rp,
    ab: abMap, exLog: upgrades.compactExtras(ex), calLog: main.calInfo ? { raw: +main.calInfo.raw.toFixed(4), to: +main.calInfo.c.toFixed(4) } : null, upgradesInfo
  };
}

// Shared by both buttons: the grade, and logging the prediction to the live scoreboard (once per minute per market).
function gradeOf(r) {
  const ev = r.evalResult;
  const confidentOk = ev && ev.ok && ev.confidentCalls.edgeDemonstrated && r.confidence >= 0.55;
  return ev && ev.ok && ev.edgeDemonstrated ? "EDGE DEMONSTRATED"
    : confidentOk ? "CONFIDENT CALL (edge shown on unseen data)" : "LEAN ONLY (no demonstrated edge)";
}
function recordPrediction(r, symbol, interval, now, direction, grade) {
  const resolvesAt = now + IV_MS[interval];
  const recent = log.find(p => p.symbol === symbol && p.interval === interval && now - p.askedAt < 60e3);
  if (!recent) {
    log.push({
      id: now, symbol, interval, direction, pUp: +r.p.toFixed(4), confidence: +r.confidence.toFixed(4), grade,
      confRaw: +r.confRaw.toFixed(4),       // confidence before calibration: what calibration.js learns from
      price: r.price, askedAt: now, resolvesAt,
      strategies: r.strategies.map(s => ({ name: s.name, vote: s.signal === "UP" ? 1 : s.signal === "DOWN" ? -1 : 0 })),
      zBase: +r.zBase.toFixed(4),           // the model's log-odds before the market state: what learned-memory.js learns from
      ms: r.msLog,
      kx: r.kxLog,                          // Kalshi information read before the call (kalshi-context.js)
      rv: r.rev.log,                        // the reversal chance and its inputs, so it can be checked and re-learned
      ab: r.ab,                             // the same prediction recomputed with each upgrade switched off (see ab.js)
      ex: r.exLog, cal: r.calLog,
      pe: r.rp && r.rp.expectedEnd && r.rp.expectedEnd.available ? { price: r.rp.expectedEnd.expectedPrice, raw: r.rp.expectedEnd.rawPrice, movePct: +((r.up ? 1 : -1) * r.rp.expectedEnd.expectedMovePct).toFixed(5), lo: Math.min(...r.rp.expectedEnd.range), hi: Math.max(...r.rp.expectedEnd.range) } : null,
      rp: r.rp && r.rp.mostLikelyReversalPrice ? {      // the named reversal price, so the scoreboard can check it later
        price: r.rp.mostLikelyReversalPrice.price, raw: r.rp.mostLikelyReversalPrice.rawPrice, lo: r.rp.mostLikelyReversalPrice.zone[0], hi: r.rp.mostLikelyReversalPrice.zone[1],
        reachPct: r.rp.mostLikelyReversalPrice.chanceItReachesThisPct, ratePct: r.rp.mostLikelyReversalPrice.chanceItTurnsHerePct,
        fail: r.rp.ifTheCallFails ? r.rp.ifTheCallFails.middleHalfRange : null
      } : null
    });
    saveLog();
  }
  return { resolvesAt, logged: !recent };
}

// Kalshi BTC 15-min reading at the moment of a BTC/USD prediction (see kalshi-flips.js). Never blocks a prediction:
// if Kalshi is slow or down, the prediction comes back with kalshi.error instead.
async function kalshiFor(symbol) {
  if (symbol !== "BTC/USD") return undefined;
  try {
    return await Promise.race([
      require("./kalshi-flips").snapshot(),
      new Promise((_, rej) => setTimeout(() => rej(new Error("Kalshi did not answer in time.")), 6000))
    ]);
  } catch (e) { return { error: e.message || "Kalshi unavailable." }; }
}

// Kalshi learning (see kalshi-learn.js): remembers this prediction, grades it when the Kalshi round settles and learns
// from it. For BTC/USD during a Kalshi round, the shown call is the learned call ONLY once it has proven better than the
// model on real Kalshi results; otherwise the model's call is shown unchanged. The model, its scoreboard log and its
// existing learning always keep the model's own call.
// The same rules behind "Analyze market" and "Scan all timeframes" (engine.js), run on real candles for each timeframe
// at the moment of a Kalshi prediction, so those readings are part of what it learns from.
async function analyzerReadings(deps, symbol) {
  const { analyze } = require("./engine");
  const one = async tf => {
    try {
      const res = analyze(await deps.getCandles(symbol, tf), { interval: tf });
      if (!res.ok || res.stale) return [tf, null];
      return [tf, { direction: res.direction, vote: res.direction === "BUY" ? 1 : res.direction === "SELL" ? -1 : 0 }];
    } catch (_) { return [tf, null]; }
  };
  const got = await Promise.all(["1min", "5min", "15min", "30min", "1h"].map(async tf => (await within(5000, one(tf))) || [tf, null]));
  return Object.fromEntries(got);
}

async function kalshiLearnFor(kalshi, r, interval, direction, now, deps, symbol, auto, trader, lab) {
  const fallback = { direction, confidencePct: +(r.confidence * 100).toFixed(1), decidedBy: "model" };
  if (!kalshi || !kalshi.live) return fallback;
  kalshi.mainInput = r.kalshiInput || null;
  r.study = watchSummary(now);
  r.studyRound = watchSummary(now, 17);   // the whole round before, the wait, and now
  try {
    const kl = require("./kalshi-learn");
    await Promise.race([kl.resolveDue(), new Promise(res => setTimeout(res, 3000))]);
    // Kalshi target call: chance BTC finishes above Kalshi's target (distance, time left, real 1-minute volatility).
    // Closer to what Kalshi settles on: the three-exchange average; else the bot's live quote; else no call.
    const comp = await require("./crypto-feeds").getCompositePrice({ symbol }).catch(() => null);
    // plus the steady gap to Kalshi's settlement number, only once that has proven to make the price closer
    const offset = kl.offsetFor(comp ? comp.price : r.price);
    const kPrice = +((comp ? comp.price : r.price) + (comp ? offset : 0)).toFixed(2);
    const tc = !comp && !/^Live quote/.test(r.priceSource || "")
      ? { available: false, reason: "No live BTC price right now, so no Kalshi call or all-in verdict this time." }
      : await Promise.race([kl.targetCall({ deps, symbol, price: kPrice, L: kalshi.live, now, priceFrom: comp ? comp.sources : null, offset: comp ? offset : 0 }), new Promise(res => setTimeout(() => res({ available: false, reason: "Volatility read timed out." }), 4000))]);
    kalshi.targetCall = tc;
    r.analyzers = await analyzerReadings(deps, symbol);
    kalshi.analyzers = r.analyzers;
    // History pattern model for the all-in verdict (kalshi-brain.js): trained on real past 15-min BTC windows.
    const L = kalshi.live, mLeft = L.closeTime ? (Date.parse(L.closeTime) - now) / 60e3 : null;
    // Expected price at the END OF THIS ROUND, for the learners: the same expected move, sized to the time left (price
    // moves grow with the square root of time). The expected price shown on screen stays as it was.
    const end = r.rp && r.rp.expectedEnd;
    r.roundEnd = end && end.available && mLeft > 0 ? +(r.price + (end.expectedPrice - r.price) * Math.sqrt(mLeft * 60e3 / IV_MS[interval])).toFixed(2) : null;
    const brain = L.target != null && mLeft > 0
      ? await Promise.race([require("./kalshi-brain").evaluate({ deps, price: kPrice, target: Number(L.target), minutesLeft: mLeft }), new Promise(res => setTimeout(() => res({ available: false, reason: "History model is still loading." }), 9000))])
      : { available: false, reason: "No Kalshi target this round." };
    const d = kl.decide({ r, interval, direction, now, kalshi, tc, brain });
    kalshi.call = d.kalshiCall || null;
    kalshi.allIn = d.allIn || null;   // all-in verdict vs Kalshi's target (see kalshi-learn.js); changes no other call
    const rec = kl.record({ r, interval, direction, now, kalshi, finalDirection: d.direction, decidedBy: d.decidedBy, tc, kalshiCall: d.kalshiCall, allIn: d.allIn, allInLayers: d.allInLayers, auto, trader, lab });
    kalshi.learning = await Promise.race([kl.forPrediction(rec, d), new Promise(res => setTimeout(() => res(undefined), 4000))]);
    return d;
  } catch (_) { return fallback; }
}

// Makes a Kalshi call by itself at 10, 5 and 2 minutes left in every round, so it learns without anyone tapping. These
// go only into the Kalshi records (marked "auto"), never onto the bot's own scoreboard. KALSHI_AUTO=off stops it.
// It also reads the price every few seconds in each round's final minute (for the last-minute math).
// Works only while the server is awake.
// Once every 15-minute round the bot also studies the main BTC call with that moment's volatility, volume and market
// state: 15 minutes later it is checked against the real price and learned. Kept apart from the scoreboard and History.
const study = [];
async function studyDue(deps) {
  const due = study.filter(p => !p.outcome && Date.now() >= p.resolvesAt + 120e3);
  if (!due.length) return;
  const c = await deps.getCandles("BTC/USD", "1min", 1000, 60e3);
  for (const p of due) {
    const ex = c.find(x => x.t >= p.resolvesAt - 30e3);
    if (!ex) continue;
    if (ex.t - p.resolvesAt > 5 * 60e3 || ex.o === p.price) p.outcome = "VOID";
    else p.outcome = (p.direction === "UP") === (ex.o > p.price) ? "WIN" : "LOSS";
  }
  memory.learnResolved(study);
  for (let i = study.length - 1; i >= 0; i--) if (study[i].outcome) study.splice(i, 1);
}
function studyAdd(r, now) {
  study.push({ id: "study-" + now, symbol: "BTC/USD", interval: "15min", direction: r.up ? "UP" : "DOWN", pUp: +r.p.toFixed(4),
    price: r.price, resolvesAt: now + IV_MS["15min"], zBase: +r.zBase.toFixed(4), ms: r.msLog,
    strategies: r.strategies.map(s => ({ name: s.name, vote: s.signal === "UP" ? 1 : s.signal === "DOWN" ? -1 : 0 })) });
  if (study.length > 50) study.shift();
}

// Watching the market while waiting: a real reading of BTC price, volatility, volume and market state every 45
// seconds. When a Kalshi call is made it is told how those CHANGED over the last few minutes, and the learner finds
// out from real results what that is worth (kalshi-learn.js; the weights start at 0).
const watched = [];
let watching = false, readFailed = false, lastRead = 0;
async function watchMarket(now = Date.now()) {
  if (watching) return;
  watching = true;
  try {
    const [c, ms] = await Promise.all([require("./crypto-feeds").getCompositePrice({ symbol: "BTC/USD" }).catch(() => null), blend.fetchSafe("BTC/USD", "15min")]);
    readFailed = !c;
    if (!c) return;
    lastRead = Date.now();
    watched.push({ at: now, price: c.price, meter: ms ? ms.meter : null, volume: ms && ms.volume ? ms.volume.percentile : null });
    while (watched.length && now - watched[0].at > 20 * 60e3) watched.shift();
  } finally { watching = false; }
}
// The last real market reading, for the app's "studying" sign.
function studyStatus() {
  const x = readFailed || Date.now() - lastRead > 10e3 ? null : watched[watched.length - 1];   // failed or stopped: not studying, show nothing
  return x ? { at: lastRead, price: x.price, volatility: x.meter, volume: x.volume } : null;
}
// The reading closest to a moment (within 90 seconds), for reviewing a trade.
function watchedAt(at) {
  const best = watched.reduce((a, x) => (!a || Math.abs(x.at - at) < Math.abs(a.at - at) ? x : a), null);
  return best && Math.abs(best.at - at) <= 90e3 ? { price: best.price, meter: best.meter, volume: best.volume } : null;
}
// Changes over the last 7 minutes, each scaled to -1..1. null until there are 3 minutes of real readings.
function watchSummary(now = Date.now(), minutes = 7) {
  const w = watched.filter(x => now - x.at <= minutes * 60e3);
  if (w.length < 4) return null;
  const a = w[0], z = w[w.length - 1];
  if (z.at - a.at < 3 * 60e3 || now - z.at > 2 * 60e3) return null;
  const cut = v => Math.max(-1, Math.min(1, v));
  const change = (k, by) => (Number.isFinite(a[k]) && Number.isFinite(z[k]) ? +cut((z[k] - a[k]) / by).toFixed(3) : null);
  return { drift: +cut((z.price / a.price - 1) / 0.002).toFixed(3), volatilityShift: change("meter", 30), volumeShift: change("volume", 50), readings: w.length };
}

function startAutoKalshi(deps) {
  if (String(process.env.KALSHI_AUTO || "").toLowerCase() === "off") return;
  const done = new Set();
  let busy = false;
  const tick = async () => {
    try {
      const L = require("./kalshi-flips").current();
      if (!L || !L.closeTime) return;
      const left = (Date.parse(L.closeTime) - Date.now()) / 60e3;
      if (left > 0 && left <= 1.1) {
        const c = await require("./crypto-feeds").getCompositePrice({ symbol: "BTC/USD" });
        if (c) require("./kalshi-learn").addTick(L.closeTime, c.price, Date.now(), L.ticker);
      }
      studyDue(deps).catch(() => {});
      const at = [10, 5, 2].find(t => left <= t && left > t - 1);
      if (!at || busy || done.has(L.ticker + at)) return;
      busy = true; done.add(L.ticker + at);
      if (done.size > 300) done.clear();
      try {
        const r = await predictLive(deps, "BTC/USD", "15min", { auto: true });
        if (!r.stale) {
          if (at === 10) studyAdd(r, Date.now());
          const kalshi = await kalshiFor("BTC/USD");
          await kalshiLearnFor(kalshi, r, "15min", r.up ? "UP" : "DOWN", Date.now(), deps, "BTC/USD", true);
        }
      } finally { busy = false; }
    } catch (e) { console.warn("[kalshi-auto]", e.message); }
  };
  const timer = setInterval(tick, 5000);
  if (timer.unref) timer.unref();
}

// deps: { apiKey, getCandles, normalizeSymbol, normalizeInterval } (same object you give registerPredict)
function registerLearner(app, deps) {
  loadRemoteLog();
  startAutoKalshi(deps);
  const first = setTimeout(() => watchMarket().catch(() => {}), 5e3);   // first reading right after start
  if (first.unref) first.unref();
  // Then again 3 seconds after each reading ends, without a break.
  const study = () => watchMarket().catch(() => {}).then(() => { const next = setTimeout(study, 3e3); if (next.unref) next.unref(); });
  const watcher = setTimeout(study, 8e3);
  if (watcher.unref) watcher.unref();
  // Auto-trading (kalshi-autotrade.js): off until Start is pressed. Its calls are recorded and learned from like the automatic ones.
  require("./kalshi-autotrade").register(app, { look: watchedAt, studied: studyStatus, makeCall: async () => {
    const r = await predictLive(deps, "BTC/USD", "15min", { auto: true });
    if (r.stale) return null;
    const kalshi = await kalshiFor("BTC/USD");
    await kalshiLearnFor(kalshi, r, "15min", r.up ? "UP" : "DOWN", Date.now(), deps, "BTC/USD", true, true);
    const c = kalshi && kalshi.call;
    return c && kalshi.live ? { ticker: kalshi.live.ticker, direction: c.direction, chancePct: c.chancePct } : null;
  } });
  // Paper test lab (in kalshi-learn.js): pretend bets at real Kalshi prices, with auto trading on or off.
  require("./kalshi-learn").labStart({
    market: require("./kalshi-autotrade").liveRound,
    exits: require("./kalshi-autotrade").exits,
    call: async () => {
      const r = await predictLive(deps, "BTC/USD", "15min", { auto: true });
      if (r.stale) return null;
      const kalshi = await kalshiFor("BTC/USD");
      await kalshiLearnFor(kalshi, r, "15min", r.up ? "UP" : "DOWN", Date.now(), deps, "BTC/USD", true, false, true);   // saved and graded as a test lab pick
      const c = kalshi && kalshi.call;
      return c && kalshi.live ? { ticker: kalshi.live.ticker, direction: c.direction, chancePct: c.chancePct } : null;
    }
  });
  // Grades and learns from finished predictions every minute by itself, with the app closed and auto trading off.
  const grader = setInterval(() => { if (deps.apiKey) resolveDue(deps).catch(() => {}); }, 60e3);
  if (grader.unref) grader.unref();
  memory.init();
  kctx.init();
  upgrades.init();
  const guard = (req, res) => {
    if (!deps.apiKey) { res.status(503).json({ error: "Market data key is not configured on the server." }); return null; }
    const sym = deps.normalizeSymbol(req.query.symbol || req.query.asset);
    if (sym.error) { res.status(422).json({ error: sym.error }); return null; }
    return sym.symbol;
  };
  // Upgrade endpoints: /api/upgrades, /api/events, /api/orderflow, /api/derivatives, /api/calibration (see upgrades-api.js).
  require("./upgrades-api").register(app, deps, { getLog: () => log, modelCache, guard });

  // Example: /api/predict?symbol=EUR/USD&interval=5min
  app.get("/api/predict", async (req, res) => {
    try {
      const symbol = guard(req, res); if (!symbol) return;
      const interval = deps.normalizeInterval(req.query.interval || req.query.timeframe);
      if (!interval) return res.status(422).json({ error: "That timeframe is not supported yet. Use 1, 5, 15, 30, 45 minutes, 1 hour or 4 hours." });

      await resolveDue(deps); // learn from every prediction whose time is up before making the next one
      const r = await predictLive(deps, symbol, interval);
      if (r.stale) {
        return res.status(200).json({ symbol, interval, direction: "NO DATA", error: "Latest candle is stale - the market looks closed, so no prediction was made.", dataTimestamp: r.dataTimestamp });
      }

      const now = Date.now();
      const direction = r.up ? "UP" : "DOWN";
      const ev = r.evalResult;
      const grade = gradeOf(r);
      const rec = recordPrediction(r, symbol, interval, now, direction, grade);
      const kalshi = await kalshiFor(symbol);
      const fin = await kalshiLearnFor(kalshi, r, interval, direction, now, deps, symbol);

      res.json({
        symbol, interval, direction: fin.direction,
        modelDirection: direction, decidedBy: fin.decidedBy, modelConfidencePct: +(r.confidence * 100).toFixed(1),
        call: `Price will be ${fin.direction === "UP" ? "ABOVE" : "BELOW"} ${r.price} at ${new Date(rec.resolvesAt).toISOString()}`,
        probabilityUpPct: +(r.p * 100).toFixed(1),
        confidencePct: fin.confidencePct,
        grade,
        currentPrice: r.price,
        priceSource: r.priceSource,
        priceFetchedAt: new Date(r.priceFetchedAt).toISOString(),
        priceWarning: r.priceWarning,
        kalshi,
        askedAt: new Date(now).toISOString(),
        resolvesAt: new Date(rec.resolvesAt).toISOString(),
        dataTimestamp: new Date(r.last.t).toISOString(),
        reasons: r.reasons,
        strategies: r.strategies,
        marketState: r.marketState,
        reversal: r.rev.info,
        upgrades: r.upgradesInfo,
        higherTimeframe: { interval: r.htfInterval, bias: r.htfBias > 0 ? "bullish" : r.htfBias < 0 ? "bearish" : "neutral" },
        learning: {
          modelTrainedAt: r.trainedAt, trainingCandles: r.trainSamples,
          liveResultsUsed: r.shrink.n,
          confidenceAdjustedByLiveResults: r.shrink.s < 1,
          liveAdjustmentFactor: +r.shrink.s.toFixed(2),
          learnedMemory: { resultsLearnedFromForThisMarket: r.learnedDir.n, correctionApplied: r.learnedDir.adj, phasedInAtPct: Math.round(r.learnedDir.ramp * 100) }
        },
        verdict: verdictText(ev),
        modelTest: ev,
        logged: rec.logged,
        note: "Built from this pair's real candles: strategy detectors + indicators, learned weights, tested on unseen data above. The live scoreboard (/api/predictions) is the final judge."
      });
    } catch (err) {
      res.status(502).json({ error: err.message || "Prediction error." });
    }
  });

  // "Predict direction + reversal chance": the SAME direction call as /api/predict (decided first, untouched), then the
  // direction's accuracy and the chance price ends on the other side of the entry price. Logged to the scoreboard too.
  // Example: /api/predict-reversal?symbol=BTC/USD&interval=5min
  app.get("/api/predict-reversal", async (req, res) => {
    try {
      const symbol = guard(req, res); if (!symbol) return;
      const interval = deps.normalizeInterval(req.query.interval || req.query.timeframe);
      if (!interval) return res.status(422).json({ error: "That timeframe is not supported yet. Use 1, 5, 15, 30, 45 minutes, 1 hour or 4 hours." });

      await resolveDue(deps);
      const r = await predictLive(deps, symbol, interval);
      if (r.stale) {
        return res.status(200).json({ symbol, interval, direction: "NO DATA", error: "Latest candle is stale - the market looks closed, so no prediction was made.", dataTimestamp: r.dataTimestamp });
      }

      const now = Date.now();
      const direction = r.up ? "UP" : "DOWN";
      const ev = r.evalResult;
      const grade = gradeOf(r);
      const rec = recordPrediction(r, symbol, interval, now, direction, grade);
      const kalshi = await kalshiFor(symbol);
      const fin = await kalshiLearnFor(kalshi, r, interval, direction, now, deps, symbol);

      const mine = tally(log.filter(p => p.symbol === symbol && p.interval === interval));
      const band = ev && ev.ok ? ev.byConfidence.find(b => {
        const lo = parseFloat(b.band), c = r.confidence * 100;
        return c >= lo && (b.band.endsWith("+") || c < lo + 5);
      }) : null;
      const directionAccuracy = {
        modelAccuracyOnUnseenCandlesPct: ev && ev.ok ? ev.unseenAccuracyPct : null,
        unseenCandles: ev && ev.ok ? ev.unseenSamples : 0,
        ci95: ev && ev.ok ? ev.ci95 : null,
        accuracyAtThisConfidencePct: band && band.n ? band.accuracyPct : null,
        callsAtThisConfidence: band ? band.n : 0,
        liveResolvedPredictions: mine.resolved, liveHitRatePct: mine.hitRatePct, liveCi95: mine.ci95,
        edgeDemonstrated: Boolean(ev && ev.ok && ev.edgeDemonstrated),
        meaning: "How often this direction call has really been right: on candles the model never saw, and in live predictions for this pair and timeframe. 50% is a coin flip."
      };

      res.json({
        symbol, interval, direction: fin.direction,
        modelDirection: direction, decidedBy: fin.decidedBy, modelConfidencePct: +(r.confidence * 100).toFixed(1),
        call: `Price will be ${fin.direction === "UP" ? "ABOVE" : "BELOW"} ${r.price} at ${new Date(rec.resolvesAt).toISOString()}`,
        confidencePct: fin.confidencePct,
        grade,
        directionAccuracy,
        reversal: r.rev.info,
        currentPrice: r.price,
        priceSource: r.priceSource,
        priceFetchedAt: new Date(r.priceFetchedAt).toISOString(),
        priceWarning: r.priceWarning,
        kalshi,
        askedAt: new Date(now).toISOString(),
        resolvesAt: new Date(rec.resolvesAt).toISOString(),
        dataTimestamp: new Date(r.last.t).toISOString(),
        reasons: r.reasons,
        strategies: r.strategies,
        marketState: r.marketState,
        upgrades: r.upgradesInfo,
        higherTimeframe: { interval: r.htfInterval, bias: r.htfBias > 0 ? "bullish" : r.htfBias < 0 ? "bearish" : "neutral" },
        learning: {
          liveResultsUsed: r.shrink.n, liveAdjustmentFactor: +r.shrink.s.toFixed(2),
          learnedMemory: { resultsLearnedFromForThisMarket: r.learnedDir.n, correctionApplied: r.learnedDir.adj, phasedInAtPct: Math.round(r.learnedDir.ramp * 100) }
        },
        verdict: verdictText(ev),
        logged: rec.logged,
        note: "The direction is decided first, exactly like the Predict price direction button, and nothing after it can change it. The reversal chance is added on top and checked against real results on /api/predictions."
      });
    } catch (err) {
      res.status(502).json({ error: err.message || "Prediction error." });
    }
  });

  // Live scoreboard: every logged prediction checked against the real price at expiry.
  app.get("/api/predictions", async (req, res) => {
    try {
      if (deps.apiKey) await resolveDue(deps, true);
      res.json({
        scoreboard: scoreboard(), recent: log.slice(-30).reverse(),
        strategyLiveResults: liveStrategyStats(log),
        marketStateBlend: blend.check(log),
        learnedMemory: memory.status(),
        costAware: outcomes.summary(log),
        abTest: ab.report(log),
        reversalPrice: revprice.summary(log),
        note: "Hit rate needs at least ~100 resolved predictions before it means much. Predictions are kept on the server's disk (or in Upstash if you set it up), and free hosts can wipe the disk on restart."
      });
    } catch (err) {
      res.status(502).json({ error: err.message || "Scoreboard error." });
    }
  });

  // What it has learned. Without a pair: overview. With a pair: full report.
  // Example: /api/learning?symbol=EUR/USD&interval=5min
  app.get("/api/learning", async (req, res) => {
    try {
      if (!req.query.symbol && !req.query.asset) {
        return res.json({
          trainedMarkets: [...modelCache.entries()].map(([key, v]) => ({
            market: key, trainedAt: new Date(v.at).toISOString(), trainingCandles: v.samples,
            unseenAccuracyPct: v.evalResult.ok ? v.evalResult.unseenAccuracyPct : null,
            edgeDemonstrated: v.evalResult.ok ? v.evalResult.edgeDemonstrated : false
          })),
          liveScoreboard: scoreboard(),
          learnedMemory: memory.status(),
          strategiesKnown: STAT_NAMES.concat(["Hour-of-day (session) bias", "13 indicator features: momentum, EMAs, RSI, MACD, stochastic, Bollinger, ADX, candle shape"]),
          tip: "Add ?symbol=EUR/USD&interval=5min for the full report on one market."
        });
      }
      const symbol = guard(req, res); if (!symbol) return;
      const interval = deps.normalizeInterval(req.query.interval || req.query.timeframe);
      if (!interval) return res.status(422).json({ error: "That timeframe is not supported yet." });
      await resolveDue(deps);
      const mk = await loadMarket(deps, symbol, interval);
      const cached = modelFor(symbol, interval, mk);
      const ev = cached.evalResult;
      const mine = log.filter(p => p.symbol === symbol && p.interval === interval);
      const live = liveShrink(symbol, interval);
      const weights = FEATURE_NAMES.map((name, j) => ({ name, weight: +cached.model.w[j].toFixed(3) }))
        .sort((a, b) => Math.abs(b.weight) - Math.abs(a.weight));
      res.json({
        symbol, interval,
        trainedAt: new Date(cached.at).toISOString(), trainingCandles: cached.samples, trainingWindow: cached.window,
        higherTimeframe: HTF[interval] && cached.htfUsed ? HTF[interval] : "not available",
        verdict: verdictText(ev),
        modelTest: ev,
        strongestInfluences: weights.slice(0, 8),
        liveFeedback: {
          resolvedPredictions: live.n, liveHitRatePct: live.liveHitRatePct ?? null, averageConfidencePct: live.avgConfidencePct ?? null,
          confidenceAdjustmentFactor: +live.s.toFixed(2),
          meaning: "1 = live results match the model's confidence. Below 1 = live results trailed it, so confidence is being reduced automatically."
        },
        liveScoreboardForThisMarket: tally(mine),
        strategyLiveResults: liveStrategyStats(mine),
        learnedMemory: memory.report(symbol, interval),
        calibration: calibration.describe(upgrades.calibratorFor(log, symbol, interval, cached)),
        honesty: "Each strategy's hit rate is shown on the learning window, the unseen window and live results. A strategy whose 95% range includes 50% has not been shown to work here."
      });
    } catch (err) {
      res.status(502).json({ error: err.message || "Learning report error." });
    }
  });
}

module.exports = { registerLearner, _test: { makeCtx, EXPERT_FNS, EXPERTS, makeHtf, htfBiasAt, buildItems, evaluateItems, fitWeighted, liveShrink } };
