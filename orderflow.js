"use strict";
// orderflow.js - order-book and trade-flow reading (#3), crypto only.
//   Book imbalance: resting buy volume minus resting sell volume within 0.5% of the mid price, as a share of both.
//   Trade flow: share of recently traded volume that was a BUYER hitting the ask versus a SELLER hitting the bid.
// Real exchange data only (the same exchanges the bot already reads, in the same order). Where there is no order book
// (forex, most stocks) it says so and adds nothing. It is a live-only reading with no long history, so its effect on the
// bot is small (reversal chance and a confidence trim) and the A/B scoreboard shows whether it really helps.
const CRYPTO = ["BTC", "ETH", "LTC", "XRP", "SOL", "DOGE", "ADA", "BNB", "DOT", "AVAX", "LINK", "MATIC"];
const ORDER = ["bitstamp", "coinbase", "kraken", "binanceus"];
const LABEL = { bitstamp: "Bitstamp", coinbase: "Coinbase", kraken: "Kraken", binanceus: "Binance.US" };
const TIMEOUT = 8000, COOLDOWN = 60e3, BAND = 0.005;
const down = new Map(), cache = new Map();
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
const baseOf = symbol => { const m = /^([A-Z0-9]{2,10})\/USD$/.exec(String(symbol).toUpperCase()); return m && CRYPTO.includes(m[1]) ? m[1] : null; };

async function getJson(url, fetchImpl) {
  const ctrl = new AbortController(), t = setTimeout(() => ctrl.abort(), TIMEOUT);
  try {
    const res = await fetchImpl(url, { signal: ctrl.signal, headers: { "User-Agent": "bezelboy-trading-ultra/1.0", Accept: "application/json" } });
    if (!res.ok) throw new Error("HTTP " + res.status);
    return await res.json();
  } finally { clearTimeout(t); }
}
const num = v => +v;
// Each source returns { bids: [[price, size]], asks: [[price, size]], trades: [{ t(ms), q, side: "buy"|"sell" }] }, side = the TAKER's side.
const SRC = {
  bitstamp: async (b, get) => {
    const p = b.toLowerCase() + "usd";
    const [book, tr] = await Promise.all([get("https://www.bitstamp.net/api/v2/order_book/" + p + "/"), get("https://www.bitstamp.net/api/v2/transactions/" + p + "/?time=hour")]);
    return {
      bids: (book.bids || []).map(r => [num(r[0]), num(r[1])]), asks: (book.asks || []).map(r => [num(r[0]), num(r[1])]),
      trades: (Array.isArray(tr) ? tr : []).map(x => ({ t: num(x.date) * 1000, q: num(x.amount), side: String(x.type) === "0" ? "buy" : "sell" }))
    };
  },
  coinbase: async (b, get) => {
    const [book, tr] = await Promise.all([get("https://api.exchange.coinbase.com/products/" + b + "-USD/book?level=2"), get("https://api.exchange.coinbase.com/products/" + b + "-USD/trades?limit=300")]);
    return {
      bids: (book.bids || []).map(r => [num(r[0]), num(r[1])]), asks: (book.asks || []).map(r => [num(r[0]), num(r[1])]),
      trades: (Array.isArray(tr) ? tr : []).map(x => ({ t: Date.parse(x.time), q: num(x.size), side: x.side === "buy" ? "sell" : "buy" })) // Coinbase reports the MAKER's side
    };
  },
  kraken: async (b, get) => {
    const pair = ({ BTC: "XBT", DOGE: "XDG" }[b] || b) + "USD";
    const [book, tr] = await Promise.all([get("https://api.kraken.com/0/public/Depth?pair=" + pair + "&count=100"), get("https://api.kraken.com/0/public/Trades?pair=" + pair)]);
    const bk = Object.values(book.result || {})[0], tk = Object.entries(tr.result || {}).find(([k]) => k !== "last");
    if (!bk || !tk) throw new Error("no data");
    return {
      bids: bk.bids.map(r => [num(r[0]), num(r[1])]), asks: bk.asks.map(r => [num(r[0]), num(r[1])]),
      trades: tk[1].map(x => ({ t: num(x[2]) * 1000, q: num(x[1]), side: x[3] === "b" ? "buy" : "sell" }))
    };
  },
  binanceus: async (b, get) => {
    const [book, tr] = await Promise.all([get("https://api.binance.us/api/v3/depth?symbol=" + b + "USD&limit=100"), get("https://api.binance.us/api/v3/trades?symbol=" + b + "USD&limit=500")]);
    if (!Array.isArray(tr)) throw new Error((tr && tr.msg) || "bad response");
    return {
      bids: (book.bids || []).map(r => [num(r[0]), num(r[1])]), asks: (book.asks || []).map(r => [num(r[0]), num(r[1])]),
      trades: tr.map(x => ({ t: num(x.time), q: num(x.qty), side: x.isBuyerMaker ? "sell" : "buy" }))
    };
  }
};

