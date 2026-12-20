// market-blend.js - lets every prediction READ the market state (stable vs volatile, whipsaw, volume, live movement)
// and uses it for two things. It removes nothing and replaces nothing in learner.js.
//
//   1. CONFIDENCE TRIM (apply): the market state says what KIND of market this is, not which way it will go, so it
//      only trims the displayed confidence (never raises it, NEVER flips or changes the UP/DOWN call): extreme
//      volatility, big candles on thin volume, or choppy back-and-forth movement are harder to call.
//   2. REVERSAL CHANCE (reversal): for the predicted direction, the chance that price ends on the OTHER side of the
//      entry price (what the scoreboard counts as a loss). It starts from the model's own chance of being wrong, then
//      adds in whipsaw, volatility, volume, live movement for or against the call, the strategy readings and the
//      higher-timeframe bias, plus whatever learned-memory.js has learned from real finished predictions.
//      It is calculated AFTER the direction is decided and can never change it.
//
// Honesty: the constants below are starting values, not proven ones. Every prediction logs the numbers before and after,
// and /api/predictions reports whether the trim helps and whether higher reversal percentages really lose more often.
// Set MARKET_STATE_BLEND=off on Render to switch this whole file off (predictions go back to the model alone).
// If the market-state reading fails or times out, the prediction is made exactly as before and says so.
// The market-state reading is fetched fresh for every prediction: nothing is reused between taps.

const RULES = {
  extremeMeter: 80, extremeFactor: 0.85,   // "Extreme" volatility: trim confidence 15%
  hotMeter: 60, thinPct: 25, thinFactor: 0.9, // big candles but thin volume: trim 10%
  veryThinPct: 10, veryThinFactor: 0.95,   // very thin volume on its own: trim 5%
  choppyFactor: 0.95,                      // choppy back-and-forth movement: trim 5%
  minFactor: 0.7                           // never trim below 70% of the model's confidence
};
// Starting weights of the reversal chance, in log-odds. learned-memory.js adjusts these from real results.
const REVERSAL_PRIOR = { whipsaw: 0.35, volatility: 0.25, volume: 0.15, movement: 0.35, strategies: 0.30, htf: 0.15 };
const REVERSAL_NAMES = {
  whipsaw: "Whipsaw", volatility: "Volatility", volume: "Volume", movement: "Live movement",
  strategies: "Strategy readings", htf: "Higher-timeframe bias"
};
const TIMEOUT_MS = 12000;   // was 8000: a busy or just-woken free server often needs longer
let lastFail = null;        // why the last market-state read failed, so the card can say so instead of a generic message
const isOff = () => String(process.env.MARKET_STATE_BLEND || "").toLowerCase() === "off";
const sig = z => 1 / (1 + Math.exp(-z));
const logit = p => Math.log(p / (1 - p));
const pct1 = p => +(p * 100).toFixed(1);
const conf = p => Math.max(p, 1 - p);
const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));

// Reads the SAME /api/market-state reading your button shows, from this server, so both always agree. Never cached.
async function readState(symbol, interval, attempt = 1) {
  const url = "http://127.0.0.1:" + (process.env.PORT || 3000) + "/api/market-state?symbol=" + encodeURIComponent(symbol) + "&interval=" + encodeURIComponent(interval) + "&_=" + Date.now();
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), TIMEOUT_MS);
  try {
    const res = await fetch(url, { signal: ctrl.signal, headers: { Accept: "application/json" }, cache: "no-store" });
    if (!res.ok) { lastFail = "the market-state service answered HTTP " + res.status; if (attempt === 1) return readState(symbol, interval, 2); return null; }
    const d = await res.json();
    if (!d || d.ok !== true || !Number.isFinite(d.meter)) {
      lastFail = "the market-state service said: " + ((d && d.error) || "no usable reading for this market");
      if (attempt === 1) return readState(symbol, interval, 2);
      return null;
    }
    lastFail = null;
    const v = d.volume && d.volume.available ? d.volume : null;
    const m = d.movement && d.movement.available ? d.movement : null;
    return {
      meter: d.meter, label: d.label, volatilityTrend: d.volatilityTrend, regime: d.direction, adx: d.adx,
      whipsaw: d.whipsaw && Number.isFinite(d.whipsaw.score) ? d.whipsaw.score : null,
      volume: v ? { label: v.label, percentile: v.percentile, trend: v.trend, vsTypical: v.vsTypical } : null,
      movement: m ? { direction: m.direction, pace: m.pace, shape: m.shape, speedVsTypical: m.speedVsTypical } : null,
      source: d.dataSources && d.dataSources.candles || null
    };
  } finally { clearTimeout(timer); }
}

