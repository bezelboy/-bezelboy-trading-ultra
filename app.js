const API_BASE = "https://bezelboy-trading-ultra.onrender.com";

const tg = window.Telegram?.WebApp;
if (tg) {
  tg.ready();
  tg.expand();
  try { tg.setHeaderColor("#0c0d14"); tg.setBackgroundColor("#0c0d14"); } catch (_) {}
}

const analyzeButton = document.getElementById("analyze");
const scanButton = document.getElementById("scan");
const result = document.getElementById("result");
const scanResult = document.getElementById("scanResult");

function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, c => ({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]));
}

// ---- Engine status banner -------------------------------------------------
function findBanner() {
  const byId = document.getElementById("connection");
  if (byId) return byId;
  return Array.from(document.querySelectorAll("body *")).find(
    el => el.children.length === 0 && /signal engine/i.test(el.textContent || "")
  ) || null;
}

function setBanner(text) {
  const el = findBanner();
  if (el) el.textContent = text;
}

async function checkEngine(attempt = 1) {
  setBanner(attempt === 1
    ? "Dashboard loaded · connecting to signal engine…"
    : "Dashboard loaded · server waking up, retrying…");
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 70000);
  try {
    const response = await fetch(API_BASE + "/api/health", { signal: controller.signal });
    const data = await response.json();
    if (!response.ok) throw new Error("bad response");
    setBanner(data.marketDataConnected
      ? "Dashboard loaded · signal engine connected"
      : "Signal engine online · market data not connected");
  } catch (_) {
    if (attempt < 2) { checkEngine(attempt + 1); }
    else { setBanner("Dashboard loaded · signal engine not reachable (tap Analyze to retry)"); }
  } finally {
    clearTimeout(timer);
  }
}
checkEngine();

// ---- API helper -----------------------------------------------------------
async function callApi(path, button, idleText, busyText) {
  button.disabled = true;
  button.textContent = busyText;
  const hint = setTimeout(() => { button.textContent = "Server waking up, can take up to a minute…"; }, 8000);
  try {
    const response = await fetch(API_BASE + path);
    const data = await response.json();
    if (!response.ok) throw new Error(data.error || "Analysis service unavailable");
    return data;
  } finally {
    clearTimeout(hint);
    button.disabled = false;
    button.textContent = idleText;
  }
}

function planHtml(p) {
  if (!p) return "";
  const until = p.enterBefore ? `<br>Enter before: ${escapeHtml(new Date(p.enterBefore).toLocaleTimeString())}` : "";
  return `<p>Take profit: ${escapeHtml(p.takeProfit)}<br>Stop loss: ${escapeHtml(p.stopLoss)}<br>Max hold: ${escapeHtml(p.maxHoldCandles)} candles${until}<br>Break-even win rate: ${escapeHtml(p.breakevenWinRatePct)}%</p>`;
}

// ---- Analyze one timeframe ------------------------------------------------
if (analyzeButton) analyzeButton.addEventListener("click", async () => {
  const symbol = document.getElementById("asset").value;
  const interval = document.getElementById("interval").value;
  try {
    const d = await callApi(
      `/api/signal?symbol=${encodeURIComponent(symbol)}&interval=${encodeURIComponent(interval)}`,
      analyzeButton, "Analyze market", "Checking real market data…"
    );
    const reasons = (d.reasons || []).map(x => `<li>${escapeHtml(x)}</li>`).join("");
    result.innerHTML = `
      <div class="direction">${escapeHtml(d.direction)}${d.tier ? " · " + escapeHtml(d.tier) : ""}</div>
      <strong>${escapeHtml(d.symbol || symbol)} · ${escapeHtml(d.interval || interval)}</strong>
      <p>Price: ${escapeHtml(d.price ?? "unavailable")}<br>Candle time: ${escapeHtml(d.dataTimestamp || "unavailable")}</p>
      ${d.error ? `<p>${escapeHtml(d.error)}</p>` : ""}
      ${reasons ? `<ul class="why">${reasons}</ul>` : ""}
      ${planHtml(d.plan)}
      <p>Indicator agreement ${escapeHtml(d.score ?? 0)}%. This is not a win probability. Paper-test first.</p>`;
  } catch (error) {
    result.innerHTML = `<strong>NO DATA / NO SIGNAL</strong><p>${escapeHtml(error.message)}</p>`;
  }
});

