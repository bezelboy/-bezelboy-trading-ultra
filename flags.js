"use strict";
// flags.js - on/off switches for every upgrade. Set FEATURE_<NAME>=off on Render (e.g. FEATURE_GBM=off) to switch one off,
// or UPGRADES=off to switch all of them off (the bot then behaves exactly as it did before the upgrades).
const NAMES = ["GBM", "CALIBRATION", "ORDERFLOW", "DERIVATIVES", "EVENTS", "WALKFORWARD", "MTGUARD", "COSTAWARE"];
const DESCRIPTION = {
  GBM: "Gradient-boosted trees averaged with the logistic model",
  CALIBRATION: "Confidence calibration from real finished results",
  ORDERFLOW: "Order-book and trade-flow reading (crypto)",
  DERIVATIVES: "Funding rate, open interest and liquidations (crypto)",
  EVENTS: "CPI / FOMC / NFP event filter (flags and trims confidence, never skips a call)",
  WALKFORWARD: "Walk-forward validation (adjusts confidence)",
  MTGUARD: "Multiple-testing guard (adjusts edge claims and strategy weights)",
  COSTAWARE: "Outcomes counted after spread and fees"
};
const isOff = v => String(v || "").toLowerCase() === "off";
const on = name => !isOff(process.env.UPGRADES) && !isOff(process.env["FEATURE_" + name]);
const status = () => NAMES.map(n => ({ feature: n, on: on(n), what: DESCRIPTION[n], switch: "FEATURE_" + n + "=off" }));
module.exports = { NAMES, on, status };
