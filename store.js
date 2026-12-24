"use strict";
// store.js - every save to permanent storage (Upstash) goes through here, so that:
//  - a save that does not work is noticed and tried again (it was silently ignored before),
//  - frequent saves are grouped, to stay inside the free plan's monthly limits,
//  - large values are compressed, which keeps storage and bandwidth small.
const zlib = require("zlib");
const URL_ = () => process.env.UPSTASH_REDIS_REST_URL, TOKEN = () => process.env.UPSTASH_REDIS_REST_TOKEN;
const BIG = 20000, RETRY_MS = 60e3, TIMEOUT = 20e3, FIRST_MS = 2000;
const stats = { commands: 0, bytes: 0, failed: 0, lastOkAt: null, lastError: null, lastErrorAt: null, sizes: {} };
const jobs = new Map();                                  // name -> { run, every, timer, last, pending, running }
let slow = 1;                                            // the health check raises this when a monthly limit is getting close

const enabled = () => !!(URL_() && TOKEN());
const pack = s => (s.length > BIG ? "gz:" + zlib.gzipSync(s).toString("base64") : s);
const unpack = s => (typeof s === "string" && s.startsWith("gz:") ? zlib.gunzipSync(Buffer.from(s.slice(3), "base64")).toString() : s);
function failed(e) { stats.failed++; stats.lastError = String((e && e.message) || e).slice(0, 200); stats.lastErrorAt = Date.now(); return false; }

// One write. true only if the storage says it was saved.
async function put(key, text) {
  if (!enabled()) return true;
  const body = pack(text);
  stats.commands++; stats.bytes += body.length;
  try {
    const r = await fetch(`${URL_()}/set/${key}`, { method: "POST", headers: { Authorization: `Bearer ${TOKEN()}` }, body, signal: AbortSignal.timeout(TIMEOUT) });
    let j = null; try { j = await r.json(); } catch (_) {}
    if (!r.ok || (j && j.error)) return failed((j && j.error) || "storage answered " + r.status);
    stats.lastOkAt = Date.now(); stats.sizes[key] = body.length;
    return true;
  } catch (e) { return failed(e); }
}
// One read: the saved text, or null if nothing was saved. Throws if it could not be read.
async function get(key) {
  stats.commands++;
  const r = await fetch(`${URL_()}/get/${key}`, { headers: { Authorization: `Bearer ${TOKEN()}` }, signal: AbortSignal.timeout(TIMEOUT) });
  const j = await r.json();
  if (!r.ok || !j || j.error) throw new Error("storage read failed");
  if (typeof j.result !== "string") return null;
  stats.bytes += j.result.length; stats.sizes[key] = j.result.length;
  return unpack(j.result);
}

async function runJob(job) {
  clearTimeout(job.timer); job.timer = null;
  if (!job.pending) return true;
  if (job.running) { await job.running; return runJob(job); }
  job.pending = false; job.last = Date.now();
  job.running = Promise.resolve().then(job.run).then(ok => ok !== false, e => failed(e));
  const ok = await job.running;
  job.running = null;
  if (!ok) { job.pending = true; arm(job, RETRY_MS); }   // kept, and tried again
  else if (job.pending) arm(job);
  return ok;
}
function arm(job, wait) {
  if (job.timer) return;                                  // already on its way: later changes ride along
  const delay = wait != null ? wait : Math.max(FIRST_MS, job.last + job.every * slow - Date.now());
  job.timer = setTimeout(() => runJob(job), delay);
  if (job.timer.unref && delay > FIRST_MS) job.timer.unref();
}
// "This changed, save it soon": run() writes the newest version, at most once per `every` ms.
function later(name, run, every = 60e3) {
  let job = jobs.get(name);
  if (!job) jobs.set(name, job = { run, every, timer: null, last: 0, pending: false, running: null });
  job.run = run; job.every = every; job.pending = true;
  if (!job.running) arm(job);
}
// Save everything still waiting, now (before a restart, or when the health check finds a failed save).
async function flush() { const r = await Promise.all([...jobs.values()].map(runJob)); return r.every(Boolean); }
const waiting = () => [...jobs.values()].filter(j => j.pending).length;

module.exports = { put, get, later, flush, waiting, stats, enabled, setSlow: n => { slow = n; }, getSlow: () => slow };
