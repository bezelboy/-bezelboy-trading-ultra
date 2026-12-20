"use strict";
// upgrades-api.js - read-only endpoints for the upgrades. Nothing here changes a prediction.
//   /api/upgrades                              which upgrades are on, what each does, and the A/B scoreboard
//   /api/events                                upcoming CPI / FOMC / NFP dates the event filter is using, and where they came from
//   /api/orderflow?symbol=BTC/USD&interval=5min        live order-book and trade-flow reading (crypto)
//   /api/derivatives?symbol=BTC/USD&interval=5min      live funding rate, open interest, liquidations (crypto)
//   /api/calibration?symbol=BTC/USD&interval=5min      the confidence calibration curve and the evidence behind it
const flags = require("./flags");
const events = require("./events");
const orderflow = require("./orderflow");
const derivatives = require("./derivatives");
const calibration = require("./calibration");
const outcomes = require("./outcomes");
const ab = require("./ab");
const upgrades = require("./upgrades");

const IV_MS = { "1min": 60e3, "5min": 300e3, "15min": 900e3, "30min": 1800e3, "45min": 2700e3, "1h": 3600e3, "4h": 14400e3 };

function register(app, deps, ctx) {
  const parse = (req, res) => {
    const symbol = ctx.guard(req, res); if (!symbol) return null;
    const interval = deps.normalizeInterval(req.query.interval || req.query.timeframe || "5min");
    if (!interval) { res.status(422).json({ error: "That timeframe is not supported yet." }); return null; }
    return { symbol, interval };
  };

  app.get("/api/upgrades", (req, res) => {
    const log = ctx.getLog();
    res.json({
      features: flags.status(),
      howToSwitch: "On Render, add an environment variable such as FEATURE_GBM=off (or UPGRADES=off for all of them), then redeploy. Switched-off features behave exactly as before the upgrades.",
      abTest: ab.report(log),
      costAware: outcomes.summary(log),
      note: "Each upgrade is judged on real finished predictions. 'HELPED' needs about 100 results and a difference bigger than chance. 55-60% sustained would already be exceptional; most markets are close to a coin flip."
    });
  });

  app.get("/api/events", async (req, res) => {
    try {
      const now = Date.now(), data = await events.load(fetch, now);
      const upcoming = data.events.filter(e => e.at >= now - 6 * 3600e3).slice(0, 12).map(e => ({ name: e.name, at: new Date(e.at).toISOString(), inHours: +((e.at - now) / 3600e3).toFixed(1) }));
      res.json({
        checkedAt: new Date(now).toISOString(), sources: data.sources, lastFetched: data.fetchedAt ? new Date(data.fetchedAt).toISOString() : null,
        overridesFromEventsJson: data.overrides, knownEvents: data.events.length, upcoming,
        note: data.events.length ? "Dates come from the Fed's FOMC calendar and the BLS release schedules. Edit events.json to correct or add a date; it wins over the fetched one." : "No dates could be read, so the event filter flags nothing. Add dates to events.json as [{\"name\":\"CPI\",\"at\":\"2027-01-13T13:30:00Z\"}]."
      });
    } catch (e) { res.status(502).json({ error: e.message || "Events error." }); }
  });

  app.get("/api/orderflow", async (req, res) => {
    try {
      const q = parse(req, res); if (!q) return;
      const r = await orderflow.read(q.symbol, IV_MS[q.interval]);
      res.json(Object.assign({ symbol: q.symbol, interval: q.interval, enabled: flags.on("ORDERFLOW") }, r));
    } catch (e) { res.status(502).json({ error: e.message || "Order flow error." }); }
  });

  app.get("/api/derivatives", async (req, res) => {
    try {
      const q = parse(req, res); if (!q) return;
      const r = await derivatives.read(q.symbol, IV_MS[q.interval]);
      const { _funding8h, ...rest } = r;
      res.json(Object.assign({ symbol: q.symbol, interval: q.interval, enabled: flags.on("DERIVATIVES") }, rest));
    } catch (e) { res.status(502).json({ error: e.message || "Derivatives error." }); }
  });

  app.get("/api/calibration", (req, res) => {
    try {
      const q = parse(req, res); if (!q) return;
      const cached = ctx.modelCache.get(q.symbol + "|" + q.interval) || null;
      res.json({
        symbol: q.symbol, interval: q.interval, enabled: flags.on("CALIBRATION"),
        calibration: calibration.describe(upgrades.calibratorFor(ctx.getLog(), q.symbol, q.interval, cached)),
        note: cached ? "Built from this market's finished live predictions, other markets' live predictions (small weight) and held-out test calls." : "No model trained for this market yet in this server session; tap Predict once first."
      });
    } catch (e) { res.status(502).json({ error: e.message || "Calibration error." }); }
  });
}
module.exports = { register };
