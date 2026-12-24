"use strict";
// kalshi-learn.js - learns from every BTC/USD prediction graded against the Kalshi BTC 15-min round it was made in.
//
// It never changes the bot's internal model, scoreboard log, reversal chance or existing learned memory.
// The learned lean never replaces the bot's main call, which answers a different question (above the current price
// after the chosen timeframe). It can affect the Kalshi call, only after proving better than the target call.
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
// feed the Kalshi learned lean (see gate). Kalshi's Up / Down percentage is not an input to either.
//
// Storage: kalshi-learning.json on disk + Upstash (same UPSTASH_REDIS_REST_URL / TOKEN), records saved in chunks of
// 500 so every result can be kept.
// Endpoint: /api/kalshi-learning

const fs = require("fs");
const path = require("path");

const FILE = path.join(__dirname, "kalshi-learning.json");
const UP_URL = process.env.UPSTASH_REDIS_REST_URL, UP_TOKEN = process.env.UPSTASH_REDIS_REST_TOKEN;
const KEY = "bezelboy_kalshi_learning", CHUNK = 500;
const store = require("./store");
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
let remoteLoaded = !(UP_URL && UP_TOKEN);   // never upload before the saved copy has been read
function save(changedIndex) {
  S.updatedAt = new Date().toISOString();
  if (changedIndex != null) dirtyChunks.add(Math.floor(changedIndex / CHUNK));
  try { fs.writeFileSync(FILE, JSON.stringify(S)); } catch (_) {}
  if (!UP_URL || !UP_TOKEN || !remoteLoaded) return;
  store.later("learning", async () => {
    // Only as many predictions as these blocks are sure to hold: one saved while this is running waits for the next save.
    const { records, ...meta } = S, count = records.length;
    for (const c of [...dirtyChunks]) {
      dirtyChunks.delete(c);
      if (!(await store.put(`${KEY}_records_${c}`, JSON.stringify(records.slice(c * CHUNK, (c + 1) * CHUNK))))) { dirtyChunks.add(c); return false; }
    }
    return store.put(KEY + "_meta", JSON.stringify({ ...meta, recordCount: count }));
  }, 120e3);
}
async function init() {
  if (remoteLoaded) return;
  const get = async k => {
    const saved = await store.get(k);
    return saved == null ? null : JSON.parse(saved);
  };
  try {
    const meta = await get(KEY + "_meta");
    if (meta && meta.version === 1) {
      const records = [];
      for (let c = 0; c * CHUNK < meta.recordCount; c++) {
        const part = await get(`${KEY}_records_${c}`);
        if (!part) throw new Error("saved records are incomplete");
        records.push(...part);
      }
      delete meta.recordCount;
      const have = new Set(records.map(x => x.id));
      const added = S.records.filter(x => !have.has(x.id));
      const all = records.concat(added);
      // A restarted server starts empty (no updatedAt), so the saved copy always wins then.
      S = !S.updatedAt || String(meta.updatedAt) >= String(S.updatedAt)
        ? Object.assign(fresh(), meta, { records: all }) : Object.assign(S, { records: all, lab: S.lab || meta.lab, inputCheck: S.inputCheck || meta.inputCheck, slow: S.slow || meta.slow });
      added.forEach((_, i) => dirtyChunks.add(Math.floor((records.length + i) / CHUNK)));
      try { fs.writeFileSync(FILE, JSON.stringify(S)); } catch (_) {}
    }
    remoteLoaded = true;
    if (dirtyChunks.size) save();
  } catch (_) { const t = setTimeout(init, 30e3); if (t.unref) t.unref(); }
}

