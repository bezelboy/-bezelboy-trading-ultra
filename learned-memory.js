"use strict";
// learned-memory.js - the bot's permanent memory. It learns from EVERY finished prediction (right or wrong),
// forever, and never stops adapting.
//
// What it learns, all from real resolved results (nothing invented):
//   1. BIAS CORRECTION (per pair + timeframe): if the bot keeps leaning UP (or DOWN) more than the market really
//      goes that way, a small correction is learned and applied to the model's call.
//   2. STRATEGY RELIABILITY (per pair + timeframe): each strategy reading (liquidity sweep, structure break, fair value
//      gap, order block, RSI divergence, candle pattern, trend, mean reversion, higher-timeframe bias) gets a small
//      learned weight correction depending on how its signals really turned out.
//   3. REVERSAL CHANCE (all markets together): the weights behind the reversal chance (whipsaw, volatility, volume,
//      live movement, strategies, higher timeframe) are re-learned from which calls really reversed.
//
// Starts identical to today's behavior: every correction begins at 0 and is phased in slowly as real results come in
// (full strength only after 100 results for direction, 150 for reversal). Corrections are capped and pulled back toward
// 0 on every update, so one lucky or unlucky streak cannot swing the bot.
//
// It never stops: there is no cap on how many results it learns from. Counts decay slowly (half-life about 500
// results) so months and years of data keep adapting it to how the market behaves NOW.
//
// Storage: learned-memory.json on the server's disk, plus Upstash Redis if UPSTASH_REDIS_REST_URL and
// UPSTASH_REDIS_REST_TOKEN are set (recommended: free hosts like Render can wipe the disk on restart).
//
// Switches (set on Render):
//   LEARNED_MEMORY=off      learn nothing and apply nothing (bot behaves exactly as before this file existed)
//   LEARNED_DIRECTION=off   keep learning, but never touch the UP/DOWN call (only the reversal chance learns)

const fs = require("fs");
const path = require("path");

const FILE = path.join(__dirname, "learned-memory.json");
const UP_URL = process.env.UPSTASH_REDIS_REST_URL, UP_TOKEN = process.env.UPSTASH_REDIS_REST_TOKEN, UP_KEY = "bezelboy_learned_memory";

const LR_DIR = 0.05, LR_REV = 0.04, L2 = 0.02;
const CAP_DIR_B = 0.3, CAP_DIR_D = 0.3, CAP_REV_B = 0.5, CAP_REV_D = 0.6;
const DIR_FULL_AT = 100, REV_FULL_AT = 150;
const DECAY = 0.9986;                                   // per finished prediction: half-life about 500
const REV_KEYS = ["whipsaw", "volatility", "volume", "movement", "strategies", "htf"];

// Volatility, volume and choppiness at the moment of the call (the saved market-state log: meter, volPct, whip, 0-100).
// They have no up or down of their own, so each is signed by the model's lean: the bot learns whether its calls
// deserve more or less trust in that kind of market. Weights start at 0 and are capped tighter than the others.
const CAP_MKT = 0.15;
function marketVotes(z, ms) {
  const out = {};
  if (!ms || !Number.isFinite(z)) return out;
  const side = z >= 0 ? 1 : -1;
  for (const [name, v] of [["Market: volatility", ms.meter], ["Market: volume", ms.volPct], ["Market: choppiness", ms.whip]]) {
    if (Number.isFinite(v) && v !== 50) out[name] = side * clamp((v - 50) / 50, -1, 1);
  }
  return out;
}
// Results learned before market conditions were added: teach those weights from the saved readings, once each.
function learnMarketPast(p) {
  p.mk = true;
  const m = mem.markets[p.symbol + "|" + p.interval], mv = marketVotes(p.zBase, p.ms);
  if (!m || !Object.keys(mv).length) return false;
  const y = (p.outcome === "WIN") === (p.direction === "UP") ? 1 : 0;
  let s = p.zBase + m.b;
  for (const x of p.strategies || []) if (x.vote) s += (m.d[x.name] || 0) * x.vote;
  for (const k of Object.keys(mv)) s += (m.d[k] || 0) * mv[k];
  const err = sig(s) - y;
  for (const k of Object.keys(mv)) { const d = m.d[k] || 0; m.d[k] = clamp(d - LR_DIR * (err * mv[k] + L2 * d), -CAP_MKT, CAP_MKT); }
  return true;
}

const sig = z => 1 / (1 + Math.exp(-z));
const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
const r3 = v => +Number(v).toFixed(3);
const isOff = () => String(process.env.LEARNED_MEMORY || "").toLowerCase() === "off";
const dirOff = () => String(process.env.LEARNED_DIRECTION || "").toLowerCase() === "off";

function fresh() {
  const now = new Date().toISOString();
  return {
    version: 1, createdAt: now, updatedAt: now, learnedIds: [],
    totals: { resolved: 0, wins: 0, losses: 0 },
    markets: {},                                        // "SYMBOL|interval" -> bias + strategy corrections
    reversal: { n: 0, b: 0, d: {}, bands: {} },
    strategies: {}                                      // name -> decayed fired / right
  };
}

