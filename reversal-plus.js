"use strict";
// reversal-plus.js - adds extra factors (order flow, derivatives, events) to the reversal chance that market-blend.js already
// computed. The direction is never touched: this runs after the UP/DOWN call is decided. The shift is also written into the
// logged reversal record (rv.z), so learned-memory.js keeps learning on top of it.
const sig = z => 1 / (1 + Math.exp(-z));
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
const label = pct => (pct < 35 ? "Low" : pct < 45 ? "Moderate" : pct < 55 ? "High" : "Very high");

// extras: [{ key, name, f (-1..1, positive = works against the call), w (weight in log-odds), detail }]
function extend(rev, extras) {
  if (!rev || !rev.info || !extras || !extras.length) return rev;
  let p = clamp(rev.pct / 100, 0.02, 0.95), z = Math.log(p / (1 - p)), shift = 0, prev = p;
  for (const e of extras) {
    const dz = e.w * e.f;
    z += dz; shift += dz;
    const now = clamp(sig(z), 0.02, 0.95);
    rev.info.factors.push({ name: e.name, effectPoints: +((now - prev) * 100).toFixed(1), detail: e.detail });
    prev = now;
    if (rev.log && rev.log.f) rev.log.f[e.key] = +e.f.toFixed(4);
  }
  const pct = +(prev * 100).toFixed(1);
  rev.pct = pct; rev.info.chancePct = pct; rev.info.label = label(pct);
  if (rev.log) { rev.log.pct = pct; rev.log.z = +(rev.log.z + shift).toFixed(4); }
  return rev;
}
module.exports = { extend, label };
