// BezelBoy Trading Ultra - analysis engine (pure functions, no network).
// Candles are oldest -> newest: { t, o, h, l, c }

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

// Each method votes +1 (BUY), -1 (SELL) or 0 (neutral).
function analyze(candles) {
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

  // Strict rule: at least 4 of 5 methods agree and none of them oppose by more than 1.
  let direction = "NO TRADE";
  if (total >= 4 && lead >= 4 && Math.min(up, down) <= 1) direction = up > down ? "BUY" : "SELL";

  const atrPct = a ? (a / price) * 100 : null;
  const reasons = votes.map(v => v.why);
  if (direction === "NO TRADE") reasons.unshift(`Only ${lead} of ${total} methods agree - conditions are mixed`);

  return {
    ok: true, direction,
    // Agreement strength (share of methods in the leading direction). NOT a win probability.
    score: Math.round((lead / total) * 100),
    votes, reasons, price,
    indicators: {
      ema9: e9[n], ema21: e21[n], ema50: e50[n], rsi: r,
      macdHist: m ? m.hist : null, stochK: s ? s.k : null, bollingerPctB: b ? b.pctB : null, atrPct
    }
  };
}

module.exports = { ema, rsi, macd, bollinger, stochastic, atr, analyze };
