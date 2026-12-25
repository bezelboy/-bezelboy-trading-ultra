// Kalshi auto-trading for the BTC 15-minute market. OFF until you press Start in the app.
// Render environment variables (you set these yourself, never put them in GitHub):
//   AUTOTRADE_PIN       a password you make up (6+ characters); the app asks for it
//   KALSHI_KEY_ID       your Kalshi API key ID
//   KALSHI_PRIVATE_KEY  your Kalshi private key (the whole text)
//   KALSHI_TRADE_MODE   demo (mock money, the default) or live (REAL money). The app's Demo / Real switch overrides it
//                       until you change this variable again.
//   KALSHI_DEMO_KEY_ID, KALSHI_DEMO_PRIVATE_KEY   optional: your demo.kalshi.co key, so the app can show the demo
//                       balance too (and demo mode trades with it). KALSHI_KEY_ID is then your real account's key.
// Timing in each round: it picks a side and keeps re-checking it until it buys, so it can switch sides before buying.
// It NEVER buys in the first 2 minutes (study time). 2 to 3 minutes: buys if the call is 60% sure or more. From 3
// minutes it buys its pick. If its side costs within 10 points of your high cash-out number (or more), it waits, to the
// very end of the round if needed, until the side it picks is at 60%. Without such a wait, no new buy in the last 2
// minutes. After a buy it stays in until a cash-out number or the end. Time left comes from Kalshi's own close time.
// Cash out: sells when your side's Kalshi percentage (what you can sell at) reaches your high or falls to your low.
// One trade per round: after a cash-out it waits until Kalshi's 15 minutes are up, then trades the next round.
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");

const HOSTS = { demo: "https://external-api.demo.kalshi.co", live: "https://external-api.kalshi.com" };
const API = "/trade-api/v2", SERIES = "KXBTC15M", ROUND_MS = 15 * 60e3;
const SURE_PCT = 60, MUST_MS = 3 * 60e3, LAST_MS = 2 * 60e3;
// Your buy-in price: true when it is switched on and this price is at or under the number you picked.
const atBuyIn = pctNow => S.buyInOn === true && pctNow <= S.buyInPct + 1e-9 && pctNow < S.exitHigh;
const NEAR_PTS = 10, ENTER_PCT = 60, FIRST_MS = 2 * 60e3, ASK_MS = 15e3, HOLD_ASK_MS = 15e3;
const UP_URL = process.env.UPSTASH_REDIS_REST_URL, UP_TOKEN = process.env.UPSTASH_REDIS_REST_TOKEN, UP_KEY = "bezelboy_autotrade";
const FILE = path.join(__dirname, "kalshi-autotrade.json");

const envMode = () => (String(process.env.KALSHI_TRADE_MODE || "").trim().toLowerCase() === "live" ? "live" : "demo");
const blankTotals = () => ({ tested: 0, right: 0, wrong: 0, staked: 0, fees: 0, pnl: 0, cashedHigh: 0, cashedLow: 0 });
let S = { enabled: false, mode: envMode(), chosen: null, envSeen: null, perTrade: 1, dailyLimit: 1, exitHigh: 100, exitLow: 1, priceWait: true, buyInOn: false, minOn: false, minPct: 70, checkOn: false, startOn: false, startMin: 5, buyInPct: 45, note: "Not started.", trades: [], totals: { demo: blankTotals(), live: blankTotals() } };
let loaded = false, busy = false, makeCall = null, look = () => null;
// The account the bot trades: the one picked in the app, otherwise the Render variable.
const mode = () => S.chosen || envMode();
const tried = {};   // account:ticker -> { askedAt, call, high, waited, holding, attempts }
let chain = Promise.resolve();

// ---------- storage ----------
const store = require("./store");
async function load() {
  if (UP_URL && UP_TOKEN) {
    const saved = await store.get(UP_KEY);
    if (saved) S = { ...S, ...JSON.parse(saved) };
  } else {
    try { S = { ...S, ...JSON.parse(fs.readFileSync(FILE, "utf8")) }; } catch (_) {}
  }
  // Changing the Render variable later wins over an older pick made in the app.
  if (S.envSeen && S.envSeen !== envMode()) S.chosen = null;
  S.envSeen = envMode();
  // Switching between demo and live never carries a running bot across.
  if (S.mode !== mode()) { S.mode = mode(); S.enabled = false; S.note = `Mode changed to ${S.mode}. Press Start again.`; }
  loaded = true;
}
function save() {
  const body = JSON.stringify(S);
  try { fs.writeFileSync(FILE, body); } catch (_) {}
  if (!(UP_URL && UP_TOKEN)) return Promise.resolve(true);
  chain = chain.then(() => store.put(UP_KEY, body));
  return chain;
}

