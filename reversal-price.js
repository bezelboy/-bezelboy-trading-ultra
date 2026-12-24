"use strict";
// reversal-price.js - the exact price where this market most likely turns back, worked out from THIS market's own real candles.
//  1) Finds the price levels where this market has really turned before (swing highs = resistance, swing lows = support).
//  2) For each level it counts how many times price came up to it and how many of those times price really turned
//     away (moved 0.8 ATR back within 8 candles before pushing 0.8 ATR through it (so a coin-flip market scores about 50%)): "turned 7 of 11 times = 64%".
//  3) For the current call it picks the level in the call's direction (above for UP, below for DOWN) that scores best on
//     real history: (how often price in this market really reaches that far in one candle) x (how often it turned there).
//  4) Also reports where price has typically ended up in the past when a call like this failed (25% / median / 75%).
// Everything comes from the candles passed in (fetched fresh for every prediction). Nothing is invented: when there is
// not enough history it says so. It never touches the UP/DOWN call or the confidence.
const outcomes = require("./outcomes");
const K = 3, LOOK = 600, TURN_ATR = 0.8, TURN_BARS = 8, MIN_TOUCH = 3;

const quant = (a, q) => { if (!a.length) return null; const s = a.slice().sort((x, y) => x - y); const i = (s.length - 1) * q, lo = Math.floor(i), hi = Math.ceil(i); return s[lo] + (s[hi] - s[lo]) * (i - lo); };
const digits = p => (p < 10 ? 5 : p < 1000 ? 3 : 2);
const rnd = (v, p) => +v.toFixed(digits(p));

function atrOf(cs, n = 14) {
  let s = 0, k = 0;
  for (let i = Math.max(1, cs.length - n); i < cs.length; i++) {
    const c = cs[i], q = cs[i - 1];
    s += Math.max(c.h - c.l, Math.abs(c.h - q.c), Math.abs(c.l - q.c)); k++;
  }
  return k ? s / k : 0;
}

// Cluster pivot prices that sit within tol of each other into zones.
function zonesFrom(prices, tol) {
  const s = prices.slice().sort((a, b) => a - b), out = [];
  for (const p of s) {
    const z = out[out.length - 1];
    if (z && p - z.hi <= tol) { z.hi = p; z.n++; z.sum += p; } else out.push({ lo: p, hi: p, n: 1, sum: p });
  }
  return out.map(z => ({ level: z.sum / z.n, lo: z.lo, hi: z.hi, pivots: z.n }));
}

// How often did price really come up to this zone and turn away?
function history(cs, z, kind, tol, A, from = 1, to = cs.length - 1) {
  let touches = 0, turned = 0, i = Math.max(1, from);
  const L = z.level;
  while (i < to) {
    const c = cs[i], q = cs[i - 1];
    const approached = kind === "res" ? (c.h >= L - tol && q.h < L - tol) || (c.h >= L - tol && q.c < L - tol) : (c.l <= L + tol && q.l > L + tol) || (c.l <= L + tol && q.c > L + tol);
    if (!approached) { i++; continue; }
    touches++;
    let did = false, broke = false;
    for (let j = i + 1; j <= Math.min(cs.length - 1, i + TURN_BARS); j++) {
      const d = cs[j];
      if (kind === "res") { if (d.h > L + TURN_ATR * A) { broke = true; break; } if (L - d.c >= TURN_ATR * A) { did = true; break; } }
      else { if (d.l < L - TURN_ATR * A) { broke = true; break; } if (d.c - L >= TURN_ATR * A) { did = true; break; } }
    }
    if (did && !broke) turned++;
    i += TURN_BARS + 1; // one visit counts once
  }
  return { touches, turned };
}