// Never throws and never blocks a prediction: any problem just means "no market-state reading this time".
function fetchSafe(symbol, interval) {
  if (isOff()) return Promise.resolve(null);
  return readState(symbol, interval).catch(e => { lastFail = e && e.name === "AbortError" ? "it took longer than " + TIMEOUT_MS / 1000 + " seconds to answer" : "the market-state service could not be reached (" + ((e && e.message) || "error") + ")"; return null; });
}

// z = the model's log-odds (after its own live-results shrink and learned corrections). Trims confidence only:
// the sign of z, and so the UP/DOWN call, is never changed here.
function apply(z, ctx) {
  const pBefore = sig(z);
  const out = { p: pBefore, lines: [], info: null, log: null };
  if (isOff()) return out;
  if (!ctx) {
    out.lines.push("Market state: could not be read this time" + (lastFail ? " (" + lastFail + ")" : "") + ", so this prediction uses the model's own reading only.");
    out.info = { used: false };
    return out;
  }
  const vol = ctx.volume, mv = ctx.movement;
  const why = [];
  let f = 1;

  if (ctx.meter >= RULES.extremeMeter) {
    f *= RULES.extremeFactor;
    why.push(`The market is ${ctx.label.toLowerCase()} (${ctx.meter}/100). Swings this big are harder to call, so confidence is trimmed.`);
  }
  if (vol && vol.percentile < RULES.thinPct && ctx.meter >= RULES.hotMeter) {
    f *= RULES.thinFactor;
    why.push(`Candles are big but volume is ${vol.label.toLowerCase()} (${vol.percentile}/100). Moves without much trading behind them are less reliable, so confidence is trimmed.`);
  } else if (vol && vol.percentile < RULES.veryThinPct) {
    f *= RULES.veryThinFactor;
    why.push(`Volume is ${vol.label.toLowerCase()} (${vol.percentile}/100), so confidence is trimmed slightly.`);
  }
  const choppy = Boolean(mv && /choppy/.test(mv.shape || ""));
  if (choppy) {
    f *= RULES.choppyFactor;
    why.push("Price has been going back and forth instead of moving in one direction, so confidence is trimmed slightly.");
  }
  f = Math.max(RULES.minFactor, f);

  const p = sig(z * f);
  const head = `Market state: ${ctx.label} (${ctx.meter}/100, ${ctx.volatilityTrend})${ctx.whipsaw != null ? ", whipsaw " + ctx.whipsaw + "/100" : ""}, volume ${vol ? vol.label.toLowerCase() + " (" + vol.percentile + "/100)" : "not available for this market"}, price ${mv ? mv.direction + (mv.pace ? ", " + mv.pace : "") : "movement not available"}.`;
  out.lines.push(head);
  if (why.length) {
    out.lines.push(...why);
    out.lines.push(`Combined with the model: confidence ${pct1(conf(pBefore))}% -> ${pct1(conf(p))}%. The UP/DOWN call is not changed by the market state.`);
  } else {
    out.lines.push("Conditions are ordinary, so the market state did not change the model's confidence.");
  }

  out.p = p;
  out.info = {
    used: true, meter: ctx.meter, label: ctx.label, volatilityTrend: ctx.volatilityTrend, regime: ctx.regime, adx: ctx.adx, whipsaw: ctx.whipsaw,
    volume: vol, movement: mv, source: ctx.source,
    probabilityUpBeforeMarketStatePct: pct1(pBefore), confidenceFactor: +f.toFixed(3), changedTheCall: false
  };
  out.log = { pBefore: +pBefore.toFixed(4), pAfter: +p.toFixed(4), factor: +f.toFixed(3), tilt: 0, meter: ctx.meter, volPct: vol ? vol.percentile : null, whip: ctx.whipsaw };
  return out;
}

const reversalLabel = pct => (pct < 35 ? "Low" : pct < 45 ? "Moderate" : pct < 55 ? "High" : "Very high");

