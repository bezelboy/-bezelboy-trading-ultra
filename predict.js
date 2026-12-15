// predict.js - "Will the price be ABOVE or BELOW the current price when the timeframe ends?"
//
// How it works (no fake numbers):
//  1. Pulls real candles (long history + the latest ones) for the pair and timeframe you ask for.
//  2. Builds 13 technical features per closed candle (momentum, EMAs, RSI, MACD, stochastic,
//     Bollinger, ADX, candle shape), all scaled by ATR so they compare across pairs.
//  3. Trains a logistic-regression model on that pair's own history. Label: did the NEXT candle
//     close above this candle's close?
//  4. Scores it honestly: the model is trained on the first 70% of history and tested ONCE on the
//     unseen last 30%. Accuracy comes with a 95% confidence interval.
//  5. Always answers UP or DOWN, but says whether an edge was actually demonstrated on unseen data.
//  6. Logs every prediction and checks it against the real price when the time is up, so the live
//     scoreboard is the final judge.
//
// A short-term direction call is very close to a coin flip on most markets. This file does not
// hide that: if no edge is demonstrated, it says so.

const fs = require("fs");
const path = require("path");

const IV_MS = { "1min": 60e3, "5min": 300e3, "15min": 900e3, "30min": 1800e3, "45min": 2700e3, "1h": 3600e3, "4h": 14400e3 };
const LOG_FILE = path.join(__dirname, "predictions.json");
const MODEL_TTL = 10 * 60e3;

// ---------- indicator series (value at every index, null while warming up) ----------
function emaS(v, p) {
  const out = new Array(v.length).fill(null);
  if (v.length < p) return out;
  const k = 2 / (p + 1);
  let prev = 0;
  for (let i = 0; i < p; i++) prev += v[i];
  prev /= p;
  out[p - 1] = prev;
  for (let i = p; i < v.length; i++) { prev = v[i] * k + prev * (1 - k); out[i] = prev; }
  return out;
}

function rsiS(c, p = 14) {
  const out = new Array(c.length).fill(null);
  if (c.length <= p) return out;
  let g = 0, l = 0;
  for (let i = 1; i <= p; i++) { const d = c[i] - c[i - 1]; if (d >= 0) g += d; else l -= d; }
  g /= p; l /= p;
  out[p] = l === 0 ? 100 : 100 - 100 / (1 + g / l);
  for (let i = p + 1; i < c.length; i++) {
    const d = c[i] - c[i - 1];
    g = (g * (p - 1) + Math.max(d, 0)) / p;
    l = (l * (p - 1) + Math.max(-d, 0)) / p;
    out[i] = l === 0 ? 100 : 100 - 100 / (1 + g / l);
  }
  return out;
}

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

function macdHistS(c) {
  const e12 = emaS(c, 12), e26 = emaS(c, 26);
  const start = 25; // first index where the 26-period EMA exists
  const line = [];
  for (let i = start; i < c.length; i++) line.push(e12[i] - e26[i]);
  const sig = emaS(line, 9);
  const out = new Array(c.length).fill(null);
  for (let j = 0; j < line.length; j++) if (sig[j] != null) out[start + j] = line[j] - sig[j];
  return out;
}

function stochS(cs, p = 14) {
  const out = new Array(cs.length).fill(null);
  for (let i = p - 1; i < cs.length; i++) {
    let hh = -Infinity, ll = Infinity;
    for (let j = i - p + 1; j <= i; j++) { if (cs[j].h > hh) hh = cs[j].h; if (cs[j].l < ll) ll = cs[j].l; }
    out[i] = hh === ll ? 50 : ((cs[i].c - ll) / (hh - ll)) * 100;
  }
  return out;
}

function bbS(c, p = 20) {
  const out = new Array(c.length).fill(null);
  for (let i = p - 1; i < c.length; i++) {
    let m = 0;
    for (let j = i - p + 1; j <= i; j++) m += c[j];
    m /= p;
    let v = 0;
    for (let j = i - p + 1; j <= i; j++) v += (c[j] - m) ** 2;
    const sd = Math.sqrt(v / p);
    out[i] = sd === 0 ? 0.5 : (c[i] - (m - 2 * sd)) / (4 * sd);
  }
  return out;
}