function compute({ candles, price, up, symbol, htf, htfName, learn, volCandles }) {
  const cs = candles.slice(-LOOK);
  if (cs.length < 120 || !(price > 0)) return { available: false, reason: "Not enough candles to read this market's turning points." };
  const A = atrOf(cs);
  if (!(A > 0)) return { available: false, reason: "No measurable price movement in the recent candles." };
  const tol = 0.3 * A;
  const L0 = learn || {};

  const hiP = [], loP = [];
  for (let i = K; i < cs.length - K; i++) {
    let isH = true, isL = true;
    for (let k = 1; k <= K; k++) {
      if (cs[i].h <= cs[i - k].h || cs[i].h <= cs[i + k].h) isH = false;
      if (cs[i].l >= cs[i - k].l || cs[i].l >= cs[i + k].l) isL = false;
    }
    if (isH) hiP.push(cs[i].h);
    if (isL) loP.push(cs[i].l);
  }
  const res = zonesFrom(hiP, tol).map(z => ({ ...z, kind: "res", ...history(cs, z, "res", tol, A) }));
  const sup = zonesFrom(loP, tol).map(z => ({ ...z, kind: "sup", ...history(cs, z, "sup", tol, A) }));
  const rate = z => (z.turned + 2) / (z.touches + 4);      // shrunk toward 50% so 2 of 2 does not look like 100%
  const view = z => ({
    price: rnd(z.level, price), zone: [rnd(z.lo, price), rnd(z.hi, price)], type: z.kind === "res" ? "resistance" : "support",
    timesPriceCameHere: z.touches, timesItTurned: z.turned, turnedPct: z.touches ? +(100 * z.turned / z.touches).toFixed(0) : null,
    distancePct: +(100 * Math.abs(z.level - price) / price).toFixed(3), distanceATR: +(Math.abs(z.level - price) / A).toFixed(2)
  });

  // HONEST TURN RATE. Levels are defined by past turns, so counting those same turns would make every level look like 100%.
  // Instead: build levels from the older 60% of candles only, then count how they behaved on the newer 40% they never saw.
  const split = Math.floor(cs.length * 0.6), old = cs.slice(0, split), oh = [], ol = [];
  for (let i = K; i < old.length - K; i++) {
    let isH = true, isL = true;
    for (let k = 1; k <= K; k++) {
      if (old[i].h <= old[i - k].h || old[i].h <= old[i + k].h) isH = false;
      if (old[i].l >= old[i - k].l || old[i].l >= old[i + k].l) isL = false;
    }
    if (isH) oh.push(old[i].h);
    if (isL) ol.push(old[i].l);
  }
  const pool = (zs, kind) => zs.reduce((a, z) => { const h = history(cs, z, kind, tol, A, split, cs.length - 1); a.v += h.touches; a.t += h.turned; return a; }, { v: 0, t: 0 });
  const r1 = pool(zonesFrom(oh, tol), "res"), s1 = pool(zonesFrom(ol, tol), "sup");
  const real = { v: r1.v + s1.v, t: r1.t + s1.t };
  const realRate = real.v >= 20 ? real.t / real.v : null;

  // How often does price in this market really travel at least this far from the open in one candle?
  const reachRate = (dist, dirUp) => {
    let n = 0, hit = 0;
    for (let i = 0; i < cs.length; i++) { n++; if ((dirUp ? cs[i].h - cs[i].o : cs[i].o - cs[i].l) >= dist) hit++; }
    return hit / n;
  };

  // ---- extra evidence for each candidate level (all from real candles) ----
  const long = htf && htf.length >= 50 ? htf : cs, lastT = cs[cs.length - 1].t, DAY = 86400e3;
  const dayStart = Math.floor(lastT / DAY) * DAY, within = (a, b) => long.filter(c => c.t >= a && c.t < b);
  const hl = arr => arr.length ? { hi: Math.max(...arr.map(c => c.h)), lo: Math.min(...arr.map(c => c.l)) } : null;
  const today = hl(within(dayStart, lastT + 1)), yest = hl(within(dayStart - DAY, dayStart)), week = hl(within(lastT - 7 * DAY, lastT + 1));
  const refList = [];
  if (yest) { refList.push({ level: yest.hi, label: "yesterday's high" }, { level: yest.lo, label: "yesterday's low" }); }
  if (today) { refList.push({ level: today.hi, label: "today's high" }, { level: today.lo, label: "today's low" }); }
  if (week) { refList.push({ level: week.hi, label: "this week's high" }, { level: week.lo, label: "this week's low" }); }
  const step = price >= 100 && price < 1000 ? 1 : Math.pow(10, Math.floor(Math.log10(price)) - 1);
  const roundOf = L => Math.round(L / step) * step;
  for (const k of [-3, -2, -1, 0, 1, 2, 3]) refList.push({ level: roundOf(price) + k * step, label: "round number" });

  // the higher timeframe's own turning levels
  let htfZ = null, tolH = 0;
  if (htf && htf.length >= 80) {
    const ch = htf.slice(-LOOK), Ah = atrOf(ch); tolH = 0.3 * Ah;
    const hp = [], lp = [];
    for (let i = K; i < ch.length - K; i++) {
      let isH = true, isL = true;
      for (let k = 1; k <= K; k++) { if (ch[i].h <= ch[i - k].h || ch[i].h <= ch[i + k].h) isH = false; if (ch[i].l >= ch[i - k].l || ch[i].l >= ch[i + k].l) isL = false; }
      if (isH) hp.push(ch[i].h); if (isL) lp.push(ch[i].l);
    }
    htfZ = { res: zonesFrom(hp, tolH), sup: zonesFrom(lp, tolH) };
  }
  // Real traded volume (crypto and stocks, from the same exchange candles the market-state button uses).
  const vcs = (volCandles || []).slice(-LOOK);
  const hasVol = vcs.length >= 60 && vcs.slice(-50).every(c => Number.isFinite(c.v)) && vcs.reduce((a, c) => a + (c.v || 0), 0) > 0;
  const volAround = L => {
    if (!hasVol) return null;
    const avg = vcs.reduce((a, c) => a + c.v, 0) / vcs.length;
    const near = vcs.filter(c => c.l - tol <= L && c.h + tol >= L);
    if (near.length < 3 || !(avg > 0)) return null;
    return (near.reduce((a, c) => a + c.v, 0) / near.length) / avg;
  };

  // thin-session check: is this hour of the day normally quiet in this market?
  const hr = new Date(lastT).getUTCHours(), ranges = cs.map(c => ({ h: new Date(c.t).getUTCHours(), r: c.h - c.l }));
  const sameHr = ranges.filter(x => x.h === hr);
  const allR = ranges.reduce((a, x) => a + x.r, 0) / ranges.length;
  const sessionRatio = sameHr.length >= 5 && allR > 0 ? (sameHr.reduce((a, x) => a + x.r, 0) / sameHr.length) / allR : null;
  const thin = sessionRatio != null && sessionRatio < 0.75;
  const cost = outcomes.costPct(symbol || "", price);

  const confirmFor = (z, kind) => {
    const c = [];
    const zs = htfZ && htfZ[kind];
    if (zs && zs.some(q => z.level >= q.lo - tolH && z.level <= q.hi + tolH)) c.push({ type: "higherTimeframe", text: `Also a turning level on the ${htfName || "higher timeframe"} chart` });
    if (Math.abs(z.level - roundOf(z.level)) <= tol) c.push({ type: "roundNumber", text: `Close to the round number ${rnd(roundOf(z.level), price)}` });
    const rf = refList.find(r => r.label !== "round number" && Math.abs(r.level - z.level) <= tol);
    if (rf) c.push({ type: "dayWeek", text: `Near ${rf.label} (${rnd(rf.level, price)})` });
    const v = volAround(z.level);
    if (v != null && v >= 1.3) c.push({ type: "volume", text: `Candles that traded at this price averaged ${v.toFixed(1)}x the usual volume` });
    return c;
  };

  // reference levels (round numbers, day/week highs and lows) join the swing levels as candidates, tested on the same history
  const kind = up ? "res" : "sup";
  const refZones = refList.filter(r => (up ? r.level > price + 0.1 * A : r.level < price - 0.1 * A) && Math.abs(r.level - price) <= 3 * A)
    .map(r => ({ level: r.level, lo: r.level, hi: r.level, pivots: 0, kind, source: r.label, ...history(cs, { level: r.level }, kind, tol, A) }));
  const swing = (up ? res : sup).filter(z => (up ? z.level > price + 0.1 * A : z.level < price - 0.1 * A)).map(z => ({ ...z, source: "swing level" }));
  const pool0 = swing.concat(refZones).filter(z => z.touches >= (z.source === "swing level" ? MIN_TOUCH : 2) && Math.abs(z.level - price) <= 3 * A);
  const seen = [];
  const cand = pool0.filter(z => { if (seen.some(x => Math.abs(x - z.level) <= tol * 0.5)) return false; seen.push(z.level); return true; }).map(z => {
    const reach = Math.min(1, reachRate(Math.max(0, Math.abs(z.level - price) - tol), up) * (L0.reachScale || 1));
    const conf = confirmFor(z, kind), sc = reach * rate(z) * (1 + 0.15 * Math.min(4, conf.length)) * (thin ? 0.85 : 1);
    return { z, reach, conf, score: sc };
  }).sort((a, b) => (b.score - a.score) || (Math.abs(a.z.level - price) - Math.abs(b.z.level - price)));
  const mkCand = c => ({
    ...view(c.z), source: c.z.source,
    chanceItReachesThisPct: +(c.reach * 100).toFixed(0),
    chanceItTurnsHerePct: realRate != null ? +(realRate * 100).toFixed(0) : null,
    confirmations: c.conf, insideTradingCost: 100 * Math.abs(c.z.level - price) / price < cost,
    score: +c.score.toFixed(4),
    meaning: `${c.z.kind === "res" ? "Resistance" : "Support"} (${c.z.source}): in this market's recent candles price came up to this level ${c.z.touches} times and turned back ${c.z.turned} times (${c.z.touches ? Math.round(100 * c.z.turned / c.z.touches) : 0}%; those counts include the turns that created the level, so they flatter it). In about ${(c.reach * 100).toFixed(c.reach < 0.1 ? 1 : 0)}% of past candles price travelled at least this far from the open.`
  });
  const candidates = cand.slice(0, 5).map(mkCand);
  const best = cand[0];

  // Where price has typically ended when a call like this FAILED: the 1-candle moves against the call, from real history.
  const moves = [];
  for (let i = 1; i < cs.length; i++) moves.push((cs[i].c - cs[i - 1].c) / cs[i - 1].c);
  const adverse = moves.filter(m => (up ? m < 0 : m > 0)).map(Math.abs);
  // volatility right now compared with this market's normal (volatility comes in clusters)
  const recent = moves.slice(-20), sd = a => Math.sqrt(a.reduce((s, v) => s + v * v, 0) / Math.max(1, a.length));
  const vr = Math.max(0.6, Math.min(1.6, sd(recent) / (sd(moves) || 1)));
  const fail = adverse.length >= 30 ? [0.25, 0.5, 0.75].map(q => rnd(price * (1 + (up ? -1 : 1) * quant(adverse, q) * vr), price)) : null;

  const around = (up ? res : sup).filter(z => z.touches >= MIN_TOUCH).sort((a, b) => Math.abs(a.level - price) - Math.abs(b.level - price)).slice(0, 3).map(view);
  const floor = (up ? sup : res).filter(z => (up ? z.level < price : z.level > price) && z.touches >= MIN_TOUCH).sort((a, b) => Math.abs(a.level - price) - Math.abs(b.level - price))[0];

  return {
    available: true,
    atr: rnd(A, price), atrRaw: A, tolerance: tol,
    session: sessionRatio != null ? { hourUTC: hr, activityVsNormalPct: +(sessionRatio * 100).toFixed(0), thin, note: thin ? "This hour is normally quiet in this market, so levels hold less reliably; the level's score is cut by 15%." : "This hour is normally as active as usual or more." } : null,
    tradingCostPct: +cost.toFixed(4), volumeInFeed: Boolean(hasVol),
    learnedFromResults: (L0.nMove || L0.nReach) ? { endPriceScale: +(L0.moveScale || 1).toFixed(2), reachScale: +(L0.reachScale || 1).toFixed(2), finishedMoves: L0.nMove || 0, finishedReach: L0.nReach || 0 } : null,
    mostLikelyReversalPrice: candidates[0] || null,
    candidates,
    noLevelReason: best ? null : "No turning level with at least 3 past visits sits within 3 ATR in the direction of this call, so none is claimed.",
    howOftenLevelsReallyTurn: {
      levelsBuiltFromOlderCandles: true, laterVisits: real.v, turnedPct: realRate != null ? +(realRate * 100).toFixed(0) : null,
      meaning: "Levels were found in the older 60% of this market's candles and counted on the newer 40% they were not built from. All numbers come from the market's real candles."
    },
    typicalTurningLevels: around,
    nearestLevelAgainstTheCall: floor ? view(floor) : null,
    ifTheCallFails: fail ? { endsAround: fail[1], middleHalfRange: [Math.min(fail[0], fail[2]), Math.max(fail[0], fail[2])], volatilityScale: +vr.toFixed(2), basedOnCandles: adverse.length, meaning: "Price in this market, in the candles that moved against the call's direction, has typically ended about here (middle value), and half of the time between the two range ends." } : null,
    basedOnCandles: cs.length,
    note: "Worked out fresh from this market's real candles for this prediction. A level is a place price has turned before, not a guarantee it will turn again. The live scoreboard checks it."
  };
}


