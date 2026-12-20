// market-state-api.js - the "market state" button's endpoint. Stand-alone: it does not touch learner.js,
// predict.js or crypto-feeds.js. It only READS from them.
//
// GET /api/market-state?symbol=BTC/USD&interval=5min
// Answers three questions from real data at the moment you press the button, each with a plain-language "why":
//   1. STABILITY vs VOLATILITY: a 0-100 meter, compared with this market's own history (up to 1000 candles), including
//      a WHIPSAW score (how often and how fast price flips direction).
//   2. VOLUME: how much is trading right now versus normal (real exchange volume; never invented).
//   3. MOVEMENT: how price is moving at this exact moment (speed, direction, smooth or choppy), using a live price
//      fetched at that moment.
// It describes the KIND of market, not which way price will go.
//
// Real data only: nothing is saved between taps, nothing is made up. If something cannot be measured it says so and
// shows no placeholder number or meter. The meter label comes only from the measured number (no forced label).
//
// Data order is the bot's own: for crypto, Bitstamp, then Coinbase, then Kraken, then Binance.US (the order()
// exported by crypto-feeds.js), then Twelve Data; the live price comes from the bot's own getLivePrice, fetched fresh.
//
// Install (server.js, after the registerLearner line):
//   require("./market-state-api").registerMarketState(app, { apiKey: API_KEY, getCandles, getLivePrice, normalizeSymbol, normalizeInterval });

const IV_MS = { "1min": 60e3, "5min": 300e3, "15min": 900e3, "30min": 1800e3, "45min": 2700e3, "1h": 3600e3, "4h": 14400e3 };
const HIST = 1000;      // how many candles of this market's own history everything is compared with
const WHIP_W = 12;      // whipsaw window: the last 12 candle-to-candle moves

// ---------- indicator series (same code as learner.js) ----------
function trueRange(cs, i) {
  const c = cs[i], q = cs[i - 1];
  return Math.max(c.h - c.l, Math.abs(c.h - q.c), Math.abs(c.l - q.c));
}
function atrS(cs, p = 14) {
  const out = new Array(cs.length).fill(null);
  if (cs.length <= p) return out;
  let a = 0;
  for (let i = 1; i <= p; i++) a += trueRange(cs, i);
  a /= p; out[p] = a;
  for (let i = p + 1; i < cs.length; i++) { a = (a * (p - 1) + trueRange(cs, i)) / p; out[i] = a; }
  return out;
}
function adxS(cs, p = 14) {
  const n = cs.length, out = new Array(n).fill(null);
  if (n < 2 * p + 2) return out;
  const parts = i => {
    const c = cs[i], q = cs[i - 1];
    const up = c.h - q.h, dn = q.l - c.l;
    return [up > dn && up > 0 ? up : 0, dn > up && dn > 0 ? dn : 0, trueRange(cs, i)];
  };
  let sP = 0, sN = 0, sTR = 0;
  for (let i = 1; i <= p; i++) { const [a, b, t] = parts(i); sP += a; sN += b; sTR += t; }
  const dx = () => {
    if (sTR === 0) return 0;
    const pd = 100 * sP / sTR, nd = 100 * sN / sTR;
    return pd + nd === 0 ? 0 : 100 * Math.abs(pd - nd) / (pd + nd);
  };
  const dxs = new Array(n).fill(0);
  dxs[p] = dx();
  for (let i = p + 1; i < n; i++) {
    const [a, b, t] = parts(i);
    sTR = sTR - sTR / p + t; sP = sP - sP / p + a; sN = sN - sN / p + b;
    dxs[i] = dx();
  }
  let a = 0;
  for (let i = p; i < 2 * p; i++) a += dxs[i];
  a /= p; out[2 * p - 1] = a;
  for (let i = 2 * p; i < n; i++) { a = (a * (p - 1) + dxs[i]) / p; out[i] = a; }
  return out;
}
function bwS(c, p = 20) { // Bollinger bandwidth relative to price: low = squeeze
  const out = new Array(c.length).fill(null);
  for (let i = p - 1; i < c.length; i++) {
    let m = 0;
    for (let j = i - p + 1; j <= i; j++) m += c[j];
    m /= p;
    let v = 0;
    for (let j = i - p + 1; j <= i; j++) v += (c[j] - m) ** 2;
    out[i] = m ? 4 * Math.sqrt(v / p) / m : null;
  }
  return out;
}

