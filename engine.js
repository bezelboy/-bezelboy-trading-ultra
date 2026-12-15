// BezelBoy Trading Ultra - analysis engine v3 (pure functions, no network).
// Candles are oldest -> newest: { t, o, h, l, c }
//
// v3 changes (vs v2):
//  - Regime filter (ADX): trend setups only when the market is trending; mean-reversion
//    setups only when it is ranging. The five old indicators were mostly one trend signal
//    counted five times, so they are now used as confirmations inside each setup instead.
//  - Entry timing: signals are generated on a CLOSED candle and the trade is entered at the
//    NEXT candle's open. Backtest does the same, pays the spread, and skips signals whose
//    entry price has already gapped away (stale).
//  - backtest() now includes spread and supports a date slice.
//  - research(): walk-forward test. Picks settings on the first 60% of history, scores them
//    on the unseen last 40%, and compares against a random-entry baseline.
//
// IMPORTANT: a win rate alone is not the goal. 70% wins with a small target and wide stop can
// still lose money. research() reports win rate AND average R per trade after spread.

const DEFAULTS = {
  tpAtr: 1,        // take-profit distance in ATRs
  slAtr: 1.5,      // stop-loss distance in ATRs  (break-even win rate = sl/(sl+tp) = 60%)
  horizon: 8,      // max candles to hold
  adxTrend: 25,    // ADX at/above this = trending market
  adxRange: 20,    // ADX at/below this = ranging market
  maxGapAtr: 0.5,  // skip if next open is more than this many ATRs from the signal close
  window: 200,     // candles of history fed to the indicators
  spread: 0        // spread in PRICE units (e.g. 0.00012 for EUR/USD). Set this for real tests.
};

// ---------- indicators ----------

function ema(values, period) {
  const k = 2 / (period + 1);
  const out = [];
  let prev;
  values.forEach((v, i) => {
    if (i < period - 1) { out.push(null); return; }
    if (i === period - 1) {
      prev = values.slice(0, period).reduce((a, b) => a + b, 0) / period;
    } else {
      prev = v * k + prev * (1 - k);
    }
    out.push(prev);
  });
  return out;
}

function rsi(closes, period = 14) {
  if (closes.length <= period) return null;
  let gain = 0, loss = 0;
  for (let i = 1; i <= period; i++) {
    const d = closes[i] - closes[i - 1];
    if (d >= 0) gain += d; else loss -= d;
  }
  gain /= period; loss /= period;
  for (let i = period + 1; i < closes.length; i++) {
    const d = closes[i] - closes[i - 1];
    gain = (gain * (period - 1) + Math.max(d, 0)) / period;
    loss = (loss * (period - 1) + Math.max(-d, 0)) / period;
  }
  if (loss === 0) return 100;
  return 100 - 100 / (1 + gain / loss);
}

function macd(closes) {
  const e12 = ema(closes, 12), e26 = ema(closes, 26);
  const line = closes.map((_, i) => (e12[i] != null && e26[i] != null ? e12[i] - e26[i] : null));
  const valid = line.filter(v => v != null);
  if (valid.length < 9) return null;
  const sig = ema(valid, 9);
  const n = valid.length;
  return {
    macd: valid[n - 1], signal: sig[n - 1], hist: valid[n - 1] - sig[n - 1],
    prevHist: sig[n - 2] != null ? valid[n - 2] - sig[n - 2] : null
  };
}

function bollinger(closes, period = 20, mult = 2) {
  if (closes.length < period) return null;
  const s = closes.slice(-period);
  const mean = s.reduce((a, b) => a + b, 0) / period;
  const sd = Math.sqrt(s.reduce((a, b) => a + (b - mean) ** 2, 0) / period);
  const upper = mean + mult * sd, lower = mean - mult * sd;
  const last = closes[closes.length - 1];
  return { mean, upper, lower, pctB: upper === lower ? 0.5 : (last - lower) / (upper - lower) };
}

function stochastic(candles, period = 14) {
  if (candles.length < period + 2) return null;
  const kAt = end => {
    const s = candles.slice(end - period + 1, end + 1);
    const hh = Math.max(...s.map(c => c.h)), ll = Math.min(...s.map(c => c.l));
    return hh === ll ? 50 : ((candles[end].c - ll) / (hh - ll)) * 100;
  };
  const n = candles.length - 1;
  return { k: kAt(n), d: (kAt(n) + kAt(n - 1) + kAt(n - 2)) / 3 };
}

