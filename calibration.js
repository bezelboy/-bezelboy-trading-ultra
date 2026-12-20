"use strict";
// calibration.js - makes "60% confident" mean 60% right. Learned ONLY from real results: held-out (unseen) test calls
// and finished live predictions. Isotonic regression (pool-adjacent-violators), then pulled toward the raw confidence
// until there is plenty of evidence. It maps confidence to confidence and can never flip an UP/DOWN call.
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));

function fit(pairs) { // [{ c: confidence 0.5-1, hit: 0|1, w: weight }]
  const ps = pairs.filter(p => Number.isFinite(p.c) && p.w > 0).sort((a, b) => a.c - b.c);
  const tot = ps.reduce((a, p) => a + p.w, 0);
  if (tot < 20) return null;
  const blocks = [];
  for (const p of ps) {
    blocks.push({ w: p.w, y: p.hit * p.w, c: p.c * p.w });
    while (blocks.length > 1) {
      const b = blocks[blocks.length - 1], a = blocks[blocks.length - 2];
      if (a.y / a.w > b.y / b.w) { a.w += b.w; a.y += b.y; a.c += b.c; blocks.pop(); } else break;
    }
  }
  return { points: blocks.map(b => ({ c: b.c / b.w, y: b.y / b.w, w: b.w })), nEff: tot };
}

function apply(cal, c) {
  if (!cal) return { c, raw: c, adjusted: false };
  const pts = cal.points;
  let y;
  if (c <= pts[0].c) y = 0.5 + (pts[0].y - 0.5) * (pts[0].c > 0.5 ? clamp((c - 0.5) / (pts[0].c - 0.5), 0, 1) : 1);
  else if (c >= pts[pts.length - 1].c) y = pts[pts.length - 1].y;
  else {
    let i = 0;
    while (i < pts.length - 2 && pts[i + 1].c <= c) i++;
    const a = pts[i], b = pts[i + 1], t = b.c > a.c ? (c - a.c) / (b.c - a.c) : 0;
    y = a.y + t * (b.y - a.y);
  }
  const lambda = cal.nEff / (cal.nEff + 100); // full strength only with lots of evidence
  return { c: clamp(c + lambda * (y - c), 0.5, 0.995), raw: c, target: y, lambda, adjusted: true };
}

// Weighted evidence: this market's finished live calls (1.0), other markets' live calls (0.15), this market's held-out test calls (0.25).
function buildPairs(log, symbol, interval, testPairs) {
  const pairs = [];
  let nLive = 0;
  for (const p of log) {
    if (p.outcome !== "WIN" && p.outcome !== "LOSS") continue;
    const c = Number.isFinite(p.confRaw) ? p.confRaw : p.confidence;
    if (!Number.isFinite(c)) continue;
    const same = p.symbol === symbol && p.interval === interval;
    if (same) nLive++;
    pairs.push({ c, hit: p.outcome === "WIN" ? 1 : 0, w: same ? 1 : 0.15 });
  }
  for (const t of testPairs || []) pairs.push({ c: t[0], hit: t[1], w: 0.25 });
  return { pairs, nLive, nTest: (testPairs || []).length };
}

const cache = new Map();
function forMarket(log, symbol, interval, testPairs, stamp) {
  const key = symbol + "|" + interval, sig = log.length + ":" + stamp;
  const hit = cache.get(key);
  if (hit && hit.sig === sig) return hit.v;
  const b = buildPairs(log, symbol, interval, testPairs);
  const cal = fit(b.pairs);
  const v = cal ? Object.assign(cal, { nLive: b.nLive, nTest: b.nTest }) : null;
  cache.set(key, { sig, v });
  return v;
}
function describe(cal) {
  if (!cal) return { ready: false, note: "Not enough real results yet to calibrate; raw confidence is shown." };
  return {
    ready: true, evidenceWeight: +cal.nEff.toFixed(1), liveResultsThisMarket: cal.nLive, heldOutTestCalls: cal.nTest,
    strengthPct: Math.round(cal.nEff / (cal.nEff + 100) * 100),
    curve: cal.points.map(p => ({ confidencePct: +(p.c * 100).toFixed(1), actualRightPct: +(p.y * 100).toFixed(1), weight: +p.w.toFixed(1) }))
  };
}
module.exports = { fit, apply, buildPairs, forMarket, describe };
