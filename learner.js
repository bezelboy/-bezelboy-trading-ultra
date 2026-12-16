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
//  3. Tests itself honestly: trained on the first 70% of history, scored once on the unseen last 30%,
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

const IV_MS = { "1min": 60e3, "5min": 300e3, "15min": 900e3, "30min": 1800e3, "45min": 2700e3, "1h": 3600e3, "4h": 14400e3 };
// Top-down: the higher timeframe that sets the bias for each trading timeframe.
const HTF = { "1min": "15min", "5min": "1h", "15min": "1h", "30min": "4h", "45min": "4h", "1h": "4h" };
const HTF_MS = { "15min": 900e3, "1h": 3600e3, "4h": 14400e3 };

const LOG_FILE = path.join(process.env.DATA_DIR || __dirname, "learner-predictions.json"); // DATA_DIR = persistent disk, if you set one
const BASE_N = 13; // predict.js feature count
const EXPERTS = [
  "Liquidity sweep", "Structure break (BOS/CHoCH)", "Fair value gap retest", "Order block retest",
  "RSI divergence", "Candle pattern", "Trend continuation", "Mean-reversion extreme",
  "Fibonacci retracement", "Session range sweep", "Volatility squeeze breakout"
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
  // Asian-session range (00:00-07:00 UTC) of the same day, known only once the London session has started.
  const asH = new Array(n).fill(null), asL = new Array(n).fill(null);
  let curDay = -1, ah = -Infinity, al = Infinity, cnt = 0;
  for (let i = 0; i < n; i++) {
    const day = Math.floor(cs[i].t / 864e5), tod = cs[i].t - day * 864e5;
    if (day !== curDay) { curDay = day; ah = -Infinity; al = Infinity; cnt = 0; }
    if (tod < 7 * 36e5) { if (h[i] > ah) ah = h[i]; if (l[i] < al) al = l[i]; cnt++; }
    else if (cnt >= 2 && tod < 17 * 36e5) { asH[i] = ah; asL[i] = al; }
  }
  return {
    n, o, h, l, c, lastPH, prevPH, lastPL, prevPL, asH, asL,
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

const EXPERT_FNS = [eSweep, eStructure, eFVG, eOB, eDiv, eCandle, eTrend, eMeanRev, eFib, eSession, eSqueeze];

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
      hr: hourOf(closed[i].t + ivMs), y: closed[i + 1].c > closed[i].c ? 1 : 0, i,
      r: (closed[i + 1].c - closed[i].c) / ctx.atr[i]
    });
  }
  return items;
}
// For TRAINING rows the hour bias leaves out the row's own result (leave-one-out), so the model can't
// learn from its own answer. Unseen/live rows use the full table.
// A technique that has fired fewer than 30 times on this market is too rare to learn from reliably (its
// weight would be driven by a handful of cases), so it is switched off until it has enough history.
const MIN_FIRINGS = 30;
function rareMask(items) {
  return EXPERTS.map((_, e) => items.reduce((a, it) => a + (it.x[BASE_N + e] !== 0 ? 1 : 0), 0) >= MIN_FIRINGS);
}
const withHour = (items, table, loo = false, mask = null) => items.map(it => {
  const t = table[it.hr];
  const b = loo ? ((t.up - it.y) + 25) / ((t.n - 1) + 50) - 0.5 : hourBias(table, it.hr);
  const x = it.x.slice();
  if (mask) for (let e = 0; e < mask.length; e++) if (!mask[e]) x[BASE_N + e] = 0;
  x.push(b);
  return x;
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
    unseenSamples: n, unseenAccuracyPct: pct(hits, n), ci95: [lo, hi], alwaysGuessMajorityPct: pct(baseHits, n),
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
  const mask = rareMask(train);
  const ytr = train.map(it => it.y), yte = test.map(it => it.y);
  const model = fitWeighted(withHour(train, table, true, mask), ytr);
  const Xte = withHour(test, table, false, mask);
  const P = Xte.map(x => base.probUp(model, x));
  const majority = ytr.reduce((a, b) => a + b, 0) / split >= 0.5 ? 1 : 0;
  const ens = scoreP(P, yte, majority);

  // Target-price test on unseen candles: for several distances from the price, is the model's ABOVE/BELOW
  // call better than just always picking the side that is more likely from distance alone?
  const residTr = centeredSorted(train.map(it => it.r));
  const targetTest = [-1, -0.5, -0.25, 0, 0.25, 0.5, 1].map(k => {
    let n = 0, hit = 0, bHit = 0;
    for (let q = 0; q < test.length; q++) {
      const above = test[q].r > k ? 1 : 0;
      const call = targetProb(P[q], k, residTr) >= 0.5 ? 1 : 0;
      const baseCall = (1 - cdf(residTr, k)) >= 0.5 ? 1 : 0;
      n++; if (call === above) hit++; if (baseCall === above) bHit++;
    }
    const [lo, hi] = base.wilson(hit, n);
    return { k, n, modelAccuracyPct: pct(hit, n), ci95: [lo, hi], baselineAccuracyPct: pct(bHit, n), beatsBaseline: lo > pct(bHit, n) };
  });

  // Baseline: predict.js's plain 13-feature model on the same split, to see whether strategies add anything.
  const bModel = base.fitLogit(train.map(it => it.x.slice(0, BASE_N)), ytr);
  const bHits = test.reduce((a, it, k) => a + ((base.probUp(bModel, it.x.slice(0, BASE_N)) >= 0.5 ? 1 : 0) === yte[k] ? 1 : 0), 0);
  const bAcc = pct(bHits, test.length), [bLo, bHi] = base.wilson(bHits, test.length);
  const diff = +(ens.unseenAccuracyPct - bAcc).toFixed(1);
  const se = Math.sqrt(0.5 / test.length) * 100;

  return {
    ok: true, trainSamples: split, ...ens, targetTest,
    baselineModel: { unseenAccuracyPct: bAcc, ci95: [bLo, bHi] },
    strategiesVsBaselinePoints: diff,
    strategiesClearlyHelp: diff > 1.96 * se,
    strategyStatsLearningWindow: expertStats(items, 0, split),
    strategyStatsUnseen: expertStats(items, split + 1, m)
  };
}

// ---------- model cache ----------
const modelCache = new Map();
const ttlFor = interval => Math.max(120e3, Math.min(10 * 60e3, IV_MS[interval]));

function trainFor(closed, htf, interval) {
  const items = buildItems(closed, htf, interval);
  if (items.length < 400) return { error: "Not enough history for this pair and timeframe." };
  const evalResult = evaluateItems(items);
  const table = hourTable(items);
  const mask = rareMask(items);
  const model = fitWeighted(withHour(items, table, true, mask), items.map(it => it.y));
  return {
    model, table, mask, evalResult, samples: items.length, htfUsed: Boolean(makeHtf(htf, 1)),
    resid: centeredSorted(items.slice(-3000).map(it => it.r)),
    window: { from: new Date(closed[items[0].i].t).toISOString(), to: new Date(closed[items[items.length - 1].i + 1].t).toISOString() }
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
async function getSeries(deps, symbol, interval) {
  const hist = await deps.getCandles(symbol, interval, 5000, ttlFor(interval));
  const recent = await deps.getCandles(symbol, interval, 200, 30e3);
  const first = recent.length ? recent[0].t : Infinity;
  return hist.filter(c => c.t < first).concat(recent);
}
async function getHtf(deps, symbol, interval) {
  const h = HTF[interval];
  if (!h) return null;
  try { return await deps.getCandles(symbol, h, 1500, ttlFor(interval)); } catch (_) { return null; }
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
    const t = trainFor(mk.closed, mk.htf, interval);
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
  if (ev.edgeDemonstrated) return `Edge demonstrated on unseen data: ${base_}.${vs} Still confirm it on the live scoreboard.`;
  if (ev.confidentCalls.edgeDemonstrated) return `Overall no edge (${base_}), but the more confident calls did beat 50% on unseen data: ${ev.confidentCalls.accuracyPct}% over ${ev.confidentCalls.n} calls. Treat low-confidence calls as coin flips.`;
  return `No demonstrable edge for this pair and timeframe: ${base_}. The UP/DOWN call is a lean, not a signal.`;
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
  const x = row.concat(found.map((f, e) => (cached.mask[e] ? f.v : 0)), [hb, hbias]);
  return { x, found, hb, hbias, atr: ctx.atr[L] };
}

async function predictLive(deps, symbol, interval) {
  const mk = await loadMarket(deps, symbol, interval);
  if (mk.stale) return { stale: true, dataTimestamp: new Date(mk.last.t).toISOString() };
  const cached = modelFor(symbol, interval, mk);
  const snap = liveSnapshot(mk.closed, mk.htf, interval, cached);

  const p0 = base.probUp(cached.model, snap.x);
  const up = p0 >= 0.5;
  const shrink = liveShrink(symbol, interval);
  const z = Math.log(p0 / (1 - p0)) * shrink.s;
  const p = 1 / (1 + Math.exp(-z));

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

  const strategies = EXPERTS.map((name, e) => ({
    name, signal: snap.found[e].v > 0 ? "UP" : snap.found[e].v < 0 ? "DOWN" : "none",
    why: snap.found[e].why || null, weight: +cached.model.w[BASE_N + e].toFixed(3),
    learned: cached.mask[e] // false = too rare on this market so far to learn from yet
  })).concat([{
    name: "Higher-timeframe bias", signal: snap.hb > 0 ? "UP" : snap.hb < 0 ? "DOWN" : "none",
    why: htfName ? `${htfName} trend` : "not available", weight: +cached.model.w[BASE_N + EXPERTS.length].toFixed(3)
  }]);

  return {
    stale: false, up, p, p0, confidence: Math.max(p, 1 - p), price: mk.last.c, last: mk.last, atr: snap.atr, resid: cached.resid,
    reasons: lines.concat(drivers), strategies, shrink, evalResult: cached.evalResult, trainSamples: cached.samples,
    trainedAt: new Date(cached.at).toISOString(), htfInterval: htfName || null, htfBias: snap.hb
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
        return res.status(200).json({ symbol, interval, direction: "NO DATA", error: "Latest candle is stale - the market looks closed, so no prediction was made.", dataTimestamp: r.dataTimestamp });
      }

      const now = Date.now();
      const resolvesAt = now + IV_MS[interval];
      const ev = r.evalResult;
      const common = {
        symbol, interval, currentPrice: r.price,
        askedAt: new Date(now).toISOString(), resolvesAt: new Date(resolvesAt).toISOString(),
        dataTimestamp: new Date(r.last.t).toISOString(),
        strategies: r.strategies,
        higherTimeframe: { interval: r.htfInterval, bias: r.htfBias > 0 ? "bullish" : r.htfBias < 0 ? "bearish" : "neutral" },
        learning: {
          modelTrainedAt: r.trainedAt, trainingCandles: r.trainSamples,
          liveResultsUsed: r.shrink.n,
          confidenceAdjustedByLiveResults: r.shrink.s < 1,
          liveAdjustmentFactor: +r.shrink.s.toFixed(2)
        },
        verdict: verdictText(ev), modelTest: ev
      };
      const stratSnap = r.strategies.map(s => ({ name: s.name, vote: s.signal === "UP" ? 1 : s.signal === "DOWN" ? -1 : 0 }));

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

module.exports = { registerLearner, _test: { makeCtx, EXPERT_FNS, EXPERTS, makeHtf, htfBiasAt, buildItems, evaluateItems, fitWeighted, liveShrink } };