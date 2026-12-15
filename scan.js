// scan.js - checks several timeframes with the SAME engine rules as /api/signal.
// No thresholds are loosened here, so a BUY/SELL from the scan is as strict as a single check.
const { analyze, DEFAULTS } = require("./engine");

// Edit this list to change which timeframes are scanned (keep it short: free data plans are rate limited).
const SCAN_FRAMES = ["5min", "15min", "30min", "1h"];

// Plain-English reason for waiting, based on what the engine actually measured.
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

// deps: { apiKey, getCandles, normalizeSymbol }
function registerScan(app, deps) {
  app.get("/api/scan", async (req, res) => {
    try {
      if (!deps.apiKey) return res.status(503).json({ error: "Market data key is not configured on the server." });
      const sym = deps.normalizeSymbol(req.query.symbol || req.query.asset);
      if (sym.error) return res.status(422).json({ error: sym.error });

      const timeframes = [];
      for (const interval of SCAN_FRAMES) {
        try {
          const candles = await deps.getCandles(sym.symbol, interval);
          const last = candles[candles.length - 1];
          const r = analyze(candles, { interval });
          if (!r.ok) { timeframes.push({ interval, direction: "NO DATA", note: r.error }); continue; }
          if (r.stale) { timeframes.push({ interval, direction: "NO DATA", note: r.reasons[0] }); continue; }

          let direction = r.direction;
          let note = null;
          const atrV = r.atrAbs;
          // Same "do not chase" rule as /api/signal.
          if ((direction === "BUY" || direction === "SELL") && atrV &&
              Math.abs(last.c - r.price) > DEFAULTS.maxGapAtr * atrV) {
            direction = "NO TRADE";
            note = "Entry missed: price already moved more than " + DEFAULTS.maxGapAtr + " ATR from the signal candle.";
          }

          const isTrade = direction === "BUY" || direction === "SELL";
          const item = {
            interval, direction,
            tier: isTrade ? r.tier : null,
            mode: isTrade ? r.mode : null,
            adx: r.indicators && r.indicators.adx != null ? +r.indicators.adx.toFixed(1) : null,
            note: isTrade ? r.reasons[0] : (note || whyWaiting(r)),
            plan: null
          };
          if (isTrade && atrV) {
            const sign = direction === "BUY" ? 1 : -1;
            const p = last.c;
            item.entryPrice = p;
            item.plan = {
              takeProfit: +(p + sign * DEFAULTS.tpAtr * atrV).toFixed(6),
              stopLoss: +(p - sign * DEFAULTS.slAtr * atrV).toFixed(6),
              maxHoldCandles: DEFAULTS.horizon,
              breakevenWinRatePct: +((DEFAULTS.slAtr / (DEFAULTS.slAtr + DEFAULTS.tpAtr)) * 100).toFixed(1)
            };
          }
          timeframes.push(item);
        } catch (e) {
          timeframes.push({ interval, direction: "ERROR", note: e.message || "Scan error." });
        }
      }

      const found = timeframes.filter(x => x.direction === "BUY" || x.direction === "SELL").length;
      res.json({
        symbol: sym.symbol,
        scannedAt: new Date().toISOString(),
        found,
        timeframes,
        note: "Same strict rules on every timeframe. 'None right now' is a valid result. This scan does not prove an edge; use /api/research for that."
      });
    } catch (err) {
      res.status(502).json({ error: err.message || "Scan error." });
    }
  });
}

module.exports = { registerScan, SCAN_FRAMES };