function atr(candles, period = 14) {
  if (candles.length <= period) return null;
  const trs = [];
  for (let i = 1; i < candles.length; i++) {
    const c = candles[i], p = candles[i - 1];
    trs.push(Math.max(c.h - c.l, Math.abs(c.h - p.c), Math.abs(c.l - p.c)));
  }
  return trs.slice(-period).reduce((a, b) => a + b, 0) / period;
}

// Wilder's ADX: how strongly the market is trending (not which way). ~<20 range, ~>25 trend.
function adx(candles, period = 14) {
  if (candles.length < period * 2 + 1) return null;
  const tr = [], pdm = [], ndm = [];
  for (let i = 1; i < candles.length; i++) {
    const c = candles[i], p = candles[i - 1];
    const up = c.h - p.h, dn = p.l - c.l;
    pdm.push(up > dn && up > 0 ? up : 0);
    ndm.push(dn > up && dn > 0 ? dn : 0);
    tr.push(Math.max(c.h - c.l, Math.abs(c.h - p.c), Math.abs(c.l - p.c)));
  }
  const sum = (a, from, to) => a.slice(from, to).reduce((x, y) => x + y, 0);
  let sTR = sum(tr, 0, period), sP = sum(pdm, 0, period), sN = sum(ndm, 0, period);
  const dxOf = () => {
    if (sTR === 0) return 0;
    const pdi = (100 * sP) / sTR, ndi = (100 * sN) / sTR;
    return pdi + ndi === 0 ? 0 : (100 * Math.abs(pdi - ndi)) / (pdi + ndi);
  };
  const dxs = [dxOf()];
  for (let i = period; i < tr.length; i++) {
    sTR = sTR - sTR / period + tr[i];
    sP = sP - sP / period + pdm[i];
    sN = sN - sN / period + ndm[i];
    dxs.push(dxOf());
  }
  if (dxs.length < period) return null;
  let a = dxs.slice(0, period).reduce((x, y) => x + y, 0) / period;
  for (let i = period; i < dxs.length; i++) a = (a * (period - 1) + dxs[i]) / period;
  return a;
}

// ---------- time helpers ----------

// Candle time -> epoch ms (UTC). Accepts ms/seconds numbers or "YYYY-MM-DD HH:MM:SS" strings.
function toMs(t) {
  if (typeof t === "number") return t < 1e12 ? t * 1000 : t;
  if (typeof t === "string") {
    const hasZone = /[zZ]$|[+-]\d\d:?\d\d$/.test(t) && t.includes("T");
    const s = hasZone ? t : t.trim().replace(" ", "T") + "Z";
    const ms = Date.parse(s);
    return Number.isNaN(ms) ? null : ms;
  }
  return null;
}

// "5min" -> 5, "1h" -> 60, "4h" -> 240, "1day" -> 1440
function intervalMinutes(interval) {
  const m = /^(\d+)\s*(min|h|day|week)$/i.exec(String(interval || "").trim());
  if (!m) return null;
  const n = Number(m[1]);
  const unit = m[2].toLowerCase();
  return unit === "min" ? n : unit === "h" ? n * 60 : unit === "day" ? n * 1440 : n * 10080;
}

// ---------- core analysis (no clock) ----------

// Decide from a core result + settings. Returns null (no trade) or { sign, mode, tier }.
function decide(core, cfg) {
  if (!core || !core.ok || core.adx == null) return null;
  if (core.adx >= cfg.adxTrend && core.trendDir) {
    return { sign: core.trendDir, mode: "trend", tier: core.adx >= cfg.adxTrend + 10 ? "STRONG" : "WEAK" };
  }
  if (core.adx <= cfg.adxRange && core.revDir) {
    return { sign: core.revDir, mode: "reversion", tier: "WEAK" };
  }
  return null;
}

