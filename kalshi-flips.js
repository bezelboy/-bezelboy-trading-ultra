// Kalshi BTC 15-min flip tracker (series KXBTC15M).
//
// For every 15-min round, separately (rounds are never mixed):
//   - how many times the UP side went past 30% or 40% and came back into 30-40% (anywhere from 30% to 40%)
//   - how many times the DOWN side did the same
//   - which side won (settled at 100%)
//   - "flipped": that side came back into 30-40% during the round and still won
// Then the percentage of rounds each side flipped.
//
// Prices are the BUY price of each side (what you pay when you press Up or Down): Up = yes ask, Down = no ask.
// Rounds are watched live every few seconds while the server is awake. Rounds missed while the server slept are
// filled in from Kalshi's 1-minute price history (marked "minute data").
//
// Endpoint: /api/kalshi-flips            -> live round + each round + flip percentages (last hour and all kept)
// Used by learner.js: snapshot() is attached to BTC/USD predictions as "kalshi".

const fs = require("fs");
const path = require("path");

const SERIES = "KXBTC15M";
const BASES = ["https://api.elections.kalshi.com/trade-api/v2", "https://external-api.kalshi.com/trade-api/v2"];
const POLL_MS = 5000;
const BAND_LO = 30, BAND_HI = 40;
const KEEP = 300;
const FILE = path.join(__dirname, "kalshi-rounds.json");
const UP_URL = process.env.UPSTASH_REDIS_REST_URL, UP_TOKEN = process.env.UPSTASH_REDIS_REST_TOKEN, UP_KEY = "bezelboy_kalshi_rounds";

let rounds = {};          // ticker -> round
let live = null;          // last live reading of the open round
const tracking = {};      // ticker -> { upIn, downIn, upPrev, downPrev } for live dip counting

const pct = v => (v == null || v === "" || isNaN(Number(v)) ? null : +(Number(v) * 100).toFixed(1));
const inBand = v => v != null && v >= BAND_LO && v <= BAND_HI;

async function kget(p) {
  let lastErr;
  for (const base of BASES) {
    try {
      const r = await fetch(base + p, { headers: { Accept: "application/json" } });
      if (!r.ok) { lastErr = new Error("Kalshi " + r.status); continue; }
      return await r.json();
    } catch (e) { lastErr = e; }
  }
  throw lastErr || new Error("Kalshi unreachable");
}

// ---------- storage ----------
try { const j = JSON.parse(fs.readFileSync(FILE, "utf8")); if (j && j.rounds) rounds = j.rounds; } catch (_) {}
let saveTimer = null;
let remoteLoaded = !(UP_URL && UP_TOKEN);
function save() {
  const list = Object.values(rounds).sort((a, b) => b.closeTime.localeCompare(a.closeTime)).slice(0, KEEP);
  rounds = Object.fromEntries(list.map(r => [r.ticker, r]));
  const body = JSON.stringify({ rounds });
  try { fs.writeFileSync(FILE, body); } catch (_) {}
  if (!UP_URL || !UP_TOKEN || !remoteLoaded) return;
  clearTimeout(saveTimer);
  saveTimer = setTimeout(async () => {
    try { await fetch(`${UP_URL}/set/${UP_KEY}`, { method: "POST", headers: { Authorization: `Bearer ${UP_TOKEN}` }, body }); } catch (_) {}
  }, 2000);
}
async function loadRemote() {
  if (remoteLoaded) return;
  try {
    const r = await fetch(`${UP_URL}/get/${UP_KEY}`, { headers: { Authorization: `Bearer ${UP_TOKEN}` } });
    const j = await r.json();
    if (!r.ok || !j || j.error) throw new Error("storage read failed");
    if (j && typeof j.result === "string") {
      const remote = JSON.parse(j.result);
      if (remote && remote.rounds) for (const [k, v] of Object.entries(remote.rounds)) if (!rounds[k] || (!rounds[k].winner && v.winner)) rounds[k] = v;
    }
    remoteLoaded = true;
  } catch (_) { const t = setTimeout(loadRemote, 30e3); if (t.unref) t.unref(); }
}

// ---------- rounds ----------
function blankRound(m, source) {
  return {
    ticker: m.ticker,
    target: m.floor_strike ?? null,
    openTime: m.open_time, closeTime: m.close_time,
    source,
    up: { dips: 0, lowestPct: null, flipped: false },
    down: { dips: 0, lowestPct: null, flipped: false },
    winner: null
  };
}

function settle(round, m) {
  if (m.result === "yes") round.winner = "UP";
  else if (m.result === "no") round.winner = "DOWN";
  else return false;
  round.up.flipped = round.up.dips > 0 && round.winner === "UP";
  round.down.flipped = round.down.dips > 0 && round.winner === "DOWN";
  return true;
}

