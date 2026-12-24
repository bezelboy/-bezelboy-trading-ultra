"use strict";
// health.js - every 15 minutes the bot checks itself, fixes what it safely can, and writes down what it could not.
// See the result any time at /api/status. It fixes running problems (failed saves, a price feed stuck on "off",
// late grading, a model that was not refreshed, a storage limit getting close). It cannot rewrite its own code: a
// problem in the code shows up here, but a person has to change the file. It never places or cancels a trade and never
// deletes a saved prediction or anything it learned.
const store = require("./store");
const EVERY = 15 * 60e3, FIRST = 2 * 60e3, KEY = "bezelboy_health";
const LIMITS = { commands: 500000, bytes: 10e9, storage: 250e6 };          // Upstash free plan, per month / total
let deps = null, last = null, running = false, usage = null, counted = { commands: 0, bytes: 0 };
const history = [];
const within = (ms, p) => Promise.race([p, new Promise((_, rej) => { const t = setTimeout(() => rej(new Error("no answer in " + ms / 1000 + " s")), ms); if (t.unref) t.unref(); })]);
const monthOf = t => new Date(t).toISOString().slice(0, 7);

// What was used this month (counted from when this check was first installed).
async function countUsage(now) {
  if (!usage) {
    const saved = store.enabled() ? await store.get(KEY) : null;
    usage = saved ? JSON.parse(saved) : { month: monthOf(now), since: now, commands: 0, bytes: 0, sizes: {} };
  }
  if (usage.month !== monthOf(now)) usage = { month: monthOf(now), since: now, commands: 0, bytes: 0, sizes: usage.sizes, most: usage.most };
  usage.commands += store.stats.commands - counted.commands; usage.bytes += store.stats.bytes - counted.bytes;
  counted = { commands: store.stats.commands, bytes: store.stats.bytes };
  Object.assign(usage.sizes, store.stats.sizes);
  const days = Math.max((now - usage.since) / 86400e3, 0.25);
  const month = v => Math.round(v / days * 31);
  return { storedBytes: Object.values(usage.sizes).reduce((a, b) => a + b, 0), commandsSoFar: usage.commands, bytesSoFar: usage.bytes,
    commandsPerMonth: month(usage.commands), bytesPerMonth: month(usage.bytes), measuredForHours: +((now - usage.since) / 3600e3).toFixed(1) };
}