// ---- Exact counts on the market itself over the past hour / 24 hours ----
// Counted on the candles of the timeframe you picked (and, as extra detail, on 1-minute candles). 'Visits' = times price
// came up to the level in the window; 'turned' = times it then moved 0.8 ATR back before pushing 0.8 ATR through it
// (ATR of the candles being counted, within 8 candles).
function recent({ tf, c1, rp }) {
  const tol = rp.tolerance;
  const mk = (cs, A, mins) => L => {
    if (!cs || cs.length < 30 || !(A > 0)) return null;
    const last = cs[cs.length - 1].t, from = cs.findIndex(c => c.t >= last - mins * 60e3), n = from < 0 ? 0 : cs.length - from;
    if (from < 0 || n < 3) return { candlesInWindow: Math.max(0, n), tooFew: true };
    const h = history(cs, { level: L.price }, L.type === "resistance" ? "res" : "sup", tol, A, Math.max(1, from), cs.length - 1);
    return { candlesInWindow: n, visits: h.touches, turned: h.turned, turnedPct: h.touches ? +(100 * h.turned / h.touches).toFixed(0) : null };
  };
  const levels = [];
  const add = z => { if (z && !levels.some(x => x.price === z.price)) levels.push(z); };
  (rp.candidates || []).slice(0, 2).forEach(add); (rp.typicalTurningLevels || []).forEach(add);
  const A1 = c1 && c1.length >= 30 ? atrOf(c1.slice(-200), 14) : 0;
  const onTf = mk(tf, tf && tf.length > 14 ? atrOf(tf.slice(-200), 14) : 0, 0), tfH = mk(tf, tf && tf.length > 14 ? atrOf(tf.slice(-200), 14) : 0, 60), tfD = mk(tf, tf && tf.length > 14 ? atrOf(tf.slice(-200), 14) : 0, 1440);
  const m1H = mk(c1, A1, 60), m1D = mk(c1, A1, 1440);
  const rows = levels.slice(0, 4).map(z => ({
    price: z.price, type: z.type,
    onYourTimeframe: { pastHour: tfH(z), past24Hours: tfD(z) },
    oneMinute: { pastHour: m1H(z), past24Hours: m1D(z) }
  }));
  return { available: true, levels: rows,
    meaning: "Counted on the market's own candles (your chosen timeframe first, 1-minute as extra detail), not on your predictions." };
}