// call = { up, confidence (the model's own confidence, before the trim), votes: [+1|-1|0 ...], htf: +1|-1|0 }
// learned = learned-memory.js reversalParams(). Returns { pct, info, log }. Never touches the direction.
function reversal(ctx, call, learned) {
  const L = learned || {};
  const ramp = Number.isFinite(L.ramp) ? L.ramp : 0;
  const dir = call.up ? 1 : -1;
  const pWrong = clamp(1 - clamp(call.confidence, 0.5, 0.99), 0.01, 0.5);
  const base = logit(pWrong);
  const vol = ctx && ctx.volume, mv = ctx && ctx.movement;
  const f = {}, detail = {};

  if (ctx && ctx.whipsaw != null) {
    f.whipsaw = (ctx.whipsaw - 50) / 50;
    detail.whipsaw = `Whipsaw score ${ctx.whipsaw}/100: how often and how fast price flips direction, compared with this market's own history. ${ctx.whipsaw >= 50 ? "Choppier than usual raises" : "Calmer than usual lowers"} the chance of reversing.`;
  } else { f.whipsaw = 0; detail.whipsaw = "Whipsaw score could not be measured, so it added nothing."; }

  if (ctx) {
    f.volatility = (ctx.meter - 50) / 50;
    detail.volatility = `Market state ${ctx.label.toLowerCase()} (${ctx.meter}/100), ${ctx.volatilityTrend}. ${ctx.meter >= 50 ? "Bigger swings dilute the model's edge." : "Smaller swings protect the model's edge."}`;
  } else { f.volatility = 0; detail.volatility = "Market state could not be read, so it added nothing."; }

  if (vol) {
    f.volume = (50 - vol.percentile) / 50;
    detail.volume = `Volume ${vol.label.toLowerCase()} (${vol.percentile}/100 vs this market's recent candles). ${vol.percentile < 50 ? "Thin trading makes moves less reliable." : "Heavy trading makes moves more reliable."}`;
  } else { f.volume = 0; detail.volume = "Volume is not available for this market, so it added nothing."; }

  const moving = mv && (mv.direction === "rising" || mv.direction === "falling");
  if (moving) {
    const against = (mv.direction === "rising") !== call.up;
    const mag = clamp(Number.isFinite(mv.speedVsTypical) ? mv.speedVsTypical : 0, 0, 3) / 3;
    const shape = /smooth/.test(mv.shape || "") ? 1 : /choppy/.test(mv.shape || "") ? 0.5 : 0.75;
    f.movement = (against ? 1 : -1) * mag * shape;
    detail.movement = `Price is ${mv.direction}${mv.pace ? ", " + mv.pace : ""}, ${mv.shape || "shape unknown"}: ${against ? "AGAINST" : "WITH"} the call.`;
  } else {
    f.movement = 0;
    detail.movement = mv ? "Price is barely moving right now, so live movement added nothing." : "Live movement could not be measured, so it added nothing.";
  }

  const votes = call.votes || [];
  const net = clamp(votes.reduce((a, v) => a + (v || 0) * dir, 0), -3, 3);
  const withN = votes.filter(v => v && v * dir > 0).length, againstN = votes.filter(v => v && v * dir < 0).length;
  f.strategies = -net / 3;
  detail.strategies = withN || againstN ? `${withN} strategy reading${withN === 1 ? "" : "s"} with the call, ${againstN} against.` : "No strategy reading fired, so it added nothing.";

  const hb = call.htf || 0;
  f.htf = -(hb * dir);
  detail.htf = hb ? `Higher-timeframe trend is ${hb > 0 ? "bullish" : "bearish"}: ${hb * dir > 0 ? "with" : "AGAINST"} the call.` : "Higher-timeframe trend is neutral or not available.";

  // Sequential point effects: each factor's change in the reversal percentage, in the order shown.
  const factors = [];
  let z = base, zPrior = base, prev = sig(base);
  for (const k of Object.keys(REVERSAL_PRIOR)) {
    zPrior += REVERSAL_PRIOR[k] * f[k];
    z += (REVERSAL_PRIOR[k] + ramp * ((L.delta && L.delta[k]) || 0)) * f[k];
    const now = sig(z);
    factors.push({ name: REVERSAL_NAMES[k], effectPoints: +((now - prev) * 100).toFixed(1), detail: detail[k] });
    prev = now;
  }
  if (ramp > 0 && L.intercept) {
    z += ramp * L.intercept;
    const now = sig(z);
    factors.push({ name: "Learned from past results", effectPoints: +((now - prev) * 100).toFixed(1), detail: `Correction learned from ${L.n} real finished predictions (phased in ${Math.round(ramp * 100)}%).` });
  }
  const p = clamp(sig(z), 0.02, 0.95);
  const pct = +(p * 100).toFixed(1);
  const learnedUsed = ramp > 0 && L.n > 0;
  return {
    pct,
    info: {
      chancePct: pct, label: reversalLabel(pct), modelAlonePct: +(pWrong * 100).toFixed(1), factors,
      marketStateUsed: Boolean(ctx), learned: { used: learnedUsed, resultsLearnedFrom: L.n || 0, phasedInPct: Math.round(ramp * 100) },
      meaning: "The chance price ends on the OTHER side of the entry price when the timeframe ends, which is exactly what the scoreboard counts as a loss. It is worked out after the direction is decided and never changes the UP/DOWN call. Above 50% means conditions make this call more likely to fail than to work.",
      note: "Starting weights are guesses until about 100 finished predictions; learned-memory.js then re-learns them from real results. /api/predictions shows whether higher reversal percentages really lose more often."
    },
    log: { z: +zPrior.toFixed(4), f: Object.fromEntries(Object.keys(f).map(k => [k, +f[k].toFixed(4)])), pct, base: +base.toFixed(4) }
  };
}