// Whipsaw at candle i: how OFTEN price flips direction (share of moves that reverse the move before) times how FAST
// it moves (average size of a move). A calm, steady drift scores low; fast zig-zags score high.
function whipsawAt(c, i, W = WHIP_W) {
  let flips = 0, steps = 0, prev = 0, mv = 0;
  for (let j = i - W + 1; j <= i; j++) {
    const d = c[j] - c[j - 1], s = Math.sign(d);
    mv += Math.abs(d) / c[j - 1];
    if (s !== 0) {
      if (prev !== 0) { steps++; if (s !== prev) flips++; }
      prev = s;
    }
  }
  const rate = steps ? flips / steps : 0, avgMove = mv / W;
  return { raw: rate * avgMove, flips, steps, rate, avgMove };
}

// ---------- market state meter: stable (0) <-> volatile (100), measured from real candles ----------
// The label comes ONLY from the measured number. There is no minimum or forced label.
const MS_BANDS = [
  { max: 20, label: "Very stable" }, { max: 40, label: "Stable" }, { max: 60, label: "Active" },
  { max: 80, label: "Volatile" }, { max: 101, label: "Extreme" }
];
const clamp01 = v => Math.max(0, Math.min(1, v));
const pctRank = (arr, x) => (arr.length ? (arr.filter(v => v <= x).length / arr.length) * 100 : 50);
// Mid-rank: ties count half, so a market with lots of identical values does not read 100 by accident.
const pctRankMid = (arr, x) => (arr.length ? ((arr.filter(v => v < x).length + 0.5 * arr.filter(v => v === x).length) / arr.length) * 100 : 50);
const mean = a => a.reduce((s, v) => s + v, 0) / (a.length || 1);

