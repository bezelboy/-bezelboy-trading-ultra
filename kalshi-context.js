// kalshi-context.js - lets the two Predict buttons (BTC/USD) read the bot's Kalshi information BEFORE deciding, and
// learn from every finished prediction whether it helps.
// Inputs: the bot's OWN chance vs Kalshi's target, its own last Kalshi call / all-in verdict this round, the Kalshi
// learner's lean, the 30-40% come-back counts (this round and per round over the last hour), how many times each side
// came back and WON or LOST (45 min and 1 hour), the flip rates, which side won recent rounds, time left, and whether
// BTC is volatile or stable right now.
// Also its own expected price, reversal price and chart readings from its last pick in the round.
// Kalshi's current Up / Down percentage is NOT an input.
// It keeps learning from every result, but only changes a prediction after it has tested better than the prediction
// without it: at least 50 separate time slots, by 2 standard errors. The push is capped.
const fs = require("fs");
const path = require("path");

const FILE = path.join(__dirname, "kalshi-context.json");
const UP_URL = process.env.UPSTASH_REDIS_REST_URL, UP_TOKEN = process.env.UPSTASH_REDIS_REST_TOKEN;
const KEY = "bezelboy_kalshi_context";
const LR = 0.03, L2 = 0.01, CAP = 0.5, NEEDED = 50;
const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
const sig = z => 1 / (1 + Math.exp(-z));

let S = { version: 1, markets: {} };
try { const j = JSON.parse(fs.readFileSync(FILE, "utf8")); if (j && j.version === 1) S = j; } catch (_) {}
let loaded = !(UP_URL && UP_TOKEN);   // never learn or upload before the saved copy has been read

async function init() {
  if (loaded) return;
  try {
    const r = await fetch(`${UP_URL}/get/${KEY}`, { headers: { Authorization: `Bearer ${UP_TOKEN}` } });
    const j = await r.json();
    if (!r.ok || !j || j.error) throw new Error("storage read failed");
    const saved = typeof j.result === "string" ? JSON.parse(j.result) : null;
    if (saved && saved.version === 1) S = saved;
    loaded = true;
  } catch (_) { const t = setTimeout(init, 30e3); if (t.unref) t.unref(); }
}
function save() {
  try { fs.writeFileSync(FILE, JSON.stringify(S)); } catch (_) {}
  if (UP_URL && UP_TOKEN && loaded) fetch(`${UP_URL}/set/${KEY}`, { method: "POST", headers: { Authorization: `Bearer ${UP_TOKEN}` }, body: JSON.stringify(S) }).catch(() => {});
}
const market = interval => S.markets[interval] || (S.markets[interval] = { w: {}, n: 0, tests: [] });
const pushOf = (w, f) => clamp(Object.entries(f).reduce((a, [k, v]) => a + (w[k] || 0) * v, 0), -CAP, CAP);

// From real 1-minute prices: how volatile the last 15 minutes are against the last hour, and how often the price
// changed direction (choppy). null if there are not enough candles.
function marketFeel(candles, now) {
  const c = (candles || []).filter(x => !x.t || x.t + 60e3 <= now).slice(-61).map(x => x.c).filter(v => v > 0);
  if (c.length < 31) return null;
  const r = c.slice(1).map((v, i) => Math.log(v / c[i]));
  const size = a => Math.sqrt(a.reduce((s, x) => s + x * x, 0) / a.length);
  const hour = size(r), recent = r.slice(-15);
  if (!hour) return null;
  let turns = 0;
  for (let i = 1; i < recent.length; i++) if (recent[i] * recent[i - 1] < 0) turns++;
  return { volatile: clamp(size(recent) / hour - 1, -1, 1), choppy: clamp((turns / (recent.length - 1) - 0.5) * 2, -1, 1) };
}

