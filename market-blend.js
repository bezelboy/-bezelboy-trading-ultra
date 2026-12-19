// market-blend.js - lets every prediction READ the market state (stable vs volatile, volume, live movement)
// before it answers, and COMBINE it with everything the bot already does.
//
// What it does NOT do: it removes nothing and replaces nothing. The 13 indicator features, the 8 strategy
// detectors, the higher-timeframe bias, the hour-of-day bias, the learned weights, the unseen-data test and
// the live-results shrink in learner.js all run exactly as before and produce the model's probability first.
// This file only takes that probability and adjusts it using the market-state reading, then explains why.
//
// The two adjustments (the numbers are in RULES below):
//   1. CONFIDENCE: the market state says what KIND of market this is, not which way it will go, so most of it
//      only trims confidence (never raises it, never flips the call): extreme volatility, price moving a lot on
//      thin volume, or choppy back-and-forth movement are harder to call.
//   2. A SMALL NUDGE: if price is moving fast, smoothly, and on heavy volume, the probability is nudged slightly
//      in that direction. It is small enough to change a call only when the model was already close to 50/50.
//
// Honesty: these constants are starting values, not proven ones. Every prediction logs the probability BEFORE and
// AFTER the blend, and /api/predictions reports whether the blend is helping or hurting on real results.
// Set MARKET_STATE_BLEND=off on Render to switch the blend off completely (predictions go back to the model alone).
// If the market-state reading fails or times out, the prediction is made exactly as before.

const RULES = {
  extremeMeter: 80, extremeFactor: 0.85,   // "Extreme" volatility: trim confidence 15%
  hotMeter: 60, thinPct: 25, thinFactor: 0.9, // big candles but thin volume: trim 10%
  veryThinPct: 10, veryThinFactor: 0.95,   // very thin volume on its own: trim 5%
  choppyFactor: 0.95,                      // choppy back-and-forth movement: trim 5%
  minFactor: 0.7,                          // never trim below 70% of the model's confidence
  busyPct: 65, fastSpeed: 1.5, tilt: 0.12  // heavy volume + fast smooth move: nudge 0.12 on the log-odds (about 3%)
};
const TIMEOUT_MS = 8000, CACHE_MS = 20e3;
const cache = new Map();
const isOff = () => String(process.env.MARKET_STATE_BLEND || "").toLowerCase() === "off";
const sig = z => 1 / (1 + Math.exp(-z));
const pct1 = p => +(p * 100).toFixed(1);
const conf = p => Math.max(p, 1 - p);

// Reads the SAME /api/market-state reading your button shows, from this server, so both always agree.
async function readState(symbol, interval) {
  const key = symbol + "|" + interval, now = Date.now();
  const hit = cache.get(key);
  if (hit && now - hit.at < CACHE_MS) return hit.value;
  const url = "http://127.0.0.1:" + (process.env.PORT || 3000) + "/api/market-state?symbol=" + encodeURIComponent(symbol) + "&interval=" + encodeURIComponent(interval);
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), TIMEOUT_MS);
  try {
    const res = await fetch(url, { signal: ctrl.signal, headers: { Accept: "application/json" } });
    if (!res.ok) return null;
    const d = await res.json();
    if (!d || d.ok !== true || !Number.isFinite(d.meter)) return null;
    const v = d.volume && d.volume.available ? d.volume : null;
    const m = d.movement && d.movement.available ? d.movement : null;
    const value = {
      meter: d.meter, label: d.label, volatilityTrend: d.volatilityTrend, regime: d.direction, adx: d.adx,
      volume: v ? { label: v.label, percentile: v.percentile, trend: v.trend, vsTypical: v.vsTypical } : null,
      movement: m ? { direction: m.direction, pace: m.pace, shape: m.shape, speedVsTypical: m.speedVsTypical } : null,
      source: d.dataSources && d.dataSources.candles || null
    };
    cache.set(key, { at: now, value });
    return value;
  } finally { clearTimeout(timer); }
}

// Never throws and never blocks a prediction: any problem just means "no market-state reading this time".
function fetchSafe(symbol, interval) {
  if (isOff()) return Promise.resolve(null);
  return readState(symbol, interval).catch(() => null);
}