function marketState(all, interval, now) {
  const ivMs = IV_MS[interval], last = all[all.length - 1];
  const ageMin = Math.round((now - last.t) / 60e3);
  if (now - last.t > Math.max(3 * ivMs, 10 * 60e3)) {
    return { ok: false, stale: true, error: ageMin > 180 ? `This market looks closed: the newest candle is ${Math.round(ageMin / 60)} hours old, so there is nothing current to measure. Crypto trades 24/7; if this is crypto, the data feed is behind, so try again in a minute.` : `The newest candle is ${ageMin} minutes old, so the market state can't be measured right now. If this market is open, the data feed is lagging; try again in a minute.`, dataTimestamp: new Date(last.t).toISOString() };
  }
  const cs = now < last.t + ivMs ? all.slice(0, -1) : all; // closed candles; the forming one only feeds the spike check
  if (cs.length < 120) return { ok: false, error: "Not enough candles to measure the market state yet." };
  const n = cs.length - 1;
  const ctx = { atr: atrS(cs), adx: adxS(cs), bw: bwS(cs.map(c => c.c)) };
  const range = c => c.h - c.l;
  if (ctx.atr[n] == null) return { ok: false, error: "Not enough candles to measure the market state yet." };

  // 1) Size: how big are candles now compared with this market's own recent history?
  const atrPctSeries = [];
  for (let i = 60; i <= n; i++) if (ctx.atr[i] != null) atrPctSeries.push(ctx.atr[i] / cs[i].c);
  const atrPctNow = ctx.atr[n] / cs[n].c;
  const level = pctRank(atrPctSeries.slice(-HIST), atrPctNow);

  // 2) Direction of change: are candles getting bigger or smaller right now?
  const r5 = mean(cs.slice(-5).map(range)), r50 = mean(cs.slice(-50).map(range));
  const ratio = r50 > 0 ? r5 / r50 : 1;
  const expansion = clamp01((ratio - 0.6) / 1.2) * 100;

  // 3) Bollinger bandwidth: wide bands = price has been spread out, narrow = squeezed.
  const bwSeries = ctx.bw.slice(40).filter(v => v != null);
  const bwNow = ctx.bw[n];
  const bandwidth = bwNow == null ? 50 : pctRank(bwSeries.slice(-HIST), bwNow);

  // 4) Shock: the biggest candle of the last 10 (including the forming one) vs the typical candle.
  const sortedR = cs.slice(-100).map(range).sort((a, b) => a - b);
  const medR = sortedR[Math.floor(sortedR.length / 2)] || 0;
  const bigNow = Math.max(...all.slice(-10).map(range));
  const spikeRatio = medR > 0 ? bigNow / medR : 1;
  const spike = clamp01((spikeRatio - 1.5) / 2.5) * 100;

  // 5) Whipsaw: how often and how fast price flips direction, compared with this market's own history.
  const closes = cs.map(c => c.c);
  const wsNow = whipsawAt(closes, n);
  const wsSeries = [];
  for (let i = WHIP_W; i <= n; i++) wsSeries.push(whipsawAt(closes, i).raw);
  const whipsaw = pctRankMid(wsSeries.slice(-HIST), wsNow.raw);

  const meter = Math.round(0.35 * level + 0.2 * expansion + 0.15 * bandwidth + 0.15 * spike + 0.15 * whipsaw);
  const band = MS_BANDS.find(b => meter < b.max);
  const ax = ctx.adx[n];
  const regime = ax == null ? "unknown" : ax >= 25 ? "trending" : ax <= 20 ? "ranging" : "mixed";
  const volTrend = ratio > 1.25 ? "heating up" : ratio < 0.8 ? "cooling down" : "steady";
  const f1 = v => +v.toFixed(1);

  return {
    ok: true, meter, label: band.label, volatilityTrend: volTrend, direction: regime, adx: ax == null ? null : f1(ax),
    whipsaw: { score: Math.round(whipsaw), flips: wsNow.flips, moves: wsNow.steps, flipRatePct: Math.round(wsNow.rate * 100) },
    summary: `${band.label}, ${volTrend}. Price is ${regime === "mixed" ? "in a mixed (neither clearly trending nor ranging) phase" : regime}${ax == null ? "" : " (ADX " + Math.round(ax) + ")"}.`,
    bands: MS_BANDS.map((b, i) => ({ label: b.label, from: i ? MS_BANDS[i - 1].max : 0, to: Math.min(100, b.max) })),
    components: [
      { name: "Candle size vs history", score: Math.round(level), detail: `Average candle range is ${+(atrPctNow * 100).toPrecision(2)}% of price, at or above ${Math.round(level)}% of the last ${Math.min(HIST, atrPctSeries.length)} candles.` },
      { name: "Getting bigger or smaller", score: Math.round(expansion), detail: `Last 5 candles are ${f1(ratio)}x the size of the last 50.` },
      { name: "Price spread (Bollinger bandwidth)", score: Math.round(bandwidth), detail: `Bands are at or wider than ${Math.round(bandwidth)}% of the last ${Math.min(HIST, bwSeries.length)} candles.` },
      { name: "Sudden shocks", score: Math.round(spike), detail: `The biggest of the last 10 candles is ${f1(spikeRatio)}x the typical candle.` },
      { name: "Whipsaw (how often and how fast price flips)", score: Math.round(whipsaw), detail: `${wsNow.flips} direction flips in the last ${wsNow.steps} price moves (${Math.round(wsNow.rate * 100)}% flip rate), moving ${+(wsNow.avgMove * 100).toPrecision(2)}% per candle on average. That is at or above ${Math.round(whipsaw)}% of the last ${Math.min(HIST, wsSeries.length)} windows.` }
    ],
    typicalMove: { perCandle: +ctx.atr[n].toFixed(6), perCandlePct: +(atrPctNow * 100).toFixed(4) },
    candlesUsed: cs.length, from: new Date(cs[0].t).toISOString(), to: new Date(cs[n].t).toISOString(),
    lastCandleAt: new Date(last.t).toISOString(), dataAgeMinutes: ageMin, dataSource: all.source || "Twelve Data",
    note: "This describes the KIND of market (quiet vs fast), not which way price will go. It is measured only from real candles and compared with this market's own recent history, so 'stable' means quiet for THIS market (BTC is always livelier than EUR/USD)."
  };
}

