// Kalshi moved info requests (GET) to "read" servers. Orders (POST, PUT, DELETE) stay where they were.
// Demo changed December 28, 2026. Real money changes January 14, 2027.
const READ_HOSTS = {
  "https://external-api.demo.kalshi.co/": "https://external-api-read.demo.kalshi.co/",
  "https://external-api.kalshi.com/": "https://external-api-read.kalshi.com/"
};
const realFetch = globalThis.fetch;
globalThis.fetch = function (input, options) {
  const method = String((options && options.method) || "GET").toUpperCase();
  if (method === "GET" && typeof input === "string") {
    for (const [from, to] of Object.entries(READ_HOSTS)) {
      if (input.startsWith(from)) { input = to + input.slice(from.length); break; }
    }
  }
  return realFetch.call(this, input, options);
};
