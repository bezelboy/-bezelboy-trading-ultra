const express = require("express");
const cors = require("cors");
const fs = require("fs");
const path = require("path");
const { analyze, backtest, research, DEFAULTS } = require("./engine");
const { registerScan } = require("./scan");
const { registerPredict } = require("./predict");
const { registerLearner } = require("./learner");

const app = express();
app.use(cors());
app.use(express.json());

const PORT = process.env.PORT || 3000;
const API_KEY = process.env.TWELVE_DATA_API_KEY;

// Where saved data lives. On Render, point DATA_DIR at a persistent disk (e.g. /var/data) so
// history and learning survive restarts and redeploys. Without it, files go next to this
// script, which Render's free plan wipes on every restart.
const DATA_DIR = process.env.DATA_DIR || __dirname;
try { fs.mkdirSync(DATA_DIR, { recursive: true }); } catch (_) {}
process.env.DATA_DIR = DATA_DIR; // learner.js reads this too
const HISTORY_FILE = path.join(DATA_DIR, "history.json");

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

// Typical retail spread in PRICE units, used so backtests pay a realistic cost.
// Override any time with &spread=0.00015 on /api/backtest or /api/research.
function defaultSpread(symbol) {
  if (/^[A-Z]{3}\/JPY$/.test(symbol)) return 0.012;   // ~1.2 pips on JPY pairs
  if (/^[A-Z]{3}\/[A-Z]{3}$/.test(symbol)) return 0.00012; // ~1.2 pips on other forex pairs
  return 0; // stocks/crypto/etc: unknown, pass &spread= yourself
}

function num(v, def, lo, hi) {
  const n = Number(v);
  return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : def;
}

// ---------- market data (Twelve Data) with a short cache ----------
const cache = new Map();
async function getCandles(symbol, interval, size = 200, ttlMs = 45e3) {
  const key = symbol + "|" + interval + "|" + size;
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < ttlMs) return hit.candles;
  // Drop expired entries so memory doesn't grow as more pairs/timeframes get requested.
  for (const [k, v] of cache) if (Date.now() - v.at > v.ttl) cache.delete(k);

  const url = "https://api.twelvedata.com/time_series?" + new URLSearchParams({
    symbol, interval, outputsize: String(size), timezone: "UTC", apikey: API_KEY
  });
  const res = await fetch(url);
  const json = await res.json();
  if (json.status === "error" || !Array.isArray(json.values)) {
    throw new Error(json.message || "Market data provider returned no data.");
  }
  const candles = json.values.map(v => ({
    t: Date.parse(v.datetime.replace(" ", "T") + "Z"),
    o: +v.open, h: +v.high, l: +v.low, c: +v.close, v: Number(v.volume) || 0
  })).filter(c => Number.isFinite(c.c)).reverse(); // oldest -> newest
  cache.set(key, { at: Date.now(), ttl: ttlMs, candles });
  return candles;
}

// ---------- signal history & outcome tracking ----------
let history = [];
try { history = JSON.parse(fs.readFileSync(HISTORY_FILE, "utf8")); } catch (_) {}

// Optional permanent copy in Upstash Redis (same two settings learner.js uses), so signal history
// also survives Render restarts on the free plan. Does nothing if the settings aren't there.
const UP_URL = process.env.UPSTASH_REDIS_REST_URL, UP_TOKEN = process.env.UPSTASH_REDIS_REST_TOKEN;
const UP_KEY = "bezelboy_signal_history";
let remoteReady = !(UP_URL && UP_TOKEN), historyTimer = null;
(async () => {
  if (remoteReady) return;
  try {
    const r = await fetch(`${UP_URL}/get/${UP_KEY}`, { headers: { Authorization: `Bearer ${UP_TOKEN}` } });
    const j = await r.json();
    if (j && typeof j.result === "string") {
      const arr = JSON.parse(j.result);
      if (Array.isArray(arr) && arr.length >= history.length) history = arr;
    }
  } catch (_) {}
  remoteReady = true; // only start saving once the old copy has been loaded, so it can't be overwritten
})();
function pushRemoteHistory() {
  if (!UP_URL || !UP_TOKEN || !remoteReady) return;
  clearTimeout(historyTimer);
  historyTimer = setTimeout(async () => {
    try { await fetch(`${UP_URL}/set/${UP_KEY}`, { method: "POST", headers: { Authorization: `Bearer ${UP_TOKEN}` }, body: JSON.stringify(history.slice(-500)) }); } catch (_) {}
  }, 2000);
}

