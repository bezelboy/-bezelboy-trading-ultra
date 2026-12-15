// Set this to your deployed backend URL after the API is hosted.
// Example: const API_BASE = "https://your-backend.example.com";
const API_BASE = "https://bezelboy-trading-ultra.onrender.com";

const tg = window.Telegram?.WebApp;
if (tg) {
  tg.ready();
  tg.expand();
  try { tg.setHeaderColor("#0c0d14"); tg.setBackgroundColor("#0c0d14"); } catch (_) {}
}

const analyzeButton = document.getElementById("analyze");
const result = document.getElementById("result");
const connection = document.getElementById("connection");

analyzeButton.addEventListener("click", async () => {
  const symbol = document.getElementById("asset").value;
  const interval = document.getElementById("interval").value;

  if (!API_BASE) {
    result.innerHTML = `<div class="empty-icon">⌁</div><strong>Signal engine not connected</strong><p>The dashboard is working, but no live analysis service is attached yet. No signal or confidence score has been fabricated.</p>`;
    return;
  }

  analyzeButton.disabled = true;
  analyzeButton.textContent = "Checking real market data…";
  try {
    const response = await fetch(`${API_BASE}/api/signal?symbol=${encodeURIComponent(symbol)}&interval=${encodeURIComponent(interval)}`);
    const data = await response.json();
    if (!response.ok) throw new Error(data.error || "Analysis service unavailable");
    if (!data || !data.direction) throw new Error("Provider returned no verified analysis");
    result.innerHTML = `
      <div class="direction">${escapeHtml(data.direction)}</div>
      <div class="score">${Number(data.score)}%</div>
      <strong>Model-strength score · heuristic</strong>
      <p>${escapeHtml(data.symbol)} · ${escapeHtml(data.interval)}<br>
      Observed price: ${escapeHtml(String(data.price ?? "unavailable"))}<br>
      Provider candle time: ${escapeHtml(String(data.data_time ?? "unavailable"))}</p>
      <p>${escapeHtml(data.reason || "No explanation supplied")}</p>
      <p>Not a calibrated probability of profit. Verify data and paper-test.</p>`;
  } catch (error) {
    result.innerHTML = `<strong>NO DATA / NO SIGNAL</strong><p>${escapeHtml(error.message)}</p>`;
  } finally {
    analyzeButton.disabled = false;
    analyzeButton.textContent = "Analyze market";
  }
});

function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, c => ({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]));
}