// ---------- real-data loading, using the bot's own exchange order ----------
const { order } = require("./crypto-feeds");
const CRYPTO_BASES = ["BTC", "ETH", "LTC", "XRP", "SOL", "DOGE", "ADA", "BNB", "DOT", "AVAX", "LINK", "MATIC"];
const cryptoBase = symbol => { const m = /^([A-Z0-9]{2,10})\/USD$/.exec(String(symbol).toUpperCase()); return m && CRYPTO_BASES.includes(m[1]) ? m[1] : null; };
const isForexLike = symbol => /^[A-Z]{3}\/[A-Z]{3}$/.test(String(symbol)) && !cryptoBase(symbol);
const LABEL = { bitstamp: "Bitstamp", coinbase: "Coinbase", kraken: "Kraken", binanceus: "Binance.US" };
const EX_MS = { "1min": 60e3, "5min": 300e3, "15min": 900e3, "30min": 1800e3, "1h": 3600e3, "4h": 14400e3 };
const down = new Map(); // exchange -> skip until (this file's own cooldown; crypto-feeds.js's is not touched)
class Skip extends Error {}

async function getJson(url) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 8000);
  try {
    const res = await fetch(url, { signal: ctrl.signal, headers: { "User-Agent": "bezelboy-trading-ultra/1.0", "Accept": "application/json" } });
    if (!res.ok) throw new Error("HTTP " + res.status);
    return await res.json();
  } finally { clearTimeout(timer); }
}
function cleanRows(rows) {
  const m = new Map();
  for (const r of rows) if ([r.t, r.o, r.h, r.l, r.c].every(Number.isFinite) && r.c > 0) m.set(r.t, { t: r.t, o: r.o, h: r.h, l: r.l, c: r.c, v: Number.isFinite(r.v) ? r.v : 0 });
  return [...m.values()].sort((a, b) => a.t - b.t);
}
function resampleV(candles, targetMs, ratio) {
  const groups = new Map();
  for (const c of candles) { const k = Math.floor(c.t / targetMs) * targetMs; if (!groups.has(k)) groups.set(k, []); groups.get(k).push(c); }
  const out = [];
  for (const k of [...groups.keys()].sort((a, b) => a - b)) {
    const g = groups.get(k).sort((a, b) => a.t - b.t);
    out.push({ t: k, o: g[0].o, h: Math.max(...g.map(x => x.h)), l: Math.min(...g.map(x => x.l)), c: g[g.length - 1].c, v: g.reduce((a, x) => a + x.v, 0), n: g.length });
  }
  if (out.length && out[0].n < ratio) out.shift();
  return out.map(({ n, ...rest }) => rest);
}

