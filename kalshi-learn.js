"use strict";
// kalshi-learn.js - learns from every BTC/USD prediction graded against the Kalshi BTC 15-min round it was made in.
//
// It never changes the bot's internal model, scoreboard log, reversal chance or existing learned memory.
// USING WHAT IT LEARNED (only for BTC/USD while a Kalshi round is open): the learned call replaces the model's call ONLY
// when it has PROVEN it is better on real Kalshi results: over its last 200 graded calls (at least 100), each one made
// before it learned from that round, the learned lean was right more often than the model's own call on the same
// rounds, with 95% confidence (Wilson lower bound above the model's rate and above 50%), AND it leans at least 55/45
// this round. If its record slips, it switches itself back off and the model's call is used again. So it can only
// take over when it is measurably better.
//
// For every prediction made while a Kalshi round is open it remembers (forever):
//   - the call, confidence, BTC price, Kalshi target, Up % / Down % at that moment, time left in the round,
//     times each side went past 30% or 40% and came back into 30-40% so far, each side's flip % over the last 45 min
//     and the last hour, every strategy signal with its reason, and the reversal chance with its factors
// When that round settles it grades it: WIN if the bot's direction is the side Kalshi settled at 100%, else LOSS, and
// writes down WHY: the advantages it had (signals that pointed at the real winner) and the mistakes it made
// (signals it followed that pointed the wrong way, going with or against the Kalshi favorite, ignoring a high
// reversal chance).
// Then it learns: an online logistic model of "Up wins this Kalshi round" from all of those inputs is updated on every
// result, forever, and each signal's real right/wrong record on Kalshi is kept. Its learned lean for the current round
// is shown next to the prediction, and its own hit rate is tracked so you can see whether it is getting better.
//
// KALSHI TARGET CALL: Kalshi's question is "will BTC finish at or above the target price when the round ends?", not
// "above the current price". So for every BTC/USD prediction during a round it works out the chance BTC finishes above
// the target from three real numbers: how far BTC is from the target right now, how many minutes are left, and how much
// BTC really moves per minute (last 60 one-minute candles). Kalshi settles on a 60-second average, which is allowed for.
// That gives the Kalshi call (UP = finish above target, DOWN = below). The learned call replaces it ONLY when it has
// proven better than the target call on real Kalshi results (same proof rules as below). Every target call is graded
// against the real Kalshi result, and it checks how often its "70%" calls really win, etc.
//
// ALL-IN VERDICT: the bot's OWN answer to "will BTC finish above or below Kalshi's target when the round ends?",
// built in layers from the time left in the round:
//   1. distance math: distance to the target, minutes left, real 1-minute volatility
//   2. history pattern model (kalshi-brain.js): trained on thousands of real past 15-min BTC windows (momentum, RSI,
//      volatility shift, range position, trend, speed vs time left); used only if it beat distance math on unseen windows
//   3. the bot's main call, weighted by how accurate it has PROVEN to be on unseen candles, projected over the time left
//   4. live learning from every graded round, forever, on everything else the bot reads: every strategy signal, the
//      bot's learned memory correction, reversal chance, higher-timeframe trend, live movement, trending vs ranging,
//      real order book + trade flow, funding rate, liquidations, the 30-40% come-back counts and the 45-min / 1-hour
//      flip rates.
// It does NOT follow the Kalshi crowd price (what's higher on Kalshi is not an input; it is only shown next to the
// verdict for comparison). Own right / wrong record and %, and its real record at each confidence level.
// CROSS-SHARING: the same inputs (outside data, learned memory, history model, tree model, market state, flips) also
// feed the Kalshi learned lean, which can take over the main UP/DOWN call once it has PROVEN it is better (see gate).
// It does not change any other call.
//
// Storage: kalshi-learning.json on disk + Upstash (same UPSTASH_REDIS_REST_URL / TOKEN), records saved in chunks of
// 500 so every result can be kept.
// Endpoint: /api/kalshi-learning

const fs = require("fs");
const path = require("path");

const FILE = path.join(__dirname, "kalshi-learning.json");
const UP_URL = process.env.UPSTASH_REDIS_REST_URL, UP_TOKEN = process.env.UPSTASH_REDIS_REST_TOKEN;
const KEY = "bezelboy_kalshi_learning", CHUNK = 500;
const LR = 0.05, L2 = 0.01;

const sig = z => 1 / (1 + Math.exp(-z));
const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
const r1 = v => +Number(v).toFixed(1);

function fresh() {
  return {
    version: 1, createdAt: new Date().toISOString(), updatedAt: null,
    weights: {},                                  // feature -> learned weight
    allInWeights: {},                             // all-in verdict: feature -> learned adjustment
    totals: { resolved: 0, wins: 0, losses: 0, learnerRight: 0, learnerJudged: 0 },
    signals: {},                                  // signal name -> { pointedRight, pointedWrong }
    records: []
  };
}
let S = fresh();
try { const j = JSON.parse(fs.readFileSync(FILE, "utf8")); if (j && j.version === 1) S = Object.assign(fresh(), j); } catch (_) {}