// ---------- features ----------
const FEATURE_NAMES = [
  "1-candle move", "3-candle move", "10-candle move", "EMA9 vs EMA21", "EMA21 vs EMA50",
  "RSI", "MACD histogram", "Stochastic", "Bollinger position", "Trend strength (ADX)",
  "Trend strength x direction", "Last candle body", "Close position in range"
];
const clip = (x, lim = 5) => Math.max(-lim, Math.min(lim, x));

function buildFeatures(cs) {
  const n = cs.length, c = cs.map(x => x.c);
  const e9 = emaS(c, 9), e21 = emaS(c, 21), e50 = emaS(c, 50);
  const r = rsiS(c), m = macdHistS(c), a = atrS(cs), ax = adxS(cs), st = stochS(cs), bb = bbS(c);
  const rows = new Array(n).fill(null);
  for (let i = 60; i < n; i++) {
    const A = a[i];
    if (!A || ax[i] == null || m[i] == null || r[i] == null || e50[i] == null || st[i] == null || bb[i] == null) continue;
    const rng = cs[i].h - cs[i].l;
    const gap = (e9[i] - e21[i]) / A;
    rows[i] = [
      clip((c[i] - c[i - 1]) / A), clip((c[i] - c[i - 3]) / A), clip((c[i] - c[i - 10]) / A),
      clip(gap), clip((e21[i] - e50[i]) / A),
      (r[i] - 50) / 50, clip(m[i] / A), (st[i] - 50) / 50, clip(bb[i] - 0.5, 1.5),
      ax[i] / 50, Math.sign(gap) * ax[i] / 50,
      clip((cs[i].c - cs[i].o) / A), rng > 0 ? (cs[i].c - cs[i].l) / rng - 0.5 : 0
    ];
  }
  return rows;
}

// Training set from CLOSED candles: features at candle i, label = next candle closed higher.
function buildDataset(closed) {
  const rows = buildFeatures(closed);
  const X = [], y = [];
  for (let i = 0; i < closed.length - 1; i++) {
    if (!rows[i] || closed[i + 1].c === closed[i].c) continue;
    X.push(rows[i]);
    y.push(closed[i + 1].c > closed[i].c ? 1 : 0);
  }
  return { X, y, rows };
}

// ---------- logistic regression ----------
function fitLogit(X, y, { iters = 300, lr = 0.3, l2 = 0.02 } = {}) {
  const m = X.length, d = X[0].length;
  const mean = new Array(d).fill(0), std = new Array(d).fill(0);
  for (const x of X) for (let j = 0; j < d; j++) mean[j] += x[j] / m;
  for (const x of X) for (let j = 0; j < d; j++) std[j] += (x[j] - mean[j]) ** 2 / m;
  for (let j = 0; j < d; j++) std[j] = Math.sqrt(std[j]) || 1;
  const Z = X.map(x => x.map((v, j) => (v - mean[j]) / std[j]));
  const w = new Array(d).fill(0);
  let b = 0;
  for (let it = 0; it < iters; it++) {
    const gw = new Array(d).fill(0);
    let gb = 0;
    for (let k = 0; k < m; k++) {
      const z = Z[k];
      let s = b;
      for (let j = 0; j < d; j++) s += w[j] * z[j];
      const e = 1 / (1 + Math.exp(-s)) - y[k];
      for (let j = 0; j < d; j++) gw[j] += e * z[j];
      gb += e;
    }
    for (let j = 0; j < d; j++) w[j] -= lr * (gw[j] / m + l2 * w[j]);
    b -= lr * gb / m;
  }
  return { mean, std, w, b };
}

function probUp(model, x) {
  let s = model.b;
  for (let j = 0; j < x.length; j++) s += model.w[j] * (x[j] - model.mean[j]) / model.std[j];
  return 1 / (1 + Math.exp(-s));
}

// ---------- honest scoring ----------
function wilson(k, n, z = 1.96) {
  if (!n) return [null, null];
  const p = k / n, d = 1 + z * z / n, c = p + z * z / (2 * n);
  const h = z * Math.sqrt(p * (1 - p) / n + z * z / (4 * n * n));
  return [+(((c - h) / d) * 100).toFixed(1), +(((c + h) / d) * 100).toFixed(1)];
}
const pct = (k, n) => (n ? +((k / n) * 100).toFixed(1) : null);