// ---- Scan all timeframes --------------------------------------------------
function tfRows(timeframes) {
  return timeframes.map(t => {
    const isTrade = t.direction === "BUY" || t.direction === "SELL";
    const label = isTrade ? `${t.direction}${t.tier ? " · " + t.tier : ""}${t.mode ? " · " + t.mode : ""}`
      : (t.watch ? "WATCH ONLY" : t.direction);
    const why = t.watch && t.watchReason ? t.watchReason : (t.note || "");
    return `<div class="tf ${isTrade ? "hit" : ""}">
      <div class="tfhead"><b>${escapeHtml(t.interval)}</b><span>${escapeHtml(label)}</span></div>
      <small>${escapeHtml(why)}</small>
      ${planHtml(t.plan)}
    </div>`;
  }).join("");
}

if (scanButton) scanButton.addEventListener("click", async () => {
  const symbol = document.getElementById("asset").value;
  try {
    const d = await callApi(
      `/api/scan?symbol=${encodeURIComponent(symbol)}`,
      scanButton, "Scan all timeframes", "Scanning 5m, 15m, 30m, 1h…"
    );
    const headline = d.found > 0
      ? `${d.found} of ${d.timeframes.length} timeframes have a valid setup`
      : "No timeframe has a valid setup right now";
    scanResult.innerHTML = `<strong>${escapeHtml(headline)}</strong>${tfRows(d.timeframes)}<p>${escapeHtml(d.note || "")}</p>`;
  } catch (error) {
    scanResult.innerHTML = `<strong>SCAN FAILED</strong><p>${escapeHtml(error.message)}</p>`;
  }
});

// ---- Scan every instrument ------------------------------------------------
// Button and result box are created here, so index.html needs no changes.
let scanAllButton = document.getElementById("scanAll");
let scanAllResult = document.getElementById("scanAllResult");
if (!scanAllButton && scanResult) {
  scanAllButton = document.createElement("button");
  scanAllButton.id = "scanAll";
  scanAllButton.className = "primary";
  scanAllButton.textContent = "Scan all instruments";
  scanAllResult = document.createElement("div");
  scanAllResult.id = "scanAllResult";
  scanAllResult.className = "result";
  scanAllResult.setAttribute("aria-live", "polite");
  scanAllResult.innerHTML = `<strong>No full scan yet</strong><p>Checks every instrument in the list on 5m, 15m, 30m and 1h, one at a time, with the same strict rules. It can take a few minutes.</p>`;
  scanResult.after(scanAllButton, scanAllResult);
}

const sleep = ms => new Promise(r => setTimeout(r, ms));

if (scanAllButton) scanAllButton.addEventListener("click", async () => {
  const symbols = Array.from(document.querySelectorAll("#asset option")).map(o => o.value);
  const found = [], watching = [], quiet = [], failed = [];
  scanAllButton.disabled = true;
  try {
    for (let i = 0; i < symbols.length; i++) {
      const sym = symbols[i];
      scanAllButton.textContent = `Scanning ${sym} (${i + 1}/${symbols.length})…`;
      let d = null;
      for (let attempt = 0; attempt < 2 && !d; attempt++) {
        try {
          const response = await fetch(API_BASE + "/api/scan?symbol=" + encodeURIComponent(sym));
          const data = await response.json();
          if (!response.ok) throw new Error(data.error || "Scan failed");
          // Provider rate limit shows up as ERROR rows: wait a minute and retry once.
          if (data.timeframes.some(t => t.direction === "ERROR") && attempt === 0) {
            scanAllButton.textContent = `Rate limit, waiting 60s (${sym})…`;
            await sleep(62000);
            scanAllButton.textContent = `Scanning ${sym} (${i + 1}/${symbols.length})…`;
            continue;
          }
          d = data;
        } catch (e) {
          if (attempt === 1) failed.push(`${sym}: ${e.message}`);
          else await sleep(3000);
        }
      }
      if (!d) continue;
      if (d.found > 0) found.push(d);
      else if (d.watching > 0) watching.push(d);
      else quiet.push(sym);
      // Show progress as it comes in.
      renderScanAll(found, watching, quiet, failed, i + 1, symbols.length);
    }
    renderScanAll(found, watching, quiet, failed, symbols.length, symbols.length);
  } finally {
    scanAllButton.disabled = false;
    scanAllButton.textContent = "Scan all instruments";
  }
});

function renderScanAll(found, watching, quiet, failed, done, total) {
  const section = (title, list, onlyHits) => list.length
    ? `<h4>${escapeHtml(title)}</h4>` + list.map(d =>
        `<div><b>${escapeHtml(d.symbol)}</b>${tfRows(d.timeframes.filter(t => onlyHits
          ? (t.direction === "BUY" || t.direction === "SELL") : t.watch))}</div>`).join("")
    : "";
  const head = found.length
    ? `${found.length} instrument${found.length > 1 ? "s" : ""} with a valid setup`
    : "No instrument has a valid setup so far";
  scanAllResult.innerHTML = `<strong>${escapeHtml(head)}</strong>
    <p>Checked ${done} of ${total}.</p>
    ${section("Valid setups", found, true)}
    ${section("Watch only (not signals)", watching, false)}
    ${quiet.length ? `<p>Nothing close: ${escapeHtml(quiet.join(", "))}</p>` : ""}
    ${failed.length ? `<p>Could not scan: ${escapeHtml(failed.join("; "))}</p>` : ""}
    <p>Same strict rules everywhere. Watch only means a setup is possible, not confirmed. Paper-test first.</p>`;
}

