"use strict";
// validation.js - walk-forward validation (#6) and the multiple-testing guard (#7).
//
// Walk-forward: instead of one train/test split, the history is cut into blocks. The model is trained on everything
// BEFORE a block and scored on that block, again and again, moving forward in time. An edge that only appears in one
// lucky window is not trusted.
//
// Multiple-testing guard: every pair/timeframe tested is another chance to find a "good looking" result by luck. The
// bar for calling something an edge rises with the number of markets tested (Bonferroni). Both only change confidence,
// the "edge demonstrated" grade and strategy weights. They never turn a call into "NO CALL".
const fs = require("fs");
const path = require("path");

function wilson(k, n, z = 1.96) {
  if (!n) return [null, null];
  const p = k / n, d = 1 + z * z / n, c = p + z * z / (2 * n);
  const h = z * Math.sqrt(p * (1 - p) / n + z * z / (4 * n * n));
  return [+(((c - h) / d) * 100).toFixed(1), +(((c + h) / d) * 100).toFixed(1)];
}
function normInv(p) { // Acklam's approximation of the inverse normal CDF
  const a = [-3.969683028665376e+01, 2.209460984245205e+02, -2.759285104469687e+02, 1.383577518672690e+02, -3.066479806614716e+01, 2.506628277459239e+00];
  const b = [-5.447609879822406e+01, 1.615858368580409e+02, -1.556989798598866e+02, 6.680131188771972e+01, -1.328068155288572e+01];
  const c = [-7.784894002430293e-03, -3.223964580411365e-01, -2.400758277161838e+00, -2.549732539343734e+00, 4.374664141464968e+00, 2.938163982698783e+00];
  const d = [7.784695709041462e-03, 3.224671290700398e-01, 2.445134137142996e+00, 3.754408661907416e+00];
  const pl = 0.02425;
  let q, r;
  if (p < pl) { q = Math.sqrt(-2 * Math.log(p)); return (((((c[0] * q + c[1]) * q + c[2]) * q + c[3]) * q + c[4]) * q + c[5]) / ((((d[0] * q + d[1]) * q + d[2]) * q + d[3]) * q + 1); }
  if (p <= 1 - pl) { q = p - 0.5; r = q * q; return (((((a[0] * r + a[1]) * r + a[2]) * r + a[3]) * r + a[4]) * r + a[5]) * q / (((((b[0] * r + b[1]) * r + b[2]) * r + b[3]) * r + b[4]) * r + 1); }
  q = Math.sqrt(-2 * Math.log(1 - p));
  return -(((((c[0] * q + c[1]) * q + c[2]) * q + c[3]) * q + c[4]) * q + c[5]) / ((((d[0] * q + d[1]) * q + d[2]) * q + d[3]) * q + 1);
}
const zTwoSided = alpha => normInv(1 - alpha / 2);

// ---------- registry of how many markets have been tested (persisted so the count survives restarts) ----------
const FILE = path.join(__dirname, "guard-state.json");
const UP_URL = process.env.UPSTASH_REDIS_REST_URL, UP_TOKEN = process.env.UPSTASH_REDIS_REST_TOKEN, UP_KEY = "bezelboy_guard_state";
let state = { markets: {} };
try { const j = JSON.parse(fs.readFileSync(FILE, "utf8")); if (j && j.markets) state = j; } catch (_) {}
let timer = null;
function persist() {
  try { fs.writeFileSync(FILE, JSON.stringify(state)); } catch (_) {}
  if (!UP_URL || !UP_TOKEN) return;
  clearTimeout(timer);
  timer = setTimeout(async () => {
    try { await fetch(`${UP_URL}/set/${UP_KEY}`, { method: "POST", headers: { Authorization: `Bearer ${UP_TOKEN}` }, body: JSON.stringify(state) }); } catch (_) {}
  }, 2000);
}
async function init() {
  if (!UP_URL || !UP_TOKEN) return;
  try {
    const j = await (await fetch(`${UP_URL}/get/${UP_KEY}`, { headers: { Authorization: `Bearer ${UP_TOKEN}` } })).json();
    if (j && typeof j.result === "string") {
      const remote = JSON.parse(j.result);
      if (remote && remote.markets) for (const k of Object.keys(remote.markets)) if (!state.markets[k]) state.markets[k] = remote.markets[k];
    }
  } catch (_) {}
}
function register(key) { if (!state.markets[key]) { state.markets[key] = Date.now(); persist(); } return marketsTested(); }
const marketsTested = () => Math.max(1, Math.min(Object.keys(state.markets).length, 200));

