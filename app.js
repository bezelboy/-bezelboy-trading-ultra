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
// The banner text lives in index.html. Find it by its text and keep it current.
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
// Calls the backend, shows a wake-up hint if it is slow (free Render plan sleeps).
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
    const rows = d.timeframes.map(t => {
      const isTrade = t.direction === "BUY" || t.direction === "SELL";
      const label = isTrade ? `${t.direction}${t.tier ? " · " + t.tier : ""}${t.mode ? " · " + t.mode : ""}` : t.direction;
      return `<div class="tf ${isTrade ? "hit" : ""}">
        <div class="tfhead"><b>${escapeHtml(t.interval)}</b><span>${escapeHtml(label)}</span></div>
        <small>${escapeHtml(t.note || "")}</small>
        ${planHtml(t.plan)}
      </div>`;
    }).join("");
    scanResult.innerHTML = `<strong>${escapeHtml(headline)}</strong>${rows}<p>${escapeHtml(d.note || "")}</p>`;
  } catch (error) {
    scanResult.innerHTML = `<strong>SCAN FAILED</strong><p>${escapeHtml(error.message)}</p>`;
  }
});
