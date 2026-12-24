// scan.js - scans several timeframes (and optionally instruments) with the SAME engine.
// Rules match /api/signal: watch is informational only and never becomes a trade signal.
const { analyze, DEFAULTS } = require("./engine");

// Keep this list aligned with the dashboard and within the market-data plan's rate limits.
const SCAN_FRAMES = ["5min", "15min", "30min", "1h"];

const SCAN_SYMBOLS = [
  "EUR/USD", "GBP/USD", "USD/JPY", "AUD/USD", "USD/CAD",
  "BTC/USD", "ETH/USD", "AAPL", "MSFT"
];

function whyWaiting(res) {
  const ind = res.indicators || {};
  const ax = ind.adx;
  if (ax == null) return "Not enough data to measure the market regime.";
  if (ax >= DEFAULTS.adxTrend) {
    return "Trending (ADX " + ax.toFixed(0) + "), but EMAs, MACD and RSI do not all confirm yet.";
  }
  if (ax <= DEFAULTS.adxRange) {
    const b = ind.bollingerPctB == null ? "?" : ind.bollingerPctB.toFixed(2);
    return "Ranging (ADX " + ax.toFixed(0) + "), but price is not at a band edge with stochastic turning (%B " + b + ").";
  }
  return "In-between market (ADX " + ax.toFixed(0) + "): trend setups need " + DEFAULTS.adxTrend +
    "+, reversion setups need " + DEFAULTS.adxRange + " or less.";
}

// "Close to a setup" is informational only; it never changes the engine's decision.
function watchInfo(res, missedEntry) {
  const ind = res.indicators || {};
  const ax = ind.adx;
  if (missedEntry) return { watch: true, watchReason: "Setup fired but the entry was missed. Wait for the next one." };
  if (ax == null) return { watch: false };
  if (ax >= DEFAULTS.adxTrend) {
    return { watch: true, watchReason: "Trending (ADX " + ax.toFixed(0) + "). Waiting for EMAs, MACD and RSI to agree." };
  }
  if (ax <= DEFAULTS.adxRange && ind.bollingerPctB != null) {
    const b = ind.bollingerPctB;
    if (b <= 0.15) return { watch: true, watchReason: "Ranging, price near the lower band (%B " + b.toFixed(2) + "). Waiting for stochastic to turn up." };
    if (b >= 0.85) return { watch: true, watchReason: "Ranging, price near the upper band (%B " + b.toFixed(2) + "). Waiting for stochastic to turn down." };
  }
  return { watch: false };
}

async function scanOne(deps, symbol) {
  const timeframes = [];

  for (const interval of SCAN_FRAMES) {
    try {
      const candles = await deps.getCandles(symbol, interval);
      if (!Array.isArray(candles) || candles.length < 1) {
        timeframes.push({ interval, direction: "NO DATA", note: "Market-data provider returned no candles." });
        continue;
      }

      // analyze() drops a still-forming candle when interval timestamps are available.
      const last = candles[candles.length - 1];
      const r = analyze(candles, { interval });
      if (!r.ok) {
        timeframes.push({ interval, direction: "NO DATA", note: r.error });
        continue;
      }
      if (r.stale) {
        timeframes.push({ interval, direction: "NO DATA", note: r.reasons[0] });
        continue;
      }

      let direction = r.direction;
      let note = null;
      let missed = false;
      const atrV = r.atrAbs;

      // Match /api/signal's do-not-chase check against the latest available price.
      if ((direction === "BUY" || direction === "SELL") && atrV &&
          Math.abs(last.c - r.price) > DEFAULTS.maxGapAtr * atrV) {
        direction = "NO TRADE";
        missed = true;
        note = "Entry missed: price already moved more than " + DEFAULTS.maxGapAtr +
          " ATR from the signal candle.";
      }

      const isTrade = direction === "BUY" || direction === "SELL";
      const item = {
        interval,
        direction,
        tier: isTrade ? r.tier : null,
        mode: isTrade ? r.mode : null,
        score: r.score,
        scoreMeaning: "Agreement between analysis methods. Not a win probability.",
        adx: r.indicators && r.indicators.adx != null ? +r.indicators.adx.toFixed(1) : null,
        candleTime: r.candleTime,
        dataAgeMinutes: r.dataAgeMinutes,
        note: isTrade ? r.reasons[0] : (note || whyWaiting(r)),
        watch: false,
        watchReason: null,
        entryPrice: null,
        plan: null
      };

      if (!isTrade) Object.assign(item, watchInfo(r, missed));

      if (isTrade && atrV) {
        const sign = direction === "BUY" ? 1 : -1;
        const entryPrice = last.c;
        item.entryPrice = entryPrice;
        item.plan = {
          takeProfit: +(entryPrice + sign * DEFAULTS.tpAtr * atrV).toFixed(6),
          stopLoss: +(entryPrice - sign * DEFAULTS.slAtr * atrV).toFixed(6),
          maxHoldCandles: DEFAULTS.horizon,
          breakevenWinRatePct: +((DEFAULTS.slAtr / (DEFAULTS.slAtr + DEFAULTS.tpAtr)) * 100).toFixed(1)
        };
      }

      timeframes.push(item);
    } catch (e) {
      timeframes.push({
        interval,
        direction: "ERROR",
        note: e && e.message ? e.message : "Scan error."
      });
    }
  }

  return {
    symbol,
    found: timeframes.filter(x => x.direction === "BUY" || x.direction === "SELL").length,
    watching: timeframes.filter(x => x.watch).length,
    timeframes
  };
}

