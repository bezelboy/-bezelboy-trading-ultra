// upgrades-ui.js - "Upgrades" panel: what each upgrade is doing and whether it really helps. Adds its own panel, buttons
// and result box (before the "Analysis methods" panel), so index.html only needs one extra script tag.
//   - Upgrades & A/B scoreboard (/api/upgrades): on/off state of every upgrade, with its real-results verdict + cost-aware outcomes
//   - Economic events (/api/events): the CPI / FOMC / NFP dates the event filter is using
//   - Order flow & derivatives (/api/orderflow, /api/derivatives): live crypto readings for the selected market
//   - Calibration (/api/calibration): how stated confidence compares with how often calls were really right
// Real data only: if something can not be measured it says so instead of showing a made-up number.
(function () {
  const BASE = typeof API_BASE !== "undefined" ? API_BASE : "https://bezelboy-trading-ultra.onrender.com";
  const assetEl = document.getElementById("asset"), intervalEl = document.getElementById("interval");
  const anchor = document.getElementById("methods");
  if (!assetEl || !intervalEl || !anchor) return;
  const esc = v => String(v == null ? "" : v).replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

  const css = document.createElement("style");
  css.textContent = `
    .up-grid{display:grid;grid-template-columns:1fr 1fr;gap:10px;margin-top:4px}
    .up-grid button{margin-top:0;padding:13px 8px;font-size:13px}
    .up-box{text-align:left}
    .up-box h4{margin:16px 0 6px;font-size:14px}
    .up-box h4:first-child{margin-top:0}
    .up-chip{display:inline-block;border-radius:99px;padding:2px 9px;font-size:10px;font-weight:800;letter-spacing:1px;margin-right:8px;border:1px solid #4a3b60;color:var(--accent)}
    .up-chip.off{color:var(--muted);border-color:var(--line)}
    .up-chip.good{color:#4ec9b0;border-color:#2c5d54}
    .up-chip.bad{color:#e5736b;border-color:#6a3a36}
    .up-row{border:1px solid var(--line);border-radius:12px;padding:10px 12px;margin-top:8px}
    .up-row b{font-size:14px}
    .up-row small{display:block;color:var(--muted);margin-top:5px;line-height:1.4}
    .up-table{width:100%;border-collapse:collapse;font-size:13px;margin-top:6px}
    .up-table td,.up-table th{padding:6px 4px;border-bottom:1px solid var(--line);text-align:left}
    .up-table th{color:var(--muted);font-size:11px;font-weight:700}`;
  document.head.appendChild(css);

  const sec = document.createElement("section");
  sec.className = "panel";
  sec.id = "upgrades";
  sec.innerHTML = `<div class="section-head"><h3>Upgrades</h3><span class="muted">REAL RESULTS ONLY</span></div>
    <p class="note">Every upgrade can be switched off on Render and is judged on real finished predictions, not on claims. 55-60% sustained would already be exceptional.</p>
    <div class="up-grid">
      <button id="upStatus" class="primary">Upgrades &amp; A/B results</button>
      <button id="upEvents" class="primary">Economic events</button>
      <button id="upFlow" class="primary">Order flow &amp; futures</button>
      <button id="upCal" class="primary">Calibration</button>
    </div>
    <div id="upBox" class="result up-box"><strong>Nothing loaded yet</strong><p>Tap a button above. Order flow, futures and calibration use the instrument and timeframe selected at the top.</p></div>`;
  anchor.before(sec);
  const box = sec.querySelector("#upBox");

  async function get(path, btn, busy) {
    const idle = btn.textContent;
    btn.disabled = true; btn.textContent = busy;
    const hint = setTimeout(() => { btn.textContent = "Server waking up…"; }, 8000);
    try {
      const r = await fetch(BASE + path + (path.includes("?") ? "&" : "?") + "_=" + Date.now(), { cache: "no-store" });
      const d = await r.json();
      if (!r.ok) throw new Error(d.error || "Unavailable");
      return d;
    } finally { clearTimeout(hint); btn.disabled = false; btn.textContent = idle; }
  }
  const fail = e => { box.innerHTML = `<strong>NOT AVAILABLE</strong><p>${esc(e.message)}</p>`; };
  const sel = () => `symbol=${encodeURIComponent(assetEl.value)}&interval=${encodeURIComponent(intervalEl.value)}`;
  const f1 = v => (v == null ? "n/a" : v);
  const usd = v => (v == null ? "n/a" : "$" + Number(v).toLocaleString("en-US"));

  // ---- upgrades & A/B ----
  sec.querySelector("#upStatus").addEventListener("click", async function () {
    try {
      const d = await get("/api/upgrades", this, "Loading…");
      const byName = {}; ((d.abTest && d.abTest.byFeature) || []).forEach(x => { byName[x.feature] = x; });
      const rows = d.features.map(f => {
        const a = byName[f.feature] || {};
        const cls = /^HELPED/.test(a.verdict || "") ? "good" : /^HURT/.test(a.verdict || "") ? "bad" : "";
        const nums = a.comparedPredictions ? `<small>Compared on ${esc(a.comparedPredictions)} finished predictions. Brier score with it ${esc(a.brierWith)} vs without ${esc(a.brierWithout)} (lower is better). Direction right ${esc(a.directionRightWithPct)}% with vs ${esc(a.directionRightWithoutPct)}% without. The call itself changed in ${esc(a.directionChangedInPredictions)}.</small>` : "";
        return `<div class="up-row"><span class="up-chip ${f.on ? cls : "off"}">${f.on ? "ON" : "OFF"}</span><b>${esc(f.what)}</b>
          <small>${esc(a.verdict || (f.on ? "No finished predictions to compare yet." : "Switched off."))}</small>${nums}
          <small>Switch: ${esc(f.switch)} on Render</small></div>`;
      }).join("");
      const c = d.costAware || {};
      const cost = c.finished
        ? `<div class="up-row"><b>After spread and fees</b><small>${esc(c.finished)} finished predictions: right direction ${f1(c.rightDirectionPct)}%, still a win after costs ${f1(c.winRateAfterCostsPct)}% (95% range ${esc(c.ci95 ? c.ci95[0] + "-" + c.ci95[1] : "n/a")}%). Average move ${f1(c.averageGrossMovePct)}% minus ${f1(c.averageCostPct)}% cost = ${f1(c.averageNetMovePct)}%.</small><small>${esc(c.meaning)} ${esc(c.costNote)}</small></div>`
        : `<div class="up-row"><b>After spread and fees</b><small>No finished predictions yet. ${esc(c.costNote || "")}</small></div>`;
      box.innerHTML = `<h4>Each upgrade</h4>${rows}<h4>Cost-aware results</h4>${cost}<p class="note">${esc(d.howToSwitch)}<br>${esc(d.note)}</p>`;
    } catch (e) { fail(e); }
  });

  // ---- economic events ----
  sec.querySelector("#upEvents").addEventListener("click", async function () {
    try {
      const d = await get("/api/events", this, "Loading…");
      const src = Object.entries(d.sources || {}).map(([k, v]) => `<li>${esc(k)}: ${v.ok ? "read " + esc(v.count) + " dates from the official page" : "could not be read (" + esc(v.error) + ")" + (v.usingSavedCopy ? ", using the saved copy" : "")}</li>`).join("");
      const rows = (d.upcoming || []).map(e => `<tr><td><b>${esc(e.name)}</b></td><td>${esc(new Date(e.at).toLocaleString())}</td><td>${e.inHours >= 0 ? "in " + esc(e.inHours) + " h" : esc(-e.inHours) + " h ago"}</td></tr>`).join("");
      box.innerHTML = `<h4>CPI, FOMC and NFP</h4>${rows ? `<table class="up-table"><tr><th>Event</th><th>When</th><th></th></tr>${rows}</table>` : "<p>No dates are known right now, so the event filter flags nothing.</p>"}
        <h4>Where the dates come from</h4><ul class="why">${src || "<li>Nothing fetched yet.</li>"}</ul>
        <p class="note">${esc(d.note)} Around a release the bot trims its confidence (it never skips a call).${d.overridesFromEventsJson ? " " + esc(d.overridesFromEventsJson) + " date(s) come from events.json." : ""}</p>`;
    } catch (e) { fail(e); }
  });

  // ---- order flow + derivatives ----
  sec.querySelector("#upFlow").addEventListener("click", async function () {
    try {
      const [o, f] = await Promise.all([get("/api/orderflow?" + sel(), this, "Reading…"), fetch(BASE + "/api/derivatives?" + sel() + "&_=" + Date.now(), { cache: "no-store" }).then(r => r.json())]);
      let a = `<h4>Order book &amp; trade flow</h4>`;
      if (o.available) {
        a += `<div class="up-row"><b>${esc(o.lean === "buyers" ? "Buyers have the upper hand" : o.lean === "sellers" ? "Sellers have the upper hand" : "Balanced")}</b> (${esc(o.source)})
          ${o.book ? `<small>Resting orders within ${esc(o.book.withinPct)}% of price: ${esc(o.book.bidVolume)} buy vs ${esc(o.book.askVolume)} sell (${esc(Math.round(o.book.imbalance * 100))}% lean).</small>` : ""}
          ${o.flow ? `<small>Last ${esc(o.flow.windowMinutes)} min: ${esc(Math.round(o.flow.buyShare * 100))}% of ${esc(o.flow.trades)} trades' volume was buyers.</small>` : ""}</div>`;
      } else a += `<p>${esc(o.reason || "Not available.")}</p>`;
      a += `<h4>Funding, open interest &amp; liquidations</h4>`;
      if (f.available) {
        const oi = f.openInterestChange;
        a += `<div class="up-row"><b>${esc(f.source)}</b>
          ${f.fundingRate8hPct != null ? `<small>Funding rate ${esc(f.fundingRate8hPct)}% per 8 h (${f.fundingRate8hPct > 0.02 ? "longs pay shorts: crowded long" : f.fundingRate8hPct < -0.02 ? "shorts pay longs: crowded short" : "roughly balanced"}).</small>` : ""}
          ${f.openInterestUSD != null ? `<small>Open interest ${esc(usd(f.openInterestUSD))}${oi ? ", " + (oi.pct > 0 ? "+" : "") + esc(oi.pct) + "% over " + esc(oi.overMinutes) + " min" : " (change shows once the server has a reading to compare with)"}.</small>` : ""}
          ${f.liquidations ? `<small>Forced liquidations: ${esc((f.liquidations.shareOfVolume * 100).toFixed(1))}% of the last ${esc(f.liquidations.windowMinutes)} min of perpetual volume (${esc(usd(f.liquidations.liquidatedUSD))}).</small>` : ""}</div>`;
      } else a += `<p>${esc(f.reason || f.error || "Not available.")}</p>`;
      box.innerHTML = `<p><b>${esc(assetEl.value)} · ${esc(intervalEl.value)}</b></p>${a}<p class="note">Live readings from real exchanges at this moment. They feed the reversal chance and trim confidence when they work against a call; the A/B results show whether that really helps.</p>`;
    } catch (e) { fail(e); }
  });

  // ---- calibration ----
  sec.querySelector("#upCal").addEventListener("click", async function () {
    try {
      const d = await get("/api/calibration?" + sel(), this, "Loading…");
      const c = d.calibration || {};
      if (!c.ready) { box.innerHTML = `<strong>${esc(assetEl.value)} · ${esc(intervalEl.value)}</strong><p>${esc(c.note || "Not enough real results yet.")} ${esc(d.note || "")}</p>`; return; }
      const rows = (c.curve || []).map(p => `<tr><td>${esc(p.confidencePct)}%</td><td>${esc(p.actualRightPct)}%</td><td>${esc(p.weight)}</td></tr>`).join("");
      box.innerHTML = `<p><b>${esc(assetEl.value)} · ${esc(intervalEl.value)}</b><br>Built from ${esc(c.liveResultsThisMarket)} live results here and ${esc(c.heldOutTestCalls)} held-out test calls, applied at ${esc(c.strengthPct)}% strength.</p>
        <table class="up-table"><tr><th>Said confident</th><th>Really right</th><th>Evidence</th></tr>${rows}</table>
        <p class="note">If "really right" is below "said confident", the model was overconfident and the displayed confidence is pulled down to match. It never changes UP or DOWN.</p>`;
    } catch (e) { fail(e); }
  });
})();