// ---------- Kalshi ----------
// Which key belongs to which account. Without separate demo keys, KALSHI_KEY_ID belongs to whatever KALSHI_TRADE_MODE says.
function creds(acct) {
  const e = process.env, hasDemo = !!(e.KALSHI_DEMO_KEY_ID && e.KALSHI_DEMO_PRIVATE_KEY);
  if (acct === "demo" && hasDemo) return { id: e.KALSHI_DEMO_KEY_ID, pem: e.KALSHI_DEMO_PRIVATE_KEY };
  if (acct === envMode() || (acct === "live" && hasDemo)) return { id: e.KALSHI_KEY_ID, pem: e.KALSHI_PRIVATE_KEY };
  return {};
}
function parseKey(text) {
  const raw = String(text || "").replace(/\\n/g, "\n").trim().replace(/^["']+|["']+$/g, "");
  try { return crypto.createPrivateKey(raw); } catch (_) {}
  const body = raw.replace(/-+\s*(BEGIN|END)[A-Z0-9 ]*?KEY\s*-+/gi, "").replace(/[^A-Za-z0-9+/=]/g, "");
  const der = Buffer.from(body, "base64");
  for (const type of ["pkcs8", "pkcs1"]) {
    try { return crypto.createPrivateKey({ key: der, format: "der", type }); } catch (_) {}
  }
  throw new Error("The private key on Render could not be read. Paste the whole key again, BEGIN and END lines too.");
}
function privateKey(acct = mode()) { return parseKey(creds(acct).pem); }
function missing() {
  const m = [];
  if (String(process.env.AUTOTRADE_PIN || "").length < 6) m.push("AUTOTRADE_PIN (6+ characters)");
  if (!creds(mode()).id) m.push("KALSHI_KEY_ID");
  if (!creds(mode()).pem) m.push("KALSHI_PRIVATE_KEY");
  else try { privateKey(); } catch (_) { m.push("KALSHI_PRIVATE_KEY (could not be read: paste the whole key, BEGIN and END lines too)"); }
  if (mode() === "live" && !(UP_URL && UP_TOKEN)) m.push("Upstash variables (needed for real money so limits survive restarts)");
  return m;
}
async function kalshi(method, p, body, acct = mode()) {
  for (let i = 0; ; i++) {
    try { return await kalshiOnce(method, p, body, acct); }
    catch (e) {
      if (method !== "GET" || e.status !== 429 || i >= 3) throw e;
      await new Promise(r => setTimeout(r, 1000 * 2 ** i));
    }
  }
}
async function kalshiOnce(method, p, body, acct) {
  const ts = String(Date.now()), key = privateKey(acct);
  const msg = Buffer.from(ts + method + API + p.split("?")[0]);
  const sig = key.asymmetricKeyType === "ed25519"
    ? crypto.sign(null, msg, key)
    : crypto.sign("sha256", msg, { key, padding: crypto.constants.RSA_PKCS1_PSS_PADDING, saltLength: crypto.constants.RSA_PSS_SALTLEN_DIGEST });
  const r = await fetch(HOSTS[acct] + API + p, {
    method, signal: AbortSignal.timeout(10000),
    headers: {
      Accept: "application/json", "Content-Type": "application/json",
      "KALSHI-ACCESS-KEY": creds(acct).id, "KALSHI-ACCESS-TIMESTAMP": ts, "KALSHI-ACCESS-SIGNATURE": sig.toString("base64")
    },
    body: body ? JSON.stringify(body) : undefined
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) {
    const e = new Error(`Kalshi ${r.status}: ${(j.error && (j.error.message || j.error.code)) || j.message || "request refused"}`);
    e.status = r.status;
    throw e;
  }
  return j;
}

// ---------- money rules ----------
const cents = v => Math.round(v * 100) / 100;
const feeFor = (count, cost) => Math.ceil(0.07 * count * cost * (1 - cost) * 100 - 1e-9) / 100;
function sizeFor(dollars, cost) {
  let n = Math.floor(dollars / cost);
  while (n > 0 && n * cost + feeFor(n, cost) > dollars + 1e-9) n--;
  return n;
}
const dayOf = t => new Intl.DateTimeFormat("en-CA", { timeZone: "America/Detroit" }).format(new Date(t));
function today(now = Date.now()) {
  const d = dayOf(now), mine = S.trades.filter(t => t.mode === mode());
  const net = mine.filter(t => t.status === "settled" && dayOf(t.at) === d).reduce((a, t) => a + t.pnl, 0);
  const open = mine.filter(t => (t.status === "open" || t.status === "unconfirmed") && dayOf(t.at) === d).reduce((a, t) => a + t.cost + t.fee, 0);
  return { net: cents(net), lost: cents(Math.max(0, -net)), open: cents(open) };
}
function stop(note) { S.enabled = false; S.note = note; save(); }

// ---------- finishing a trade ----------
// Right = the trade made money. result is how the round ended (null when cashed out before the end).
function finish(t, payout, result) {
  t.pnl = cents(payout + (t.proceeds || 0) - (t.sellFee || 0) - t.cost - t.fee);
  t.result = result;
  t.won = t.pnl > 0;
  t.status = "settled";
  t.closedAt = Date.now();
  const T = S.totals[t.mode];
  // A trade you bought by hand is scored on its own line, so the bot's right / wrong stays the bot's. Its money still
  // counts in the account's profit or loss.
  if (t.manual) { S.hand = S.hand || {}; const H = S.hand[t.mode] = S.hand[t.mode] || { tested: 0, right: 0, wrong: 0 }; H.tested++; t.won ? H.right++ : H.wrong++; }
  // A fill of less than one whole contract (a few cents) is not a test of the call: its money counts, not a win or loss.
  else {
    if (!(t.count < 1)) { T.tested++; t.won ? T.right++ : T.wrong++; }
    if (t.exit === "high") T.cashedHigh = (T.cashedHigh || 0) + 1;
    if (t.exit === "low") T.cashedLow = (T.cashedLow || 0) + 1;
  }
  T.staked = cents(T.staked + t.cost); T.fees = cents(T.fees + t.fee + (t.sellFee || 0)); T.pnl = cents(T.pnl + t.pnl);
  save();
}
const held = t => t.count - (t.sold || 0);
function bookSale(t, n, per) {
  t.sold = (t.sold || 0) + n;
  t.proceeds = cents((t.proceeds || 0) + n * per);
  t.sellFee = cents((t.sellFee || 0) + feeFor(n, per));
}
// Kalshi demo's buyers vanish for a second at a time, leaving a lone 1-cent offer while the real price has not moved.
// A sale offer only counts when the price to BUY your side is close to it. MAX_GAP is that distance.
const MAX_GAP = 0.15;
const realOffer = (direction, m) => {
  const sell = sellPrice(direction, m), buy = buyCost(direction, m);
  return sell != null && buy != null && buy - sell <= MAX_GAP + 1e-9;
};
// What your side can be sold for right now, 0-1 (null when nobody is buying).
function sellPrice(direction, m) {
  const y = Number(direction === "UP" ? m.yes_bid_dollars : m.yes_ask_dollars);
  return y > 0 && y < 1 ? +(direction === "UP" ? y : 1 - y).toFixed(4) : null;
}
async function positionOf(ticker, acct) {
  const pos = await kalshi("GET", `/portfolio/positions?ticker=${ticker}`, null, acct);
  return (pos.market_positions || []).filter(p => p.ticker === ticker).reduce((a, p) => a + Number(p.position_fp ?? p.position ?? 0), 0);
}

// ---------- selling ----------
// Sells what is still held of one trade at this price or better, right now or not at all. why: high, low or manual.
// Returns how many contracts sold.
async function sellNow(t, price, why) {
  const up = t.direction === "UP";
  // Kalshi sells at the best price there is. This is only the lowest it will accept, so a price that slips while the
  // order is on its way still sells: 2 points for your high number, 3 for the button, 5 for your low number.
  const floor = Math.max(0.01, +(price - (why === "high" ? 0.02 : why === "low" ? 0.05 : 0.03)).toFixed(4));
  const yesPrice = up ? floor : 1 - floor;
  t.selling = { price, why };
  if (!(await save())) { delete t.selling; S.note = "Could not save to Upstash, so nothing was sold."; return 0; }
  try {
    const o = await kalshi("POST", "/portfolio/events/orders", {
      ticker: t.ticker, client_order_id: `bb-x-${t.ticker}-${Date.now()}`, side: up ? "ask" : "bid", count: String(held(t)),
      price: yesPrice.toFixed(4), time_in_force: "immediate_or_cancel", self_trade_prevention_type: "taker_at_cross", reduce_only: true
    }, t.mode);
    delete t.selling;
    const filled = Number(o.fill_count);
    if (filled > 0) {
      const avg = Number(o.average_fill_price), per = avg > 0 ? +(up ? avg : 1 - avg).toFixed(4) : price;
      bookSale(t, filled, per);
      delete good[t.mode]; delete seen[t.mode];
      t.exit = why;
      S.note = `Cashed out ${filled} ${t.direction} at ${(per * 100).toFixed(1)}% (${why === "manual" ? "your Cash out button" : `your ${why} number`}).`;
      if (held(t) <= 0) { finish(t, 0, null); return filled; }
    }
    save();
    return filled > 0 ? filled : 0;
  } catch (e) {
    if (e.status >= 400 && e.status < 500 && e.status !== 408 && e.status !== 409) {
      delete t.selling;
      S.note = `Could not cash out: ${e.message}`;
      if ((await positionOf(t.ticker, t.mode)) === 0) { t.status = "closed by hand"; t.closedAt = Date.now(); }
      save();
    } else S.note = "Kalshi did not confirm the cash out. Checking what is still held.";
    return 0;
  }
}

// ---------- an order Kalshi never confirmed ----------
// Asks Kalshi what is really held. If the contracts are there, it becomes a normal open trade, so the Cash out button and
// your cash out numbers work on it. If nothing shows, it stays as it is and no second order is ever sent this round.
async function confirmOrder(t) {
  const pos = await positionOf(t.ticker, t.mode), n = t.direction === "UP" ? pos : -pos;
  if (!(n > 0) || t.status !== "unconfirmed") return false;
  t.count = Math.min(n, t.count);
  try {                                     // the price it really paid, when Kalshi lists it
    const f = await kalshi("GET", `/portfolio/fills?ticker=${t.ticker}&limit=100`, null, t.mode);
    let got = 0, sum = 0;
    for (const x of f.fills || []) {
      const c = Number(x.count_fp ?? x.count ?? 0), yes = Number(x.yes_price_dollars);
      if (c > 0 && yes > 0 && yes < 1) { got += c; sum += c * (t.direction === "UP" ? yes : 1 - yes); }
    }
    if (got > 0) t.costPer = +(sum / got).toFixed(4);
  } catch (_) {}
  t.cost = cents(t.count * t.costPer); t.fee = feeFor(t.count, t.costPer); t.status = "open";
  delete good[t.mode]; delete seen[t.mode];
  S.note = `Kalshi shows the order went through: ${t.count} ${t.direction} contract(s). Cash out is watching it.`;
  save();
  return true;
}

// ---------- cash out ----------
// Runs even while paused, so a trade that is already open stays protected.
async function watch() {
  for (const t of S.trades.filter(x => x.status === "unconfirmed" && creds(x.mode).id && Date.parse(x.closeTime) > Date.now())) {
    if (Date.now() - (t.checkedAt || t.at) < 2000) continue;
    t.checkedAt = Date.now();
    try { await confirmOrder(t); } catch (_) {}   // try again in a moment
  }
  for (const t of S.trades.filter(x => x.status === "open" && creds(x.mode).id && Date.parse(x.closeTime) > Date.now())) {
    try {
      await checkAdd(t);
      // A sell that Kalshi never confirmed: see what is really still held before doing anything else.
      if (t.selling) {
        const left = Math.abs(await positionOf(t.ticker, t.mode));
        if (left < held(t)) { bookSale(t, held(t) - left, t.selling.price); t.exit = t.selling.why; }
        delete t.selling; save();
        if (held(t) <= 0) { finish(t, 0, null); continue; }
      }
      const m = (await kalshi("GET", `/markets/${t.ticker}`, null, t.mode)).market;
      const price = m && sellPrice(t.direction, m);
      if (price == null) continue;
      const pctNow = price * 100;
      const why = pctNow >= S.exitHigh - 1e-9 ? "high" : pctNow <= S.exitLow + 1e-9 && realOffer(t.direction, m) ? "low" : null;
      if (!why) continue;
      await sellNow(t, price, why);
    } catch (e) { S.note = e.message || "Cash-out check failed."; }
  }
}

// One cash-out check at a time, on its own 1-second clock, so a slow prediction or review never delays a sale.
let watching = false;
async function watchExits() {
  if (watching || !loaded) return;
  watching = true;
  try { await watch(); } finally { watching = false; }
}

// ---------- settle ----------
const UNLISTED_MS = 10 * 60e3;
// What Kalshi says an unconfirmed order really bought, from its fills or else its settlement record. Makes the trade a
// normal one and returns true. A read that fails throws, so nothing is ever written off on a failed read.
async function bought(t) {
  const up = t.direction === "UP", f = await kalshi("GET", `/portfolio/fills?ticker=${t.ticker}&limit=100`, null, t.mode);
  let n = 0, spent = 0;
  for (const x of f.fills || []) {
    if (t.orderId && x.order_id !== t.orderId) continue;
    const c = Number(x.count_fp ?? x.count ?? 0), yes = Number(x.yes_price_dollars);
    if (c > 0) { n += c; spent += c * (yes > 0 && yes < 1 ? (up ? yes : 1 - yes) : t.costPer); }
  }
  if (!(n > 0)) {
    const r = await kalshi("GET", `/portfolio/settlements?ticker=${t.ticker}&limit=100`, null, t.mode);
    for (const x of (r.settlements || []).filter(x => x.ticker === t.ticker)) {
      const c = Number((up ? x.yes_count_fp ?? x.yes_count : x.no_count_fp ?? x.no_count) ?? 0);
      const cost = Number(up ? x.yes_total_cost_dollars : x.no_total_cost_dollars);
      if (c > 0) { n += c; spent += cost > 0 && cost < c ? cost : c * t.costPer; }
    }
  }
  if (!(n > 0)) return false;
  t.count = Math.min(n, t.count); t.costPer = +(spent / n).toFixed(4);
  t.cost = cents(t.count * t.costPer); t.fee = feeFor(t.count, t.costPer); t.status = "open";
  return true;
}
// An unconfirmed order that was written off as "not filled" by the older check: asked about once more, and put back
// on the scoreboard if Kalshi shows it did buy.
async function recheck() {
  for (const t of S.trades.filter(x => x.status === "not filled" && !x.orderId && !x.looked && Date.now() - Date.parse(x.closeTime) < 48 * 3600e3 && creds(x.mode).id)) {
    try {
      const count = t.count;
      if (await bought(t)) { S.note = `Found a trade Kalshi had not confirmed: ${t.count} ${t.direction}. It is being added to your scoreboard.`; }
      else t.count = count;
      t.looked = true; save();
    } catch (_) {}
  }
}
async function settle() {
  await recheck();
  for (const t of S.trades.filter(x => (x.status === "open" || x.status === "unconfirmed") && Date.parse(x.closeTime) < Date.now() && creds(x.mode).id)) {
    try {
      if (t.status === "unconfirmed" && !(await bought(t))) {
        // Nothing listed yet. Kalshi can be slow to list it, so it is only written off 10 minutes after the round.
        if (Date.now() - Date.parse(t.closeTime) > UNLISTED_MS) { t.status = "not filled"; t.cost = 0; t.fee = 0; t.looked = true; save(); }
        continue;
      }
      const j = await kalshi("GET", `/markets/${t.ticker}`, null, t.mode);
      const res = j.market && j.market.result;
      if (res !== "yes" && res !== "no") continue;
      if (t.adding) {                                        // the round ended before an add was confirmed
        const r = await kalshi("GET", `/portfolio/settlements?ticker=${t.ticker}&limit=100`, null, t.mode);
        const x = (r.settlements || []).find(v => v.ticker === t.ticker);
        const c = x ? Number((t.direction === "UP" ? x.yes_count_fp ?? x.yes_count : x.no_count_fp ?? x.no_count) ?? 0) : 0;
        if (c > t.count) bookAdd(t, Math.min(Math.round(c - t.count), t.adding.count), t.adding.price);
        else if (Date.now() - Date.parse(t.closeTime) < UNLISTED_MS) continue;
        delete t.adding;
      }
      const result = res === "yes" ? "UP" : "DOWN";
      finish(t, result === t.direction ? held(t) : 0, result);
    } catch (_) {}
  }
}

// ---------- review ----------
const scoreTried = {};
// Cash-out scorecard: what the trades really made against what holding every one to the end would have made.
function scorecard(mine) {
  const done = mine.filter(t => t.status === "settled" && t.heldPnl != null);
  const sum = (list, k) => cents(list.reduce((a, t) => a + t[k], 0));
  const early = done.filter(t => t.exit);
  return { trades: done.length, actual: sum(done, "pnl"), held: sum(done, "heldPnl"),
    cashedOut: early.length, cashOutHelped: early.filter(t => t.pnl > t.heldPnl).length, cashOutCost: early.filter(t => t.pnl < t.heldPnl).length };
}
// "When do I win?": the bot's finished trades split by when it bought, what it paid and the hour of the day.
// Real trade records only. Hand buys are counted on their own line. Hours use the phone's time zone.
const FEW = 20;   // under this many trades a line says too little to act on
function whenWin(mine, tz) {
  let hourFmt;
  const make = zone => new Intl.DateTimeFormat("en-US", { timeZone: zone, hour: "2-digit", hourCycle: "h23" });
  try { hourFmt = make(tz || "America/Detroit"); } catch (_) { hourFmt = make("America/Detroit"); }
  const done = mine.filter(t => t.status === "settled" && Number.isFinite(t.pnl));
  const bot = done.filter(t => !t.manual);
  const row = (name, list) => {
    const real = list.filter(t => !(t.count < 1)), wins = real.filter(t => t.pnl > 0).length, profit = cents(list.reduce((a, t) => a + t.pnl, 0));
    const spent = cents(list.reduce((a, t) => a + t.cost + t.fee, 0));
    return { name, trades: real.length, wins, winPct: real.length ? +(100 * wins / real.length).toFixed(1) : null, profit, spent,
      returnPct: spent ? +(100 * profit / spent).toFixed(1) : null, few: real.length < FEW };
  };
  // bands: [name, test]. Empty lines are left out.
  const split = (bands, value) => bands.map(([name, test]) => row(name, bot.filter(t => { const v = value(t); return v != null && test(v); }))).filter(x => x.trades);
  const minute = t => { const m = (t.at - (Date.parse(t.closeTime) - ROUND_MS)) / 60000; return m >= 0 && m < 15 ? m : null; };
  const price = t => (t.costPer > 0 ? Math.round(t.costPer * 1000) / 10 : null);
  const hour = t => +hourFmt.format(new Date(t.at)) % 24;
  return {
    all: row("All the bot's trades", bot), hand: row("Your hand buys", done.filter(t => t.manual)), few: FEW,
    minute: split([["Minutes 0-3", m => m < 3], ["Minutes 3-5", m => m >= 3 && m < 5], ["Minutes 5-8", m => m >= 5 && m < 8], ["Minute 8 or later", m => m >= 8]], minute),
    price: split([["Under 40¢", p => p < 40], ["40 to 55¢", p => p >= 40 && p < 55], ["55 to 70¢", p => p >= 55 && p < 70], ["70 to 85¢", p => p >= 70 && p < 85], ["85¢ and up", p => p >= 85]], price),
    hour: split(["12-4 AM", "4-8 AM", "8 AM-12 PM", "12-4 PM", "4-8 PM", "8 PM-12 AM"].map((n, i) => [n, h => Math.floor(h / 4) === i]), hour)
  };
}
// After a traded round ends: what happened and what changed, from real readings. For a trade that was cashed out
// early it also works out what holding to the end would have made.
async function review() {
  for (const t of S.trades.filter(x => x.status === "settled" && (!x.review || x.heldPnl == null) && Date.parse(x.closeTime) < Date.now() && creds(x.mode).id)) {
    // A result Kalshi has not posted (or no longer has) is asked for once a minute, not every few seconds.
    if (Date.now() - (scoreTried[t.id] || 0) < 60e3) continue;
    try {
      let result = t.result;
      if (!result) {
        const j = await kalshi("GET", `/markets/${t.ticker}`, null, t.mode), res = j.market && j.market.result;
        if (res !== "yes" && res !== "no") { scoreTried[t.id] = Date.now(); continue; }
        result = res === "yes" ? "UP" : "DOWN";
      }
      // Cash-out scorecard: what this trade would have made if it had been held to the end.
      t.heldPnl = cents((result === t.direction ? t.count : 0) - t.cost - t.fee);
      if (t.review) { save(); continue; }   // an older trade being added to the scorecard: its review stays as it was
      const a = t.seen, z = look(Date.parse(t.closeTime));
      const moved = (name, from, to, unit) => (Number.isFinite(from) && Number.isFinite(to) ? `${name} went ${from}${unit} to ${to}${unit}. ` : "");
      let text = `Round ended ${result}, you were ${t.direction}. `;
      if (t.exit) {
        const held_ = cents((result === t.direction ? t.count : 0) - t.cost - t.fee);
        text += `Cashed out (${t.exit}) for ${t.pnl >= 0 ? "+" : "-"}$${Math.abs(t.pnl).toFixed(2)}; holding would have made ${held_ >= 0 ? "+" : "-"}$${Math.abs(held_).toFixed(2)}. `;
      }
      if (a && z) {
        const d = cents(z.price - a.price);
        text += `Bitcoin ${d >= 0 ? "rose" : "fell"} $${Math.abs(d).toFixed(2)} from when it bought. ` +
          moved("Volatility", a.meter, z.meter, "/100") + moved("Volume", a.volume, z.volume, "/100");
      }
      t.review = text.trim();
      save();
    } catch (_) { scoreTried[t.id] = Date.now(); }
  }
}

// ---------- one trade ----------
const buyCost = (direction, m) => {
  const y = Number(direction === "UP" ? m.yes_ask_dollars : m.yes_bid_dollars);
  return y > 0 && y < 1 ? +(direction === "UP" ? y : 1 - y).toFixed(4) : null;
};
// Is its side at a price it may buy at? Returns null to go ahead, or what it is waiting for.
// Within 10 points of your high cash-out number (or past it) is too high: that side must come down to 60%.
// Nothing is bought in the first 2 minutes. For the rest of a round in which it had to wait for a high price, the side
// it picks has to be at 60% to get in, including a side it switched to.
function priceWait(t, direction, m) {
  const cost = buyCost(direction, m);
  if (cost == null) return null;
  const pctNow = +(cost * 100).toFixed(2), near = S.exitHigh - NEAR_PTS;
  const elapsed = ROUND_MS - (Date.parse(m.close_time) - Date.now());
  const at = `${direction} is at ${pctNow.toFixed(1)}%`;
  t.high = t.high || {};
  // A "too high" price that comes from a momentary empty order book (see MAX_GAP) is not real: look again in a few
  // seconds instead of treating the whole round as overpriced.
  if (pctNow >= near && !realOffer(direction, m)) return `${at} only because Kalshi's offers dropped away for a moment. Checking again.`;
  if (pctNow >= near) { t.high[direction] = true; t.waited = true; }
  // Your earliest buy time (off by default) comes before everything else, the early buy-in price included.
  if (S.startOn === true && elapsed < S.startMin * 60e3) return `Waiting until minute ${S.startMin} to buy (your earliest buy time). Still studying. ${at}.`;
  if (elapsed < FIRST_MS) {
    if (atBuyIn(pctNow)) return null;
    return S.buyInOn ? `First 2 minutes: studying. It buys early only if ${direction} gets to ${S.buyInPct}% or lower. ${at}.`
      : `First 2 minutes: studying, no buying. ${at}.`;
  }
  // Switched off in the app: no waiting for a better price. It still never pays your cash-out number or more.
  if (S.priceWait === false) return pctNow >= S.exitHigh - 1e-9 ? `${at}, not under your ${S.exitHigh}% cash-out number, so it is not buying.` : null;
  if (t.high[direction]) {
    if (pctNow <= ENTER_PCT && pctNow < near) return null;
    return `${at}, too high (your cash out is ${S.exitHigh}%). Waiting for it to come down to ${near > ENTER_PCT ? ENTER_PCT + "%" : "under " + near + "%"}.`;
  }
  if (t.waited && pctNow < Math.min(ENTER_PCT, near - 1)) return `${at}. Still studying, waiting for it to reach ${Math.min(ENTER_PCT, near - 1)}%.`;
  return null;
}

// Two optional skip rules, both off until switched on in the app. Returns why it will not buy, or null to go ahead.
//   minimum sure level: the pick must be at least that sure.
//   price check: the pick's chance must beat what that side costs on Kalshi plus Kalshi's fee.
function skipRule(call, cost) {
  if (S.minOn === true && !(call.chancePct >= S.minPct)) return `${call.direction} is ${call.chancePct}% sure, under your ${S.minPct}% minimum`;
  if (S.checkOn === true) {
    const need = +(100 * cost + 7 * cost * (1 - cost)).toFixed(1);       // price plus fee, in cents per contract
    if (!(call.chancePct > need)) return `Price check: ${call.direction} is ${call.chancePct}% sure but costs ${need}¢ with the fee`;
  }
  return null;
}

async function place(call, market) {
  const t = tried[`${mode()}:${call.ticker}`];
  const up = call.direction === "UP";
  const yesPrice = Number(up ? market.yes_ask_dollars : market.yes_bid_dollars);
  const cost = +(up ? yesPrice : 1 - yesPrice).toFixed(4);
  if (!(yesPrice > 0 && yesPrice < 1)) { S.note = `No price to buy ${call.direction} right now.`; return; }
  t.skip = null;
  const wait = priceWait(t, call.direction, market);
  if (wait) { t.holding = true; S.note = wait; return; }
  const now = sellPrice(call.direction, market);
  if (now != null && (now * 100 >= S.exitHigh - 1e-9 || now * 100 <= S.exitLow + 1e-9)) {
    S.note = `${call.direction} is at ${(now * 100).toFixed(1)}%, already past your cash-out numbers, so it did not buy.`; return;
  }
  const skip = skipRule(call, cost);
  t.skip = skip;
  if (skip) { S.note = `${skip}, so it is not buying. Still watching.`; return; }
  const count = sizeFor(S.perTrade, cost);
  if (count < 1) { S.note = `$${S.perTrade} is not enough for one ${call.direction} contract at ${(cost * 100).toFixed(1)}¢.`; return; }
  const total = count * cost + feeFor(count, cost), d = today();
  if (S.dailyLimit != null && d.lost + d.open + total > S.dailyLimit + 1e-9) {
    if (d.open === 0) stop(`Stopped: daily loss limit $${S.dailyLimit} (lost $${d.lost} today, next trade needs $${cents(total)}).`);
    else S.note = "Waiting for the last trade to settle before using more of the daily limit.";
    return;
  }
  // Already holding this round (traded by hand, or an earlier copy of the server)? Then leave it alone.
  const pos = await kalshi("GET", `/portfolio/positions?ticker=${call.ticker}`);
  if ((pos.market_positions || []).some(p => p.ticker === call.ticker && Number(p.position_fp ?? p.position ?? 0) !== 0)) {
    t.hands = true; S.note = "You already hold a position in this round, so the bot did not add to it."; return;
  }
  if (!S.enabled) return;   // Pause pressed meanwhile
  const id = `bb-${call.ticker}-${S.trades.filter(x => x.ticker === call.ticker && x.mode === mode()).length + 1}-${++t.attempts}`;
  const rec = {
    id, at: Date.now(), mode: mode(), ticker: call.ticker, closeTime: market.close_time, direction: call.direction, chancePct: call.chancePct,
    costPer: cost, count, cost: cents(count * cost), fee: feeFor(count, cost), status: "unconfirmed", seen: look(Date.now())
  };
  S.trades.push(rec);
  if (S.trades.length > 1000) S.trades.splice(0, S.trades.length - 1000);
  // Written down BEFORE the order goes out, so a restart can never forget it.
  if (!(await save())) { S.trades.pop(); S.note = "Could not save to Upstash, so no order was sent."; return; }
  try {
    const o = await kalshi("POST", "/portfolio/events/orders", {
      ticker: call.ticker, client_order_id: id, side: up ? "bid" : "ask", count: String(count), price: yesPrice.toFixed(4),
      time_in_force: "immediate_or_cancel", self_trade_prevention_type: "taker_at_cross"
    });
    const filled = Number(o.fill_count);
    rec.orderId = o.order_id;
    if (!(filled > 0)) {
      S.trades.splice(S.trades.indexOf(rec), 1);
      S.note = `Order did not fill at ${(cost * 100).toFixed(1)}¢. Trying again.`;
    } else {
      const avg = Number(o.average_fill_price), per = avg > 0 ? +(up ? avg : 1 - avg).toFixed(4) : cost;
      const feeEach = Number(o.average_fee_paid);
      rec.count = filled; rec.costPer = per; rec.cost = cents(filled * per);
      rec.fee = o.average_fee_paid != null ? cents(feeEach * filled) : feeFor(filled, per);
      rec.status = "open"; t.attempts = 0;
      // What Bitcoin and the target were when it got in, for the app.
      const b = await btcNow().catch(() => null);
      if (b) rec.btcIn = b.price;
      const target = Number(market.floor_strike);
      if (target > 0) rec.targetIn = target;
      delete good[rec.mode]; delete seen[rec.mode];
      S.note = `Bought ${call.direction}: ${filled} contract(s) for $${rec.cost} + $${rec.fee} fee.`;
    }
  } catch (e) {
    if (e.status >= 400 && e.status < 500 && e.status !== 409 && e.status !== 408) {
      S.trades.splice(S.trades.indexOf(rec), 1);   // refused: nothing was bought
      S.note = e.message;
      if (e.status === 401 || e.status === 403) stop(`Stopped: ${e.message}. Check the key matches ${mode()} mode.`);
    } else {
      t.hands = true;   // may or may not have gone through: nothing more in this round
      S.note = "Kalshi did not confirm that order. It will be checked after the round; no second order this round.";
    }
  }
  save();
}

// ---------- buying by hand ----------
// Money added to a trade you are already in. Written down before the order goes out, like every order.
function bookAdd(t, n, per) {
  const spent = t.count * t.costPer + n * per;
  t.count += n; t.costPer = +(spent / t.count).toFixed(4);
  t.cost = cents(spent); t.fee = cents(t.fee + feeFor(n, per));
  t.added = (t.added || 0) + n;
}
// An add Kalshi never confirmed: ask what is really held.
async function checkAdd(t) {
  if (!t.adding) return;
  const extra = Math.min(Math.round(Math.abs(await positionOf(t.ticker, t.mode)) - held(t)), t.adding.count);
  if (extra > 0) { bookAdd(t, extra, t.adding.price); S.note = `Kalshi shows your add went through: ${extra} more ${t.direction}.`; }
  else if (Date.now() - t.adding.at < 30e3) return;       // it can take a moment to show up
  delete t.adding; delete good[t.mode]; delete seen[t.mode]; save();
}
// What one buy by hand would be, at this moment. Throws the reason when it can't be done.
async function handQuote({ ticker, direction, amount, mode: asked, dailyLimit }) {
  if (direction !== "UP" && direction !== "DOWN") throw new Error("Pick UP or DOWN.");
  const money = dollars(amount);
  if (money == null) throw new Error("The amount must be $1 to $100.");
  if (asked !== mode()) throw new Error("The account changed. Tap your account choice again.");
  const need = missing();
  if (need.length) throw new Error("Missing on Render: " + need.join(", "));
  const m = (await kalshi("GET", `/markets/${encodeURIComponent(ticker || "")}`)).market;
  const left = m ? Date.parse(m.close_time) - Date.now() : 0;
  if (!m || m.ticker !== ticker || !(left > 5e3) || left > ROUND_MS + 5000) throw new Error("That round is over or not open yet. Wait for the new round, then tap again.");
  const mine = S.trades.filter(x => x.mode === mode() && x.ticker === ticker && (x.status === "open" || x.status === "unconfirmed"));
  const t = mine[0] || null;
  if (t) {
    if (t.status === "unconfirmed" && !(await confirmOrder(t))) throw new Error("Kalshi has not confirmed your last order yet. Try again in a few seconds.");
    await checkAdd(t);
    if (t.adding || t.selling) throw new Error("Your last order is still being checked. Try again in a few seconds.");
    if (t.direction !== direction) throw new Error(`You already hold ${t.direction} this round. Cash it out first before buying ${direction}.`);
  }
  const cost = buyCost(direction, m);
  if (cost == null) throw new Error(`Nobody is selling ${direction} on Kalshi right now.`);
  // It may pay up to 2 points over this if the price moves while the order is on its way, never more than your amount.
  const limit = Math.min(0.99, +(cost + 0.02).toFixed(4));
  const count = sizeFor(money, limit);
  if (count < 1) throw new Error(`$${money} is not enough for one ${direction} contract at ${(cost * 100).toFixed(1)}¢.`);
  const sell = sellPrice(direction, m);
  if (sell != null && realOffer(direction, m) && (sell * 100 >= S.exitHigh - 1e-9 || sell * 100 <= S.exitLow + 1e-9))
    throw new Error(`${direction} sells for ${(sell * 100).toFixed(1)}% right now, past your cash-out numbers (${S.exitHigh}% / ${S.exitLow}%), so it would be sold at once. Change your cash-out numbers first.`);
  const total = cents(count * cost + feeFor(count, cost));
  const limitDay = dailyLimit === null ? null : dollars(dailyLimit) ?? S.dailyLimit, d = today();
  // A buy by hand is your call: going past the daily number is said in the question, never blocked.
  const over = limitDay != null && d.lost + d.open + total > limitDay + 1e-9
    ? `This goes past your $${limitDay} "Most to lose per day" (lost $${d.lost} today, $${d.open} in open trades).` : null;
  return { t, m, direction, cost, limit, count, total, adding: !!t, over };
}
async function handBuy(q) {
  const { m, direction, cost, limit, count } = q, up = direction === "UP";
  const id = `bb-h-${m.ticker}-${Date.now()}`;
  let t = q.t;
  if (t) {
    t.adding = { count, price: cost, at: Date.now() };
    if (!(await save())) { delete t.adding; throw new Error("Could not save to Upstash, so no order was sent."); }
  } else {
    t = { id, at: Date.now(), mode: mode(), ticker: m.ticker, closeTime: m.close_time, direction, chancePct: null, manual: true,
      costPer: cost, count, cost: cents(count * cost), fee: feeFor(count, cost), status: "unconfirmed", seen: look(Date.now()) };
    S.trades.push(t);
    if (S.trades.length > 1000) S.trades.splice(0, S.trades.length - 1000);
    if (!(await save())) { S.trades.pop(); throw new Error("Could not save to Upstash, so no order was sent."); }
  }
  let o;
  try {
    o = await kalshi("POST", "/portfolio/events/orders", {
      ticker: m.ticker, client_order_id: id, side: up ? "bid" : "ask", count: String(count), price: (up ? limit : 1 - limit).toFixed(4),
      time_in_force: "immediate_or_cancel", self_trade_prevention_type: "taker_at_cross"
    });
  } catch (e) {
    if (e.status >= 400 && e.status < 500 && e.status !== 409 && e.status !== 408) {
      if (q.adding) delete t.adding; else S.trades.splice(S.trades.indexOf(t), 1);
      save(); throw new Error(`Nothing was bought. ${e.message}`);
    }
    save(); throw new Error("Kalshi did not confirm that order. It is being checked: look at Current trade before buying again.");
  }
  const filled = Number(o.fill_count), avg = Number(o.average_fill_price), per = avg > 0 ? +(up ? avg : 1 - avg).toFixed(4) : cost;
  if (q.adding) delete t.adding;
  if (!(filled > 0)) {
    if (!q.adding) S.trades.splice(S.trades.indexOf(t), 1);
    save(); throw new Error("Nothing was bought: the price moved. Tap again.");
  }
  const feeEach = Number(o.average_fee_paid), fee = o.average_fee_paid != null ? cents(feeEach * filled) : feeFor(filled, per);
  if (q.adding) { const before = t.fee; bookAdd(t, filled, per); t.fee = cents(before + fee); }
  else {
    t.orderId = o.order_id; t.count = filled; t.costPer = per; t.cost = cents(filled * per); t.fee = fee; t.status = "open";
    const b = await btcNow().catch(() => null);
    if (b) t.btcIn = b.price;
    const target = Number(m.floor_strike);
    if (target > 0) t.targetIn = target;
  }
  delete good[t.mode]; delete seen[t.mode];
  S.note = `You ${q.adding ? "added" : "bought"} ${direction}: ${filled} contract(s) for $${cents(filled * per)} + $${fee} fee.`;
  save();
  return { filled, of: count, spent: cents(filled * per + fee), pct: +(per * 100).toFixed(1), adding: q.adding, count: held(t) };
}

async function tick() {
  if (busy || !loaded) return;
  busy = true;
  try {
    if (missing().length) return;
    await watchExits();
    await settle();
    await review();
    if (!S.enabled) return;
    const list = await kalshi("GET", `/markets?series_ticker=${SERIES}&status=open&limit=5`);
    // Only a round that is running right now. Kalshi demo still lists an old closed round, which must be skipped.
    const at = Date.now();
    const m = (list.markets || []).filter(x => Date.parse(x.close_time) > at && Date.parse(x.close_time) - ROUND_MS <= at + 5000)
      .sort((a, b) => Date.parse(a.close_time) - Date.parse(b.close_time))[0];
    if (!m) { S.note = `No open BTC 15-minute market on Kalshi ${mode()} right now.`; return; }
    const left = Date.parse(m.close_time) - Date.now(), elapsed = ROUND_MS - left;
    const key = `${mode()}:${m.ticker}`, t = tried[key] || (tried[key] = { attempts: 0, askedAt: 0 });
    const mine = S.trades.filter(x => x.mode === mode());
    if (t.hands || mine.some(x => x.ticker === m.ticker && (x.status === "open" || x.status === "unconfirmed"))) return;
    // One trade per Kalshi round: after it ends (held or cashed out) the next one waits for the next round.
    if (mine.some(x => x.ticker === m.ticker)) return;
    if (S.startedAt && Date.parse(m.close_time) - ROUND_MS < S.startedAt) { S.note = "Started. Waiting for the next round to begin."; return; }
    // A round that is waiting for its price stays live to the end (the last 5 seconds are too late for an order).
    const waiting = t.waited && S.priceWait !== false;
    const tooLate = ms => ms < (waiting ? 5e3 : LAST_MS);
    if (tooLate(left)) { if (!/^(Order|Bought)/.test(S.note)) S.note = t.skip && (S.minOn || S.checkOn) ? `Skipped this round. ${t.skip}. Waiting for the next one.` : waiting ? "Round is ending. It never got to the price. Waiting for the next one." : "Under 2 minutes left, so no new buy. Waiting for the next round."; return; }
    const must = elapsed >= MUST_MS;
    if (t.attempts >= (waiting ? 20 : 5)) return;
    // While waiting on a price it watches it every 3 seconds and re-checks its pick every 15, so it can switch sides.
    let released = false;
    const stillHigh = t.holding && t.call && priceWait(t, t.call.direction, m);
    if (stillHigh) { S.note = stillHigh; if (Date.now() - t.askedAt < HOLD_ASK_MS) return; }
    else if (t.holding) { t.holding = false; released = true; }   // the price is right now: go
    else if (Date.now() - t.askedAt < ASK_MS) return;
    // When the price it was waiting for arrives, a pick under 20 seconds old is used at once, so the price is not missed.
    const nowCost = t.call ? buyCost(t.call.direction, m) : null;
    const recent = released && t.call && Date.now() - t.askedAt < 20e3 && nowCost != null && t.callCost != null && Math.abs(nowCost - t.callCost) <= 0.05;
    if (!recent) t.askedAt = Date.now();
    const call = recent ? t.call : await makeCall();
    if (tooLate(Date.parse(m.close_time) - Date.now())) { S.note = "Too late in this round. Waiting for the next one."; return; }
    if (!call || call.ticker !== m.ticker) { t.holding = false; S.note = "Waiting for the bot's call on this round."; return; }
    t.call = call;
    if (!recent) t.callCost = buyCost(call.direction, m);
    if (elapsed >= FIRST_MS && !must && !(call.chancePct >= SURE_PCT)) { t.holding = false; S.note = `Call is ${call.direction} ${call.chancePct}%: not sure yet, trying again until minute 3.`; return; }
    // Early buy at your price: only if the bot really believes in that side.
    const early = buyCost(call.direction, m);
    if (elapsed < FIRST_MS && early != null && atBuyIn(+(early * 100).toFixed(2)) && !(call.chancePct >= SURE_PCT)) {
      t.holding = false; S.note = `${call.direction} is at your buy-in price, but the bot is only ${call.chancePct}% sure, so it is not buying early.`; return;
    }
    t.holding = false;
    // The bot can take several seconds to make its call, so read the price again right before buying.
    const fresh = (await kalshi("GET", `/markets/${m.ticker}`)).market;
    if (!fresh) { S.note = "Could not read the price again, so nothing was bought. Trying again."; return; }
    await place(call, { ...m, ...fresh });
  } catch (e) { S.note = e.message || "Auto-trade error."; }
  finally { busy = false; }
}

// ---------- app ----------
let bad = 0, lockedUntil = 0;
function pinOk(req, res) {
  if (Date.now() < lockedUntil) { res.status(429).json({ error: "Too many wrong PINs. Wait 10 minutes." }); return false; }
  const want = String(process.env.AUTOTRADE_PIN || ""), got = String((req.body && req.body.pin) || "");
  const h = s => crypto.createHash("sha256").update(s).digest();
  if (want.length >= 6 && crypto.timingSafeEqual(h(want), h(got))) { bad = 0; return true; }
  if (++bad >= 8) { bad = 0; lockedUntil = Date.now() + 10 * 60e3; }
  res.status(401).json({ error: want.length < 6 ? "Set AUTOTRADE_PIN on Render first." : "Wrong PIN." });
  return false;
}
// Money left in each account (read from Kalshi, kept 10 seconds) and the bot's own profit or loss on it.
const seen = {}, good = {}, reading = {}, lastRead = {};
// Kalshi allows one balance read a second per account. Every part of the bot reads through here: a reading under
// 10 seconds old is reused, simultaneous requests share one call, and calls are spaced at least 1.1 seconds apart.
function readBalance(acct) {
  const g = good[acct];
  if (g && Date.now() - g.at < 10e3) return Promise.resolve(g.j);
  if (!reading[acct]) reading[acct] = (async () => {
    const wait = lastRead[acct] != null ? lastRead[acct] + 1100 - performance.now() : 0;
    if (wait > 0) await new Promise(r => setTimeout(r, wait));
    try {
      const j = await kalshi("GET", "/portfolio/balance", null, acct);
      good[acct] = { at: Date.now(), j };
      return j;
    } finally { lastRead[acct] = performance.now(); delete reading[acct]; }
  })();
  return reading[acct];
}
async function balanceOf(acct) {
  if (!creds(acct).id || !creds(acct).pem) return { balance: null, why: acct === "demo" ? "add KALSHI_DEMO_KEY_ID and KALSHI_DEMO_PRIVATE_KEY on Render" : "no real account key on Render" };
  const c = seen[acct];
  if (c && Date.now() - c.at < 10e3) return c.v;
  let v;
  try {
    const j = await readBalance(acct);
    const n = j.balance_dollars != null ? Number(j.balance_dollars) : Number(j.balance) / 100;
    v = Number.isFinite(n) ? { balance: cents(n) } : { balance: null, why: "Kalshi sent no balance" };
  } catch (e) {
    // Busy is not a bad key: keep showing the last real balance.
    v = e.status === 429 ? (c && c.v.balance != null ? c.v : { balance: null, why: "Kalshi is busy, trying again shortly" }) : { balance: null, why: e.message };
  }
  seen[acct] = { at: Date.now(), v };
  return v;
}
function lastDays(acct, days, now = Date.now()) {
  const done = S.trades.filter(t => t.mode === acct && t.status === "settled" && (t.closedAt || t.at) > now - days * 86400e3);
  return { pnl: cents(done.reduce((a, t) => a + t.pnl, 0)), trades: done.length };
}
function recordOf(acct) {
  const T = S.totals[acct], pct = n => (T.tested ? +(100 * n / T.tested).toFixed(1) : null);
  return { tested: T.tested, right: T.right, wrong: T.wrong, rightPct: pct(T.right), wrongPct: pct(T.wrong) };
}
async function accounts() {
  const out = {};
  await Promise.all(["live", "demo"].map(async a => { out[a] = { ...(await balanceOf(a)), total: S.totals[a].pnl, week: lastDays(a, 7), record: recordOf(a) }; }));
  return out;
}
const labNow = () => { try { return require("./kalshi-learn").labReport(); } catch (_) { return null; } };
// For the paper test lab: the running round at REAL Kalshi prices (public, no key), and your cash-out numbers.
const liveRound = () => shared("lab-round", async () => {
  const r = await fetch(`${HOSTS.live}${API}/markets?series_ticker=${SERIES}&status=open&limit=5`, { headers: { Accept: "application/json" }, signal: AbortSignal.timeout(5000) });
  if (!r.ok) return null;
  return ((await r.json()).markets || []).filter(x => Date.parse(x.close_time) > Date.now()).sort((a, b) => Date.parse(a.close_time) - Date.parse(b.close_time))[0] || null;
}, 4000);
const exits = () => (loaded ? { exitHigh: S.exitHigh, exitLow: S.exitLow } : null);
async function status() {
  const money = await accounts();
  const T = S.totals[mode()], mine = S.trades.filter(t => t.mode === mode());
  return {
    firstRoundAt: S.enabled && S.startedAt ? Math.ceil(S.startedAt / ROUND_MS) * ROUND_MS : null,
    accounts: money, hand: (S.hand || {})[mode()] || { tested: 0, right: 0, wrong: 0 }, mode: mode(), enabled: S.enabled, priceWait: S.priceWait !== false, buyInOn: S.buyInOn === true, buyInPct: S.buyInPct, minOn: S.minOn === true, minPct: S.minPct, checkOn: S.checkOn === true, startOn: S.startOn === true, startMin: S.startMin, lab: labNow(), scorecard: scorecard(mine), perTrade: S.perTrade, dailyLimit: S.dailyLimit, exitHigh: S.exitHigh, exitLow: S.exitLow, note: S.note, missing: missing(),
    today: today(), record: { ...T, rightPct: T.tested ? +(100 * T.right / T.tested).toFixed(1) : null, wrongPct: T.tested ? +(100 * T.wrong / T.tested).toFixed(1) : null },
    waiting: mine.filter(t => t.status === "open" || t.status === "unconfirmed").length,
    recent: mine.slice(-10).reverse()
  };
}
// ---------- the running Kalshi round, for the box that is always on screen ----------
// Read from Kalshi about once a second (real market, no key). Nothing older than a few seconds is passed off as current.
async function roundNow() {
  const m = await shared("round-now", async () => {
    const r = await fetch(`${HOSTS.live}${API}/markets?series_ticker=${SERIES}&status=open&limit=5`, { headers: { Accept: "application/json" }, signal: AbortSignal.timeout(4000) });
    if (!r.ok) return null;
    const open = ((await r.json()).markets || []).filter(x => Date.parse(x.close_time) > Date.now()).sort((a, b) => Date.parse(a.close_time) - Date.parse(b.close_time))[0];
    return open ? { ...open, readAt: Date.now() } : null;
  });
  if (!m || Date.parse(m.close_time) <= Date.now()) return null;          // the old round is never shown as the new one
  return { ticker: m.ticker, closeTime: m.close_time, target: m.floor_strike ?? null, upPct: asPct(m.yes_ask_dollars), downPct: asPct(m.no_ask_dollars), readAt: m.readAt };
}
// ---------- the trade it is in right now, with live numbers ----------
// Public Kalshi market reads and exchange prices (no key used), each shared between viewers. A number that could not
// be read for 10 seconds is left out rather than shown old.
const liveCache = {};
function shared(key, read, every = 900) {
  const c = liveCache[key] || (liveCache[key] = { tried: 0, at: 0, v: null, run: null });
  if (!c.run && Date.now() - c.tried >= every) {
    c.tried = Date.now();
    c.run = read().then(v => { if (v != null) { c.v = v; c.at = Date.now(); } }, () => {}).then(() => { c.run = null; });
  }
  return Promise.resolve(c.run).then(() => (Date.now() - c.at < 10e3 ? c.v : null));
}
const publicMarket = (acct, ticker) => shared(`${acct}:${ticker}`, async () => {
  const r = await fetch(`${HOSTS[acct]}${API}/markets/${encodeURIComponent(ticker)}`, { headers: { Accept: "application/json" }, signal: AbortSignal.timeout(5000) });
  return r.ok ? (await r.json()).market || null : null;
});
const btcNow = () => shared("btc", () => require("./crypto-feeds").getCompositePrice({ symbol: "BTC/USD" }), 1900);
const asPct = v => (Number(v) > 0 && Number(v) < 1 ? +(100 * Number(v)).toFixed(1) : null);
let studied = () => null;
const autoState = () => ({ study: studied(), buyInOn: S.buyInOn === true, buyInPct: S.buyInPct, minOn: S.minOn === true, minPct: S.minPct, checkOn: S.checkOn === true, startOn: S.startOn === true, startMin: S.startMin, priceWait: S.priceWait !== false, exitHigh: S.exitHigh, exitLow: S.exitLow, on: S.enabled, mode: mode(), firstRoundAt: S.enabled && S.startedAt ? Math.ceil(S.startedAt / ROUND_MS) * ROUND_MS : null });
async function liveView() {
  const open = S.trades.filter(t => (t.status === "open" || t.status === "unconfirmed") && Date.parse(t.closeTime) > Date.now());
  const t = open.filter(x => x.mode === mode()).pop() || open.pop();
  if (!t) {
    const [round, btc] = await Promise.all([roundNow(), btcNow()]);
    return { now: Date.now(), auto: autoState(), hand: (S.hand || {})[mode()] || null, trade: null, round, btc: btc ? { price: btc.price, sources: btc.sources } : null };
  }
  const [real, demo, btc, round] = await Promise.all([publicMarket("live", t.ticker), t.mode === "demo" ? publicMarket("demo", t.ticker) : null, btcNow(), roundNow()]);
  const own = t.mode === "demo" ? demo : real, sell = own ? sellPrice(t.direction, own) : null;
  const m = real || demo;
  // Money on this trade right now, and the account since Start was pressed.
  const paid = cents(t.cost + t.fee), n = held(t), soldNet = (t.proceeds || 0) - (t.sellFee || 0);
  const worth = sell == null ? null : cents(n * sell);
  const pnlNow = worth == null ? null : cents(worth - feeFor(n, sell) + soldNet - paid);
  const bal = await balanceOf(t.mode), begin = (S.startBal || {})[t.mode];
  const total = bal.balance != null && worth != null ? cents(bal.balance + worth) : null;
  return {
    now: Date.now(),
    auto: autoState(),
    hand: (S.hand || {})[mode()] || null,
    round,
    money: {
      paid, worth, pnlNow, pnlPct: pnlNow == null || !paid ? null : +(100 * pnlNow / paid).toFixed(1),
      ifWin: cents(n + soldNet - paid), ifLose: cents(soldNet - paid),
      startBalance: begin != null ? begin : null, cash: bal.balance, total,
      sinceStart: total != null && begin != null ? cents(total - begin) : null,
      sinceStartPct: total != null && begin > 0 ? +(100 * (total - begin) / begin).toFixed(1) : null
    },
    trade: { ticker: t.ticker, mode: t.mode, direction: t.direction, status: t.status, count: held(t), costPer: t.costPer, cost: t.cost, fee: t.fee, closeTime: t.closeTime,
      btcIn: t.btcIn ?? null, btcAbout: t.btcIn == null && t.seen ? t.seen.price ?? null : null, targetIn: t.targetIn ?? null },
    market: m ? { from: real ? "live" : "demo", target: m.floor_strike ?? null, upPct: asPct(m.yes_ask_dollars), downPct: asPct(m.no_ask_dollars) } : null,
    demoTarget: demo ? demo.floor_strike ?? null : null,
    sellPct: sell == null ? null : +(100 * sell).toFixed(1),
    btc: btc ? { price: btc.price, sources: btc.sources } : null
  };
}
const dollars = v => { const n = Number(v); return Number.isFinite(n) && n >= 1 && n <= 100 ? cents(n) : null; };

function register(app, opts) {
  makeCall = opts.makeCall;
  look = opts.look || look;
  studied = opts.studied || studied;
  const ready = async res => {
    if (!loaded) try { await load(); } catch (_) {}
    if (!loaded) res.status(503).json({ error: "Saved auto-trade record is not readable yet. Try again." });
    return loaded;
  };
  load().catch(() => {});
  app.get("/api/autotrade/info", async (req, res) => { if (!(await ready(res))) return; res.json({ mode: mode(), missing: missing() }); });
  // Balances and records can be seen without the PIN (owner's choice). Trading and switching still need it.
  app.get("/api/autotrade/view", async (req, res) => { if (!(await ready(res))) return; res.json(await status()); });
  app.get("/api/autotrade/when", async (req, res) => {
    if (!(await ready(res))) return;
    const acct = req.query.mode === "live" || req.query.mode === "demo" ? req.query.mode : mode();
    res.json({ mode: acct, ...whenWin(S.trades.filter(t => t.mode === acct), String(req.query.tz || "")) });
  });
  app.get("/api/autotrade/live", async (req, res) => { if (!(await ready(res))) return; res.json(await liveView()); });
  app.post("/api/autotrade/status", async (req, res) => { if (!pinOk(req, res) || !(await ready(res))) return; res.json(await status()); });
  app.post("/api/autotrade/start", async (req, res) => {
    if (!pinOk(req, res) || !(await ready(res))) return;
    if (req.body.mode && req.body.mode !== mode()) return res.status(400).json({ error: "The bot is on the other account. Tap your account choice again." });
    if (mode() === "live" && req.body.mode !== "live") return res.status(400).json({ error: "The bot is set to REAL money. Tap Start again to confirm." });
    const need = missing();
    if (need.length) return res.status(400).json({ error: "Missing on Render: " + need.join(", ") });
    const per = dollars(req.body.perTrade), lim = req.body.dailyLimit === null ? null : dollars(req.body.dailyLimit);
    if (per == null) return res.status(400).json({ error: "Amount per trade must be $1 to $100." });
    if (req.body.dailyLimit !== null && lim == null) return res.status(400).json({ error: "Daily loss limit must be $1 to $100, or no limit." });
    if (lim != null && per > lim) return res.status(400).json({ error: "Amount per trade can't be more than the daily loss limit." });
    const high = Number(req.body.exitHigh), low = Number(req.body.exitLow);
    if (!(high >= 1 && high <= 100 && low >= 1 && low <= 100 && low < high)) return res.status(400).json({ error: "Cash-out numbers must be 1% to 100%, with the low one under the high one." });
    try {
      const j = await readBalance(mode());
      const n = j.balance_dollars != null ? Number(j.balance_dollars) : Number(j.balance) / 100;
      if (!S.enabled && Number.isFinite(n)) S.startBal = { ...(S.startBal || {}), [mode()]: cents(n) };
    }
    catch (e) { return res.status(400).json({ error: e.status === 429 ? "Kalshi is busy (too many requests). Wait a minute and tap Start again." : `Kalshi (${mode()}) did not accept the key: ${e.message}` }); }
    // A new high cash-out number moves the "too high" line, so waits made under the old number are dropped.
    if (high !== S.exitHigh) for (const t of Object.values(tried)) { delete t.high; delete t.waited; delete t.holding; }
    S.perTrade = per; S.dailyLimit = lim; S.exitHigh = high; S.exitLow = low;
    if (!S.enabled) S.startedAt = Date.now();   // changing numbers while running does not skip a round
    S.enabled = true; S.note = "Running."; save();
    res.json(await status());
  });
  // Demo / Real switch. Always leaves the bot paused, so nothing trades on the new account until Start is pressed.
  app.post("/api/autotrade/mode", async (req, res) => {
    if (!pinOk(req, res) || !(await ready(res))) return;
    const to = req.body.mode;
    if (to !== "demo" && to !== "live") return res.status(400).json({ error: "Pick Demo or Real." });
    if (to === mode()) return res.json(await status());
    const name = to === "live" ? "Real" : "Demo";
    if (!creds(to).id || !creds(to).pem) return res.status(400).json({ error: `No ${name} key on Render yet, so it did not switch.` });
    if (to === "live" && !(UP_URL && UP_TOKEN)) return res.status(400).json({ error: "Upstash variables are needed for real money, so it did not switch." });
    try { await readBalance(to); }
    catch (e) {   // busy: switch anyway (it stays paused, and Start checks the key again)
      if (e.status !== 429) return res.status(400).json({ error: `Kalshi did not accept the ${name} key, so it did not switch: ${e.message}` });
    }
    stop("Paused to switch accounts.");
    for (let i = 0; busy && i < 150; i++) await new Promise(r => setTimeout(r, 100));   // let a trade in progress finish first
    if (busy) return res.status(409).json({ error: "The bot is paused but still finishing a step. Tap the switch again." });
    S.enabled = false; S.chosen = to; S.mode = to; S.note = `Switched to ${name}. Press Start to trade.`;
    await save();
    res.json(await status());
  });
  // The Cash out button: sells the open trade shown in the app. Works while paused too.
  app.post("/api/autotrade/cashout", async (req, res) => {
    if (!pinOk(req, res) || !(await ready(res))) return;
    for (let i = 0; (busy || watching) && i < 150; i++) await new Promise(r => setTimeout(r, 100));   // never sell while the bot is mid-step
    if (busy || watching) return res.status(409).json({ error: "The bot is finishing a step. Tap Cash out again." });
    busy = true; watching = true;
    try {
      const t = S.trades.find(x => (x.status === "open" || x.status === "unconfirmed") && x.ticker === req.body.ticker && x.mode === req.body.mode && Date.parse(x.closeTime) > Date.now());
      if (!t) return res.status(400).json({ error: "There is no open trade to cash out." });
      if (t.status === "unconfirmed" && !(await confirmOrder(t))) return res.status(400).json({ error: "Kalshi does not show any contracts held for this order, so there is nothing to sell. Check your Kalshi app." });
      if (t.selling) return res.status(409).json({ error: "A sale is still being checked. Try again in a few seconds." });
      await checkAdd(t);
      const m = (await kalshi("GET", `/markets/${t.ticker}`, null, t.mode)).market, price = m && sellPrice(t.direction, m);
      if (price == null) return res.status(400).json({ error: "Nobody is buying your side on Kalshi right now, so it could not sell." });
      if (!realOffer(t.direction, m)) return res.status(400).json({ error: `Kalshi's buyers dropped away for a moment (only ${(price * 100).toFixed(0)}% offered), so it did not sell that low. Tap Cash out again.` });
      const n = held(t), filled = await sellNow(t, price, "manual");
      if (!filled) return res.status(400).json({ error: S.note.startsWith("Cashed") || !/cash out|sold|confirm/i.test(S.note) ? "Nothing sold: the price moved. Tap Cash out again." : S.note });
      res.json({ ...(await status()), cashed: { filled, of: n, pnl: t.status === "settled" ? t.pnl : null } });
    } catch (e) { res.status(502).json({ error: e.message || "Cash out failed." }); }
    finally { busy = false; watching = false; }
  });
  // New cash-out numbers at any time, also during a trade. Nothing is started, paused or skipped.
  // Buy by hand, or add to the trade you are in. "quote" only says what it would be; "buy" sends the order.
  const hand = send => async (req, res) => {
    if (!pinOk(req, res) || !(await ready(res))) return;
    for (let i = 0; (busy || watching) && i < 150; i++) await new Promise(r => setTimeout(r, 100));
    if (busy || watching) return res.status(409).json({ error: "The bot is finishing a step. Tap again." });
    busy = true; watching = true;
    try {
      const q = await handQuote(req.body);
      const quote = { direction: q.direction, pct: +(q.cost * 100).toFixed(1), count: q.count, total: q.total, adding: q.adding, over: q.over };
      if (!send) return res.json({ ...(await status()), quote });
      const seenPct = Number(req.body.seenPct);
      if (!(quote.pct <= seenPct + 3)) return res.status(409).json({ error: `The price moved to ${quote.pct}%, so nothing was bought. Tap again to see the new price.` });
      const bought = await handBuy(q);
      res.json({ ...(await status()), bought });
    } catch (e) { res.status(400).json({ error: e.message || "Buy failed." }); }
    finally { busy = false; watching = false; }
  };
  app.post("/api/autotrade/quote", hand(false));
  app.post("/api/autotrade/buy", hand(true));
  app.post("/api/autotrade/exits", async (req, res) => {
    if (!pinOk(req, res) || !(await ready(res))) return;
    const high = Number(req.body.exitHigh), low = Number(req.body.exitLow);
    if (!(high >= 1 && high <= 100 && low >= 1 && low <= 100 && low < high)) return res.status(400).json({ error: "Cash-out numbers must be 1% to 100%, with the low one under the high one." });
    if (high !== S.exitHigh) for (const t of Object.values(tried)) { delete t.high; delete t.waited; delete t.holding; }
    S.exitHigh = high; S.exitLow = low; await save();
    res.json(await status());
  });
  // The "wait for a better price" button. Changes only that: nothing is started, paused or sold.
  app.post("/api/autotrade/wait", async (req, res) => {
    if (!pinOk(req, res) || !(await ready(res))) return;
    if (typeof req.body.on !== "boolean") return res.status(400).json({ error: "Pick on or off." });
    S.priceWait = req.body.on; await save();
    res.json(await status());
  });
  // Your buy-in price: on or off, and the percent. Changes only that: nothing is started, paused or sold.
  app.post("/api/autotrade/buyin", async (req, res) => {
    if (!pinOk(req, res) || !(await ready(res))) return;
    const pct = Number(req.body.pct);
    if (typeof req.body.on !== "boolean" || !(pct >= 1 && pct <= 99)) return res.status(400).json({ error: "Pick on or off, and a buy-in price from 1% to 99%." });
    S.buyInOn = req.body.on; S.buyInPct = pct; await save();
    res.json(await status());
  });
  app.post("/api/autotrade/filters", async (req, res) => {
    if (!pinOk(req, res) || !(await ready(res))) return;
    const { minOn, minPct, checkOn, startOn, startMin } = req.body;
    if ([minOn, checkOn, startOn].some(v => v !== undefined && typeof v !== "boolean")) return res.status(400).json({ error: "That switch must be on or off." });
    if (minPct !== undefined && !(Number(minPct) >= 50 && Number(minPct) <= 99)) return res.status(400).json({ error: "The minimum sure level must be 50% to 99%." });
    if (startMin !== undefined && !(Number.isInteger(Number(startMin)) && Number(startMin) >= 3 && Number(startMin) <= 12)) return res.status(400).json({ error: "The earliest buy time must be minute 3 to 12." });
    if (startOn !== undefined) S.startOn = startOn;
    if (startMin !== undefined) S.startMin = Number(startMin);
    if (minOn !== undefined) S.minOn = minOn;
    if (minPct !== undefined) S.minPct = Number(minPct);
    if (checkOn !== undefined) S.checkOn = checkOn;
    for (const t of Object.values(tried)) delete t.skip;
    await save();
    res.json(await status());
  });
  app.post("/api/autotrade/pause", async (req, res) => {
    if (!pinOk(req, res) || !(await ready(res))) return;
    stop("Paused."); res.json(await status());
  });
  const timer = setInterval(() => { if (!loaded) load().catch(() => {}); else tick(); }, 3000);
  if (timer.unref) timer.unref();
  const exits = setInterval(() => watchExits().catch(() => {}), 1000);
  if (exits.unref) exits.unref();
}

module.exports = { liveRound, exits, register, _test: { whenWin, tick, sizeFor, feeFor, load, state: () => S, tried } };
