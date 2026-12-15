const express = require("express");
const cors = require("cors");
const fs = require("fs");
const path = require("path");
const { analyze } = require("./engine");

const app = express();
app.use(cors());
app.use(express.json());

const PORT = process.env.PORT || 3000;
const API_KEY = process.env.TWELVE_DATA_API_KEY;
const HISTORY_FILE = path.join(__dirname, "history.json");

// ---------- helpers ----------
const INTERVALS = {
  "1min": 60e3, "5min": 300e3, "15min": 900e3, "30min": 1800e3, "45min": 2700e3, "1h": 3600e3, "4h": 14400e3
};

function normalizeInterval(raw) {
  const s = String(raw || "5min").toLowerCase().replace(/\s+/g, "");
  const map = {
    "1": "1min", "1m": "1min", "1min": "1min", "1minute": "1min", "1minutes": "1min",
    "5": "5min", "5m": "5min", "5min": "5min", "5minute": "5min", "5minutes": "5min",
    "15": "15min", "15m": "15min", "15min": "15min", "15minutes": "15min",
    "30": "30min", "30m": "30min", "30min": "30min", "30minutes": "30min",
    "45": "45min", "45m": "45min", "45min": "45min", "45minutes": "45min",
    "1h": "1h", "1hour": "1h", "60min": "1h", "60": "1h", "60m": "1h",
    "4h": "4h", "4hour": "4h", "4hours": "4h", "240": "4h"
  };
  return map[s] || null;
}

function normalizeSymbol(raw) {
  const s = String(raw || "").toUpperCase().trim().replace(/[\s_-]+/g, "");
  if (/OTC/.test(s)) return { error: "OTC instruments use the broker's own internal prices, so no independent market data exists for them." };
  if (/^[A-Z]{6}$/.test(s)) return { symbol: s.slice(0, 3) + "/" + s.slice(3) };
  if (/^[A-Z]{3}\/[A-Z]{3}$/.test(s)) return { symbol: s };
  if (/^[A-Z0-9.]{1,12}(\/[A-Z]{3,4})?$/.test(s)) return { symbol: s };
  return { error: "Unrecognized instrument." };
}

// ---------- market data (Twelve Data) with a short cache ----------
const cache = new Map();
async function getCandles(symbol, interval) {
  const key = symbol + "|" + interval;
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < 45e3) return hit.candles;

  const url = "https://api.twelvedata.com/time_series?" + new URLSearchParams({
    symbol, interval, outputsize: "200", timezone: "UTC", apikey: API_KEY
  });
  const res = await fetch(url);
  const json = await res.json();
  if (json.status === "error" || !Array.isArray(json.values)) {
    throw new Error(json.message || "Market data provider returned no data.");
  }
  const candles = json.values.map(v => ({
    t: Date.parse(v.datetime.replace(" ", "T") + "Z"),
    o: +v.open, h: +v.high, l: +v.low, c: +v.close
  })).filter(c => Number.isFinite(c.c)).reverse(); // oldest -> newest
  cache.set(key, { at: Date.now(), candles });
  return candles;
}

// ---------- signal history & outcome tracking ----------
let history = [];
try { history = JSON.parse(fs.readFileSync(HISTORY_FILE, "utf8")); } catch (_) {}
function saveHistory() {
  try { fs.writeFileSync(HISTORY_FILE, JSON.stringify(history.slice(-500))); } catch (_) {}
}

async function resolveOutcomes() {
  const now = Date.now();
  for (const sig of history) {
    if (sig.outcome || now < sig.expiresAt + INTERVALS[sig.interval]) continue;
    try {
      const candles = await getCandles(sig.symbol, sig.interval);
      const exit = candles.find(c => c.t >= sig.expiresAt);
      if (!exit) continue;
      sig.exitPrice = exit.o;
      if (exit.o === sig.entryPrice) sig.outcome = "DRAW";
      else sig.outcome = (sig.direction === "BUY") === (exit.o > sig.entryPrice) ? "WIN" : "LOSS";
    } catch (_) { /* try again next time */ }
  }
  saveHistory();
}

function stats() {
  const done = history.filter(h => h.outcome === "WIN" || h.outcome === "LOSS");
  const wins = done.filter(h => h.outcome === "WIN").length;
  return {
    totalSignals: history.length,
    resolved: done.length,
    pending: history.filter(h => !h.outcome).length,
    wins, losses: done.length - wins,
    winRate: done.length ? Math.round((wins / done.length) * 1000) / 10 : null
  };
}

// ---------- routes ----------
app.get("/", (req, res) => res.send("BezelBoy Trading Ultra API"));

app.get("/api/health", (req, res) => {
  res.json({ status: "online", service: "BezelBoy Trading Ultra", marketDataConnected: Boolean(API_KEY) });
});

app.get("/api/signal", async (req, res) => {
  try {
    if (!API_KEY) return res.status(503).json({ error: "Market data key is not configured on the server." });

    const sym = normalizeSymbol(req.query.symbol || req.query.asset);
    if (sym.error) return res.status(422).json({ error: sym.error, direction: "NO DATA" });
    const interval = normalizeInterval(req.query.interval || req.query.timeframe);
    if (!interval) return res.status(422).json({ error: "That timeframe is not supported yet. Use 1, 5, 15, 30 minutes or 1 hour.", direction: "NO DATA" });

    const candles = await getCandles(sym.symbol, interval);
    const last = candles[candles.length - 1];
    const ageMs = Date.now() - last.t;
    if (ageMs > INTERVALS[interval] * 3) {
      return res.status(200).json({
        symbol: sym.symbol, interval, direction: "NO DATA", score: 0,
        error: "Latest candle is stale - the market looks closed. No signal issued.",
        dataTimestamp: new Date(last.t).toISOString()
      });
    }

    const result = analyze(candles);
    if (!result.ok) return res.status(200).json({ symbol: sym.symbol, interval, direction: "NO DATA", score: 0, error: result.error });

    const now = Date.now();
    const expiresAt = now + INTERVALS[interval];
    const payload = {
      symbol: sym.symbol, interval,
      direction: result.direction,
      score: result.score,
      scoreMeaning: "Agreement between analysis methods. Not a win probability.",
      price: result.price,
      entryPrice: result.price,
      expiration: new Date(expiresAt).toISOString(),
      timestamp: new Date(now).toISOString(),
      dataTimestamp: new Date(last.t).toISOString(),
      reasons: result.reasons,
      votes: result.votes,
      indicators: result.indicators,
      stats: stats()
    };

    if ((result.direction === "BUY" || result.direction === "SELL") &&
        !history.some(h => !h.outcome && h.symbol === sym.symbol && h.interval === interval)) {
      history.push({
        id: now, symbol: sym.symbol, interval, direction: result.direction, score: result.score,
        entryPrice: result.price, createdAt: now, expiresAt
      });
      saveHistory();
    }
    res.json(payload);
  } catch (err) {
    res.status(502).json({ error: err.message || "Analysis service error.", direction: "NO DATA" });
  }
});

app.get("/api/history", async (req, res) => {
  if (API_KEY) await resolveOutcomes();
  res.json({ stats: stats(), signals: history.slice(-50).reverse() });
});

app.listen(PORT, "0.0.0.0", () => console.log("BezelBoy Trading Ultra API listening on " + PORT));
