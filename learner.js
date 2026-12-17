// learner.js - BezelBoy strategy + learning layer.
//
// Answers one question: "Will the price be ABOVE or BELOW the current price when the timeframe ends?"
//
// What it does (all from real Twelve Data candles, nothing generated):
//  1. Reads the market the way a discretionary trader does, with coded detectors for:
//     liquidity sweeps, break of structure / change of character, fair value gaps, order blocks,
//     RSI divergence, candlestick patterns, trend continuation and mean-reversion extremes,
//     plus top-down bias from a higher timeframe and hour-of-day (session) bias.
//  2. Feeds those readings, together with predict.js's 13 indicator features, into a regularized
//     model that LEARNS from real history how much each reading actually matters for this pair and
//     timeframe. Recent candles count more, so it adapts as the market changes.
//  3. v2: trains on rolling windows of finer candles so the training question matches the live question, and only lets a
//     technique vote in a market state (ranging/mixed/trending) where it has beaten 50% on this pair's history.
//  3b. Tests itself honestly: trained on the first 70% of history, scored once on the unseen last 30%,
//     and compared with predict.js's plain model so you can see if the strategies really add edge.
//  4. Logs every prediction, checks it against the real price when the time is up, and learns from the
//     misses: if live results are worse than the model's confidence, it automatically shrinks its
//     confidence until the live record catches up.
//
// Install: in server.js, call registerLearner(...) BEFORE registerPredict(...). It takes over
// /api/predict and /api/predictions with the same response fields, and adds /api/learning.
//
// A short-term direction call is close to a coin flip on most markets. If no edge is shown on unseen
// data, this file says so instead of pretending.

const fs = require("fs");
const path = require("path");
const base = require("./predict");
const engine = require("./engine");

const IV_MS = { "1min": 60e3, "5min": 300e3, "15min": 900e3, "30min": 1800e3, "45min": 2700e3, "1h": 3600e3, "4h": 14400e3 };
// Top-down: the higher timeframe that sets the bias for each trading timeframe.
const HTF = { "1min": "15min", "5min": "1h", "15min": "1h", "30min": "4h", "45min": "4h", "1h": "4h" };
const HTF_MS = { "15min": 900e3, "1h": 3600e3, "4h": 14400e3 };
// Each prediction horizon is trained on FINER candles, rolled over every start offset, so the model is
// taught exactly what it is asked live: "price in T minutes vs price right now" (not "next candle vs last close").
const BASE_TF = { "1min": { b: "1min", m: 1 }, "5min": { b: "1min", m: 5 }, "15min": { b: "5min", m: 3 }, "30min": { b: "5min", m: 6 }, "45min": { b: "15min", m: 3 }, "1h": { b: "15min", m: 4 }, "4h": { b: "1h", m: 4 } };
const REGIMES = ["ranging", "mixed", "trending"];
const regimeOf = a => (a == null ? 1 : a >= 25 ? 2 : a <= 20 ? 0 : 1);

const LOG_FILE = path.join(process.env.DATA_DIR || __dirname, "learner-predictions.json"); // DATA_DIR = persistent disk, if you set one
const BASE_N = 13; // predict.js feature count
const EXPERTS = [
  "Liquidity sweep", "Structure break (BOS/CHoCH)", "Fair value gap retest", "Order block retest",
  "RSI divergence", "Candle pattern", "Trend continuation", "Mean-reversion extreme",
  "Fibonacci retracement", "Session range sweep", "Volatility squeeze breakout",
  "Ichimoku", "Donchian breakout", "Kalman trend filter", "Daily pivot reaction",
  "Wyckoff spring/upthrust", "VWAP stretch (needs volume)", "Volume spike (needs volume)",
  "Signal engine setup (engine.js)"
];
const STAT_NAMES = EXPERTS.concat(["Higher-timeframe bias"]);
const FEATURE_NAMES = base.FEATURE_NAMES.concat(EXPERTS, ["Higher-timeframe bias", "Hour-of-day bias"]);

