"use strict";
// ab.js - A/B tracking with on/off flags (#10). Every prediction is also computed WITHOUT each active feature. Both
// versions are logged, and once the prediction is checked against the real price we can see which was closer.
// Measured with the Brier score (lower = better calibrated and sharper) on the probability of UP, plus how often each
// version had the right direction. A paired t-test says whether the difference is real or just noise.
const flags = require("./flags");

function report(list) {
  const rows = {};
  for (const p of list) {
    if (!p.ab || !Number.isFinite(p.pUp) || (p.outcome !== "WIN" && p.outcome !== "LOSS")) continue;
    const y = (p.outcome === "WIN") === (p.direction === "UP") ? 1 : 0;
    for (const name of Object.keys(p.ab)) {
      const wo = p.ab[name];
      if (!Number.isFinite(wo)) continue;
      const r = rows[name] || (rows[name] = { n: 0, d: [], bW: 0, bWo: 0, hW: 0, hWo: 0, changed: 0 });
      const eW = (p.pUp - y) ** 2, eWo = (wo - y) ** 2;
      r.n++; r.bW += eW; r.bWo += eWo; r.d.push(eWo - eW);
      if ((p.pUp >= 0.5) === (y === 1)) r.hW++;
      if ((wo >= 0.5) === (y === 1)) r.hWo++;
      if ((p.pUp >= 0.5) !== (wo >= 0.5)) r.changed++;
    }
  }
  const byFeature = flags.NAMES.map(name => {
    const r = rows[name], on = flags.on(name);
    if (!r) return { feature: name, on, comparedPredictions: 0, verdict: on ? "No finished predictions yet where this feature changed the answer." : "Switched off." };
    const mean = r.d.reduce((a, v) => a + v, 0) / r.n;
    const sd = Math.sqrt(r.d.reduce((a, v) => a + (v - mean) ** 2, 0) / Math.max(1, r.n - 1));
    const t = sd > 0 ? mean / (sd / Math.sqrt(r.n)) : 0;
    const verdict = r.n < 100 ? `Too few finished predictions to judge yet (${r.n} of ~100 needed).` : t > 1.96 ? "HELPED: its probabilities were closer to what really happened, beyond chance." : t < -1.96 ? "HURT: its probabilities were further from what really happened. Consider FEATURE_" + name + "=off." : "No clear difference yet.";
    return {
      feature: name, on, comparedPredictions: r.n, directionChangedInPredictions: r.changed,
      brierWith: +(r.bW / r.n).toFixed(4), brierWithout: +(r.bWo / r.n).toFixed(4), betterByBrier: +mean.toFixed(4),
      directionRightWithPct: +(r.hW / r.n * 100).toFixed(1), directionRightWithoutPct: +(r.hWo / r.n * 100).toFixed(1), tStat: +t.toFixed(2), verdict
    };
  });
  return { byFeature, meaning: "For each feature, the same prediction was also computed with it switched off. Lower Brier score is better. 'HELPED' needs ~100 finished predictions and a difference bigger than chance." };
}
module.exports = { report };
