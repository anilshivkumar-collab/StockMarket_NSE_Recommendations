const express = require("express");
const axios = require("axios");
const fs = require("fs");
const path = require("path");
const ExcelJS = require("exceljs");
const tf = require("@tensorflow/tfjs");
const YahooFinance = require("yahoo-finance2").default;
const yahooFinance = new YahooFinance({ suppressNotices: ["ripHistorical"] });

const app = express();
const PORT = process.env.PORT || 3000;

app.use(express.json());
app.use(express.static(path.join(__dirname, "public")));

const NSE_ARCHIVE_LISTINGS_URL =
  "https://archives.nseindia.com/content/equities/EQUITY_L.csv";
const NSE_ARCHIVE_BHAVCOPY_PREFIX =
  "https://archives.nseindia.com/products/content/sec_bhavdata_full_";
const CACHE_MS = 60 * 1000;
const COMPANIES_CACHE_MS = 24 * 60 * 60 * 1000;
const EXPORT_CHECK_INTERVAL_MS = 60 * 60 * 1000;
const EXPORT_FILE_PREFIX = "NSE_Stocks_";
const RECOMMENDATION_CACHE_MS = 30 * 1000;
const ADVANCED_RECOMMENDATION_CACHE_MS = 10 * 60 * 1000;
const PREDICTION_FILE_PREFIX = "xgboost_good_buy_predictions_";
const PREDICTION_FILE_SUFFIX = ".csv";
const ADVANCED_RECOMMENDATION_FILE_PREFIX = "advanced_lstm_recommendations_";
const ADVANCED_RECOMMENDATION_FILE_SUFFIX = ".json";
const ADVANCED_RECOMMENDATION_LATEST_FILE_PREFIX = "advanced_lstm_recommendations_latest_";
const ADVANCED_RECOMMENDATION_LEGACY_LATEST_FILE = "advanced_lstm_recommendations_latest.json";
const SIMULATOR_STATE_FILE =
  process.env.SIMULATOR_STATE_FILE || path.join(__dirname, "simulator_state.json");
const SIMULATOR_LIVE_QUOTE_MAX_AGE_MS = 60 * 60 * 1000;
const YAHOO_CHART_API_BASE_URL = "https://query2.finance.yahoo.com/v8/finance/chart";
const LSTM_LOOKBACK = 20;
const LSTM_EPOCHS = 16;
const LSTM_BATCH_SIZE = 32;
const LSTM_BUY_THRESHOLD = 0.55;

let stocksCache = {
  fetchedAt: 0,
  tradingDate: null,
  sourceUrl: null,
  data: null
};

let companiesCache = {
  fetchedAt: 0,
  map: null
};

let recommendationCache = {
  fetchedAt: 0,
  sourceFile: null,
  payload: null
};

let advancedRecommendationCache = {
  fetchedAt: 0,
  mode: null,
  sourceFile: null,
  payload: null
};

let simulatorState = {
  cashBalance: 0,
  positions: {},
  liveQuotes: {},
  transactions: [],
  updatedAt: Date.now()
};

let exportJobRunning = false;

function parseCsvLine(line) {
  const cells = [];
  let current = "";
  let inQuotes = false;

  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];

    if (ch === '"') {
      if (inQuotes && line[i + 1] === '"') {
        current += '"';
        i += 1;
      } else {
        inQuotes = !inQuotes;
      }
      continue;
    }

    if (ch === "," && !inQuotes) {
      cells.push(current.trim());
      current = "";
      continue;
    }

    current += ch;
  }

  cells.push(current.trim());
  return cells;
}

function normalizeHeader(value) {
  return String(value || "")
    .trim()
    .replace(/^\uFEFF/, "")
    .replace(/^"|"$/g, "")
    .replace(/\s+/g, "_")
    .replace(/[^a-zA-Z0-9_]/g, "")
    .toUpperCase();
}

function parseCsv(text) {
  const lines = String(text || "")
    .split(/\r?\n/)
    .filter((line) => line.trim().length > 0);

  if (!lines.length) {
    return [];
  }

  const headers = parseCsvLine(lines[0]).map(normalizeHeader);
  const rows = [];

  for (let i = 1; i < lines.length; i += 1) {
    const values = parseCsvLine(lines[i]);
    if (!values.length || !values[0]) {
      continue;
    }

    const row = {};
    headers.forEach((key, index) => {
      row[key] = (values[index] || "").trim();
    });
    rows.push(row);
  }

  return rows;
}

function toNumber(value) {
  const sanitized = String(value || "")
    .replace(/,/g, "")
    .trim();

  if (!sanitized || sanitized === "-" || sanitized === "--") {
    return NaN;
  }

  const parsed = Number(sanitized);
  return Number.isFinite(parsed) ? parsed : NaN;
}

function formatDDMMYYYY(date) {
  const day = String(date.getDate()).padStart(2, "0");
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const year = date.getFullYear();
  return `${day}${month}${year}`;
}

function ddmmyyyyToIso(dateKey) {
  if (!/^\d{8}$/.test(dateKey)) {
    return null;
  }

  const dd = dateKey.slice(0, 2);
  const mm = dateKey.slice(2, 4);
  const yyyy = dateKey.slice(4, 8);
  return `${yyyy}-${mm}-${dd}`;
}