// Reads the Kalshi information for this moment. null when there is none (not BTC, or Kalshi not answering).
async function collect(deps, symbol, price) {
  if (symbol !== "BTC/USD") return null;
  try {
    const snap = await Promise.race([require("./kalshi-flips").snapshot(), new Promise(res => setTimeout(() => res(null), 4000))]);
    const L = snap && snap.live;
    if (!L || !L.ticker) return null;
    const kl = require("./kalshi-learn"), now = Date.now(), f = {};
    const tc = await Promise.race([kl.targetCall({ deps, symbol, price, L, now }), new Promise(res => setTimeout(() => res(null), 3000))]);
    if (tc && tc.available) {
      f.ownChanceVsTarget = (tc.chanceUpPct - 50) / 50;
      f.ownChanceTimesTimeLeft = f.ownChanceVsTarget * clamp(tc.minutesLeft / 15, 0, 1);
    }
    const last = kl.lastCall(L.ticker);
    if (last) {
      if (Number.isFinite(last.allInUpPct)) f.ownAllInThisRound = (last.allInUpPct - 50) / 50;
      if (last.kalshiCallDirection && Number.isFinite(last.kalshiCallChancePct)) f.ownKalshiCallThisRound = (last.kalshiCallDirection === "UP" ? 1 : -1) * (last.kalshiCallChancePct - 50) / 50;
      if (Number.isFinite(last.learnedLeanUpPct)) f.kalshiLearnedLean = (last.learnedLeanUpPct - 50) / 50;
      // Its expected price, reversal price and chart readings from that pick, so both learners see the same things
      const vsTarget = p => clamp((p - L.target) / (L.target * 0.002), -1, 1);
      if (last.expPrice > 0 && L.target > 0) f.ownExpectedPriceVsTarget = vsTarget(last.expPrice);
      if (last.revLevel > 0 && L.target > 0) f.ownReversalPriceVsTarget = vsTarget(last.revLevel);
      const charts = Object.values(last.analyzers || {}).filter(a => a && a.vote);
      if (charts.length) f.ownChartReadings = charts.reduce((t, a) => t + a.vote, 0) / charts.length;
    }
    f.comeBacksThisRound = clamp(((L.upTimesDroppedTo30to40SoFar || 0) - (L.downTimesDroppedTo30to40SoFar || 0)) / 3, -1, 1);
    for (const [key, win] of [["45m", snap.last45Min], ["1h", snap.lastHour]]) {
      for (const side of ["up", "down"]) {
        const v = win && win.stats && win.stats[side] && win.stats[side].flipPctWhenItDropped;
        if (v != null) f[side + "FlipRate" + key] = (v - 50) / 50;
      }
    }
    for (const [key, win] of [["45m", snap.last45Min], ["1h", snap.lastHour]]) {
      const st = win && win.stats;
      if (!st || !st.finishedRounds) continue;
      for (const side of ["up", "down"]) {
        const s = st[side] || {}, won = s.flips || 0, lost = (s.roundsItDroppedTo30to40 || 0) - won;
        f[side + "CameBackAndWon" + key] = clamp(won / st.finishedRounds, 0, 1);
        f[side + "CameBackAndLost" + key] = clamp(lost / st.finishedRounds, 0, 1);
      }
    }
    const past = ((snap.lastHour && snap.lastHour.rounds) || []).filter(r => r.winner);
    if (past.length) {
      const avg = k => clamp(past.reduce((a, r) => a + (r[k] || 0), 0) / past.length / 3, 0, 1);
      f.upComeBacksPerRound = avg("upTimesDroppedTo30to40");
      f.downComeBacksPerRound = avg("downTimesDroppedTo30to40");
    }
    let feel = null;
    try { feel = marketFeel(await deps.getCandles(symbol, "1min"), now); } catch (_) {}
    if (feel) {
      // Volatility has no up or down side of its own, so it is learned together with the chance and the flip history:
      // does the bot's chance (or the flip history) deserve less trust when BTC is jumpy or choppy?
      const lean = f.ownChanceVsTarget || 0, flipLean = (f.upFlipRate1h || 0) - (f.downFlipRate1h || 0);
      f.volatileNow = feel.volatile;
      f.choppyNow = feel.choppy;
      f.chanceWhenVolatile = lean * feel.volatile;
      f.chanceWhenChoppy = lean * feel.choppy;
      f.flipsWhenVolatile = clamp(flipLean * feel.volatile, -1, 1);
    }
    if (tc && tc.available) f.timeLeft = clamp(tc.minutesLeft / 15, 0, 1);
    const done = ((snap.lastHour && snap.lastHour.rounds) || []).filter(r => r.winner).sort((a, b) => Date.parse(b.closeTime) - Date.parse(a.closeTime));
    if (done.length) {
      f.lastRoundWinner = done[0].winner === "UP" ? 1 : -1;
      f.lastHourWinners = (done.filter(r => r.winner === "UP").length / done.length - 0.5) * 2;
    }
    return Object.keys(f).length ? f : null;
  } catch (_) { return null; }
}

// Several predictions in the same time slot count once.
function proof(m) {
  const slots = new Map();
  for (const t of m.tests) { const a = slots.get(t.k) || { sum: 0, n: 0 }; a.sum += t.d; a.n++; slots.set(t.k, a); }
  const d = [...slots.values()].map(a => a.sum / a.n).slice(-200), n = d.length;
  const mean = n ? d.reduce((a, b) => a + b, 0) / n : 0;
  const sd = n > 1 ? Math.sqrt(d.reduce((a, b) => a + (b - mean) ** 2, 0) / (n - 1)) : 0;
  return { proven: n >= NEEDED && sd > 0 && mean / (sd / Math.sqrt(n)) >= 2, rounds: n };
}

