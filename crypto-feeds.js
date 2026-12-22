"use strict";
// crypto-feeds.js - reads crypto prices straight from exchanges and fails over when one stops working.
//
// Fixed order: Bitstamp first, Coinbase as the backup, then Kraken and Binance.US if both of those fail.
// Twelve Data stays the final fallback in server.js.
// An exchange is skipped when it errors, times out, serves a stale latest candle, or its recent closes
// are all identical (a frozen feed). A failed exchange is left alone for one minute.
// All endpoints are public: no API keys needed.

const UA = "bezelboy-trading-ultra/1.0";
const COOLDOWN_MS = 60e3;
const TIMEOUT_MS = 8000;
const FROZEN_CLOSES = 8;                 // this many identical closes in a row = frozen feed
const down = new Map();                  // "<source>:<kind>" -> time until we skip it

const INTERVAL_MS = { "1min": 60e3, "5min": 300e3, "15min": 900e3, "30min": 1800e3, "1h": 3600e3, "4h": 14400e3 };

class Skip extends Error {}              // "this exchange cannot do that", not a failure

async function getJson(url, fetchImpl) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), TIMEOUT_MS);
  try {
    const res = await fetchImpl(url, { signal: ctrl.signal, headers: { "User-Agent": UA, "Accept": "application/json" } });
    if (!res.ok) throw new Error("HTTP " + res.status);
    return await res.json();
  } finally { clearTimeout(timer); }
}

const CRYPTO_BASES = ["BTC", "ETH", "LTC", "XRP", "SOL", "DOGE", "ADA", "BNB", "DOT", "AVAX", "LINK", "MATIC"];
function parseSymbol(symbol) {
  const m = /^([A-Z0-9]{2,10})\/USD$/.exec(String(symbol).toUpperCase());
  return m && CRYPTO_BASES.includes(m[1]) ? { base: m[1] } : null;
}

function cleanCandles(rows) {
  const byTime = new Map();
  for (const r of rows) {
    if ([r.t, r.o, r.h, r.l, r.c].every(Number.isFinite) && r.c > 0) byTime.set(r.t, r);
  }
  return Array.from(byTime.values()).sort((a, b) => a.t - b.t);
}

// Builds bigger candles (30 minute, 4 hour) from smaller ones, aligned to the clock like exchanges do.
function resample(candles, targetMs, ratio) {
  const groups = new Map();
  for (const c of candles) {
    const k = Math.floor(c.t / targetMs) * targetMs;
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(c);
  }
  const out = [];
  for (const k of Array.from(groups.keys()).sort((a, b) => a - b)) {
    const arr = groups.get(k).sort((a, b) => a.t - b.t);
    out.push({
      t: k, o: arr[0].o,
      h: Math.max(...arr.map(x => x.h)), l: Math.min(...arr.map(x => x.l)),
      c: arr[arr.length - 1].c, n: arr.length
    });
  }
  if (out.length && out[0].n < ratio) out.shift();   // first bucket is cut off by the start of the data
  return out.map(g => ({ t: g.t, o: g.o, h: g.h, l: g.l, c: g.c }));
}