// ---- Predict: ABOVE or BELOW the current price when the timeframe ends ---------
// Button, result box and scoreboard are created here, so index.html needs no changes.
let predictButton = document.getElementById("predict");
let predictResult = document.getElementById("predictResult");
let predictBoard = document.getElementById("predictBoard");
let predictTarget = document.getElementById("predictTarget");
if (!predictButton && result) {
  predictButton = document.createElement("button");
  predictButton.id = "predict";
  predictButton.className = "primary";
  predictButton.textContent = "Predict price direction";
  predictResult = document.createElement("div");
  predictResult.id = "predictResult";
  predictResult.className = "result";
  predictResult.setAttribute("aria-live", "polite");
  predictResult.innerHTML = `<strong>No prediction yet</strong><p>Pick an instrument and timeframe, then tap Predict. It says whether price will be above or below the current price when that timeframe ends, and shows how the model scored on real unseen data.</p>`;
  predictBoard = document.createElement("div");
  predictBoard.id = "predictBoard";
  predictBoard.className = "result";
  predictBoard.innerHTML = `<strong>Live scoreboard</strong><p>Loading…</p>`;
  // Target price box: optional pair override + target price. Leave the price empty for a normal prediction.
  predictTarget = document.createElement("div");
  predictTarget.id = "predictTarget";
  predictTarget.innerHTML = `
    <label for="predictPair">Other market (optional)</label>
    <input id="predictPair" type="text" list="predictPairs" placeholder="Uses the instrument above. Or type bitcoin, SOL/USD, gbpusd…" autocapitalize="characters" autocomplete="off">
    <datalist id="predictPairs"><option value="BTC/USD"><option value="ETH/USD"><option value="SOL/USD"><option value="XRP/USD"><option value="EUR/USD"><option value="GBP/USD"><option value="USD/JPY"><option value="AUD/USD"><option value="USD/CAD"><option value="USD/CHF"><option value="EUR/GBP"><option value="EUR/JPY"><option value="NZD/USD"><option value="GBP/JPY"></datalist>
    <label for="predictPrice">Target price (optional)</label>
    <div class="trow">
      <input id="predictPrice" type="text" inputmode="decimal" placeholder="e.g. 1.0765. Empty = compare with price now" autocomplete="off">
      <button type="button" id="predictFill">Use market price</button>
    </div>
    <p class="thint">Type the price your broker shows. The result says whether price will finish ABOVE or BELOW it when the timeframe ends.</p>`;
  result.after(predictTarget, predictButton, predictResult, predictBoard);
}

const PAIR_ALIASES = { BITCOIN: "BTC/USD", BTC: "BTC/USD", ETHEREUM: "ETH/USD", ETH: "ETH/USD", SOLANA: "SOL/USD", SOL: "SOL/USD", XRP: "XRP/USD", RIPPLE: "XRP/USD", GOLD: "XAU/USD" };
function predictSymbol() {
  const box = document.getElementById("predictPair");
  let v = box ? box.value.trim().toUpperCase().replace(/\s+/g, "") : "";
  if (!v) return document.getElementById("asset").value;
  if (PAIR_ALIASES[v]) return PAIR_ALIASES[v];
  if (v.indexOf("/") < 0 && /^[A-Z]{6}$/.test(v)) return v.slice(0, 3) + "/" + v.slice(3);
  return v;
}

const predictFill = document.getElementById("predictFill");
if (predictFill) predictFill.addEventListener("click", async () => {
  predictFill.disabled = true;
  try {
    const response = await fetch(API_BASE + "/api/price?symbol=" + encodeURIComponent(predictSymbol()));
    const data = await response.json();
    if (!response.ok || !data.price) throw new Error(data.error || "Couldn't get the price");
    document.getElementById("predictPrice").value = String(Number(Number(data.price).toPrecision(7)));
  } catch (e) {
    predictResult.innerHTML = `<strong>NO PRICE</strong><p>${escapeHtml(e.message)}</p>`;
  } finally {
    predictFill.disabled = false;
  }
});

function ciText(ci) { return ci && ci[0] != null ? ` (95% range ${ci[0]}-${ci[1]}%)` : ""; }