// Train on the first 70%, score once on the unseen last 30% (1 row purged between them).
function evaluate(ds, trainFrac = 0.7) {
  const m = ds.y.length;
  if (m < 400) return { ok: false, error: "Not enough history to test the model (need ~400+ candles)." };
  const split = Math.floor(m * trainFrac);
  const model = fitLogit(ds.X.slice(0, split), ds.y.slice(0, split));
  const trainUp = ds.y.slice(0, split).reduce((a, b) => a + b, 0) / split;
  const majority = trainUp >= 0.5 ? 1 : 0;

  let n = 0, hits = 0, baseHits = 0;
  const bands = [
    { band: "50-55%", lo: 0.5, hi: 0.55, n: 0, hits: 0 },
    { band: "55-60%", lo: 0.55, hi: 0.6, n: 0, hits: 0 },
    { band: "60%+", lo: 0.6, hi: 1.01, n: 0, hits: 0 }
  ];
  let ge55 = { n: 0, hits: 0 };
  for (let k = split + 1; k < m; k++) {
    const p = probUp(model, ds.X[k]);
    const call = p >= 0.5 ? 1 : 0;
    const conf = Math.max(p, 1 - p);
    const hit = call === ds.y[k] ? 1 : 0;
    n++; hits += hit;
    if (majority === ds.y[k]) baseHits++;
    for (const bnd of bands) if (conf >= bnd.lo && conf < bnd.hi) { bnd.n++; bnd.hits += hit; }
    if (conf >= 0.55) { ge55.n++; ge55.hits += hit; }
  }
  const [lo, hi] = wilson(hits, n);
  const [lo55, hi55] = wilson(ge55.hits, ge55.n);
  return {
    ok: true,
    trainSamples: split, unseenSamples: n,
    unseenAccuracyPct: pct(hits, n), ci95: [lo, hi],
    alwaysGuessMajorityPct: pct(baseHits, n),
    edgeDemonstrated: n >= 300 && lo > 50,
    confidentCalls: { minConfidencePct: 55, n: ge55.n, accuracyPct: pct(ge55.hits, ge55.n), ci95: [lo55, hi55], edgeDemonstrated: ge55.n >= 100 && lo55 > 50 },
    byConfidence: bands.map(b => ({ band: b.band, n: b.n, accuracyPct: pct(b.hits, b.n), ci95: wilson(b.hits, b.n) }))
  };
}

function explain(model, x, up) {
  const parts = x.map((v, j) => ({ name: FEATURE_NAMES[j], c: model.w[j] * (v - model.mean[j]) / model.std[j] }));
  return parts.sort((a, b) => Math.abs(b.c) - Math.abs(a.c)).slice(0, 3)
    .map(p => `${p.name} leans ${p.c >= 0 ? "UP" : "DOWN"}${(p.c >= 0) === up ? "" : " (against the call)"}`);
}

function verdictText(ev) {
  if (!ev || !ev.ok) return "No model test available.";
  const base = `${ev.unseenAccuracyPct}% on ${ev.unseenSamples} unseen candles (95% range ${ev.ci95[0]}-${ev.ci95[1]}%)`;
  if (ev.edgeDemonstrated) return `Edge demonstrated on unseen data: ${base}. Still confirm it on the live scoreboard.`;
  if (ev.confidentCalls.edgeDemonstrated) return `Overall no edge (${base}), but the model's more confident calls did beat 50% on unseen data: ${ev.confidentCalls.accuracyPct}% over ${ev.confidentCalls.n} calls. Treat low-confidence calls as coin flips.`;
  return `No demonstrable edge for this pair and timeframe: ${base}. The UP/DOWN call is a lean, not a signal.`;
}

// ---------- prediction log ----------
let log = [];
try { log = JSON.parse(fs.readFileSync(LOG_FILE, "utf8")); } catch (_) {}
function saveLog() { try { fs.writeFileSync(LOG_FILE, JSON.stringify(log.slice(-1000))); } catch (_) {} }