// Same four exchanges as crypto-feeds.js, same endpoints; the only difference is that volume is kept.
const FETCH = {
  bitstamp: async (base, iv) => {
    const step = { "1min": 60, "5min": 300, "15min": 900, "30min": 1800, "1h": 3600, "4h": 14400 }[iv];
    if (!step) throw new Skip();
    const j = await getJson("https://www.bitstamp.net/api/v2/ohlc/" + base.toLowerCase() + "usd/?step=" + step + "&limit=1000");
    const rows = j && j.data && j.data.ohlc;
    if (!Array.isArray(rows)) throw new Error("no data");
    return cleanRows(rows.map(r => ({ t: r.timestamp * 1000, o: +r.open, h: +r.high, l: +r.low, c: +r.close, v: +r.volume })));
  },
  coinbase: async (base, iv) => {
    const direct = { "1min": 60, "5min": 300, "15min": 900, "1h": 3600 }, derived = { "30min": { g: 900, r: 2 }, "4h": { g: 3600, r: 4 } };
    const gran = direct[iv] || (derived[iv] && derived[iv].g), ratio = direct[iv] ? 1 : derived[iv] && derived[iv].r;
    if (!gran) throw new Skip();
    // Coinbase returns at most 300 candles per request, so page backwards to reach a longer history (up to 4 pages).
    let rows = [], end = null;
    for (let page = 0; page < 4; page++) {
      let url = "https://api.exchange.coinbase.com/products/" + base + "-USD/candles?granularity=" + gran;
      if (end !== null) url += "&start=" + new Date(end - 300 * gran * 1000).toISOString() + "&end=" + new Date(end).toISOString();
      const data = await getJson(url);
      if (!Array.isArray(data)) throw new Error((data && data.message) || "bad response");
      if (!data.length) break;
      const got = data.map(r => ({ t: r[0] * 1000, o: +r[3], h: +r[2], l: +r[1], c: +r[4], v: +r[5] }));
      rows = rows.concat(got);
      const oldest = Math.min(...got.map(g => g.t));
      if (end !== null && oldest >= end) break;
      end = oldest;
    }
    let c = cleanRows(rows);
    if (ratio > 1) c = resampleV(c, gran * ratio * 1000, ratio);
    return c;
  },
  kraken: async (base, iv) => {
    const map = { "1min": 1, "5min": 5, "15min": 15, "30min": 30, "1h": 60, "4h": 240 };
    if (!map[iv]) throw new Skip();
    const pair = ({ BTC: "XBT", DOGE: "XDG" }[base] || base) + "USD";
    const j = await getJson("https://api.kraken.com/0/public/OHLC?pair=" + pair + "&interval=" + map[iv]);
    if (j.error && j.error.length) throw new Error(j.error.join(", "));
    const key = Object.keys(j.result || {}).find(k => k !== "last");
    if (!key) throw new Error("no data");
    return cleanRows(j.result[key].map(r => ({ t: r[0] * 1000, o: +r[1], h: +r[2], l: +r[3], c: +r[4], v: +r[6] })));
  },
  binanceus: async (base, iv) => {
    const map = { "1min": "1m", "5min": "5m", "15min": "15m", "30min": "30m", "1h": "1h", "4h": "4h" };
    if (!map[iv]) throw new Skip();
    const j = await getJson("https://api.binance.us/api/v3/klines?symbol=" + base + "USD&interval=" + map[iv] + "&limit=1000");
    if (!Array.isArray(j)) throw new Error((j && j.msg) || "bad response");
    return cleanRows(j.map(r => ({ t: +r[0], o: +r[1], h: +r[2], l: +r[3], c: +r[4], v: +r[5] })));
  }
};

// Tries the exchanges in the bot's own order; skips one that errors, is stale, frozen or too short.
async function exchangeCandles(base, interval, now, minCandles = 120) {
  const ms = EX_MS[interval];
  if (!ms) return null;
  const names = order();
  const available = names.filter(n => (down.get(n) || 0) <= now);
  for (const name of (available.length ? available : names)) {
    try {
      const c = await FETCH[name](base, interval);
      if (!c || c.length < minCandles) throw new Error("too few candles");
      const last = c[c.length - 1];
      if (now - last.t > 2 * ms) throw new Error("latest candle is " + Math.round((now - last.t) / 60e3) + " min old");
      const tail = c.slice(-8);
      if (tail.length >= 8 && tail.every(x => x.c === tail[0].c)) throw new Error("price looks frozen");
      return { candles: c.slice(-HIST), source: LABEL[name] };
    } catch (e) { if (!(e instanceof Skip)) down.set(name, now + 60e3); }
  }
  return null;
}
async function tdCandles(deps, symbol, interval, size, crypto) {
  const p = { symbol, interval, outputsize: String(size), timezone: "UTC", apikey: deps.apiKey };
  if (crypto && process.env.CRYPTO_EXCHANGE) p.exchange = process.env.CRYPTO_EXCHANGE; // same pin the bot uses
  const j = await getJson("https://api.twelvedata.com/time_series?" + new URLSearchParams(p));
  if (j.status === "error" || !Array.isArray(j.values)) throw new Error(j.message || "no data");
  return cleanRows(j.values.map(v => ({ t: Date.parse(v.datetime.replace(" ", "T") + "Z"), o: +v.open, h: +v.high, l: +v.low, c: +v.close, v: Number(v.volume) || 0 })));
}
// Candles WITH volume where the market has any: crypto from the exchanges (bot's order), then Twelve Data;
// stocks from Twelve Data. Forex (no real volume exists) and any failure fall back to the bot's own getCandles.
async function loadCandles(deps, symbol, interval, now) {
  const cb = cryptoBase(symbol);
  if (cb) {
    const ex = await exchangeCandles(cb, interval, now);
    if (ex) return { all: ex.candles, source: ex.source, volumeFeed: true };
  }
  if (cb || !isForexLike(symbol)) {
    try { const c = await tdCandles(deps, symbol, interval, HIST, Boolean(cb)); if (c.length >= 2) return { all: c, source: "Twelve Data", volumeFeed: true }; } catch (_) {}
  }
  const all = await deps.getCandles(symbol, interval, HIST, 20e3);
  return { all, source: (all && all.source) || "Twelve Data", volumeFeed: false };
}