// One live reading. Counts each time a side was OUTSIDE 30-40% (above 40% or below 30%) and came back into 30-40%,
// anywhere from 30% to 40%. Only readings that actually land in 30-40% count, so the jump to 100% / 0% when a round
// settles is never counted. The round's very first reading does not count (it did not come back from anywhere).
const zoneOf = v => (v > BAND_HI ? "above" : v < BAND_LO ? "below" : "in");
function countLive(round, upPct, downPct) {
  const t = tracking[round.ticker] || (tracking[round.ticker] = { upZone: null, downZone: null });
  const step = (side, v, zKey) => {
    if (v == null) return;
    const s = round[side];
    s.lowestPct = s.lowestPct == null ? v : Math.min(s.lowestPct, v);
    const prev = t[zKey], now = zoneOf(v);
    if (prev && prev !== "in" && now === "in") s.dips++;
    t[zKey] = now;
  };
  step("up", upPct, "upZone");
  step("down", downPct, "downZone");
}

async function poll() {
  try {
    const j = await kget(`/markets?series_ticker=${SERIES}&status=open&limit=5`);
    const m = (j.markets || []).sort((a, b) => a.close_time.localeCompare(b.close_time))[0];
    if (m) {
      const upPct = pct(m.yes_ask_dollars), downPct = pct(m.no_ask_dollars);
      // Joined after the round's first minute: earlier drops were not watched, so this round is rebuilt from
      // minute data once it finishes.
      if (!rounds[m.ticker]) rounds[m.ticker] = blankRound(m, Date.now() - Date.parse(m.open_time) < 60e3 ? "live" : "partial");
      const r = rounds[m.ticker];
      // Server slept during the round: moves were missed, so rebuild it from minute data later.
      if (r.source === "live" && r.lastSeen && Date.now() - r.lastSeen > 60e3) r.source = "partial";
      r.lastSeen = Date.now();
      if (r.source === "live" || r.source === "partial") countLive(r, upPct, downPct);
      live = { ticker: m.ticker, target: m.floor_strike ?? null, closeTime: m.close_time, upPct, downPct, readAt: new Date().toISOString() };
    }
    // settle any finished rounds still waiting for a result
    const finished = Object.values(rounds).filter(r => !r.winner && Date.parse(r.closeTime) < Date.now());
    for (const r of finished) if (r.source === "live" && r.lastSeen && Date.parse(r.closeTime) - r.lastSeen > 60e3) r.source = "partial";
    if (finished.some(r => r.source === "partial")) backfill(1);
    const waiting = finished.filter(r => r.source === "live");
    for (const r of waiting.slice(0, 4)) {
      try {
        const mj = await kget(`/markets/${encodeURIComponent(r.ticker)}`);
        if (mj.market && settle(r, mj.market)) delete tracking[r.ticker];
      } catch (_) {}
    }
    save();
  } catch (_) {}
}

// Fill in finished rounds from the last `hours` that were missed while the server slept, from 1-minute price history.
let backfilling = null;
async function backfill(hours = 1) {
  if (backfilling) return backfilling;
  backfilling = (async () => {
    try {
      const j = await kget(`/markets?series_ticker=${SERIES}&status=settled&limit=50`);
      const since = Date.now() - hours * 3600e3;
      for (const m of (j.markets || []).filter(x => Date.parse(x.close_time) >= since)) {
        const have = rounds[m.ticker];
        if (have && have.winner) continue;
        if (have && have.source === "live") { settle(have, m); continue; }
        const r = blankRound(m, "minute data");
        const s = Math.floor(Date.parse(m.open_time) / 1000), e = Math.ceil(Date.parse(m.close_time) / 1000);
        try {
          const cj = await kget(`/series/${SERIES}/markets/${encodeURIComponent(m.ticker)}/candlesticks?start_ts=${s}&end_ts=${e}&period_interval=1`);
          // Same rule from 1-minute data: count when the side was outside 30-40% and came back into it.
          let upZone = null, downZone = null;
          const step = (side, lo, hi, close, prev) => {
            if (lo == null || hi == null) return prev;
            const sd = r[side];
            sd.lowestPct = sd.lowestPct == null ? lo : Math.min(sd.lowestPct, lo);
            const touched = lo <= BAND_HI && hi >= BAND_LO;
            const endZone = close != null ? zoneOf(close) : null;
            const spannedAcross = lo < BAND_LO && hi > BAND_HI && endZone !== "in";             // e.g. the settle jump
            if (prev && prev !== "in" && touched && !spannedAcross) sd.dips++;                 // came back from outside
            else if (prev === "in" && (hi > BAND_HI || lo < BAND_LO) && endZone === "in") sd.dips++; // left and came back inside this minute
            return endZone || prev;
          };
          for (const c of cj.candlesticks || []) {
            const ua = c.yes_ask || {}, yb = c.yes_bid || {};
            upZone = step("up", pct(ua.low_dollars), pct(ua.high_dollars), pct(ua.close_dollars), upZone);
            // Down buy price = 100% - Up bid
            const inv = v => (v == null ? null : +(100 - pct(v)).toFixed(1));
            downZone = step("down", inv(yb.high_dollars), inv(yb.low_dollars), inv(yb.close_dollars), downZone);
          }
        } catch (_) { continue; }
        settle(r, m);
        rounds[m.ticker] = r;
      }
      save();
    } catch (_) {}
  })().finally(() => { backfilling = null; });
  return backfilling;
}