let mem = fresh(), fromDisk = false;
try {
  const j = JSON.parse(fs.readFileSync(FILE, "utf8"));
  if (j && j.version === 1) { mem = Object.assign(fresh(), j); fromDisk = true; }
} catch (_) {}

let saveTimer = null;
let remoteLoaded = !(UP_URL && UP_TOKEN);
function save() {
  try { fs.writeFileSync(FILE, JSON.stringify(mem)); } catch (_) {}
  if (!UP_URL || !UP_TOKEN || !remoteLoaded) return;
  clearTimeout(saveTimer);
  saveTimer = setTimeout(async () => {
    try { await fetch(`${UP_URL}/set/${UP_KEY}`, { method: "POST", headers: { Authorization: `Bearer ${UP_TOKEN}` }, body: JSON.stringify(mem) }); } catch (_) {}
  }, 2000);
}

// Call once at startup. Restores the memory from Upstash if that copy is newer than the disk copy.
async function init() {
  if (remoteLoaded) return;
  try {
    const r = await fetch(`${UP_URL}/get/${UP_KEY}`, { headers: { Authorization: `Bearer ${UP_TOKEN}` } });
    const j = await r.json();
    if (!r.ok || !j || j.error) throw new Error("storage read failed");
    if (j && typeof j.result === "string") {
      const remote = JSON.parse(j.result);
      if (remote && remote.version === 1 && (!fromDisk || String(remote.updatedAt) > String(mem.updatedAt))) mem = Object.assign(fresh(), remote);
    }
    remoteLoaded = true;
  } catch (_) { const t = setTimeout(init, 30e3); if (t.unref) t.unref(); }
}

// ---------- learning ----------
function learnOne(p) {
  const wentUp = (p.outcome === "WIN") === (p.direction === "UP");
  const y = wentUp ? 1 : 0, lost = p.outcome === "LOSS" ? 1 : 0;
  mem.totals.resolved++;
  if (p.outcome === "WIN") mem.totals.wins++; else mem.totals.losses++;

  // 1) bias correction + strategy reliability for this pair and timeframe (residual on top of the model's own log-odds)
  if (Number.isFinite(p.zBase)) {
    const key = p.symbol + "|" + p.interval;
    const m = mem.markets[key] || (mem.markets[key] = { n: 0, wins: 0, b: 0, d: {}, w: 0, upPred: 0, upAct: 0 });
    const votes = {};
    for (const s of p.strategies || []) if (s.vote) votes[s.name] = s.vote;
    Object.assign(votes, marketVotes(p.zBase, p.ms));
    p.mk = true;
    let s = p.zBase + m.b;
    for (const k of Object.keys(votes)) s += (m.d[k] || 0) * votes[k];
    const err = sig(s) - y;
    m.b = clamp(m.b - LR_DIR * (err + L2 * m.b), -CAP_DIR_B, CAP_DIR_B);
    for (const k of Object.keys(votes)) {
      const dk = m.d[k] || 0;
      const cap = k.startsWith("Market: ") ? CAP_MKT : CAP_DIR_D;
      m.d[k] = clamp(dk - LR_DIR * (err * votes[k] + L2 * dk), -cap, cap);
    }
    m.n++;
    if (p.outcome === "WIN") m.wins++;
    m.w = m.w * DECAY + 1;
    m.upPred = m.upPred * DECAY + (Number.isFinite(p.pUp) ? p.pUp : 0.5);
    m.upAct = m.upAct * DECAY + y;
  }

  // strategy reliability, all markets together (for the report)
  for (const s of p.strategies || []) {
    const st = mem.strategies[s.name] || (mem.strategies[s.name] = { fired: 0, right: 0 });
    st.fired *= DECAY; st.right *= DECAY;
    if (s.vote) { st.fired += 1; if ((s.vote > 0) === wentUp) st.right += 1; }
  }

  // 3) reversal chance: did this call end on the other side of its entry price (a loss)?
  if (p.rv && Number.isFinite(p.rv.z)) {
    const R = mem.reversal, f = p.rv.f || {};
    let s = p.rv.z + R.b;
    for (const k of REV_KEYS) s += (R.d[k] || 0) * (f[k] || 0);
    const err = sig(s) - lost;
    R.b = clamp(R.b - LR_REV * (err + L2 * R.b), -CAP_REV_B, CAP_REV_B);
    for (const k of REV_KEYS) {
      const dk = R.d[k] || 0;
      R.d[k] = clamp(dk - LR_REV * (err * (f[k] || 0) + L2 * dk), -CAP_REV_D, CAP_REV_D);
    }
    R.n++;
    const band = bandOf(p.rv.pct);
    const bs = R.bands[band] || (R.bands[band] = { n: 0, lost: 0, pred: 0 });
    bs.n = bs.n * DECAY + 1; bs.lost = bs.lost * DECAY + lost; bs.pred = bs.pred * DECAY + (Number.isFinite(p.rv.pct) ? p.rv.pct : 0);
  }
}
const bandOf = pct => (pct < 35 ? "under 35%" : pct < 45 ? "35-45%" : pct < 55 ? "45-55%" : "55%+");