// ---------- storage ----------
const dirtyChunks = new Set();
let saveTimer = null;
function save(changedIndex) {
  S.updatedAt = new Date().toISOString();
  if (changedIndex != null) dirtyChunks.add(Math.floor(changedIndex / CHUNK));
  try { fs.writeFileSync(FILE, JSON.stringify(S)); } catch (_) {}
  if (!UP_URL || !UP_TOKEN) return;
  clearTimeout(saveTimer);
  saveTimer = setTimeout(async () => {
    const set = (k, v) => fetch(`${UP_URL}/set/${k}`, { method: "POST", headers: { Authorization: `Bearer ${UP_TOKEN}` }, body: JSON.stringify(v) });
    try {
      const { records, ...meta } = S;
      await set(KEY + "_meta", { ...meta, recordCount: records.length });
      for (const c of [...dirtyChunks]) {
        await set(`${KEY}_records_${c}`, records.slice(c * CHUNK, (c + 1) * CHUNK));
        dirtyChunks.delete(c);
      }
    } catch (_) {}
  }, 2000);
}
async function init() {
  if (!UP_URL || !UP_TOKEN) return;
  const get = async k => {
    const r = await fetch(`${UP_URL}/get/${k}`, { headers: { Authorization: `Bearer ${UP_TOKEN}` } });
    const j = await r.json();
    return j && typeof j.result === "string" ? JSON.parse(j.result) : null;
  };
  try {
    const meta = await get(KEY + "_meta");
    if (!meta || meta.version !== 1 || String(meta.updatedAt) <= String(S.updatedAt)) return;
    const records = [];
    for (let c = 0; c * CHUNK < meta.recordCount; c++) records.push(...((await get(`${KEY}_records_${c}`)) || []));
    delete meta.recordCount;
    S = Object.assign(fresh(), meta, { records });
    try { fs.writeFileSync(FILE, JSON.stringify(S)); } catch (_) {}
  } catch (_) {}
}