// After the live order book has been read: boost a level where a lot is resting, trim one where almost nothing is, re-pick the best.
function rerank(rp, depth) {
  if (!rp || !rp.available || !rp.candidates || !rp.candidates.length) return;
  if (!depth || !depth.available) { rp.orderBook = { available: false, reason: depth ? depth.reason : "Not read." }; return; }
  rp.orderBook = { available: true, source: depth.source, readAt: depth.readAt };
  for (const c of rp.candidates) {
    const d = depth.levels.find(x => x.price === c.price);
    if (!d || d.ratio == null) continue;
    c.orderBook = { restingVsUsualX: d.ratio };
    if (d.ratio >= 2) { c.confirmations.push({ type: "orderBook", text: `Order book (${depth.source}) shows ${d.ratio}x the usual resting size here, so it looks defended` }); c.score = +(c.score * 1.25).toFixed(4); }
    else if (d.ratio < 0.5) { c.confirmations.push({ type: "orderBookThin", text: `Order book (${depth.source}) shows only ${d.ratio}x the usual resting size here, so it looks weak` }); c.score = +(c.score * 0.9).toFixed(4); }
  }
  rp.candidates.sort((a, b) => b.score - a.score);
  rp.mostLikelyReversalPrice = rp.candidates[0];
}

// What finished predictions say about this market: how far real moves went compared with the expected end price, and how
// often price really reached the named level compared with the predicted chance. Phased in with the number of results.
function learnFrom(log, symbol, interval) {
  const mine = log.filter(p => p.symbol === symbol && p.interval === interval);
  const pe = mine.filter(p => p.pe && p.pe.movePct != null && p.exitPrice != null && p.price > 0);
  let moveScale = 1;
  if (pe.length >= 10) {
    let a = 0, b = 0;
    for (const p of pe) { const d = p.direction === "UP" ? 1 : -1; a += d * (p.exitPrice - p.price) / p.price * 100; b += p.pe.movePct; }
    if (b > 0) moveScale = Math.max(0, Math.min(2, 1 + (a / b - 1) * pe.length / (pe.length + 30)));
  }
  const rr = mine.filter(p => p.rp && p.rp.reached != null && Number.isFinite(p.rp.reachPct));
  let reachScale = 1;
  if (rr.length >= 10) {
    const act = rr.filter(p => p.rp.reached).length / rr.length, pred = rr.reduce((s, p) => s + p.rp.reachPct, 0) / rr.length / 100;
    reachScale = Math.max(0.5, Math.min(1.5, 1 + ((act + 0.05) / (pred + 0.05) - 1) * rr.length / (rr.length + 40)));
  }
  return { moveScale, reachScale, nMove: pe.length, nReach: rr.length };
}

