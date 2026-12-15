// BezelBoy Trading Ultra - analysis engine (pure functions, no network).
// Candles are oldest -> newest: { t, o, h, l, c }
//
// v2 changes:
//  - Two signal tiers: STRONG (4+ of 5 agree) and WEAK (3+ agree AND the EMA trend agrees).
//  - Only CLOSED candles are analyzed; a still-forming last candle is dropped.
//  - Stale data (old last candle, e.g. market closed) returns NO TRADE with a clear reason.
//  - backtest(): replays the same rules over historical candles to measure each tier.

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

// ---------- core analysis (no clock, used by analyze and backtest) ----------

// Each method votes +1 (BUY), -1 (SELL) or 0 (neutral).
function analyzeCore(candles) {
  if (!candles || candles.length < 60) {
    return { ok: false, error: "Not enough market data to analyze." };
  }
  const closes = candles.map(c => c.c);
  const price = closes[closes.length - 1];
  const e9 = ema(closes, 9), e21 = ema(closes, 21), e50 = ema(closes, 50);
  const r = rsi(closes), m = macd(closes), b = bollinger(closes), s = stochastic(candles), a = atr(candles);
  const n = closes.length - 1;

  const votes = [];
  const add = (name, vote, why) => votes.push({ name, vote, why });

  // Trend: EMA 9 / 21 / 50 alignment
  if (e9[n] > e21[n] && e21[n] > e50[n]) add("EMA trend", 1, "EMA9 > EMA21 > EMA50 (uptrend)");
  else if (e9[n] < e21[n] && e21[n] < e50[n]) add("EMA trend", -1, "EMA9 < EMA21 < EMA50 (downtrend)");
  else add("EMA trend", 0, "EMAs not aligned (no clear trend)");

  // Momentum: MACD histogram direction
  if (m) {
    if (m.hist > 0 && m.hist >= (m.prevHist ?? m.hist)) add("MACD", 1, "Histogram positive and rising");
    else if (m.hist < 0 && m.hist <= (m.prevHist ?? m.hist)) add("MACD", -1, "Histogram negative and falling");
    else add("MACD", 0, "Momentum fading or mixed");
  }

  // RSI: trend-friendly reading with extremes flagged as exhaustion
  if (r != null) {
    if (r >= 80) add("RSI", -1, `RSI ${r.toFixed(1)} - very overbought`);
    else if (r <= 20) add("RSI", 1, `RSI ${r.toFixed(1)} - very oversold`);
    else if (r > 55) add("RSI", 1, `RSI ${r.toFixed(1)} - bullish momentum`);
    else if (r < 45) add("RSI", -1, `RSI ${r.toFixed(1)} - bearish momentum`);
    else add("RSI", 0, `RSI ${r.toFixed(1)} - neutral`);
  }

  // Stochastic crossover
  if (s) {
    if (s.k > s.d && s.k < 80) add("Stochastic", 1, `%K ${s.k.toFixed(0)} above %D, not overbought`);
    else if (s.k < s.d && s.k > 20) add("Stochastic", -1, `%K ${s.k.toFixed(0)} below %D, not oversold`);
    else add("Stochastic", 0, `%K ${s.k.toFixed(0)} in extreme zone`);
  }

  // Bollinger position
  if (b) {
    if (b.pctB > 1) add("Bollinger", -1, "Price above upper band (stretched)");
    else if (b.pctB < 0) add("Bollinger", 1, "Price below lower band (stretched)");
    else if (b.pctB > 0.6) add("Bollinger", 1, "Price in upper half of bands");
    else if (b.pctB < 0.4) add("Bollinger", -1, "Price in lower half of bands");
    else add("Bollinger", 0, "Price near the middle band");
  }

  const up = votes.filter(v => v.vote > 0).length;
  const down = votes.filter(v => v.vote < 0).length;
  const total = votes.length;
  const lead = Math.max(up, down);
  const leadDir = up > down ? 1 : down > up ? -1 : 0;
  const trendVote = (votes.find(v => v.name === "EMA trend") || {}).vote || 0;

  let direction = "NO TRADE";
  let tier = null;

  if (total >= 4 && lead >= 4 && Math.min(up, down) <= 1) {
    // STRONG: 4+ of 5 agree and at most 1 opposes.
    direction = leadDir > 0 ? "BUY" : "SELL";
    tier = "STRONG";
  } else if (total >= 4 && lead >= 3 && leadDir !== 0 && trendVote === leadDir) {
    // WEAK: 3+ agree, they outnumber the opposition, and the EMA trend is on their side.
    direction = leadDir > 0 ? "BUY" : "SELL";
    tier = "WEAK";
  }

  const atrPct = a ? (a / price) * 100 : null;
  const reasons = votes.map(v => v.why);
  if (tier === "WEAK") {
    reasons.unshift(`Weak signal: ${lead} of ${total} methods agree and the EMA trend supports it - lower confidence`);
  } else if (direction === "NO TRADE") {
    reasons.unshift(`Only ${lead} of ${total} methods agree and the trend does not back them - conditions are mixed`);
  }

  return {
    ok: true, direction, tier,
    // Agreement strength (share of methods in the leading direction). NOT a win probability.
    score: Math.round((lead / total) * 100),
    votes, reasons, price,
    indicators: {
      ema9: e9[n], ema21: e21[n], ema50: e50[n], rsi: r,
      macdHist: m ? m.hist : null, stochK: s ? s.k : null, bollingerPctB: b ? b.pctB : null, atrPct
    }
  };
}

