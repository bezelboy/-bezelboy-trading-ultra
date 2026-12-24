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
    const response = await fetch(API_BASE + path + (path.includes("?") ? "&" : "?") + "_=" + Date.now(), { cache: "no-store" });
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
      ${sharedHtml(d.shared, d.direction)}
      <p>Indicator agreement ${escapeHtml(d.score ?? 0)}%. This is not a win probability. Paper-test first.</p>`;
  } catch (error) {
    result.innerHTML = `<strong>NO DATA / NO SIGNAL</strong><p>${escapeHtml(error.message)}</p>`;
  }
});

// What the rest of the bot knows about the running Kalshi round (BTC only), next to the Analyze and Scan results.
function sharedHtml(s, direction) {
  if (!s) return "";
  const e = v => escapeHtml(v), $ = v => "$" + Number(v).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const side = direction === "BUY" ? "UP" : direction === "SELL" ? "DOWN" : null;
  return `<p><b>What the bot knows this Kalshi round</b> (${e(s.minutesAgo)} min ago)<br>Kalshi call: ${e(s.kalshiCall)} ${e(s.chancePct)}%${s.allIn ? `<br>All-in verdict: ${e(s.allIn)} ${e(s.allInPct)}%` : ""}${s.target ? `<br>Target: ${e($(s.target))}` : ""}${s.expectedPrice ? `<br>Expected at round end: ${e($(s.expectedPrice))}` : ""}${s.reversalPrice ? `<br>Likely reversal price: ${e($(s.reversalPrice))}` : ""}${side ? `<br><b>This signal ${side === s.kalshiCall ? "agrees" : "disagrees"} with the Kalshi call.</b>` : ""}</p>`;
}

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
    scanResult.innerHTML = `<strong>${escapeHtml(headline)}</strong>${tfRows(d.timeframes)}${sharedHtml(d.shared)}<p>${escapeHtml(d.note || "")}</p>`;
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
          const response = await fetch(API_BASE + "/api/scan?symbol=" + encodeURIComponent(sym) + "&_=" + Date.now(), { cache: "no-store" });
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
          ? (t.direction === "BUY" || t.direction === "SELL") : t.watch))}${sharedHtml(d.shared)}</div>`).join("")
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
  result.after(predictButton, predictResult, predictBoard);
}

function ciText(ci) { return ci && ci[0] != null ? ` (95% range ${ci[0]}-${ci[1]}%)` : ""; }

// ---- Real prediction records (from the server's log, checked against real prices) ----
function renderHistory(recent) {
  const el = document.getElementById("history");
  if (!el) return;
  if (!recent.length) {
    el.textContent = "No predictions yet. Tap Predict price direction to log one. Each is checked against the real price when its time ends.";
    return;
  }
  el.innerHTML = recent.slice(0, 10).map(p => {
    const exit = p.exitPrice != null ? " → " + p.exitPrice : "";
    const conf = p.confidence != null ? " · " + (Math.round(p.confidence * 1000) / 10) + "% model confidence" : "";
    return `<div class="tf"><div class="tfhead"><b>${escapeHtml(p.symbol)} · ${escapeHtml(p.interval)}</b><span>${escapeHtml(p.direction)} → ${escapeHtml(p.outcome || "pending")}</span></div>
      <small>${escapeHtml(new Date(p.askedAt).toLocaleString())} · price ${escapeHtml(p.price)}${escapeHtml(exit)}${escapeHtml(conf)}</small></div>`;
  }).join("");
}

async function loadBoard() {
  if (!predictBoard) return;
  try {
    const response = await fetch(API_BASE + "/api/predictions?_=" + Date.now(), { cache: "no-store" });
    const data = await response.json();
    if (!response.ok) throw new Error(data.error || "Scoreboard unavailable");
    renderHistory(data.recent || []);
    const o = data.scoreboard.overall;
    const rows = Object.entries(data.scoreboard.byTimeframe).map(([iv, t]) =>
      `<li>${escapeHtml(iv)}: ${t.wins}W / ${t.losses}L${t.hitRatePct != null ? " · " + t.hitRatePct + "%" : ""}${t.pending ? " · " + t.pending + " pending" : ""}</li>`).join("");
    predictBoard.innerHTML = `<strong>Live scoreboard</strong>
      <p>${o.resolved
        ? `${o.wins} wins / ${o.losses} losses = ${escapeHtml(o.hitRatePct)}%${escapeHtml(ciText(o.ci95))}`
        : "No finished predictions yet."}
      ${o.pending ? `<br>${o.pending} waiting for their time to end` : ""}</p>
      ${rows ? `<ul class="why">${rows}</ul>` : ""}
      <p>Each prediction is checked against the real price when its time is up. Needs ~100 finished predictions to mean much. 50% is a coin flip.</p>`;
  } catch (e) {
    predictBoard.innerHTML = `<strong>Live scoreboard</strong><p>${escapeHtml(e.message)}</p>`;
  }
}


