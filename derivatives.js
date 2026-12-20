"use strict";
// derivatives.js - funding rate, open interest and liquidations (#4), crypto only.
//   Funding: when perpetual-futures longs pay shorts a lot, the market is crowded long (and the reverse).
//   Open interest: fast growth = more leveraged positions = a more fragile move. Needs a past reading, so it appears once the
//                  server has been running long enough to have one (it never invents a change).
//   Liquidations: share of recent perpetual trades that were forced liquidations, and which side was forced.
// Deribit first (BTC, ETH), Kraken Futures as backup / for other coins. Binance and Bybit block US servers such as Render's,
// so they are not used. Anything unavailable is shown as unavailable. The starting weights are guesses until real results
// are in: it feeds the reversal chance and a small confidence trim, and the A/B scoreboard checks whether it helps.
const fs = require("fs");
const path = require("path");
const CRYPTO = ["BTC", "ETH", "LTC", "XRP", "SOL", "DOGE", "ADA", "BNB", "DOT", "AVAX", "LINK", "MATIC"];
const KRAKEN_PF = { BTC: "PF_XBTUSD", ETH: "PF_ETHUSD", SOL: "PF_SOLUSD", XRP: "PF_XRPUSD", DOGE: "PF_DOGEUSD", ADA: "PF_ADAUSD", LTC: "PF_LTCUSD", DOT: "PF_DOTUSD", AVAX: "PF_AVAXUSD", LINK: "PF_LINKUSD", MATIC: "PF_MATICUSD" };
const DERIBIT = ["BTC", "ETH"];
const TIMEOUT = 8000, HIST_FILE = path.join(__dirname, "derivs-history.json");
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
const baseOf = symbol => { const m = /^([A-Z0-9]{2,10})\/USD$/.exec(String(symbol).toUpperCase()); return m && CRYPTO.includes(m[1]) ? m[1] : null; };
const cache = new Map();
let hist = {};
try { hist = JSON.parse(fs.readFileSync(HIST_FILE, "utf8")) || {}; } catch (_) {}
let lastSave = 0;

async function getJson(url, fetchImpl) {
  const ctrl = new AbortController(), t = setTimeout(() => ctrl.abort(), TIMEOUT);
  try {
    const res = await fetchImpl(url, { signal: ctrl.signal, headers: { "User-Agent": "bezelboy-trading-ultra/1.0", Accept: "application/json" } });
    if (!res.ok) throw new Error("HTTP " + res.status);
    return await res.json();
  } finally { clearTimeout(t); }
}
// Funding per 8 hours as a fraction (0.0001 = 0.01%). Anything beyond +-1% per 8h is treated as unreadable, not as data.
const sane = f => Number.isFinite(f) && Math.abs(f) < 0.01;