// ---------- live analysis: closed candles only + freshness check ----------
//
// opts.interval          e.g. "15min" (needed for closed-candle and freshness checks)
// opts.now               epoch ms, defaults to Date.now()
// opts.maxStaleIntervals how many intervals old the last closed candle may be (default 2)
function analyze(candles, opts = {}) {
  if (!candles || candles.length < 61) {
    return { ok: false, error: "Not enough market data to analyze." };
  }
  const now = opts.now ?? Date.now();
  const ivMin = intervalMinutes(opts.interval);
  const maxStale = opts.maxStaleIntervals ?? 2;
  let data = candles;
  let droppedForming = false;
  let dataAgeMinutes = null;

  if (ivMin) {
    const ivMs = ivMin * 60000;
    const lastStart = toMs(data[data.length - 1].t);
    // If the last candle has not finished yet, drop it so signals never flip mid-candle.
    if (lastStart != null && now < lastStart + ivMs) {
      data = data.slice(0, -1);
      droppedForming = true;
    }
    const closedStart = toMs(data[data.length - 1].t);
    if (closedStart != null) {
      dataAgeMinutes = Math.max(0, Math.round((now - (closedStart + ivMs)) / 60000));
    }
  }

  const res = analyzeCore(data);
  if (!res.ok) return res;

  res.candleTime = data[data.length - 1].t;
  res.dataAgeMinutes = dataAgeMinutes;
  res.droppedFormingCandle = droppedForming;
  res.interval = opts.interval || null;

  if (ivMin && dataAgeMinutes != null && dataAgeMinutes > maxStale * ivMin) {
    res.stale = true;
    res.direction = "NO TRADE";
    res.tier = null;
    res.reasons.unshift(
      `Latest closed candle is ${dataAgeMinutes} min old - data is stale (market may be closed), so no signal`
    );
  } else {
    res.stale = false;
  }
  return res;
}

// ---------- backtest ----------
//
// Replays analyzeCore over history. For each signal: entry at the signal candle's close,
// take-profit tpAtr x ATR away, stop-loss slAtr x ATR away, exit after `horizon` candles
// if neither is hit (marked at the close). If TP and SL are both touched in one candle,
// the stop is assumed to hit first (conservative). Trades do not overlap.
// Ignores spread, slippage and swaps - real results will be a bit worse.
function backtest(candles, opts = {}) {
  const horizon = opts.horizon ?? 8;
  const tpAtr = opts.tpAtr ?? 1.5;
  const slAtr = opts.slAtr ?? 1;
  const window = opts.window ?? 200;
  const minHistory = 60;

  if (!candles || candles.length < minHistory + horizon + 5) {
    return { ok: false, error: "Not enough candles to backtest." };
  }

  const trades = [];
  let evaluated = 0;
  let i = minHistory - 1;
  while (i < candles.length - 1) {
    evaluated++;
    const slice = candles.slice(Math.max(0, i - window + 1), i + 1);
    const res = analyzeCore(slice);
    if (!res.ok || res.direction === "NO TRADE" || !res.indicators.atrPct) { i++; continue; }

    const sign = res.direction === "BUY" ? 1 : -1;
    const entry = res.price;
    const atrVal = (res.indicators.atrPct / 100) * entry;
    const tp = entry + sign * tpAtr * atrVal;
    const sl = entry - sign * slAtr * atrVal;
    const last = Math.min(i + horizon, candles.length - 1);

    let outcome = "timeout", R = 0, end = last;
    for (let j = i + 1; j <= last; j++) {
      const c = candles[j];
      const hitSL = sign > 0 ? c.l <= sl : c.h >= sl;
      const hitTP = sign > 0 ? c.h >= tp : c.l <= tp;
      if (hitSL) { outcome = "loss"; R = -1; end = j; break; }
      if (hitTP) { outcome = "win"; R = tpAtr / slAtr; end = j; break; }
    }
    if (outcome === "timeout") {
      const raw = (sign * (candles[last].c - entry)) / (slAtr * atrVal);
      R = Math.max(-1, Math.min(tpAtr / slAtr, raw));
    }
    trades.push({ t: candles[i].t, direction: res.direction, tier: res.tier, outcome, R });
    i = end + 1;
  }

  const summarize = list => {
    const n = list.length;
    const wins = list.filter(x => x.outcome === "win").length;
    const losses = list.filter(x => x.outcome === "loss").length;
    const timeouts = n - wins - losses;
    const totalR = list.reduce((a, x) => a + x.R, 0);
    return {
      trades: n, wins, losses, timeouts,
      winRatePct: n ? +((wins / n) * 100).toFixed(1) : null,
      avgR: n ? +(totalR / n).toFixed(3) : null,
      totalR: +totalR.toFixed(2)
    };
  };

  return {
    ok: true,
    params: { horizon, tpAtr, slAtr, window },
    candlesTested: candles.length,
    signalCandlesEvaluated: evaluated,
    // Win rate needed just to break even, ignoring timeouts and costs.
    breakevenWinRatePct: +((slAtr / (slAtr + tpAtr)) * 100).toFixed(1),
    all: summarize(trades),
    strong: summarize(trades.filter(x => x.tier === "STRONG")),
    weak: summarize(trades.filter(x => x.tier === "WEAK")),
    note: "Excludes spread, slippage and swaps. avgR > 0 means the tier made money in this sample; a small sample proves little."
  };
}

module.exports = { ema, rsi, macd, bollinger, stochastic, atr, analyze, analyzeCore, backtest, toMs, intervalMinutes };