function analyzeCore(candles, userCfg = {}) {
  const cfg = { ...DEFAULTS, ...userCfg };
  if (!candles || candles.length < 60) {
    return { ok: false, error: "Not enough market data to analyze." };
  }
  const closes = candles.map(c => c.c);
  const price = closes[closes.length - 1];
  const e9 = ema(closes, 9), e21 = ema(closes, 21), e50 = ema(closes, 50);
  const r = rsi(closes), m = macd(closes), b = bollinger(closes), s = stochastic(candles);
  const a = atr(candles), ax = adx(candles);
  const n = closes.length - 1;

  // Display votes (what each indicator currently says). Not used to pick the trade.
  const votes = [];
  const add = (name, vote, why) => votes.push({ name, vote, why });
  const aligned = e9[n] > e21[n] && e21[n] > e50[n] ? 1 : e9[n] < e21[n] && e21[n] < e50[n] ? -1 : 0;
  add("EMA trend", aligned, aligned > 0 ? "EMA9 > EMA21 > EMA50 (uptrend)" : aligned < 0 ? "EMA9 < EMA21 < EMA50 (downtrend)" : "EMAs not aligned");
  if (m) {
    const v = m.hist > 0 && m.hist >= (m.prevHist ?? m.hist) ? 1 : m.hist < 0 && m.hist <= (m.prevHist ?? m.hist) ? -1 : 0;
    add("MACD", v, v > 0 ? "Histogram positive and rising" : v < 0 ? "Histogram negative and falling" : "Momentum fading or mixed");
  }
  if (r != null) add("RSI", r > 55 ? 1 : r < 45 ? -1 : 0, `RSI ${r.toFixed(1)}`);
  if (s) add("Stochastic", s.k > s.d ? 1 : s.k < s.d ? -1 : 0, `%K ${s.k.toFixed(0)} vs %D ${s.d.toFixed(0)}`);
  if (b) add("Bollinger", b.pctB > 0.6 ? 1 : b.pctB < 0.4 ? -1 : 0, `%B ${b.pctB.toFixed(2)}`);
  if (ax != null) add("ADX", 0, `ADX ${ax.toFixed(1)} (${ax >= cfg.adxTrend ? "trending" : ax <= cfg.adxRange ? "ranging" : "in-between"})`);

  // Setup A - TREND CONTINUATION: EMAs aligned, MACD pushing the same way, RSI in the
  // healthy zone (not exhausted), price not stretched outside the bands.
  let trendDir = 0;
  if (m && r != null && b) {
    const rising = m.hist >= (m.prevHist ?? m.hist), falling = m.hist <= (m.prevHist ?? m.hist);
    if (aligned === 1 && m.hist > 0 && rising && r > 50 && r < 75 && b.pctB <= 1) trendDir = 1;
    if (aligned === -1 && m.hist < 0 && falling && r < 50 && r > 25 && b.pctB >= 0) trendDir = -1;
  }

  // Setup B - RANGE REVERSION: price stretched to a band edge AND stochastic turning back.
  let revDir = 0;
  if (b && s && r != null) {
    if (b.pctB < 0.05 && s.k < 25 && s.k > s.d && r < 40) revDir = 1;
    if (b.pctB > 0.95 && s.k > 75 && s.k < s.d && r > 60) revDir = -1;
  }

  const core = {
    ok: true, price, adx: ax, trendDir, revDir,
    atrAbs: a, atrPct: a ? (a / price) * 100 : null,
    votes,
    indicators: {
      ema9: e9[n], ema21: e21[n], ema50: e50[n], rsi: r, adx: ax,
      macdHist: m ? m.hist : null, stochK: s ? s.k : null, bollingerPctB: b ? b.pctB : null,
      atrPct: a ? (a / price) * 100 : null
    }
  };

  const d = decide(core, cfg);
  core.direction = d ? (d.sign > 0 ? "BUY" : "SELL") : "NO TRADE";
  core.tier = d ? d.tier : null;
  core.mode = d ? d.mode : null;

  const up = votes.filter(v => v.vote > 0).length, down = votes.filter(v => v.vote < 0).length;
  core.score = Math.round((Math.max(up, down) / Math.max(1, votes.length - 1)) * 100); // agreement, NOT win probability
  core.reasons = votes.map(v => v.why);
  if (d) {
    core.reasons.unshift(d.mode === "trend"
      ? `Trend setup: EMAs aligned, MACD and RSI confirm, ADX ${ax.toFixed(0)} says the market is trending`
      : `Reversion setup: price at band edge, stochastic turning, ADX ${ax.toFixed(0)} says the market is ranging`);
  } else {
    core.reasons.unshift("No setup: regime and indicators do not line up (waiting is a valid call)");
  }
  return core;
}