// How often the real end price landed on the expected price, or near it. Counted from finished predictions (real prices).
// "Directly on" = within $1. "Within $50" includes those; higher / lower = where the real price ended. BTC/USD only
// (dollar distances mean nothing across different markets).
function hitsFor(log, symbol, interval) {
  if (symbol !== "BTC/USD") return null;
  const d = log.filter(p => p.symbol === symbol && p.interval === interval && p.pe && Number.isFinite(p.pe.price) && Number.isFinite(p.exitPrice) && (p.outcome === "WIN" || p.outcome === "LOSS" || p.outcome === "DRAW"));
  const n = d.length, gap = d.map(p => +(p.exitPrice - p.pe.price).toFixed(2));
  const count = test => { const c = gap.filter(test).length; return { count: c, pct: n ? +((c / n) * 100).toFixed(1) : null }; };
  return {
    tested: n, direct: count(g => Math.abs(g) <= 1), exact: count(g => g === 0), within50: count(g => Math.abs(g) <= 50),
    higher50: count(g => g > 1 && g <= 50), lower50: count(g => g < -1 && g >= -50), farther: count(g => Math.abs(g) > 50),
    within25: count(g => Math.abs(g) <= 25), higher25: count(g => g > 1 && g <= 25), lower25: count(g => g < -1 && g >= -25)
  };
}