// Learns from every finished (WIN / LOSS) prediction in the list that it has not learned from yet.
// Returns how many it learned from. The caller should save the list afterwards (entries get learned = true).
function learnResolved(list) {
  if (isOff() || !remoteLoaded) return 0;   // not before the saved memory is back, or the lesson would be overwritten
  const seen = new Set(mem.learnedIds);
  let count = 0;
  for (const p of list) {
    if (p.learned && !p.mk && remoteLoaded && (p.outcome === "WIN" || p.outcome === "LOSS") && p.ms) { if (learnMarketPast(p)) count++; continue; }
    if (p.learned || (p.outcome !== "WIN" && p.outcome !== "LOSS")) continue;
    p.learned = true;
    const key = p.id + "|" + p.symbol + "|" + p.interval;
    if (seen.has(key)) continue;
    learnOne(p);
    seen.add(key); mem.learnedIds.push(key); count++;
  }
  if (mem.learnedIds.length > 4000) mem.learnedIds = mem.learnedIds.slice(-3000);
  if (count) { mem.updatedAt = new Date().toISOString(); save(); }
  return count;
}

// ---------- applying what was learned ----------
// z = the model's log-odds (after its own live-results shrink). votes = { strategyName: +1 | -1 | 0 }.
function directionAdjust(symbol, interval, z, votes, ms) {
  votes = { ...votes, ...marketVotes(z, ms) };
  const none = { z, adj: 0, ramp: 0, n: 0, applied: false };
  if (isOff() || dirOff()) return none;
  const m = mem.markets[symbol + "|" + interval];
  if (!m || !m.n) return none;
  const ramp = Math.min(1, m.n / DIR_FULL_AT);
  let a = m.b;
  for (const k of Object.keys(votes || {})) if (votes[k]) a += (m.d[k] || 0) * votes[k];
  const adj = ramp * a;
  return { z: z + adj, adj: +adj.toFixed(4), ramp: +ramp.toFixed(2), n: m.n, applied: Math.abs(adj) > 1e-9 };
}

function reversalParams() {
  const R = mem.reversal;
  return { n: R.n, ramp: isOff() ? 0 : Math.min(1, R.n / REV_FULL_AT), intercept: R.b, delta: R.d };
}

// ---------- reports ----------
function status() {
  const t = mem.totals;
  return {
    enabled: !isOff(), directionLearningEnabled: !isOff() && !dirOff(),
    learnedFromResults: t.resolved, wins: t.wins, losses: t.losses,
    hitRatePct: t.resolved ? +((t.wins / t.resolved) * 100).toFixed(1) : null,
    marketsLearned: Object.keys(mem.markets).length, startedAt: mem.createdAt, lastLearnedAt: mem.updatedAt,
    permanentStorage: Boolean(UP_URL && UP_TOKEN) ? "Upstash (survives restarts)" : "server disk only (free hosts can wipe it on restart; set the Upstash variables to keep it forever)",
    note: "Starts identical to the plain model. Corrections phase in slowly (full strength after 100 results per market for direction, 150 for reversal) and never stop updating."
  };
}

function report(symbol, interval) {
  const m = mem.markets[symbol + "|" + interval];
  const R = mem.reversal;
  const strat = Object.entries(mem.strategies).map(([name, s]) => ({
    name, recentSignals: r3(s.fired), hitRatePct: s.fired >= 5 ? +((s.right / s.fired) * 100).toFixed(1) : null
  }));
  return {
    ...status(),
    thisMarket: m ? {
      resultsLearned: m.n, hitRatePct: m.n ? +((m.wins / m.n) * 100).toFixed(1) : null,
      biasCorrection: r3(m.b),
      callsLeanedUpPct: m.w ? +((m.upPred / m.w) * 100).toFixed(1) : null,
      marketWentUpPct: m.w ? +((m.upAct / m.w) * 100).toFixed(1) : null,
      strategyCorrections: Object.entries(m.d).map(([name, v]) => ({ name, correction: r3(v) })).sort((a, b) => Math.abs(b.correction) - Math.abs(a.correction)),
      phasedInAtPct: Math.round(Math.min(1, m.n / DIR_FULL_AT) * 100)
    } : { resultsLearned: 0, note: "Nothing learned yet for this pair and timeframe. Calls are the plain model until real results arrive." },
    reversalLearning: {
      resultsLearned: R.n, phasedInAtPct: Math.round(Math.min(1, R.n / REV_FULL_AT) * 100),
      baseCorrection: r3(R.b), weightCorrections: REV_KEYS.map(k => ({ factor: k, correction: r3(R.d[k] || 0) })),
      calibration: Object.entries(R.bands).map(([band, b]) => ({
        band, results: r3(b.n), averagePredictedPct: b.n ? +(b.pred / b.n).toFixed(1) : null, actualReversalPct: b.n ? +((b.lost / b.n) * 100).toFixed(1) : null
      }))
    },
    strategyReliabilityAllMarkets: strat
  };
}

module.exports = { init, learnResolved, directionAdjust, reversalParams, status, report, REV_KEYS };