async function resolveDue(deps) {
  const now = Date.now();
  const due = log.filter(p => !p.outcome && now >= p.resolvesAt + 120e3);
  if (!due.length) return;
  const symbols = [...new Set(due.map(p => p.symbol))];
  for (const symbol of symbols) {
    let c;
    try { c = await deps.getCandles(symbol, "1min", 5000, 120e3); } catch (_) { continue; }
    for (const p of due.filter(x => x.symbol === symbol)) {
      if (!c.length || c[0].t > p.resolvesAt) { p.outcome = "VOID"; continue; }  // too old to check
      const ex = c.find(x => x.t >= p.resolvesAt);
      if (!ex) continue;                                                        // not available yet
      if (ex.t - p.resolvesAt > 5 * 60e3) { p.outcome = "VOID"; continue; }     // market was closed
      p.exitPrice = ex.o;
      if (ex.o === p.price) p.outcome = "DRAW";
      else p.outcome = (p.direction === "UP") === (ex.o > p.price) ? "WIN" : "LOSS";
    }
  }
  saveLog();
}

function tally(list) {
  const done = list.filter(p => p.outcome === "WIN" || p.outcome === "LOSS");
  const wins = done.filter(p => p.outcome === "WIN").length;
  const [lo, hi] = wilson(wins, done.length);
  return {
    predictions: list.length, resolved: done.length, wins, losses: done.length - wins,
    pending: list.filter(p => !p.outcome).length,
    hitRatePct: pct(wins, done.length), ci95: [lo, hi]
  };
}

function scoreboard() {
  const out = { overall: tally(log), byTimeframe: {}, confidentCalls: tally(log.filter(p => p.confidence >= 0.55)) };
  for (const iv of Object.keys(IV_MS)) {
    const l = log.filter(p => p.interval === iv);
    if (l.length) out.byTimeframe[iv] = tally(l);
  }
  return out;
}

// ---------- model cache + live prediction ----------
const modelCache = new Map();

async function getSeries(deps, symbol, interval) {
  const hist = await deps.getCandles(symbol, interval, 5000, MODEL_TTL);
  const recent = await deps.getCandles(symbol, interval, 200, 30e3);
  const first = recent.length ? recent[0].t : Infinity;
  return hist.filter(c => c.t < first).concat(recent);
}

function trainFor(closed) {
  const ds = buildDataset(closed);
  if (ds.y.length < 400) return { error: "Not enough history for this pair and timeframe." };
  return { model: fitLogit(ds.X, ds.y), evalResult: evaluate(ds), samples: ds.y.length };
}

async function predictLive(deps, symbol, interval) {
  const ivMs = IV_MS[interval];
  const series = await getSeries(deps, symbol, interval);
  if (series.length < 120) throw new Error("Not enough market data for this pair and timeframe.");
  const now = Date.now();
  const last = series[series.length - 1];
  if (now - last.t > ivMs * 3) {
    return { stale: true, dataTimestamp: new Date(last.t).toISOString() };
  }
  const forming = now < last.t + ivMs;
  const closed = forming ? series.slice(0, -1) : series;

  const key = symbol + "|" + interval;
  let cached = modelCache.get(key);
  if (!cached || now - cached.at > MODEL_TTL) {
    const t = trainFor(closed);
    if (t.error) throw new Error(t.error);
    cached = { at: now, ...t };
    modelCache.set(key, cached);
  }

  const rows = buildFeatures(closed);
  const x = rows[closed.length - 1];
  if (!x) throw new Error("Not enough recent candles to compute indicators.");
  const p = probUp(cached.model, x);
  const up = p >= 0.5;
  const confidence = Math.max(p, 1 - p);
  return {
    stale: false, up, p, confidence, price: last.c, last, closedLast: closed[closed.length - 1],
    reasons: explain(cached.model, x, up), evalResult: cached.evalResult, trainSamples: cached.samples
  };
}