// ---------- explanations ----------
const BAND_MEANING = {
  "Very stable": "candles are tiny next to this market's recent history and nothing sudden is happening",
  "Stable": "candles are smaller than usual for this market",
  "Active": "candle sizes are about normal for this market",
  "Volatile": "candles are larger than usual and price is covering ground fast",
  "Extreme": "candles are far larger than this market's recent norm, with sharp swings"
};
function explainMeter(ms) {
  const top = ms.components.slice().sort((a, b) => b.score - a.score);
  const lines = [`The meter reads ${ms.meter} out of 100 (${ms.label}): ${BAND_MEANING[ms.label]}.`];
  lines.push(`What pushed it that way: "${top[0].name}" (${top[0].score}/100): ${top[0].detail} Then "${top[1].name}" (${top[1].score}/100): ${top[1].detail}`);
  lines.push(`Volatility is ${ms.volatilityTrend}, and price is ${ms.direction === "mixed" ? "in a mixed phase, neither clearly trending nor ranging" : ms.direction}${ms.adx == null ? "" : " (ADX " + Math.round(ms.adx) + "; above 25 means trending, below 20 means ranging)"}.`);
  return lines;
}

// ---------- volume ----------
function fmtNum(v) { const a = Math.abs(v); return a >= 1000 ? Math.round(v).toLocaleString("en-US") : a >= 10 ? v.toFixed(1) : a >= 1 ? v.toFixed(2) : v.toFixed(4); }
function volumeState(all, interval, now, symbol, volumeFeed) {
  if (isForexLike(symbol)) return { available: false, reason: "Spot forex has no central exchange, so there is no real volume to report. Any number shown here would be made up, so none is shown." };
  if (!volumeFeed) return { available: false, reason: "No volume came back from the exchanges or the data provider right now. Nothing is shown rather than a guess." };
  const ivMs = IV_MS[interval], last = all[all.length - 1], forming = now < last.t + ivMs;
  const closed = forming ? all.slice(0, -1) : all;
  const hist = closed.slice(-HIST).map(c => c.v);
  if (hist.filter(v => v > 0).length < 60) return { available: false, reason: "The feed reports no (or almost no) volume for this market." };
  const lastC = closed[closed.length - 1], sorted = hist.slice().sort((a, b) => a - b), typical = sorted[Math.floor(sorted.length / 2)];
  const percentile = Math.round(pctRank(hist, lastC.v));
  const label = percentile < 15 ? "Very thin" : percentile < 35 ? "Thin" : percentile < 65 ? "Normal" : percentile < 85 ? "Busy" : "Very busy";
  const recent = mean(closed.slice(-5).map(c => c.v)), before = mean(closed.slice(-25, -5).map(c => c.v));
  const trendRatio = before > 0 ? recent / before : 1;
  const trend = trendRatio > 1.25 ? "rising" : trendRatio < 0.8 ? "falling" : "steady";
  const cb = cryptoBase(symbol), unit = cb || "shares";
  const out = {
    available: true, unit, label, percentile, trend, lastClosedCandle: +lastC.v.toFixed(6), typicalCandle: +typical.toFixed(6),
    vsTypical: typical > 0 ? +(lastC.v / typical).toFixed(2) : null, candlesCompared: hist.length
  };
  if (cb) out.lastClosedCandleUSD = Math.round(lastC.v * lastC.c);
  const why = [`The last completed ${interval} candle traded ${fmtNum(lastC.v)} ${unit}${out.lastClosedCandleUSD ? " (about $" + out.lastClosedCandleUSD.toLocaleString("en-US") + ")" : ""}. That is ${out.vsTypical}x the typical candle (${fmtNum(typical)} ${unit}) and at or above ${percentile}% of the last ${hist.length} candles, so volume is ${label.toLowerCase()} for this market.`];
  if (forming) {
    const f = (now - last.t) / ivMs;
    out.currentCandleSoFar = +last.v.toFixed(6); out.currentCandleElapsedPct = Math.round(Math.min(1, f) * 100);
    if (f >= 0.25 && typical > 0) {
      out.currentPaceVsTypical = +((last.v / f) / typical).toFixed(2);
      why.push(`The candle in progress is ${out.currentCandleElapsedPct}% done with ${fmtNum(last.v)} ${unit} so far. At that pace it would finish at ${out.currentPaceVsTypical}x the typical candle.`);
    } else why.push(`The candle in progress just opened (${out.currentCandleElapsedPct}% done), so it is too early to read its pace.`);
  }
  why.push(`Over the last 5 candles volume is ${trend} (${+trendRatio.toFixed(2)}x the 20 candles before them).`);
  out.why = why;
  return out;
}

