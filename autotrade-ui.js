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
    <div id="atKalshi" class="result" style="position:sticky;top:0;z-index:21;background:#151827;border:1px solid #e9b85c;padding:6px 10px;line-height:1.4;margin-top:0"><strong>Kalshi now</strong><p style="margin:2px 0 0">Loading…</p></div>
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
    <p><small id="atExitNote"></small></p>
    <button id="atExits" class="primary">Confirm cash out numbers</button>
    <button id="atWait" class="primary">Wait for better price: …</button>
    <p><small id="atWaitNote"></small></p>
    <label for="atBuy">Buy in early at: <b id="atBuyV"></b> or lower</label>
    <input id="atBuy" type="range" min="1" max="99" step="1" style="width:100%">
    <button id="atBuyOn" class="primary">Buy-in price: …</button>
    <p><small id="atBuyNote"></small></p>
    <button id="atBuySet" class="primary" style="display:none"></button>
    <label for="atMin">Minimum sure level: <b id="atMinV"></b></label>
    <input id="atMin" type="range" min="50" max="99" step="1" style="width:100%">
    <button id="atMinOn" class="primary">Minimum sure: …</button>
    <p><small id="atMinNote"></small></p>
    <button id="atMinSet" class="primary" style="display:none"></button>
    <button id="atCheckOn" class="primary">Price check: …</button>
    <p><small id="atCheckNote"></small></p>
    <label for="atFrom">Earliest buy time: <b id="atFromV"></b></label>
    <input id="atFrom" type="range" min="3" max="12" step="1" style="width:100%">
    <button id="atFromOn" class="primary">Earliest buy time: …</button>
    <p><small id="atFromNote"></small></p>
    <button id="atFromSet" class="primary" style="display:none"></button>
    <button id="atStart" class="primary">Start auto trading</button>
    <button id="atPause" class="primary">Pause</button>
    <div id="atStudy" class="result" style="display:none;position:sticky;top:0;z-index:20;background:#151827;border:1px solid #3ddc84;padding:6px 10px;font-size:13px;line-height:1.35">
      <style>@keyframes atBlink{0%,80%,100%{opacity:.15}40%{opacity:1}} .atDots i{display:inline-block;width:10px;height:10px;margin-left:6px;border-radius:50%;background:#3ddc84;animation:atBlink 1.2s infinite} .atDots i:nth-child(2){animation-delay:.2s} .atDots i:nth-child(3){animation-delay:.4s}</style>
      <strong>📚 Studying the market<span class="atDots"><i></i><i></i><i></i></span></strong>
      <p style="margin:2px 0 0"><small id="atStudyNote"></small></p>
    </div>
    <div id="atHandBox" class="result">
      <strong>Buy by hand</strong>
      <label for="atHand">Amount: <b id="atHandV">$5</b></label>
      <input id="atHand" type="range" min="1" max="100" step="1" style="width:100%">
      <button id="atBuyUp" class="primary">Buy UP</button>
      <button id="atBuyDown" class="primary">Buy DOWN</button>
      <p style="margin:4px 0 0"><small id="atHandNote"></small></p>
    </div>
    <div id="atTimer" class="result" style="display:none"></div>
    <div id="atNow" class="result"><strong>Current trade</strong><p>Loading…</p></div>
    <button id="atCash" class="primary">Cash out now</button>
    <button id="atWhen" class="primary">When do I win?</button>
    <div id="atWhenBox" class="result" style="display:none"></div>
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
  let chosen = null, verified = false, active = null;
  const say = t => { $("atMsg").textContent = t; };
  // For button taps: the message line is up by the PIN box, often off screen, so it also pops up.
  const tell = t => { say(t); alert(t); };
  const noPin = () => { if ($("atPin").value) return false; tell("Scroll up, type your auto-trade PIN, then tap this button again."); return true; };
  const names = { demo: "Demo (pretend money)", live: "Real money" };
  function mark() {
    $("atDemo").textContent = (chosen === "demo" ? "✓ " : "") + names.demo;
    $("atLive").textContent = (chosen === "live" ? "✓ " : "") + names.live;
  }
  // On/off button for waiting on a better price. The setting lives on the server, so it holds while the app is closed.
  let waitOn = null;
  function drawWait(on, high) {
    if (typeof on !== "boolean") return;
    waitOn = on;
    $("atWait").textContent = `Wait for better price: ${on ? "🟢 ON" : "🔴 OFF"}`;
    const near = Number(high) - 10;
    $("atWaitNote").textContent = on
      ? `If its side is at ${near}% or higher (10 under your ${high}% cash out), it waits until it gets to ${near > 60 ? "60%" : "under " + near + "%"}.`
      : "It buys by the normal timing without waiting for a better price. It still never pays your cash-out number or more.";
  }
  // The cash-out numbers the bot is really using, and a button when your sliders say something else.
  let botExits = null;
  function drawExits(high, low) {
    if (typeof high === "number" && typeof low === "number") botExits = { high, low };
    const h = +$("atHigh").value, l = +$("atLow").value;
    // The button is always there: before, during and after a trade.
    $("atExits").textContent = botExits && h === botExits.high && l === botExits.low ? `Confirm cash out ${h}% / ${l}%` : `Change cash out to ${h}% / ${l}%`;
    if (!botExits) return;
    const differs = h !== botExits.high || l !== botExits.low;
    $("atExitNote").textContent = `The bot sells by itself at ${botExits.high}% or ${botExits.low}%.` + (differs ? " Your sliders are different: tap the button to use them." : "");
  }
  ["atHigh", "atLow"].forEach(id => $(id).addEventListener("input", () => drawExits()));
  $("atExits").addEventListener("click", async () => {
    if (noPin()) return;
    const high = +$("atHigh").value, low = +$("atLow").value, sell = now && now.trade ? now.sellPct : null;
    if (low >= high) { alert("NOT changed. The low number must be under the high number."); return; }
    const sellsNow = sell != null && (sell >= high || sell <= low) ? `\nYour side sells for ${sell}% right now, so this will SELL your trade immediately.` : "";
    if (!confirm(`Cash out automatically at ${high}% or ${low}%?${sellsNow}`)) return;
    say("Saving your cash out numbers…");
    const data = await call("exits", { exitHigh: high, exitLow: low });
    if (!data) { alert("NOT changed. " + $("atMsg").textContent); return; }
    if (now && now.auto) { now.auto.exitHigh = data.exitHigh; now.auto.exitLow = data.exitLow; }
    drawExits(data.exitHigh, data.exitLow);
    say(`✅ Cash out set: ${data.exitHigh}% or ${data.exitLow}%.`);
    alert(`✅ CONFIRMED. It went through: the bot now sells at ${data.exitHigh}% or ${data.exitLow}%.`);
    pullNow();
  });
  // Your buy-in price. The setting lives on the server, so it holds while the app is closed.
  let botBuy = null;
  $("atBuy").value = get("atBuy") || 45;
  function drawBuy(on, pct) {
    if (typeof on === "boolean" && typeof pct === "number") botBuy = { on, pct };
    const v = +$("atBuy").value;
    $("atBuyV").textContent = v + "%";
    if (!botBuy) return;
    $("atBuyOn").textContent = `Buy-in price: ${botBuy.on ? "🟢 ON at " + botBuy.pct + "%" : "🔴 OFF"}`;
    $("atBuyNote").textContent = botBuy.on
      ? `Even in the first 2 minutes it buys its own pick at ${botBuy.pct}% or lower, once it is at least 60% sure of that side. If the price never gets there, the normal rules apply.`
      : "Off: it never buys in the first 2 minutes.";
    const differs = botBuy.on && v !== botBuy.pct;
    if ($("atBuySet").style) $("atBuySet").style.display = differs ? "" : "none";
    $("atBuySet").textContent = `Change buy-in to ${v}%`;
  }
  async function sendBuy(on) {
    if (noPin() || !botBuy) return;
    const data = await call("buyin", { on, pct: +$("atBuy").value });
    if (!data) { alert("NOT changed. " + $("atMsg").textContent); return; }
    if (now && now.auto) { now.auto.buyInOn = data.buyInOn; now.auto.buyInPct = data.buyInPct; }
    drawBuy(data.buyInOn, data.buyInPct);
    alert(data.buyInOn ? `Buy-in price is ON at ${data.buyInPct}%.` : "Buy-in price is OFF.");
    pullNow();
  }
  $("atBuy").addEventListener("input", () => { put("atBuy", $("atBuy").value); drawBuy(); });
  $("atBuyOn").addEventListener("click", () => sendBuy(!(botBuy && botBuy.on)));
  $("atBuySet").addEventListener("click", () => sendBuy(true));
  // Skip rules. Saved on the server, so they hold while the app is closed.
  let botSkip = null;
  $("atMin").value = get("atMin") || 70;
  $("atFrom").value = get("atFrom") || 5;
  function drawSkip(s) {
    if (s && typeof s.minOn === "boolean") botSkip = { minOn: s.minOn, minPct: s.minPct, checkOn: s.checkOn, startOn: s.startOn, startMin: s.startMin };
    const v = +$("atMin").value;
    $("atMinV").textContent = v + "%";
    if (!botSkip) return;
    $("atMinOn").textContent = `Minimum sure: ${botSkip.minOn ? "🟢 ON at " + botSkip.minPct + "%" : "🔴 OFF"}`;
    $("atMinNote").textContent = botSkip.minOn
      ? `It only buys when its pick is at least ${botSkip.minPct}% sure. Weaker rounds are skipped, even after minute 3.`
      : "Off: after minute 3 it buys its pick however sure it is.";
    const differs = botSkip.minOn && v !== botSkip.minPct;
    if ($("atMinSet").style) $("atMinSet").style.display = differs ? "" : "none";
    $("atMinSet").textContent = `Change minimum to ${v}%`;
    const f = +$("atFrom").value;
    $("atFromV").textContent = "minute " + f;
    $("atFromOn").textContent = `Earliest buy time: ${botSkip.startOn ? "🟢 ON at minute " + botSkip.startMin : "🔴 OFF"}`;
    $("atFromNote").textContent = botSkip.startOn
      ? `No buying before minute ${botSkip.startMin} of a round, even at your buy-in price. It keeps studying while it waits.`
      : "Off: it can buy from minute 2, as before.";
    const moved = botSkip.startOn && f !== botSkip.startMin;
    if ($("atFromSet").style) $("atFromSet").style.display = moved ? "" : "none";
    $("atFromSet").textContent = `Change to minute ${f}`;
    $("atCheckOn").textContent = `Price check: ${botSkip.checkOn ? "🟢 ON" : "🔴 OFF"}`;
    $("atCheckNote").textContent = botSkip.checkOn
      ? "It only buys when its chance is higher than Kalshi's price plus the fee. Many rounds may be skipped."
      : "Off: it buys without comparing its chance to the price.";
  }
  async function sendSkip(change, said) {
    if (noPin() || !botSkip) return;
    const data = await call("filters", change);
    if (!data) { alert("NOT changed. " + $("atMsg").textContent); return; }
    if (now && now.auto) Object.assign(now.auto, { minOn: data.minOn, minPct: data.minPct, checkOn: data.checkOn, startOn: data.startOn, startMin: data.startMin });
    drawSkip(data);
    alert(said(data));
    pullNow();
  }
  const saidMin = d => (d.minOn ? `Minimum sure level is ON at ${d.minPct}%.` : "Minimum sure level is OFF.");
  $("atMin").addEventListener("input", () => { put("atMin", $("atMin").value); drawSkip(); });
  $("atMinOn").addEventListener("click", () => sendSkip({ minOn: !(botSkip && botSkip.minOn), minPct: +$("atMin").value }, saidMin));
  $("atMinSet").addEventListener("click", () => sendSkip({ minPct: +$("atMin").value }, saidMin));
  $("atCheckOn").addEventListener("click", () => sendSkip({ checkOn: !(botSkip && botSkip.checkOn) }, d => `Price check is ${d.checkOn ? "ON" : "OFF"}.`));
  const saidFrom = d => (d.startOn ? `Earliest buy time is ON: minute ${d.startMin}.` : "Earliest buy time is OFF.");
  $("atFrom").addEventListener("input", () => { put("atFrom", $("atFrom").value); drawSkip(); });
  $("atFromOn").addEventListener("click", () => sendSkip({ startOn: !(botSkip && botSkip.startOn), startMin: +$("atFrom").value }, saidFrom));
  $("atFromSet").addEventListener("click", () => sendSkip({ startMin: +$("atFrom").value }, saidFrom));
  // Paper test lab: pretend bets the bot makes by itself, kept in its learner.
  function labHtml(l) {
    if (!l) return "";
    const ranked = [...l.setups].sort((a, b) => (b.returnPct ?? -1e9) - (a.returnPct ?? -1e9));
    const top = ranked[0] && ranked[0].bets ? ranked[0] : null;
    const rows = ranked.map(x => `<li><b>${e(x.name)}</b>${l.best === x.id ? " ⭐" : ""}<br>${x.bets ? `${e(x.wins)} won of ${e(x.bets)} (${e(x.winPct)}%) · ${e(signed(x.profit))} on ${e(money(x.spent))}${x.proven ? " · proven profit so far" : ""}` : "no finished bets yet"}</li>`).join("");
    return `<p><b>Paper test lab</b> (pretend ${e(money(l.stake))} bets at real Kalshi prices, ${e(l.rounds)} round(s))<br>${l.picks && l.picks.graded ? `<small>Its picks, now part of what the bot learns: ${e(l.picks.wins)} right, ${e(l.picks.losses)} wrong (${e(l.picks.winRatePct)}%).</small><br>` : ""}<small>${l.best ? "⭐ = best return so far." : `Too early to pick a winner: each needs ${e(l.needed)} bets.`}</small></p>${top ? `<p><small>Best per dollar so far: <b>${e(top.name)}</b> (${e(signed(top.profit))} from ${e(top.bets)} bet(s))${top.bets < l.needed ? ". Too early to trust." : top.returnPct > 0 ? "" : ". Still losing money."}</small></p>` : ""}<ul class="why">${rows}</ul>`;
  }
  // "When do I win?": loaded only when tapped, so the screen does not fetch it every few seconds.
  const whenBtn = $("atWhen"), whenBox = $("atWhenBox");
  function whenHtml(w) {
    const line = x => `<li><b>${e(x.name)}</b>: ${e(x.wins)} won of ${e(x.trades)} (${e(x.winPct)}%) · ${e(signed(x.profit))}${x.few ? " · too few to tell" : ""}</li>`;
    const part = (title, list) => (list.length ? `<p style="margin-bottom:0"><b>${title}</b></p><ul class="why">${list.map(line).join("")}</ul>` : "");
    const head = `<strong>When do I win? (${w.mode === "live" ? "REAL MONEY" : "practice"})</strong>`;
    const hand = w.hand.trades ? `<ul class="why">${line(w.hand)}</ul>` : "";
    if (!w.all.trades) return `${head}<p>No finished bot trades on this account yet.</p>${hand}`;
    return `${head}<ul class="why">${line(w.all)}</ul>${part("By minute it bought", w.minute)}${part("By price it paid", w.price)}${part("By time of day (your time)", w.hour)}${hand}<p><small>Lines with under ${e(w.few)} trades can be luck. Judge by the money, not only the win %.</small></p>`;
  }
  whenBtn.addEventListener("click", async () => {
    if (whenBox.style.display !== "none") { whenBox.style.display = "none"; whenBtn.textContent = "When do I win?"; return; }
    whenBox.style.display = ""; whenBtn.textContent = "Close report"; whenBox.textContent = "Loading…";
    try {
      let tz = "";
      try { tz = Intl.DateTimeFormat().resolvedOptions().timeZone || ""; } catch (_) { }
      const res = await fetch(`${API_BASE}/api/autotrade/when?tz=${encodeURIComponent(tz)}${chosen ? "&mode=" + chosen : ""}&_=${Date.now()}`, { cache: "no-store" });
      const w = await res.json();
      if (!res.ok) throw new Error(w.error || "Not available right now.");
      whenBox.innerHTML = whenHtml(w);
    } catch (x) { whenBox.textContent = "Could not load the report: " + x.message; }
  });
  function show(s) {
    drawBuy(s.buyInOn, s.buyInPct);
    drawSkip(s);
    drawWait(s.priceWait, s.exitHigh);
    drawExits(s.exitHigh, s.exitLow);
    $("atMode").textContent = s.mode === "live" ? "REAL MONEY" : "PRACTICE";
    const r = s.record;
    const rows = s.recent.map(t => `<li>${e(new Date(t.at).toLocaleString())}: ${e(t.direction)}${t.manual ? " · bought by you" : t.added ? " · you added money" : ""} · ${e(money(t.cost + t.fee))} · ${t.status === "settled" ? (t.won ? "RIGHT " : "WRONG ") + e(signed(t.pnl)) + (t.exit ? " · cashed out " + e(t.exit) : "") : e(t.status === "open" ? "open" : t.status === "unconfirmed" ? "not confirmed yet" : t.status)}${t.review ? `<br><small>${e(t.review)}</small>` : ""}</li>`).join("");
    $("atOut").innerHTML = `<strong>${s.enabled ? "RUNNING" : "PAUSED"} · ${s.mode === "live" ? "REAL MONEY" : "practice (mock money)"}</strong>
      <p>${e(s.note)}</p>
      ${["live", "demo"].map(a => { const x = s.accounts[a]; return `<p><b>${a === "live" ? "Real account" : "Demo account"}${s.mode === a ? " (bot trades this one)" : ""}</b><br>Money left: ${x.balance == null ? e("not shown: " + x.why) : e(money(x.balance))}<br>Total ${a === "live" ? "real" : "demo"} trades: ${e(x.record.tested)}<br>Wins: ${e(x.record.right)}${x.record.tested ? " (" + e(x.record.rightPct) + "%)" : ""} · Losses: ${e(x.record.wrong)}${x.record.tested ? " (" + e(x.record.wrongPct) + "%)" : ""}<br>Total profit/loss: ${e(signed(x.total))}<br>Last 7 days: ${e(signed(x.week.pnl))} (${e(x.week.trades)} trades)</p>`; }).join("")}
      ${s.enabled ? `<p><small>${e(money(s.perTrade))} per trade · daily loss limit ${s.dailyLimit == null ? "none" : e(money(s.dailyLimit))} · one trade per Kalshi round · cash out at ${e(s.exitHigh)}% or ${e(s.exitLow)}%</small></p>` : ""}
      <p><b>Its own trades:</b> ${r.tested ? `${e(r.right)} right and ${e(r.wrong)} wrong out of ${e(r.tested)} tested<br>${e(r.rightPct)}% right · ${e(r.wrongPct)}% wrong<br>Spent ${e(money(r.staked))} · fees ${e(money(r.fees))} · profit/loss ${e(signed(r.pnl))}<br>Cashed out high ${e(r.cashedHigh || 0)} · low ${e(r.cashedLow || 0)}` : "no finished trades yet"}${s.waiting ? `<br>${e(s.waiting)} waiting for a result` : ""}</p>
      ${s.scorecard ? `<p><b>Cash-out scorecard:</b> ${s.scorecard.trades ? `${e(s.scorecard.trades)} finished trade(s)<br>With cash-outs: ${e(signed(s.scorecard.actual))}<br>If all held to the end: ${e(signed(s.scorecard.held))}<br>Cashed out early ${e(s.scorecard.cashedOut)}: helped ${e(s.scorecard.cashOutHelped)}, cost you ${e(s.scorecard.cashOutCost)}` : "no finished trades to compare yet"}</p>` : ""}
      ${labHtml(s.lab)}
      <p><small>Today: ${e(signed(s.today.net))} from finished trades</small></p>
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
    if (data) active = chosen;
    else if (verified) { chosen = active; mark(); }   // the switch was refused: don't leave the refused account ticked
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
  // The status box used to change only when a button was pressed, so it showed old messages. After the PIN is
  // accepted it now reads the status again every 10 seconds (reading only: it changes nothing).
  setInterval(async () => {
    const pin = $("atPin").value;
    if (!verified || !pin || document.hidden) return;
    try {
      const res = await fetch(`${API_BASE}/api/autotrade/status`, {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ pin })
      });
      if (res.status === 401 || res.status === 429) { verified = false; return; }
      if (res.ok) { const data = await res.json(); if (verified) show(data); }
    } catch (_) {}
  }, 10000);
  $("atPin").addEventListener("input", () => { verified = false; say(""); });
  $("atWait").addEventListener("click", async () => {
    if (noPin() || waitOn == null) return;
    const data = await call("wait", { on: !waitOn });
    if (data) say(`Wait for better price is now ${data.priceWait ? "ON" : "OFF"}.`); else alert($("atMsg").textContent);
  });
  $("atStart").addEventListener("click", async () => {
    if (!chosen) { tell("First pick Demo or Real money above."); return; }
    if (!verified) { tell("Type your PIN and press Enter first."); return; }
    const per = +$("atPer").value, lim = $("atNoLim").checked ? null : +$("atLim").value;
    if (chosen === "live" && !confirm(`REAL MONEY: $${per} per trade, one trade every 15-minute round, daily loss limit ${lim == null ? "NONE" : "$" + lim}. Start?`)) return;
    await call("start", { mode: chosen, perTrade: per, dailyLimit: lim, exitHigh: +$("atHigh").value, exitLow: +$("atLow").value }).then(data => {
      if (!data) { alert($("atMsg").textContent); return; }
      const at = data.firstRoundAt ? new Date(data.firstRoundAt).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" }) : null;
      const text = `AUTO TRADING STARTED on ${names[chosen]}.` + (at ? ` It will not trade this round. Next round begins at ${at}; it studies for the first 2 minutes, then buys by minute 3 unless the price is too high.` + (botBuy && botBuy.on ? ` Buy-in price is ON: it can buy in the first 2 minutes at ${botBuy.pct}% or lower.` : "") + (botSkip && botSkip.minOn ? ` It skips rounds under ${botSkip.minPct}% sure.` : "") + (botSkip && botSkip.checkOn ? " Price check is ON, so it also skips rounds priced too high for its chance." : "") + (botSkip && botSkip.startOn ? ` Earliest buy time is ON: no buying before minute ${botSkip.startMin}.` : "") + `` : "");
      say("✅ " + text);
      alert("✅ " + text);
      pullNow();
    });
  });
  $("atPause").addEventListener("click", async () => {
    if (noPin()) return;   // stopping only needs the PIN, not an account pick
    if (await call("pause")) {
      if (now && now.auto) now.auto.on = false;
      drawTimer(); pullNow();
      tell("Paused. Auto trading is off.");
    } else alert($("atMsg").textContent);
  });
  // The trade it is in now. New numbers about every second; the clock counts down every second.
  let now = null, skew = 0, asking = false, got = 0;
  const moved = {};   // key -> { v, arrow }: which way a number went the last time it changed
  const way = (k, v) => { const m = moved[k]; if (v == null) return ""; if (!m) moved[k] = { v, arrow: "" }; else if (v !== m.v) moved[k] = { v, arrow: v > m.v ? " ▲" : " ▼" }; return moved[k].arrow; };
  const usd = v => "$" + Number(v).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const pc = v => (v == null ? "—" : v + "%");
  const cashButton = () => {
    const open = now && now.trade && (now.trade.status === "open" || now.trade.status === "unconfirmed") && Date.now() - got <= 10e3;
    // Always on screen. With nothing to sell it says so.
    $("atCash").textContent = "Cash out now" + (open ? (now.money && now.money.worth != null ? ` (about ${usd(now.money.worth)})` : "") : now && now.trade ? "" : " (no open trade)");
  };
  // Countdown while auto trading is on. Kalshi's 15-minute rounds start on :00, :15, :30 and :45.
  function drawTimer() {
    const a = now && now.auto, box = $("atTimer");
    if (box.style) box.style.display = a ? "" : "none";
    if (!a) return;
    if (Date.now() - got > 10e3) { box.innerHTML = "<strong>⚪ Lost the live connection. Trying again…</strong>"; return; }
    if (!a.on) { box.innerHTML = "<strong>🔴 AUTO TRADING OFF</strong>"; return; }
    const R = 15 * 60e3, t = Date.now() + skew, start = Math.floor(t / R) * R, next = start + R;
    const clock = ms => { const s = Math.max(0, Math.ceil(ms / 1000)); return Math.floor(s / 60) + ":" + String(s % 60).padStart(2, "0"); };
    let line;
    if (a.firstRoundAt && t < a.firstRoundAt) line = a.buyInOn ? `Waiting for the next round. It can buy early at ${a.buyInPct}% or lower.` : "Waiting for the next round. It studies the first 2 minutes, then buys.";
    else if (now.trade) line = "In a trade now.";
    else if (t - start < 2 * 60e3) line = a.buyInOn ? `STUDYING: buys early only if its pick is ${a.buyInPct}% or lower. Normal buying starts in ${clock(start + 2 * 60e3 - t)}.` : `STUDYING: no buying yet. Earliest buy in ${clock(start + 2 * 60e3 - t)}.`;
    else if (t - start < 3 * 60e3) line = `DECIDING: buys its pick by ${clock(start + 3 * 60e3 - t)} from now, unless the price is too high.`;
    else line = "No open trade this round. The RUNNING box says why.";
    box.innerHTML = `<strong>🟢 AUTO TRADING ON · ${a.mode === "live" ? "REAL MONEY" : "DEMO"}</strong>
      <p style="font-size:32px"><b>${clock(next - t)}</b><br><small>left in this round, then the next one starts</small></p><p>${e(line)}</p>`;
  }
  // Shown only while the server is really reading the market (every few seconds). Any stop or lost connection hides it.
  function drawStudy() {
    const s = now && now.auto && now.auto.study, box = $("atStudy");
    const age = s ? Math.max(0, Math.round((Date.now() + skew - s.at) / 1000)) : null;
    const on = age != null && age <= 10 && Date.now() - got <= 4e3;
    if (box.style) box.style.display = on ? "" : "none";
    if (on) $("atStudyNote").textContent = `Last market reading ${age} seconds ago · Bitcoin ${usd(s.price)}${s.volatility == null ? "" : ` · volatility ${s.volatility}/100`}${s.volume == null ? "" : ` · volume ${s.volume}/100`} · keeps going with auto trading off or the app closed`;
  }
  // Kalshi's running round: target, both sides and time left. Always on screen, trading on or off.
  function drawKalshi() {
    const box = $("atKalshi"), head = "<b>KALSHI NOW</b>", line = t => `${head}<p style="margin:2px 0 0">${t}</p>`;
    if (!now || Date.now() - got > 5e3) { box.innerHTML = line("Lost the live connection. Trying again…"); return; }
    const r = now.round, t = Date.now() + skew, left = r ? Math.ceil((Date.parse(r.closeTime) - t) / 1000) : 0;
    if (!r || left <= 0) { box.innerHTML = line("Waiting for Kalshi to open the next round…"); return; }
    const age = Math.max(0, Math.round((t - r.readAt) / 1000)), price = now.btc ? now.btc.price : null;
    const target = r.target == null ? null : Number(r.target), gap = target != null && price != null ? price - target : null;
    box.innerHTML = `${head} · ${Math.floor(left / 60)}:${String(left % 60).padStart(2, "0")} left${age > 3 ? ` · read ${age} s ago` : ""}
      <p style="margin:2px 0 0">Target price: <b>${target == null ? "not posted yet" : e(usd(target))}</b></p>
      <p style="margin:0;font-size:22px">UP <b>${e(pc(r.upPct))}${way("kup", r.upPct)}</b> · DOWN <b>${e(pc(r.downPct))}${way("kdown", r.downPct)}</b></p>
      <p style="margin:0"><small>${price == null ? "Bitcoin price not available" : `Bitcoin ${e(usd(price))}${gap == null ? "" : ` · ${e(usd(Math.abs(gap)))} ${gap >= 0 ? "above" : "below"} the target`}`}</small></p>`;
  }
  function drawNow() {
    drawKalshi();
    if ($("atStudy").style) $("atStudy").style.top = ($("atKalshi").offsetHeight || 0) + "px";   // the study sign sits under it, not over it
    if (!now) return;
    drawStudy();
    if (now.auto) { drawWait(now.auto.priceWait, now.auto.exitHigh); drawExits(now.auto.exitHigh, now.auto.exitLow); drawBuy(now.auto.buyInOn, now.auto.buyInPct); drawSkip(now.auto); }
    drawTimer();
    cashButton();
    drawHand();
    const t = now.trade;
    if (Date.now() - got > 10e3) { $("atNow").innerHTML = "<strong>Current trade</strong><p>Lost the live connection. Trying again…</p>"; return; }
    if (!t) { $("atNow").innerHTML = "<strong>Current trade</strong><p>Not in a trade right now.</p>"; return; }
    const m = now.market, left = Math.max(0, Math.round((Date.parse(t.closeTime) - (Date.now() + skew)) / 1000));
    const target = m && m.target != null ? Number(m.target) : null, price = now.btc ? now.btc.price : null;
    const gap = target != null && price != null ? price - target : null;
    const $$ = v => (v == null ? "—" : e(usd(v)));
    const pm = v => (v == null ? "—" : `<span style="color:${v > 0 ? "#3ddc84" : v < 0 ? "#ff6b6b" : "inherit"}">${v > 0 ? "+" : v < 0 ? "-" : ""}${e(usd(Math.abs(v)))}</span>`);
    const pp = v => (v == null ? "" : ` (${v > 0 ? "+" : ""}${e(v)}%)`);
    const y = now.money;
    // Where you got in: the percent you paid, and Bitcoin at that moment.
    const inPct = t.costPer * 100, inBtc = t.btcIn ?? t.btcAbout, inTarget = t.targetIn ?? target;
    const move = now.sellPct == null ? null : +(now.sellPct - inPct).toFixed(1);
    const entry = `<p style="font-size:20px">You got in at <b>${e(+inPct.toFixed(1))}%</b>${move == null ? "" : ` · now <b>${e(now.sellPct)}%</b> (${move === 0 ? "same" : Math.abs(move) + (move > 0 ? " higher" : " lower")})`}</p>
      ${inBtc == null ? "" : `<p>Bitcoin when you got in: <b>${t.btcIn == null ? "about " : ""}${e(usd(inBtc))}</b>${inTarget == null ? "" : `<br>${e(usd(Math.abs(inBtc - inTarget)))} ${inBtc >= inTarget ? "above" : "below"} the target`}</p>`}`;
    const cash = y ? `<p style="font-size:24px"><b>${y.pnlNow == null ? "—" : (y.pnlNow > 0 ? "WINNING " : y.pnlNow < 0 ? "LOSING " : "EVEN ") + pm(y.pnlNow) + pp(y.pnlPct)}</b><br><small>on this trade right now, after fees</small></p>
      <p>You put in: <b>${$$(y.paid)}</b><br>Worth now if sold: <b>${$$(y.worth)}</b><br>If it wins: <b>${pm(y.ifWin)}</b> · If it loses: <b>${pm(y.ifLose)}</b></p>
      <p>Balance when you pressed Start: <b>${$$(y.startBalance)}</b><br>Cash now: <b>${$$(y.cash)}</b><br>Cash + this trade: <b>${$$(y.total)}</b><br>Since Start: <b>${pm(y.sinceStart)}${pp(y.sinceStartPct)}</b></p>` : "";
    $("atNow").innerHTML = `<strong>IN A TRADE: ${e(t.direction)} · ${t.mode === "live" ? "REAL MONEY" : "DEMO"}</strong>
      <p>${t.status === "unconfirmed" ? "Order not confirmed yet<br>" : ""}${e(t.count)} contract(s) at ${e((t.costPer * 100).toFixed(1))}¢ · paid ${e(usd(t.cost))} + ${e(usd(t.fee))} fee</p>
      ${entry}
      ${cash}
      <p style="font-size:28px"><b>${left ? Math.floor(left / 60) + ":" + String(left % 60).padStart(2, "0") : "Time is up"}</b><br><small>Kalshi time left</small></p>
      <p>Kalshi target price: <b>${target == null ? "—" : e(usd(target))}</b><br>Bitcoin now: <b>${price == null ? "—" : e(usd(price))}${way("btc", price)}</b>${gap == null ? "" : `<br>${e(usd(Math.abs(gap)))} ${gap >= 0 ? "above" : "below"} the target`}</p>
      <p>Kalshi UP: <b>${e(pc(m && m.upPct))}${way("up", m ? m.upPct : null)}</b> · DOWN: <b>${e(pc(m && m.downPct))}${way("down", m ? m.downPct : null)}</b>${m && m.from === "demo" ? " (demo market)" : ""}<br>Your side sells for: <b>${e(pc(now.sellPct))}</b></p>
      ${t.mode === "demo" && now.demoTarget != null && target != null && Number(now.demoTarget) !== target ? `<p>Demo market target (your demo trade uses this): <b>${e(usd(now.demoTarget))}</b></p>` : ""}
      <p><small>Bitcoin is the average of exchange prices, so it can differ a little from Kalshi's own price.${t.mode === "demo" ? " Demo cash-outs use the demo market's sell price." : ""}</small></p>`;
  }
  // ---------- buying by hand, and adding to the trade you are in ----------
  $("atHand").value = get("atHand") || 5;
  const holding = () => (now && now.trade && (now.trade.status === "open" || now.trade.status === "unconfirmed") ? now.trade : null);
  function drawHand() {
    const amt = +$("atHand").value, t = holding();
    $("atHandV").textContent = "$" + amt;
    $("atBuyUp").textContent = t ? `Add $${amt} to your UP trade` : `Buy UP $${amt}`;
    $("atBuyDown").textContent = t ? `Add $${amt} to your DOWN trade` : `Buy DOWN $${amt}`;
    if ($("atBuyUp").style) { $("atBuyUp").style.display = t && t.direction !== "UP" ? "none" : ""; $("atBuyDown").style.display = t && t.direction !== "DOWN" ? "none" : ""; }
    const a = now && now.auto, h = now && now.hand;
    $("atHandNote").textContent = `${a && a.mode === "live" ? "REAL MONEY. " : "Demo (pretend money). "}It asks you to confirm first. Works any time a round is open. Your cash-out numbers count for these too.${t ? ` To buy the other side, cash out first.` : ""}${h && h.tested ? ` Your own buys: ${h.right} right, ${h.wrong} wrong.` : ""}`;
  }
  $("atHand").addEventListener("input", () => { put("atHand", $("atHand").value); drawHand(); });
  let buying = false;
  async function buyByHand(direction) {
    if (buying || noPin()) return;
    buying = true;
    try {
      await pullNow();
      const r = now && now.round, a = now && now.auto;
      if (!r || !a) return tell("The Kalshi round has not loaded yet. Wait a few seconds and tap again.");
      const order = { ticker: r.ticker, mode: a.mode, direction, amount: +$("atHand").value, dailyLimit: $("atNoLim").checked ? null : +$("atLim").value };
      const q = await call("quote", order);
      if (!q) return alert("NOT bought. " + $("atMsg").textContent.replace(/^Not done: /, ""));
      const k = q.quote;
      if (!confirm(`${a.mode === "live" ? "REAL MONEY" : "Demo"}: ${k.adding ? "ADD to your" : "buy"} ${direction}${k.adding ? " trade" : ""} at about ${k.pct}%?\n${k.count} contract(s), about ${usd(k.total)} with the fee.${k.over ? "\n" + k.over : ""}`)) return;
      say("Buying…");
      const data = await call("buy", { ...order, seenPct: k.pct });
      if (!data) return alert("NOT bought. " + $("atMsg").textContent.replace(/^Not done: /, ""));
      const b = data.bought;
      const text = `${b.adding ? "ADDED" : "BOUGHT"} ${direction}: ${b.filled} contract(s) at ${b.pct}%, ${usd(b.spent)} with the fee.${b.filled < b.of ? ` Only ${b.filled} of ${b.of} were for sale.` : ""}${b.adding ? ` You now hold ${b.count}.` : ""}`;
      say("✅ " + text);
      alert("✅ " + text);
      pullNow();
    } finally { buying = false; }
  }
  $("atBuyUp").addEventListener("click", () => buyByHand("UP"));
  $("atBuyDown").addEventListener("click", () => buyByHand("DOWN"));
  $("atCash").addEventListener("click", async () => {
    if (noPin()) return;
    const live = () => now && now.trade && (now.trade.status === "open" || now.trade.status === "unconfirmed");
    if (!live()) await pullNow();          // nothing to sell on screen: look again first
    const t = now && now.trade;
    if (!live()) { alert(now ? "You are not in a trade right now, so there is nothing to cash out." : "Could not read your trade. Check your signal and tap Cash out again."); return; }
    const about = now.money && now.money.worth != null ? ` for about ${usd(now.money.worth)}` : "";
    if (!confirm(`Cash out your ${t.direction} trade (${t.mode === "live" ? "REAL MONEY" : "demo"}) now${about}?`)) return;
    say("Cashing out…");
    const data = await call("cashout", { ticker: t.ticker, mode: t.mode });
    if (!data) { alert("NOT cashed out. " + $("atMsg").textContent); return; }
    const c = data.cashed;
    const text = c.filled < c.of ? `Sold ${c.filled} of ${c.of}. Tap Cash out again for the rest.` : `CASHED OUT.${c.pnl == null ? "" : ` ${c.pnl >= 0 ? "Won" : "Lost"} ${usd(Math.abs(c.pnl))} after fees.`}`;
    say("✅ " + text);
    alert("✅ " + text);
    pullNow();
  });
  async function pullNow() {
    if (asking) return;
    asking = true;
    try {
      const res = await fetch(`${API_BASE}/api/autotrade/live`);
      if (res.ok) { now = await res.json(); got = Date.now(); skew = (now.now || got) - got; drawNow(); }
    } catch (_) {}
    asking = false;
  }
  setInterval(() => { if (document.hidden) return; pullNow(); drawNow(); }, 1000);
  pullNow();
  setInterval(() => { if (!document.hidden) verified ? call("status") : view(); }, 15000);
  mark();
  view();
})();