const NOTE = "Same strict rules on every timeframe. 'None right now' is a valid result. " +
  "'Watch' means a setup is possible but not confirmed; it is not a signal. " +
  "This scan does not prove an edge; use /api/research for that.";

// deps: { apiKey, getCandles, normalizeSymbol }
// Usage:
//   /api/scan?symbol=EUR/USD
//   /api/scan?symbols=EUR/USD,GBP/USD
//   /api/scan?symbols=all
function registerScan(app, deps) {
  app.get("/api/scan", async (req, res) => {
    try {
      if (!deps || !deps.apiKey) {
        return res.status(503).json({ error: "Market data key is not configured on the server." });
      }
      if (typeof deps.getCandles !== "function" || typeof deps.normalizeSymbol !== "function") {
        return res.status(500).json({ error: "Scan service dependencies are not configured correctly." });
      }

      const multiRaw = req.query.symbols;
      if (multiRaw) {
        const raw = String(multiRaw).toLowerCase() === "all"
          ? SCAN_SYMBOLS
          : String(multiRaw).split(",").map(s => s.trim()).filter(Boolean).slice(0, 12);

        const symbols = [];
        const invalid = [];
        for (const s of raw) {
          const sym = deps.normalizeSymbol(s);
          if (sym && !sym.error && sym.symbol && !symbols.includes(sym.symbol)) {
            symbols.push(sym.symbol);
          } else {
            invalid.push(s);
          }
        }
        if (!symbols.length) {
          return res.status(422).json({ error: "No valid instruments in the list.", invalidSymbols: invalid });
        }

        const results = [];
        // Sequential requests deliberately reduce pressure on Twelve Data rate limits.
        for (const symbol of symbols) results.push(await scanOne(deps, symbol));

        return res.json({
          scannedAt: new Date().toISOString(),
          instruments: results.length,
          found: results.reduce((n, r) => n + r.found, 0),
          watching: results.reduce((n, r) => n + r.watching, 0),
          invalidSymbols: invalid,
          results,
          note: NOTE
        });
      }

      const sym = deps.normalizeSymbol(req.query.symbol || req.query.asset);
      if (!sym || sym.error || !sym.symbol) {
        return res.status(422).json({ error: (sym && sym.error) || "A valid symbol is required." });
      }

      const one = await scanOne(deps, sym.symbol);
      return res.json({ ...one, shared: require("./kalshi-learn").sharedView(sym.symbol), scannedAt: new Date().toISOString(), note: NOTE });
    } catch (err) {
      return res.status(502).json({ error: err && err.message ? err.message : "Scan error." });
    }
  });
}

module.exports = { registerScan, SCAN_FRAMES, SCAN_SYMBOLS };