// ---------- walk-forward ----------
// H = { withHour, hourTable, fitWeighted, probUp }
function walkForward(items, H) {
  const m = items.length, folds = m >= 1500 ? 5 : m >= 800 ? 4 : 3, B = Math.floor(m / (folds + 1));
  if (B < 100) return { ok: false, error: "Not enough history for walk-forward validation." };
  const out = [];
  let hits = 0, n = 0, above = 0;
  for (let k = 1; k <= folds; k++) {
    const trEnd = k * B, teEnd = k === folds ? m : (k + 1) * B;
    const train = items.slice(0, trEnd), test = items.slice(trEnd + 1, teEnd);
    if (test.length < 30) continue;
    const table = H.hourTable(train);
    const model = H.fitWeighted(H.withHour(train, table, true), train.map(it => it.y), { iters: 120 });
    const X = H.withHour(test, table);
    let h = 0;
    for (let i = 0; i < test.length; i++) if ((H.probUp(model, X[i]) >= 0.5 ? 1 : 0) === test[i].y) h++;
    hits += h; n += test.length;
    const acc = +(h / test.length * 100).toFixed(1);
    if (acc > 50) above++;
    out.push({ fold: k, trainedOn: trEnd, tested: test.length, accuracyPct: acc });
  }
  if (!out.length) return { ok: false, error: "Not enough history for walk-forward validation." };
  return { ok: true, folds: out, nFolds: out.length, foldsAbove50: above, pooled: { n, hits, accuracyPct: +(hits / n * 100).toFixed(1), ci95: wilson(hits, n) } };
}
// How steady each strategy reading is across the same time blocks (no training needed: they are fixed detectors).
function strategyFolds(items, firstCol, count, folds) {
  const m = items.length, B = Math.floor(m / (folds + 1)), res = [];
  for (let e = 0; e < count; e++) {
    let withData = 0, above = 0;
    for (let k = 1; k <= folds; k++) {
      let fired = 0, hit = 0;
      for (let i = k * B; i < Math.min(m, (k + 1) * B); i++) {
        const v = items[i].x[firstCol + e];
        if (!v) continue;
        fired++;
        if ((v > 0) === (items[i].y === 1)) hit++;
      }
      if (fired >= 15) { withData++; if (hit / fired > 0.5) above++; }
    }
    res.push({ withData, above });
  }
  return res;
}

// ---------- the guard ----------
function assess(ev, wf, nTested) {
  const z = zTwoSided(0.05 / nTested);
  const n = ev.unseenSamples, hits = ev.unseenHits;
  const lowAdj = wilson(hits, n, z)[0];
  const steady = !wf || !wf.ok || (wf.pooled.accuracyPct > 50 && wf.foldsAbove50 >= Math.ceil(0.6 * wf.nFolds));
  const edgeAdj = n >= 300 && lowAdj > 50 && steady;
  const cc = ev.confidentCalls || {};
  const h55 = cc.n ? Math.round((cc.accuracyPct || 0) / 100 * cc.n) : 0;
  const edge55Adj = cc.n >= 100 && wilson(h55, cc.n, z)[0] > 50;
  let valFactor = 1, valReason = "Walk-forward validation could not be run for this market, so confidence is not adjusted by it.";
  if (wf && wf.ok) {
    const wl = wilson(wf.pooled.hits, wf.pooled.n, z)[0];
    if (wl > 50 && wf.foldsAbove50 >= Math.ceil(0.6 * wf.nFolds)) { valFactor = 1; valReason = "The model held above 50% in most walk-forward windows, so confidence is not reduced."; }
    else if (wf.pooled.accuracyPct > 50 && wf.foldsAbove50 >= Math.ceil(0.5 * wf.nFolds)) { valFactor = 0.9; valReason = "The model was above 50% in about half the walk-forward windows but not convincingly, so confidence is trimmed 10%."; }
    else if (wf.pooled.accuracyPct > 50) { valFactor = 0.8; valReason = "The model was above 50% overall in walk-forward testing but not steadily across windows, so confidence is trimmed 20%."; }
    else { valFactor = 0.7; valReason = "The model was not above 50% in walk-forward testing, so confidence is trimmed 30%."; }
  }
  return { z: +z.toFixed(2), nTested, lowerBoundAdjustedPct: lowAdj, edgeAdj, edge55Adj, valFactor, valReason };
}

// One multiplier per strategy reading (same order as names). 1 = proven, 0.9 = too little evidence, 0.8 = not proven, 0.5 = does worse than a coin.
function strategyMultipliers(names, stats, folds) {
  const zS = zTwoSided(0.05 / names.length);
  return names.map((name, e) => {
    const s = stats[e] || {}, f = folds[e] || { withData: 0, above: 0 };
    const hits = s.fired ? Math.round(s.hitRatePct / 100 * s.fired) : 0;
    const low = s.fired ? wilson(hits, s.fired, zS)[0] : null;
    const steady = f.withData < 3 || f.above / f.withData >= 0.6;
    let mult = 0.8, status = "not proven on unseen data";
    if (s.fired >= 30 && low > 50 && steady) { mult = 1; status = "proven on unseen data and steady across time windows"; }
    else if (s.fired >= 50 && s.hitRatePct < 50) { mult = 0.5; status = "did worse than a coin flip on unseen data"; }
    else if (!s.fired || s.fired < 30) { mult = 0.9; status = "fired too rarely to judge"; }
    return { name, multiplier: mult, status, firedUnseen: s.fired || 0, hitRatePct: s.hitRatePct ?? null, foldsSteady: f.withData ? `${f.above}/${f.withData}` : "n/a" };
  });
}
module.exports = { wilson, normInv, zTwoSided, init, register, marketsTested, walkForward, strategyFolds, assess, strategyMultipliers };
