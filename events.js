"use strict";
// events.js - CPI / FOMC / NFP event filter (#5). It only FLAGS and TRIMS confidence. It never skips a call.
//
// Real dates only: the Fed's FOMC calendar and the BLS release schedules (CPI, Employment Situation = NFP) are fetched from
// the official sites and cached for 12 hours (and on disk, so a restart without internet still has them). If a page changes
// layout or blocks the request, edit events.json (an array of { "name": "CPI", "at": "2027-01-13T13:30:00Z" }): it is merged on
// top and wins. If nothing is known, the filter says "event data unavailable" and changes nothing. It never guesses a date.
const fs = require("fs");
const path = require("path");

const CACHE_FILE = path.join(__dirname, "events-cache.json");
const OVERRIDE_FILE = path.join(__dirname, "events.json");
const TTL = 12 * 3600e3, TIMEOUT = 8000;
const UA = "Mozilla/5.0 (compatible; bezelboy-trading-ultra/1.0)";
const SOURCES = {
  FOMC: "https://www.federalreserve.gov/monetarypolicy/fomccalendars.htm",
  CPI: "https://www.bls.gov/schedule/news_release/cpi.htm",
  NFP: "https://www.bls.gov/schedule/news_release/empsit.htm"
};
const MON = { jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5, jul: 6, aug: 7, sep: 8, oct: 9, nov: 10, dec: 11 };
const monthIdx = s => MON[String(s).slice(0, 3).toLowerCase()];

