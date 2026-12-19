// Market state meter: stable <-> volatile, measured from real candles. Adds its own button and meter
// above "Analyze market". Press it any time, before or without a prediction. Needs no other changes.
(function () {
  const BASE = typeof API_BASE !== "undefined" ? API_BASE : "https://bezelboy-trading-ultra.onrender.com";
  const assetEl = document.getElementById("asset"), intervalEl = document.getElementById("interval");
  const anchor = document.getElementById("analyze");
  if (!assetEl || !intervalEl || !anchor) return;

  const esc = v => String(v).replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

  const css = document.createElement("style");
  css.textContent = `
    .meter-num{font-size:35px;font-weight:900;color:var(--accent);margin:6px 0 0}
    .meter-label{font-size:18px;font-weight:800;margin-bottom:4px}
    .meter-track{position:relative;height:14px;border-radius:99px;margin:20px 4px 8px;background:linear-gradient(90deg,#4ec9b0,#7fb7ff,#bd9aef,#e6b45d,#e5736b)}
    .meter-pin{position:absolute;top:-6px;width:6px;height:26px;border-radius:3px;background:#fff;transform:translateX(-50%);box-shadow:0 0 0 2px #0c0d14;transition:left .5s ease}
    .meter-ends{display:flex;justify-content:space-between;font-size:11px;color:var(--muted);padding:0 4px}
    .meter-parts{text-align:left;margin-top:12px}
    .meter-part{border:1px solid var(--line);border-radius:12px;padding:10px 12px;margin-top:8px}
    .meter-part .row{display:flex;justify-content:space-between;font-size:13px}
    .meter-part .bar{height:5px;border-radius:3px;background:#10121b;margin-top:7px;overflow:hidden}
    .meter-part .bar i{display:block;height:100%;background:linear-gradient(90deg,#4ec9b0,#e5736b)}
    .meter-part small{display:block;color:var(--muted);margin-top:6px;line-height:1.4}
    .meter-old{opacity:.55}`;
  document.head.appendChild(css);

  const button = document.createElement("button");
  button.id = "marketState";
  button.className = "primary";
  button.textContent = "Check market state";
  const box = document.createElement("div");
  box.id = "marketStateResult";
  box.className = "result";
  box.setAttribute("aria-live", "polite");
  box.innerHTML = `<strong>No market-state reading yet</strong><p>Tap the button to see how stable or volatile this market is, how much is trading, and how price is moving right now, each with the reason why. It uses real exchange data from the moment you tap.</p>`;
  anchor.before(button, box);

  let reading = null; // what the meter currently shows
  const markOld = () => {
    if (reading && (reading.symbol !== assetEl.value || reading.interval !== intervalEl.value)) box.classList.add("meter-old");
    else box.classList.remove("meter-old");
  };
  assetEl.addEventListener("change", markOld);
  intervalEl.addEventListener("change", markOld);

  const list = arr => (arr && arr.length ? `<ul class="why">${arr.map(x => `<li>${esc(x)}</li>`).join("")}</ul>` : "");
  const section = (title, inner) => `<div class="meter-part"><div class="row"><b>${esc(title)}</b></div>${inner}</div>`;

  function render(d) {
    const parts = (d.components || []).map(c => `
      <div class="meter-part"><div class="row"><b>${esc(c.name)}</b><span>${esc(c.score)}/100</span></div>
        <div class="bar"><i style="width:${Math.max(2, Math.min(100, c.score))}%"></i></div>
        <small>${esc(c.detail)}</small></div>`).join("");

    const v = d.volume || {};
    const volume = v.available
      ? `<div class="meter-label" style="margin:6px 0">${esc(v.label)} volume</div>
         <div class="bar"><i style="width:${Math.max(2, Math.min(100, v.percentile))}%"></i></div>
         <small>${esc(v.percentile)}/100 vs this market's recent candles · ${esc(v.trend)} over the last 5 candles</small>
         ${list(v.why)}`
      : `<small>${esc(v.reason || "Volume unavailable.")}</small>`;

    const m = d.movement || {};
    const ch = m.changePct || {};
    const f = x => (x == null ? "n/a" : (x > 0 ? "+" : "") + x + "%");
    const movement = m.available
      ? `<div class="meter-label" style="margin:6px 0">${esc(m.direction)} · ${esc(m.pace || "")}</div>
         <small>Last 1m ${esc(f(ch.last1m))} · 5m ${esc(f(ch.last5m))} · 15m ${esc(f(ch.last15m))} · path ${esc(m.shape)}</small>
         ${list(m.why)}`
      : `<small>${esc(m.reason || "Movement unavailable.")}</small>`;

    const t = d.typicalMove;
    const src = d.dataSources || {};
    box.innerHTML = `
      <div class="meter-num">${esc(d.meter)}</div>
      <div class="meter-label">${esc(d.label)}</div>
      <div class="meter-track"><div class="meter-pin" style="left:${Math.max(1, Math.min(99, d.meter))}%"></div></div>
      <div class="meter-ends"><span>Stable</span><span>Volatile</span></div>
      <p><b>${esc(d.symbol)} · ${esc(d.interval)}</b><br>${esc(d.summary)}</p>
      <div class="meter-parts">
        ${section("Why the meter reads this", list(d.stabilityWhy) + parts)}
        ${section("Volume right now", volume)}
        ${section("How it is moving right now", movement)}
        ${section("Putting it together", list(d.overallWhy))}
      </div>
      <p class="note">${esc(d.note || "")}<br>${esc(d.candlesUsed)} real candles from ${esc(src.candles || d.dataSource || "")}${src.livePrice ? " · live price from " + esc(src.livePrice) : ""} · newest candle ${esc(new Date(d.lastCandleAt).toLocaleTimeString())} (${esc(d.dataAgeMinutes)} min old) · checked ${esc(new Date(d.checkedAt).toLocaleTimeString())}</p>`;
  }

  button.addEventListener("click", async () => {
    const symbol = assetEl.value, interval = intervalEl.value;
    button.disabled = true;
    button.textContent = "Measuring real market data…";
    const hint = setTimeout(() => { button.textContent = "Server waking up, can take up to a minute…"; }, 8000);
    try {
      const response = await fetch(`${BASE}/api/market-state?symbol=${encodeURIComponent(symbol)}&interval=${encodeURIComponent(interval)}&_=${Date.now()}`, { cache: "no-store" });
      const d = await response.json();
      if (!response.ok) throw new Error(d.error || "Market state unavailable");
      if (!d.ok) { box.innerHTML = `<strong>NO READING</strong><p>${esc(d.error || "Could not measure the market state.")}</p>`; reading = null; }
      else { reading = { symbol, interval }; render(d); }
      box.classList.remove("meter-old");
    } catch (e) {
      box.innerHTML = `<strong>NO READING</strong><p>${esc(e.message)}</p>`;
    } finally {
      clearTimeout(hint);
      button.disabled = false;
      button.textContent = "Check market state";
    }
  });
})();