// ---------- how the market is moving right now ----------
// Needs a live price fetched at this moment. If none could be fetched it says so; it never passes off an old price as live.
function movementState(m1, livePrice, priceSource, priceAt, now) {
  if (livePrice == null) return { available: false, reason: "No live price could be fetched from any exchange or the data provider at this moment, so the movement is not shown. An old price would not be passed off as live." };
  const closed = m1.filter(c => c.t + 60e3 <= now);
  if (closed.length < 40) return { available: false, reason: "Not enough recent 1-minute candles to measure the movement." };
  const priceAgo = mins => {
    const target = now - mins * 60e3;
    let best = null;
    for (let i = closed.length - 1; i >= Math.max(0, closed.length - mins - 6); i--) {
      const d = Math.abs(closed[i].t + 60e3 - target);
      if (!best || d < best.d) best = { d, c: closed[i].c };
    }
    return best && best.d <= 90e3 ? best.c : null;
  };
  const px = livePrice;
  const chg = mins => { const p = priceAgo(mins); return p ? +(((px - p) / p) * 100).toFixed(4) : null; };
  const m1c = chg(1), m5 = chg(5), m15 = chg(15);
  const cl = closed.slice(-180).map(c => c.c), moves = [];
  for (let i = 5; i < cl.length; i++) moves.push(Math.abs(cl[i] - cl[i - 5]) / cl[i - 5] * 100);
  const sorted = moves.slice().sort((a, b) => a - b), typical5 = sorted[Math.floor(sorted.length / 2)] || 0;
  const speed = typical5 > 0 && m5 != null ? Math.abs(m5) / typical5 : null;
  const last16 = closed.slice(-16).map(c => c.c);
  let path = 0;
  for (let i = 1; i < last16.length; i++) path += Math.abs(last16[i] - last16[i - 1]);
  const eff = path > 0 ? Math.abs(last16[last16.length - 1] - last16[0]) / path : 0;
  const dir = m5 == null ? "unknown" : speed != null && speed < 0.35 ? "barely moving" : m5 > 0 ? "rising" : "falling";
  const pace = speed == null ? null : speed > 1.5 ? "faster than usual" : speed < 0.6 ? "slower than usual" : "at a normal pace";
  const shape = eff >= 0.5 ? "smooth and one-directional" : eff <= 0.25 ? "choppy, going back and forth" : "somewhat mixed";
  const pctTxt = v => (v == null ? "n/a" : (v > 0 ? "+" : "") + v + "%");
  const at = priceAt ? new Date(priceAt).toISOString() : new Date(now).toISOString();
  const why = [`Live price right now is ${fmtNum(px)}, fetched from ${priceSource} at ${at.slice(11, 19)} UTC. Over the last 1 / 5 / 15 minutes it changed ${pctTxt(m1c)} / ${pctTxt(m5)} / ${pctTxt(m15)}.`];
  if (speed != null) why.push(`A typical 5-minute move on this market lately is ${+typical5.toFixed(4)}%, so the last 5 minutes were ${+speed.toFixed(2)}x that: ${dir}, ${pace}.`);
  why.push(`Over the last 15 minutes the path was ${shape} (a straight line scores 1, pure back-and-forth near 0; this scored ${+eff.toFixed(2)}).`);
  return {
    available: true, price: px, priceSource, priceFetchedAt: at, direction: dir, pace, shape,
    changePct: { last1m: m1c, last5m: m5, last15m: m15 }, typical5mMovePct: +typical5.toFixed(4), speedVsTypical: speed == null ? null : +speed.toFixed(2), smoothness: +eff.toFixed(2),
    why
  };
}