// ---------- reporting ----------
function flipStats(list) {
  const done = list.filter(r => r.winner);
  const side = k => {
    const dipped = done.filter(r => r[k].dips > 0).length;
    const flips = done.filter(r => r[k].flipped).length;
    return {
      roundsItDroppedTo30to40: dipped,
      flips,
      flipPctWhenItDropped: dipped ? +((flips / dipped) * 100).toFixed(1) : null,
      flipPctOfAllRounds: done.length ? +((flips / done.length) * 100).toFixed(1) : null
    };
  };
  return { finishedRounds: done.length, up: side("up"), down: side("down") };
}

function roundView(r) {
  return {
    ticker: r.ticker, target: r.target, openTime: r.openTime, closeTime: r.closeTime, source: r.source,
    upTimesDroppedTo30to40: r.up.dips, upLowestPct: r.up.lowestPct, upFlipped: r.up.flipped,
    downTimesDroppedTo30to40: r.down.dips, downLowestPct: r.down.lowestPct, downFlipped: r.down.flipped,
    winner: r.winner
  };
}

function report() {
  const all = Object.values(rounds).sort((a, b) => b.closeTime.localeCompare(a.closeTime));
  const hourAgo = Date.now() - 3600e3;
  const lastHour = all.filter(r => Date.parse(r.closeTime) >= hourAgo && Date.parse(r.closeTime) <= Date.now());
  const last45 = all.filter(r => Date.parse(r.closeTime) >= Date.now() - 45 * 60e3 && Date.parse(r.closeTime) <= Date.now());
  // A reading Kalshi has not refreshed for 30 seconds is left out, never shown or used as current.
  const fresh = live && Date.now() - Date.parse(live.readAt) < 30e3 ? live : null;
  const current = fresh && rounds[fresh.ticker] ? rounds[fresh.ticker] : null;
  return {
    market: "Kalshi BTC 15 min (" + SERIES + ")",
    priceMeaning: "Buy price of each side: Up = what pressing Up costs, Down = what pressing Down costs.",
    countMeaning: "Counts each time a side went past 30% or 40% (below 30% or above 40%) and came back anywhere into 30-40%.",
    flipMeaning: "A side flipped when it came back into 30-40% during the round and still won (settled at 100%).",
    live: fresh && current ? { ...fresh, upTimesDroppedTo30to40SoFar: current.up.dips, downTimesDroppedTo30to40SoFar: current.down.dips } : fresh,
    last45Min: { stats: flipStats(last45) },
    lastHour: { stats: flipStats(lastHour), rounds: lastHour.map(roundView) },
    allKept: { stats: flipStats(all), rounds: all.slice(0, 50).map(roundView) }
  };
}

// Fresh reading at the exact moment of a prediction, plus each round and flip percentages.
async function snapshot() {
  await Promise.all([poll(), backfill(1)]);
  return report();
}

// Kalshi's official final price for a settled round (the number it settled on), or null.
async function settlementValue(ticker) {
  try {
    const m = (await kget(`/markets/${encodeURIComponent(ticker)}`)).market || {};
    const v = Number(String(m.expiration_value ?? "").replace(/[$,]/g, ""));
    return (m.result === "yes" || m.result === "no") && v > 0 ? v : null;
  } catch (_) { return null; }
}

// Which side won a round (UP / DOWN), or null if not settled yet. Used by kalshi-learn.js.
async function roundResult(ticker) {
  const r = rounds[ticker];
  if (r && r.winner) return r.winner;
  try {
    const mj = await kget(`/markets/${encodeURIComponent(ticker)}`);
    const m = mj.market || {};
    return m.result === "yes" ? "UP" : m.result === "no" ? "DOWN" : null;
  } catch (_) { return null; }
}

let started = false;
function register(app) {
  if (!started) {
    started = true;
    loadRemote().then(() => backfill(1));
    setInterval(poll, POLL_MS);
    poll();
  }
  app.get("/api/kalshi-flips", async (req, res) => {
    try { res.json(await snapshot()); }
    catch (err) { res.status(502).json({ error: err.message || "Kalshi error." }); }
  });
}

// The open round as of the last few seconds, or null.
function current() { return live && Date.now() - Date.parse(live.readAt) < 20e3 ? live : null; }

module.exports = { register, snapshot, roundResult, settlementValue, current };
