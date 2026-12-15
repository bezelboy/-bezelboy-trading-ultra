
const express = require("express");
const cors = require("cors");

const app = express();
const PORT = process.env.PORT || 3000;

app.use(cors());
app.use(express.json());

const API_KEY = process.env.TWELVE_DATA_API_KEY;

app.get("/api/health", (req, res) => {
  res.json({
    status: "online",
    service: "BezelBoy Trading Ultra",
    marketDataConnected: Boolean(API_KEY)
  });
});

app.get("/api/quote", async (req, res) => {
  try {
    if (!API_KEY) {
      return res.status(503).json({
        error: "Market data API key is not configured."
      });
    }

    const symbol = String(req.query.symbol || "EUR/USD");

    if (!/^[A-Za-z0-9/_-]{1,30}$/.test(symbol)) {
      return res.status(400).json({
        error: "Invalid market symbol."
      });
    }

    const url = new URL("https://api.twelvedata.com/quote");
    url.searchParams.set("symbol", symbol);
    url.searchParams.set("apikey", API_KEY);

    const response = await fetch(url);
    const data = await response.json();

    if (!response.ok || data.status === "error" || !data.close) {
      return res.status(502).json({
        error: data.message || "Unable to retrieve market data."
      });
    }

    res.json({
      symbol: data.symbol,
      name: data.name,
      exchange: data.exchange,
      currency: data.currency,
      price: Number(data.close),
      change: Number(data.change),
      percentChange: Number(data.percent_change),
      timestamp: data.datetime,
      source: "Twelve Data"
    });

  } catch (error) {
    res.status(500).json({
      error: "Market data request failed."
    });
  }
});

app.listen(PORT, "0.0.0.0", () => {
  console.log(`BezelBoy Trading Ultra API running on port ${PORT}`);
});