// The same counts for the reversal price: how close the furthest point price really went (the high for an UP call, the
// low for a DOWN call) came to the named reversal price. Only predictions that saved that point can be counted.
function reversalHitsFor(log, symbol, interval) {
  if (symbol !== "BTC/USD") return null;
  const d = log.filter(p => p.symbol === symbol && p.interval === interval && p.rp && Number.isFinite(p.rp.price) && Number.isFinite(p.rp.turnedAt));
  const n = d.length, gap = d.map(p => +(p.rp.turnedAt - p.rp.price).toFixed(2));
  const count = test => { const c = gap.filter(test).length; return { count: c, pct: n ? +((c / n) * 100).toFixed(1) : null }; };
  return {
    tested: n, direct: count(g => Math.abs(g) <= 1), exact: count(g => g === 0), within50: count(g => Math.abs(g) <= 50),
    higher50: count(g => g > 1 && g <= 50), lower50: count(g => g < -1 && g >= -50), farther: count(g => Math.abs(g) > 50),
    within25: count(g => Math.abs(g) <= 25), higher25: count(g => g > 1 && g <= 25), lower25: count(g => g < -1 && g >= -25)
  };
}

// Learning from the within $25 / $50 results. kind "pe" = expected end price, "rp" = reversal price. Every finished
// prediction shows how far off the price was (measured from the price before any learned shift). The typical miss is
// added to the next price ONLY if, on at least 30 finished predictions, shifting each by the typical miss of the ones
// before it would have landed MORE of them within $25 / $50 (and no fewer on either). Capped at 0.1%. BTC/USD only.
// It never changes UP / DOWN.
const SHIFT_NEEDED = 30;
function shiftFor(log, symbol, interval, kind) {
  const actual = p => (kind === "pe" ? p.exitPrice : p.rp.turnedAt);
  const d = log.filter(p => p.symbol === symbol && p.interval === interval && p[kind] && Number.isFinite(p[kind].price))
    .map(p => ({ a: actual(p), b: Number.isFinite(p[kind].raw) ? p[kind].raw : p[kind].price }))
    .filter(x => Number.isFinite(x.a) && x.b > 0).slice(-300);
  const gaps = d.map(x => (x.a - x.b) / x.b);
  const median = a => { const s = [...a].sort((x, y) => x - y), m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };
  const cap = v => Math.max(-0.001, Math.min(0.001, v));
  const out = { learnedFrom: d.length, needed: SHIFT_NEEDED, used: false, shift: 0 };
  if (symbol !== "BTC/USD" || d.length < SHIFT_NEEDED) return out;
  const t = { n: 0, b25: 0, a25: 0, b50: 0, a50: 0 };
  for (let i = 20; i < d.length; i++) {
    const before = Math.abs(d[i].a - d[i].b), after = Math.abs(d[i].a - d[i].b * (1 + cap(median(gaps.slice(0, i)))));
    t.n++;
    if (before <= 25) t.b25++; if (after <= 25) t.a25++;
    if (before <= 50) t.b50++; if (after <= 50) t.a50++;
  }
  out.test = { tested: t.n, within25Before: t.b25, within25After: t.a25, within50Before: t.b50, within50After: t.a50 };
  if (t.a25 >= t.b25 && t.a50 >= t.b50 && t.a25 + t.a50 > t.b25 + t.b50) { out.used = true; out.shift = cap(median(gaps)); }
  return out;
}
// Moves the named price (and its range / zone) by the learned shift. Keeps the unshifted price for the next lesson.
function applyShift(rp, log, symbol, interval) {
  if (symbol !== "BTC/USD") return;
  const move = (v, s) => rnd(v * (1 + s), v);
  const e = rp.expectedEnd;
  if (e && e.available) {
    const l = shiftFor(log, symbol, interval, "pe");
    e.rawPrice = e.expectedPrice;
    if (l.used) { e.expectedPrice = move(e.expectedPrice, l.shift); e.range = e.range.map(v => move(v, l.shift)); }
    e.learning = { ...l, dollars: +(e.expectedPrice - e.rawPrice).toFixed(2) };
  }
  const m = rp.mostLikelyReversalPrice;
  if (m && Number.isFinite(m.price)) {
    const l = shiftFor(log, symbol, interval, "rp");
    m.rawPrice = m.price;
    if (l.used) { m.price = move(m.price, l.shift); if (Array.isArray(m.zone)) m.zone = m.zone.map(v => move(v, l.shift)); }
    rp.learning = { ...l, dollars: +(m.price - m.rawPrice).toFixed(2) };
  }
}