// ---------------- exchanges ----------------
const SOURCES = {
  coinbase: {
    label: "Coinbase",
    // Coinbase has no 30 minute or 4 hour candles, so those are built from 15 minute / 1 hour candles.
    async candles(base, interval, size, get) {
      const direct = { "1min": 60, "5min": 300, "15min": 900, "1h": 3600 };
      const derived = { "30min": { gran: 900, ratio: 2 }, "4h": { gran: 3600, ratio: 4 } };
      const gran = direct[interval] || (derived[interval] && derived[interval].gran);
      if (!gran) throw new Skip("timeframe not supported");
      const ratio = direct[interval] ? 1 : derived[interval].ratio;
      const need = size * ratio + ratio;
      let rows = [], end = null;
      for (let page = 0; page < 5 && rows.length < need; page++) {
        let url = "https://api.exchange.coinbase.com/products/" + base + "-USD/candles?granularity=" + gran;
        if (end !== null) url += "&start=" + new Date(end - 300 * gran * 1000).toISOString() + "&end=" + new Date(end).toISOString();
        const data = await get(url);
        if (!Array.isArray(data)) throw new Error((data && data.message) || "bad response");
        if (!data.length) break;
        const got = data.map(r => ({ t: r[0] * 1000, o: +r[3], h: +r[2], l: +r[1], c: +r[4] }));
        rows = rows.concat(got);
        const oldest = Math.min(...got.map(g => g.t));
        if (end !== null && oldest >= end) break;     // no older data came back
        end = oldest;
      }
      let c = cleanCandles(rows);
      if (ratio > 1) c = resample(c, gran * ratio * 1000, ratio);
      return c.slice(-size);
    },
    async price(base, get, nowMs = Date.now()) {
      const j = await get("https://api.exchange.coinbase.com/products/" + base + "-USD/ticker");
      const price = Number(j.price);
      if (!Number.isFinite(price) || price <= 0) throw new Error(j.message || "no price");
      if (j.time && nowMs - Date.parse(j.time) > 180e3) throw new Error("ticker is stale");
      return price;
    }
  },

  kraken: {
    label: "Kraken",
    async candles(base, interval, size, get) {
      const map = { "1min": 1, "5min": 5, "15min": 15, "30min": 30, "1h": 60, "4h": 240 };
      if (!map[interval]) throw new Skip("timeframe not supported");
      const pair = ({ BTC: "XBT", DOGE: "XDG" }[base] || base) + "USD";
      const j = await get("https://api.kraken.com/0/public/OHLC?pair=" + pair + "&interval=" + map[interval]);
      if (j.error && j.error.length) throw new Error(j.error.join(", "));
      const key = Object.keys(j.result || {}).find(k => k !== "last");
      if (!key) throw new Error("no data");
      return cleanCandles(j.result[key].map(r => ({ t: r[0] * 1000, o: +r[1], h: +r[2], l: +r[3], c: +r[4] }))).slice(-size);
    },
    async price(base, get, nowMs = Date.now()) {
      const pair = ({ BTC: "XBT", DOGE: "XDG" }[base] || base) + "USD";
      const j = await get("https://api.kraken.com/0/public/Ticker?pair=" + pair);
      if (j.error && j.error.length) throw new Error(j.error.join(", "));
      const key = Object.keys(j.result || {})[0];
      const price = Number(key && j.result[key].c[0]);
      if (!Number.isFinite(price) || price <= 0) throw new Error("no price");
      return price;
    }
  },

  bitstamp: {
    label: "Bitstamp",
    async candles(base, interval, size, get) {
      const map = { "1min": 60, "5min": 300, "15min": 900, "30min": 1800, "1h": 3600, "4h": 14400 };
      if (!map[interval]) throw new Skip("timeframe not supported");
      const j = await get("https://www.bitstamp.net/api/v2/ohlc/" + base.toLowerCase() + "usd/?step=" + map[interval] + "&limit=" + Math.min(size + 1, 1000));
      const rows = j && j.data && j.data.ohlc;
      if (!Array.isArray(rows)) throw new Error("no data");
      return cleanCandles(rows.map(r => ({ t: r.timestamp * 1000, o: +r.open, h: +r.high, l: +r.low, c: +r.close }))).slice(-size);
    },
    async price(base, get, nowMs = Date.now()) {
      const j = await get("https://www.bitstamp.net/api/v2/ticker/" + base.toLowerCase() + "usd/");
      const price = Number(j.last);
      if (!Number.isFinite(price) || price <= 0) throw new Error("no price");
      if (j.timestamp && nowMs - Number(j.timestamp) * 1000 > 180e3) throw new Error("ticker is stale");
      return price;
    }
  },

  // Binance.US, because regular Binance refuses connections from US servers such as Render's.
  binanceus: {
    label: "Binance.US",
    async candles(base, interval, size, get) {
      const map = { "1min": "1m", "5min": "5m", "15min": "15m", "30min": "30m", "1h": "1h", "4h": "4h" };
      if (!map[interval]) throw new Skip("timeframe not supported");
      const j = await get("https://api.binance.us/api/v3/klines?symbol=" + base + "USD&interval=" + map[interval] + "&limit=" + Math.min(size + 1, 1000));
      if (!Array.isArray(j)) throw new Error((j && j.msg) || "bad response");
      return cleanCandles(j.map(r => ({ t: +r[0], o: +r[1], h: +r[2], l: +r[3], c: +r[4] }))).slice(-size);
    },
    async price(base, get, nowMs = Date.now()) {
      const j = await get("https://api.binance.us/api/v3/ticker/price?symbol=" + base + "USD");
      const price = Number(j.price);
      if (!Number.isFinite(price) || price <= 0) throw new Error(j.msg || "no price");
      return price;
    }
  }
};

// ---------------- helpers ----------------
// Turns the CRYPTO_EXCHANGE value from Render ("Coinbase Pro", "Kraken", ...) into one of our sources.
function preferredFrom(value) {
  const s = String(value || "").toLowerCase();
  if (s.includes("coinbase")) return "coinbase";
  if (s.includes("kraken")) return "kraken";
  if (s.includes("bitstamp")) return "bitstamp";
  if (s.includes("binance")) return "binanceus";
  return null;
}

const ORDER = ["bitstamp", "coinbase", "kraken", "binanceus"];
function order() { return ORDER.slice(); }

function isDown(key, nowMs) { return (down.get(key) || 0) > nowMs; }

// Returns a reason string when the candles should not be trusted, otherwise null.
function freshnessProblem(candles, intervalMs, nowMs) {
  const last = candles[candles.length - 1];
  const age = nowMs - last.t;
  if (age > 2 * intervalMs) return "latest candle is " + Math.round(age / 60e3) + " min old";
  const tail = candles.slice(-FROZEN_CLOSES);
  if (tail.length >= FROZEN_CLOSES && tail.every(c => c.c === tail[0].c)) return "price looks frozen (identical closes)";
  return null;
}