// Real results: did blending the market state help or hurt, and does the reversal chance really track losses?
function check(list) {
  const rows = list.filter(p => p.ms && (p.outcome === "WIN" || p.outcome === "LOSS"));
  let withBlend = 0, modelAlone = 0, adjusted = 0;
  for (const p of rows) {
    const wentUp = (p.outcome === "WIN") === (p.direction === "UP");
    if (p.outcome === "WIN") withBlend++;
    if ((p.ms.pBefore >= 0.5) === wentUp) modelAlone++;
    if (p.ms.factor !== 1 || (p.ms.tilt || 0) !== 0) adjusted++;
  }
  const n = rows.length, rate = k => (n ? +((k / n) * 100).toFixed(1) : null);

  const rv = list.filter(p => p.rv && Number.isFinite(p.rv.pct) && (p.outcome === "WIN" || p.outcome === "LOSS"));
  const bands = [["under 35%", 0, 35], ["35-45%", 35, 45], ["45-55%", 45, 55], ["55%+", 55, 101]].map(([band, lo, hi]) => {
    const b = rv.filter(p => p.rv.pct >= lo && p.rv.pct < hi), lost = b.filter(p => p.outcome === "LOSS").length;
    return { band, n: b.length, averagePredictedPct: b.length ? +(b.reduce((a, p) => a + p.rv.pct, 0) / b.length).toFixed(1) : null, actualReversalPct: b.length ? +((lost / b.length) * 100).toFixed(1) : null };
  });
  let higherLosesMore = null;
  if (rv.length >= 20) {
    const sorted = rv.slice().sort((a, b) => a.rv.pct - b.rv.pct), half = Math.floor(sorted.length / 2);
    const lr = arr => arr.filter(p => p.outcome === "LOSS").length / arr.length;
    higherLosesMore = { lowerHalfReversalPct: +(lr(sorted.slice(0, half)) * 100).toFixed(1), upperHalfReversalPct: +(lr(sorted.slice(half)) * 100).toFixed(1) };
    higherLosesMore.worksSoFar = higherLosesMore.upperHalfReversalPct > higherLosesMore.lowerHalfReversalPct;
  }
  return {
    switchedOff: isOff(),
    resolvedWithBlend: n, callsAdjusted: adjusted, callsChanged: 0,
    hitRateWithMarketStatePct: rate(withBlend), hitRateModelAlonePct: rate(modelAlone),
    meaning: n < 100
      ? "Too few finished predictions to judge yet (need ~100). Until then, treat the blend as unproven."
      : "If 'with market state' is not above 'model alone', the blend is not helping. Set MARKET_STATE_BLEND=off on Render to remove it.",
    reversalCheck: {
      resolved: rv.length, byReversalBand: bands, upperVsLowerHalf: higherLosesMore,
      meaning: rv.length < 100
        ? "Too few finished predictions to judge yet (need ~100). The reversal weights are starting guesses until then."
        : "Higher reversal bands should lose more often. If they do not, the reversal chance is not tracking reality and learned-memory.js will keep re-tuning it."
    }
  };
}

module.exports = { fetchSafe, apply, reversal, check, RULES, REVERSAL_PRIOR };