// ---------- Kalshi target call ----------
function erf(x) {
  const t = 1 / (1 + 0.3275911 * Math.abs(x));
  const y = 1 - (((((1.061405429 * t - 1.453152027) * t) + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t * Math.exp(-x * x);
  return x >= 0 ? y : -y;
}
const normCdf = x => 0.5 * (1 + erf(x / Math.SQRT2));
const money = v => "$" + Number(v).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });

// Chance BTC finishes at or above Kalshi's target. Never throws; returns { available:false, reason } if it can't tell.
async function targetCall({ deps, symbol, price, L, now }) {
  try {
    if (!L || L.target == null || !price || !L.closeTime) return { available: false, reason: "Kalshi did not give a target price for this round." };
    const target = Number(L.target), minutesLeft = (Date.parse(L.closeTime) - now) / 60e3;
    if (!(minutesLeft > 0)) return { available: false, reason: "This Kalshi round is already closing." };
    let sigma = null;
    try {
      const cs = await deps.getCandles(symbol, "1min");
      const c = (cs || []).slice(-61).map(x => x.c).filter(v => v > 0);
      const rets = [];
      for (let i = 1; i < c.length; i++) rets.push(Math.log(c[i] / c[i - 1]));
      if (rets.length >= 20) {
        const m = rets.reduce((a, b) => a + b, 0) / rets.length;
        sigma = Math.sqrt(rets.reduce((a, b) => a + (b - m) ** 2, 0) / (rets.length - 1));
      }
    } catch (_) {}
    if (!sigma) return { available: false, reason: "Could not read BTC's 1-minute moves right now, so the chance vs the target was not worked out." };
    // Kalshi settles on the average of the last 60 seconds: that average moves a little less than the final tick.
    const tEff = Math.max(minutesLeft - 2 / 3, 1 / 3);
    const spread = sigma * Math.sqrt(tEff);
    const z = Math.log(price / target) / spread;
    const pUp = normCdf(z);
    const direction = pUp >= 0.5 ? "UP" : "DOWN";
    const distance = price - target, typicalMove = price * spread;
    return {
      available: true, target, price: +price, distance: +distance.toFixed(2), minutesLeft: r1(minutesLeft),
      typicalMoveDollars: +typicalMove.toFixed(2), z: +z.toFixed(3),
      chanceUpPct: r1(pUp * 100), direction, chancePct: r1(Math.max(pUp, 1 - pUp) * 100),
      explain: `BTC is ${money(Math.abs(distance))} ${distance >= 0 ? "above" : "below"} the ${money(target)} target with ${r1(minutesLeft)} min left. ` +
        `BTC's typical move over that time right now is about ${money(typicalMove)}, so the chance it finishes ${direction === "UP" ? "at or above" : "below"} the target is ${r1(Math.max(pUp, 1 - pUp) * 100)}%.`,
      note: "Uses the bot's exchange price; Kalshi settles on the CF Benchmarks index, which can differ by a few dollars."
    };
  } catch (_) { return { available: false, reason: "Target chance unavailable." }; }
}

// ---------- features ----------
const flipFeat = (h, k) => (h && Number.isFinite(h[k]) ? (h[k] - 50) / 50 : 0);
// Flip percentages for each side from the Kalshi snapshot: of the rounds where that side came back into 30-40%, how
// often it still won. Last 45 min and last hour.
function flipHistFrom(kalshi) {
  const g = (w, side) => {
    const st = kalshi && kalshi[w] && kalshi[w].stats && kalshi[w].stats[side];
    return st && st.flipPctWhenItDropped != null ? st.flipPctWhenItDropped : null;
  };
  return { up45: g("last45Min", "up"), down45: g("last45Min", "down"), up60: g("lastHour", "up"), down60: g("lastHour", "down") };
}
function features(rec) {
  const bot = rec.direction === "UP" ? 1 : -1;
  const f = {
    bias: 1,
    botCall: bot,
    botConfidence: Number.isFinite(rec.pUp) ? (rec.pUp - 0.5) * 2 : 0,
    kalshiPrice: rec.upPct != null ? (rec.upPct - 50) / 50 : 0,
    timeLeft: rec.minutesLeft != null ? clamp(rec.minutesLeft / 15, 0, 1) * bot : 0,
    dropsSoFar: clamp(((rec.upDipsSoFar || 0) - (rec.downDipsSoFar || 0)) / 3, -1, 1),
    reversalChance: rec.reversalPct != null ? bot * (50 - rec.reversalPct) / 50 : 0,
    // shared with every learner in the app: outside data, learned memory, history model, market state, tree model
    orderFlow: Number.isFinite(rec.orderFlow) ? clamp(rec.orderFlow, -1, 1) : 0,
    fundingCrowding: Number.isFinite(rec.funding8hPct) ? clamp(rec.funding8hPct / 0.03, -1, 1) : 0,
    liquidations: Number.isFinite(rec.liqNet) ? clamp(rec.liqNet * (rec.liqShare || 0) / 0.1, -1, 1) : 0,
    openInterestChange: Number.isFinite(rec.oiChangePct) ? clamp(rec.oiChangePct / 5, -1, 1) : 0,
    treeModelLean: Number.isFinite(rec.gbmLean) ? clamp(rec.gbmLean, -1, 1) : 0,
    eventRiskWithCall: rec.eventRisk ? bot : 0,
    learnedMemoryCorrection: Number.isFinite(rec.memoryAdj) ? clamp(rec.memoryAdj, -1, 1) : 0,
    historyPattern: Number.isFinite(rec.histZ) ? clamp(rec.histZ, -2, 2) / 2 : 0,
    higherTimeframe: Number.isFinite(rec.htfBias) ? clamp(rec.htfBias, -1, 1) : 0,
    liveMovement: rec.liveMove || 0,
    trendingWithCall: rec.regime === "trending" ? bot : 0,
    rangingWithCall: rec.regime === "ranging" ? bot : 0,
    targetDistance: Number.isFinite(rec.targetZ) ? clamp(rec.targetZ, -4, 4) / 2 : 0,
    targetChance: Number.isFinite(rec.targetUpPct) ? (rec.targetUpPct - 50) / 50 : 0,
    // How often each side came back into 30-40% and still won, over the last 45 min and the last hour (0 if none yet)
    upFlipRate45m: flipFeat(rec.flipHist, "up45"), downFlipRate45m: flipFeat(rec.flipHist, "down45"),
    upFlipRate1h: flipFeat(rec.flipHist, "up60"), downFlipRate1h: flipFeat(rec.flipHist, "down60")
  };
  for (const s of rec.strategies || []) if (s.vote) f["strategy: " + s.name] = s.vote;
  for (const [tf, a] of Object.entries(rec.analyzers || {})) if (a && a.vote) f["analyzer " + tf] = a.vote;
  return f;
}
function leanUp(f) {
  let z = 0;
  for (const [k, v] of Object.entries(f)) z += (S.weights[k] || 0) * v;
  return sig(z);
}

// Inputs from the rest of the bot (its learned memory, higher timeframe, market state) for the all-in verdict.
function extraInputs(r) {
  const ms = r.marketState || {}, mv = ms.movement || {};
  return {
    memoryAdj: r.learnedDir && Number.isFinite(r.learnedDir.adj) ? r.learnedDir.adj : null,
    htfBias: Number.isFinite(r.htfBias) ? r.htfBias : null,
    liveMove: mv.direction === "rising" ? 1 : mv.direction === "falling" ? -1 : 0,
    regime: ms.regime || null,
    ...outsideInputs(r)
  };
}
// Real outside data the bot already reads: order book + trade flow, funding rate, liquidations.
function outsideInputs(r) {
  const u = r.upgradesInfo || {}, of = u.orderFlow || {}, dv = u.derivatives || {}, lq = dv.liquidations || {};
  return {
    orderFlow: of.available && Number.isFinite(of.signal) ? of.signal : null,
    funding8hPct: dv.available && Number.isFinite(dv.fundingRate8hPct) ? dv.fundingRate8hPct : null,
    liqNet: dv.available && Number.isFinite(lq.net) ? lq.net : null, liqShare: Number.isFinite(lq.shareOfVolume) ? lq.shareOfVolume : null,
    oiChangePct: dv.available && dv.openInterestChange && Number.isFinite(dv.openInterestChange.pct) ? dv.openInterestChange.pct : null,
    gbmLean: u.gbm && u.gbm.leans && Number.isFinite(u.gbm.confidencePct) ? (u.gbm.leans === "UP" ? 1 : -1) * (u.gbm.confidencePct - 50) / 50 : null,
    analyzers: r.analyzers || null,
    eventRisk: u.events && u.events.available && Array.isArray(u.events.flagged) && u.events.flagged.length ? 1 : 0
  };
}
// Layer 3: the bot's main call as a push, weighted by its PROVEN accuracy on unseen candles, projected over the time
// left (a call for the next h minutes says nothing beyond h). A coin-flip record adds almost nothing.
function modelPrior(r, interval, minutesLeft) {
  try {
    const ev = r.evalResult, acc = ev && ev.ok && Number.isFinite(ev.unseenAccuracyPct) ? ev.unseenAccuracyPct / 100 : 0.5;
    const pEff = clamp(0.5 + Math.max(0, acc - 0.5), 0.5, 0.65);
    const h = { "1min": 1, "5min": 5, "15min": 15, "30min": 30, "45min": 45, "1h": 60, "4h": 240 }[interval] || 15;
    const T = Math.max(minutesLeft || 1, 1 / 3);
    const q = Math.sqrt(2) * erfinv(2 * pEff - 1);           // inverse normal of pEff
    const z = (r.up ? 1 : -1) * q * Math.sqrt(h) * Math.min(T, h) / h / Math.sqrt(T);
    return { z: +z.toFixed(4), provenAccuracyPct: r1(acc * 100), direction: r.up ? "UP" : "DOWN" };
  } catch (_) { return { z: 0, provenAccuracyPct: null }; }
}
function erfinv(x) {
  const a = 0.147, ln = Math.log(1 - x * x), t = 2 / (Math.PI * a) + ln / 2;
  return Math.sign(x) * Math.sqrt(Math.sqrt(t * t - ln / a) - t);
}

// ---------- all-in verdict ----------
const AI_LR = 0.03, AI_L2 = 0.01;
const logit = p => { const q = clamp(p, 0.001, 0.999); return Math.log(q / (1 - q)); };
function allInFeatures(rec) {
  const f = features(rec);      // everything the Kalshi learner tracks (strategies, flips, counts, outside data, ...)
  delete f.kalshiPrice; delete f.targetDistance; delete f.targetChance; delete f.historyPattern; // no crowd-following; distance and history are layers 1-2
  const bot = rec.direction === "UP" ? 1 : -1;
  const tl = rec.minutesLeft != null ? clamp(rec.minutesLeft / 15, 0, 1) : 0.5;
  f.modelCallTimesTimeLeft = (Number.isFinite(rec.pUp) ? (rec.pUp - 0.5) * 2 : 0) * Math.sqrt(tl);
  return f;
}
// Starting point: the target math; if it is unavailable, the Kalshi crowd price; else 50/50.
function allInAnchor(rec) {
  if (Number.isFinite(rec.targetUpPct)) return { p: rec.targetUpPct / 100, from: "target math" };
  if (Number.isFinite(rec.upPct)) return { p: rec.upPct / 100, from: "Kalshi price" };
  return { p: 0.5, from: "50/50" };
}
const allInOffset = rec => logit(allInAnchor(rec).p) + (Number.isFinite(rec.histZ) ? rec.histZ : 0) + (Number.isFinite(rec.modelPriorZ) ? rec.modelPriorZ : 0);
// How often the all-in verdict was really right at each confidence level ("its 70-80% calls were right X%").
function allInCalibration() {
  const done = S.records.filter(x => x.allInOutcome && x.allInUpPct != null);
  const bands = [[50, 60], [60, 70], [70, 80], [80, 90], [90, 101]];
  return bands.map(([lo, hi]) => {
    const inB = done.filter(x => { const c = Math.max(x.allInUpPct, 100 - x.allInUpPct); return c >= lo && c < hi; });
    const right = inB.filter(x => x.allInOutcome === "WIN").length;
    return { band: `${lo}-${Math.min(hi, 100)}%`, lo, hi, calls: inB.length, rightPct: inB.length ? r1((right / inB.length) * 100) : null };
  });
}
// The live-learning layer only changes the verdict once it has PROVEN it helps: over the last 200 graded rounds (at
// least 50), its probabilities (saved BEFORE each result was known) were clearly better than the verdict without it, by
// at least 2 standard errors. Until then, and whenever that stops being true, it keeps learning in the background only.
function liveLearningProof() {
  const byRound = new Map();
  for (const x of S.records) {
    if (!x.winner || !Number.isFinite(x.allInBaseUpPct) || !Number.isFinite(x.allInShadowUpPct)) continue;
    const y = x.winner === "UP" ? 1 : 0;
    const loss = pct => -Math.log(clamp(y ? pct / 100 : 1 - pct / 100, 0.001, 1));
    const a = byRound.get(x.ticker) || { sum: 0, n: 0 };     // several calls in one round count as one round
    a.sum += loss(x.allInBaseUpPct) - loss(x.allInShadowUpPct); a.n++;
    byRound.set(x.ticker, a);
  }
  const d = [...byRound.values()].slice(-200).map(a => a.sum / a.n), n = d.length;
  const mean = n ? d.reduce((a, b) => a + b, 0) / n : 0;
  const sd = n > 1 ? Math.sqrt(d.reduce((a, b) => a + (b - mean) ** 2, 0) / (n - 1)) : 0;
  return { proven: n >= 50 && sd > 0 && mean / (sd / Math.sqrt(n)) >= 2, rounds: n, needed: 50 };
}
function allInVerdict(rec, target, brain, prior, L) {
  const a = allInAnchor(rec), f = allInFeatures(rec);
  const z1 = logit(a.p), z2 = z1 + (rec.histZ || 0), z3 = z2 + (rec.modelPriorZ || 0);
  let z = z3;
  const contrib = [];
  for (const [k, v] of Object.entries(f)) {
    const c = (S.allInWeights[k] || 0) * v;
    z += c;
    if (Math.abs(c) > 0.02) contrib.push({ input: k, pushPts: r1((sig(z3 + c) - sig(z3)) * 100) });
  }
  const proof = liveLearningProof(), shadowUp = sig(z);
  const pUp = proof.proven ? shadowUp : sig(z3), direction = pUp >= 0.5 ? "UP" : "DOWN";
  contrib.sort((x, y) => Math.abs(y.pushPts) - Math.abs(x.pushPts));
  const n = S.records.filter(x => x.allInOutcome).length;
  const pts = (from, to) => r1((sig(to) - sig(from)) * 100);
  const steps = [
    { step: "BTC price vs target", detail: a.from === "target math"
        ? `${r1(a.p * 100)}% Up from the bot's own math: real BTC price vs the target, minutes left and BTC's real volatility (not Kalshi's odds)`
        : `${r1(a.p * 100)}% Up (${a.from}; the bot's own target math was unavailable this time)` },
    brain && brain.available && brain.model
      ? { step: "History pattern model", detail: brain.model.beatsDistanceMath
          ? `${pts(z1, z2) >= 0 ? "+" : ""}${pts(z1, z2)} pts toward Up (tested on ${brain.model.unseenTest.windows} past windows it never saw: right ${brain.model.unseenTest.rightPct}% vs distance math ${brain.model.unseenTest.distanceMathRightPct}%)`
          : `no push: on ${brain.model.unseenTest.windows} unseen past windows it did not beat distance math (${brain.model.unseenTest.rightPct}% vs ${brain.model.unseenTest.distanceMathRightPct}%), so it adds nothing`,
          pushes: brain.pushes || [] }
      : { step: "History pattern model", detail: (brain && brain.reason) || "not available this time" },
    { step: "Bot's main call", detail: prior ? `${prior.direction}, proven ${prior.provenAccuracyPct}% right on unseen candles: ${pts(z2, z3) >= 0 ? "+" : ""}${pts(z2, z3)} pts toward Up` : "not available" },
    { step: "Live learning", detail: proof.proven
        ? `${pts(z3, z) >= 0 ? "+" : ""}${pts(z3, z)} pts toward Up (proven to help over ${proof.rounds} rounds)`
        : n ? `learning from ${n} graded calls; not changing the verdict until it proves it helps (${proof.rounds} of at least ${proof.needed} rounds)` : "nothing learned yet: starts after the first graded round" }
  ];
  const conf = Math.max(pUp, 1 - pUp) * 100;
  const band = allInCalibration().find(b => conf >= b.lo && conf < b.hi);
  // Reversal: the side that is ahead right now (BTC above the target = Up is ahead) ends up losing.
  const ahead = Number.isFinite(rec.targetZ) ? (rec.targetZ >= 0 ? "UP" : "DOWN") : null;
  const reversalPct = ahead ? r1((ahead === "UP" ? 1 - pUp : pUp) * 100) : null;
  return {
    direction, chanceUpPct: r1(pUp * 100), chancePct: r1(conf),
    trackRecordAtThisLevel: band ? { band: band.band, calls: band.calls, rightPct: band.rightPct } : null,
    aheadNow: ahead, reversalChancePct: reversalPct,
    kalshiCrowd: L && L.upPct != null ? { upPct: L.upPct, downPct: L.downPct, used: false } : null,
    minutesLeft: Number.isFinite(rec.minutesLeft) ? r1(rec.minutesLeft) : null, closeTime: L ? L.closeTime : null,
    startedFrom: a.from, startUpPct: r1(a.p * 100), learnedFrom: n, steps,
    biggestPushes: proof.proven ? contrib.slice(0, 5) : [],
    baseUpPct: r1(sig(z3) * 100), shadowUpPct: r1(shadowUp * 100),
    text: `BTC finishes ${direction === "UP" ? "AT OR ABOVE" : "BELOW"} ${target != null ? money(target) : "the target"} by the end of this round: ${r1(Math.max(pUp, 1 - pUp) * 100)}%.`
  };
}
function learnAllIn(rec) {
  const f = allInFeatures(rec), y = rec.winner === "UP" ? 1 : 0;
  let z = allInOffset(rec);
  for (const [k, v] of Object.entries(f)) z += (S.allInWeights[k] || 0) * v;
  const err = sig(z) - y;
  for (const [k, v] of Object.entries(f)) {
    const wk = S.allInWeights[k] || 0;
    S.allInWeights[k] = clamp(wk - AI_LR * (err * v + AI_L2 * wk), -3, 3);
  }
}
function allInRecord() {
  const d = S.records.filter(x => x.allInOutcome);
  const right = d.filter(x => x.allInOutcome === "WIN").length;
  const last = d.slice(-100), lr = last.filter(x => x.allInOutcome === "WIN").length;
  return { graded: d.length, right, wrong: d.length - right, rightPct: d.length ? r1((right / d.length) * 100) : null,
    last100RightPct: last.length ? r1((lr / last.length) * 100) : null };
}

// ---------- recording ----------
// Called right after a BTC/USD prediction. Never throws into the prediction.
function record({ r, interval, direction, now, kalshi, finalDirection, decidedBy, tc, kalshiCall, allIn, allInLayers }) {
  try {
    const L = kalshi && kalshi.live;
    if (!L || !L.ticker) return null;
    const dup = S.records.find(x => x.ticker === L.ticker && x.interval === interval && now - x.askedAt < 60e3);
    const rec = dup || {
      id: now, askedAt: now, interval, direction,
      ticker: L.ticker, closeTime: L.closeTime, kalshiTarget: L.target,
      upPct: L.upPct, downPct: L.downPct,
      minutesLeft: L.closeTime ? r1((Date.parse(L.closeTime) - now) / 60e3) : null,
      upDipsSoFar: L.upTimesDroppedTo30to40SoFar || 0, downDipsSoFar: L.downTimesDroppedTo30to40SoFar || 0,
      btcPrice: r.price, pUp: +r.p.toFixed(4), confidence: +r.confidence.toFixed(4),
      strategies: (r.strategies || []).map(s => ({ name: s.name, vote: s.signal === "UP" ? 1 : s.signal === "DOWN" ? -1 : 0, why: s.why || s.detail || null })),
      reversalPct: r.rev && r.rev.info ? r.rev.info.chancePct : null,
      reversalFactors: r.rev && r.rev.info && r.rev.info.factors ? r.rev.info.factors.map(x => ({ name: x.name, effectPoints: x.effectPoints, detail: x.detail })) : [],
      finalDirection: finalDirection || direction, decidedBy: decidedBy || "model",
      targetDirection: tc && tc.available ? tc.direction : null, targetUpPct: tc && tc.available ? tc.chanceUpPct : null,
      targetZ: tc && tc.available ? tc.z : null, minutesLeftExact: tc && tc.available ? tc.minutesLeft : null,
      kalshiCallDirection: kalshiCall ? kalshiCall.direction : (finalDirection || direction), kalshiCallBy: kalshiCall ? kalshiCall.by : (decidedBy || "model"),
      kalshiCallChancePct: kalshiCall ? kalshiCall.chancePct : null,
      targetOutcome: null, kalshiCallOutcome: null,
      flipHist: flipHistFrom(kalshi),
      ...extraInputs(r),
      allInDirection: allIn ? allIn.direction : null, allInUpPct: allIn ? allIn.chanceUpPct : null, allInOutcome: null,
      allInBaseUpPct: allIn ? allIn.baseUpPct : null, allInShadowUpPct: allIn ? allIn.shadowUpPct : null,
      histZ: allInLayers ? allInLayers.histZ : 0, modelPriorZ: allInLayers ? allInLayers.modelPriorZ : 0,
      winner: null, outcome: null, modelOutcome: null, why: null
    };
    if (!dup) {
      rec.learnedLeanUpPct = r1(leanUp(features(rec)) * 100);   // histZ is already on rec (set below via allInLayers)
      rec.learnedFromAtTheTime = S.totals.resolved;
      S.records.push(rec);
      save(S.records.length - 1);
    }
    return rec;
  } catch (_) { return null; }
}

// ---------- using what it learned ----------
const GATE_WINDOW = 200, GATE_MIN = 100, GATE_TRAINED_AFTER = 30, LEAN_MIN = 0.05;
function wilsonLow(k, n, z = 1.96) {
  if (!n) return 0;
  const p = k / n, d = 1 + z * z / n;
  return (p + z * z / (2 * n) - z * Math.sqrt(p * (1 - p) / n + z * z / (4 * n * n))) / d;
}
// baseline "model": learned lean vs the model's own call. baseline "target": learned lean vs the Kalshi target call.
function gate(baseline = "model") {
  const judged = S.records.filter(x => x.winner && x.learnedLeanUpPct != null && x.learnedFromAtTheTime >= GATE_TRAINED_AFTER &&
    (baseline !== "target" || x.targetDirection)).slice(-GATE_WINDOW);
  const n = judged.length;
  const leanRight = judged.filter(x => (x.learnedLeanUpPct >= 50) === (x.winner === "UP")).length;
  const modelRight = judged.filter(x => (baseline === "target" ? x.targetDirection : x.direction) === x.winner).length;
  const leanPct = n ? leanRight / n : null, modelPct = n ? modelRight / n : null, low = wilsonLow(leanRight, n);
  const proven = n >= GATE_MIN && low > modelPct && low > 0.5;
  return {
    proven, graded: n, needed: GATE_MIN, comparedWith: baseline === "target" ? "target call" : "model call",
    learnedRightPct: leanPct == null ? null : r1(leanPct * 100),
    modelRightPct: modelPct == null ? null : r1(modelPct * 100),
    learnedWorstCasePct: n ? r1(low * 100) : null
  };
}
// Decides the final call for this Kalshi round. Model call unless the learned call has proven better (see top).
function decide({ r, interval, direction, now, kalshi, tc, brain }) {
  const none = { direction, confidencePct: +(r.confidence * 100).toFixed(1), decidedBy: "model", gate: null };
  try {
    const L = kalshi && kalshi.live;
    if (!L || !L.ticker) return none;
    const probe = {
      direction, pUp: r.p, upPct: L.upPct, minutesLeft: L.closeTime ? (Date.parse(L.closeTime) - now) / 60e3 : null,
      upDipsSoFar: L.upTimesDroppedTo30to40SoFar || 0, downDipsSoFar: L.downTimesDroppedTo30to40SoFar || 0,
      reversalPct: r.rev && r.rev.info ? r.rev.info.chancePct : null,
      strategies: (r.strategies || []).map(s => ({ name: s.name, vote: s.signal === "UP" ? 1 : s.signal === "DOWN" ? -1 : 0 })),
      targetZ: tc && tc.available ? tc.z : null, targetUpPct: tc && tc.available ? tc.chanceUpPct : null,
      flipHist: flipHistFrom(kalshi), ...extraInputs(r)
    };
    const prior = modelPrior(r, interval, probe.minutesLeft);
    probe.histZ = brain && brain.available ? brain.z || 0 : 0;
    probe.modelPriorZ = prior.z;
    const lean = leanUp(features(probe)), g = gate();
    const leanDir = lean >= 0.5 ? "UP" : "DOWN", leanConf = r1(Math.max(lean, 1 - lean) * 100);
    const out = { ...none, gate: g, learnedLeanUpPct: r1(lean * 100) };
    out.kalshiCall = kalshiCallFrom(lean, tc);
    probe.learnedLeanUpPct = r1(lean * 100);
    out.allIn = allInVerdict(probe, L.target, brain, prior, L);
    out.allInLayers = { histZ: probe.histZ, modelPriorZ: probe.modelPriorZ };
    if (!g.proven) {
      out.reason = g.graded < GATE_MIN
        ? `Model call used. The learned call needs ${GATE_MIN} graded Kalshi rounds to prove itself (has ${g.graded}).`
        : `Model call used. The learned call has not proven better: right ${g.learnedRightPct}% vs model ${g.modelRightPct}% over the last ${g.graded} rounds.`;
      return out;
    }
    if (Math.abs(lean - 0.5) < LEAN_MIN) { out.reason = `Model call used. The learned call is proven but too unsure this round (${out.learnedLeanUpPct}% Up).`; return out; }
    out.direction = leanDir; out.confidencePct = leanConf; out.decidedBy = "learned";
    out.reason = `Learned Kalshi call used: right ${g.learnedRightPct}% vs model ${g.modelRightPct}% over the last ${g.graded} rounds (worst case ${g.learnedWorstCasePct}%).` +
      (leanDir !== direction ? ` It overrode the model's ${direction} (the accuracy and reversal numbers on this card are about the model's ${direction} call).` : ` It agrees with the model.`);
    return out;
  } catch (_) { return none; }
}

// The call for the Kalshi bet: the target call, unless the learned call has proven better than the target call.
function kalshiCallFrom(lean, tc) {
  if (!tc || !tc.available) return null;
  const g = gate("target");
  const base = { direction: tc.direction, chancePct: tc.chancePct, by: "target", gate: g };
  if (!g.proven) {
    base.reason = g.graded < GATE_MIN
      ? `Target call used. The learned call needs ${GATE_MIN} graded rounds to prove it beats the target call (has ${g.graded}).`
      : `Target call used. The learned call has not proven better: right ${g.learnedRightPct}% vs target call ${g.modelRightPct}% over the last ${g.graded} rounds.`;
    return base;
  }
  if (Math.abs(lean - 0.5) < LEAN_MIN) { base.reason = "Target call used. The learned call is proven but too unsure this round."; return base; }
  const dir = lean >= 0.5 ? "UP" : "DOWN";
  return {
    direction: dir, chancePct: r1(Math.max(lean, 1 - lean) * 100), by: "learned", gate: g,
    reason: `Learned call used: right ${g.learnedRightPct}% vs target call ${g.modelRightPct}% over the last ${g.graded} rounds (worst case ${g.learnedWorstCasePct}%).` +
      (dir !== tc.direction ? ` It overrode the target call's ${tc.direction}.` : " It agrees with the target call.")
  };
}

// How often the target call really won at each chance level (is "70%" really 70%?).
function targetCalibration() {
  const done = S.records.filter(x => x.winner && x.targetDirection && x.targetUpPct != null);
  const bands = [[50, 60], [60, 70], [70, 80], [80, 90], [90, 101]];
  return bands.map(([lo, hi]) => {
    const inB = done.filter(x => { const c = Math.max(x.targetUpPct, 100 - x.targetUpPct); return c >= lo && c < hi; });
    const won = inB.filter(x => x.targetDirection === x.winner).length;
    return { band: `${lo}-${Math.min(hi, 100)}%`, calls: inB.length, wonPct: inB.length ? r1((won / inB.length) * 100) : null };
  }).filter(b => b.calls);
}

// ---------- grading + learning ----------
function explain(rec) {
  const call = rec.kalshiCallDirection || rec.finalDirection || rec.direction;
  const won = rec.outcome === "WIN", w = rec.winner, wv = w === "UP" ? 1 : -1, bv = call === "UP" ? 1 : -1;
  const fav = rec.upPct == null || rec.upPct === 50 ? null : rec.upPct > 50 ? "UP" : "DOWN";
  const favPct = fav === "UP" ? rec.upPct : rec.downPct;
  const advantages = [], mistakes = [];
  for (const s of rec.strategies || []) {
    if (!s.vote) continue;
    const line = `${s.name} pointed ${s.vote > 0 ? "UP" : "DOWN"}${s.why ? " (" + s.why + ")" : ""}`;
    if (s.vote === wv) advantages.push(line + " - right");
    else if (s.vote === bv) mistakes.push(line + " - followed it and it was wrong");
    else mistakes.push(line + " - wrong");
  }
  if (fav) {
    if (fav === w) advantages.push(`Kalshi favored ${fav} at ${favPct}% and ${fav} won`);
    if (fav === call && !won) mistakes.push(`Went with the Kalshi favorite ${fav} at ${favPct}% but it flipped`);
    if (fav !== call && !won) mistakes.push(`Went against the Kalshi favorite ${fav} at ${favPct}%`);
    if (fav !== call && won) advantages.push(`Went against the Kalshi favorite ${fav} at ${favPct}% and was right`);
  }
  if (rec.reversalPct != null) {
    if (!won && rec.reversalPct >= 50) mistakes.push(`Reversal chance was high (${rec.reversalPct}%) and it did reverse`);
    if (won && rec.reversalPct < 50) advantages.push(`Reversal chance was low (${rec.reversalPct}%) and it held`);
  }
  if (rec.upDipsSoFar || rec.downDipsSoFar) {
    const note = `Before the call this round, Up had gone past 30% or 40% and come back into 30-40% ${rec.upDipsSoFar} times, Down ${rec.downDipsSoFar} times`;
    (won ? advantages : mistakes).push(note);
  }
  if (rec.targetDirection && rec.kalshiTarget != null) {
    const ln = `Target call said ${rec.targetDirection} (${rec.targetUpPct}% chance Up) with BTC ${money(Math.abs(rec.btcPrice - rec.kalshiTarget))} ${rec.btcPrice >= rec.kalshiTarget ? "above" : "below"} the ${money(rec.kalshiTarget)} target`;
    (rec.targetDirection === w ? advantages : mistakes).push(ln + (rec.targetDirection === w ? " - right" : " - wrong"));
  }
  if (rec.kalshiCallBy === "learned" && rec.targetDirection && rec.targetDirection !== call) (won ? advantages : mistakes).push(`Learned call overrode the target call's ${rec.targetDirection}`);
  if (rec.decidedBy === "learned" && rec.direction !== call) (won ? advantages : mistakes).push(`Learned call overrode the model's ${rec.direction}`);
  if (rec.allInDirection) {
    const ln = `All-in verdict said ${rec.allInDirection} (${rec.allInUpPct}% Up)`;
    (rec.allInDirection === w ? advantages : mistakes).push(ln + (rec.allInDirection === w ? " - right" : " - wrong"));
  }
  if (rec.flipHist) {
    const f = rec.flipHist, show = v => (v == null ? "none yet" : v + "%");
    const note = `Flip rates before the call (came back into 30-40% and still won): last 45 min Up ${show(f.up45)}, Down ${show(f.down45)}; last hour Up ${show(f.up60)}, Down ${show(f.down60)}`;
    if (f.up60 != null || f.down60 != null) (won ? advantages : mistakes).push(note);
  }
  if (rec.learnedLeanUpPct != null && rec.learnedFromAtTheTime > 0) {
    const ll = rec.learnedLeanUpPct >= 50 ? "UP" : "DOWN";
    (ll === w ? advantages : mistakes).push(`Learned lean said ${ll} (${rec.learnedLeanUpPct}% Up)`);
  }
  return { advantages, mistakes };
}

function learnOne(rec) {
  const y = rec.winner === "UP" ? 1 : 0;
  const f = features(rec);
  const err = leanUp(f) - y;
  for (const [k, v] of Object.entries(f)) {
    const wk = S.weights[k] || 0;
    S.weights[k] = clamp(wk - LR * (err * v + L2 * wk), -3, 3);
  }
  const t = S.totals;
  t.resolved++;
  if (rec.outcome === "WIN") t.wins++; else t.losses++;
  if (rec.learnedFromAtTheTime > 0 && rec.learnedLeanUpPct != null) {
    t.learnerJudged++;
    if ((rec.learnedLeanUpPct >= 50) === (rec.winner === "UP")) t.learnerRight++;
  }
  const wv = y ? 1 : -1;
  for (const s of rec.strategies || []) {
    if (!s.vote) continue;
    const st = S.signals[s.name] || (S.signals[s.name] = { pointedRight: 0, pointedWrong: 0 });
    if (s.vote === wv) st.pointedRight++; else st.pointedWrong++;
  }
  if (rec.upPct != null && rec.upPct !== 50) {
    const st = S.signals["Kalshi favorite"] || (S.signals["Kalshi favorite"] = { pointedRight: 0, pointedWrong: 0 });
    if ((rec.upPct > 50) === (y === 1)) st.pointedRight++; else st.pointedWrong++;
  }
}

let resolving = null;
async function resolveDue() {
  if (resolving) return resolving;
  resolving = (async () => {
    const flips = require("./kalshi-flips");
    let changed = false;
    for (let i = 0; i < S.records.length; i++) {
      const rec = S.records[i];
      if (rec.winner || !rec.closeTime || Date.parse(rec.closeTime) > Date.now()) continue;
      const w = await flips.roundResult(rec.ticker);
      if (!w) continue;
      rec.winner = w;
      rec.outcome = w === (rec.kalshiCallDirection || rec.finalDirection || rec.direction) ? "WIN" : "LOSS";
      if (rec.targetDirection) rec.targetOutcome = w === rec.targetDirection ? "WIN" : "LOSS";
      rec.kalshiCallOutcome = rec.outcome;
      if (rec.allInDirection) { rec.allInOutcome = w === rec.allInDirection ? "WIN" : "LOSS"; learnAllIn(rec); }
      rec.modelOutcome = w === rec.direction ? "WIN" : "LOSS";
      rec.why = explain(rec);
      learnOne(rec);
      dirtyChunks.add(Math.floor(i / CHUNK));
      changed = true;
    }
    if (changed) save();
  })().catch(() => {}).finally(() => { resolving = null; });
  return resolving;
}

// ---------- reports ----------
function report(limit = 10) {
  const t = S.totals;
  const sigs = Object.entries(S.signals).map(([name, s]) => {
    const n = s.pointedRight + s.pointedWrong;
    return { name, timesUsed: n, rightPct: n ? r1((s.pointedRight / n) * 100) : null };
  }).sort((a, b) => b.timesUsed - a.timesUsed);
  return {
    predictionsRemembered: S.records.length,
    graded: t.resolved, wins: t.wins, losses: t.losses,
    winRatePct: t.resolved ? r1((t.wins / t.resolved) * 100) : null,
    learnedLeanRightPct: t.learnerJudged ? r1((t.learnerRight / t.learnerJudged) * 100) : null,
    learnedLeanJudged: t.learnerJudged,
    signalRecordOnKalshi: sigs,
    learnedWeights: Object.entries(S.weights).map(([k, v]) => ({ input: k, weight: +v.toFixed(3) })).sort((a, b) => Math.abs(b.weight) - Math.abs(a.weight)),
    allInVerdictRecord: allInRecord(),
    allInByConfidence: allInCalibration().filter(b => b.calls).map(({ lo, hi, ...b }) => b),
    allInLearnedAdjustments: Object.entries(S.allInWeights).map(([k, v]) => ({ input: k, weight: +v.toFixed(3) })).sort((a, b) => Math.abs(b.weight) - Math.abs(a.weight)),
    learnedCallStatus: gate(),
    learnedVsTargetCall: gate("target"),
    targetCall: (() => {
      const d = S.records.filter(x => x.targetOutcome);
      const w = d.filter(x => x.targetOutcome === "WIN").length;
      return { graded: d.length, rightPct: d.length ? r1((w / d.length) * 100) : null, byChance: targetCalibration() };
    })(),
    recent: S.records.slice(-limit).reverse().map(x => ({
      askedAt: new Date(x.askedAt).toISOString(), ticker: x.ticker, interval: x.interval,
      direction: x.kalshiCallDirection || x.finalDirection || x.direction, modelDirection: x.direction,
      kalshiCallBy: x.kalshiCallBy || null, allInDirection: x.allInDirection || null, allInOutcome: x.allInOutcome || null,
      allInUpPct: x.allInUpPct ?? null, minutesLeftWhenCalled: x.minutesLeftExact ?? x.minutesLeft ?? null, target: x.kalshiTarget, targetUpPct: x.targetUpPct ?? null, targetOutcome: x.targetOutcome || null, decidedBy: x.decidedBy || "model", modelOutcome: x.modelOutcome || null,
      upPct: x.upPct, downPct: x.downPct, btcPrice: x.btcPrice, winner: x.winner, outcome: x.outcome, why: x.why
    })),
    storage: UP_URL && UP_TOKEN ? "Upstash (survives restarts)" : "server disk only (set the Upstash variables to keep it forever)",
    note: "Graded against the Kalshi round result. Separate from the bot's own call: it never changes it."
  };
}

// What goes on the prediction card: the learned lean for this round + the record so far.
async function forPrediction(rec, decision) {
  await resolveDue();
  const rep = report(5);
  return {
    learnedLeanUpPct: rec ? rec.learnedLeanUpPct : null,
    learnedFrom: S.totals.resolved,
    graded: rep.graded, wins: rep.wins, losses: rep.losses, winRatePct: rep.winRatePct,
    learnedLeanRightPct: rep.learnedLeanRightPct, learnedLeanJudged: rep.learnedLeanJudged,
    recent: rep.recent.filter(x => x.outcome),
    targetCallRecord: rep.targetCall,
    allInRecord: rep.allInVerdictRecord,
    allInByConfidence: rep.allInByConfidence,
    decision: decision ? { decidedBy: decision.decidedBy, reason: decision.reason || null, gate: decision.gate } : null
  };
}

let started = false;
function register(app) {
  if (!started) {
    started = true;
    init().then(resolveDue);
    setInterval(resolveDue, 30e3);
  }
  app.get("/api/kalshi-learning", async (req, res) => {
    try { await resolveDue(); res.json(report(Math.min(200, +req.query.limit || 20))); }
    catch (err) { res.status(502).json({ error: err.message || "Kalshi learning error." }); }
  });
}

module.exports = { register, record, decide, targetCall, forPrediction, resolveDue, report };