// 8:30 ET or 14:00 ET on a given calendar date -> UTC milliseconds (handles daylight saving).
function etToUtc(y, mo, d, h, mi) {
  const guess = Date.UTC(y, mo, d, h, mi);
  const parts = new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" }).formatToParts(new Date(guess));
  const g = k => +parts.find(p => p.type === k).value;
  const asLocal = Date.UTC(g("year"), g("month") - 1, g("day"), g("hour") % 24, g("minute"));
  return guess - (asLocal - guess);
}
const strip = html => String(html).replace(/<script[\s\S]*?<\/script>/gi, " ").replace(/<style[\s\S]*?<\/style>/gi, " ").replace(/<[^>]+>/g, " ").replace(/&nbsp;|&#160;/g, " ").replace(/\s+/g, " ");

function parseBls(html, name) {
  const text = strip(html), re = /([A-Z][a-z]{2,8})\.?\s+(\d{1,2}),\s+(20\d{2})\s+(\d{1,2}):(\d{2})\s*([AP]M)/g, seen = new Set(), out = [];
  let m;
  while ((m = re.exec(text))) {
    const mo = monthIdx(m[1]);
    if (mo === undefined) continue;
    let h = +m[4] % 12;
    if (m[6] === "PM") h += 12;
    const at = etToUtc(+m[3], mo, +m[2], h, +m[5]);
    if (!seen.has(at)) { seen.add(at); out.push({ name, at }); }
  }
  return out;
}
function parseFomc(html) {
  const out = [], heads = [...String(html).matchAll(/(20\d{2})\s+FOMC\s+Meetings/gi)];
  heads.forEach((hd, i) => {
    const chunk = html.slice(hd.index, i + 1 < heads.length ? heads[i + 1].index : html.length);
    const months = [...chunk.matchAll(/fomc-meeting__month[^>]*>\s*(?:<[^>]+>\s*)*([A-Za-z\/]+)/g)].map(x => x[1]);
    const dates = [...chunk.matchAll(/fomc-meeting__date[^>]*>\s*(\d{1,2})(?:\s*[-\u2013]\s*(\d{1,2}))?/g)].map(x => x[2] ? +x[2] : +x[1]);
    if (!months.length || months.length !== dates.length) return;
    months.forEach((mo, k) => {
      const parts = mo.split("/"), end = monthIdx(parts[parts.length - 1]);
      if (end === undefined) return;
      out.push({ name: "FOMC", at: etToUtc(+hd[1], end, dates[k], 14, 0) }); // statement is at 2:00 pm ET on the last day
    });
  });
  return out;
}

async function getText(url, fetchImpl) {
  const ctrl = new AbortController(), t = setTimeout(() => ctrl.abort(), TIMEOUT);
  try {
    const res = await fetchImpl(url, { signal: ctrl.signal, headers: { "User-Agent": UA, "Accept": "text/html" } });
    if (!res.ok) throw new Error("HTTP " + res.status);
    return await res.text();
  } finally { clearTimeout(t); }
}
const readJson = f => { try { return JSON.parse(fs.readFileSync(f, "utf8")); } catch (_) { return null; } };

let mem = null, pending = null;
async function refresh(fetchImpl, now) {
  const cache = mem || readJson(CACHE_FILE) || { fetchedAt: 0, events: [], sources: {} };
  if (cache.fetchedAt && now - cache.fetchedAt < TTL) return (mem = cache);
  const names = Object.keys(SOURCES);
  const got = await Promise.allSettled(names.map(async n => {
    const html = await getText(SOURCES[n], fetchImpl);
    const ev = n === "FOMC" ? parseFomc(html) : parseBls(html, n);
    if (!ev.length) throw new Error("page loaded but no dates could be read from it");
    return ev;
  }));
  const next = { fetchedAt: now, events: [], sources: {} };
  names.forEach((n, i) => {
    if (got[i].status === "fulfilled") { next.events.push(...got[i].value); next.sources[n] = { ok: true, count: got[i].value.length }; }
    else { next.events.push(...cache.events.filter(e => e.name === n)); next.sources[n] = { ok: false, error: String(got[i].reason && got[i].reason.message || got[i].reason), usingSavedCopy: cache.events.some(e => e.name === n) }; }
  });
  if (got.every(g => g.status === "rejected")) next.fetchedAt = now - TTL + 10 * 60e3; // nothing worked: try again in ~10 minutes
  try { fs.writeFileSync(CACHE_FILE, JSON.stringify(next)); } catch (_) {}
  return (mem = next);
}
async function load(fetchImpl = fetch, now = Date.now()) {
  if (!pending) pending = refresh(fetchImpl, now).catch(() => mem || { fetchedAt: 0, events: [], sources: {} }).finally(() => { pending = null; });
  const base = await pending;
  let events = base.events.slice(), overrides = 0;
  const o = readJson(OVERRIDE_FILE), list = Array.isArray(o) ? o : o && Array.isArray(o.events) ? o.events : [];
  for (const e of list) {
    const at = Date.parse(e && e.at);
    if (!e || !e.name || !Number.isFinite(at)) continue;
    events = events.filter(x => !(x.name === e.name && Math.abs(x.at - at) < 36 * 3600e3));
    events.push({ name: String(e.name), at }); overrides++;
  }
  events.sort((a, b) => a.at - b.at);
  return { events, sources: base.sources, fetchedAt: base.fetchedAt, overrides };
}

// Effect on one prediction that runs from now to now + ivMs.
function windowFor(events, now, ivMs) {
  const flagged = [];
  let factor = 1, f = 0;
  for (const e of events) {
    const mins = Math.round((e.at - now) / 60e3);
    if (e.at >= now && e.at <= now + ivMs) { flagged.push({ name: e.name, at: new Date(e.at).toISOString(), relation: "inside this prediction window", minutes: mins }); factor = Math.min(factor, 0.85); f = Math.max(f, 1); }
    else if (e.at < now && now - e.at <= 30 * 60e3) { flagged.push({ name: e.name, at: new Date(e.at).toISOString(), relation: "released in the last 30 minutes", minutes: mins }); factor = Math.min(factor, 0.92); f = Math.max(f, 0.6); }
  }
  return { flagged, factor, f };
}
async function assess(now, ivMs, fetchImpl = fetch) {
  const data = await load(fetchImpl, now);
  if (!data.events.length) return { available: false, factor: 1, f: 0, flagged: [], lines: ["Event filter: event data unavailable right now (the official calendars could not be read), so nothing was flagged."], sources: data.sources };
  const w = windowFor(data.events, now, ivMs), next = data.events.find(e => e.at > now);
  const lines = w.flagged.map(e => `Event filter: ${e.name} ${e.minutes >= 0 ? "is due in " + e.minutes + " min" : "came out " + (-e.minutes) + " min ago"} (${e.relation}). Prices can jump on the release, so confidence is trimmed ${Math.round((1 - w.factor) * 100)}%. The call itself is unchanged.`);
  return {
    available: true, factor: w.factor, f: w.f, flagged: w.flagged, lines, sources: data.sources, overrides: data.overrides,
    next: next ? { name: next.name, at: new Date(next.at).toISOString(), inHours: +((next.at - now) / 3600e3).toFixed(1) } : null,
    knownEvents: data.events.length, newest: data.events.length ? new Date(data.events[data.events.length - 1].at).toISOString() : null
  };
}
module.exports = { assess, load, windowFor, parseBls, parseFomc, etToUtc, _reset: () => { mem = null; pending = null; } };
