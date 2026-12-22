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
//     drops into 30-40% so far, every strategy signal with its reason, and the reversal chance with its factors
// When that round settles it grades it: WIN if the bot's direction is the side Kalshi settled at 100%, else LOSS, and
// writes down WHY: the advantages it had (signals that pointed at the real winner) and the mistakes it made
// (signals it followed that pointed the wrong way, going with or against the Kalshi favorite, ignoring a high
// reversal chance).
// Then it learns: an online logistic model of "Up wins this Kalshi round" from all of those inputs is updated on every
// result, forever, and each signal's real right/wrong record on Kalshi is kept. Its learned lean for the current round
// is shown next to the prediction, and its own hit rate is tracked so you can see whether it is getting better.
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

// ---------- features ----------
function features(rec) {
  const bot = rec.direction === "UP" ? 1 : -1;
  const f = {
    bias: 1,
    botCall: bot,
    botConfidence: Number.isFinite(rec.pUp) ? (rec.pUp - 0.5) * 2 : 0,
    kalshiPrice: rec.upPct != null ? (rec.upPct - 50) / 50 : 0,
    timeLeft: rec.minutesLeft != null ? clamp(rec.minutesLeft / 15, 0, 1) * bot : 0,
    dropsSoFar: clamp(((rec.upDipsSoFar || 0) - (rec.downDipsSoFar || 0)) / 3, -1, 1),
    reversalChance: rec.reversalPct != null ? bot * (50 - rec.reversalPct) / 50 : 0
  };
  for (const s of rec.strategies || []) if (s.vote) f["strategy: " + s.name] = s.vote;
  return f;
}
function leanUp(f) {
  let z = 0;
  for (const [k, v] of Object.entries(f)) z += (S.weights[k] || 0) * v;
  return sig(z);
}

// ---------- recording ----------
// Called right after a BTC/USD prediction. Never throws into the prediction.
function record({ r, interval, direction, now, kalshi, finalDirection, decidedBy }) {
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
      winner: null, outcome: null, modelOutcome: null, why: null
    };
    if (!dup) {
      rec.learnedLeanUpPct = r1(leanUp(features(rec)) * 100);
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
function gate() {
  const judged = S.records.filter(x => x.winner && x.learnedLeanUpPct != null && x.learnedFromAtTheTime >= GATE_TRAINED_AFTER).slice(-GATE_WINDOW);
  const n = judged.length;
  const leanRight = judged.filter(x => (x.learnedLeanUpPct >= 50) === (x.winner === "UP")).length;
  const modelRight = judged.filter(x => x.direction === x.winner).length;
  const leanPct = n ? leanRight / n : null, modelPct = n ? modelRight / n : null, low = wilsonLow(leanRight, n);
  const proven = n >= GATE_MIN && low > modelPct && low > 0.5;
  return {
    proven, graded: n, needed: GATE_MIN,
    learnedRightPct: leanPct == null ? null : r1(leanPct * 100),
    modelRightPct: modelPct == null ? null : r1(modelPct * 100),
    learnedWorstCasePct: n ? r1(low * 100) : null
  };
}
// Decides the final call for this Kalshi round. Model call unless the learned call has proven better (see top).
function decide({ r, interval, direction, now, kalshi }) {
  const none = { direction, confidencePct: +(r.confidence * 100).toFixed(1), decidedBy: "model", gate: null };
  try {
    const L = kalshi && kalshi.live;
    if (!L || !L.ticker) return none;
    const probe = {
      direction, pUp: r.p, upPct: L.upPct, minutesLeft: L.closeTime ? (Date.parse(L.closeTime) - now) / 60e3 : null,
      upDipsSoFar: L.upTimesDroppedTo30to40SoFar || 0, downDipsSoFar: L.downTimesDroppedTo30to40SoFar || 0,
      reversalPct: r.rev && r.rev.info ? r.rev.info.chancePct : null,
      strategies: (r.strategies || []).map(s => ({ name: s.name, vote: s.signal === "UP" ? 1 : s.signal === "DOWN" ? -1 : 0 }))
    };
    const lean = leanUp(features(probe)), g = gate();
    const leanDir = lean >= 0.5 ? "UP" : "DOWN", leanConf = r1(Math.max(lean, 1 - lean) * 100);
    const out = { ...none, gate: g, learnedLeanUpPct: r1(lean * 100) };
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

// ---------- grading + learning ----------
function explain(rec) {
  const call = rec.finalDirection || rec.direction;
  const won = rec.outcome === "WIN", w = rec.winner, wv = w === "UP" ? 1 : -1, bv = call === "UP" ? 1 : -1;
  const fav = rec.upPct == null ? null : rec.upPct >= 50 ? "UP" : "DOWN";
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
    const note = `Before the call this round, Up had dropped to 30-40% ${rec.upDipsSoFar} times and Down ${rec.downDipsSoFar} times`;
    (won ? advantages : mistakes).push(note);
  }
  if (rec.decidedBy === "learned" && rec.direction !== call) (won ? advantages : mistakes).push(`Learned call overrode the model's ${rec.direction}`);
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
      rec.outcome = w === (rec.finalDirection || rec.direction) ? "WIN" : "LOSS";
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
    learnedCallStatus: gate(),
    recent: S.records.slice(-limit).reverse().map(x => ({
      askedAt: new Date(x.askedAt).toISOString(), ticker: x.ticker, interval: x.interval,
      direction: x.finalDirection || x.direction, modelDirection: x.direction, decidedBy: x.decidedBy || "model", modelOutcome: x.modelOutcome || null,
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

module.exports = { register, record, decide, forPrediction, resolveDue, report };