// Does the end-price estimate beat "price just stays where it was" on THIS market's finished predictions?
function verdictFor(log, symbol, interval) {
  const d = log.filter(p => p.symbol === symbol && p.interval === interval && p.pe && p.pe.errPct != null);
  if (d.length < 50) return { state: "unproven", finished: d.length, text: `Not proven yet: ${d.length} of 50 finished predictions needed on this market and timeframe before judging whether the end-price estimate beats "price just stays where it was".` };
  const avg = k => d.reduce((s, p) => s + p.pe[k], 0) / d.length, e = avg("errPct"), nv = avg("naiveErrPct");
  return e < nv * 0.98
    ? { state: "proven", finished: d.length, text: `On ${d.length} finished predictions here the estimate's average error (${e.toFixed(4)}%) beat "price stays" (${nv.toFixed(4)}%).` }
    : { state: "notBeating", finished: d.length, text: `On ${d.length} finished predictions here the estimate's average error (${e.toFixed(4)}%) did NOT beat "price stays" (${nv.toFixed(4)}%). Treat it as unreliable.` };
}

// ---- Price the bot expects at the END of the chosen timeframe, from real moves and the model's confidence. ----
// The market's real one-candle moves (sizes) are re-weighted: the called direction gets weight = model confidence,
// the opposite direction 1 - confidence. The middle (median) of that distribution is the expected price; the 25%/75%
// points give the range. Sizes are scaled by how active the market is now compared with normal. No random numbers.
function endPrice({ candles, price, up, conf, scale }) {
  const cs = candles.slice(-LOOK);
  const moves = [];
  for (let i = 1; i < cs.length; i++) moves.push(Math.abs((cs[i].c - cs[i - 1].c) / cs[i - 1].c));
  if (moves.length < 60 || !(conf >= 0.5 && conf <= 1)) return { available: false, reason: "Not enough candles to estimate the end price." };
  const sd = a => Math.sqrt(a.reduce((s, v) => s + v * v, 0) / Math.max(1, a.length));
  const vr = Math.max(0.6, Math.min(1.6, sd(moves.slice(-20)) / (sd(moves) || 1)));
  const sc = Number.isFinite(scale) ? scale : 1, dir = up ? 1 : -1, n = moves.length, pts = [];
  for (const m of moves) { pts.push({ r: dir * m * vr * sc, w: conf / n }); pts.push({ r: -dir * m * vr * sc, w: (1 - conf) / n }); }
  pts.sort((a, b) => a.r - b.r);
  const q = x => { let acc = 0; for (const p of pts) { acc += p.w; if (acc >= x) return p.r; } return pts[pts.length - 1].r; };
  const px = r => rnd(price * (1 + r), price);
  const mean = pts.reduce((s, p) => s + p.r * p.w, 0);
  return {
    available: true, expectedPrice: px(q(0.5)), averageOutcome: px(mean), range: [px(q(0.25)), px(q(0.75))],
    expectedMovePct: +(100 * q(0.5)).toFixed(4), volatilityScale: +vr.toFixed(2), learnedScale: +sc.toFixed(2), basedOnCandles: n,
    meaning: "Where the bot expects price to be when this timeframe ends. Half of the time price should end between the two range prices. Built from this market's real one-candle moves and the model's confidence; small because one candle rarely moves far."
  };
}

