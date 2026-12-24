// Auto-trade card: amount per trade, daily loss limit, Start, Pause, and the record of its own trades.
(function () {
  const anchor = document.getElementById("analyzer");
  if (!anchor || document.getElementById("autotrade")) return;
  const get = k => { try { return localStorage.getItem(k); } catch (_) { return null; } };
  const put = (k, v) => { try { localStorage.setItem(k, v); } catch (_) {} };
  const e = v => escapeHtml(v);
  const el = document.createElement("section");
  el.className = "panel";
  el.id = "autotrade";
  const field = "width:100%;box-sizing:border-box;padding:12px;border-radius:12px;border:1px solid var(--line);background:#12131c;color:inherit;font-size:16px";
  el.innerHTML = `
    <div class="section-head"><h3>Auto trade · Kalshi BTC 15 min</h3><span class="muted" id="atMode"></span></div>
    <label for="atPin">Your auto-trade PIN</label>
    <input id="atPin" type="password" autocomplete="off" style="${field}">
    <label>Account the bot trades (switching pauses it)</label>
    <button id="atDemo" class="primary">Demo (pretend money)</button>
    <button id="atLive" class="primary">Real money</button>
    <label for="atPer">Spend per trade: <b id="atPerV"></b></label>
    <input id="atPer" type="range" min="1" max="100" step="1" style="width:100%">
    <label for="atLim">Most to lose per day: <b id="atLimV"></b></label>
    <input id="atLim" type="range" min="1" max="100" step="1" style="width:100%">
    <label style="display:block;margin-top:8px"><input id="atNoLim" type="checkbox"> No limit, keep going until I press Pause</label>
    <label for="atHigh">Cash out when it gets up to: <b id="atHighV"></b></label>
    <input id="atHigh" type="range" min="1" max="100" step="1" style="width:100%">
    <label for="atLow">Cash out when it drops to: <b id="atLowV"></b></label>
    <input id="atLow" type="range" min="1" max="100" step="1" style="width:100%">
    <button id="atStart" class="primary">Start auto trading</button>
    <button id="atPause" class="primary">Pause</button>
    <div id="atOut" class="result" aria-live="polite"><strong>Auto trading</strong><p>Enter your PIN to see it.</p></div>`;
  anchor.after(el);
  const $ = id => document.getElementById(id);
  $("atPer").value = get("atPer") || 1;
  $("atLim").value = get("atLim") || 10;
  $("atNoLim").checked = get("atNoLim") === "1";
  $("atHigh").value = get("atHigh") || 100;
  $("atLow").value = get("atLow") || 1;
  const labels = () => {
    $("atHighV").textContent = $("atHigh").value + "%" + ($("atHigh").value === "100" ? " (holds to the end)" : "");
    $("atLowV").textContent = $("atLow").value + "%";
    ["atHigh", "atLow"].forEach(id => put(id, $(id).value));
    $("atPerV").textContent = "$" + $("atPer").value;
    $("atLimV").textContent = $("atNoLim").checked ? "no limit" : "$" + $("atLim").value;
    $("atLim").disabled = $("atNoLim").checked;
    put("atPer", $("atPer").value); put("atLim", $("atLim").value); put("atNoLim", $("atNoLim").checked ? "1" : "0");
  };
  ["atPer", "atLim", "atNoLim", "atHigh", "atLow"].forEach(id => $(id).addEventListener("input", labels));
  labels();

  const money = v => (v < 0 ? "-$" : "$") + Math.abs(v).toFixed(2);
  const signed = v => (v > 0 ? "+" : "") + money(v);
  function mark(m) {
    $("atMode").textContent = m === "live" ? "REAL MONEY" : "PRACTICE";
    $("atDemo").textContent = (m === "demo" ? "✓ " : "") + "Demo (pretend money)";
    $("atLive").textContent = (m === "live" ? "✓ " : "") + "Real money";
  }
  function show(s) {
    mark(s.mode);
    const r = s.record;
    const rows = s.recent.map(t => `<li>${e(new Date(t.at).toLocaleString())}: ${e(t.direction)} · ${e(money(t.cost + t.fee))} · ${t.status === "settled" ? (t.won ? "RIGHT " : "WRONG ") + e(money(t.pnl)) + (t.exit ? " · cashed out " + e(t.exit) : "") : e(t.status === "open" ? "open" : t.status === "unconfirmed" ? "not confirmed yet" : t.status)}</li>`).join("");
    $("atOut").innerHTML = `<strong>${s.enabled ? "RUNNING" : "PAUSED"} · ${s.mode === "live" ? "REAL MONEY" : "practice (mock money)"}</strong>
      <p>${e(s.note)}</p>
      ${["live", "demo"].map(a => { const x = s.accounts[a]; return `<p><b>${a === "live" ? "Real account" : "Demo account"}${s.mode === a ? " (bot trades this one)" : ""}</b><br>Money left: ${x.balance == null ? e("not shown: " + x.why) : e(money(x.balance))}<br>Total ${a === "live" ? "real" : "demo"} trades: ${e(x.record.tested)}<br>Wins: ${e(x.record.right)}${x.record.tested ? " (" + e(x.record.rightPct) + "%)" : ""} · Losses: ${e(x.record.wrong)}${x.record.tested ? " (" + e(x.record.wrongPct) + "%)" : ""}<br>Total profit/loss: ${e(signed(x.total))}<br>Last 7 days: ${e(signed(x.week.pnl))} (${e(x.week.trades)} trades)</p>`; }).join("")}
      ${s.enabled ? `<p><small>${e(money(s.perTrade))} per trade · daily loss limit ${s.dailyLimit == null ? "none" : e(money(s.dailyLimit))} · one trade per Kalshi round · cash out at ${e(s.exitHigh)}% or ${e(s.exitLow)}%</small></p>` : ""}
      <p><b>Its own trades:</b> ${r.tested ? `${e(r.right)} right and ${e(r.wrong)} wrong out of ${e(r.tested)} tested<br>${e(r.rightPct)}% right · ${e(r.wrongPct)}% wrong<br>Spent ${e(money(r.staked))} · fees ${e(money(r.fees))} · profit/loss ${e(money(r.pnl))}<br>Cashed out high ${e(r.cashedHigh || 0)} · low ${e(r.cashedLow || 0)}` : "no finished trades yet"}${s.waiting ? `<br>${e(s.waiting)} waiting for a result` : ""}</p>
      <p><small>Today: ${e(money(s.today.net))} from finished trades</small></p>
      ${s.missing.length ? `<p><small>Still needed on Render: ${e(s.missing.join(", "))}</small></p>` : ""}
      ${rows ? `<ul class="why">${rows}</ul>` : ""}`;
  }
  async function call(action, extra) {
    const pin = $("atPin").value;
    if (!pin) { $("atOut").innerHTML = "<strong>Enter your PIN first.</strong>"; return; }
    try {
      const res = await fetch(`${API_BASE}/api/autotrade/${action}`, {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ pin, ...extra })
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || "Request failed");
      show(data);
    } catch (err) { $("atOut").innerHTML = `<strong>Not done</strong><p>${e(err.message)}</p>`; }
  }
  $("atStart").addEventListener("click", () => {
    const per = +$("atPer").value, lim = $("atNoLim").checked ? null : +$("atLim").value;
    const go = mode => call("start", { mode, perTrade: per, dailyLimit: lim, exitHigh: +$("atHigh").value, exitLow: +$("atLow").value });
    fetch(`${API_BASE}/api/autotrade/info`).then(r => r.json()).then(i => {
      if (i.mode !== "live" || confirm(`REAL MONEY: $${per} per trade, one trade every 15-minute round, daily loss limit ${lim == null ? "NONE" : "$" + lim}. Start?`)) go(i.mode);
    }).catch(() => { $("atOut").innerHTML = "<strong>Server not reachable.</strong>"; });
  });
  $("atDemo").addEventListener("click", () => call("mode", { mode: "demo" }));
  $("atLive").addEventListener("click", () => { if (confirm("Switch to REAL MONEY? It stays paused until you press Start.")) call("mode", { mode: "live" }); });
  $("atPause").addEventListener("click", () => call("pause"));
  $("atPin").addEventListener("change", () => call("status"));
  setInterval(() => { if ($("atPin").value && !document.hidden) call("status"); }, 15000);
  fetch(`${API_BASE}/api/autotrade/info`).then(r => r.json()).then(i => { if (i.mode) mark(i.mode); }).catch(() => {});
})();