// Kalshi learning block (from kalshi-learn.js): learned lean for this round, record so far, and why recent calls won or lost.
function kalshiLearnHtml(L) {
  if (!L) return "";
  const e = escapeHtml;
  const lean = L.learnedLeanUpPct != null && L.learnedFrom > 0
    ? `Learned lean for this round: <b>${e(L.learnedLeanUpPct >= 50 ? "UP" : "DOWN")}</b> (${e(L.learnedLeanUpPct)}% Up), learned from ${e(L.learnedFrom)} graded predictions.`
    : "No graded Kalshi predictions yet, so nothing is learned. It starts learning after the first round settles.";
  const rec = L.graded ? `Record on Kalshi: ${e(L.wins)} wins, ${e(L.losses)} losses (${e(L.winRatePct)}%).` +
    (L.learnedLeanJudged ? ` Learned lean right ${e(L.learnedLeanRightPct)}% of ${e(L.learnedLeanJudged)}.` : "") : "";
  const list = (arr, label) => arr && arr.length ? `<br><small><b>${label}:</b> ${arr.map(e).join("; ")}</small>` : "";
  const recent = (L.recent || []).map(x => `<li><b>${e(x.outcome)}</b> · called ${e(x.direction)}${x.decidedBy === "learned" ? " (learned call)" : ""}, ${e(x.winner)} won${x.allInOutcome ? ` · all-in said ${e(x.allInDirection)} ${x.allInUpPct != null ? `(${e(Math.max(x.allInUpPct, 100 - x.allInUpPct))}%) ` : ""}- ${e(x.allInOutcome === "WIN" ? "right" : "wrong")}` : ""}${x.minutesLeftWhenCalled != null ? ` · ${e(x.minutesLeftWhenCalled)} min left` : ""} · ${e(new Date(x.askedAt).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" }))}` +
    (x.why ? list(x.why.advantages, "Advantages") + list(x.why.mistakes, "Mistakes") : "") + `</li>`).join("");
  const dec = L.decision && L.decision.reason ? `<br><small><b>${e(L.decision.reason)}</b></small>` : "";
  return `<p><b>Kalshi learning</b>${dec}<br><small>${lean}</small>${rec ? `<br><small>${rec}</small>` : ""}</p>
    ${recent ? `<ul class="why">${recent}</ul>` : ""}`;
}