function metrics(raw, now, ivMs) {
  const bids = raw.bids.filter(r => r[0] > 0 && r[1] > 0), asks = raw.asks.filter(r => r[0] > 0 && r[1] > 0);
  const out = { book: null, flow: null };
  if (bids.length && asks.length) {
    const bestBid = Math.max(...bids.map(r => r[0])), bestAsk = Math.min(...asks.map(r => r[0])), mid = (bestBid + bestAsk) / 2;
    if (bestAsk >= bestBid && mid > 0) {
      const bv = bids.filter(r => r[0] >= mid * (1 - BAND)).reduce((a, r) => a + r[1], 0), av = asks.filter(r => r[0] <= mid * (1 + BAND)).reduce((a, r) => a + r[1], 0);
      if (bv + av > 0) out.book = { imbalance: +((bv - av) / (bv + av)).toFixed(3), bidVolume: +bv.toFixed(4), askVolume: +av.toFixed(4), withinPct: BAND * 100 };
    }
  }
  const winMin = clamp(Math.round(ivMs / 60e3), 5, 30), since = now - winMin * 60e3;
  const tr = raw.trades.filter(x => Number.isFinite(x.t) && x.t >= since && x.t <= now + 60e3 && x.q > 0);
  if (tr.length >= 20) {
    const buy = tr.filter(x => x.side === "buy").reduce((a, x) => a + x.q, 0), sell = tr.filter(x => x.side === "sell").reduce((a, x) => a + x.q, 0);
    if (buy + sell > 0) out.flow = { buyShare: +(buy / (buy + sell)).toFixed(3), net: +((buy - sell) / (buy + sell)).toFixed(3), trades: tr.length, windowMinutes: winMin };
  }
  return out;
}
function combine(m) {
  if (m.book && m.flow) return clamp(0.35 * m.book.imbalance + 0.65 * m.flow.net, -1, 1);
  if (m.flow) return clamp(0.5 * m.flow.net, -1, 1);
  if (m.book) return clamp(0.5 * m.book.imbalance, -1, 1);
  return null;
}
async function read(symbol, ivMs, opts = {}) {
  const fetchImpl = opts.fetchImpl || fetch, now = opts.now || Date.now();
  const base = baseOf(symbol);
  if (!base) return { available: false, reason: "Order books and trade flow are only read for crypto pairs. Spot forex has no central order book, so nothing is shown rather than a made-up number." };
  const key = symbol + "|" + Math.round(ivMs / 60e3), hit = cache.get(key);
  if (!opts.fetchImpl && hit && now - hit.at < 8e3) return hit.v;
  const get = url => getJson(url, fetchImpl), errors = [];
  const names = ORDER.filter(n => (down.get(n) || 0) <= now);
  for (const name of (names.length ? names : ORDER)) {
    try {
      const raw = await SRC[name](base, get), m = metrics(raw, now, ivMs), s = combine(m);
      if (s == null) throw new Error("no usable book or trades");
      const v = { available: true, source: LABEL[name], signal: +s.toFixed(3), lean: s > 0.1 ? "buyers" : s < -0.1 ? "sellers" : "balanced", book: m.book, flow: m.flow, readAt: new Date(now).toISOString() };
      if (!opts.fetchImpl) cache.set(key, { at: now, v });
      return v;
    } catch (e) { down.set(name, now + COOLDOWN); errors.push(LABEL[name] + ": " + e.message); }
  }
  return { available: false, reason: "No exchange returned a usable order book and trades right now (" + errors.join("; ") + "). Nothing is shown rather than a guess." };
}
// How the reading lines up with a call: +1 = fully with it, -1 = fully against it.