// ---------------- public functions ----------------
// Returns candles (oldest -> newest, {t,o,h,l,c}) with a .source label, or null if no exchange gave fresh data.
async function getCryptoCandles(opts) {
  const { symbol, interval, size = 200, preferred = null, fetchImpl = fetch, now = Date.now } = opts;
  const parsed = parseSymbol(symbol);
  const ms = INTERVAL_MS[interval];
  if (!parsed || !ms) return null;

  const names = order(preferred);
  const available = names.filter(n => !isDown(n + ":candles", now()));
  const get = url => getJson(url, fetchImpl);

  for (const name of (available.length ? available : names)) {
    const src = SOURCES[name];
    try {
      const candles = await src.candles(parsed.base, interval, size, get);
      if (!candles || candles.length < Math.min(size, 100)) throw new Error("too few candles (" + (candles ? candles.length : 0) + ")");
      const problem = freshnessProblem(candles, ms, now());
      if (problem) throw new Error(problem);
      candles.source = src.label;
      return candles;
    } catch (e) {
      if (e instanceof Skip) continue;
      down.set(name + ":candles", now() + COOLDOWN_MS);
      console.warn("[crypto-feeds] " + src.label + " skipped for " + symbol + " " + interval + ": " + e.message);
    }
  }
  return null;
}

// Latest traded price from the first working exchange, or null.
async function getCryptoLivePrice(opts) {
  const { symbol, preferred = null, fetchImpl = fetch, now = Date.now } = opts;
  const parsed = parseSymbol(symbol);
  if (!parsed) return null;

  const names = order(preferred);
  const available = names.filter(n => !isDown(n + ":price", now()));
  const get = url => getJson(url, fetchImpl);

  for (const name of (available.length ? available : names)) {
    const src = SOURCES[name];
    try {
      const price = await src.price(parsed.base, get, now());
      return { price, source: src.label, at: now() };
    } catch (e) {
      down.set(name + ":price", now() + COOLDOWN_MS);
      console.warn("[crypto-feeds] " + src.label + " price skipped for " + symbol + ": " + e.message);
    }
  }
  return null;
}

// Asks every exchange at once and reports what each one says, for the /api/feeds-check page.
// Price for Kalshi BTC calls: the average of Bitstamp, Coinbase and Kraken right now (all three feed the CF Benchmarks
// index Kalshi settles on). A quote more than 0.15% from the middle one is dropped. Needs at least two, else null.
async function getCompositePrice(opts) {
  const { symbol, fetchImpl = fetch, now = Date.now, timeoutMs = 3000 } = opts;
  const parsed = parseSymbol(symbol);
  if (!parsed) return null;
  const get = url => getJson(url, fetchImpl);
  const got = (await Promise.all(["bitstamp", "coinbase", "kraken"].map(async name => {
    let timer;
    try {
      const price = await Promise.race([
        SOURCES[name].price(parsed.base, get, now()),
        new Promise((_, rej) => { timer = setTimeout(() => rej(new Error("slow")), timeoutMs); })
      ]);
      return { name: SOURCES[name].label, price };
    } catch (_) { return null; } finally { clearTimeout(timer); }
  }))).filter(Boolean);
  if (got.length < 2) return null;
  const sorted = got.map(x => x.price).sort((a, b) => a - b);
  const mid = sorted.length % 2 ? sorted[(sorted.length - 1) / 2] : (sorted[0] + sorted[1]) / 2;
  const used = got.filter(x => Math.abs(x.price - mid) / mid <= 0.0015);
  if (used.length < 2) return null;
  return { price: +(used.reduce((a, x) => a + x.price, 0) / used.length).toFixed(2), sources: used.map(x => x.name) };
}

async function feedsReport(opts) {
  const { symbol, interval = "5min", preferred = null, fetchImpl = fetch, now = Date.now } = opts;
  const parsed = parseSymbol(symbol);
  const ms = INTERVAL_MS[interval];
  if (!parsed || !ms) return [];
  const get = url => getJson(url, fetchImpl);

  return Promise.all(order(preferred).map(async name => {
    const src = SOURCES[name];
    const row = { source: src.label };
    try {
      const c = await src.candles(parsed.base, interval, 20, get);
      const last = c[c.length - 1];
      const problem = freshnessProblem(c, ms, now());
      row.lastCandleTime = new Date(last.t).toISOString();
      row.lastClose = last.c;
      row.candleAgeSeconds = Math.round((now() - last.t) / 1000);
      row.candlesOk = !problem;
      if (problem) row.candlesProblem = problem;
    } catch (e) {
      row.candlesOk = false;
      row.candlesProblem = e instanceof Skip ? "this timeframe is not offered directly" : e.message;
    }
    try { row.livePrice = await src.price(parsed.base, get, now()); }
    catch (e) { row.priceProblem = e.message; }
    row.inCooldown = isDown(name + ":candles", now()) || isDown(name + ":price", now());
    return row;
  }));
}

module.exports = { getCompositePrice, getCryptoCandles, getCryptoLivePrice, feedsReport, preferredFrom, order, _resample: resample, _down: down };