function round(value, digits = 2) {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

function getDailyExportFilePath(tradingDate) {
  const safeDate = /^\d{4}-\d{2}-\d{2}$/.test(tradingDate || "")
    ? tradingDate
    : new Date().toISOString().slice(0, 10);

  return path.join(__dirname, `${EXPORT_FILE_PREFIX}${safeDate}.xlsx`);
}

function buildExportRows(stocks) {
  return stocks.map((stock) => ({
    Symbol: stock.symbol,
    Company: stock.meta?.companyName || "",
    Series: stock.series || "",
    LastPrice: stock.lastPrice,
    Change: stock.change,
    PercentChange: stock.pChange,
    Volume: stock.totalTradedVolume,
    Open: stock.open,
    High: stock.high,
    Low: stock.low,
    PreviousClose: stock.previousClose,
    ClosePrice: stock.closePrice
  }));
}

async function exportStocksToExcel(payload) {
  if (!payload || !Array.isArray(payload.data) || payload.data.length === 0) {
    return { written: false, reason: "no_data", filePath: null };
  }

  const filePath = getDailyExportFilePath(payload.tradingDate);
  if (fs.existsSync(filePath)) {
    return { written: false, reason: "exists", filePath };
  }

  const rows = buildExportRows(payload.data);
  const workbook = new ExcelJS.Workbook();
  const worksheet = workbook.addWorksheet("NSE Stocks");
  const columns = Object.keys(rows[0] || {});

  worksheet.columns = columns.map((key) => ({
    header: key,
    key,
    width: 18
  }));

  rows.forEach((row) => {
    worksheet.addRow(row);
  });

  worksheet.getRow(1).font = { bold: true };
  await workbook.xlsx.writeFile(filePath);

  return { written: true, reason: "created", filePath };
}

function listPredictionFiles() {
  const entries = fs.readdirSync(__dirname, { withFileTypes: true });
  const files = entries
    .filter(
      (entry) =>
        entry.isFile() &&
        entry.name.startsWith(PREDICTION_FILE_PREFIX) &&
        entry.name.endsWith(PREDICTION_FILE_SUFFIX)
    )
    .map((entry) => {
      const fullPath = path.join(__dirname, entry.name);
      const stats = fs.statSync(fullPath);
      return {
        name: entry.name,
        path: fullPath,
        mtimeMs: stats.mtimeMs
      };
    })
    .sort((a, b) => b.mtimeMs - a.mtimeMs);

  return files;
}

function parsePredictionRows(csvText) {
  const rows = parseCsv(csvText);

  return rows
    .map((row) => ({
      symbol: (row.SYMBOL || "").trim(),
      companyName: (row.COMPANYNAME || "").trim(),
      sector: (row.SECTOR || "").trim(),
      industry: (row.INDUSTRY || "").trim(),
      lastPrice: Number.isFinite(toNumber(row.LASTPRICE))
        ? toNumber(row.LASTPRICE)
        : null,
      peRatio: Number.isFinite(toNumber(row.PERATIO)) ? toNumber(row.PERATIO) : null,
      eps: Number.isFinite(toNumber(row.EPS)) ? toNumber(row.EPS) : null,
      debtToEquity: Number.isFinite(toNumber(row.DEBTTOEQUITY))
        ? toNumber(row.DEBTTOEQUITY)
        : null,
      roePercent: Number.isFinite(toNumber(row.ROEPERCENT))
        ? toNumber(row.ROEPERCENT)
        : null,
      netProfitPAT: Number.isFinite(toNumber(row.NETPROFITPAT))
        ? toNumber(row.NETPROFITPAT)
        : null,
      dividendYieldPercent: Number.isFinite(toNumber(row.DIVIDENDYIELDPERCENT))
        ? toNumber(row.DIVIDENDYIELDPERCENT)
        : null,
      investmentScore: Number.isFinite(toNumber(row.INVESTMENTSCORE))
        ? toNumber(row.INVESTMENTSCORE)
        : null,
      modelBuyProbability: Number.isFinite(toNumber(row.MODELBUYPROBABILITY))
        ? toNumber(row.MODELBUYPROBABILITY)
        : null,
      modelPrediction: (row.MODELPREDICTION || "").trim().toUpperCase()
    }))
    .filter((row) => row.symbol.length > 0);
}

function sortRecommendations(rows) {
  return [...rows].sort((a, b) => {
    const probA = Number.isFinite(a.modelBuyProbability) ? a.modelBuyProbability : -1;
    const probB = Number.isFinite(b.modelBuyProbability) ? b.modelBuyProbability : -1;
    if (probB !== probA) {
      return probB - probA;
    }

    const scoreA = Number.isFinite(a.investmentScore) ? a.investmentScore : -1;
    const scoreB = Number.isFinite(b.investmentScore) ? b.investmentScore : -1;
    return scoreB - scoreA;
  });
}

function loadRecommendationPayload(force = false) {
  const cacheIsFresh =
    recommendationCache.payload &&
    Date.now() - recommendationCache.fetchedAt < RECOMMENDATION_CACHE_MS;

  if (!force && cacheIsFresh) {
    return recommendationCache.payload;
  }

  const predictionFiles = listPredictionFiles();
  if (!predictionFiles.length) {
    throw new Error(
      "No prediction files found. Generate predictions with train_xgboost_good_buy.py first."
    );
  }

  const latestFile = predictionFiles[0];
  const csvText = fs.readFileSync(latestFile.path, "utf8");
  const allPredictions = parsePredictionRows(csvText);
  const sortedPredictions = sortRecommendations(allPredictions);

  const goodToBuy = sortedPredictions.filter(
    (row) => row.modelPrediction === "GOOD_TO_BUY"
  );
  const notBuy = sortedPredictions.filter((row) => row.modelPrediction === "NOT_BUY");

  const payload = {
    generatedAt: Date.now(),
    sourceFile: latestFile.name,
    sourcePath: latestFile.path,
    totalPredictions: sortedPredictions.length,
    goodToBuyCount: goodToBuy.length,
    notBuyCount: notBuy.length,
    topRecommendations: goodToBuy.slice(0, 25),
    allGoodToBuy: goodToBuy
  };

  recommendationCache = {
    fetchedAt: Date.now(),
    sourceFile: latestFile.name,
    payload
  };

  return payload;
}

function normalizeSymbol(value) {
  return String(value || "")
    .trim()
    .toUpperCase();
}

function defaultSimulatorState() {
  return {
    cashBalance: 0,
    positions: {},
    liveQuotes: {},
    transactions: [],
    updatedAt: Date.now()
  };
}

function loadSimulatorStateFromDisk() {
  try {
    if (!fs.existsSync(SIMULATOR_STATE_FILE)) {
      return defaultSimulatorState();
    }

    const raw = fs.readFileSync(SIMULATOR_STATE_FILE, "utf8");
    const parsed = JSON.parse(raw);

    const cashBalance = Number.isFinite(Number(parsed.cashBalance))
      ? Number(parsed.cashBalance)
      : 0;
    const positions = parsed.positions && typeof parsed.positions === "object"
      ? parsed.positions
      : {};
    const liveQuotes = parsed.liveQuotes && typeof parsed.liveQuotes === "object"
      ? parsed.liveQuotes
      : {};
    const transactions = Array.isArray(parsed.transactions) ? parsed.transactions : [];

    return {
      cashBalance,
      positions,
      liveQuotes,
      transactions,
      updatedAt: Number.isFinite(Number(parsed.updatedAt))
        ? Number(parsed.updatedAt)
        : Date.now()
    };
  } catch (_error) {
    return defaultSimulatorState();
  }
}

function persistSimulatorState() {
  simulatorState.updatedAt = Date.now();
  fs.writeFileSync(SIMULATOR_STATE_FILE, JSON.stringify(simulatorState, null, 2));
}

function getQuoteMap(stocks) {
  const map = new Map();
  stocks.forEach((item) => {
    map.set(normalizeSymbol(item.symbol), {
      symbol: normalizeSymbol(item.symbol),
      companyName: item.meta?.companyName || "",
      lastPrice: Number.isFinite(Number(item.lastPrice)) ? Number(item.lastPrice) : NaN
    });
  });
  return map;
}

function sanitizeQuantity(value) {
  const qty = Number(value);
  if (!Number.isFinite(qty)) {
    return NaN;
  }
  return Math.floor(qty);
}

function roundMoney(value) {
  if (!Number.isFinite(value)) {
    return null;
  }
  return round(value, 2);
}

function toYahooNseSymbol(symbol) {
  const normalized = normalizeSymbol(symbol);
  if (!normalized) {
    return "";
  }
  return normalized.endsWith(".NS") ? normalized : `${normalized}.NS`;
}

function parseFinitePriceFromQuote(quote) {
  const candidates = [
    quote?.regularMarketPrice,
    quote?.postMarketPrice,
    quote?.preMarketPrice,
    quote?.regularMarketPreviousClose,
    quote?.ask,
    quote?.bid
  ];

  for (const value of candidates) {
    if (Number.isFinite(Number(value)) && Number(value) > 0) {
      return Number(value);
    }
  }

  return NaN;
}

function parseFinitePriceFromYahooChartMeta(meta) {
  const candidates = [
    meta?.regularMarketPrice,
    meta?.chartPreviousClose,
    meta?.previousClose
  ];

  for (const value of candidates) {
    if (Number.isFinite(Number(value)) && Number(value) > 0) {
      return Number(value);
    }
  }

  return NaN;
}

async function fetchYahooChartQuoteForNseSymbol(symbol) {
  const yahooSymbol = toYahooNseSymbol(symbol);
  if (!yahooSymbol) {
    throw new Error("Symbol is required");
  }

  const chartUrl = `${YAHOO_CHART_API_BASE_URL}/${encodeURIComponent(
    yahooSymbol
  )}?interval=1d&range=1d`;
  const response = await axios.get(chartUrl, {
    timeout: 20000,
    validateStatus: (status) => status === 200 || status === 404
  });

  if (response.status === 404) {
    throw new Error(`Live chart is unavailable for ${yahooSymbol}`);
  }

  const chartError = response.data?.chart?.error;
  if (chartError) {
    throw new Error(chartError.description || chartError.code || "Live chart response error");
  }

  const meta = response.data?.chart?.result?.[0]?.meta || {};
  const price = parseFinitePriceFromYahooChartMeta(meta);
  if (!Number.isFinite(price) || price <= 0) {
    throw new Error(`Live chart price is unavailable for ${yahooSymbol}`);
  }

  return {
    symbol: normalizeSymbol(symbol),
    yahooSymbol,
    companyName: String(meta?.longName || meta?.shortName || "").trim(),
    lastPrice: round(price, 2),
    fetchedAt: Date.now(),
    source: "yahoo_chart_api"
  };
}

async function fetchYahooQuoteForNseSymbol(symbol) {
  const yahooSymbol = toYahooNseSymbol(symbol);
  if (!yahooSymbol) {
    throw new Error("Symbol is required");
  }

  try {
    const quote = await yahooFinance.quote(yahooSymbol);
    const price = parseFinitePriceFromQuote(quote);
    if (!Number.isFinite(price) || price <= 0) {
      throw new Error(`Live price is unavailable for ${yahooSymbol}`);
    }

    return {
      symbol: normalizeSymbol(symbol),
      yahooSymbol,
      companyName: quote?.longName || quote?.shortName || "",
      lastPrice: round(price, 2),
      fetchedAt: Date.now(),
      source: "yahoo_finance2"
    };
  } catch (primaryError) {
    try {
      return await fetchYahooChartQuoteForNseSymbol(symbol);
    } catch (fallbackError) {
      const primaryDetail = primaryError?.message || String(primaryError);
      const fallbackDetail = fallbackError?.message || String(fallbackError);
      throw new Error(`${primaryDetail} | Chart fallback failed: ${fallbackDetail}`);
    }
  }
}

async function mapWithConcurrency(items, limit, mapper) {
  const values = Array.isArray(items) ? items : [];
  if (!values.length) {
    return [];
  }

  const concurrency = Math.max(1, Math.min(Number(limit) || 1, values.length));
  const output = new Array(values.length);
  let index = 0;

  async function worker() {
    while (index < values.length) {
      const current = index;
      index += 1;
      output[current] = await mapper(values[current], current);
    }
  }

  const workers = [];
  for (let i = 0; i < concurrency; i += 1) {
    workers.push(worker());
  }

  await Promise.all(workers);
  return output;
}

async function refreshSimulatorLiveQuotes(symbols) {
  const uniqueSymbols = [...new Set((symbols || []).map(normalizeSymbol).filter(Boolean))];
  simulatorState.liveQuotes = simulatorState.liveQuotes || {};

  const results = await mapWithConcurrency(uniqueSymbols, 2, async (symbol) => {
      try {
        const quote = await fetchYahooQuoteForNseSymbol(symbol);
        simulatorState.liveQuotes[symbol] = {
          symbol: quote.symbol,
          yahooSymbol: quote.yahooSymbol,
          companyName: quote.companyName,
          lastPrice: quote.lastPrice,
          source: quote.source || "yahoo_finance2",
          updatedAt: quote.fetchedAt
        };
        return { symbol, ok: true };
      } catch (error) {
        return {
          symbol,
          ok: false,
          error: error.message || String(error)
        };
      }
    });

  if (results.some((item) => item.ok)) {
    persistSimulatorState();
  }

  return {
    refreshedSymbols: results.filter((item) => item.ok).map((item) => item.symbol),
    failedSymbols: results.filter((item) => !item.ok)
  };
}

function buildSimulatorSnapshot(stocksPayload) {
  const quotes = getQuoteMap(stocksPayload.data || []);
  const liveQuotes = simulatorState.liveQuotes && typeof simulatorState.liveQuotes === "object"
    ? simulatorState.liveQuotes
    : {};
  const positions = Object.values(simulatorState.positions || {});

  let investedValue = 0;
  let currentValue = 0;
  let lastLiveQuoteAt = 0;

  const rows = positions.map((pos) => {
    const symbol = normalizeSymbol(pos.symbol);
    const quantity = Number(pos.quantity) || 0;
    const totalCost = Number(pos.totalCost) || 0;
    const avgBuyPrice = quantity > 0 ? totalCost / quantity : NaN;
    const quote = quotes.get(symbol);
    const liveQuote = liveQuotes[symbol];
    const liveQuoteAge = Date.now() - Number(liveQuote?.updatedAt || 0);
    const hasFreshLiveQuote =
      Number.isFinite(Number(liveQuote?.lastPrice)) &&
      Number(liveQuote.lastPrice) > 0 &&
      Number.isFinite(Number(liveQuote?.updatedAt)) &&
      liveQuoteAge <= SIMULATOR_LIVE_QUOTE_MAX_AGE_MS;
    const currentPrice = hasFreshLiveQuote
      ? Number(liveQuote.lastPrice)
      : quote && Number.isFinite(quote.lastPrice)
        ? quote.lastPrice
        : NaN;
    const priceSource = hasFreshLiveQuote ? "live" : "bhavcopy";
    const rowCurrentValue = Number.isFinite(currentPrice) ? currentPrice * quantity : NaN;
    const pnl = Number.isFinite(rowCurrentValue) ? rowCurrentValue - totalCost : NaN;
    const pnlPct = totalCost > 0 && Number.isFinite(pnl) ? (pnl / totalCost) * 100 : NaN;
    if (hasFreshLiveQuote) {
      lastLiveQuoteAt = Math.max(lastLiveQuoteAt, Number(liveQuote.updatedAt) || 0);
    }

    investedValue += totalCost;
    if (Number.isFinite(rowCurrentValue)) {
      currentValue += rowCurrentValue;
    }

    return {
      symbol,
      companyName: pos.companyName || quote?.companyName || "",
      quantity,
      avgBuyPrice: roundMoney(avgBuyPrice),
      buyValue: roundMoney(totalCost),
      currentPrice: roundMoney(currentPrice),
      currentValue: roundMoney(rowCurrentValue),
      pnl: roundMoney(pnl),
      pnlPercent: roundMoney(pnlPct),
      priceSource,
      updatedAt: pos.updatedAt || null
    };
  });

  rows.sort((a, b) => {
    const pnlA = Number.isFinite(Number(a.pnl)) ? Number(a.pnl) : -Infinity;
    const pnlB = Number.isFinite(Number(b.pnl)) ? Number(b.pnl) : -Infinity;
    return pnlB - pnlA;
  });

  const cashBalance = Number(simulatorState.cashBalance) || 0;
  const totalEquity = cashBalance + currentValue;
  const totalPnl = currentValue - investedValue;
  const totalPnlPercent =
    investedValue > 0 ? (totalPnl / investedValue) * 100 : 0;

  return {
    asOf: Date.now(),
    priceFetchedAt: stocksPayload.fetchedAt || Date.now(),
    livePriceUpdatedAt: lastLiveQuoteAt || null,
    tradingDate: stocksPayload.tradingDate || null,
    account: {
      cashBalance: roundMoney(cashBalance),
      investedValue: roundMoney(investedValue),
      currentValue: roundMoney(currentValue),
      totalEquity: roundMoney(totalEquity),
      totalPnl: roundMoney(totalPnl),
      totalPnlPercent: roundMoney(totalPnlPercent),
      holdingsCount: rows.length
    },
    positions: rows,
    recentTransactions: [...(simulatorState.transactions || [])]
      .sort((a, b) => Number(b.timestamp) - Number(a.timestamp))
      .slice(0, 50)
  };
}

function recordTransaction(transaction) {
  const tx = {
    id: `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
    timestamp: Date.now(),
    ...transaction
  };
  simulatorState.transactions = simulatorState.transactions || [];
  simulatorState.transactions.push(tx);
  if (simulatorState.transactions.length > 2000) {
    simulatorState.transactions = simulatorState.transactions.slice(-2000);
  }
}

function depositSimulatorFunds(amount) {
  const numericAmount = Number(amount);
  if (!Number.isFinite(numericAmount) || numericAmount <= 0) {
    throw new Error("Deposit amount must be a positive number.");
  }

  simulatorState.cashBalance = Number(simulatorState.cashBalance || 0) + numericAmount;
  recordTransaction({
    type: "DEPOSIT",
    amount: roundMoney(numericAmount)
  });
  persistSimulatorState();
}

function buySimulatorStock({ symbol, quantity, quote, companyName }) {
  const normalizedSymbol = normalizeSymbol(symbol);
  const qty = sanitizeQuantity(quantity);

  if (!normalizedSymbol) {
    throw new Error("Stock symbol is required.");
  }
  if (!Number.isFinite(qty) || qty <= 0) {
    throw new Error("Quantity must be a positive whole number.");
  }
  if (!Number.isFinite(Number(quote)) || Number(quote) <= 0) {
    throw new Error("Current stock price is unavailable for this symbol.");
  }

  const unitPrice = Number(quote);
  const totalCost = unitPrice * qty;
  const balance = Number(simulatorState.cashBalance || 0);
  if (balance < totalCost) {
    throw new Error(
      `Insufficient balance. Need INR ${roundMoney(totalCost)}, available INR ${roundMoney(
        balance
      )}.`
    );
  }

  simulatorState.cashBalance = balance - totalCost;
  simulatorState.positions = simulatorState.positions || {};

  const existing = simulatorState.positions[normalizedSymbol] || {
    symbol: normalizedSymbol,
    companyName: companyName || "",
    quantity: 0,
    totalCost: 0,
    createdAt: Date.now(),
    updatedAt: Date.now()
  };

  existing.companyName = companyName || existing.companyName || "";
  existing.quantity = Number(existing.quantity || 0) + qty;
  existing.totalCost = Number(existing.totalCost || 0) + totalCost;
  existing.updatedAt = Date.now();
  simulatorState.positions[normalizedSymbol] = existing;
  simulatorState.liveQuotes = simulatorState.liveQuotes || {};
  simulatorState.liveQuotes[normalizedSymbol] = {
    symbol: normalizedSymbol,
    yahooSymbol: toYahooNseSymbol(normalizedSymbol),
    companyName: existing.companyName,
    lastPrice: roundMoney(unitPrice),
    source: "trade_quote",
    updatedAt: Date.now()
  };

  recordTransaction({
    type: "BUY",
    symbol: normalizedSymbol,
    companyName: existing.companyName,
    quantity: qty,
    price: roundMoney(unitPrice),
    amount: roundMoney(totalCost)
  });

  persistSimulatorState();

  return {
    symbol: normalizedSymbol,
    companyName: existing.companyName,
    quantity: qty,
    price: roundMoney(unitPrice),
    amount: roundMoney(totalCost),
    cashBalance: roundMoney(simulatorState.cashBalance)
  };
}

function sellSimulatorStock({ symbol, quantity, quote }) {
  const normalizedSymbol = normalizeSymbol(symbol);
  const qty = sanitizeQuantity(quantity);

  if (!normalizedSymbol) {
    throw new Error("Stock symbol is required.");
  }
  if (!Number.isFinite(qty) || qty <= 0) {
    throw new Error("Sell quantity must be a positive whole number.");
  }
  if (!Number.isFinite(Number(quote)) || Number(quote) <= 0) {
    throw new Error("Current stock price is unavailable for this symbol.");
  }

  simulatorState.positions = simulatorState.positions || {};
  const existing = simulatorState.positions[normalizedSymbol];
  if (!existing || !Number.isFinite(Number(existing.quantity)) || Number(existing.quantity) <= 0) {
    throw new Error(`No holdings found for symbol ${normalizedSymbol}.`);
  }

  const availableQty = Number(existing.quantity);
  if (qty > availableQty) {
    throw new Error(
      `Insufficient quantity. You have ${availableQty} shares of ${normalizedSymbol}.`
    );
  }

  const totalCost = Number(existing.totalCost || 0);
  const avgBuyPrice = availableQty > 0 ? totalCost / availableQty : 0;
  const unitPrice = Number(quote);
  const sellValue = unitPrice * qty;
  const costBasisSold = avgBuyPrice * qty;
  const realizedPnl = sellValue - costBasisSold;

  const remainingQty = availableQty - qty;
  const remainingCost = totalCost - costBasisSold;

  if (remainingQty <= 0) {
    delete simulatorState.positions[normalizedSymbol];
    if (simulatorState.liveQuotes && simulatorState.liveQuotes[normalizedSymbol]) {
      delete simulatorState.liveQuotes[normalizedSymbol];
    }
  } else {
    existing.quantity = remainingQty;
    existing.totalCost = Math.max(0, remainingCost);
    existing.updatedAt = Date.now();
    simulatorState.positions[normalizedSymbol] = existing;
  }

  simulatorState.cashBalance = Number(simulatorState.cashBalance || 0) + sellValue;

  recordTransaction({
    type: "SELL",
    symbol: normalizedSymbol,
    companyName: existing.companyName || "",
    quantity: qty,
    price: roundMoney(unitPrice),
    amount: roundMoney(sellValue),
    realizedPnl: roundMoney(realizedPnl)
  });

  persistSimulatorState();

  return {
    symbol: normalizedSymbol,
    companyName: existing.companyName || "",
    quantity: qty,
    price: roundMoney(unitPrice),
    amount: roundMoney(sellValue),
    realizedPnl: roundMoney(realizedPnl),
    cashBalance: roundMoney(simulatorState.cashBalance)
  };
}

simulatorState = loadSimulatorStateFromDisk();

async function fetchCompanyMap() {
  if (
    companiesCache.map &&
    Date.now() - companiesCache.fetchedAt < COMPANIES_CACHE_MS
  ) {
    return companiesCache.map;
  }

  const response = await axios.get(NSE_ARCHIVE_LISTINGS_URL, {
    timeout: 30000,
    responseType: "text"
  });

  const rows = parseCsv(response.data);
  const symbolToName = new Map();

  rows.forEach((row) => {
    const symbol = (row.SYMBOL || "").trim();
    const name = (row.NAME_OF_COMPANY || "").trim();
    if (symbol && name) {
      symbolToName.set(symbol, name);
    }
  });

  companiesCache = {
    fetchedAt: Date.now(),
    map: symbolToName
  };

  return symbolToName;
}

async function fetchLatestBhavcopy(maxLookbackDays = 20) {
  for (let i = 0; i <= maxLookbackDays; i += 1) {
    const date = new Date();
    date.setDate(date.getDate() - i);
    const dateKey = formatDDMMYYYY(date);
    const url = `${NSE_ARCHIVE_BHAVCOPY_PREFIX}${dateKey}.csv`;

    try {
      const response = await axios.get(url, {
        timeout: 30000,
        responseType: "text",
        validateStatus: (status) => status === 200 || status === 404
      });

      if (response.status === 404) {
        continue;
      }

      if (typeof response.data === "string" && response.data.includes("SYMBOL")) {
        return {
          dateKey,
          sourceUrl: url,
          csv: response.data
        };
      }
    } catch (error) {
      if (error.response && error.response.status === 404) {
        continue;
      }

      if (i === maxLookbackDays) {
        throw error;
      }
    }
  }

  throw new Error("Could not find a recent NSE bhavcopy file");
}

function mapStocksFromBhavcopy(rows, companyMap) {
  const output = [];

  rows.forEach((row) => {
    const symbol = (row.SYMBOL || "").trim();
    if (!symbol || !companyMap.has(symbol)) {
      return;
    }

    const prevClose = toNumber(row.PREV_CLOSE);
    const close = toNumber(row.CLOSE_PRICE);
    const lastPriceRaw = toNumber(row.LAST_PRICE);
    const totalTradedVolume = toNumber(row.TTL_TRD_QNTY);
    const open = toNumber(row.OPEN_PRICE);
    const high = toNumber(row.HIGH_PRICE);
    const low = toNumber(row.LOW_PRICE);

    const lastPrice = Number.isFinite(lastPriceRaw) ? lastPriceRaw : close;
    const change =
      Number.isFinite(close) && Number.isFinite(prevClose) ? close - prevClose : NaN;
    const pChange =
      Number.isFinite(change) && Number.isFinite(prevClose) && prevClose !== 0
        ? (change / prevClose) * 100
        : NaN;

    output.push({
      symbol,
      series: (row.SERIES || "").trim(),
      lastPrice: Number.isFinite(lastPrice) ? round(lastPrice, 2) : null,
      change: Number.isFinite(change) ? round(change, 2) : null,
      pChange: Number.isFinite(pChange) ? round(pChange, 2) : null,
      totalTradedVolume: Number.isFinite(totalTradedVolume)
        ? Math.round(totalTradedVolume)
        : null,
      open: Number.isFinite(open) ? round(open, 2) : null,
      high: Number.isFinite(high) ? round(high, 2) : null,
      low: Number.isFinite(low) ? round(low, 2) : null,
      previousClose: Number.isFinite(prevClose) ? round(prevClose, 2) : null,
      closePrice: Number.isFinite(close) ? round(close, 2) : null,
      meta: {
        companyName: companyMap.get(symbol)
      }
    });
  });

  return output;
}

async function fetchNseStocks() {
  const [companyMap, bhavcopy] = await Promise.all([
    fetchCompanyMap(),
    fetchLatestBhavcopy(20)
  ]);

  const rows = parseCsv(bhavcopy.csv);
  const stocks = mapStocksFromBhavcopy(rows, companyMap);

  return {
    tradingDate: ddmmyyyyToIso(bhavcopy.dateKey),
    sourceUrl: bhavcopy.sourceUrl,
    data: stocks
  };
}

async function refreshStocksCache(force = false) {
  const cacheStillFresh =
    stocksCache.data && Date.now() - stocksCache.fetchedAt < CACHE_MS;

  if (!force && cacheStillFresh) {
    return {
      fromCache: true,
      payload: {
        fetchedAt: stocksCache.fetchedAt,
        tradingDate: stocksCache.tradingDate,
        sourceUrl: stocksCache.sourceUrl,
        data: stocksCache.data
      }
    };
  }

  const payload = await fetchNseStocks();
  stocksCache = {
    fetchedAt: Date.now(),
    tradingDate: payload.tradingDate,
    sourceUrl: payload.sourceUrl,
    data: payload.data
  };

  return {
    fromCache: false,
    payload: {
      fetchedAt: stocksCache.fetchedAt,
      tradingDate: stocksCache.tradingDate,
      sourceUrl: stocksCache.sourceUrl,
      data: stocksCache.data
    }
  };
}

function clip(value, low, high) {
  return Math.max(low, Math.min(high, value));
}

function safeNumber(value, fallback = 0) {
  const numeric = Number(value);
  return Number.isFinite(numeric) ? numeric : fallback;
}

function quantile(values, q) {
  if (!Array.isArray(values) || values.length === 0) {
    return 0;
  }
  const sorted = [...values].sort((a, b) => a - b);
  const clampedQ = clip(q, 0, 1);
  const pos = (sorted.length - 1) * clampedQ;
  const base = Math.floor(pos);
  const rest = pos - base;
  const next = sorted[base + 1] !== undefined ? sorted[base + 1] : sorted[base];
  return sorted[base] + rest * (next - sorted[base]);
}

function standardizeSequences(featureRows) {
  if (!featureRows.length) {
    return { standardized: [], means: [], stds: [] };
  }
  const width = featureRows[0].length;
  const means = new Array(width).fill(0);
  const stds = new Array(width).fill(1);

  for (let c = 0; c < width; c += 1) {
    const column = featureRows.map((row) => row[c]);
    const mean = column.reduce((acc, x) => acc + x, 0) / column.length;
    const variance = column.reduce((acc, x) => acc + (x - mean) ** 2, 0) / column.length;
    means[c] = mean;
    stds[c] = Math.sqrt(variance) || 1;
  }

  const standardized = featureRows.map((row) =>
    row.map((value, idx) => clip((value - means[idx]) / stds[idx], -4, 4))
  );
  return { standardized, means, stds };
}

function buildLstmFeaturesFromRecommendationRow(row) {
  const probability = clip(safeNumber(row.modelBuyProbability, 0), 0, 1);
  const investmentScore = safeNumber(row.investmentScore, 0);
  const investmentNorm = clip(investmentScore / 100, 0, 1);
  const pe = safeNumber(row.peRatio, 0);
  const peScore = pe > 0 ? clip(1 / (1 + pe / 28), 0, 1) : 0.4;
  const epsScore = clip(Math.tanh(safeNumber(row.eps, 0) / 25), -1, 1);
  const debtScore = clip(1 / (1 + Math.max(0, safeNumber(row.debtToEquity, 0))), 0, 1);
  const roeScore = clip(Math.tanh(safeNumber(row.roePercent, 0) / 25), -1, 1);
  const profitScore = clip(Math.tanh(safeNumber(row.netProfitPAT, 0) / 40000), -1, 1);
  const dividendScore = clip(Math.tanh(safeNumber(row.dividendYieldPercent, 0) / 4), -1, 1);
  const lastPriceScore = clip(Math.tanh(Math.log1p(Math.max(0, safeNumber(row.lastPrice, 0))) / 8), 0, 1);

  const base = [
    probability,
    investmentNorm,
    peScore,
    epsScore,
    debtScore,
    roeScore,
    profitScore,
    dividendScore,
    lastPriceScore,
    probability * roeScore
  ];

  const derived = [
    probability * peScore,
    probability * debtScore,
    investmentNorm * roeScore,
    investmentNorm * profitScore,
    roeScore - debtScore,
    peScore - debtScore,
    epsScore * profitScore,
    dividendScore * peScore,
    (probability + investmentNorm) / 2,
    (roeScore + profitScore + debtScore) / 3
  ];

  const features = [...base, ...derived];
  const sequence = features.slice(0, LSTM_LOOKBACK);
  const score = probability * 0.55 + investmentNorm * 0.25 + clip(roeScore, 0, 1) * 0.2;

  return { sequence, score };
}

function computeBestThreshold(labels, probabilities) {
  let bestThreshold = LSTM_BUY_THRESHOLD;
  let bestF1 = -1;
  let bestPrecision = 0;
  let bestRecall = 0;

  for (let t = 0.3; t <= 0.75; t += 0.01) {
    let tp = 0;
    let fp = 0;
    let fn = 0;
    for (let i = 0; i < labels.length; i += 1) {
      const pred = probabilities[i] >= t ? 1 : 0;
      const truth = labels[i];
      if (pred === 1 && truth === 1) tp += 1;
      if (pred === 1 && truth === 0) fp += 1;
      if (pred === 0 && truth === 1) fn += 1;
    }
    const precision = tp + fp > 0 ? tp / (tp + fp) : 0;
    const recall = tp + fn > 0 ? tp / (tp + fn) : 0;
    const f1 = precision + recall > 0 ? (2 * precision * recall) / (precision + recall) : 0;
    if (f1 > bestF1 || (f1 === bestF1 && precision > bestPrecision)) {
      bestF1 = f1;
      bestThreshold = t;
      bestPrecision = precision;
      bestRecall = recall;
    }
  }

  return {
    threshold: round(bestThreshold, 4),
    precision: round(bestPrecision, 4),
    recall: round(bestRecall, 4),
    f1: round(bestF1, 4)
  };
}

function normalizeLstmMode(mode) {
  const normalized = String(mode || "fast").trim().toLowerCase();
  return normalized === "full" ? "full" : "fast";
}

function getLstmModeConfig(mode) {
  const normalized = normalizeLstmMode(mode);
  if (normalized === "full") {
    return {
      mode: "full",
      lowQuantile: 0.30,
      highQuantile: 0.70,
      minSupervisedRows: 80,
      minClassRows: 28,
      splitStride: 6,
      firstLstmUnits: 48,
      secondLstmUnits: 24,
      denseUnits: 16,
      dropout1: 0.25,
      dropout2: 0.2,
      learningRate: 0.0035,
      epochs: Math.max(LSTM_EPOCHS, 42),
      batchSizeCap: Math.max(LSTM_BATCH_SIZE, 48),
      earlyStoppingPatience: 8
    };
  }

  return {
    mode: "fast",
    lowQuantile: 0.35,
    highQuantile: 0.65,
    minSupervisedRows: 50,
    minClassRows: 20,
    splitStride: 5,
    firstLstmUnits: 32,
    secondLstmUnits: 16,
    denseUnits: 12,
    dropout1: 0.2,
    dropout2: 0.15,
    learningRate: 0.005,
    epochs: Math.max(LSTM_EPOCHS, 20),
    batchSizeCap: LSTM_BATCH_SIZE,
    earlyStoppingPatience: 5
  };
}

function getAdvancedRecommendationLatestPath(mode, outputDir = __dirname) {
  return path.join(
    outputDir,
    `${ADVANCED_RECOMMENDATION_LATEST_FILE_PREFIX}${normalizeLstmMode(mode)}${ADVANCED_RECOMMENDATION_FILE_SUFFIX}`
  );
}

function getAdvancedRecommendationLegacyLatestPath(outputDir = __dirname) {
  return path.join(outputDir, ADVANCED_RECOMMENDATION_LEGACY_LATEST_FILE);
}

function getAdvancedRecommendationTimestampPath(mode, outputDir = __dirname) {
  const stamp = new Date().toISOString().replace(/[:.-]/g, "").slice(0, 15);
  return path.join(
    outputDir,
    `${ADVANCED_RECOMMENDATION_FILE_PREFIX}${normalizeLstmMode(mode)}_${stamp}${ADVANCED_RECOMMENDATION_FILE_SUFFIX}`
  );
}

function loadLatestAdvancedRecommendationFromDisk(expectedSourceFile, mode, outputDir = __dirname) {
  try {
    const candidatePaths = [
      getAdvancedRecommendationLatestPath(mode, outputDir),
      getAdvancedRecommendationLegacyLatestPath(outputDir)
    ];

    for (const latestPath of candidatePaths) {
      if (!fs.existsSync(latestPath)) {
        continue;
      }
      const raw = fs.readFileSync(latestPath, "utf8");
      const payload = JSON.parse(raw);
      if (!payload || typeof payload !== "object") {
        continue;
      }
      if (expectedSourceFile && payload.sourceFile !== expectedSourceFile) {
        continue;
      }
      if (normalizeLstmMode(payload.modelMode || "fast") !== normalizeLstmMode(mode)) {
        continue;
      }
      return payload;
    }

    return null;
  } catch (_error) {
    return null;
  }
}

function saveAdvancedRecommendationToDisk(payload, outputDir = __dirname) {
  if (!payload || typeof payload !== "object") {
    return null;
  }

  const mode = normalizeLstmMode(payload.modelMode || "fast");
  const latestPath = getAdvancedRecommendationLatestPath(mode, outputDir);
  const legacyLatestPath = getAdvancedRecommendationLegacyLatestPath(outputDir);
  const timestampPath = getAdvancedRecommendationTimestampPath(mode, outputDir);

  fs.writeFileSync(timestampPath, JSON.stringify(payload, null, 2));
  fs.writeFileSync(latestPath, JSON.stringify(payload, null, 2));
  fs.writeFileSync(legacyLatestPath, JSON.stringify(payload, null, 2));

  return {
    latestPath,
    legacyLatestPath,
    timestampPath
  };
}

async function buildAdvancedRecommendationPayload(force = false, mode = "fast") {
  const modelMode = normalizeLstmMode(mode);
  const lstmConfig = getLstmModeConfig(modelMode);
  const recommendationPayload = loadRecommendationPayload(force);
  const cacheStillFresh =
    advancedRecommendationCache.payload &&
    normalizeLstmMode(advancedRecommendationCache.mode || "fast") === modelMode &&
    advancedRecommendationCache.sourceFile === recommendationPayload.sourceFile &&
    Date.now() - advancedRecommendationCache.fetchedAt < ADVANCED_RECOMMENDATION_CACHE_MS;

  if (!force && cacheStillFresh) {
    return advancedRecommendationCache.payload;
  }

  if (!force) {
    const diskPayload = loadLatestAdvancedRecommendationFromDisk(
      recommendationPayload.sourceFile,
      modelMode
    );
    if (diskPayload) {
      advancedRecommendationCache = {
        fetchedAt: Date.now(),
        mode: modelMode,
        sourceFile: recommendationPayload.sourceFile,
        payload: diskPayload
      };
      return diskPayload;
    }
  }

  const rows = (recommendationPayload.allGoodToBuy || []).filter(
    (row) => normalizeSymbol(row.symbol).length > 0
  );
  if (!rows.length) {
    const emptyPayload = {
      generatedAt: Date.now(),
      modelMode,
      sourceFile: recommendationPayload.sourceFile,
      lookback: LSTM_LOOKBACK,
      trainSamples: 0,
      totalAnalyzed: 0,
      recommendations: [],
      detail: "No GOOD_TO_BUY symbols available in recommendation source."
    };
    advancedRecommendationCache = {
      fetchedAt: Date.now(),
      mode: modelMode,
      sourceFile: recommendationPayload.sourceFile,
      payload: emptyPayload
    };
    saveAdvancedRecommendationToDisk(emptyPayload);
    return emptyPayload;
  }

  const engineered = rows.map((row) => {
    const built = buildLstmFeaturesFromRecommendationRow(row);
    return {
      row,
      ...built
    };
  });

  const scores = engineered.map((item) => item.score);
  const lowQuantile = quantile(scores, lstmConfig.lowQuantile);
  const highQuantile = quantile(scores, lstmConfig.highQuantile);
  const supervisedRows = engineered.filter(
    (item) => item.score <= lowQuantile || item.score >= highQuantile
  );

  if (supervisedRows.length < lstmConfig.minSupervisedRows) {
    const fallbackPayload = {
      generatedAt: Date.now(),
      modelMode,
      sourceFile: recommendationPayload.sourceFile,
      lookback: LSTM_LOOKBACK,
      trainSamples: supervisedRows.length,
      totalAnalyzed: rows.length,
      recommendations: rows
        .map((row) => ({
          symbol: normalizeSymbol(row.symbol),
          companyName: row.companyName || "",
          lastPrice: roundMoney(row.lastPrice),
          lstmBuyProbability: round(clip(safeNumber(row.modelBuyProbability, 0), 0, 1), 4),
          classification:
            clip(safeNumber(row.modelBuyProbability, 0), 0, 1) >= LSTM_BUY_THRESHOLD
              ? "BUY"
              : "SELL",
          model: "LSTM_FALLBACK"
        }))
        .sort((a, b) => b.lstmBuyProbability - a.lstmBuyProbability),
      detail: "Insufficient rows for robust supervised LSTM training; fallback used."
    };
    fallbackPayload.buyCount = fallbackPayload.recommendations.filter(
      (item) => item.classification === "BUY"
    ).length;
    fallbackPayload.sellCount = fallbackPayload.recommendations.length - fallbackPayload.buyCount;

    advancedRecommendationCache = {
      fetchedAt: Date.now(),
      mode: modelMode,
      sourceFile: recommendationPayload.sourceFile,
      payload: fallbackPayload
    };
    saveAdvancedRecommendationToDisk(fallbackPayload);
    return fallbackPayload;
  }

  const { standardized } = standardizeSequences(engineered.map((item) => item.sequence));
  const supervisedLookup = new Set(supervisedRows.map((item) => normalizeSymbol(item.row.symbol)));
  const supervisedFeatures = [];
  const supervisedLabels = [];

  engineered.forEach((item, idx) => {
    const symbol = normalizeSymbol(item.row.symbol);
    if (!supervisedLookup.has(symbol)) {
      return;
    }
    supervisedFeatures.push(standardized[idx]);
    supervisedLabels.push(item.score >= highQuantile ? 1 : 0);
  });

  const class0 = supervisedLabels.filter((v) => v === 0).length;
  const class1 = supervisedLabels.filter((v) => v === 1).length;
  if (class0 < lstmConfig.minClassRows || class1 < lstmConfig.minClassRows) {
    throw new Error(
      `LSTM training labels are imbalanced (class0=${class0}, class1=${class1}).`
    );
  }

  const allLabelsForInference = engineered.map((item) => (item.score >= highQuantile ? 1 : 0));
  const trainFeatures = [];
  const trainLabels = [];
  const valFeatures = [];
  const valLabels = [];

  const positiveIdx = [];
  const negativeIdx = [];
  supervisedLabels.forEach((label, idx) => {
    if (label === 1) {
      positiveIdx.push(idx);
    } else {
      negativeIdx.push(idx);
    }
  });

  function assignSplit(indexes) {
    indexes.forEach((idx, pos) => {
      if (pos % lstmConfig.splitStride === 0) {
        valFeatures.push(supervisedFeatures[idx]);
        valLabels.push(supervisedLabels[idx]);
      } else {
        trainFeatures.push(supervisedFeatures[idx]);
        trainLabels.push(supervisedLabels[idx]);
      }
    });
  }

  assignSplit(positiveIdx);
  assignSplit(negativeIdx);

  if (valLabels.filter((v) => v === 0).length === 0 || valLabels.filter((v) => v === 1).length === 0) {
    throw new Error("Validation split lacks both classes for LSTM threshold calibration.");
  }

  let xs;
  let ys;
  let xVal;
  let yVal;
  let model;
  try {
    xs = tf.tensor3d(
      trainFeatures.map((seq) => seq.map((value) => [value])),
      [trainFeatures.length, LSTM_LOOKBACK, 1],
      "float32"
    );
    ys = tf.tensor2d(trainLabels.map((value) => [value]), [trainLabels.length, 1], "float32");
    xVal = tf.tensor3d(
      valFeatures.map((seq) => seq.map((value) => [value])),
      [valFeatures.length, LSTM_LOOKBACK, 1],
      "float32"
    );
    yVal = tf.tensor2d(valLabels.map((value) => [value]), [valLabels.length, 1], "float32");

    model = tf.sequential();
    model.add(
      tf.layers.lstm({
        units: lstmConfig.firstLstmUnits,
        returnSequences: true,
        dropout: lstmConfig.dropout1,
        inputShape: [LSTM_LOOKBACK, 1]
      })
    );
    model.add(tf.layers.lstm({ units: lstmConfig.secondLstmUnits, dropout: lstmConfig.dropout2 }));
    model.add(tf.layers.dense({ units: lstmConfig.denseUnits, activation: "relu" }));
    model.add(tf.layers.dense({ units: 1, activation: "sigmoid" }));
    model.compile({
      optimizer: tf.train.adam(lstmConfig.learningRate),
      loss: "binaryCrossentropy",
      metrics: ["accuracy"]
    });

    await model.fit(xs, ys, {
      epochs: lstmConfig.epochs,
      batchSize: Math.min(lstmConfig.batchSizeCap, trainFeatures.length),
      verbose: 0,
      shuffle: true,
      validationData: [xVal, yVal],
      callbacks: [tf.callbacks.earlyStopping({ monitor: "val_loss", patience: lstmConfig.earlyStoppingPatience })]
    });

    const valPredTensor = model.predict(xVal);
    const valPredArray = Array.from(await valPredTensor.data());
    const thresholdStats = computeBestThreshold(valLabels, valPredArray);
    valPredTensor.dispose();

    const recommendations = [];
    for (let idx = 0; idx < engineered.length; idx += 1) {
      const item = engineered[idx];
      const input = tf.tensor3d([standardized[idx].map((v) => [v])], [1, LSTM_LOOKBACK, 1], "float32");
      const prediction = model.predict(input);
      const values = await prediction.data();
      const probability = Number(values[0] || 0);

      recommendations.push({
        symbol: normalizeSymbol(item.row.symbol),
        companyName: item.row.companyName || "",
        lastPrice: roundMoney(item.row.lastPrice),
        lstmBuyProbability: round(probability, 4),
        classification: probability >= thresholdStats.threshold ? "BUY" : "SELL",
        inferredLabel: allLabelsForInference[idx] === 1 ? "HIGH_SCORE" : "LOW_SCORE",
        model: "LSTM"
      });

      tf.dispose([input, prediction]);
    }

    recommendations.sort((a, b) => b.lstmBuyProbability - a.lstmBuyProbability);

    const payload = {
      generatedAt: Date.now(),
      modelMode,
      sourceFile: recommendationPayload.sourceFile,
      lookback: LSTM_LOOKBACK,
      epochs: lstmConfig.epochs,
      buyThreshold: thresholdStats.threshold,
      thresholdSelection: thresholdStats,
      trainSamples: trainFeatures.length,
      validationSamples: valFeatures.length,
      supervisedSamples: supervisedRows.length,
      totalAnalyzed: rows.length,
      buyCount: recommendations.filter((item) => item.classification === "BUY").length,
      sellCount: recommendations.filter((item) => item.classification === "SELL").length,
      recommendations
    };

    advancedRecommendationCache = {
      fetchedAt: Date.now(),
      mode: modelMode,
      sourceFile: recommendationPayload.sourceFile,
      payload
    };
    saveAdvancedRecommendationToDisk(payload);
    return payload;
  } finally {
    if (xs) {
      xs.dispose();
    }
    if (ys) {
      ys.dispose();
    }
    if (xVal) {
      xVal.dispose();
    }
    if (yVal) {
      yVal.dispose();
    }
    if (model) {
      model.dispose();
    }
  }
}

async function runDailyExportJob() {
  if (exportJobRunning) {
    return;
  }

  exportJobRunning = true;
  try {
    const { payload } = await refreshStocksCache(true);
    const exportResult = await exportStocksToExcel(payload);

    if (exportResult.written) {
      console.log(`Daily Excel export created: ${exportResult.filePath}`);
    }
  } catch (error) {
    console.error(
      "Daily Excel export failed:",
      error.response?.data || error.message || error
    );
  } finally {
    exportJobRunning = false;
  }
}

app.get("/api/stocks", async (_req, res) => {
  try {
    const forceFlag = String(_req.query.force || "").toLowerCase();
    const forceRefresh =
      forceFlag === "1" || forceFlag === "true" || forceFlag === "yes";
    const { fromCache, payload } = await refreshStocksCache(forceRefresh);
    const exportResult = await exportStocksToExcel(payload);

    res.json({
      source: fromCache ? "cache" : "nse_archive_bhavcopy",
      fetchedAt: payload.fetchedAt,
      tradingDate: payload.tradingDate,
      sourceUrl: payload.sourceUrl,
      count: payload.data.length,
      data: payload.data,
      exportFile: exportResult.filePath ? path.basename(exportResult.filePath) : null,
      exportPath: exportResult.filePath
    });
  } catch (error) {
    const detail =
      error.response?.data || error.message || "Unable to fetch NSE stocks";
    res.status(502).json({ error: "NSE fetch failed", detail });
  }
});

app.get("/api/recommendations", (_req, res) => {
  try {
    const forceFlag = String(_req.query.force || "").toLowerCase();
    const forceRefresh =
      forceFlag === "1" || forceFlag === "true" || forceFlag === "yes";
    const payload = loadRecommendationPayload(forceRefresh);
    res.json(payload);
  } catch (error) {
    res.status(404).json({
      error: "Recommendation data unavailable",
      detail: error.message || String(error)
    });
  }
});

app.get("/api/recommendations/advanced", async (_req, res) => {
  try {
    const forceFlag = String(_req.query.force || "").toLowerCase();
    const forceRefresh =
      forceFlag === "1" || forceFlag === "true" || forceFlag === "yes";
    const mode = normalizeLstmMode(_req.query.mode);
    const payload = await buildAdvancedRecommendationPayload(forceRefresh, mode);
    res.json(payload);
  } catch (error) {
    res.status(502).json({
      error: "Advanced recommendation data unavailable",
      detail: error.message || String(error)
    });
  }
});

app.get("/api/simulator/state", async (_req, res) => {
  try {
    const forceFlag = String(_req.query.force || "").toLowerCase();
    const forceRefresh =
      forceFlag === "1" || forceFlag === "true" || forceFlag === "yes";
    const { payload } = await refreshStocksCache(forceRefresh);
    res.json(buildSimulatorSnapshot(payload));
  } catch (error) {
    res.status(502).json({
      error: "Simulator data unavailable",
      detail: error.response?.data || error.message || String(error)
    });
  }
});

app.post("/api/simulator/refresh-live", async (_req, res) => {
  try {
    const heldSymbols = Object.values(simulatorState.positions || {})
      .filter((item) => Number(item.quantity) > 0)
      .map((item) => normalizeSymbol(item.symbol))
      .filter(Boolean);

    const { payload } = await refreshStocksCache(false);
    if (!heldSymbols.length) {
      return res.json({
        message: "No simulator holdings available for live refresh.",
        refreshedSymbols: [],
        failedSymbols: [],
        snapshot: buildSimulatorSnapshot(payload)
      });
    }

    const refreshResult = await refreshSimulatorLiveQuotes(heldSymbols);
    return res.json({
      message: `Updated live prices for ${refreshResult.refreshedSymbols.length}/${heldSymbols.length} holdings.`,
      ...refreshResult,
      snapshot: buildSimulatorSnapshot(payload)
    });
  } catch (error) {
    return res.status(502).json({
      error: "Live simulator refresh failed",
      detail: error.response?.data || error.message || String(error)
    });
  }
});

app.post("/api/simulator/deposit", async (req, res) => {
  try {
    depositSimulatorFunds(req.body?.amount);
  } catch (error) {
    return res.status(400).json({
      error: "Deposit failed",
      detail: error.message || String(error)
    });
  }

  try {
    const { payload } = await refreshStocksCache(false);
    return res.json({
      message: "Funds added to simulator account.",
      snapshot: buildSimulatorSnapshot(payload)
    });
  } catch (error) {
    return res.status(502).json({
      error: "Deposit saved but simulator refresh failed",
      detail: error.response?.data || error.message || String(error)
    });
  }
});

app.post("/api/simulator/buy", async (req, res) => {
  const symbol = normalizeSymbol(req.body?.symbol);
  const quantity = req.body?.quantity;

  if (!symbol) {
    return res.status(400).json({
      error: "Buy failed",
      detail: "Stock symbol is required."
    });
  }

  try {
    const { payload } = await refreshStocksCache(false);
    const quoteMap = getQuoteMap(payload.data || []);
    const quote = quoteMap.get(symbol);

    if (!quote || !Number.isFinite(quote.lastPrice) || quote.lastPrice <= 0) {
      return res.status(400).json({
        error: "Buy failed",
        detail: `Symbol ${symbol} is not available for buying at the moment.`
      });
    }

    const execution = buySimulatorStock({
      symbol,
      quantity,
      quote: quote.lastPrice,
      companyName: quote.companyName
    });

    return res.json({
      message: `Bought ${execution.quantity} shares of ${execution.symbol}.`,
      execution,
      snapshot: buildSimulatorSnapshot(payload)
    });
  } catch (error) {
    return res.status(400).json({
      error: "Buy failed",
      detail: error.message || String(error)
    });
  }
});

app.post("/api/simulator/sell", async (req, res) => {
  const symbol = normalizeSymbol(req.body?.symbol);
  const quantity = req.body?.quantity;

  if (!symbol) {
    return res.status(400).json({
      error: "Sell failed",
      detail: "Stock symbol is required."
    });
  }

  try {
    const { payload } = await refreshStocksCache(false);
    const quoteMap = getQuoteMap(payload.data || []);
    const quote = quoteMap.get(symbol);

    if (!quote || !Number.isFinite(quote.lastPrice) || quote.lastPrice <= 0) {
      return res.status(400).json({
        error: "Sell failed",
        detail: `Symbol ${symbol} is not available for selling at the moment.`
      });
    }

    const execution = sellSimulatorStock({
      symbol,
      quantity,
      quote: quote.lastPrice
    });

    return res.json({
      message: `Sold ${execution.quantity} shares of ${execution.symbol}.`,
      execution,
      snapshot: buildSimulatorSnapshot(payload)
    });
  } catch (error) {
    return res.status(400).json({
      error: "Sell failed",
      detail: error.message || String(error)
    });
  }
});

app.get("/health", (_req, res) => {
  res.json({ ok: true, time: Date.now() });
});

app.listen(PORT, () => {
  console.log(`NSE stock website running on http://localhost:${PORT}`);
  runDailyExportJob();
  setInterval(runDailyExportJob, EXPORT_CHECK_INTERVAL_MS);
});
