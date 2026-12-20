"use strict";
// upgrades.js - glue for the upgrade modules. learner.js calls these hooks; each one is switchable (see flags.js).
const flags = require("./flags");
const gbm = require("./gbm");
const calibration = require("./calibration");
const validation = require("./validation");
const events = require("./events");
const orderflow = require("./orderflow");
const derivatives = require("./derivatives");
const revplus = require("./reversal-plus");

const sig = z => 1 / (1 + Math.exp(-z));
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
const logit = p => { p = clamp(p, 1e-6, 1 - 1e-6); return Math.log(p / (1 - p)); };

// ---------- live extras: event filter, order flow, derivatives. Never throws, never blocks for long. ----------
async function fetchExtras(symbol, ivMs, now) {
  const safe = p => Promise.resolve(p).catch(() => null);
  const crypto = Boolean(orderflow.baseOf(symbol));
  let timer;
  const jobs = Promise.all([
    flags.on("EVENTS") ? safe(events.assess(now, ivMs)) : null,
    flags.on("ORDERFLOW") && crypto ? safe(orderflow.read(symbol, ivMs)) : null,
    flags.on("DERIVATIVES") && crypto ? safe(derivatives.read(symbol, ivMs)) : null
  ]);
  const limit = new Promise(res => { timer = setTimeout(() => res([null, null, null]), 12000); });
  const [ev, of, dv] = await Promise.race([jobs, limit]);
  clearTimeout(timer);
  return { events: ev, orderflow: of, derivs: dv, crypto };
}

// Confidence-only trims (never raise confidence, never change the call). `off` = features switched off for an A/B comparison.
function trims(ex, up, off) {
  const on = f => flags.on(f) && !off.has(f);
  let factor = 1;
  const lines = [], parts = {};
  if (on("EVENTS") && ex.events) { parts.events = ex.events.factor; factor *= ex.events.factor; lines.push(...ex.events.lines); }
  if (on("ORDERFLOW") && ex.orderflow) { const d = orderflow.describe(ex.orderflow, up); parts.orderflow = d.trim; factor *= d.trim; lines.push(...d.lines); }
  if (on("DERIVATIVES") && ex.derivs) { const d = derivatives.describe(ex.derivs, up); parts.derivatives = d.trim; factor *= d.trim; lines.push(...d.lines); }
  return { factor, lines, parts };
}
// Extra reversal-chance factors (starting weights are guesses until real results re-learn them; A/B and the reversal bands check them).
function extendReversal(rev, ex, up) {
  const extras = [];
  if (flags.on("ORDERFLOW") && ex.crypto) {
    const d = orderflow.describe(ex.orderflow, up);
    extras.push({ key: "orderflow", name: "Order flow", f: d.f, w: 0.30, detail: d.lines.length ? d.lines.join(" ") : "Order flow could not be read, so it added nothing." });
  }
  if (flags.on("DERIVATIVES") && ex.crypto) {
    const d = derivatives.describe(ex.derivs, up);
    extras.push({ key: "derivs", name: "Funding / open interest / liquidations", f: d.f, w: 0.20, detail: d.lines.length ? d.lines.join(" ") : "Derivatives data could not be read, so it added nothing." });
  }
  if (flags.on("EVENTS") && ex.events) {
    const e = ex.events;
    extras.push({ key: "event", name: "Economic event", f: e.f, w: 0.30, detail: e.flagged.length ? e.flagged.map(x => `${x.name} ${x.relation}`).join("; ") : (e.available ? "No CPI, FOMC or NFP release near this window." : "Event data unavailable, so it added nothing.") });
  }
  return revplus.extend(rev, extras);
}
const compactExtras = ex => ({
  ev: ex.events && ex.events.available ? ex.events.flagged.map(x => x.name) : null,
  of: ex.orderflow && ex.orderflow.available ? ex.orderflow.signal : null,
  dv: ex.derivs && ex.derivs.available ? { fund: ex.derivs.fundingRate8hPct, oi: ex.derivs.openInterestChange ? ex.derivs.openInterestChange.pct : null, liq: ex.derivs.liquidations ? ex.derivs.liquidations.shareOfVolume : null } : null
});