// deps: { apiKey, getCandles, normalizeSymbol, normalizeInterval }
function registerPredict(app, deps) {
  const guard = (req, res) => {
    if (!deps.apiKey) { res.status(503).json({ error: "Market data key is not configured on the server." }); return null; }
    const sym = deps.normalizeSymbol(req.query.symbol || req.query.asset);
    if (sym.error) { res.status(422).json({ error: sym.error }); return null; }
    return sym.symbol;
  };

  // Example: /api/predict?symbol=EUR/USD&interval=5min
  app.get("/api/predict", async (req, res) => {
    try {
      const symbol = guard(req, res); if (!symbol) return;
      const interval = deps.normalizeInterval(req.query.interval || req.query.timeframe);
      if (!interval) return res.status(422).json({ error: "That timeframe is not supported yet. Use 1, 5, 15, 30, 45 minutes, 1 hour or 4 hours." });

      const r = await predictLive(deps, symbol, interval);
      if (r.stale) {
        return res.status(200).json({ symbol, interval, direction: "NO DATA", error: "Latest candle is stale - the market looks closed, so no prediction was made.", dataTimestamp: r.dataTimestamp });
      }

      const now = Date.now();
      const resolvesAt = now + IV_MS[interval];
      const direction = r.up ? "UP" : "DOWN";
      const ev = r.evalResult;
      const confidentOk = ev && ev.ok && ev.confidentCalls.edgeDemonstrated && r.confidence >= 0.55;
      const grade = ev && ev.ok && ev.edgeDemonstrated ? "EDGE DEMONSTRATED"
        : confidentOk ? "CONFIDENT CALL (edge shown on unseen data)" : "LEAN ONLY (no demonstrated edge)";

      // Don't log the same pair/timeframe twice within a minute (keeps the scoreboard honest).
      const recent = log.find(p => p.symbol === symbol && p.interval === interval && now - p.askedAt < 60e3);
      if (!recent) {
        log.push({ id: now, symbol, interval, direction, pUp: +r.p.toFixed(4), confidence: +r.confidence.toFixed(4), grade, price: r.price, askedAt: now, resolvesAt });
        saveLog();
      }

      res.json({
        symbol, interval, direction,
        call: `Price will be ${r.up ? "ABOVE" : "BELOW"} ${r.price} at ${new Date(resolvesAt).toISOString()}`,
        probabilityUpPct: +(r.p * 100).toFixed(1),
        confidencePct: +(r.confidence * 100).toFixed(1),
        grade,
        currentPrice: r.price,
        askedAt: new Date(now).toISOString(),
        resolvesAt: new Date(resolvesAt).toISOString(),
        dataTimestamp: new Date(r.last.t).toISOString(),
        reasons: r.reasons,
        verdict: verdictText(ev),
        modelTest: ev,
        logged: !recent,
        note: "Model trained on this pair's own real history. Probability is the model's estimate, checked on unseen data above. The live scoreboard (/api/predictions) is the final judge."
      });
    } catch (err) {
      res.status(502).json({ error: err.message || "Prediction error." });
    }
  });

  // Live scoreboard: every logged prediction checked against the real price at expiry.
  app.get("/api/predictions", async (req, res) => {
    try {
      if (deps.apiKey) await resolveDue(deps);
      res.json({ scoreboard: scoreboard(), recent: log.slice(-30).reverse(),
        note: "Hit rate needs at least ~100 resolved predictions before it means much. Predictions are stored on the server's disk, which free hosts can wipe on restart." });
    } catch (err) {
      res.status(502).json({ error: err.message || "Scoreboard error." });
    }
  });

  // Which timeframe (if any) has a demonstrable edge for a pair?
  // Examples: /api/predict-research?symbol=EUR/USD&interval=15min   or   &interval=all
  app.get("/api/predict-research", async (req, res) => {
    try {
      const symbol = guard(req, res); if (!symbol) return;
      const raw = String(req.query.interval || req.query.timeframe || "15min").toLowerCase();
      const list = raw === "all" ? ["1min", "5min", "15min", "30min", "1h", "4h"] : [deps.normalizeInterval(raw)];
      if (list.some(x => !x)) return res.status(422).json({ error: "That timeframe is not supported yet." });
      const results = [];
      for (const interval of list) {
        try {
          const hist = await deps.getCandles(symbol, interval, 5000, MODEL_TTL);
          const ev = evaluate(buildDataset(hist.slice(0, -1)));
          results.push({ interval, ...ev, verdict: verdictText(ev) });
        } catch (e) { results.push({ interval, ok: false, error: e.message || "Research error." }); }
      }
      res.json({
        symbol,
        summary: results.map(r => ({ interval: r.interval, unseenSamples: r.unseenSamples ?? null, unseenAccuracyPct: r.unseenAccuracyPct ?? null, ci95: r.ci95 ?? null, edgeDemonstrated: Boolean(r.edgeDemonstrated), verdict: r.verdict || r.error })),
        results,
        warning: "If you test many pairs and timeframes, a few will look good by pure luck. Treat a result as real only if it also holds on the live scoreboard."
      });
    } catch (err) {
      res.status(502).json({ error: err.message || "Research error." });
    }
  });
}

module.exports = { registerPredict, buildFeatures, buildDataset, fitLogit, probUp, evaluate, wilson, FEATURE_NAMES };