// Kalshi BTC 15-min section for BTC/USD predictions (from kalshi-flips.js on the server). Used by both prediction cards.
function kalshiHtml(k) {
  if (!k) return "";
  const e = escapeHtml;
  const box = inner => `<div class="kalshi"><b>Kalshi BTC 15 min</b>${inner}</div>`;
  if (k.error) return box(`<p><small>${e(k.error)}</small></p>`);
  const t = iso => iso ? new Date(iso).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" }) : "?";
  const L = k.live;
  const liveHtml = L ? `<p>Market at the moment of this prediction (${e(new Date(L.readAt).toLocaleTimeString())}):<br>
      Up ${e(L.upPct)}% · Down ${e(L.downPct)}%${L.target != null ? ` · target $${e(L.target)}` : ""}<br>
      <small>Round ends ${e(t(L.closeTime))}. So far this round, went past 30% or 40% and came back into 30-40%: Up ${e(L.upTimesDroppedTo30to40SoFar ?? 0)} times, Down ${e(L.downTimesDroppedTo30to40SoFar ?? 0)} times.</small></p>`
    : `<p><small>No open Kalshi round right now.</small></p>`;
  const side = (name, s) => `${name}: came back into 30-40% in ${e(s.roundsItDroppedTo30to40)} rounds, still won ${e(s.flips)}` +
    (s.flipPctWhenItDropped != null ? ` (${e(s.flipPctWhenItDropped)}% of those rounds)` : "") +
    (s.flipPctOfAllRounds != null ? ` · ${e(s.flipPctOfAllRounds)}% of all rounds` : "");
  const C = k.call, TC = k.targetCall;
  const extra = c => {
    if (!c) return "";
    const g = c.edge, p = c.proof;
    return (c.warning ? `<br><small><b>⚠️ ${e(c.warning)}</b></small>` : "") + (g ? `<br><small><b>Edge on ${e(g.side)}:</b> bot ${e(g.botPct)}% vs cost ${e(g.costCents)}¢ + about ${e(g.feeCents)}¢ fee = <b>${g.edgeCents > 0 ? "+" : ""}${e(g.edgeCents)}¢</b> per contract${g.edgeCents > 0 ? " (only if the bot's % is right)" : " (the price is too high for this chance)"}</small>` : "") +
      (p ? `<br><small><b>Proof check:</b> ${e(p.text)}</small>` : "");
  };
  const callHtml = C ? `<div class="kalshi-call">Kalshi call: <b>${e(C.direction)}</b> · ${e(C.chancePct)}% chance BTC finishes ${C.direction === "UP" ? "at or above" : "below"} ${TC && TC.target != null ? "$" + e(TC.target) : "the target"}</div>${extra(C)}<br>
      ${TC && TC.available ? `<small>${e(TC.explain)}</small><br>` : ""}<small>${e(C.reason || "")}</small>
      ${TC && TC.note ? `<br><small>${e(TC.note)}</small>` : ""}`
    : (TC && !TC.available ? `<p><small>${e(TC.reason)}</small></p>` : "");
  const KL = k.learning, MI = k.mainInput;
  const miHtml = MI ? `<p><small><b>Main prediction + Kalshi info:</b> read ${e(MI.read)} Kalshi inputs before deciding · learned from ${e(MI.learnedFrom)} results · ${MI.proven ? `proven to help, moved it ${MI.pushPoints > 0 ? "+" : ""}${e(MI.pushPoints)} pts toward Up` : `not changing the call yet (${e(MI.testedSlots)} of at least ${e(MI.needed)} tested, and it must beat the call without it)`}</small></p>` : "";
  const myHtml = KL ? `<p><small><b>Kalshi call record (your taps):</b> ${KL.graded ? `${e(KL.graded)} graded calls · ${e(KL.wins)} right, ${e(KL.losses)} wrong (${e(KL.winRatePct)}%)` : "no graded calls yet"}${KL.autoCalls && KL.autoCalls.graded ? `<br><b>Automatic calls:</b> ${e(KL.autoCalls.graded)} graded · ${e(KL.autoCalls.wins)} right, ${e(KL.autoCalls.losses)} wrong (${e(KL.autoCalls.winRatePct)}%)` : ""}</small></p>` : "";
  const mo = KL && KL.money, sc = KL && KL.strongCalls, pm = KL && KL.priceMatch;
  const cash = v => (v > 0 ? "+" : v < 0 ? "-" : "") + "$" + Math.abs(v).toFixed(2);
  const moLine = (name, m) => m && m.calls ? `<br>${name}: <b>${e(cash(m.profitDollars))}</b> after fees, on $${e(m.spentDollars.toFixed(2))} spent (${e(m.calls)} calls, won ${e(m.winRatePct)}%)` : "";
  const moRows = mo ? moLine("All-in", mo.allIn) + moLine("Kalshi call", mo.kalshi) : "";
  const moHtml = moRows ? `<p><small><b>Money scoreboard (automatic calls, 1 contract each, not real trades):</b>${moRows}</small></p>` : "";
  const scLine = (name, r) => r && r.graded ? `<br>${name}: ${e(r.wins)} right, ${e(r.losses)} wrong (${e(r.winRatePct)}%)` : "";
  const scRows = sc ? scLine("All-in, your taps", sc.yours.allIn) + scLine("All-in, automatic", sc.auto.allIn) + scLine("Kalshi call, your taps", sc.yours.kalshi) + scLine("Kalshi call, automatic", sc.auto.kalshi) : "";
  const scHtml = sc ? `<p><small><b>Strong calls only (${e(sc.atLeastPct)}% or higher):</b>${scRows || "<br>none graded yet"}</small></p>` : "";
  const pmHtml = pm ? `<p><small><b>Price match with Kalshi:</b> ${pm.rounds < pm.needed ? `collecting, ${e(pm.rounds)} of ${e(pm.needed)} rounds` : pm.used ? `correcting by ${e(cash(pm.offset))} (${e(pm.rounds)} rounds)` : `no steady gap found, no correction (${e(pm.rounds)} rounds)`}</small></p>` : "";
  const bt = KL && KL.bestTime ? KL.bestTime.filter(b => b.rounds) : [];
  const btHtml = bt.length ? `<p><small><b>Best time to call (all-in, one call per round):</b><br>${bt.map(b => `${e(b.label)}: right ${e(b.rightPct)}% of ${e(b.rounds)}`).join("<br>")}</small></p>` : "";
  const tr = k.learning && k.learning.targetCallRecord;
  const trHtml = tr && tr.graded ? `<p><small><b>Target call record:</b> right ${e(tr.rightPct)}% of ${e(tr.graded)} calls` +
      (tr.byChance && tr.byChance.length ? ` · ${tr.byChance.map(b => `${e(b.band)} calls won ${e(b.wonPct)}% (${e(b.calls)})`).join(", ")}` : "") + `</small></p>` : "";
  const st = k.lastHour.stats;
  const rows = k.lastHour.rounds.filter(r => r.winner).map(r => `<li><b>${e(t(r.openTime))}-${e(t(r.closeTime))}</b> · ${e(r.winner)} won<br>
      Up came back into 30-40% ${e(r.upTimesDroppedTo30to40)} times (lowest ${e(r.upLowestPct ?? "?")}%)${r.upFlipped ? " · <b>Up flipped</b>" : ""}<br>
      Down came back into 30-40% ${e(r.downTimesDroppedTo30to40)} times (lowest ${e(r.downLowestPct ?? "?")}%)${r.downFlipped ? " · <b>Down flipped</b>" : ""}
      ${r.source === "minute data" || r.source === "partial" ? "<br><small>From 1-minute data</small>" : ""}</li>`).join("");
  const AI = k.allIn, AR = k.learning && k.learning.allInRecord;
  const TR = AI && AI.trackRecordAtThisLevel;
  const allInHtml = AI ? `<div class="kalshi-allin"><div class="kalshi-call">All-in verdict: <b>${e(AI.direction)}</b> · ${e(AI.chancePct)}% chance</div>${extra(AI)}
      ${AI.closeTime ? `<div class="kalshi-timer-row">Round ends in <b class="kalshi-timer" data-close="${e(AI.closeTime)}">--:--</b> · called with ${e(AI.minutesLeft)} min left</div>` : ""}
      <small>${e(AI.text)}</small><br>
      <small><b>Its record at this level:</b> ${TR && TR.calls ? `its ${e(TR.band)} calls have been right ${e(TR.rightPct)}% (${e(TR.calls)} calls)` : `no graded ${e(TR ? TR.band : "")} calls yet`}</small><br>
      ${k.analyzers ? `<small><b>Analyzer / timeframe scan:</b> ${Object.entries(k.analyzers).map(([tf, a]) => `${e(tf)} ${e(a ? a.direction : "no reading")}`).join(" · ")}</small><br>` : ""}
      ${AI.reversalChancePct != null ? `<small><b>Reversal chance:</b> ${e(AI.reversalChancePct)}% that ${e(AI.aheadNow)} (ahead right now) ends up losing</small><br>` : ""}
      ${AI.kalshiCrowd ? `<small>Kalshi market right now: Up ${e(AI.kalshiCrowd.upPct)}% / Down ${e(AI.kalshiCrowd.downPct)}% (shown for comparison only, NOT used)</small>` : ""}
      ${(AI.steps || []).length ? `<ul class="why">${AI.steps.map(st => `<li><b>${e(st.step)}:</b> ${e(st.detail)}${st.pushes && st.pushes.length ? `<br><small>${st.pushes.map(x => `${e(x.input)} ${x.pushPts > 0 ? "+" : ""}${e(x.pushPts)} pts`).join(", ")}</small>` : ""}</li>`).join("")}</ul>` : ""}
      ${AI.biggestPushes && AI.biggestPushes.length ? `<small>Biggest learned pushes: ${AI.biggestPushes.map(x => `${e(x.input)} ${x.pushPts > 0 ? "+" : ""}${e(x.pushPts)} pts toward Up`).join(", ")}</small><br>` : ""}
      <small><b>All-in record (your taps):</b> ${AR && AR.graded ? `${e(AR.right)} right, ${e(AR.wrong)} wrong (${e(AR.rightPct)}%)${AR.graded > 100 ? ` · last 100: ${e(AR.last100RightPct)}%` : ""}` : "no graded rounds yet"}${k.learning && k.learning.allInAutoRecord && k.learning.allInAutoRecord.graded ? `<br><b>All-in automatic:</b> ${e(k.learning.allInAutoRecord.right)} right, ${e(k.learning.allInAutoRecord.wrong)} wrong (${e(k.learning.allInAutoRecord.rightPct)}%)` : ""}</small></div>` : "";
  return box(`${allInHtml}${callHtml}${miHtml}${myHtml}${scHtml}${moHtml}${pmHtml}${btHtml}${trHtml}${liveHtml}
    ${k.last45Min ? `<p><b>Last 45 min (${e(k.last45Min.stats.finishedRounds)} finished rounds)</b><br>
      <small>${side("Up", k.last45Min.stats.up)}</small><br>
      <small>${side("Down", k.last45Min.stats.down)}</small></p>` : ""}
    <p><b>Last hour (${e(st.finishedRounds)} finished rounds)</b><br>
      <small>${side("Up", st.up)}</small><br>
      <small>${side("Down", st.down)}</small></p>
    ${rows ? `<ul class="why">${rows}</ul>` : "<p><small>No finished rounds in the last hour yet.</small></p>"}
    ${kalshiLearnHtml(k.learning)}
    <p><small>${e(k.priceMeaning)} ${e(k.countMeaning || "")} ${e(k.flipMeaning)}</small></p>`);
}
(function () {
  const css = document.createElement("style");
  css.textContent = `.kalshi-timer-row{font-size:13px;margin:2px 0 4px}.kalshi-timer{color:var(--accent)}.kalshi-allin{border-bottom:1px solid var(--line);padding-bottom:8px;margin-bottom:6px}.kalshi-call{font-size:17px;margin:6px 0 2px}.kalshi{border:1px solid var(--line);border-radius:12px;padding:10px 12px;margin-top:8px;text-align:left}`;
  document.head.appendChild(css);
  // Live countdown for every Kalshi round timer on the page.
  setInterval(() => {
    document.querySelectorAll(".kalshi-timer").forEach(el => {
      const ms = Date.parse(el.dataset.close) - Date.now();
      if (!(ms > 0)) { el.textContent = "round over"; return; }
      const m = Math.floor(ms / 60e3), sec = Math.floor((ms % 60e3) / 1000);
      el.textContent = m + ":" + String(sec).padStart(2, "0");
    });
  }, 1000);
})();

if (predictButton) predictButton.addEventListener("click", async () => {
  const symbol = document.getElementById("asset").value;
  const interval = document.getElementById("interval").value;
  try {
    const d = await callApi(
      `/api/predict?symbol=${encodeURIComponent(symbol)}&interval=${encodeURIComponent(interval)}`,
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
    predictResult.innerHTML = `
      <div class="direction">${escapeHtml(d.direction)}</div>
      <strong>${escapeHtml(d.symbol)} · ${escapeHtml(d.interval)} · ${escapeHtml(d.confidencePct)}% model confidence</strong>
      <p>Price now: ${escapeHtml(d.currentPrice)}${d.priceSource ? `<br><small>${escapeHtml(d.priceSource)}${d.priceFetchedAt ? " · " + escapeHtml(new Date(d.priceFetchedAt).toLocaleTimeString()) : ""}</small>` : ""}<br>${escapeHtml(d.direction === "UP" ? "Expected ABOVE" : "Expected BELOW")} that price at ${escapeHtml(new Date(d.resolvesAt).toLocaleTimeString())}</p>
      ${kalshiHtml(d.kalshi)}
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