// z = the prediction's log-odds (Up positive) without the Kalshi information.
function apply(interval, z, f) {
  if (!f) return { z, used: false, info: null };
  const m = market(interval), p = proof(m), push = pushOf(m.w, f);
  const used = p.proven && Math.abs(push) > 1e-9;
  return { z: used ? z + push : z, used, info: { read: Object.keys(f).length, learnedFrom: m.n, testedSlots: p.rounds, needed: NEEDED, proven: p.proven, pushPoints: used ? +((sig(z + push) - sig(z)) * 100).toFixed(1) : 0 } };
}

// The reversal chance gets the same information, with the same rule: it moves only after it has proven that it makes
// the chance more accurate on real results. Changes `rev` in place.
const SIDELESS = /^(volatileNow|choppyNow|timeLeft|upComeBacksPerRound|downComeBacksPerRound)$/;
function applyReversal(interval, rev, kx, up) {
  if (!kx || !rev || !rev.log || !rev.info || !Number.isFinite(rev.pct)) return rev;
  const f = {};
  for (const [k, v] of Object.entries(kx)) f[k] = SIDELESS.test(k) || up ? v : -v;     // measured along the call
  const m = market("rev:" + interval), p = proof(m), q = clamp(rev.pct / 100, 0.02, 0.95), base = Math.log(q / (1 - q)), push = pushOf(m.w, f);
  rev.log.kx = { f, base: +base.toFixed(4) };
  rev.info.shared = { read: Object.keys(f).length, learnedFrom: m.n, testedSlots: p.rounds, needed: NEEDED, used: p.proven && Math.abs(push) > 1e-9 };
  if (!rev.info.shared.used) return rev;
  const pct = +(clamp(sig(base + push), 0.02, 0.95) * 100).toFixed(1);
  if (Array.isArray(rev.info.factors)) rev.info.factors.push({ name: "Kalshi information", effectPoints: +(pct - rev.pct).toFixed(1), detail: "What the bot knows about the Kalshi round, used because it has proven to make this chance more accurate." });
  rev.pct = rev.info.chancePct = rev.log.pct = pct;
  rev.info.label = require("./reversal-plus").label(pct);
  return rev;
}

// Learns once from every finished prediction that carried Kalshi information (p.kx).
function learnResolved(log, intervalMs) {
  if (!loaded) return false;
  let changed = false;
  for (const p of log) {
    if (!p.kx || p.kx.done || !p.outcome) continue;
    p.kx.done = true; changed = true;
    if (p.outcome !== "WIN" && p.outcome !== "LOSS") continue;
    const y = (p.outcome === "WIN") === (p.direction === "UP") ? 1 : 0;
    const m = market(p.interval), { f, base } = p.kx;
    const loss = z => -Math.log(clamp(y ? sig(z) : 1 - sig(z), 0.001, 1));
    const shadow = base + pushOf(m.w, f);                       // tested before it learns this result
    m.tests = m.tests.concat({ k: Math.floor(p.askedAt / (intervalMs[p.interval] || 60e3)), d: loss(base) - loss(shadow) }).slice(-600);
    const err = sig(shadow) - y;
    for (const [k, v] of Object.entries(f)) m.w[k] = clamp((m.w[k] || 0) - LR * (err * v + L2 * (m.w[k] || 0)), -1, 1);
    m.n++;
  }
  for (const p of log) {
    const k = p.rv && p.rv.kx;
    if (!k || k.done || !p.outcome) continue;
    k.done = true; changed = true;
    if (p.outcome !== "WIN" && p.outcome !== "LOSS") continue;
    const y = p.outcome === "LOSS" ? 1 : 0, m = market("rev:" + p.interval);      // 1 = it did reverse
    const loss = z => -Math.log(clamp(y ? sig(z) : 1 - sig(z), 0.001, 1));
    const shadow = k.base + pushOf(m.w, k.f);
    m.tests = m.tests.concat({ k: Math.floor(p.askedAt / (intervalMs[p.interval] || 60e3)), d: loss(k.base) - loss(shadow) }).slice(-600);
    const err = sig(shadow) - y;
    for (const [n, v] of Object.entries(k.f)) m.w[n] = clamp((m.w[n] || 0) - LR * (err * v + L2 * (m.w[n] || 0)), -1, 1);
    m.n++;
  }
  if (changed) save();
  return changed;
}

module.exports = { init, collect, apply, applyReversal, learnResolved };