async function deribit(base, get, now) {
  const inst = base + "-PERPETUAL";
  const [t, tr] = await Promise.all([
    get("https://www.deribit.com/api/v2/public/ticker?instrument_name=" + inst),
    get("https://www.deribit.com/api/v2/public/get_last_trades_by_instrument?instrument_name=" + inst + "&count=1000").catch(() => null)
  ]);
  const r = t && t.result;
  if (!r) throw new Error("no ticker");
  const out = { source: "Deribit", funding8h: sane(+r.funding_8h) ? +r.funding_8h : null, openInterestUSD: Number.isFinite(+r.open_interest) ? +r.open_interest : null, liquidations: null };
  const trades = tr && tr.result && Array.isArray(tr.result.trades) ? tr.result.trades : null;
  if (trades && trades.length) {
    const since = now - 15 * 60e3, recent = trades.filter(x => x.timestamp >= since);
    if (recent.length >= 20) {
      let total = 0, liq = 0, forcedSell = 0, forcedBuy = 0;
      for (const x of recent) {
        const usd = +x.amount || 0;
        total += usd;
        if (!x.liquidation) continue;
        liq += usd;
        if (x.liquidation === "MT") continue;
        // "T": the taker was liquidated, so the forced side is the taker's side. "M": the maker was liquidated, so the forced side is the opposite.
        const forced = x.liquidation === "T" ? x.direction : (x.direction === "buy" ? "sell" : "buy");
        if (forced === "sell") forcedSell += usd; else forcedBuy += usd;
      }
      out.liquidations = { windowMinutes: 15, trades: recent.length, liquidatedUSD: Math.round(liq), shareOfVolume: total ? +(liq / total).toFixed(4) : 0, forcedSellUSD: Math.round(forcedSell), forcedBuyUSD: Math.round(forcedBuy), net: liq && (forcedBuy + forcedSell) ? +((forcedBuy - forcedSell) / (forcedBuy + forcedSell)).toFixed(3) : 0 };
    }
  }
  return out;
}
async function krakenFutures(base, get) {
  const sym = KRAKEN_PF[base];
  if (!sym) throw new Error("no Kraken perpetual for " + base);
  const j = await get("https://futures.kraken.com/derivatives/api/v3/tickers");
  const t = (j.tickers || []).find(x => x.symbol === sym);
  if (!t) throw new Error("ticker not found");
  const mark = +t.markPrice, rel8 = +t.fundingRate / mark * 8; // absolute hourly funding / price, scaled to 8 hours
  return { source: "Kraken Futures", funding8h: sane(rel8) ? rel8 : null, openInterestUSD: Number.isFinite(+t.openInterest * mark) && +t.openInterest > 0 ? +t.openInterest * mark : null, liquidations: null };
}
function oiChange(base, oi, now, ivMs) {
  if (!Number.isFinite(oi)) return null;
  const h = (hist[base] = (hist[base] || []).filter(x => now - x.t < 6 * 3600e3));
  const want = Math.max(15 * 60e3, ivMs), past = h.filter(x => now - x.t >= want && now - x.t <= 3 * 3600e3).sort((a, b) => b.t - a.t)[0];
  if (!h.length || now - h[h.length - 1].t > 60e3) h.push({ t: now, oi });
  if (now - lastSave > 60e3) { lastSave = now; try { fs.writeFileSync(HIST_FILE, JSON.stringify(hist)); } catch (_) {} }
  return past && past.oi > 0 ? { pct: +((oi - past.oi) / past.oi * 100).toFixed(2), overMinutes: Math.round((now - past.t) / 60e3) } : null;
}
async function read(symbol, ivMs, opts = {}) {
  const fetchImpl = opts.fetchImpl || fetch, now = opts.now || Date.now(), base = baseOf(symbol);
  if (!base) return { available: false, reason: "Funding, open interest and liquidations only exist for crypto perpetual futures, so nothing is shown for this market." };
  const hit = cache.get(base);
  if (!opts.fetchImpl && hit && now - hit.at < 20e3) return hit.v;
  const get = url => getJson(url, fetchImpl), errors = [];
  let d = null;
  for (const [name, fn] of [["Deribit", DERIBIT.includes(base) ? () => deribit(base, get, now) : null], ["Kraken Futures", () => krakenFutures(base, get)]]) {
    if (!fn) continue;
    try { d = await fn(); if (d.funding8h == null && d.openInterestUSD == null && !d.liquidations) throw new Error("nothing readable"); break; }
    catch (e) { errors.push(name + ": " + e.message); }
  }
  if (!d) return { available: false, reason: "No perpetual-futures source answered right now (" + errors.join("; ") + "). Nothing is shown rather than a guess." };
  const oc = oiChange(base, d.openInterestUSD, now, ivMs);
  const v = { available: true, source: d.source, fundingRate8hPct: d.funding8h == null ? null : +(d.funding8h * 100).toFixed(4), openInterestUSD: d.openInterestUSD == null ? null : Math.round(d.openInterestUSD), openInterestChange: oc, liquidations: d.liquidations, readAt: new Date(now).toISOString(), _funding8h: d.funding8h };
  if (!opts.fetchImpl) cache.set(base, { at: now, v });
  return v;
}
// How the reading lines up with a call. f > 0 means conditions work AGAINST the call (raises the reversal chance).
function describe(r, up) {
  if (!r || !r.available) return { f: 0, trim: 1, lines: r && r.reason ? ["Derivatives: " + r.reason] : [] };
  const dir = up ? 1 : -1, parts = [], lines = [];
  let sum = 0, wsum = 0;
  if (r._funding8h != null) {
    const crowd = clamp(r._funding8h / 0.0003, -1, 1), f = clamp(crowd * dir, -1, 1);
    sum += 0.5 * f; wsum += 0.5;
    lines.push(`Funding rate is ${r.fundingRate8hPct}% per 8h (${crowd > 0.2 ? "longs are paying shorts: crowded long" : crowd < -0.2 ? "shorts are paying longs: crowded short" : "balanced"}), which is ${f > 0.2 ? "AGAINST" : f < -0.2 ? "WITH" : "neutral to"} this call.`);
  }
  if (r.openInterestChange) {
    const stress = clamp(r.openInterestChange.pct / 5, 0, 1);
    sum += 0.25 * stress * 0.5; wsum += 0.25;
    lines.push(`Open interest changed ${r.openInterestChange.pct > 0 ? "+" : ""}${r.openInterestChange.pct}% over ${r.openInterestChange.overMinutes} min${stress > 0.3 ? ": fast growth in leverage makes moves more fragile" : ""}.`);
  }
  if (r.liquidations) {
    const L = r.liquidations, inten = clamp(L.shareOfVolume / 0.1, 0, 1), f = clamp(-L.net * dir, -1, 1) * inten;
    sum += 0.35 * f; wsum += 0.35;
    lines.push(`Liquidations: ${(L.shareOfVolume * 100).toFixed(1)}% of the last ${L.windowMinutes} min of perpetual volume was forced (${L.net < -0.2 ? "mostly forced selling" : L.net > 0.2 ? "mostly forced buying" : "mixed"}).`);
  }
  if (!wsum) return { f: 0, trim: 1, lines: ["Derivatives (" + r.source + "): nothing readable right now."] };
  const f = clamp(sum / wsum, -1, 1), trim = f > 0.5 ? 0.95 : 1;
  return { f, trim, lines: lines.map((l, i) => (i === 0 ? `Derivatives (${r.source}): ` : "Derivatives: ") + l).concat(trim < 1 ? ["Derivatives conditions work against this call, so confidence is trimmed 5%."] : []) };
}
module.exports = { read, describe, baseOf, _sane: sane };