function saveHistory() {
  pushRemoteHistory();
  try {
    // Write to a temp file then rename, so a restart mid-write can't leave a corrupt file.
    fs.writeFileSync(HISTORY_FILE + ".tmp", JSON.stringify(history.slice(-500)));
    fs.renameSync(HISTORY_FILE + ".tmp", HISTORY_FILE);
  } catch (_) {}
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

function summarize(list) {
  const done = list.filter(h => h.outcome === "WIN" || h.outcome === "LOSS");
  const wins = done.filter(h => h.outcome === "WIN").length;
  return {
    totalSignals: list.length,
    resolved: done.length,
    pending: list.filter(h => !h.outcome).length,
    wins, losses: done.length - wins,
    winRate: done.length ? Math.round((wins / done.length) * 1000) / 10 : null
  };
}

function stats() {
  return {
    ...summarize(history),
    byTier: {
      strong: summarize(history.filter(h => h.tier === "STRONG")),
      weak: summarize(history.filter(h => h.tier === "WEAK"))
    }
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
    if (!interval) return res.status(422).json({ error: "That timeframe is not supported yet. Use 1, 5, 15, 30, 45 minutes, 1 hour or 4 hours.", direction: "NO DATA" });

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

    // The engine analyzes CLOSED candles only and drops the still-forming one.
    const result = analyze(candles, { interval });
    if (!result.ok) return res.status(200).json({ symbol: sym.symbol, interval, direction: "NO DATA", score: 0, error: result.error });
    if (result.stale) {
      return res.status(200).json({
        symbol: sym.symbol, interval, direction: "NO DATA", score: 0,
        error: result.reasons[0],
        dataTimestamp: new Date(last.t).toISOString()
      });
    }

    // Entry is the latest traded price (the forming candle), not the older closed-candle close.
    const livePrice = last.c;
    const now = Date.now();
    const expiresAt = now + INTERVALS[interval];

    // "On time" check: if price already ran away from the signal candle's close, the entry is
    // gone. Skip rather than chase (the backtest skips these too).
    let direction = result.direction, tier = result.tier;
    const reasons = result.reasons.slice();
    const atrV = result.atrAbs;
    if ((direction === "BUY" || direction === "SELL") && atrV &&
        Math.abs(livePrice - result.price) > DEFAULTS.maxGapAtr * atrV) {
      direction = "NO TRADE";
      tier = null;
      reasons.unshift("Entry missed: price has already moved more than " + DEFAULTS.maxGapAtr + " ATR from the signal candle. Waiting for the next setup instead of chasing.");
    }

    // Entry plan measured from the live price.
    let plan = null;
    if ((direction === "BUY" || direction === "SELL") && atrV) {
      const sign = direction === "BUY" ? 1 : -1;
      plan = {
        takeProfit: +(livePrice + sign * DEFAULTS.tpAtr * atrV).toFixed(6),
        stopLoss: +(livePrice - sign * DEFAULTS.slAtr * atrV).toFixed(6),
        maxHoldCandles: DEFAULTS.horizon,
        breakevenWinRatePct: +((DEFAULTS.slAtr / (DEFAULTS.slAtr + DEFAULTS.tpAtr)) * 100).toFixed(1),
        enterBefore: new Date(now + INTERVALS[interval]).toISOString()
      };
    }

    const payload = {
      symbol: sym.symbol, interval,
      direction, tier,
      mode: direction === "NO TRADE" ? null : result.mode,
      score: result.score,
      scoreMeaning: "Agreement between analysis methods. Not a win probability.",
      price: livePrice,
      entryPrice: livePrice,
      signalCandleClose: result.price,
      plan,
      expiration: new Date(expiresAt).toISOString(),
      timestamp: new Date(now).toISOString(),
      dataTimestamp: new Date(last.t).toISOString(),
      analyzedCandleTime: new Date(result.candleTime).toISOString(),
      dataAgeMinutes: result.dataAgeMinutes,
      reasons,
      votes: result.votes,
      indicators: result.indicators,
      stats: stats()
    };

    if ((direction === "BUY" || direction === "SELL") &&
        !history.some(h => !h.outcome && h.symbol === sym.symbol && h.interval === interval)) {
      history.push({
        id: now, symbol: sym.symbol, interval, direction, tier, score: result.score,
        entryPrice: livePrice, createdAt: now, expiresAt
      });
      saveHistory();
    }
    res.json(payload);
  } catch (err) {
    res.status(502).json({ error: err.message || "Analysis service error.", direction: "NO DATA" });
  }
});

// Scans several timeframes with the same strict rules (see scan.js). Example:
//   /api/scan?symbol=EUR/USD
registerScan(app, { apiKey: API_KEY, getCandles, normalizeSymbol });

// Learning layer (see learner.js). Registered BEFORE registerPredict on purpose: it takes over
// /api/predict and /api/predictions (same response fields, plus strategies and learning info)
// and adds /api/learning. Example: /api/learning?symbol=EUR/USD&interval=5min
registerLearner(app, { apiKey: API_KEY, getCandles, normalizeSymbol, normalizeInterval });