// For the scoreboard: after a prediction ends, did price reach the named level, and did it turn there?
function check(p, cs) {
  if (p.pe && p.exitPrice != null) {   // how close was the expected end price, compared with "price stays where it was"?
    p.pe.errPct = +(100 * Math.abs(p.exitPrice - p.pe.price) / p.exitPrice).toFixed(4);
    p.pe.naiveErrPct = +(100 * Math.abs(p.exitPrice - p.price) / p.exitPrice).toFixed(4);
    p.pe.inRange = p.exitPrice >= p.pe.lo && p.exitPrice <= p.pe.hi;
  }
  const rp = p.rp;
  if (!rp || !cs || !cs.length || p.exitPrice == null) return;
  const win = cs.filter(c => c.t >= p.askedAt && c.t < p.resolvesAt);
  if (!win.length) return;
  const up = p.direction === "UP";
  const reached = up ? Math.max(...win.map(c => c.h)) >= rp.lo : Math.min(...win.map(c => c.l)) <= rp.hi;
  rp.reached = reached;
  rp.turnedAt = up ? Math.max(...win.map(c => c.h)) : Math.min(...win.map(c => c.l));   // the furthest price went before the end
  rp.turnedAfter = reached ? (up ? p.exitPrice < rp.price : p.exitPrice > rp.price) : null; // closed back on the near side of the level
  if (rp.fail) rp.failInBand = (p.outcome === "LOSS") ? (p.exitPrice >= rp.fail[0] && p.exitPrice <= rp.fail[1]) : null;
}

function endSummary(log) {
  const d = log.filter(p => p.pe && p.pe.errPct != null);
  if (!d.length) return { resolved: 0, note: "No finished predictions with an expected end price yet." };
  const avg = k => +(d.reduce((s, p) => s + p.pe[k], 0) / d.length).toFixed(4);
  return { resolved: d.length, averageErrorPct: avg("errPct"), errorIfPriceJustStayedPct: avg("naiveErrPct"), endedInsideRangePct: +(100 * d.filter(p => p.pe.inRange).length / d.length).toFixed(1), meaning: "If the average error is not below the 'price just stayed' error, the end-price estimate adds nothing. The range holds the middle half, so about 50% is expected inside it. Needs ~50+ results." };
}
function summary(log) {
  const done = log.filter(p => p.rp && p.rp.reached != null);
  if (!done.length) return { resolved: 0, note: "No finished predictions with a reversal price yet.", endPrice: endSummary(log) };
  const reached = done.filter(p => p.rp.reached), turned = reached.filter(p => p.rp.turnedAfter);
  const lost = done.filter(p => p.rp.failInBand != null), inBand = lost.filter(p => p.rp.failInBand);
  const avgPred = done.reduce((s, p) => s + p.rp.reachPct, 0) / done.length;
  return {
    resolved: done.length,
    priceReachedTheLevelPct: +(100 * reached.length / done.length).toFixed(1), predictedReachChancePct: +avgPred.toFixed(1),
    ofThoseReached: reached.length, turnedBackAfterReachingPct: reached.length ? +(100 * turned.length / reached.length).toFixed(1) : null,
    endPrice: endSummary(log),
    failedCallsEndedInPredictedBandPct: lost.length ? +(100 * inBand.length / lost.length).toFixed(1) : null, failedCallsChecked: lost.length,
    meaning: "If 'reached' is close to the predicted reach chance, the levels are realistic. The band is the middle half, so about 50% is expected. Needs ~50+ results to mean much."
  };
}

module.exports = { compute, recent, rerank, learnFrom, hitsFor, reversalHitsFor, shiftFor, applyShift, verdictFor, endPrice, check, summary };