// How much is resting in the real order book at specific price levels, compared with the usual amount at that distance.
// levels: [{ price, type: "resistance"|"support" }]. Crypto only. Says "unavailable" rather than guessing.
async function depthAt(symbol, levels, price, opts = {}) {
  const fetchImpl = opts.fetchImpl || fetch, now = opts.now || Date.now();
  const base = baseOf(symbol);
  if (!base) return { available: false, reason: "Order books exist only for crypto pairs." };
  const get = url => getJson(url, fetchImpl), errors = [];
  const names = ORDER.filter(n => (down.get(n) || 0) <= now);
  for (const name of (names.length ? names : ORDER)) {
    try {
      const raw = await SRC[name](base, get);
      const bids = raw.bids.filter(r => r[0] > 0 && r[1] > 0), asks = raw.asks.filter(r => r[0] > 0 && r[1] > 0);
      if (!bids.length || !asks.length) throw new Error("empty book");
      const w = Math.max(price * 0.0005, 1e-9), reachUp = Math.max(...asks.map(r => r[0])), reachDown = Math.min(...bids.map(r => r[0]));
      const out = levels.map(L => {
        const res = L.type === "resistance", side = res ? asks : bids;
        if (res ? L.price > reachUp : L.price < reachDown) return { price: L.price, ratio: null, note: "Level is beyond the part of the book the exchange returned." };
        const at = side.filter(r => Math.abs(r[0] - L.price) <= w).reduce((a, r) => a + r[1], 0);
        const win = side.filter(r => Math.abs(r[0] - price) <= price * 0.01).reduce((a, r) => a + r[1], 0);
        const typical = win / Math.max(1, (price * 0.01) / (2 * w));
        const ratio = typical > 0 ? at / typical : null;
        return { price: L.price, resting: +at.toFixed(4), typicalSameWidth: +typical.toFixed(4), ratio: ratio == null ? null : +ratio.toFixed(2) };
      });
      return { available: true, source: LABEL[name], levels: out, readAt: new Date(now).toISOString() };
    } catch (e) { down.set(name, now + COOLDOWN); errors.push(LABEL[name] + ": " + e.message); }
  }
  return { available: false, reason: "No exchange returned a usable order book (" + errors.join("; ") + ")." };
}

function describe(r, up) {
  if (!r || !r.available) return { f: 0, trim: 1, lines: r && r.reason ? ["Order flow: " + r.reason] : [] };
  const dir = up ? 1 : -1, align = r.signal * dir;
  const parts = [];
  if (r.book) parts.push(`resting orders within 0.5% of price lean ${r.book.imbalance > 0.05 ? "to buyers" : r.book.imbalance < -0.05 ? "to sellers" : "neither way"} (${(r.book.imbalance * 100).toFixed(0)}%)`);
  if (r.flow) parts.push(`${(r.flow.buyShare * 100).toFixed(0)}% of the last ${r.flow.windowMinutes} min of trading volume was buyers`);
  const against = align < -0.35;
  const trim = align < -0.6 ? 0.9 : against ? 0.95 : 1;
  return {
    f: clamp(-align, -1, 1), trim, align,
    lines: [`Order flow (${r.source}): ${parts.join("; ")}. That is ${align > 0.15 ? "WITH" : align < -0.15 ? "AGAINST" : "roughly neutral to"} the call.${trim < 1 ? " Confidence is trimmed " + Math.round((1 - trim) * 100) + "%." : ""}`]
  };
}
module.exports = { read, describe, metrics, combine, baseOf, depthAt };