// ---------- training-time extras: GBM, walk-forward, guard, strategy weights, calibration evidence ----------
// H = { withHour, hourTable, fitWeighted, probUp, BASE_N, STAT_NAMES, table, key }
function trainExtras(items, ev, H) {
  const out = { gbm: null, gbmWeight: 0, stratMult: new Array(H.STAT_NAMES.length).fill(1), valFactor: 1, calPairs: [] };
  if (!ev || !ev.ok || !ev._h) return out;
  const h = ev._h, yte = h.yte, n = yte.length;
  const nTested = validation.register(H.key);
  const wf = validation.walkForward(items, H);
  const info = { testedMarkets: nTested, walkForward: wf, gbm: null, strategies: null };

  // 1) gradient-boosted trees, averaged with the logistic model only if that helps on UNSEEN data
  let zTest = h.P.map(logit), hitsBlend = ev.unseenHits;
  if (flags.on("GBM") && h.train.length >= 300) {
    try {
      const gm = gbm.fit(H.withHour(h.train, h.table, true), h.train.map(it => it.y));
      const zg = H.withHour(h.test, h.table).map(x => gbm.logit(gm, x));
      const mix = (w, k) => (1 - w) * zTest[k] + w * zg[k];
      const ll = w => { let s = 0; for (let k = 0; k < n; k++) { const p = clamp(sig(mix(w, k)), 1e-6, 1 - 1e-6); s -= yte[k] ? Math.log(p) : Math.log(1 - p); } return s / n; };
      const hits = w => { let c = 0; for (let k = 0; k < n; k++) if ((mix(w, k) >= 0 ? 1 : 0) === yte[k]) c++; return c; };
      let best = 0, bestLL = ll(0);
      for (const w of [0.25, 0.5]) { const l = ll(w); if (l < bestLL - 0.0003) { best = w; bestLL = l; } }
      hitsBlend = hits(best);
      info.gbm = { trees: gm.rounds, unseenAccuracyLogisticPct: +(hits(0) / n * 100).toFixed(1), unseenAccuracyGbmPct: +(hits(1) / n * 100).toFixed(1), unseenAccuracyBlendPct: +(hitsBlend / n * 100).toFixed(1), logLossLogistic: +ll(0).toFixed(5), logLossBlend: +bestLL.toFixed(5), weightUsed: best, note: best > 0 ? "Blend beat the logistic model on unseen data, so it is used." : "The trees did not beat the logistic model on unseen data, so they get no weight for this market." };
      if (best > 0) {
        zTest = zTest.map((z, k) => mix(best, k));
        out.gbm = gbm.fit(H.withHour(items, H.table, true), items.map(it => it.y));
        out.gbmWeight = best;
      }
    } catch (e) { info.gbm = { error: e.message }; }
  } else info.gbm = { weightUsed: 0, note: flags.on("GBM") ? "Not enough history for the trees." : "Switched off." };

  // 2) multiple-testing guard + walk-forward: adjusted edge claims and the confidence factor
  const adj = validation.assess(Object.assign({}, ev, { unseenHits: hitsBlend }), wf, nTested);
  info.adjustedZ = adj.z; info.lowerBoundAdjustedPct = adj.lowerBoundAdjustedPct; info.valReason = adj.valReason;
  info.valFactor = flags.on("WALKFORWARD") ? adj.valFactor : 1;
  out.valFactor = adj.valFactor;
  ev.edgeBeforeGuard = ev.edgeDemonstrated;
  info.guard = { on: flags.on("MTGUARD"), demotedByGuard: false };
  if (flags.on("MTGUARD")) {
    ev.edgeDemonstrated = adj.edgeAdj;
    if (ev.confidentCalls) ev.confidentCalls.edgeDemonstrated = adj.edge55Adj;
    info.guard.demotedByGuard = Boolean(ev.edgeBeforeGuard && !adj.edgeAdj);
  }

  // 3) per-strategy weights
  const folds = validation.strategyFolds(items, H.BASE_N, H.STAT_NAMES.length, wf && wf.ok ? wf.nFolds : 3);
  const sm = validation.strategyMultipliers(H.STAT_NAMES, ev.strategyStatsUnseen || [], folds);
  info.strategies = sm;
  if (flags.on("MTGUARD")) out.stratMult = sm.map(s => s.multiplier);

  // 4) held-out calls (after the same factors the live pipeline applies) as starting evidence for calibration
  const vf = flags.on("WALKFORWARD") ? adj.valFactor : 1;
  out.calPairs = zTest.map((z, k) => [+sig(Math.abs(z) * vf).toFixed(4), (z >= 0 ? 1 : 0) === yte[k] ? 1 : 0]).slice(-1500);
  ev.upgrades = info;
  delete ev._h;
  return out;
}
// Strategy-weight correction in log-odds: (multiplier - 1) x that strategy's contribution to the logistic model.
function strategyAdjust(model, mult, x, baseN) {
  let a = 0;
  for (let k = 0; k < mult.length; k++) if (mult[k] !== 1) { const j = baseN + k; a += (mult[k] - 1) * model.w[j] * (x[j] - model.mean[j]) / model.std[j]; }
  return a;
}
const calibratorFor = (log, symbol, interval, cached) => calibration.forMarket(log, symbol, interval, cached ? cached.calPairs : [], cached ? cached.at : 0);

module.exports = { fetchExtras, trims, extendReversal, compactExtras, trainExtras, strategyAdjust, calibratorFor, init: validation.init, logit, sig };
