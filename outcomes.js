"use strict";
// outcomes.js - cost-aware outcomes (#9). A call that is "right" by a hair can still lose money once the spread and fees are
// paid. For every finished prediction this works out the move in the called direction, minus the cost of getting in and out.
// Costs are estimates (set COST_PCT on Render, e.g. COST_PCT=0.05, to use your own all-in round-trip cost in percent):
//   forex  - typical retail spread (same figures server.js uses for backtests), crypto - 0.20% round trip (fees + spread),
//   stocks - 0.02%.
const flags = require("./flags");
const CRYPTO = ["BTC", "ETH", "LTC", "XRP", "SOL", "DOGE", "ADA", "BNB", "DOT", "AVAX", "LINK", "MATIC"];

function costPct(symbol, price) {
  const own = Number(process.env.COST_PCT);
  if (Number.isFinite(own) && own >= 0 && process.env.COST_PCT !== "") return own;
  if (CRYPTO.includes(String(symbol).split("/")[0])) return 0.2;
  if (/^[A-Z]{3}\/JPY$/.test(symbol)) return price > 0 ? +(0.012 / price * 100).toFixed(5) : 0.008;
  if (/^[A-Z]{3}\/[A-Z]{3}$/.test(symbol)) return price > 0 ? +(0.00012 / price * 100).toFixed(5) : 0.011;
  return 0.02;
}
function annotate(p) {
  if (p.netOutcome || !Number.isFinite(p.exitPrice) || !(p.price > 0) || (p.outcome !== "WIN" && p.outcome !== "LOSS" && p.outcome !== "DRAW")) return;
  const dir = p.direction === "UP" ? 1 : -1;
  p.costPct = costPct(p.symbol, p.price);
  p.grossMovePct = +(dir * (p.exitPrice - p.price) / p.price * 100).toFixed(5);
  p.netMovePct = +(p.grossMovePct - p.costPct).toFixed(5);
  p.netOutcome = p.netMovePct > 0 ? "NET_WIN" : "NET_LOSS";
}
function wilson(k, n, z = 1.96) {
  if (!n) return [null, null];
  const q = k / n, d = 1 + z * z / n, c = q + z * z / (2 * n), h = z * Math.sqrt(q * (1 - q) / n + z * z / (4 * n * n));
  return [+(((c - h) / d) * 100).toFixed(1), +(((c + h) / d) * 100).toFixed(1)];
}
function summary(list) {
  const rows = list.filter(p => { annotate(p); return p.netOutcome; });
  const n = rows.length, win = rows.filter(p => p.netOutcome === "NET_WIN").length;
  const avg = k => (n ? +(rows.reduce((a, p) => a + p[k], 0) / n).toFixed(5) : null);
  const plain = rows.filter(p => p.outcome === "WIN").length;
  return {
    enabled: flags.on("COSTAWARE"), finished: n,
    rightDirectionPct: n ? +(plain / n * 100).toFixed(1) : null,
    winRateAfterCostsPct: n ? +(win / n * 100).toFixed(1) : null, ci95: wilson(win, n),
    averageGrossMovePct: avg("grossMovePct"), averageCostPct: avg("costPct"), averageNetMovePct: avg("netMovePct"),
    meaning: n < 100 ? "Too few finished predictions to judge yet (~100 needed)." : "A call only makes money if the price moves in your direction by MORE than the cost. If the win rate after costs is below 50% or the average net move is negative, being right on direction alone is not enough.",
    costNote: "Costs are estimates; set COST_PCT on Render to your own all-in round-trip cost in percent."
  };
}
module.exports = { annotate, summary, costPct };