// ---------- Kalshi target call ----------
function erf(x) {
  const t = 1 / (1 + 0.3275911 * Math.abs(x));
  const y = 1 - (((((1.061405429 * t - 1.453152027) * t) + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t * Math.exp(-x * x);
  return x >= 0 ? y : -y;
}
const normCdf = x => 0.5 * (1 + erf(x / Math.SQRT2));
const money = v => "$" + Number(v).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });

// Prices seen during a round's final minute. Kalshi settles on that minute's average, so these are already "in".
const finalTicks = new Map();
function addTick(closeTime, price, at = Date.now(), ticker = null) {
  const close = Date.parse(closeTime);
  if (!(price > 0) || at < close - 60e3 || at > close) return;
  const list = finalTicks.get(closeTime) || [];
  list.push({ at, price });
  finalTicks.set(closeTime, list);
  if (ticker) gapPending.set(ticker, closeTime);
  for (const k of finalTicks.keys()) if (Date.parse(k) < at - 3600e3) finalTicks.delete(k);
}
// ---------- matching Kalshi's price ----------
// After each round: Kalshi's official settlement number minus our average over the same final minute. If that gap is
// steady (at least GAP_MIN rounds, and removing the typical gap of the rounds before would have made our price clearly
// closer), it is added to our price. Otherwise nothing is changed.
const gapPending = new Map();
const GAP_MIN = 30, GAP_KEEP = 200;
const median = a => { const s = [...a].sort((x, y) => x - y), m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };
function priceGap() {
  const g = (S.gaps || []).map(x => x.gap), n = g.length;
  const out = { rounds: n, needed: GAP_MIN, typicalGapDollars: n ? +median(g).toFixed(2) : null, offset: 0, used: false };
  if (n < GAP_MIN) return out;
  let before = 0, after = 0;
  for (let i = 10; i < n; i++) { before += Math.abs(g[i]); after += Math.abs(g[i] - median(g.slice(0, i))); }
  if (after <= before * 0.9) { out.used = true; out.offset = out.typicalGapDollars; }
  return out;
}
const offsetFor = price => { const o = priceGap().offset; return Math.abs(o) <= price * 0.001 ? o : 0; };
async function measureGaps(now = Date.now()) {
  const flips = require("./kalshi-flips");
  for (const [ticker, closeTime] of [...gapPending]) {
    const close = Date.parse(closeTime);
    if (now <= close) continue;
    const list = finalTicks.get(closeTime) || [];
    const covered = list.length >= 8 && list[0].at <= close - 45e3 && list[list.length - 1].at >= close - 15e3;
    if (!covered || now - close > 1800e3) { gapPending.delete(ticker); continue; }
    const official = await flips.settlementValue(ticker);
    if (official == null) continue;
    gapPending.delete(ticker);
    const ours = list.reduce((a, t) => a + t.price, 0) / list.length;
    if (Math.abs(official - ours) > ours * 0.003) continue;          // not the same kind of number
    S.gaps = (S.gaps || []).concat({ ticker, gap: +(official - ours).toFixed(2) }).slice(-GAP_KEEP);
    save();
  }
}

// The test lab's picks are learned from, but have their own score: every other score and every proof skips them.
const scored = () => S.records.filter(x => !x.lab);

// ---------- money and strong calls (scoring only, never an input) ----------
const CALLS = {
  allIn: x => ({ dir: x.allInDirection, chance: x.allInUpPct == null ? null : Math.max(x.allInUpPct, 100 - x.allInUpPct), o: x.allInOutcome }),
  kalshi: x => ({ dir: x.kalshiCallDirection, chance: x.kalshiCallChancePct, o: x.kalshiCallOutcome })
};
// One contract per automatic call, bought at Kalshi's price when the call was made, fee rounded up to the next cent.
function moneyRecord(kind) {
  let calls = 0, wins = 0, cents = 0, paid = 0;
  for (const x of scored()) {
    const v = CALLS[kind](x), cost = v.dir === "UP" ? x.upPct : x.downPct;
    if (!x.auto || !v.o || !(cost > 0 && cost < 100)) continue;
    const fee = Math.ceil(7 * (cost / 100) * (1 - cost / 100) - 1e-9);
    calls++; paid += cost + fee;
    if (v.o === "WIN") { wins++; cents += 100 - cost - fee; } else cents -= cost + fee;
  }
  return { calls, winRatePct: calls ? r1((wins / calls) * 100) : null, profitDollars: calls ? +(cents / 100).toFixed(2) : null,
    spentDollars: calls ? +(paid / 100).toFixed(2) : null };
}
const STRONG_PCT = 70;
function strongRecord(kind, auto) {
  const d = scored().map(x => ({ ...CALLS[kind](x), auto: !!x.auto })).filter(v => v.auto === auto && v.o && v.chance >= STRONG_PCT);
  const wins = d.filter(v => v.o === "WIN").length;
  return { graded: d.length, wins, losses: d.length - wins, winRatePct: d.length ? r1((wins / d.length) * 100) : null };
}

// Chance the final-minute average ends at or above the target, when part of that minute has already happened.
// null if we were not watching from the start of the minute.
function finalMinuteChance(closeTime, price, target, sigma, now) {
  const close = Date.parse(closeTime), start = close - 60e3;
  const list = (finalTicks.get(closeTime) || []).filter(t => t.at <= now);
  if (now <= start || list.length < 3 || list[0].at > start + 15e3 || now - list[list.length - 1].at > 15e3) return null;
  const done = clamp((now - start) / 60e3, 0, 0.97), seen = list.reduce((a, t) => a + t.price, 0) / list.length + offsetFor(price);
  const needed = (target - done * seen) / (1 - done);       // what the rest of the minute has to average
  if (!(needed > 0)) return { p: 1, seen, donePct: Math.round(done * 100) };
  // never tighter than 0.01%: the exchange prices can differ from Kalshi's index by a few dollars
  const spread = Math.max(sigma * Math.sqrt((1 - done) / 3), 0.0001 / (1 - done));
  return { p: normCdf(Math.log(price / needed) / spread), seen, donePct: Math.round(done * 100) };
}

// Live safety check on the six-measure move size: if on your own graded rounds (at least 200) the plain measure gave
// clearly more accurate chances (2 standard errors), the plain one takes over again, by itself.
function sizeCheck() {
  const seen = new Set();
  const done = scored().filter(x => x.winner && x.plainUpPct != null && x.sizedUpPct != null && !seen.has(x.ticker) && seen.add(x.ticker)).slice(-500);
  const loss = (pct, up) => -Math.log(clamp(up ? pct / 100 : 1 - pct / 100, 0.01, 0.99));
  const d = done.map(x => loss(x.sizedUpPct, x.winner === "UP") - loss(x.plainUpPct, x.winner === "UP"));
  const n = d.length, mean = n ? d.reduce((a, b) => a + b, 0) / n : 0;
  const sd = n > 1 ? Math.sqrt(d.reduce((a, b) => a + (b - mean) ** 2, 0) / (n - 1)) : 0;
  return { rounds: n, needed: 200, revert: n >= 200 && sd > 0 && mean / (sd / Math.sqrt(n)) >= 2, sixMeasureError: n ? +(done.reduce((a, x) => a + loss(x.sizedUpPct, x.winner === "UP"), 0) / n).toFixed(4) : null, plainError: n ? +(done.reduce((a, x) => a + loss(x.plainUpPct, x.winner === "UP"), 0) / n).toFixed(4) : null };
}

// Chance BTC finishes at or above Kalshi's target. Never throws; returns { available:false, reason } if it can't tell.
async function targetCall({ deps, symbol, price, L, now, priceFrom, offset }) {
  try {
    if (!L || L.target == null || !price || !L.closeTime) return { available: false, reason: "Kalshi did not give a target price for this round." };
    const target = Number(L.target), minutesLeft = (Date.parse(L.closeTime) - now) / 60e3;
    if (!(minutesLeft > 0)) return { available: false, reason: "This Kalshi round is already closing." };
    let sigma = null, size = null;
    try {
      const cs = await deps.getCandles(symbol, "1min");
      const c = (cs || []).filter(x => !x.t || x.t + 60e3 <= now).slice(-61).map(x => x.c).filter(v => v > 0);
      const rets = [];
      for (let i = 1; i < c.length; i++) rets.push(Math.log(c[i] / c[i - 1]));
      if (rets.length >= 20) {
        const m = rets.reduce((a, b) => a + b, 0) / rets.length;
        sigma = Math.sqrt(rets.reduce((a, b) => a + (b - m) ** 2, 0) / (rets.length - 1));
      }
    } catch (_) {}
    // The six-measure move size (kalshi-brain.js), from the same finished candles.
    try {
      const brain = require("./kalshi-brain");
      size = brain.moveSize(((await deps.getCandles(symbol, "1min")) || []).filter(x => !x.t || x.t + 60e3 <= now));
    } catch (_) {}
    let tuned = null;
    try {
      const closes = (await deps.getCandles(symbol, "1min") || []).filter(x => !x.t || x.t + 60e3 <= now).map(x => x.c).filter(v => v > 0);
      tuned = require("./kalshi-brain").tunedSigma(closes);
      if (tuned && sigma) sigma = tuned.sigma;
    } catch (_) {}
    if (!sigma) return { available: false, reason: "Could not read BTC's 1-minute moves right now, so the chance vs the target was not worked out." };
    // Kalshi settles on the average of the last 60 seconds: that average moves a little less than the final tick.
    const tEff = Math.max(minutesLeft - 2 / 3, 1 / 3);
    const chanceWith = (sd, tails) => {
      const z = Math.log(price / target) / (sd * Math.sqrt(tEff));
      const last = minutesLeft < 1 ? finalMinuteChance(L.closeTime, price - (offset || 0), target, sd, now) : null;
      return { z, last, p: clamp(last ? last.p : tails ? require("./kalshi-brain").tailCdf(z, tails) : normCdf(z), 0.01, 0.99) };   // nothing is certain
    };
    // Both the plain measure and the six-measure one are worked out and saved, so your real rounds can judge them.
    const plain = chanceWith(sigma), better = size ? chanceWith(size.sigma, size.tails) : null;
    const use = better && !sizeCheck().revert ? better : plain;
    if (use === better) sigma = size.sigma;
    const spread = sigma * Math.sqrt(tEff);
    const { z, last, p: pUp } = use;
    const direction = pUp >= 0.5 ? "UP" : "DOWN";
    const distance = price - target, typicalMove = price * spread;
    return {
      available: true, target, price: +price, distance: +distance.toFixed(2), minutesLeft: r1(minutesLeft),
      typicalMoveDollars: +typicalMove.toFixed(2), z: +z.toFixed(3),
      plainUpPct: r1(plain.p * 100), sizedUpPct: better ? r1(better.p * 100) : null,
      chanceUpPct: r1(pUp * 100), direction, chancePct: r1(Math.max(pUp, 1 - pUp) * 100),
      explain: `BTC is ${money(Math.abs(distance))} ${distance >= 0 ? "above" : "below"} the ${money(target)} target with ${r1(minutesLeft)} min left. ` +
        `BTC's typical move over that time right now is about ${money(typicalMove)}, so the chance it finishes ${direction === "UP" ? "at or above" : "below"} the target is ${r1(Math.max(pUp, 1 - pUp) * 100)}%.` +
        (last ? ` Final minute: ${last.donePct}% of it is already in, averaging ${money(last.seen)}.` : "") +
        (use === better ? " The size of this % uses six measures of how much BTC is moving, which tested better on past rounds."
          : tuned ? " The size of this % uses a volatility setting that tested better on past BTC rounds." : ""),
      note: (priceFrom ? `Price is the average of ${priceFrom.join(", ")}` : "Price is from one exchange") + (offset ? `, adjusted by ${offset > 0 ? "+" : "-"}${money(Math.abs(offset))} to match Kalshi's past settlement numbers` : "") + "; Kalshi settles on the CF Benchmarks index, which can still differ by a few dollars."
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
    // Volatility meter and volume at the moment of the call (0-100 each, real exchange data; 0 weight until learned)
    volatilityWithCall: Number.isFinite(rec.volMeter) ? bot * clamp((rec.volMeter - 50) / 50, -1, 1) : 0,
    volumeWithCall: Number.isFinite(rec.volumePct) ? bot * clamp((rec.volumePct - 50) / 50, -1, 1) : 0,
    targetDistance: Number.isFinite(rec.targetZ) ? clamp(rec.targetZ, -4, 4) / 2 : 0,
    targetChance: Number.isFinite(rec.targetUpPct) ? (rec.targetUpPct - 50) / 50 : 0,
    // How often each side came back into 30-40% and still won, over the last 45 min and the last hour (0 if none yet)
    upFlipRate45m: flipFeat(rec.flipHist, "up45"), downFlipRate45m: flipFeat(rec.flipHist, "down45"),
    upFlipRate1h: flipFeat(rec.flipHist, "up60"), downFlipRate1h: flipFeat(rec.flipHist, "down60")
  };
  // What changed while it was watching before the call (0 weight until learned)
  // The bot's expected price and reversal price, measured against Kalshi's target (0 weight until learned)
  f.expectedPriceVsTarget = vsTarget(rec.expPrice, rec.kalshiTarget);
  f.reversalPriceVsTarget = vsTarget(rec.revLevel, rec.kalshiTarget);
  f.reversalPriceTurnRisk = Number.isFinite(rec.revTurn) ? -bot * rec.revTurn : 0;
  f.watchedDrift = Number.isFinite(rec.studyDrift) ? rec.studyDrift : 0;
  f.watchedVolatilityShift = Number.isFinite(rec.studyVolatilityShift) ? bot * rec.studyVolatilityShift : 0;
  f.watchedVolumeShift = Number.isFinite(rec.studyVolumeShift) ? bot * rec.studyVolumeShift : 0;
  f.sinceLastRoundDrift = Number.isFinite(rec.roundDrift) ? rec.roundDrift : 0;
  f.sinceLastRoundVolatilityShift = Number.isFinite(rec.roundVolatilityShift) ? bot * rec.roundVolatilityShift : 0;
  f.sinceLastRoundVolumeShift = Number.isFinite(rec.roundVolumeShift) ? bot * rec.roundVolumeShift : 0;
  for (const s of rec.strategies || []) if (s.vote) f["strategy: " + s.name] = s.vote;
  for (const [tf, a] of Object.entries(rec.analyzers || {})) if (a && a.vote) f["analyzer " + tf] = a.vote;
  return f;
}
// ---------- slow learner ----------
// A second learner beside the first: same inputs, same results, but it changes its mind five times more slowly. It runs
// quietly and its lean is saved with every prediction before the result is known. It takes over as "the learned lean"
// only while it is proven more accurate than the first one on your real rounds: at least 200 rounds, smaller error by 2
// standard errors and at least as many calls right. It goes back the moment that stops being true. Either learner still
// has to beat the target call before it can change the Kalshi call.
const SLOW_LR = 0.01, SLOW_MIN = 200, SLOW_WINDOW = 500, SLOW_SE = 2;
function leanSlow(f) {
  let z = 0; const off = droppedFor("lean"), w = S.slow ? S.slow.weights : {};
  for (const [k, v] of Object.entries(f)) if (!off.has(k)) z += (w[k] || 0) * v;
  return sig(z);
}
function learnSlow(rec) {
  const f = features(rec), err = leanSlow(f) - (rec.winner === "UP" ? 1 : 0), w = S.slow.weights;
  for (const [k, v] of Object.entries(f)) w[k] = clamp((w[k] || 0) - SLOW_LR * (err * v + L2 * (w[k] || 0)), -3, 3);
}
// Both learners, side by side, on the newest graded rounds (one record per round).
function slowProof() {
  const seen = new Set();
  const done = scored().filter(x => x.winner && x.fastLeanUpPct != null && x.slowLeanUpPct != null && !seen.has(x.ticker) && seen.add(x.ticker)).slice(-SLOW_WINDOW);
  const n = done.length, loss = (pct, y) => -Math.log(clamp(y ? pct / 100 : 1 - pct / 100, 0.001, 1));
  const right = k => done.filter(x => (x[k] >= 50) === (x.winner === "UP")).length;
  const d = done.map(x => loss(x.fastLeanUpPct, x.winner === "UP") - loss(x.slowLeanUpPct, x.winner === "UP"));
  const mean = n ? d.reduce((a, b) => a + b, 0) / n : 0;
  const sd = n > 1 ? Math.sqrt(d.reduce((a, b) => a + (b - mean) ** 2, 0) / (n - 1)) : 0;
  const a = right("fastLeanUpPct"), b = right("slowLeanUpPct");
  return {
    inUse: n >= SLOW_MIN && sd > 0 && mean / (sd / Math.sqrt(n)) >= SLOW_SE && b >= a,
    rounds: n, needed: SLOW_MIN, currentRightPct: n ? r1((a / n) * 100) : null, slowRightPct: n ? r1((b / n) * 100) : null
  };
}
// The first time: go through your saved rounds in order, predicting each one before learning it, so it starts with the
// same experience as the first learner and there is an honest side-by-side record.
function seedSlow() {
  if (S.slow || !remoteLoaded) return;
  S.slow = { weights: {} };
  const rounds = new Map();
  S.records.forEach((x, i) => { if (!rounds.has(x.ticker)) rounds.set(x.ticker, []); rounds.get(x.ticker).push([x, i]); });
  for (const round of rounds.values()) {
    for (const [x, i] of round) {
      x.slowLeanUpPct = r1(leanSlow(features(x)) * 100);
      if (x.learnedFromAtTheTime >= GATE_TRAINED_AFTER && x.learnedLeanUpPct != null) x.fastLeanUpPct = x.learnedLeanUpPct;
      dirtyChunks.add(Math.floor(i / CHUNK));
    }
    for (const [x] of round) if (x.winner) learnSlow(x);
  }
  save();
}

// -1..1: how far a price sits above (+) or below (-) the target; 1 means 0.2% of the price or more.
const vsTarget = (p, target) => (p > 0 && Number(target) > 0 ? clamp((p - target) / (target * 0.002), -1, 1) : 0);
// Inputs the input check (below) has proven the calls do better without. They are ignored, never deleted.
const droppedFor = kind => new Set((S.inputCheck && S.inputCheck[kind] && S.inputCheck[kind].dropped) || []);
function leanUp(f) {
  let z = 0; const off = droppedFor("lean");
  for (const [k, v] of Object.entries(f)) if (!off.has(k)) z += (S.weights[k] || 0) * v;
  return sig(z);
}

// Inputs from the rest of the bot (its learned memory, higher timeframe, market state) for the all-in verdict.
function extraInputs(r) {
  const ms = r.marketState || {}, mv = ms.movement || {}, rp = r.rp && r.rp.available ? r.rp : {};
  const lv = rp.mostLikelyReversalPrice || null;
  return {
    expPrice: r.roundEnd ?? null,          // expected price at the end of this Kalshi round (see learner.js)
    revLevel: lv ? lv.price : null,
    revTurn: lv && Number.isFinite(lv.chanceItReachesThisPct) && Number.isFinite(lv.chanceItTurnsHerePct) ? +(lv.chanceItReachesThisPct * lv.chanceItTurnsHerePct / 10000).toFixed(4) : null,
    memoryAdj: r.learnedDir && Number.isFinite(r.learnedDir.adj) ? r.learnedDir.adj : null,
    htfBias: Number.isFinite(r.htfBias) ? r.htfBias : null,
    liveMove: mv.direction === "rising" ? 1 : mv.direction === "falling" ? -1 : 0,
    regime: ms.regime || null,
    roundDrift: r.studyRound ? r.studyRound.drift : null,
    roundVolatilityShift: r.studyRound ? r.studyRound.volatilityShift : null,
    roundVolumeShift: r.studyRound ? r.studyRound.volumeShift : null,
    studyDrift: r.study ? r.study.drift : null,
    studyVolatilityShift: r.study ? r.study.volatilityShift : null,
    studyVolumeShift: r.study ? r.study.volumeShift : null,
    volMeter: Number.isFinite(ms.meter) ? ms.meter : null,
    volumePct: ms.volume && Number.isFinite(ms.volume.percentile) ? ms.volume.percentile : null,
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
  delete f.targetDistance; delete f.targetChance; delete f.historyPattern; // no crowd-following; distance and history are layers 1-2
  const bot = rec.direction === "UP" ? 1 : -1;
  const tl = rec.minutesLeft != null ? clamp(rec.minutesLeft / 15, 0, 1) : 0.5;
  f.modelCallTimesTimeLeft = (Number.isFinite(rec.pUp) ? (rec.pUp - 0.5) * 2 : 0) * Math.sqrt(tl);
  return f;
}
// Starting point: the target math only. (No verdict is made without it.)
function allInAnchor(rec) {
  if (Number.isFinite(rec.targetUpPct)) return { p: rec.targetUpPct / 100, from: "target math" };
  return { p: 0.5, from: "50/50" };
}
const allInOffset = rec => logit(allInAnchor(rec).p) + (Number.isFinite(rec.histZ) ? rec.histZ : 0) + (Number.isFinite(rec.modelPriorZ) ? rec.modelPriorZ : 0);
// How often the all-in verdict was really right at each confidence level ("its 70-80% calls were right X%").
function allInCalibration() {
  const done = scored().filter(x => x.allInOutcome && x.allInUpPct != null);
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
  for (const x of scored()) {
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
  const contrib = [], off = droppedFor("allIn");
  for (const [k, v] of Object.entries(f)) {
    if (off.has(k)) continue;
    const c = (S.allInWeights[k] || 0) * v;
    z += c;
    if (Math.abs(c) > 0.02) contrib.push({ input: k, pushPts: r1((sig(z3 + c) - sig(z3)) * 100) });
  }
  const proof = liveLearningProof(), shadowUp = sig(z);
  const pUp = clamp(proof.proven ? shadowUp : sig(z3), 0.01, 0.99), direction = pUp >= 0.5 ? "UP" : "DOWN";
  contrib.sort((x, y) => Math.abs(y.pushPts) - Math.abs(x.pushPts));
  const n = S.records.filter(x => x.allInOutcome).length;
  const pts = (from, to) => r1((sig(to) - sig(from)) * 100);
  const steps = [
    { step: "BTC price vs target", detail: `${r1(a.p * 100)}% Up from the bot's own math: real BTC price vs the target, minutes left and BTC's real volatility (not Kalshi's odds)` },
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
  const off = droppedFor("allIn");
  for (const [k, v] of Object.entries(f)) if (!off.has(k)) z += (S.allInWeights[k] || 0) * v;
  const err = sig(z) - y;
  for (const [k, v] of Object.entries(f)) {
    const wk = S.allInWeights[k] || 0;
    S.allInWeights[k] = clamp(wk - AI_LR * (err * v + AI_L2 * wk), -3, 3);
  }
}
function tallyOf(list, key) {
  const d = list.filter(x => x[key]), right = d.filter(x => x[key] === "WIN").length;
  return { graded: d.length, wins: right, losses: d.length - right, winRatePct: d.length ? r1((right / d.length) * 100) : null };
}
function allInRecord(auto) {
  const d = scored().filter(x => x.allInOutcome && !!x.auto === !!auto);
  const right = d.filter(x => x.allInOutcome === "WIN").length;
  const last = d.slice(-100), lr = last.filter(x => x.allInOutcome === "WIN").length;
  return { graded: d.length, right, wrong: d.length - right, rightPct: d.length ? r1((right / d.length) * 100) : null,
    last100RightPct: last.length ? r1((lr / last.length) * 100) : null };
}

// ---------- recording ----------
// Called right after a BTC/USD prediction. Never throws into the prediction.
function record({ r, interval, direction, now, kalshi, finalDirection, decidedBy, tc, kalshiCall, allIn, allInLayers, auto, trader, lab }) {
  try {
    const L = kalshi && kalshi.live;
    if (!L || !L.ticker) return null;
    // The auto trader re-checks its pick many times a round: that is ONE record per round, holding its latest pick,
    // so a round is never learned from over and over.
    const old = trader ? S.records.findIndex(x => x.trader && x.ticker === L.ticker && !x.winner) : -1;
    const dup = lab ? S.records.find(x => x.lab && x.ticker === L.ticker) : trader ? null : S.records.find(x => !x.lab && !x.trader && x.ticker === L.ticker && x.interval === interval && !!x.auto === !!auto && now - x.askedAt < 60e3);
    // In the last 2 minutes the answer is nearly decided, so a late re-check is not saved: it would make the record and
    // the learning look better than they are. The round keeps its last pick from before that.
    if (trader && Date.parse(L.closeTime) - now < 120e3) return old >= 0 ? S.records[old] : null;
    const rec = dup || {
      id: now, askedAt: now, interval, direction, auto: !!auto,
      ticker: L.ticker, closeTime: L.closeTime, kalshiTarget: L.target,
      upPct: L.upPct, downPct: L.downPct,
      minutesLeft: L.closeTime ? r1((Date.parse(L.closeTime) - now) / 60e3) : null,
      upDipsSoFar: L.upTimesDroppedTo30to40SoFar || 0, downDipsSoFar: L.downTimesDroppedTo30to40SoFar || 0,
      btcPrice: tc && tc.available ? tc.price : r.price, pUp: +r.p.toFixed(4), confidence: +r.confidence.toFixed(4),
      strategies: (r.strategies || []).map(s => ({ name: s.name, vote: s.signal === "UP" ? 1 : s.signal === "DOWN" ? -1 : 0, why: s.why || s.detail || null })),
      reversalPct: r.rev && r.rev.info ? r.rev.info.chancePct : null,
      reversalFactors: r.rev && r.rev.info && r.rev.info.factors ? r.rev.info.factors.map(x => ({ name: x.name, effectPoints: x.effectPoints, detail: x.detail })) : [],
      finalDirection: finalDirection || direction, decidedBy: decidedBy || "model",
      targetDirection: tc && tc.available ? tc.direction : null, targetUpPct: tc && tc.available ? tc.chanceUpPct : null,
      targetZ: tc && tc.available ? tc.z : null, minutesLeftExact: tc && tc.available ? tc.minutesLeft : null,
      plainUpPct: tc && tc.available ? tc.plainUpPct : null, sizedUpPct: tc && tc.available ? tc.sizedUpPct : null,
      kalshiCallDirection: kalshiCall ? kalshiCall.direction : null, kalshiCallBy: kalshiCall ? kalshiCall.by : null,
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
      const f = features(rec);                                    // histZ is already on rec (set below via allInLayers)
      rec.fastLeanUpPct = r1(leanUp(f) * 100);
      rec.slowLeanUpPct = S.slow ? r1(leanSlow(f) * 100) : null;
      rec.learnedLeanUpPct = S.slow && slowProof().inUse ? rec.slowLeanUpPct : rec.fastLeanUpPct;
      rec.learnedFromAtTheTime = S.totals.resolved;
      if (trader) rec.trader = true;
      if (lab) rec.lab = true;            // one per round: the test lab's first pick
      if (old >= 0) { S.records[old] = rec; save(old); }
      else { S.records.push(rec); save(S.records.length - 1); }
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
  const seen = new Set();                                   // several taps in one round count as one round
  const key = S.slow && slowProof().inUse ? "slowLeanUpPct" : "fastLeanUpPct";
  const leanOf = x => x[key] ?? x.learnedLeanUpPct;
  const judged = scored().filter(x => x.winner && leanOf(x) != null && x.learnedFromAtTheTime >= GATE_TRAINED_AFTER &&
    (baseline !== "target" || x.targetDirection) && !seen.has(x.ticker) && seen.add(x.ticker)).slice(-GATE_WINDOW);
  const n = judged.length;
  const leanRight = judged.filter(x => (leanOf(x) >= 50) === (x.winner === "UP")).length;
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
// Edge = the bot's chance minus what that side costs on Kalshi now, minus the taker fee (0.07 x P x (1-P) per contract,
// Kalshi's standard schedule; the real fee is rounded up per order). Only as good as the bot's chance is.
function edgeFor(direction, chancePct, L) {
  const cost = L ? (direction === "UP" ? L.upPct : L.downPct) : null;
  if (!(cost > 0 && cost < 100) || !Number.isFinite(chancePct)) return null;
  const fee = 7 * (cost / 100) * (1 - cost / 100);
  return { side: direction, botPct: chancePct, costCents: cost, feeCents: r1(fee), edgeCents: r1(chancePct - cost - fee) };
}

// Did past calls near this confidence really win about that often? One graded call per round. Information only.
const PROOF_ROUNDS = 100, PROOF_BAND_MIN = 20;
// Time-left groups, matching the automatic calls at 10, 5 and 2 minutes left.
const TIMES = [["8-15 min left", 8, 16], ["3.5-8 min left", 3.5, 8], ["1-3.5 min left", 1, 3.5], ["under 1 min left", 0, 1]];
const timeGroup = m => TIMES.find(([, lo, hi]) => m >= lo && m < hi) || TIMES[0];
const minutesOf = x => x.minutesLeftExact ?? x.minutesLeft;
function bestTime() {
  return TIMES.map(([label]) => {
    const seen = new Set();
    const done = scored().filter(x => x.allInOutcome && Number.isFinite(minutesOf(x)) && timeGroup(minutesOf(x))[0] === label && !seen.has(x.ticker) && seen.add(x.ticker));
    const right = done.filter(x => x.allInOutcome === "WIN").length;
    return { label, rounds: done.length, rightPct: done.length ? r1((right / done.length) * 100) : null };
  });
}
function proofFor(kind, chancePct, minutesLeft) {
  const group = timeGroup(minutesLeft)[0];
  const get = kind === "allIn"
    ? x => ({ c: x.allInUpPct == null ? null : Math.max(x.allInUpPct, 100 - x.allInUpPct), o: x.allInOutcome })
    : x => ({ c: x.kalshiCallChancePct, o: x.kalshiCallOutcome });
  const seen = new Set(), done = [];
  for (const x of scored()) {
    const v = get(x);
    if (!v.o || !Number.isFinite(v.c) || seen.has(x.ticker) || timeGroup(minutesOf(x))[0] !== group) continue;
    seen.add(x.ticker); done.push(v);
  }
  if (done.length < PROOF_ROUNDS) return { status: "unproven", text: `Not proven yet: ${done.length} of ${PROOF_ROUNDS} rounds graded at ${group}.` };
  const lo = Math.min(90, Math.floor(chancePct / 10) * 10), inBand = done.filter(v => v.c >= lo && v.c < (lo === 90 ? 101 : lo + 10));
  if (inBand.length < PROOF_BAND_MIN) return { status: "unproven", text: `Only ${inBand.length} past calls near this level, not enough to check.` };
  const won = inBand.filter(v => v.o === "WIN").length, said = inBand.reduce((a, v) => a + v.c, 0) / inBand.length;
  const wonPct = (won / inBand.length) * 100;
  // clearly below what was claimed (more than 2 standard errors) = not holding up
  const se = Math.sqrt((said / 100) * (1 - said / 100) / inBand.length) * 100;
  const ok = wonPct >= said - 2 * se;
  return { status: ok ? "holding" : "failing", text: `${ok ? "Holding up" : "NOT holding up"}: calls here said about ${r1(said)}% and won ${r1(wonPct)}% (${inBand.length} rounds).` };
}

// Decides the final call for this Kalshi round. Model call unless the learned call has proven better (see top).
function decide({ r, interval, direction, now, kalshi, tc, brain }) {
  const none = { direction, confidencePct: +(r.confidence * 100).toFixed(1), decidedBy: "model", gate: null };
  try {
    const L = kalshi && kalshi.live;
    if (!L || !L.ticker) return none;
    const probe = {
      direction, pUp: r.p, upPct: L.upPct, kalshiTarget: L.target, minutesLeft: L.closeTime ? (Date.parse(L.closeTime) - now) / 60e3 : null,
      upDipsSoFar: L.upTimesDroppedTo30to40SoFar || 0, downDipsSoFar: L.downTimesDroppedTo30to40SoFar || 0,
      reversalPct: r.rev && r.rev.info ? r.rev.info.chancePct : null,
      strategies: (r.strategies || []).map(s => ({ name: s.name, vote: s.signal === "UP" ? 1 : s.signal === "DOWN" ? -1 : 0 })),
      targetZ: tc && tc.available ? tc.z : null, targetUpPct: tc && tc.available ? tc.chanceUpPct : null,
      flipHist: flipHistFrom(kalshi), ...extraInputs(r)
    };
    const prior = modelPrior(r, interval, probe.minutesLeft);
    probe.histZ = brain && brain.available ? brain.z || 0 : 0;
    probe.modelPriorZ = prior.z;
    const lean = (S.slow && slowProof().inUse ? leanSlow : leanUp)(features(probe)), g = gate();
    const out = { ...none, gate: g, learnedLeanUpPct: r1(lean * 100) };
    out.kalshiCall = kalshiCallFrom(lean, tc);
    probe.learnedLeanUpPct = r1(lean * 100);
    out.allIn = tc && tc.available ? allInVerdict(probe, L.target, brain, prior, L) : null;
    out.allInLayers = { histZ: probe.histZ, modelPriorZ: probe.modelPriorZ };
    for (const [kind, c] of [["allIn", out.allIn], ["call", out.kalshiCall]]) {
      if (!c) continue;
      c.edge = edgeFor(c.direction, c.chancePct, L);
      c.proof = proofFor(kind, c.chancePct, probe.minutesLeft);
      const close = c.chancePct < 60, noEdge = c.edge && c.edge.edgeCents <= 0;
      c.warning = close && noEdge ? "Too close to call, and no edge at this price." : close ? "Too close to call: near a coin flip." : noEdge ? "No edge at this price." : null;
    }
    out.reason = "Main call is the model's own. Kalshi learning only affects the Kalshi call and the all-in verdict, which answer Kalshi's question.";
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
    direction: dir, chancePct: r1(Math.min(0.99, Math.max(lean, 1 - lean)) * 100), by: "learned", gate: g,
    reason: `Learned call used: right ${g.learnedRightPct}% vs target call ${g.modelRightPct}% over the last ${g.graded} rounds (worst case ${g.learnedWorstCasePct}%).` +
      (dir !== tc.direction ? ` It overrode the target call's ${tc.direction}.` : " It agrees with the target call.")
  };
}

// How often the target call really won at each chance level (is "70%" really 70%?).
function targetCalibration() {
  const done = scored().filter(x => x.winner && x.targetDirection && x.targetUpPct != null);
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
  if (rec.expPrice > 0 && rec.kalshiTarget != null) {
    const side = rec.expPrice >= rec.kalshiTarget ? "UP" : "DOWN";
    (side === w ? advantages : mistakes).push(`Expected price at round end ${money(rec.expPrice)} was on the ${side} side of the target - ${side === w ? "right" : "wrong"}`);
  }
  if (rec.revLevel > 0) (won ? advantages : mistakes).push(`Most likely reversal price before the call: ${money(rec.revLevel)}`);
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
  if (S.slow) learnSlow(rec);
  for (const [k, v] of Object.entries(f)) {
    const wk = S.weights[k] || 0;
    S.weights[k] = clamp(wk - LR * (err * v + L2 * wk), -3, 3);
  }
  const t = S.totals;
  t.resolved++;
  if (!rec.lab) { if (rec.outcome === "WIN") t.wins++; else if (rec.outcome === "LOSS") t.losses++; }
  if (!rec.lab && rec.learnedFromAtTheTime > 0 && rec.learnedLeanUpPct != null) {
    t.learnerJudged++;
    if ((rec.learnedLeanUpPct >= 50) === (rec.winner === "UP")) t.learnerRight++;
  }
  const wv = y ? 1 : -1;
  for (const s of rec.strategies || []) {
    if (!s.vote) continue;
    const st = S.signals[s.name] || (S.signals[s.name] = { pointedRight: 0, pointedWrong: 0 });
    if (s.vote === wv) st.pointedRight++; else st.pointedWrong++;
  }
  if (rec.expPrice > 0 && rec.kalshiTarget != null) {
    const st = S.signals["Expected price (side of target)"] || (S.signals["Expected price (side of target)"] = { pointedRight: 0, pointedWrong: 0 });
    if ((rec.expPrice >= rec.kalshiTarget) === (y === 1)) st.pointedRight++; else st.pointedWrong++;
  }
  if (rec.upPct != null && rec.upPct !== 50) {
    const st = S.signals["Kalshi favorite"] || (S.signals["Kalshi favorite"] = { pointedRight: 0, pointedWrong: 0 });
    if ((rec.upPct > 50) === (y === 1)) st.pointedRight++; else st.pointedWrong++;
  }
}

// ---------- input check ----------
// Replays every graded round in order, the way the bot learned them (predict first, then learn), once with all inputs and
// once without each input. An input is ignored only if the calls are PROVEN better without it: at least 300 rounds, better
// by 3 standard errors, and better in both the older and the newer half. Dropped inputs keep being recorded and are
// tested again every time, so one comes back as soon as removing it no longer proves better.
const CHECK_MIN = 300, CHECK_WARMUP = 100, CHECK_SE = 3, CHECK_MAX_DROPS = 5, CHECK_EVERY = 24, CHECK_LAST = 3000;
const KINDS = {
  lean: { lr: LR, l2: L2, feats: features, offset: () => 0, use: () => true },
  allIn: { lr: AI_LR, l2: AI_L2, feats: allInFeatures, offset: allInOffset, use: x => !!x.allInDirection }
};
function checkRounds(kind) {
  const K = KINDS[kind], rounds = new Map();
  for (const x of S.records) {
    if (!x.winner || !K.use(x)) continue;
    if (!rounds.has(x.ticker)) rounds.set(x.ticker, []);
    rounds.get(x.ticker).push({ f: Object.entries(K.feats(x)), o: K.offset(x), y: x.winner === "UP" ? 1 : 0 });
  }
  return [...rounds.values()].slice(-CHECK_LAST);
}
// One pass without the inputs in `off`: the error of each round (made before learning it) and the weights at the end.
function replay(kind, rounds, off) {
  const K = KINDS[kind], w = {}, loss = [];
  const zOf = x => { let z = x.o; for (const [k, v] of x.f) if (!off.has(k)) z += (w[k] || 0) * v; return z; };
  for (const round of rounds) {
    let l = 0;
    for (const x of round) l -= Math.log(clamp(x.y ? sig(zOf(x)) : 1 - sig(zOf(x)), 0.001, 1));
    loss.push(l / round.length);
    for (const x of round) {
      const err = sig(zOf(x)) - x.y;
      for (const [k, v] of x.f) if (!off.has(k)) w[k] = clamp((w[k] || 0) - K.lr * (err * v + K.l2 * (w[k] || 0)), -3, 3);
    }
  }
  return { loss, w };
}
// How clearly b beats a, in standard errors; 0 unless it is better in both halves.
function better(a, b) {
  const d = a.slice(CHECK_WARMUP).map((v, i) => v - b[i + CHECK_WARMUP]), n = d.length;
  const avg = list => list.reduce((s, v) => s + v, 0) / (list.length || 1), mean = avg(d);
  if (n < 2 || !(avg(d.slice(0, n >> 1)) > 0) || !(avg(d.slice(n >> 1)) > 0)) return 0;
  const sd = Math.sqrt(d.reduce((s, v) => s + (v - mean) ** 2, 0) / (n - 1));
  return sd > 0 ? mean / (sd / Math.sqrt(n)) : 0;
}
const breathe = () => new Promise(res => setImmediate(res));    // let the server answer between passes
async function checkKind(kind) {
  const rounds = checkRounds(kind);
  if (rounds.length < CHECK_MIN) return { rounds: rounds.length, needed: CHECK_MIN, tested: 0, dropped: [] };
  const names = [...new Set(rounds.flatMap(r => r.flatMap(x => x.f.map(([k]) => k))))].filter(k => k !== "bias");
  const all = replay(kind, rounds, new Set()), off = new Set();
  let cur = all;
  while (off.size < CHECK_MAX_DROPS) {
    let best = null;
    for (const k of names) {
      if (off.has(k)) continue;
      await breathe();
      const alt = replay(kind, rounds, new Set([...off, k])), t = better(cur.loss, alt.loss);
      if (t >= CHECK_SE && (!best || t > best.t)) best = { k, t, alt };
    }
    if (!best) break;
    off.add(best.k); cur = best.alt;
  }
  return { rounds: rounds.length, needed: CHECK_MIN, tested: names.length, dropped: off.size && better(all.loss, cur.loss) >= CHECK_SE ? [...off] : [] };
}
let checking = false;
async function inputCheck(force) {
  if (checking || !remoteLoaded) return null;
  checking = true;
  try {
    const have = new Set(S.records.filter(x => x.winner).map(x => x.ticker)).size;
    if (!force && S.inputCheck && have - S.inputCheck.have < CHECK_EVERY) return S.inputCheck;
    const out = { checkedAt: new Date().toISOString(), have };
    for (const kind of Object.keys(KINDS)) {
      const before = [...droppedFor(kind)].sort().join("|");
      out[kind] = await checkKind(kind);
      // The set of ignored inputs changed: rebuild the learned weights the same way they were tested.
      if ([...out[kind].dropped].sort().join("|") !== before) {
        const off = new Set(out[kind].dropped), fit = replay(kind, checkRounds(kind), off).w;
        Object.assign(kind === "lean" ? S.weights : S.allInWeights, fit);
      }
      S.inputCheck = { ...S.inputCheck, [kind]: out[kind] };
    }
    S.inputCheck = out;
    save();
    return out;
  } catch (e) { console.warn("[input-check]", e.message); return null; }
  finally { checking = false; }
}

let resolving = null;
async function resolveDue() {
  if (resolving) return resolving;
  resolving = (async () => {
    seedSlow();
    await measureGaps().catch(() => {});
    const flips = require("./kalshi-flips");
    let changed = false;
    for (let i = 0; i < S.records.length; i++) {
      const rec = S.records[i];
      if (rec.winner || !rec.closeTime || Date.parse(rec.closeTime) > Date.now()) continue;
      const w = await flips.roundResult(rec.ticker);
      if (!w) continue;
      rec.winner = w;
      // Older records always have a Kalshi call; a newer one without it is learned from but not scored.
      rec.outcome = rec.kalshiCallDirection ? (w === rec.kalshiCallDirection ? "WIN" : "LOSS") : null;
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

// ---------- paper test lab ----------
// Every round it tries several ways of buying with pretend $5 bets at REAL Kalshi prices, whether auto trading is on or
// off, and keeps the results here in the learner's saved memory forever. It places no orders and uses no keys. Its first pick each
// round is also saved and graded so the learner has one more example to learn from; a learned call still replaces the
// target call only after the same proof as before. It shows which way of buying has really made the most.
const LAB_SETUPS = [
  { id: "min3", name: "Buy from minute 3, hold to end", minute: 3 },
  { id: "min5", name: "Buy from minute 5, hold to end", minute: 5 },
  { id: "min7", name: "Buy from minute 7, hold to end", minute: 7 },
  { id: "sure70", name: "Only 70%+ sure, hold to end", minute: 3, sure: 70 },
  { id: "sure80", name: "Only 80%+ sure, hold to end", minute: 3, sure: 80 },
  { id: "check", name: "Price check on, hold to end", minute: 3, check: true },
  { id: "cash", name: "Buy from minute 3, your cash-outs", minute: 3, cashOut: true },
  // More skip rules, tried side by side on the same real rounds.
  { id: "sure60", name: "Only 60%+ sure, hold to end", minute: 3, sure: 60 },
  { id: "sure65", name: "Only 65%+ sure, hold to end", minute: 3, sure: 65 },
  { id: "edge5", name: "Price check with 5 points to spare", minute: 3, check: true, margin: 5 },
  { id: "cheap", name: "Only pay 60¢ or less, hold to end", minute: 3, max: 0.6 },
  { id: "checksure", name: "Price check + 65%+ sure", minute: 3, check: true, sure: 65 }
];
const LAB_STAKE = 5, LAB_GAP = 0.15, LAB_CALL_MS = 30e3, LAB_PROOF = 100;
const labFee = (n, p) => Math.ceil(0.07 * n * p * (1 - p) * 100 - 1e-9) / 100;
const money2 = v => Math.round(v * 100) / 100;
const lab = () => S.lab || (S.lab = { since: new Date().toISOString(), rounds: 0, totals: {}, open: [] });
// Price to buy / sell one side, from a Kalshi market. null if there is none.
function labPrices(dir, m) {
  const ask = Number(m.yes_ask_dollars), bid = Number(m.yes_bid_dollars);
  const buy = dir === "UP" ? ask : 1 - bid, sell = dir === "UP" ? bid : 1 - ask;
  const ok = v => v > 0 && v < 1;
  return { buy: ok(buy) ? +buy.toFixed(4) : null, sell: ok(sell) ? +sell.toFixed(4) : null };
}
function labClose(round, id, pnl) {
  const b = round.bets[id], T = lab().totals[id] || (lab().totals[id] = { bets: 0, wins: 0, profit: 0, spent: 0, squares: 0 });
  b.pnl = money2(pnl);
  T.bets++; if (b.pnl > 0) T.wins++;
  T.profit = money2(T.profit + b.pnl); T.spent = money2(T.spent + b.cost + b.fee); T.squares = money2(T.squares + b.pnl * b.pnl);
}
// One look at the running round. deps.market() -> Kalshi market, deps.call() -> the bot's pick, deps.exits() -> your cash-outs.
let labCall = null, labBusy = false;
async function labStep(deps, now = Date.now()) {
  if (labBusy || !remoteLoaded) return;
  labBusy = true;
  try {
    await labSettle(now);
    const m = await deps.market();
    if (!m || !(Date.parse(m.close_time) > now)) return;
    const L = lab(), elapsed = 15 * 60e3 - (Date.parse(m.close_time) - now), left = Date.parse(m.close_time) - now;
    if (elapsed < 0) return;
    let round = L.open.find(r => r.ticker === m.ticker);
    if (!round) { round = { ticker: m.ticker, closeTime: m.close_time, firstSeen: elapsed, bets: {} }; L.open.push(round); }
    const exits = deps.exits();
    if (!exits) return;
    const high = exits.exitHigh / 100, low = exits.exitLow / 100;
    let changed = false;
    // cash-outs first
    for (const s of LAB_SETUPS.filter(x => x.cashOut)) {
      const b = round.bets[s.id];
      if (!b || b.pnl != null) continue;
      const p = labPrices(b.dir, m);
      if (p.sell == null) continue;
      const realLow = p.buy != null && p.buy - p.sell <= LAB_GAP + 1e-9;
      if (p.sell >= high - 1e-9 || (p.sell <= low + 1e-9 && realLow)) {
        labClose(round, s.id, b.count * p.sell - labFee(b.count, p.sell) - b.cost - b.fee); changed = true;
      }
    }
    // then buys: nothing in the last 2 minutes, and only setups that saw the round before their minute
    const due = LAB_SETUPS.filter(s => !round.bets[s.id] && elapsed >= s.minute * 60e3 && left >= 2 * 60e3 && round.firstSeen < s.minute * 60e3);
    if (due.length) {
      if (!labCall || labCall.ticker !== m.ticker || now - labCall.at >= LAB_CALL_MS) {
        labCall = { ticker: m.ticker, at: now, v: null };
        const c = await deps.call().catch(() => null);
        if (c && c.ticker === m.ticker) labCall.v = c;
      }
      const c = labCall.v;
      if (c) {
        const price = labPrices(c.direction, (await deps.market()) || m);
        for (const s of due) {
          if (s.sure && !(c.chancePct >= s.sure)) continue;
          // same rule as your Price check button: only buy when the chance beats the price plus the fee
          if (s.check && !(price.buy != null && c.chancePct > 100 * price.buy + 7 * price.buy * (1 - price.buy) + (s.margin || 0))) continue;
          if (s.max && !(price.buy != null && price.buy <= s.max + 1e-9)) continue;
          if (price.buy == null || price.sell == null || price.buy - price.sell > LAB_GAP + 1e-9 || price.buy >= high - 1e-9) continue;
          if (s.cashOut && price.sell <= low + 1e-9) continue;
          let n = Math.floor(LAB_STAKE / price.buy);
          while (n > 0 && n * price.buy + labFee(n, price.buy) > LAB_STAKE + 1e-9) n--;
          if (n < 1) continue;
          round.bets[s.id] = { dir: c.direction, chance: c.chancePct, price: price.buy, count: n, cost: money2(n * price.buy), fee: labFee(n, price.buy) };
          changed = true;
        }
      }
    }
    if (changed) save();
  } finally { labBusy = false; }
}
// After a round ends, every pretend bet still held is paid by the real Kalshi result.
const labAsked = {};
async function labSettle(now) {
  const L = lab();
  for (const round of [...L.open]) {
    if (Date.parse(round.closeTime) > now) continue;
    const bets = Object.entries(round.bets);
    if (bets.some(([, b]) => b.pnl == null)) {
      if (now - (labAsked[round.ticker] || 0) < 30e3) continue;
      labAsked[round.ticker] = now;
      const winner = await require("./kalshi-flips").roundResult(round.ticker).catch(() => null);
      if (!winner) { if (now - Date.parse(round.closeTime) < 86400e3) continue; }
      else for (const [id, b] of bets) if (b.pnl == null) labClose(round, id, (b.dir === winner ? b.count : 0) - b.cost - b.fee);
    }
    if (bets.length) L.rounds++;
    delete labAsked[round.ticker];
    L.open.splice(L.open.indexOf(round), 1);
    save();
  }
}
function labReport() {
  if (!remoteLoaded) return null;
  const L = lab();
  const setups = LAB_SETUPS.map(s => {
    const t = L.totals[s.id] || { bets: 0, wins: 0, profit: 0, spent: 0, squares: 0 }, n = t.bets;
    const mean = n ? t.profit / n : 0, variance = n > 1 ? Math.max(0, (t.squares - n * mean * mean) / (n - 1)) : 0;
    return { id: s.id, name: s.name, bets: n, wins: t.wins, winPct: n ? r1((t.wins / n) * 100) : null, profit: t.profit, spent: t.spent,
      returnPct: t.spent ? r1((t.profit / t.spent) * 100) : null,
      // "proven" = enough bets and the average profit is above zero by 2 standard errors
      proven: n >= LAB_PROOF && mean - 2 * Math.sqrt(variance / n) > 0 };
  });
  const enough = setups.filter(s => s.bets >= LAB_PROOF).sort((a, b) => b.returnPct - a.returnPct);
  return { picks: tallyOf(S.records.filter(x => x.lab), "kalshiCallOutcome"), since: L.since, rounds: L.rounds, stake: LAB_STAKE, needed: LAB_PROOF, setups, best: enough.length ? enough[0].id : null };
}
let labStarted = false;
function labStart(deps) {
  if (labStarted) return;
  labStarted = true;
  const t = setInterval(() => labStep(deps).catch(e => console.warn("[paper-lab]", e.message)), 5000);
  if (t.unref) t.unref();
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
    graded: t.wins + t.losses, wins: t.wins, losses: t.losses,
    winRatePct: t.wins + t.losses ? r1((t.wins / (t.wins + t.losses)) * 100) : null,
    learnedLeanRightPct: t.learnerJudged ? r1((t.learnerRight / t.learnerJudged) * 100) : null,
    learnedLeanJudged: t.learnerJudged,
    signalRecordOnKalshi: sigs,
    learnedWeights: Object.entries(S.weights).map(([k, v]) => ({ input: k, weight: +v.toFixed(3) })).sort((a, b) => Math.abs(b.weight) - Math.abs(a.weight)),
    allInVerdictRecord: allInRecord(false),
    allInAutoRecord: allInRecord(true),
    yourCalls: tallyOf(scored().filter(x => !x.auto), "kalshiCallOutcome"),
    autoCalls: tallyOf(scored().filter(x => x.auto), "kalshiCallOutcome"),
    bestTime: bestTime(),
    priceMatch: priceGap(),
    paperLab: labReport(),
    slowLearner: slowProof(),
    moveSize: sizeCheck(),
    inputCheck: S.inputCheck || { status: "Waiting for its first run (it needs " + CHECK_MIN + " graded rounds)." },
    testLabCalls: tallyOf(S.records.filter(x => x.lab), "kalshiCallOutcome"),
    money: { allIn: moneyRecord("allIn"), kalshi: moneyRecord("kalshi") },
    strongCalls: { atLeastPct: STRONG_PCT, yours: { allIn: strongRecord("allIn", false), kalshi: strongRecord("kalshi", false) },
      auto: { allIn: strongRecord("allIn", true), kalshi: strongRecord("kalshi", true) } },
    allInByConfidence: allInCalibration().filter(b => b.calls).map(({ lo, hi, ...b }) => b),
    allInLearnedAdjustments: Object.entries(S.allInWeights).map(([k, v]) => ({ input: k, weight: +v.toFixed(3) })).sort((a, b) => Math.abs(b.weight) - Math.abs(a.weight)),
    learnedCallStatus: gate(),
    learnedVsTargetCall: gate("target"),
    targetCall: (() => {
      const d = scored().filter(x => x.targetOutcome);
      const w = d.filter(x => x.targetOutcome === "WIN").length;
      return { graded: d.length, rightPct: d.length ? r1((w / d.length) * 100) : null, byChance: targetCalibration() };
    })(),
    recent: S.records.slice(-limit).reverse().map(x => ({
      askedAt: new Date(x.askedAt).toISOString(), ticker: x.ticker, interval: x.interval,
      direction: x.kalshiCallDirection || x.finalDirection || x.direction, modelDirection: x.direction,
      auto: !!x.auto, lab: !!x.lab, expectedPrice: x.expPrice ?? null, reversalPrice: x.revLevel ?? null, kalshiCallBy: x.kalshiCallBy || null, allInDirection: x.allInDirection || null, allInOutcome: x.allInOutcome || null,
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
  const rep = report(400);
  return {
    learnedLeanUpPct: rec ? rec.learnedLeanUpPct : null,
    learnedFrom: S.totals.resolved,
    graded: rep.yourCalls.graded, wins: rep.yourCalls.wins, losses: rep.yourCalls.losses, winRatePct: rep.yourCalls.winRatePct,
    autoCalls: rep.autoCalls, priceMatch: rep.priceMatch, money: rep.money, strongCalls: rep.strongCalls, allInAutoRecord: rep.allInAutoRecord, bestTime: rep.bestTime,
    learnedLeanRightPct: rep.learnedLeanRightPct, learnedLeanJudged: rep.learnedLeanJudged,
    recent: rep.recent.filter(x => x.outcome && !x.auto).slice(0, 5),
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
    for (const t of [setTimeout(inputCheck, 90e3), setInterval(inputCheck, 3600e3)]) if (t.unref) t.unref();
  }
  app.get("/api/kalshi-learning", async (req, res) => {
    try { await resolveDue(); res.json(report(Math.min(200, +req.query.limit || 20))); }
    catch (err) { res.status(502).json({ error: err.message || "Kalshi learning error." }); }
  });
}

// What the bot currently knows about the running Kalshi round, shown with the Analyze and Scan results.
function sharedView(symbol, now = Date.now()) {
  if (symbol !== "BTC/USD") return null;
  for (let i = S.records.length - 1; i >= 0; i--) {
    const x = S.records[i];
    if (!x.closeTime || Date.parse(x.closeTime) <= now) continue;
    if (!x.kalshiCallDirection) continue;
    return {
      kalshiCall: x.kalshiCallDirection, chancePct: x.kalshiCallChancePct, allIn: x.allInDirection,
      allInPct: x.allInUpPct == null ? null : r1(Math.max(x.allInUpPct, 100 - x.allInUpPct)), target: x.kalshiTarget,
      expectedPrice: x.expPrice ?? null, reversalPrice: x.revLevel ?? null, minutesAgo: Math.max(0, Math.round((now - x.askedAt) / 60e3))
    };
  }
  return null;
}

// The bot's most recent Kalshi call in one round (read by kalshi-context.js).
function lastCall(ticker) {
  for (let i = S.records.length - 1; i >= 0; i--) if (S.records[i].ticker === ticker && !S.records[i].lab) return S.records[i];
  return null;
}

// Only when room runs short (see health.js): drop the written explanations inside OLD, finished predictions. They were
// read once, to write the win/loss reason, which is kept. Every prediction, its result, the votes and numbers it learns
// from, the weights and the scores all stay, so nothing learned is lost. The newest 2,000 are left as they are.
const KEEP_FULL = 2000;
function trimOldText() {
  if (!remoteLoaded) return 0;
  let n = 0;
  for (let i = 0; i < S.records.length - KEEP_FULL; i++) {
    const x = S.records[i];
    if (!x.winner) continue;
    let cut = false;
    for (const s of x.strategies || []) if (s.why) { delete s.why; cut = true; }
    for (const f of x.reversalFactors || []) if (f.detail) { delete f.detail; cut = true; }
    if (cut) { n++; save(i); }
  }
  return n;
}

// For the health check: when the last call was saved, how many finished rounds are still not graded, and which
// improvements are in use right now.
function health() {
  const now = Date.now(), last = S.records.length ? S.records[S.records.length - 1].askedAt : null;
  const overdue = S.records.filter(x => !x.winner && x.closeTime && now - Date.parse(x.closeTime) > 30 * 60e3 && now - Date.parse(x.closeTime) < 48 * 3600e3).length;
  return { loaded: remoteLoaded, records: S.records.length, learned: S.totals.resolved, lastCallAt: last, overdue,
    inUse: { slowLearner: !!(S.slow && slowProof().inUse), sixMeasureSize: !sizeCheck().revert, learnedLeanBeatsTargetCall: gate("target").proven } };
}

module.exports = { trimOldText, health, sharedView, inputCheck, labStart, labStep, labReport, lastCall, addTick, priceGap, offsetFor, register, record, decide, targetCall, forPrediction, resolveDue, report };