// ---------- live analysis: closed candles only + freshness + entry plan ----------
//
// opts.interval          e.g. "15min" (needed for closed-candle and freshness checks)
// opts.now               epoch ms, defaults to Date.now()
// opts.maxStaleIntervals how many intervals old the last closed candle may be (default 2)
function analyze(candles, opts = {}) {
  if (!candles || candles.length < 61) {
    return { ok: false, error: "Not enough market data to analyze." };
  }
  const cfg = { ...DEFAULTS, ...(opts.cfg || {}) };
  const now = opts.now ?? Date.now();
  const ivMin = intervalMinutes(opts.interval);
  const maxStale = opts.maxStaleIntervals ?? 2;
  let data = candles;
  let droppedForming = false;
  let dataAgeMinutes = null;
  let ivMs = null, closedStart = null;

  if (ivMin) {
    ivMs = ivMin * 60000;
    const lastStart = toMs(data[data.length - 1].t);
    // If the last candle has not finished yet, drop it so signals never flip mid-candle.
    if (lastStart != null && now < lastStart + ivMs) {
      data = data.slice(0, -1);
      droppedForming = true;
    }
    closedStart = toMs(data[data.length - 1].t);
    if (closedStart != null) {
      dataAgeMinutes = Math.max(0, Math.round((now - (closedStart + ivMs)) / 60000));
    }
  }

  const res = analyzeCore(data.slice(-cfg.window), cfg);
  if (!res.ok) return res;

  res.candleTime = data[data.length - 1].t;
  res.dataAgeMinutes = dataAgeMinutes;
  res.droppedFormingCandle = droppedForming;
  res.interval = opts.interval || null;
  res.stale = false;

  if (ivMin && dataAgeMinutes != null && dataAgeMinutes > maxStale * ivMin) {
    res.stale = true;
    res.direction = "NO TRADE";
    res.tier = null;
    res.mode = null;
    res.reasons.unshift(
      `Latest closed candle is ${dataAgeMinutes} min old - data is stale (market may be closed), so no signal`
    );
  }

  // Entry plan: enter at the open of the NEXT candle, but only while the signal is fresh.
  if (res.direction !== "NO TRADE" && res.atrAbs) {
    const sign = res.direction === "BUY" ? 1 : -1;
    const p = res.price, atrV = res.atrAbs;
    res.entry = {
      rule: "Enter at the next candle's open (or market, within that candle)",
      signalPrice: p,
      skipIfPriceBeyond: +(p + sign * cfg.maxGapAtr * atrV).toFixed(6), // chasing: do not enter past this
      takeProfit: +(p + sign * cfg.tpAtr * atrV).toFixed(6),
      stopLoss: +(p - sign * cfg.slAtr * atrV).toFixed(6),
      maxHoldCandles: cfg.horizon,
      validUntil: closedStart != null && ivMs ? closedStart + 2 * ivMs : null,
      breakevenWinRatePct: +((cfg.slAtr / (cfg.slAtr + cfg.tpAtr)) * 100).toFixed(1)
    };
  }
  return res;
}

// ---------- backtest machinery ----------

// Precompute indicator state once per candle (settings that only change thresholds/TP/SL
// can then be re-simulated cheaply).
function computeSignals(candles, window = DEFAULTS.window) {
  const out = new Array(candles.length).fill(null);
  for (let i = 59; i < candles.length; i++) {
    out[i] = analyzeCore(candles.slice(Math.max(0, i - window + 1), i + 1));
  }
  return out;
}