async function run(now = Date.now()) {
  if (running) return last;
  running = true;
  const checks = [];
  const add = (name, ok, detail, fixed) => checks.push({ name, ok, detail, ...(fixed ? { fixed } : {}) });
  const check = async (name, fn) => { try { await fn(); } catch (e) { add(name, false, String(e.message || e).slice(0, 160)); } };
  try {
    await check("Saving", async () => {
      if (!store.enabled()) return add("Saving", false, "Permanent storage is not set up, so learning is lost on a restart.");
      let fixed = null;
      const failedRecently = store.stats.lastErrorAt && (!store.stats.lastOkAt || store.stats.lastErrorAt > store.stats.lastOkAt);
      if (failedRecently) fixed = (await within(20000, store.flush())) ? "saved everything that was waiting" : null;
      const stamp = String(now);
      const ok = (await store.put(KEY + "_test", stamp)) && (await store.get(KEY + "_test")) === stamp;
      add("Saving", ok, ok ? "A test save was written and read back." : "Saving is failing: " + store.stats.lastError + ". It keeps the changes and keeps trying.", fixed);
    });
    let use = null;
    await check("Storage limits", async () => {
      use = await countUsage(now);
      const worst = Math.max(use.commandsPerMonth / LIMITS.commands, use.bytesPerMonth / LIMITS.bytes);
      let fixed = null;
      // judged only after a few hours of counting, so one busy start does not slow everything down
      if (use.measuredForHours >= 3) {
        const next = worst > 0.8 ? Math.min(store.getSlow() * 2, 8) : worst < 0.3 ? Math.max(store.getSlow() / 2, 1) : store.getSlow();
        if (next !== store.getSlow()) { fixed = next > store.getSlow() ? "now saves less often to stay under the monthly limit" : "back to saving at the normal pace"; store.setSlow(next); }
      }
      const full = use.storedBytes / LIMITS.storage;
      // Running short of room (storage or memory): shorten the old explanations. Nothing learned is removed.
      if (full > 0.6 || process.memoryUsage().rss > 400 * 1048576) {
        const n = require("./kalshi-learn").trimOldText();
        if (n) fixed = `made room by shortening the explanations in ${n} old predictions (all results and learning kept)`;
      }
      add("Storage limits", worst < 1 && full < 0.8,
        `Space used about ${(use.storedBytes / 1e6).toFixed(1)} of 250 MB. On pace for ${use.commandsPerMonth.toLocaleString("en-US")} of 500,000 commands and ${(use.bytesPerMonth / 1e9).toFixed(1)} of 10 GB this month.`, fixed);
      await store.put(KEY, JSON.stringify(usage));
    });
    await check("Bitcoin price", async () => {
      const feeds = require("./crypto-feeds");
      const read = () => within(10000, feeds.getCompositePrice({ symbol: "BTC/USD" }));
      let p = await read().catch(() => null), fixed = null;
      if (!p) { feeds._down.clear(); p = await read().catch(() => null); if (p) fixed = "tried the exchanges again and got them back"; }
      add("Bitcoin price", !!p, p ? `$${p.price} from ${p.sources.join(", ")}` : "Fewer than two exchanges are answering.", fixed);
    });
    await check("Kalshi", async () => {
      const flips = require("./kalshi-flips");
      let live = flips.current(), fixed = null;
      if (!live) { await within(10000, flips.snapshot()); live = flips.current(); if (live) fixed = "read Kalshi again"; }
      add("Kalshi", !!live, live ? "Live round is being read." : "No fresh Kalshi round right now.", fixed);
    });
    await check("Learning and grading", async () => {
      const kl = require("./kalshi-learn");
      let h = kl.health(), fixed = null;
      if (h.overdue) { const before = h.overdue; await within(30000, kl.resolveDue()); h = kl.health(); if (h.overdue < before) fixed = `graded ${before - h.overdue} late result(s)`; }
      const auto = String(process.env.KALSHI_AUTO || "").toLowerCase() !== "off";
      const quiet = auto && h.lastCallAt && now - h.lastCallAt > 30 * 60e3;
      add("Learning and grading", h.loaded && !h.overdue && !quiet,
        !h.loaded ? "Saved learning has not loaded yet." : `${h.records} predictions saved, ${h.overdue} waiting too long for a result${quiet ? ", and no new call for over 30 minutes" : ""}.`, fixed);
      usageNote = h.inUse;
      // The bot must never know less than it did before.
      if (h.loaded && usage) {
        const most = usage.most || { records: 0, learned: 0 };
        const lost = h.records < most.records || h.learned < most.learned;
        add("Nothing forgotten", !lost, lost ? `Fewer than before: ${h.records} predictions (was ${most.records}), ${h.learned} learned results (was ${most.learned}).` : `${h.records} predictions and ${h.learned} learned results kept.`);
        usage.most = { records: Math.max(most.records, h.records), learned: Math.max(most.learned, h.learned) };
        if (store.enabled()) await store.put(KEY, JSON.stringify(usage));
      }
    });
    await check("History model", async () => {
      const brain = require("./kalshi-brain");
      let m = brain.status(), fixed = null;
      if (!m || now - Date.parse(m.trainedAt) > 2 * 3600e3) { await within(30000, brain.train(deps)); const n = brain.status(); if (n && n !== m) fixed = "trained again on fresh data"; m = n; }
      add("History model", !!m, m ? `Last trained ${new Date(m.trainedAt).toISOString()}.` : "Not trained yet.", fixed);
    });
    await check("Memory", async () => {
      const mb = Math.round(process.memoryUsage().rss / 1048576);
      add("Memory", mb < 430, `${mb} of 512 MB in use.`);
    });
  } finally { running = false; }
  const problems = checks.filter(c => !c.ok);
  last = { checkedAt: new Date(now).toISOString(), ok: !problems.length, problems: problems.length, checks, improvementsInUse: usageNote,
    note: "Checked every 15 minutes while the server is awake. It fixes running problems; it cannot rewrite its own code." };
  for (const c of checks) if (!c.ok || c.fixed) history.push({ at: last.checkedAt, ...c });
  if (history.length > 100) history.splice(0, history.length - 100);
  if (problems.length) console.warn("[health] " + problems.map(c => c.name + ": " + c.detail).join(" | "));
  return last;
}
let usageNote = null;

function register(app, d) {
  deps = d;
  app.get("/api/status", (req, res) => res.json(last ? { ...last, recentProblemsAndFixes: history.slice(-20).reverse() } : { note: "The first check runs 2 minutes after the server starts." }));
  for (const t of [setTimeout(() => run().catch(() => {}), FIRST), setInterval(() => run().catch(() => {}), EVERY)]) if (t.unref) t.unref();
  // Render stops the server before a restart or an update: save what is still waiting first.
  if (!register.hooked) {
    register.hooked = true;
    process.once("SIGTERM", () => { const t = setTimeout(() => process.exit(0), 20000); if (t.unref) t.unref(); store.flush().catch(() => {}).then(() => process.exit(0)); });
  }
}
module.exports = { register, run };