// Predicts whether price will be ABOVE or BELOW the current price when the timeframe ends,
// scores the model on unseen data, and keeps a live scoreboard (see predict.js). Example:
//   /api/predict?symbol=EUR/USD&interval=5min
registerPredict(app, { apiKey: API_KEY, getCandles, normalizeSymbol, normalizeInterval });

// Replays the engine's rules over real historical candles from Twelve Data.
// Example: /api/backtest?symbol=EUR/USD&interval=15min
// Optional: &horizon=8 &tp=1 &sl=1.5 (ATR multiples) &spread=0.00012 (price units)
app.get("/api/backtest", async (req, res) => {
  try {
    if (!API_KEY) return res.status(503).json({ error: "Market data key is not configured on the server." });

    const sym = normalizeSymbol(req.query.symbol || req.query.asset);
    if (sym.error) return res.status(422).json({ error: sym.error });
    const interval = normalizeInterval(req.query.interval || req.query.timeframe);
    if (!interval) return res.status(422).json({ error: "That timeframe is not supported yet." });

    const horizon = Math.round(num(req.query.horizon, DEFAULTS.horizon, 1, 50));
    const tpAtr = num(req.query.tp, DEFAULTS.tpAtr, 0.25, 10);
    const slAtr = num(req.query.sl, DEFAULTS.slAtr, 0.25, 10);
    const spread = num(req.query.spread, defaultSpread(sym.symbol), 0, 1);

    // Long history, cached for 10 minutes so repeat runs don't use up data credits.
    const all = await getCandles(sym.symbol, interval, 5000, 10 * 60e3);
    // Drop the newest candle in case it is still forming.
    const candles = all.slice(0, -1);

    const result = backtest(candles, { horizon, tpAtr, slAtr, spread });
    if (!result.ok) return res.status(200).json(result);

    res.json({
      symbol: sym.symbol, interval,
      from: new Date(candles[0].t).toISOString(),
      to: new Date(candles[candles.length - 1].t).toISOString(),
      ...result
    });
  } catch (err) {
    res.status(502).json({ error: err.message || "Backtest error." });
  }
});

// Walk-forward test: settings are chosen on the first 60% of history and scored on the unseen 40%,
// with spread paid and a random-entry baseline for comparison.
// Examples:
//   /api/research?symbol=EUR/USD&interval=15min
//   /api/research?symbol=EUR/USD&interval=all      (runs every supported timeframe, one after another)
// Optional: &spread=0.00012
app.get("/api/research", async (req, res) => {
  try {
    if (!API_KEY) return res.status(503).json({ error: "Market data key is not configured on the server." });

    const sym = normalizeSymbol(req.query.symbol || req.query.asset);
    if (sym.error) return res.status(422).json({ error: sym.error });
    const spread = num(req.query.spread, defaultSpread(sym.symbol), 0, 1);

    const rawInterval = String(req.query.interval || req.query.timeframe || "15min").toLowerCase();
    const list = rawInterval === "all"
      ? ["1min", "5min", "15min", "30min", "1h", "4h"]
      : [normalizeInterval(rawInterval)];
    if (list.some(x => !x)) return res.status(422).json({ error: "That timeframe is not supported yet." });

    const results = [];
    for (const interval of list) {
      try {
        const all = await getCandles(sym.symbol, interval, 5000, 10 * 60e3);
        const candles = all.slice(0, -1); // drop a possibly still-forming candle
        const r = research(candles, { spread });
        results.push({
          interval,
          from: candles.length ? new Date(candles[0].t).toISOString() : null,
          to: candles.length ? new Date(candles[candles.length - 1].t).toISOString() : null,
          ...r
        });
      } catch (e) {
        results.push({ interval, ok: false, error: e.message || "Research error." });
      }
    }

    res.json({
      symbol: sym.symbol, spreadUsed: spread,
      targetWinRatePct: 70,
      summary: results.map(r => ({
        interval: r.interval,
        unseenTrades: r.test ? r.test.trades : null,
        unseenWinRatePct: r.test ? r.test.winRatePct : null,
        unseenAvgR: r.test ? r.test.avgR : null,
        breakevenWinRatePct: r.breakevenWinRatePct ?? null,
        edgeSurvived: Boolean(r.edgeSurvived),
        meets70: Boolean(r.meetsTarget),
        verdict: r.verdict || r.error || null
      })),
      results
    });
  } catch (err) {
    res.status(502).json({ error: err.message || "Research error." });
  }
});

app.get("/api/history", async (req, res) => {
  if (API_KEY) await resolveOutcomes();
  res.json({ stats: stats(), signals: history.slice(-50).reverse() });
});

app.listen(PORT, "0.0.0.0", () => console.log("BezelBoy Trading Ultra API listening on " + PORT));