const fmt = v => +Number(v).toPrecision(6);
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
function bwS(c, p = 20) { // Bollinger bandwidth relative to price: low = squeeze
  const out = new Array(c.length).fill(null);
  for (let i = p - 1; i < c.length; i++) {
    let m = 0;
    for (let j = i - p + 1; j <= i; j++) m += c[j];
    m /= p;
    let v = 0;
    for (let j = i - p + 1; j <= i; j++) v += (c[j] - m) ** 2;
    out[i] = m ? 4 * Math.sqrt(v / p) / m : null;
  }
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
function midS(h, l, p) { // Donchian midpoint (used by Ichimoku)
  const out = new Array(h.length).fill(null);
  for (let i = p - 1; i < h.length; i++) {
    let hh = -Infinity, ll = Infinity;
    for (let j = i - p + 1; j <= i; j++) { if (h[j] > hh) hh = h[j]; if (l[j] < ll) ll = l[j]; }
    out[i] = (hh + ll) / 2;
  }
  return out;
}
function kalmanS(c) { // constant-velocity (alpha-beta) filter: a Kalman-style estimate of the trend slope per candle
  const out = new Array(c.length).fill(null);
  if (!c.length) return out;
  let level = c[0], vel = 0;
  for (let i = 1; i < c.length; i++) {
    const pred = level + vel, res = c[i] - pred;
    level = pred + 0.3 * res; vel = vel + 0.05 * res;
    out[i] = vel;
  }
  return out;
}
function makeCtx(cs) {
  const n = cs.length, k = 3;
  const o = [], h = [], l = [], c = [], v = [];
  for (const x of cs) { o.push(x.o); h.push(x.h); l.push(x.l); c.push(x.c); v.push(x.v || 0); }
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
  // Asian-session range (00:00-07:00 UTC) of the same day, known only once the London session has started.
  const asH = new Array(n).fill(null), asL = new Array(n).fill(null);
  let curDay = -1, ah = -Infinity, al = Infinity, cnt = 0;
  for (let i = 0; i < n; i++) {
    const day = Math.floor(cs[i].t / 864e5), tod = cs[i].t - day * 864e5;
    if (day !== curDay) { curDay = day; ah = -Infinity; al = Infinity; cnt = 0; }
    if (tod < 7 * 36e5) { if (h[i] > ah) ah = h[i]; if (l[i] < al) al = l[i]; cnt++; }
    else if (cnt >= 2 && tod < 17 * 36e5) { asH[i] = ah; asL[i] = al; }
  }
  // Previous UTC day's high/low/close (classic pivot inputs) and anchored VWAP, both free of look-ahead.
  const pH = new Array(n).fill(null), pL = new Array(n).fill(null), pC = new Array(n).fill(null), vw = new Array(n).fill(null);
  let dDay = -1, dh = -Infinity, dl = Infinity, dc = null, qH = null, qL = null, qC = null, cpv = 0, cv = 0;
  for (let i = 0; i < n; i++) {
    const day = Math.floor(cs[i].t / 864e5);
    if (day !== dDay) { if (dDay !== -1 && dc != null) { qH = dh; qL = dl; qC = dc; } dDay = day; dh = -Infinity; dl = Infinity; cpv = 0; cv = 0; }
    if (h[i] > dh) dh = h[i]; if (l[i] < dl) dl = l[i]; dc = c[i];
    pH[i] = qH; pL[i] = qL; pC[i] = qC;
    if (v[i] > 0) { cpv += v[i] * (h[i] + l[i] + c[i]) / 3; cv += v[i]; }
    vw[i] = cv > 0 ? cpv / cv : null;
  }
  return {
    cs, n, o, h, l, c, v, lastPH, prevPH, lastPL, prevPL, asH, asL, pH, pL, pC, vw,
    tk: midS(h, l, 9), kj: midS(h, l, 26), sb: midS(h, l, 52), kal: kalmanS(c),
    atr: atrS(cs), rsi: rsiS(c), e9: emaS(c, 9), e21: emaS(c, 21), e50: emaS(c, 50), adx: adxS(cs), bb: bbS(c), bw: bwS(c)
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

// Fibonacci retracement: after a strong swing, price often pulls back into the 61.8-78.6% zone and resumes.
function eFib(x, i) {
  const a = x.lastPL[i], b = x.lastPH[i], A = x.atr[i];
  if (a < 0 || b < 0 || !A) return NONE;
  if (a < b && i - b <= 40) { // up-move from swing low a to swing high b, now pulling back
    const leg = x.h[b] - x.l[a];
    if (leg < 2 * A) return NONE;
    const z1 = x.h[b] - 0.618 * leg, z2 = x.h[b] - 0.786 * leg;
    if (x.l[i] <= z1 && x.c[i] >= z2 && x.l[i] > x.l[a] && x.c[i] > x.o[i])
      return { v: 1, why: `Fibonacci retracement: price pulled back into the 61.8-78.6% zone (${fmt(z2)}-${fmt(z1)}) of the last up-move and turned up` };
  } else if (b < a && i - a <= 40) { // down-move from swing high b to swing low a, now pulling back up
    const leg = x.h[b] - x.l[a];
    if (leg < 2 * A) return NONE;
    const z1 = x.l[a] + 0.618 * leg, z2 = x.l[a] + 0.786 * leg;
    if (x.h[i] >= z1 && x.c[i] <= z2 && x.h[i] < x.h[b] && x.c[i] < x.o[i])
      return { v: -1, why: `Fibonacci retracement: price pulled back into the 61.8-78.6% zone (${fmt(z1)}-${fmt(z2)}) of the last down-move and turned down` };
  }
  return NONE;
}

// Session range sweep: during London/New York hours, a run beyond the Asian-session high or low that fails.
function eSession(x, i) {
  const H = x.asH[i], L = x.asL[i];
  if (H == null) return NONE;
  const rng = x.h[i] - x.l[i];
  if (!(rng > 0)) return NONE;
  const top = Math.max(x.o[i], x.c[i]), bot = Math.min(x.o[i], x.c[i]);
  if (x.h[i] > H && x.c[i] < H && (x.h[i] - top) / rng >= 0.3)
    return { v: -1, why: `Session sweep: price ran above the Asian-session high (${fmt(H)}) and closed back below it` };
  if (x.l[i] < L && x.c[i] > L && (bot - x.l[i]) / rng >= 0.3)
    return { v: 1, why: `Session sweep: price ran below the Asian-session low (${fmt(L)}) and closed back above it` };
  return NONE;
}

// Volatility squeeze: a very tight range (lowest 20% of the last 100 candles) followed by a strong breakout candle.
function eSqueeze(x, i) {
  const A = x.atr[i];
  if (i < 125 || !A || x.bw[i - 1] == null) return NONE;
  const w = [];
  for (let q = i - 100; q < i; q++) if (x.bw[q] != null) w.push(x.bw[q]);
  if (w.length < 80) return NONE;
  const cur = x.bw[i - 1];
  let below = 0;
  for (const v of w) if (v < cur) below++;
  if (below / w.length > 0.2) return NONE;
  let hi = -Infinity, lo = Infinity;
  for (let q = i - 5; q < i; q++) { if (x.h[q] > hi) hi = x.h[q]; if (x.l[q] < lo) lo = x.l[q]; }
  const body = Math.abs(x.c[i] - x.o[i]);
  if (x.c[i] > hi && body >= 0.8 * A) return { v: 1, why: "Volatility squeeze breakout: a tight range broke upward on a strong candle" };
  if (x.c[i] < lo && body >= 0.8 * A) return { v: -1, why: "Volatility squeeze breakout: a tight range broke downward on a strong candle" };
  return NONE;
}

// Ichimoku: price outside the cloud, Tenkan/Kijun cross in the same direction within the last 5 candles.
function eIchimoku(x, i) {
  if (i < 82) return NONE;
  const A = (x.tk[i - 26] + x.kj[i - 26]) / 2, B = x.sb[i - 26];
  if (x.tk[i] == null || x.kj[i] == null || x.tk[i - 26] == null || x.kj[i - 26] == null || B == null) return NONE;
  const top = Math.max(A, B), bot = Math.min(A, B);
  let up = false, dn = false;
  for (let q = 0; q < 5; q++) {
    if (x.tk[i - q] > x.kj[i - q] && x.tk[i - q - 1] <= x.kj[i - q - 1]) up = true;
    if (x.tk[i - q] < x.kj[i - q] && x.tk[i - q - 1] >= x.kj[i - q - 1]) dn = true;
  }
  if (up && x.c[i] > top && x.tk[i] > x.kj[i]) return { v: 1, why: "Ichimoku: Tenkan crossed above Kijun and price is above the cloud" };
  if (dn && x.c[i] < bot && x.tk[i] < x.kj[i]) return { v: -1, why: "Ichimoku: Tenkan crossed below Kijun and price is below the cloud" };
  return NONE;
}

// Donchian (turtle) breakout: close beyond the previous 20-candle high/low.
function eDonchian(x, i) {
  if (i < 22) return NONE;
  let hi = -Infinity, lo = Infinity;
  for (let q = i - 20; q < i; q++) { if (x.h[q] > hi) hi = x.h[q]; if (x.l[q] < lo) lo = x.l[q]; }
  if (x.c[i] > hi) return { v: 1, why: `Donchian breakout: closed above the 20-candle high (${fmt(hi)})` };
  if (x.c[i] < lo) return { v: -1, why: `Donchian breakout: closed below the 20-candle low (${fmt(lo)})` };
  return NONE;
}

// Kalman-style trend filter: the filtered slope per candle, relative to ATR.
function eKalman(x, i) {
  const A = x.atr[i];
  if (i < 40 || !A || x.kal[i] == null) return NONE;
  const s = x.kal[i] / A;
  if (s > 0.15) return { v: 1, why: `Kalman trend filter: smoothed slope is up (${s.toFixed(2)} ATR per candle)` };
  if (s < -0.15) return { v: -1, why: `Kalman trend filter: smoothed slope is down (${s.toFixed(2)} ATR per candle)` };
  return NONE;
}

// Classic daily pivots (from the previous UTC day): a rejection at S1 or R1.
function ePivot(x, i) {
  const H = x.pH[i], L = x.pL[i], C = x.pC[i];
  if (H == null || !(H > L)) return NONE;
  const P = (H + L + C) / 3, R1 = 2 * P - L, S1 = 2 * P - H;
  if (x.l[i] <= S1 && x.c[i] > S1 && x.c[i] > x.o[i]) return { v: 1, why: `Daily pivot: price dipped to support S1 (${fmt(S1)}) and closed back above with a bullish candle` };
  if (x.h[i] >= R1 && x.c[i] < R1 && x.c[i] < x.o[i]) return { v: -1, why: `Daily pivot: price reached resistance R1 (${fmt(R1)}) and closed back below with a bearish candle` };
  return NONE;
}

// Simplified Wyckoff spring / upthrust: in a tight 50-candle range, a poke beyond the edge that is reclaimed.
function eWyckoff(x, i) {
  const A = x.atr[i];
  if (i < 55 || !A || x.adx[i] == null || x.adx[i] >= 25) return NONE;
  let hi = -Infinity, lo = Infinity;
  for (let q = i - 50; q < i; q++) { if (x.h[q] > hi) hi = x.h[q]; if (x.l[q] < lo) lo = x.l[q]; }
  if ((hi - lo) / A > 8) return NONE;
  if (x.l[i] < lo && x.c[i] > lo && x.c[i] > x.o[i]) return { v: 1, why: `Wyckoff spring: price dipped under the 50-candle range low (${fmt(lo)}) and was reclaimed` };
  if (x.h[i] > hi && x.c[i] < hi && x.c[i] < x.o[i]) return { v: -1, why: `Wyckoff upthrust: price poked over the 50-candle range high (${fmt(hi)}) and was rejected` };
  return NONE;
}

// VWAP stretch: only when the data has real volume (forex data has none, so this stays off there).
function eVwap(x, i) {
  const A = x.atr[i], V = x.vw[i];
  if (!A || V == null || i < 30) return NONE;
  const dev = (x.c[i] - V) / A;
  if (dev <= -1.5 && x.c[i] > x.o[i]) return { v: 1, why: `VWAP stretch: price is ${Math.abs(dev).toFixed(1)} ATR below the day's VWAP and turning up` };
  if (dev >= 1.5 && x.c[i] < x.o[i]) return { v: -1, why: `VWAP stretch: price is ${dev.toFixed(1)} ATR above the day's VWAP and turning down` };
  return NONE;
}

// Volume spike: at least 2x the 20-candle average volume on a strong candle, in the candle's direction.
function eVolume(x, i) {
  const A = x.atr[i];
  if (!A || i < 25 || !(x.v[i] > 0)) return NONE;
  let s = 0, cnt = 0;
  for (let q = i - 20; q < i; q++) if (x.v[q] > 0) { s += x.v[q]; cnt++; }
  if (cnt < 15) return NONE;
  const ratio = x.v[i] / (s / cnt), body = x.c[i] - x.o[i];
  if (ratio >= 2 && Math.abs(body) >= 0.7 * A) return { v: body > 0 ? 1 : -1, why: `Volume spike (${ratio.toFixed(1)}x average) on a strong ${body > 0 ? "up" : "down"} candle` };
  return NONE;
}

// The BUY/SELL setup engine from engine.js (regime-filtered trend / mean-reversion setups), used as one more technique.
function eEngine(x, i) {
  if (i < 60) return NONE;
  const r = engine.analyzeCore(x.cs.slice(Math.max(0, i - 199), i + 1));
  if (!r || !r.ok || (r.direction !== "BUY" && r.direction !== "SELL")) return NONE;
  return { v: r.direction === "BUY" ? 1 : -1, why: `Signal engine: ${r.tier} ${r.mode} ${r.direction} setup (ADX ${r.adx.toFixed(0)})` };
}

const EXPERT_FNS = [eSweep, eStructure, eFVG, eOB, eDiv, eCandle, eTrend, eMeanRev, eFib, eSession, eSqueeze,
  eIchimoku, eDonchian, eKalman, ePivot, eWyckoff, eVwap, eVolume, eEngine];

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

// ---------- dataset: rolling horizon windows built from finer candles ----------
// Example: for the 5min horizon we start from 1-minute candles and build 5-minute bars at every one of the 5 start
// offsets. Each training row then asks exactly what the live call asks: "T minutes after this moment, is price higher?"
function aggregateFwd(cs, m, bms, offset) {
  const T = m * bms, shift = offset * bms, minCnt = Math.max(1, Math.ceil(m * 0.6)), bars = [];
  const lastEnd = cs.length ? cs[cs.length - 1].t + bms : 0;
  let i = 0;
  while (i < cs.length) {
    const key = Math.floor((cs[i].t - shift) / T), start = key * T + shift;
    let j = i, h = -Infinity, l = Infinity, v = 0;
    while (j < cs.length && cs[j].t < start + T) { const c = cs[j]; if (c.h > h) h = c.h; if (c.l < l) l = c.l; v += c.v || 0; j++; }
    // a window with a few missing candles is fine; a mostly empty one (market closed / data hole) is skipped
    if (j - i >= minCnt && start + T <= lastEnd) bars.push({ t: start, o: cs[i].o, h, l, c: cs[j - 1].c, v, e: start + T });
    i = j;
  }
  return bars;
}
// Live: windows are laid out backwards from the newest candle, so the last bar ends exactly "now".
function aggregateBack(cs, m, bms) {
  const T = m * bms, minCnt = Math.max(1, Math.ceil(m * 0.6)), out = [];
  let idx = cs.length - 1, E = idx >= 0 ? cs[idx].t + bms : 0;
  while (idx >= 0) {
    const start = E - T;
    let j = idx, h = -Infinity, l = Infinity, v = 0;
    while (j >= 0 && cs[j].t >= start) { const c = cs[j]; if (c.h > h) h = c.h; if (c.l < l) l = c.l; v += c.v || 0; j--; }
    const cnt = idx - j;
    if (cnt >= minCnt) { out.push({ t: start, o: cs[j + 1].o, h, l, c: cs[idx].c, v, e: E }); E = start; idx = j; }
    else if (cnt > 0) { idx = j; if (idx >= 0) E = cs[idx].t + bms; }   // sparse window: treat as a gap and re-align
    else E = cs[idx].t + bms;                                           // empty window (gap): re-align to the previous candle
  }
  return out.reverse();
}

function buildItems(closedBase, htf, interval) {
  const { b, m } = BASE_TF[interval], bms = IV_MS[b], T = IV_MS[interval];
  const H = makeHtf(htf, HTF_MS[HTF[interval]]);
  const items = [];
  for (let off = 0; off < m; off++) {
    const bars = aggregateFwd(closedBase, m, bms, off);
    if (bars.length < 80) continue;
    const ctx = makeCtx(bars);
    const rows = base.buildFeatures(bars);
    for (let i = 60; i < bars.length - 1; i++) {
      if (!rows[i] || bars[i + 1].c === bars[i].c || bars[i + 1].t - bars[i].t !== T) continue;
      const votes = EXPERT_FNS.map(f => f(ctx, i).v);
      items.push({
        x: rows[i].concat(votes, [htfBiasAt(H, bars[i].e)]), // BASE_N indicator features, one vote per technique, 1 higher-timeframe bias
        hr: hourOf(bars[i].e), ts: bars[i].e, g: regimeOf(ctx.adx[i]),
        y: bars[i + 1].c > bars[i].c ? 1 : 0,
        r: (bars[i + 1].c - bars[i].c) / ctx.atr[i]
      });
    }
  }
  items.sort((a, b2) => a.ts - b2.ts);
  return items;
}

// TECHNIQUE SELECTION. A technique is only allowed to influence a call in a market state (ranging / mixed / trending by
// ADX) where, on this pair's own history, it fired often enough AND its hit rate was above 50% with statistical room to
// spare. Rows overlap in time (m start offsets), so counts are divided by m before measuring confidence.
const MIN_FIRINGS = 30;
function buildGate(items, mult) {
  const open = [], stats = [];
  for (let e = 0; e < EXPERTS.length; e++) {
    open.push([false, false, false]); stats.push([null, null, null]);
    for (let g = 0; g < 3; g++) {
      let fired = 0, hits = 0;
      for (const it of items) {
        if (it.g !== g) continue;
        const v = it.x[BASE_N + e];
        if (!v) continue;
        fired++;
        if ((v > 0) === (it.y === 1)) hits++;
      }
      const lo = fired ? base.wilson(hits / mult, fired / mult, 1.28)[0] : null;
      stats[e][g] = { fired, hitRatePct: pct(hits, fired), lowerBoundPct: lo };
      open[e][g] = fired >= MIN_FIRINGS && fired / mult >= 15 && lo != null && lo > 50;
    }
  }
  return { open, stats };
}
const withHour = (items, table, loo = false, gate = null) => items.map(it => {
  const t = table[it.hr];
  const b = loo ? ((t.up - it.y) + 25) / ((t.n - 1) + 50) - 0.5 : hourBias(table, it.hr); // training rows leave out their own result
  const x = it.x.slice();
  if (gate) for (let e = 0; e < EXPERTS.length; e++) if (!gate.open[e][it.g]) x[BASE_N + e] = 0;
  x.push(b);
  return x;
});

function expertStats(list, mult) {
  return STAT_NAMES.map((name, e) => {
    let fired = 0, hits = 0;
    for (const it of list) {
      const v = it.x[BASE_N + e];
      if (!v) continue;
      fired++;
      if ((v > 0) === (it.y === 1)) hits++;
    }
    const [lo, hi] = fired ? base.wilson(hits / mult, fired / mult) : [null, null];
    return { name, fired, hitRatePct: fired ? +(hits / fired * 100).toFixed(1) : null, ci95: [lo, hi] };
  });
}

const pct = (k, n) => (n ? +((k / n) * 100).toFixed(1) : null);

// ---------- target price: "will price be ABOVE or BELOW X when the time is up?" ----------
// Real next-candle moves (in ATR units) are the distribution. The model's up/down probability shifts it,
// then we read off how likely the move is to clear the distance to the target.
function centeredSorted(vals) {
  const s = vals.slice().sort((a, b) => a - b);
  const med = s[Math.floor(s.length / 2)];
  return s.map(v => v - med);
}
function quantile(sorted, q) {
  const pos = Math.min(1, Math.max(0, q)) * (sorted.length - 1), lo = Math.floor(pos), hi = Math.ceil(pos);
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (pos - lo);
}
function cdf(sorted, x) { // share of real moves at or below x
  let lo = 0, hi = sorted.length;
  while (lo < hi) { const mid = (lo + hi) >> 1; if (sorted[mid] <= x) lo = mid + 1; else hi = mid; }
  return lo / sorted.length;
}
// p = model probability that price ends above the current price; k = (target - price) / ATR.
function targetProb(p, k, resid) {
  const pc = Math.min(0.99, Math.max(0.01, p));
  const q = quantile(resid, 1 - pc);          // shift so that P(move > 0) equals p
  return Math.min(0.99, Math.max(0.01, 1 - cdf(resid, k + q))); // P(move > k), never claimed as a certainty
}
function targetGrade(ev, conf, k) {
  if (Math.abs(k) >= 1.5) return "DISTANCE-DRIVEN (target is far from the price, so the side is mostly obvious)";
  if (!ev || !ev.ok || !ev.targetTest) return "LEAN ONLY (no demonstrated edge)";
  const near = ev.targetTest.reduce((a, b) => (Math.abs(b.k - k) < Math.abs(a.k - k) ? b : a));
  if (near.beatsBaseline && conf >= 0.55) return "EDGE DEMONSTRATED (at this distance from the price)";
  return conf >= 0.55 ? "LEAN ONLY (no demonstrated edge at this distance)" : "LEAN ONLY (low confidence, near a coin flip)";
}

function scoreP(P, Y, majority, mult) {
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
  const ci = (k, nn) => (nn ? base.wilson(k / mult, nn / mult) : [null, null]);
  const [lo, hi] = ci(hits, n), [lo55, hi55] = ci(ge55.hits, ge55.n);
  return {
    unseenSamples: n, independentSamples: Math.round(n / mult), unseenAccuracyPct: pct(hits, n), ci95: [lo, hi], alwaysGuessMajorityPct: pct(baseHits, n),
    edgeDemonstrated: n / mult >= 150 && lo > 50,
    confidentCalls: { minConfidencePct: 55, n: ge55.n, accuracyPct: pct(ge55.hits, ge55.n), ci95: [lo55, hi55], edgeDemonstrated: ge55.n / mult >= 70 && lo55 > 50 },
    byConfidence: bands.map(b => ({ band: b.band, n: b.n, accuracyPct: pct(b.hits, b.n), ci95: ci(b.hits, b.n) }))
  };
}

// Train on the first 70% of time, score once on the unseen last 30% (rows whose outcome window touches the test period
// are purged from training). Compared with predict.js's plain model and with the same model without technique selection.
function evaluateItems(items, mult, T) {
  const m = items.length;
  if (m < 400) return { ok: false, error: "Not enough history to test the model (need ~400+ samples)." };
  const splitTs = items[Math.floor(m * 0.7)].ts;
  const train = items.filter(it => it.ts + T <= splitTs), test = items.filter(it => it.ts >= splitTs);
  if (train.length < 300 || test.length < 100) return { ok: false, error: "Not enough history to test the model (need ~400+ samples)." };
  const table = hourTable(train);
  const gate = buildGate(train, mult);
  const ytr = train.map(it => it.y), yte = test.map(it => it.y);
  const majority = ytr.reduce((a, b) => a + b, 0) / train.length >= 0.5 ? 1 : 0;

  const model = fitWeighted(withHour(train, table, true, gate), ytr);
  const P = withHour(test, table, false, gate).map(x => base.probUp(model, x));
  const ens = scoreP(P, yte, majority, mult);

  const modelAll = fitWeighted(withHour(train, table, true, null), ytr); // every technique always on
  const PA = withHour(test, table, false, null).map(x => base.probUp(modelAll, x));
  const all = scoreP(PA, yte, majority, mult);

  // Target-price test on unseen rows: is the model's ABOVE/BELOW call better than always picking the side that is
  // more likely from distance alone?
  const residTr = centeredSorted(train.map(it => it.r));
  const targetTest = [-1, -0.5, -0.25, 0, 0.25, 0.5, 1].map(k => {
    let n = 0, hit = 0, bHit = 0;
    for (let q = 0; q < test.length; q++) {
      const above = test[q].r > k ? 1 : 0;
      const call = targetProb(P[q], k, residTr) >= 0.5 ? 1 : 0;
      const baseCall = (1 - cdf(residTr, k)) >= 0.5 ? 1 : 0;
      n++; if (call === above) hit++; if (baseCall === above) bHit++;
    }
    const [lo, hi] = base.wilson(hit / mult, n / mult);
    return { k, n, modelAccuracyPct: pct(hit, n), ci95: [lo, hi], baselineAccuracyPct: pct(bHit, n), beatsBaseline: lo > pct(bHit, n) };
  });

  const bModel = base.fitLogit(train.map(it => it.x.slice(0, BASE_N)), ytr);
  const bHits = test.reduce((a, it, k) => a + ((base.probUp(bModel, it.x.slice(0, BASE_N)) >= 0.5 ? 1 : 0) === yte[k] ? 1 : 0), 0);
  const bAcc = pct(bHits, test.length), [bLo, bHi] = base.wilson(bHits / mult, test.length / mult);
  const diff = +(ens.unseenAccuracyPct - bAcc).toFixed(1);
  const se = Math.sqrt(0.5 / (test.length / mult)) * 100;

  return {
    ok: true, trainSamples: train.length, ...ens, targetTest,
    baselineModel: { unseenAccuracyPct: bAcc, ci95: [bLo, bHi] },
    allTechniquesAlwaysOn: { unseenAccuracyPct: all.unseenAccuracyPct, ci95: all.ci95 },
    strategiesVsBaselinePoints: diff,
    strategiesClearlyHelp: diff > 1.96 * se,
    strategyStatsLearningWindow: expertStats(train, mult),
    strategyStatsUnseen: expertStats(test, mult),
    sampling: `Rows overlap in time (${mult} start offsets), so confidence ranges use ${Math.round(test.length / mult)} independent samples, not ${test.length}.`
  };
}

// ---------- model cache ----------
const modelCache = new Map();
const ttlFor = interval => Math.max(120e3, Math.min(10 * 60e3, IV_MS[interval]));

function trainFor(closedBase, htf, interval) {
  const { m } = BASE_TF[interval], T = IV_MS[interval];
  const items = buildItems(closedBase, htf, interval);
  if (items.length < 400) return { error: "Not enough history for this pair and timeframe." };
  const evalResult = evaluateItems(items, m, T);
  const table = hourTable(items);
  const gate = buildGate(items, m);
  const model = fitWeighted(withHour(items, table, true, gate), items.map(it => it.y));
  return {
    model, table, gate, mult: m, evalResult, samples: items.length, htfUsed: Boolean(makeHtf(htf, 1)),
    resid: centeredSorted(items.slice(-3000).map(it => it.r)),
    window: { from: new Date(items[0].ts - T).toISOString(), to: new Date(items[items.length - 1].ts + T).toISOString() }
  };
}

// ---------- prediction ledger ----------
let log = [];
try { log = JSON.parse(fs.readFileSync(LOG_FILE, "utf8")); } catch (_) {}
const UP_URL = process.env.UPSTASH_REDIS_REST_URL, UP_TOKEN = process.env.UPSTASH_REDIS_REST_TOKEN, UP_KEY = "bezelboy_learner_log";
let saveTimer = null;
function saveLog() {
  try { fs.writeFileSync(LOG_FILE, JSON.stringify(log.slice(-1000))); } catch (_) {}
  if (!UP_URL || !UP_TOKEN) return;
  clearTimeout(saveTimer); // optional permanent memory (Upstash Redis), so live learning survives Render restarts
  saveTimer = setTimeout(async () => {
    try { await fetch(`${UP_URL}/set/${UP_KEY}`, { method: "POST", headers: { Authorization: `Bearer ${UP_TOKEN}` }, body: JSON.stringify(log.slice(-1000)) }); } catch (_) {}
  }, 2000);
}
async function loadRemoteLog() {
  if (!UP_URL || !UP_TOKEN) return;
  try {
    const r = await fetch(`${UP_URL}/get/${UP_KEY}`, { headers: { Authorization: `Bearer ${UP_TOKEN}` } });
    const j = await r.json();
    if (j && typeof j.result === "string") {
      const arr = JSON.parse(j.result);
      if (Array.isArray(arr) && arr.length >= log.length) log = arr;
    }
  } catch (_) {}
}

let lastResolveAt = 0;
async function resolveDue(deps, force) {
  const now = Date.now();
  if (!force && now - lastResolveAt < 30e3) return;
  lastResolveAt = now;
  const due = log.filter(p => !p.outcome && now >= p.resolvesAt + 120e3);
  if (!due.length) return;
  for (const symbol of [...new Set(due.map(p => p.symbol))]) {
    let c;
    try { c = await deps.getCandles(symbol, "1min", 5000, 120e3); } catch (_) { continue; }
    for (const p of due.filter(x => x.symbol === symbol)) {
      if (!c.length || c[0].t > p.resolvesAt) { p.outcome = "VOID"; continue; }   // too old to check
      const ex = c.find(x => x.t >= p.resolvesAt);
      if (!ex) continue;                                                         // not available yet
      if (ex.t - p.resolvesAt > 5 * 60e3) { p.outcome = "VOID"; continue; }      // market was closed
      p.exitPrice = ex.o;
      if (ex.o === p.price) p.outcome = "DRAW";
      else p.outcome = (p.direction === "UP") === (ex.o > p.price) ? "WIN" : "LOSS";
    }
  }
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
  const std = log.filter(p => p.target == null); // target-price calls are scored separately
  const out = { overall: tally(std), byTimeframe: {}, confidentCalls: tally(std.filter(p => p.confidence >= 0.55)), targetCalls: tally(log.filter(p => p.target != null)) };
  for (const iv of Object.keys(IV_MS)) {
    const l = std.filter(p => p.interval === iv);
    if (l.length) out.byTimeframe[iv] = tally(l);
  }
  return out;
}
// How each strategy has done in real, resolved predictions.
function liveStrategyStats(list) {
  const stats = {};
  for (const p of list) {
    if (p.outcome !== "WIN" && p.outcome !== "LOSS" || !p.strategies || p.target != null) continue;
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
  const done = log.filter(p => p.symbol === symbol && p.interval === interval && p.target == null && (p.outcome === "WIN" || p.outcome === "LOSS"));
  if (done.length < 20) return { s: 1, n: done.length };
  const wins = done.filter(p => p.outcome === "WIN").length;
  const cbar = done.reduce((a, p) => a + p.confidence, 0) / done.length;
  if (cbar <= 0.5) return { s: 1, n: done.length };
  const k = 30; // prior: assume the model is right until live evidence says otherwise
  const hAdj = (wins + k * cbar) / (done.length + k);
  return { s: Math.max(0, Math.min(1, (hAdj - 0.5) / (cbar - 0.5))), n: done.length, liveHitRatePct: pct(wins, done.length), avgConfidencePct: +(cbar * 100).toFixed(1) };
}

// ---------- live data ----------
async function getBase(deps, symbol, interval) {
  const B = BASE_TF[interval].b;
  const hist = await deps.getCandles(symbol, B, 5000, ttlFor(interval));
  const recent = await deps.getCandles(symbol, B, 200, 30e3);
  const first = recent.length ? recent[0].t : Infinity;
  return hist.filter(c => c.t < first).concat(recent);
}
async function getHtf(deps, symbol, interval) {
  const h = HTF[interval];
  if (!h) return null;
  try { return await deps.getCandles(symbol, h, 1500, ttlFor(interval)); } catch (_) { return null; }
}

async function loadMarket(deps, symbol, interval) {
  const bms = IV_MS[BASE_TF[interval].b];
  const series = await getBase(deps, symbol, interval);
  if (series.length < 400) throw new Error("Not enough market data for this pair and timeframe.");
  const htf = await getHtf(deps, symbol, interval);
  const now = Date.now(), last = series[series.length - 1];
  const forming = now < last.t + bms;
  return { series, last, htf, now, ageMinutes: Math.round((now - last.t) / 60e3), stale: now - last.t > Math.max(3 * IV_MS[interval], 3 * bms, 10 * 60e3), closed: forming ? series.slice(0, -1) : series };
}
function modelFor(symbol, interval, mk) {
  const key = symbol + "|" + interval;
  let cached = modelCache.get(key);
  if (!cached || mk.now - cached.at > ttlFor(interval)) {
    const t = trainFor(mk.closed, mk.htf, interval);
    if (t.error) throw new Error(t.error);
    cached = { at: mk.now, ...t };
    modelCache.set(key, cached);
  }
  return cached;
}

function verdictText(ev) {
  if (!ev || !ev.ok) return "No model test available.";
  const base_ = `${ev.unseenAccuracyPct}% on ${ev.unseenSamples} unseen rows (about ${ev.independentSamples} independent, 95% range ${ev.ci95[0]}-${ev.ci95[1]}%)`;
  const vs = ev.strategiesClearlyHelp ? " The technique readings clearly beat the plain indicator model." : " The technique readings did not clearly beat the plain indicator model.";
  if (ev.edgeDemonstrated) return `Edge demonstrated on unseen data: ${base_}.${vs} Still confirm it on the live scoreboard.`;
  if (ev.confidentCalls.edgeDemonstrated) return `Overall no edge (${base_}), but the more confident calls did beat 50% on unseen data: ${ev.confidentCalls.accuracyPct}% over ${ev.confidentCalls.n} calls. Treat low-confidence calls as coin flips.`;
  return `No demonstrable edge for this pair and timeframe: ${base_}. The UP/DOWN call is a lean, not a signal.`;
}

// The live row is built exactly like the training rows: bars of the full horizon length that END at the newest candle.
function liveSnapshot(mk, interval, cached) {
  const { b, m } = BASE_TF[interval], bms = IV_MS[b];
  const tail = mk.series.slice(-Math.min(mk.series.length, 240 * m));
  const bars = aggregateBack(tail, m, bms);
  const last = tail[tail.length - 1];
  if (bars.length < 70 || bars[bars.length - 1].e !== last.t + bms) {
    throw new Error("Not enough continuous recent candles yet (the market may have just reopened). Try again in a few minutes.");
  }
  const L = bars.length - 1;
  const ctx = makeCtx(bars);
  const row = base.buildFeatures(bars)[L];
  if (!row) throw new Error("Not enough recent candles to compute indicators.");
  const found = EXPERT_FNS.map(f => f(ctx, L));
  const g = regimeOf(ctx.adx[L]);
  const hb = htfBiasAt(makeHtf(mk.htf, HTF_MS[HTF[interval]]), bars[L].e);
  const hbias = hourBias(cached.table, hourOf(bars[L].e));
  const x = row.concat(found.map((f, e) => (cached.gate.open[e][g] ? f.v : 0)), [hb, hbias]);
  return { x, found, hb, hbias, g, adx: ctx.adx[L], atr: ctx.atr[L] };
}

async function predictLive(deps, symbol, interval) {
  const mk = await loadMarket(deps, symbol, interval);
  if (mk.stale) return { stale: true, dataTimestamp: new Date(mk.last.t).toISOString(), ageMinutes: mk.ageMinutes };
  const cached = modelFor(symbol, interval, mk);
  const snap = liveSnapshot(mk, interval, cached);
  const g = snap.g;

  const p0 = base.probUp(cached.model, snap.x);
  const up = p0 >= 0.5;
  const shrink = liveShrink(symbol, interval);
  const z = Math.log(p0 / (1 - p0)) * shrink.s;
  const p = 1 / (1 + Math.exp(-z));

  // Which techniques are actually driving this call: firing right now AND proven in this market state.
  const used = EXPERTS.map((name, e) => ({ name, e, v: snap.found[e].v, why: snap.found[e].why })).filter(f => f.v && cached.gate.open[f.e][g]);
  const aligned = f => (f.v > 0) === up;
  const lines = used.sort((a, b) => (aligned(b) ? 1 : 0) - (aligned(a) ? 1 : 0))
    .slice(0, 5).map(f => f.why + (aligned(f) ? "" : " (against the call)"));
  if (!used.length) lines.push("No proven technique is firing right now, so the call rests on the indicator model and the learned biases.");
  const htfName = HTF[interval];
  if (htfName) lines.push(`Higher-timeframe (${htfName}) trend: ${snap.hb > 0 ? "bullish" : snap.hb < 0 ? "bearish" : "neutral"}${snap.hb !== 0 && (snap.hb > 0) !== up ? " (against the call)" : ""}`);
  const drivers = snap.x.map((v, j) => ({ name: FEATURE_NAMES[j], c: cached.model.w[j] * (v - cached.model.mean[j]) / cached.model.std[j] }))
    .sort((a, b) => Math.abs(b.c) - Math.abs(a.c)).slice(0, 2)
    .map(d => `${d.name} leans ${d.c >= 0 ? "UP" : "DOWN"}${(d.c >= 0) === up ? "" : " (against the call)"}`);

  const strategies = EXPERTS.map((name, e) => {
    const f = snap.found[e], st = cached.gate.stats[e][g], open = cached.gate.open[e][g], firing = f.v !== 0;
    const status = !firing ? "not firing" : open ? "used" : st.fired < MIN_FIRINGS ? "skipped: too rare in this market state to trust yet" : "skipped: not proven in this market state";
    return {
      name, signal: f.v > 0 ? "UP" : f.v < 0 ? "DOWN" : "none", why: f.why || null,
      usedNow: firing && open, status,
      inThisMarketState: { regime: REGIMES[g], timesFired: st.fired, hitRatePct: st.hitRatePct },
      weight: +cached.model.w[BASE_N + e].toFixed(3)
    };
  }).concat([{
    name: "Higher-timeframe bias", signal: snap.hb > 0 ? "UP" : snap.hb < 0 ? "DOWN" : "none", usedNow: snap.hb !== 0, status: snap.hb !== 0 ? "used" : "not firing",
    why: htfName ? `${htfName} trend` : "not available", weight: +cached.model.w[BASE_N + EXPERTS.length].toFixed(3)
  }]);

  return {
    stale: false, up, p, p0, confidence: Math.max(p, 1 - p), price: mk.last.c, last: mk.last, atr: snap.atr, resid: cached.resid,
    reasons: lines.concat(drivers), strategies, shrink, evalResult: cached.evalResult, trainSamples: cached.samples,
    trainedAt: new Date(cached.at).toISOString(), htfInterval: htfName || null, htfBias: snap.hb,
    engineSetup: (() => { const f = snap.found[EXPERTS.length - 1]; return { setup: f.v > 0 ? "BUY" : f.v < 0 ? "SELL" : "none", detail: f.why || "No engine setup right now (waiting is a valid call for the engine)", agreesWithPrediction: f.v === 0 ? null : (f.v > 0) === up }; })(),
    marketState: { regime: REGIMES[g], adx: snap.adx == null ? null : +snap.adx.toFixed(1) }, techniquesUsed: used.length
  };
}

// deps: { apiKey, getCandles, normalizeSymbol, normalizeInterval } (same object you give registerPredict)
function registerLearner(app, deps) {
  loadRemoteLog();
  const guard = (req, res) => {
    if (!deps.apiKey) { res.status(503).json({ error: "Market data key is not configured on the server." }); return null; }
    const sym = deps.normalizeSymbol(req.query.symbol || req.query.asset);
    if (sym.error) { res.status(422).json({ error: sym.error }); return null; }
    return sym.symbol;
  };

  // Examples: /api/predict?symbol=EUR/USD&interval=5min
  //           /api/predict?symbol=EUR/USD&interval=5min&target=1.0765   (ABOVE or BELOW that price?)
  app.get("/api/predict", async (req, res) => {
    try {
      const symbol = guard(req, res); if (!symbol) return;
      const interval = deps.normalizeInterval(req.query.interval || req.query.timeframe);
      if (!interval) return res.status(422).json({ error: "That timeframe is not supported yet. Use 1, 5, 15, 30, 45 minutes, 1 hour or 4 hours." });

      const rawT = req.query.target ?? req.query.price ?? req.query.strike;
      let target = null;
      if (rawT !== undefined && String(rawT).trim() !== "") {
        const txt = String(rawT).trim();
        target = Number(txt.includes(",") && !txt.includes(".") ? txt.replace(",", ".") : txt.replace(/,/g, "")); // "1,0770" or "1,234.5"
        if (!Number.isFinite(target) || target <= 0) return res.status(422).json({ error: "Enter the target price as a number, for example 1.0765." });
      }

      await resolveDue(deps); // learn from every prediction whose time is up before making the next one
      const r = await predictLive(deps, symbol, interval);
      if (r.stale) {
        return res.status(200).json({ symbol, interval, direction: "NO DATA", error: `The newest candle from the data provider is ${r.ageMinutes} minutes old, so no prediction was made. If this market is open (crypto is 24/7), the data feed is lagging; try again in a minute.`, dataTimestamp: r.dataTimestamp });
      }

      const now = Date.now();
      const resolvesAt = now + IV_MS[interval];
      const ev = r.evalResult;
      const common = {
        symbol, interval, currentPrice: r.price,
        askedAt: new Date(now).toISOString(), resolvesAt: new Date(resolvesAt).toISOString(),
        dataTimestamp: new Date(r.last.t).toISOString(),
        strategies: r.strategies,
        marketState: r.marketState, signalEngine: r.engineSetup, techniquesUsedInThisCall: r.techniquesUsed,
        higherTimeframe: { interval: r.htfInterval, bias: r.htfBias > 0 ? "bullish" : r.htfBias < 0 ? "bearish" : "neutral" },
        learning: {
          modelTrainedAt: r.trainedAt, trainingCandles: r.trainSamples,
          liveResultsUsed: r.shrink.n,
          confidenceAdjustedByLiveResults: r.shrink.s < 1,
          liveAdjustmentFactor: +r.shrink.s.toFixed(2)
        },
        verdict: verdictText(ev), modelTest: ev
      };
      const stratSnap = r.strategies.map(s => ({ name: s.name, vote: s.signal === "UP" ? 1 : s.signal === "DOWN" ? -1 : 0, used: s.usedNow }));

      if (target !== null) {
        // ---- target-price mode: will price be ABOVE or BELOW `target` when the time is up? ----
        const d = target - r.price;
        if (Math.abs(d) / r.price > 0.2) {
          return res.status(422).json({ error: `That price is far from the current price (${fmt(r.price)}). Please check it for a typo.` });
        }
        const k = d / r.atr;
        const pAbove = targetProb(r.p, k, r.resid);
        const above = pAbove >= 0.5;
        const direction = above ? "ABOVE" : "BELOW";
        const confidence = Math.max(pAbove, 1 - pAbove);
        const grade = targetGrade(ev, confidence, k);
        const reasons = [
          `Target ${fmt(target)} is ${fmt(Math.abs(d))} (${Math.abs(k).toFixed(1)} ATR) ${d > 0 ? "above" : "below"} the current price ${fmt(r.price)}`,
          `Overall lean: price ${r.up ? "UP" : "DOWN"} at ${(r.confidence * 100).toFixed(1)}% from the strategy and indicator model`
        ].concat(r.reasons);

        const recent = log.find(p => p.symbol === symbol && p.interval === interval && p.target === target && now - p.askedAt < 60e3);
        if (!recent) {
          // Stored against the target price, so it is checked at expiry: WIN if the call about the target was right.
          log.push({ id: now, symbol, interval, direction: above ? "UP" : "DOWN", target, pUp: +pAbove.toFixed(4), confidence: +confidence.toFixed(4), grade, price: target, askedAt: now, resolvesAt, strategies: stratSnap });
          saveLog();
        }
        return res.json({
          ...common, mode: "target", direction,
          call: `Price will be ${direction} ${target} at ${new Date(resolvesAt).toISOString()}`,
          targetPrice: target, distance: +d.toFixed(6), distanceInAtr: +k.toFixed(2),
          probabilityAbovePct: +(pAbove * 100).toFixed(1), probabilityBelowPct: +((1 - pAbove) * 100).toFixed(1),
          confidencePct: +(confidence * 100).toFixed(1),
          modelLean: { direction: r.up ? "UP" : "DOWN", probabilityUpPct: +(r.p * 100).toFixed(1), meaning: "The forecast on its own, before the distance to your target is taken into account." },
          distanceDriven: Math.abs(k) >= 1.5,
          grade, reasons, logged: !recent,
          note: "Probability uses the model's up/down lean plus the real distribution of this market's next-candle moves. If your broker's price differs from the data provider's, enter the target from your broker. Target-price calls are scored separately (targetCalls on /api/predictions)."
        });
      }

      // ---- standard mode: will price be ABOVE or BELOW the current price? ----
      const direction = r.up ? "UP" : "DOWN";
      // The edge was measured on unseen data, and low-confidence calls (under 55%) did not show one,
      // so a near-coin-flip call is never labeled as an edge even when the market overall tested well.
      const edgeSeen = ev && ev.ok && (ev.edgeDemonstrated || ev.confidentCalls.edgeDemonstrated);
      const grade = !edgeSeen ? "LEAN ONLY (no demonstrated edge)"
        : r.confidence >= 0.55 ? "EDGE DEMONSTRATED (confident call)"
        : "LEAN ONLY (low confidence, near a coin flip)";

      const recent = log.find(p => p.symbol === symbol && p.interval === interval && p.target == null && now - p.askedAt < 60e3);
      if (!recent) {
        log.push({ id: now, symbol, interval, direction, pUp: +r.p.toFixed(4), confidence: +r.confidence.toFixed(4), grade, price: r.price, askedAt: now, resolvesAt, strategies: stratSnap });
        saveLog();
      }

      res.json({
        ...common, direction,
        call: `Price will be ${r.up ? "ABOVE" : "BELOW"} ${r.price} at ${new Date(resolvesAt).toISOString()}`,
        probabilityUpPct: +(r.p * 100).toFixed(1),
        modelProbabilityUpPct: +(r.p0 * 100).toFixed(1), // the model's own number, before any live-results calibration
        confidencePct: +(r.confidence * 100).toFixed(1),
        grade, reasons: r.reasons, logged: !recent,
        note: "Built from this pair's real candles: strategy detectors + indicators, learned weights, tested on unseen data above. The live scoreboard (/api/predictions) is the final judge."
      });
    } catch (err) {
      res.status(502).json({ error: err.message || "Prediction error." });
    }
  });

  // Latest price from the data provider (no prediction, nothing logged). Example: /api/price?symbol=EUR/USD
  app.get("/api/price", async (req, res) => {
    try {
      const symbol = guard(req, res); if (!symbol) return;
      const c = await deps.getCandles(symbol, "1min", 30, 15e3);
      const last = c[c.length - 1];
      res.json({ symbol, price: last.c, asOf: new Date(last.t).toISOString(), note: "Latest 1-minute candle from the data provider. It can lag your broker by a minute or two." });
    } catch (err) {
      res.status(502).json({ error: err.message || "Price error." });
    }
  });

  // Live scoreboard: every logged prediction checked against the real price at expiry.
  app.get("/api/predictions", async (req, res) => {
    try {
      if (deps.apiKey) await resolveDue(deps, true);
      res.json({
        scoreboard: scoreboard(), recent: log.slice(-30).reverse(),
        strategyLiveResults: liveStrategyStats(log),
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
      const mine = log.filter(p => p.symbol === symbol && p.interval === interval && p.target == null);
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
        techniqueSelection: EXPERTS.map((name, e) => ({ name, byMarketState: REGIMES.map((rg, g) => ({ regime: rg, allowed: cached.gate.open[e][g], ...cached.gate.stats[e][g] })) })),
        liveFeedback: {
          resolvedPredictions: live.n, liveHitRatePct: live.liveHitRatePct ?? null, averageConfidencePct: live.avgConfidencePct ?? null,
          confidenceAdjustmentFactor: +live.s.toFixed(2),
          meaning: "1 = live results match the model's confidence. Below 1 = live results trailed it, so confidence is being reduced automatically."
        },
        liveScoreboardForThisMarket: tally(mine),
        strategyLiveResults: liveStrategyStats(mine),
        honesty: "Each strategy's hit rate is shown on the learning window, the unseen window and live results. A strategy whose 95% range includes 50% has not been shown to work here."
      });
    } catch (err) {
      res.status(502).json({ error: err.message || "Learning report error." });
    }
  });
}

module.exports = { registerLearner, _test: { makeCtx, EXPERT_FNS, EXPERTS, makeHtf, htfBiasAt, buildItems, evaluateItems, buildGate, aggregateBack, fitWeighted, liveShrink } };