// getSignal(i) -> null | { sign, mode, tier, atr }.  Signal at close of i, entry at open of i+1.
function simulate(candles, getSignal, cfg, from, to) {
  const trades = [];
  let i = Math.max(from, 59);
  while (i < to) {
    const sig = getSignal(i);
    if (!sig || !sig.atr) { i++; continue; }
    const sign = sig.sign, atrV = sig.atr;
    const next = candles[i + 1];
    // Stale/chasing check: entry price must still be near the signal price.
    if (Math.abs(next.o - candles[i].c) > cfg.maxGapAtr * atrV) { i++; continue; }
    const fill = next.o + sign * cfg.spread; // buy at ask / sell at bid
    const tp = fill + sign * cfg.tpAtr * atrV;
    const sl = fill - sign * cfg.slAtr * atrV;
    const last = Math.min(i + cfg.horizon, to);
    let outcome = "timeout", R = 0, end = last;
    for (let j = i + 1; j <= last; j++) {
      const c = candles[j];
      const hitSL = sign > 0 ? c.l <= sl : c.h >= sl;
      const hitTP = sign > 0 ? c.h >= tp : c.l <= tp;
      if (hitSL) { outcome = "loss"; R = -1; end = j; break; } // stop first if both touched
      if (hitTP) { outcome = "win"; R = cfg.tpAtr / cfg.slAtr; end = j; break; }
    }
    if (outcome === "timeout") {
      const raw = (sign * (candles[last].c - fill)) / (cfg.slAtr * atrV);
      R = Math.max(-1, Math.min(cfg.tpAtr / cfg.slAtr, raw));
    }
    trades.push({ t: candles[i].t, direction: sign > 0 ? "BUY" : "SELL", tier: sig.tier, mode: sig.mode, outcome, R });
    i = end + 1; // trades do not overlap
  }
  return trades;
}

function summarize(list, cfg) {
  const n = list.length;
  const wins = list.filter(x => x.outcome === "win").length;
  const losses = list.filter(x => x.outcome === "loss").length;
  const totalR = list.reduce((a, x) => a + x.R, 0);
  return {
    trades: n, wins, losses, timeouts: n - wins - losses,
    winRatePct: n ? +((wins / n) * 100).toFixed(1) : null,
    avgR: n ? +(totalR / n).toFixed(3) : null,
    totalR: +totalR.toFixed(2)
  };
}

function signalGetter(signals, cfg) {
  return i => {
    const core = signals[i];
    const d = decide(core, cfg);
    return d ? { sign: d.sign, mode: d.mode, tier: d.tier, atr: core.atrAbs } : null;
  };
}

// ---------- backtest ----------
//
// Replays the rules over history: signal on a closed candle, entry at the NEXT open, spread
// paid, stale entries skipped, stop assumed first if both levels hit in one candle.
// Pass opts.spread in price units (e.g. 0.00012 EUR/USD) for realistic results.
function backtest(candles, opts = {}) {
  const cfg = { ...DEFAULTS, ...opts };
  if (!candles || candles.length < 60 + cfg.horizon + 5) {
    return { ok: false, error: "Not enough candles to backtest." };
  }
  const signals = opts._signals || computeSignals(candles, cfg.window);
  const from = opts._from ?? 59, to = opts._to ?? candles.length - 1;
  const trades = simulate(candles, signalGetter(signals, cfg), cfg, from, to);
  return {
    ok: true,
    params: { ...cfg },
    candlesTested: to - from + 1,
    breakevenWinRatePct: +((cfg.slAtr / (cfg.slAtr + cfg.tpAtr)) * 100).toFixed(1),
    all: summarize(trades, cfg),
    strong: summarize(trades.filter(x => x.tier === "STRONG"), cfg),
    weak: summarize(trades.filter(x => x.tier === "WEAK"), cfg),
    trend: summarize(trades.filter(x => x.mode === "trend"), cfg),
    reversion: summarize(trades.filter(x => x.mode === "reversion"), cfg),
    note: "Spread included, slippage and swaps are not. avgR > 0 means it made money in this sample."
  };
}

// ---------- walk-forward research ----------

