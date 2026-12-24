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
    <label><b>Which account do you want to use?</b></label>
    <button id="atDemo" class="primary">Demo (pretend money)</button>
    <button id="atLive" class="primary">Real money</button>
    <label for="atPin">Your auto-trade PIN (needed to trade)</label>
    <div style="display:flex;gap:8px;align-items:stretch">
      <input id="atPin" type="password" autocomplete="off" enterkeyhint="go" style="${field};flex:1;min-width:0">
      <button id="atEnter" class="primary" style="width:auto;margin:0;padding:0 20px;flex:none">Enter</button>
    </div>
    <p id="atMsg" aria-live="polite"></p>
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
    <div id="atOut" class="result" aria-live="polite"><strong>Auto trading</strong><p>Loading balances…</p></div>`;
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
  let chosen = null, verified = false;
  const say = t => { $("atMsg").textContent = t; };
  const names = { demo: "Demo (pretend money)", live: "Real money" };
  function mark() {
    $("atDemo").textContent = (chosen === "demo" ? "✓ " : "") + names.demo;
    $("atLive").textContent = (chosen === "live" ? "✓ " : "") + names.live;
  }
  function show(s) {
    $("atMode").textContent = s.mode === "live" ? "REAL MONEY" : "PRACTICE";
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
  // Without the PIN: look only.
  async function view() {
    try {
      const res = await fetch(`${API_BASE}/api/autotrade/view`);
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || "Request failed");
      show(data);
    } catch (err) { $("atOut").innerHTML = `<strong>Balances not loaded</strong><p>${e(err.message)}</p>`; }
  }
  async function call(action, extra) {
    const pin = $("atPin").value;
    if (!pin) { say("Type your PIN and press Enter first."); return null; }
    try {
      const res = await fetch(`${API_BASE}/api/autotrade/${action}`, {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ pin, ...extra })
      });
      const data = await res.json();
      if (res.status === 401 || res.status === 429) verified = false;
      if (!res.ok) throw new Error(data.error || "Request failed");
      show(data);
      return data;
    } catch (err) { say("Not done: " + err.message); return null; }
  }
  // Enter: checks the PIN, then puts the bot on the account you picked.
  async function enter() {
    if (!chosen) { say("First pick Demo or Real money above."); return; }
    verified = false;
    say("Checking…");
    if (!(await call("status"))) return;
    verified = true;
    await use();
  }
  async function use() {
    const data = await call("mode", { mode: chosen });
    if (data) say(`✓ PIN accepted. Using ${names[chosen]}.` + (data.enabled ? " The bot is running." : " Press Start to trade."));
  }
  function pick(m) {
    chosen = m;
    mark();
    if (verified) use(); else say(`${names[m]} picked. Type your PIN and press Enter.`);
  }
  $("atDemo").addEventListener("click", () => pick("demo"));
  $("atLive").addEventListener("click", () => pick("live"));
  $("atEnter").addEventListener("click", enter);
  $("atPin").addEventListener("keydown", ev => { if (ev.key === "Enter") { ev.preventDefault(); $("atPin").blur(); enter(); } });
  $("atPin").addEventListener("input", () => { verified = false; say(""); });
  $("atStart").addEventListener("click", async () => {
    if (!chosen) { say("First pick Demo or Real money above."); return; }
    if (!verified) { say("Type your PIN and press Enter first."); return; }
    const per = +$("atPer").value, lim = $("atNoLim").checked ? null : +$("atLim").value;
    if (chosen === "live" && !confirm(`REAL MONEY: $${per} per trade, one trade every 15-minute round, daily loss limit ${lim == null ? "NONE" : "$" + lim}. Start?`)) return;
    if (await call("start", { mode: chosen, perTrade: per, dailyLimit: lim, exitHigh: +$("atHigh").value, exitLow: +$("atLow").value })) say(`Started on ${names[chosen]}.`);
  });
  $("atPause").addEventListener("click", async () => {
    if (!verified) { say("Type your PIN and press Enter first."); return; }
    if (await call("pause")) say("Paused.");
  });
  setInterval(() => { if (!document.hidden) verified ? call("status") : view(); }, 15000);
  mark();
  view();
})();