async function loadBoard() {
  if (!predictBoard) return;
  try {
    const response = await fetch(API_BASE + "/api/predictions");
    const data = await response.json();
    if (!response.ok) throw new Error(data.error || "Scoreboard unavailable");
    const o = data.scoreboard.overall;
    const rows = Object.entries(data.scoreboard.byTimeframe).map(([iv, t]) =>
      `<li>${escapeHtml(iv)}: ${t.wins}W / ${t.losses}L${t.hitRatePct != null ? " · " + t.hitRatePct + "%" : ""}${t.pending ? " · " + t.pending + " pending" : ""}</li>`).join("");
    const tc = data.scoreboard.targetCalls;
    const targetLine = tc && (tc.resolved || tc.pending)
      ? `<p>Target-price calls: ${tc.resolved ? `${tc.wins} wins / ${tc.losses} losses = ${escapeHtml(tc.hitRatePct)}%` : "none finished yet"}${tc.pending ? ` · ${tc.pending} pending` : ""}</p>`
      : "";
    predictBoard.innerHTML = `<strong>Live scoreboard</strong>
      <p>${o.resolved
        ? `${o.wins} wins / ${o.losses} losses = ${escapeHtml(o.hitRatePct)}%${escapeHtml(ciText(o.ci95))}`
        : "No finished predictions yet."}
      ${o.pending ? `<br>${o.pending} waiting for their time to end` : ""}</p>
      ${rows ? `<ul class="why">${rows}</ul>` : ""}
      ${targetLine}
      <p>Each prediction is checked against the real price when its time is up. Needs ~100 finished predictions to mean much. 50% is a coin flip.</p>`;
  } catch (e) {
    predictBoard.innerHTML = `<strong>Live scoreboard</strong><p>${escapeHtml(e.message)}</p>`;
  }
}

if (predictButton) predictButton.addEventListener("click", async () => {
  const symbol = predictSymbol();
  const interval = document.getElementById("interval").value;
  const priceBox = document.getElementById("predictPrice");
  const target = priceBox ? priceBox.value.trim() : "";
  try {
    const d = await callApi(
      `/api/predict?symbol=${encodeURIComponent(symbol)}&interval=${encodeURIComponent(interval)}` + (target ? `&target=${encodeURIComponent(target)}` : ""),
      predictButton, "Predict price direction", "Training on real history…"
    );
    if (d.direction === "NO DATA") {
      predictResult.innerHTML = `<strong>NO DATA</strong><p>${escapeHtml(d.error || "No prediction made.")}</p>`;
      return;
    }
    const m = d.modelTest;
    const test = m && m.ok
      ? `<p>On ${escapeHtml(m.unseenSamples)} unseen candles this model was right ${escapeHtml(m.unseenAccuracyPct)}% of the time${escapeHtml(ciText(m.ci95))}. Coin flip = 50%.</p>`
      : "";
    const reasons = (d.reasons || []).map(x => `<li>${escapeHtml(x)}</li>`).join("");
    const isTarget = d.mode === "target";
    const detail = isTarget
      ? `<p>Price now: ${escapeHtml(d.currentPrice)}<br>Target: ${escapeHtml(d.targetPrice)} (${escapeHtml(Math.abs(d.distanceInAtr))} ATR ${d.distance > 0 ? "above" : "below"} price now)<br>Chance ABOVE: ${escapeHtml(d.probabilityAbovePct)}% · Chance BELOW: ${escapeHtml(d.probabilityBelowPct)}%<br>Time is up at ${escapeHtml(new Date(d.resolvesAt).toLocaleTimeString())}</p>`
      : `<p>Price now: ${escapeHtml(d.currentPrice)}<br>${escapeHtml(d.direction === "UP" ? "Expected ABOVE" : "Expected BELOW")} that price at ${escapeHtml(new Date(d.resolvesAt).toLocaleTimeString())}</p>`;
    predictResult.innerHTML = `
      <div class="direction">${escapeHtml(d.direction)}${isTarget ? " " + escapeHtml(d.targetPrice) : ""}</div>
      <strong>${escapeHtml(d.symbol)} · ${escapeHtml(d.interval)} · ${escapeHtml(d.confidencePct)}% model confidence</strong>
      ${detail}
      <p><b>${escapeHtml(d.grade)}</b><br>${escapeHtml(d.verdict)}</p>
      ${test}
      ${reasons ? `<ul class="why">${reasons}</ul>` : ""}
      <p>${d.logged ? "Logged to the live scoreboard." : "Already logged a moment ago."} Not a guarantee. Paper-test first.</p>`;
  } catch (error) {
    predictResult.innerHTML = `<strong>NO PREDICTION</strong><p>${escapeHtml(error.message)}</p>`;
  }
  loadBoard();
});

loadBoard();