function rng(seed) { // mulberry32, deterministic
  let a = seed >>> 0;
  return () => {
    a |= 0; a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// Picks settings on the first trainFrac of history, then scores them ONCE on the unseen rest.
// "edgeSurvived" is true only if the unseen part is profitable after spread, has enough trades,
// and beats the 95th percentile of random entries using the same settings.
function research(candles, opts = {}) {
  const base = { ...DEFAULTS, ...opts };
  const trainFrac = opts.trainFrac ?? 0.6;
  const minTrades = opts.minTrades ?? 30;
  const target = opts.targetWinRatePct ?? 70;
  if (!candles || candles.length < 400) {
    return { ok: false, error: "Need at least ~400 candles for a meaningful walk-forward test." };
  }
  const signals = computeSignals(candles, base.window);
  const split = Math.floor(candles.length * trainFrac);
  const lastIdx = candles.length - 2; // need i+1 to exist

  const grid = [];
  for (const tpAtr of [0.5, 0.75, 1, 1.5])
    for (const slAtr of [1, 1.5, 2])
      for (const adxTrend of [20, 25, 30])
        for (const horizon of [8, 16])
          grid.push({ ...base, tpAtr, slAtr, adxTrend, horizon });

  // 1) choose on TRAIN only
  let best = null;
  for (const cfg of grid) {
    const tr = simulate(candles, signalGetter(signals, cfg), cfg, 59, split);
    const s = summarize(tr, cfg);
    if (s.trades >= minTrades && (best === null || s.avgR > best.train.avgR)) best = { cfg, train: s };
  }
  if (!best) {
    return { ok: true, verdict: "Not enough signals in the training part to pick settings (too few setups, or too little history).", edgeSurvived: false };
  }

  // 2) score on unseen TEST
  const testTrades = simulate(candles, signalGetter(signals, best.cfg), best.cfg, split, lastIdx);
  const test = summarize(testTrades, best.cfg);
  const testSpan = lastIdx - split;

  // 3) random-entry baseline with the same settings and about the same trade frequency
  const rate = Math.min(0.5, (test.trades || 1) / Math.max(1, testSpan));
  const rand = rng(12345);
  const baseAvgR = [];
  for (let k = 0; k < 150; k++) {
    const tr = simulate(candles, i => {
      const s = signals[i];
      if (!s || !s.atrAbs || rand() > rate) return null;
      return { sign: rand() < 0.5 ? 1 : -1, mode: "random", tier: null, atr: s.atrAbs };
    }, best.cfg, split, lastIdx);
    if (tr.length) baseAvgR.push(tr.reduce((a, x) => a + x.R, 0) / tr.length);
  }
  baseAvgR.sort((a, b) => a - b);
  const q = p => (baseAvgR.length ? +baseAvgR[Math.min(baseAvgR.length - 1, Math.floor(p * baseAvgR.length))].toFixed(3) : null);
  const baseline = { runs: baseAvgR.length, avgR_median: q(0.5), avgR_p95: q(0.95) };

  const breakeven = +((best.cfg.slAtr / (best.cfg.slAtr + best.cfg.tpAtr)) * 100).toFixed(1);
  const enough = test.trades >= minTrades;
  const profitable = test.avgR != null && test.avgR > 0;
  const beatsRandom = baseline.avgR_p95 != null && test.avgR != null && test.avgR > baseline.avgR_p95;
  const edgeSurvived = enough && profitable && beatsRandom && test.winRatePct > breakeven;
  const meetsTarget = edgeSurvived && test.winRatePct >= target;

  let verdict;
  if (!enough) verdict = `Inconclusive: only ${test.trades} unseen trades (need ${minTrades}). Pull more history.`;
  else if (!edgeSurvived) verdict = "Edge did NOT survive: on unseen data it was not clearly profitable after spread, or did not beat random entries.";
  else if (!meetsTarget) verdict = `Edge survived, but unseen win rate ${test.winRatePct}% is below the ${target}% target.`;
  else verdict = `Edge survived and unseen win rate ${test.winRatePct}% meets the ${target}% target.`;

  return {
    ok: true,
    candles: candles.length, trainCandles: split, testCandles: lastIdx - split,
    chosenSettings: { tpAtr: best.cfg.tpAtr, slAtr: best.cfg.slAtr, adxTrend: best.cfg.adxTrend, horizon: best.cfg.horizon, spread: best.cfg.spread },
    breakevenWinRatePct: breakeven,
    train: best.train,
    test,
    randomBaseline: baseline,
    edgeSurvived, meetsTarget, verdict,
    note: "Settings were chosen on the training part only; the test part was scored once. Spread included, slippage/swaps not."
  };
}

module.exports = {
  DEFAULTS, ema, rsi, macd, bollinger, stochastic, atr, adx,
  analyze, analyzeCore, decide, backtest, research, computeSignals,
  toMs, intervalMinutes
};