function overallWhy(ms, vol, mv) {
  const out = [];
  const fast = ms.meter >= 60, calm = ms.meter < 40;
  if (vol && vol.available) {
    const heavy = vol.percentile >= 65, thin = vol.percentile < 35;
    if (fast && heavy) out.push("Big, fast candles with heavy trading behind them: the market is genuinely active right now.");
    else if (fast && thin) out.push("Big, fast candles but light trading: price is moving a lot without much volume behind it.");
    else if (calm && heavy) out.push("Small candles but busy trading: lots of activity without much net movement.");
    else if (calm && thin) out.push("Small candles and light trading: a quiet market right now.");
    else out.push(`Candle size is ${ms.label.toLowerCase()} and trading volume is ${vol.label.toLowerCase()}, each measured against this market's own recent history.`);
  }
  if (ms.whipsaw) out.push(`Whipsaw is ${ms.whipsaw.score}/100: ${ms.whipsaw.flips} direction flips in the last ${ms.whipsaw.moves} price moves, compared with this market's own history.`);
  if (mv && mv.available) out.push(`Right now price is ${mv.direction}${mv.pace ? ", " + mv.pace : ""}, ${mv.shape}.`);
  out.push("This describes the kind of market you are in. It does not say which way price will go.");
  return out;
}

function registerMarketState(app, deps) {
  app.get("/api/market-state", async (req, res) => {
    try {
      if (!deps.apiKey) return res.status(503).json({ error: "Market data key is not configured on the server." });
      const sym = deps.normalizeSymbol(req.query.symbol || req.query.asset);
      if (sym.error) return res.status(422).json({ error: sym.error });
      const symbol = sym.symbol;
      const interval = deps.normalizeInterval(req.query.interval || req.query.timeframe);
      if (!interval) return res.status(422).json({ error: "That timeframe is not supported yet." });
      const now = Date.now();

      // Everything is fetched at this moment, nothing is reused from an earlier tap: the chosen timeframe,
      // 1-minute candles, and a fresh live price from the bot's own exchange order.
      const [main, fine, live] = await Promise.all([
        loadCandles(deps, symbol, interval, now),
        interval === "1min" ? Promise.resolve(null) : loadCandles(deps, symbol, "1min", now).catch(() => null),
        deps.getLivePrice ? deps.getLivePrice(symbol).catch(() => null) : Promise.resolve(null)
      ]);
      const all = main.all;
      if (!Array.isArray(all) || all.length < 2) return res.status(200).json({ symbol, interval, ok: false, error: "No market data returned for this pair and timeframe." });
      all.source = main.source;
      const out = marketState(all, interval, now);
      if (!out.ok) return res.status(200).json({ symbol, interval, checkedAt: new Date(now).toISOString(), ...out });

      const m1 = interval === "1min" ? main : fine;
      const volume = volumeState(all, interval, now, symbol, main.volumeFeed);
      const livePrice = live && Number.isFinite(live.price) && live.price > 0 ? live.price : null;
      const priceSource = livePrice != null ? (live.exchange || "Twelve Data") : null;
      const movement = m1 && Array.isArray(m1.all)
        ? movementState(m1.all, livePrice, priceSource, live && live.at, now)
        : { available: false, reason: "1-minute candles were not available, so the live movement could not be measured." };

      res.status(200).json({
        symbol, interval, checkedAt: new Date(now).toISOString(), ...out,
        stabilityWhy: explainMeter(out), volume, movement,
        overallWhy: overallWhy(out, volume, movement),
        dataSources: { candles: main.source, volume: volume.available ? main.source : null, oneMinuteCandles: m1 ? m1.source : null, livePrice: priceSource }
      });
    } catch (err) {
      res.status(502).json({ error: err && err.message ? err.message : "Market state error." });
    }
  });
}

module.exports = { registerMarketState, marketState, loadCandles };