// z = the model's log-odds (after its own live-results shrink). Returns the blended probability and the explanation.
function apply(z, ctx) {
  const pBefore = sig(z);
  const out = { p: pBefore, lines: [], info: null, log: null };
  if (isOff()) return out;
  if (!ctx) {
    out.lines.push("Market state: could not be read this time, so this prediction uses the model's own reading only.");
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

  let tilt = 0;
  const moving = mv && (mv.direction === "rising" || mv.direction === "falling");
  if (moving && !choppy && vol && vol.percentile >= RULES.busyPct && mv.speedVsTypical != null && mv.speedVsTypical >= RULES.fastSpeed) {
    tilt = (mv.direction === "rising" ? 1 : -1) * RULES.tilt;
    why.push(`Price is ${mv.direction}${mv.pace ? ", " + mv.pace : ""}, on heavy volume (${vol.percentile}/100). That nudged the probability slightly toward ${tilt > 0 ? "UP" : "DOWN"}.`);
  }

  const p = sig(z * f + tilt);
  const flipped = (pBefore >= 0.5) !== (p >= 0.5);
  const head = `Market state: ${ctx.label} (${ctx.meter}/100, ${ctx.volatilityTrend}), volume ${vol ? vol.label.toLowerCase() + " (" + vol.percentile + "/100)" : "not available for this market"}, price ${mv ? mv.direction + (mv.pace ? ", " + mv.pace : "") : "movement not available"}.`;
  out.lines.push(head);
  if (why.length) {
    out.lines.push(...why);
    out.lines.push(`Combined with the model: confidence ${pct1(conf(pBefore))}% -> ${pct1(conf(p))}%.`);
    if (flipped) out.lines.push(`The model alone was close to a coin flip, and this nudge turned its call from ${pBefore >= 0.5 ? "UP to DOWN" : "DOWN to UP"}.`);
  } else {
    out.lines.push("Conditions are ordinary, so the market state did not change the model's reading.");
  }

  out.p = p;
  out.info = {
    used: true, meter: ctx.meter, label: ctx.label, volatilityTrend: ctx.volatilityTrend, regime: ctx.regime, adx: ctx.adx,
    volume: vol, movement: mv, source: ctx.source,
    probabilityUpBeforeMarketStatePct: pct1(pBefore), confidenceFactor: +f.toFixed(3), directionNudge: +tilt.toFixed(3), changedTheCall: flipped
  };
  out.log = { pBefore: +pBefore.toFixed(4), pAfter: +p.toFixed(4), factor: +f.toFixed(3), tilt: +tilt.toFixed(3), meter: ctx.meter, volPct: vol ? vol.percentile : null };
  return out;
}

// Real results: did blending the market state help or hurt? Only predictions made with the blend count.
function check(list) {
  const rows = list.filter(p => p.ms && (p.outcome === "WIN" || p.outcome === "LOSS"));
  let withBlend = 0, modelAlone = 0, flipped = 0, adjusted = 0;
  for (const p of rows) {
    const wentUp = (p.outcome === "WIN") === (p.direction === "UP");
    if (p.outcome === "WIN") withBlend++;
    if ((p.ms.pBefore >= 0.5) === wentUp) modelAlone++;
    if ((p.ms.pBefore >= 0.5) !== (p.ms.pAfter >= 0.5)) flipped++;
    if (p.ms.factor !== 1 || p.ms.tilt !== 0) adjusted++;
  }
  const n = rows.length, rate = k => (n ? +((k / n) * 100).toFixed(1) : null);
  return {
    switchedOff: isOff(),
    resolvedWithBlend: n, callsAdjusted: adjusted, callsChanged: flipped,
    hitRateWithMarketStatePct: rate(withBlend), hitRateModelAlonePct: rate(modelAlone),
    meaning: n < 100
      ? "Too few finished predictions to judge yet (need ~100). Until then, treat the blend as unproven."
      : "If 'with market state' is not above 'model alone', the blend is not helping. Set MARKET_STATE_BLEND=off on Render to remove it."
  };
}

module.exports = { fetchSafe, apply, check, RULES };
