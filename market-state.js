// Market state meter + "Predict direction + reversal chance" button. Adds its own buttons and result boxes, so
// index.html needs no changes.
//   - "Check market state" (above "Analyze market"): stable <-> volatile meter with whipsaw, volume and live movement,
//     real data only, a fresh live price on every tap.
//   - "Predict direction + reversal chance" (under the "Predict price direction" result): runs the same direction
//     prediction first, then shows the direction's accuracy and the chance price ends on the other side of the entry price.
//     The "Predict price direction" button stays exactly as it was.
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
    .meter-old{opacity:.55}
    .rv-num{font-size:35px;font-weight:900;color:var(--accent);margin:6px 0 0}
    .rv-eff{font-weight:800;white-space:nowrap}`;
  document.head.appendChild(css);

  // ======================= Market state meter =======================
  const button = document.createElement("button");
  button.id = "marketState";
  button.className = "primary";
  button.textContent = "Check market state";
  const box = document.createElement("div");
  box.id = "marketStateResult";
  box.className = "result";
  box.setAttribute("aria-live", "polite");
  box.innerHTML = `<strong>No market-state reading yet</strong><p>Tap the button to see how stable or volatile this market is, how much is trading, and how price is moving right now, each with the reason why. It uses real exchange data and a fresh live price from the moment you tap. If something cannot be measured it says so instead of showing a made-up number.</p>`;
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
         <small>Live price ${esc(m.price)} from ${esc(m.priceSource)} · fetched ${esc(new Date(m.priceFetchedAt).toLocaleTimeString())}</small>
         <small>Last 1m ${esc(f(ch.last1m))} · 5m ${esc(f(ch.last5m))} · 15m ${esc(f(ch.last15m))} · path ${esc(m.shape)}</small>
         ${list(m.why)}`
      : `<small>${esc(m.reason || "Movement unavailable.")}</small>`;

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
      <p class="note">${esc(d.note || "")}<br>${esc(d.candlesUsed)} real candles from ${esc(src.candles || d.dataSource || "")}${src.livePrice ? " · live price from " + esc(src.livePrice) : " · no live price could be fetched"} · newest candle ${esc(new Date(d.lastCandleAt).toLocaleTimeString())} (${esc(d.dataAgeMinutes)} min old) · checked ${esc(new Date(d.checkedAt).toLocaleTimeString())}</p>`;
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

  // ======================= Predict direction + reversal chance =======================
  const rvButton = document.createElement("button");
  rvButton.id = "predictReversal";
  rvButton.className = "primary";
  rvButton.textContent = "Predict direction + reversal chance";
  const rvBox = document.createElement("div");
  rvBox.id = "predictReversalResult";
  rvBox.className = "result";
  rvBox.setAttribute("aria-live", "polite");
  rvBox.innerHTML = `<strong>No reversal reading yet</strong><p>Tap to get the direction call first (exactly like Predict price direction), then how accurate that direction has really been, and the chance price ends on the other side of the entry price. The reversal chance never changes the direction.</p>`;
  const predictResultEl = document.getElementById("predictResult");
  if (predictResultEl) predictResultEl.after(rvButton, rvBox); else box.after(rvButton, rvBox);

  const pctOrNA = v => (v == null ? "n/a" : v + "%");
  const sgn = v => (v > 0 ? "+" : "") + v;

  // Most likely reversal price + the levels this market has really turned at before (from /api/predict-reversal -> reversal.priceLevels).
  function recentRows(rm, interval) {
    if (!rm) return "";
    if (!rm.available) return `<small>Counts on the market: ${esc(rm.reason)}</small>`;
    const w = x => !x ? "n/a" : x.tooFew ? "too few candles in that window" : x.visits ? `${esc(x.turned)} of ${esc(x.visits)} = ${esc(x.turnedPct)}%` : "price did not come here";
    return `<small><b>What really happened on the market (its own candles, not your predictions):</b></small><ul class="why">${rm.levels.map(z => `<li><b>${esc(z.price)}</b> (${esc(z.type)})<br>${esc(interval || "your timeframe")} candles · past hour: ${w(z.onYourTimeframe.pastHour)} · past 24 h: ${w(z.onYourTimeframe.past24Hours)}<br>1-minute candles · past hour: ${w(z.oneMinute.pastHour)} · past 24 h: ${w(z.oneMinute.past24Hours)}</li>`).join("")}</ul>`;
  }
  // "Out of N tested: X right, Y wrong, Z% right" for each distance from the named price.
  function hitLines(h) {
  function learnLine(l) {
    if (!l) return "";
    const t = l.learnedFrom < l.needed ? `learning, ${l.learnedFrom} of ${l.needed} finished predictions` :
      l.used ? `learned from ${l.learnedFrom} finished predictions: moved ${l.dollars > 0 ? "+" : ""}${l.dollars} dollars (in testing, within $25 went ${l.test.within25Before} to ${l.test.within25After} and within $50 ${l.test.within50Before} to ${l.test.within50After} of ${l.test.tested})` :
      `checked ${l.learnedFrom} finished predictions: moving the price would not have landed more within $25 / $50, so not moved`;
    return `<small><b>Learning:</b> ${esc(t)}</small>`;
  }
    const row = (name, x) => !x ? "" : `<br><b>${esc(name)}:</b> out of ${esc(h.tested)} tested, ${esc(x.count)} right and ${esc(h.tested - x.count)} wrong (${esc(x.pct)}% right)`;
    const side = (up, down) => !up || !down ? "" : `<br>&nbsp;&nbsp;higher ${esc(up.count)} (${esc(up.pct)}%) · lower ${esc(down.count)} (${esc(down.pct)}%)`;
    return row("Direct (within $1)", h.direct) + row("Exact to the cent", h.exact) + row("Within $50", h.within50) + side(h.higher50, h.lower50) +
      row("Within $25", h.within25) + side(h.higher25, h.lower25);
  }

  function endSection(e) {
    if (!e) return "";
    if (!e.available) return section("Expected price at the end", `<small>${esc(e.reason)}</small>`);
    const h = e.hits;
    const hits = !h ? "" : !h.tested ? `<small>How close it lands: no finished predictions on this timeframe yet.</small>`
      : `<small><b>How close it has landed (this timeframe):</b>${hitLines(h)}</small>`;
    return section("Expected price at the end", `<div class="rv-num">${esc(e.expectedPrice)}</div><div class="meter-label">Likely range ${esc(Math.min(...e.range))} to ${esc(Math.max(...e.range))}</div>${hits}${learnLine(e.learning)}<small>${esc(e.meaning)}</small>${e.learnedScale && e.learnedScale !== 1 ? `<small>Adjusted by ${esc(e.learnedScale)}x from what finished predictions on this market showed.</small>` : ""}${e.scoreboardCheck ? `<small><b>${esc(e.scoreboardCheck.state === "proven" ? "Proven" : e.scoreboardCheck.state === "notBeating" ? "Not beating a guess" : "Unproven")}:</b> ${esc(e.scoreboardCheck.text)}</small>` : ""}`);
  }
  function priceSection(pl, d_interval) {
    if (!pl) return "";
    if (!pl.available) return section("Reversal price", `<small>${esc(pl.reason || "Not available right now.")}</small>`);
    const m = pl.mostLikelyReversalPrice;
    const lvl = z => `<li><b>${esc(z.price)}</b> (${esc(z.type)}) · price came here ${esc(z.timesPriceCameHere)} times, turned ${esc(z.timesItTurned)} · ${esc(z.distancePct)}% away</li>`;
    const f = pl.ifTheCallFails;
    const rh = pl.hits;
    const revHits = !rh ? "" : !rh.tested ? `<small>How close price turns to it: counting starts with predictions that finish from now on.</small>`
      : `<small><b>How close price has turned to it (this timeframe):</b>${hitLines(rh)}</small>`;
    return section("Reversal price", `
      ${revHits}
      ${learnLine(pl.learning)}
      ${m ? `<div class="rv-num">${esc(m.price)}</div>
        <div class="meter-label">Most likely turning price${m.chanceItTurnsHerePct != null ? " · levels like this turned " + esc(m.chanceItTurnsHerePct) + "%" : ""}</div>
        <small>${esc(m.meaning)} Chance price reaches it before this timeframe ends: about ${esc(m.chanceItReachesThisPct)}%.</small>
        ${m.confirmations && m.confirmations.length ? `<small><b>Why this level ranks first:</b></small><ul class="why">${m.confirmations.map(c => `<li>${esc(c.text)}</li>`).join("")}</ul>` : ""}
        ${m.insideTradingCost ? `<small>Warning: this level is closer than the spread and fees (about ${esc(pl.tradingCostPct)}%), so it is not worth trading on its own.</small>` : ""}` : `<small>${esc(pl.noLevelReason || "No level claimed.")}</small>`}
      ${pl.howOftenLevelsReallyTurn && pl.howOftenLevelsReallyTurn.turnedPct != null ? `<small><b>Longer history:</b> levels like these turned price ${esc(pl.howOftenLevelsReallyTurn.turnedPct)}% of ${esc(pl.howOftenLevelsReallyTurn.laterVisits)} later visits on this market's candles.</small>` : ""}
      ${recentRows(pl.recentMarket, d_interval)}
      ${f ? `<small><b>If this call fails:</b> price has typically ended around ${esc(f.endsAround)} (middle half of cases between ${esc(f.middleHalfRange[0])} and ${esc(f.middleHalfRange[1])}).</small>` : ""}
      ${pl.typicalTurningLevels && pl.typicalTurningLevels.length ? `<small><b>Where it typically turns, nearest first:</b></small><ul class="why">${pl.typicalTurningLevels.map(lvl).join("")}</ul>` : ""}
      ${pl.nearestLevelAgainstTheCall ? `<small>Nearest level on the other side: ${esc(pl.nearestLevelAgainstTheCall.price)} (${esc(pl.nearestLevelAgainstTheCall.type)}, turned ${esc(pl.nearestLevelAgainstTheCall.timesItTurned)} of ${esc(pl.nearestLevelAgainstTheCall.timesPriceCameHere)} visits).</small>` : ""}
      ${pl.session ? `<small>${esc(pl.session.note)} (this hour is at ${esc(pl.session.activityVsNormalPct)}% of normal activity)</small>` : ""}
      ${pl.orderBook && !pl.orderBook.available ? `<small>Order book: ${esc(pl.orderBook.reason)}</small>` : ""}
      ${pl.volumeInFeed === false ? `<small>No real trading volume is available for this market right now (spot forex has none), so volume at price is not used.</small>` : ""}
      ${pl.learnedFromResults ? `<small>Learned from ${esc(pl.learnedFromResults.finishedMoves)} finished predictions here: end-price scale ${esc(pl.learnedFromResults.endPriceScale)}x, reach scale ${esc(pl.learnedFromResults.reachScale)}x.</small>` : ""}
      <small>${esc(pl.note)}</small>`);
  }

  function renderReversal(d) {
    const a = d.directionAccuracy || {}, r = d.reversal || {};
    const acc = [];
    if (a.modelAccuracyOnUnseenCandlesPct != null) acc.push(`On ${esc(a.unseenCandles)} candles the model never saw, this direction logic was right ${esc(a.modelAccuracyOnUnseenCandlesPct)}% of the time${a.ci95 ? " (95% range " + esc(a.ci95[0]) + "-" + esc(a.ci95[1]) + "%)" : ""}.`);
    if (a.accuracyAtThisConfidencePct != null) acc.push(`At this confidence level it was right ${esc(a.accuracyAtThisConfidencePct)}% (${esc(a.callsAtThisConfidence)} calls).`);
    acc.push(a.liveResolvedPredictions ? `Live predictions for this pair and timeframe: ${esc(a.liveHitRatePct)}% right over ${esc(a.liveResolvedPredictions)} finished.` : "No finished live predictions yet for this pair and timeframe.");
    acc.push("50% is a coin flip.");
    const factors = (r.factors || []).map(x => `<li><span class="rv-eff">${esc(sgn(x.effectPoints))} pts</span> · <b>${esc(x.name)}:</b> ${esc(x.detail)}</li>`).join("");
    const reasons = (d.reasons || []).map(x => `<li>${esc(x)}</li>`).join("");
    const learn = r.learned && r.learned.used ? `Learned from ${esc(r.learned.resultsLearnedFrom)} real finished predictions, phased in ${esc(r.learned.phasedInPct)}%.` : "Nothing learned yet for the reversal chance: starting weights are in use until real results come in.";
    rvBox.innerHTML = `
      <div class="direction">${esc(d.direction)}</div>
      <strong>${esc(d.symbol)} · ${esc(d.interval)} · ${esc(d.confidencePct)}% model confidence</strong>
      <p>Price now: ${esc(d.currentPrice)}${d.priceSource ? `<br><small>${esc(d.priceSource)}${d.priceFetchedAt ? " · " + esc(new Date(d.priceFetchedAt).toLocaleTimeString()) : ""}</small>` : ""}<br>${esc(d.direction === "UP" ? "Expected ABOVE" : "Expected BELOW")} that price at ${esc(new Date(d.resolvesAt).toLocaleTimeString())}</p>
      ${d.priceWarning ? `<p>${esc(d.priceWarning)}</p>` : ""}
      ${typeof kalshiHtml === "function" ? kalshiHtml(d.kalshi) : ""}
      <div class="meter-parts">
        ${section("Accuracy of this direction", `<small>${acc.join(" ")}</small><small><b>${esc(d.grade)}</b> · ${esc(d.verdict)}</small>`)}
        ${section("Reversal chance", `
          <div class="rv-num">${esc(r.chancePct)}%</div>
          <div class="meter-label">${esc(r.label)}</div>
          <small>Chance price ends on the other side of the entry price (the scoreboard counts that as a loss). The model alone said ${esc(r.modelAlonePct)}%; conditions moved it to ${esc(r.chancePct)}%.${r.marketStateUsed ? "" : " The market state could not be read this time, so only the model, strategies and higher timeframe were used."}</small>
          <ul class="why">${factors}</ul>
          <small>${esc(learn)}</small>
          <small>${esc(r.meaning || "")}</small>`)}
        ${endSection(r.priceLevels && r.priceLevels.expectedEnd)}
        ${priceSection(r.priceLevels, d.interval)}
        ${reasons ? section("Why this direction", `<ul class="why">${reasons}</ul>`) : ""}
      </div>
      <p class="note">${d.logged ? "Logged to the live scoreboard." : "Already logged a moment ago."} The direction was decided first and the reversal chance cannot change it. Not a guarantee. Paper-test first.</p>`;
  }

  rvButton.addEventListener("click", async () => {
    const symbol = assetEl.value, interval = intervalEl.value;
    rvButton.disabled = true;
    rvButton.textContent = "Predicting direction first…";
    const hint = setTimeout(() => { rvButton.textContent = "Server waking up, can take up to a minute…"; }, 8000);
    try {
      const response = await fetch(`${BASE}/api/predict-reversal?symbol=${encodeURIComponent(symbol)}&interval=${encodeURIComponent(interval)}&_=${Date.now()}`, { cache: "no-store" });
      const d = await response.json();
      if (!response.ok) throw new Error(d.error || "Prediction unavailable");
      if (d.direction === "NO DATA") rvBox.innerHTML = `<strong>NO DATA</strong><p>${esc(d.error || "No prediction made.")}</p>`;
      else renderReversal(d);
    } catch (e) {
      rvBox.innerHTML = `<strong>NO PREDICTION</strong><p>${esc(e.message)}</p>`;
    } finally {
      clearTimeout(hint);
      rvButton.disabled = false;
      rvButton.textContent = "Predict direction + reversal chance";
    }
    if (typeof loadBoard === "function") loadBoard(); // refresh the live scoreboard and history
  });
})();