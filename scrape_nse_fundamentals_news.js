const fs = require("fs");
const path = require("path");
const axios = require("axios");
const ExcelJS = require("exceljs");
const YahooFinance = require("yahoo-finance2").default;

const NSE_ARCHIVE_LISTINGS_URL =
  "https://archives.nseindia.com/content/equities/EQUITY_L.csv";
const NSE_ARCHIVE_BHAVCOPY_PREFIX =
  "https://archives.nseindia.com/products/content/sec_bhavdata_full_";

const DEFAULT_LOOKBACK_DAYS = 20;
const DEFAULT_CONCURRENCY = 4;
const DEFAULT_NEWS_COUNT = 3;
const DEFAULT_SLEEP_MS = 120;
const EXPORT_FILE_PREFIX = "NSE_Fundamentals_News_";

const yahoo = new YahooFinance({ suppressNotices: ["yahooSurvey"] });

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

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

function round(value, digits = 2) {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

function formatDDMMYYYY(date) {
  const day = String(date.getDate()).padStart(2, "0");
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const year = date.getFullYear();
  return `${day}${month}${year}`;
}

function ddmmyyyyToIso(dateKey) {
  if (!/^\d{8}$/.test(dateKey || "")) {
    return null;
  }

  const dd = dateKey.slice(0, 2);
  const mm = dateKey.slice(2, 4);
  const yyyy = dateKey.slice(4, 8);
  return `${yyyy}-${mm}-${dd}`;
}

function num(value) {
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function asPercentFromDecimal(value) {
  const n = num(value);
  if (n === null) {
    return null;
  }

  if (n >= -1 && n <= 1) {
    return round(n * 100, 2);
  }

  return round(n, 2);
}

function parseArgs(argv) {
  const args = {
    outputDir: __dirname,
    overwrite: false,
    includeNews: true,
    concurrency: DEFAULT_CONCURRENCY,
    newsCount: DEFAULT_NEWS_COUNT,
    sleepMs: DEFAULT_SLEEP_MS,
    limit: 0
  };

  argv.forEach((arg) => {
    if (arg === "--overwrite") {
      args.overwrite = true;
      return;
    }

    if (arg === "--no-news") {
      args.includeNews = false;
      return;
    }

    if (arg.startsWith("--output-dir=")) {
      args.outputDir = arg.slice("--output-dir=".length).trim();
      return;
    }

    if (arg.startsWith("--concurrency=")) {
      const parsed = Number(arg.slice("--concurrency=".length).trim());
      if (Number.isFinite(parsed) && parsed > 0) {
        args.concurrency = Math.max(1, Math.floor(parsed));
      }
      return;
    }

    if (arg.startsWith("--news-count=")) {
      const parsed = Number(arg.slice("--news-count=".length).trim());
      if (Number.isFinite(parsed) && parsed >= 0) {
        args.newsCount = Math.floor(parsed);
      }
      return;
    }

    if (arg.startsWith("--sleep-ms=")) {
      const parsed = Number(arg.slice("--sleep-ms=".length).trim());
      if (Number.isFinite(parsed) && parsed >= 0) {
        args.sleepMs = Math.floor(parsed);
      }
      return;
    }

    if (arg.startsWith("--limit=")) {
      const parsed = Number(arg.slice("--limit=".length).trim());
      if (Number.isFinite(parsed) && parsed >= 0) {
        args.limit = Math.floor(parsed);
      }
    }
  });

  return args;
}

async function withRetry(fn, retries = 2, baseDelayMs = 700) {
  for (let attempt = 0; attempt <= retries; attempt += 1) {
    try {
      return await fn();
    } catch (error) {
      if (attempt === retries) {
        throw error;
      }

      const status = error?.response?.status;
      const multiplier = status === 429 ? 3 : 1;
      await sleep(baseDelayMs * (attempt + 1) * multiplier);
    }
  }

  throw new Error("Retry loop terminated unexpectedly");
}

async function fetchCompanyMap() {
  const response = await axios.get(NSE_ARCHIVE_LISTINGS_URL, {
    timeout: 30000,
    responseType: "text"
  });

  const rows = parseCsv(response.data);
  const symbolToName = new Map();

  rows.forEach((row) => {
    const symbol = (row.SYMBOL || "").trim();
    const companyName = (row.NAME_OF_COMPANY || "").trim();
    if (symbol && companyName) {
      symbolToName.set(symbol, companyName);
    }
  });

  return symbolToName;
}

async function fetchLatestBhavcopy(maxLookbackDays = DEFAULT_LOOKBACK_DAYS) {
  for (let i = 0; i <= maxLookbackDays; i += 1) {
    const date = new Date();
    date.setDate(date.getDate() - i);
    const dateKey = formatDDMMYYYY(date);
    const url = `${NSE_ARCHIVE_BHAVCOPY_PREFIX}${dateKey}.csv`;

    const response = await axios.get(url, {
      timeout: 30000,
      responseType: "text",
      validateStatus: () => true
    });

    if (response.status !== 200) {
      continue;
    }

    if (typeof response.data === "string" && response.data.includes("SYMBOL")) {
      return {
        dateKey,
        sourceUrl: url,
        csv: response.data
      };
    }
  }

  throw new Error("Could not find a recent NSE bhavcopy file");
}

function getSymbolListFromBhavcopy(bhavRows, companyMap) {
  const seen = new Set();
  const list = [];

  bhavRows.forEach((row) => {
    const symbol = (row.SYMBOL || "").trim();
    const series = (row.SERIES || "").trim();

    if (!symbol || seen.has(symbol)) {
      return;
    }

    if (series !== "EQ" && series !== "BE" && series !== "BZ") {
      return;
    }

    seen.add(symbol);
    list.push({
      symbol,
      companyName: companyMap.get(symbol) || ""
    });
  });

  return list;
}

async function fetchYahooQuote(yahooSymbol) {
  return withRetry(
    () => yahoo.quote(yahooSymbol, undefined, { validateResult: false }),
    2,
    700
  );
}

async function fetchYahooFinancialData(yahooSymbol) {
  const summary = await withRetry(
    () =>
      yahoo.quoteSummary(
        yahooSymbol,
        {
          modules: ["financialData", "assetProfile"]
        },
        { validateResult: false }
      ),
    2,
    700
  );

  return {
    financialData: summary.financialData || {},
    assetProfile: summary.assetProfile || {}
  };
}

async function fetchYahooNews(yahooSymbol, newsCount) {
  if (newsCount <= 0) {
    return [];
  }

  const result = await withRetry(
    () =>
      yahoo.search(yahooSymbol, {
        quotesCount: 0,
        newsCount,
        enableFuzzyQuery: false
      }),
    1,
    800
  );

  return Array.isArray(result.news) ? result.news : [];
}

function computePat(quoteData, financialData) {
  const directPat = num(financialData.netIncomeToCommon);
  if (directPat !== null) {
    return { value: directPat, source: "financialData.netIncomeToCommon" };
  }

  const revenue = num(financialData.totalRevenue);
  const margins = num(financialData.profitMargins);
  if (revenue !== null && margins !== null) {
    return {
      value: round(revenue * margins, 2),
      source: "financialData.totalRevenue*profitMargins"
    };
  }

  const eps = num(quoteData.epsTrailingTwelveMonths);
  const shares = num(quoteData.sharesOutstanding);
  if (eps !== null && shares !== null) {
    return {
      value: round(eps * shares, 2),
      source: "epsTrailingTwelveMonths*sharesOutstanding"
    };
  }

  return { value: null, source: "not_available" };
}

function computeRoePercent(financialData, patValue, quoteData) {
  const directRoe = num(financialData.returnOnEquity);
  if (directRoe !== null) {
    if (directRoe >= -1 && directRoe <= 1) {
      return {
        value: round(directRoe * 100, 2),
        source: "financialData.returnOnEquity"
      };
    }
    return {
      value: round(directRoe, 2),
      source: "financialData.returnOnEquity"
    };
  }

  const bookValue = num(quoteData.bookValue);
  const shares = num(quoteData.sharesOutstanding);
  if (patValue !== null && bookValue !== null && shares !== null) {
    const equity = bookValue * shares;
    if (equity !== 0) {
      return {
        value: round((patValue / equity) * 100, 2),
        source: "PAT/(bookValue*sharesOutstanding)"
      };
    }
  }

  return { value: null, source: "not_available" };
}

function buildFundamentalRow({
  symbol,
  companyName,
  tradingDate,
  quoteData,
  financialData,
  assetProfile,
  newsCount,
  errorMessage
}) {
  const pat = computePat(quoteData, financialData);
  const roe = computeRoePercent(financialData, pat.value, quoteData);

  return {
    Symbol: symbol,
    CompanyName: companyName,
    YahooSymbol: `${symbol}.NS`,
    TradingDate: tradingDate || "",
    LastPrice: num(quoteData.regularMarketPrice),
    FiftyTwoWeekHigh: num(quoteData.fiftyTwoWeekHigh),
    FiftyTwoWeekLow: num(quoteData.fiftyTwoWeekLow),
    DividendYieldPercent:
      asPercentFromDecimal(quoteData.dividendYield) ||
      asPercentFromDecimal(quoteData.trailingAnnualDividendYield),
    PERatio: num(quoteData.trailingPE),
    EPS: num(quoteData.epsTrailingTwelveMonths),
    DebtToEquity: num(financialData.debtToEquity),
    ROEPercent: roe.value,
    ROESource: roe.source,
    NetProfitPAT: pat.value,
    NetProfitSource: pat.source,
    MarketCap: num(quoteData.marketCap),
    PriceToBook: num(quoteData.priceToBook),
    BookValue: num(quoteData.bookValue),
    ProfitMarginPercent: asPercentFromDecimal(financialData.profitMargins),
    RevenueGrowthPercent: asPercentFromDecimal(financialData.revenueGrowth),
    EarningsGrowthPercent: asPercentFromDecimal(financialData.earningsGrowth),
    CurrentRatio: num(financialData.currentRatio),
    QuickRatio: num(financialData.quickRatio),
    Sector: String(assetProfile.sector || ""),
    Industry: String(assetProfile.industry || ""),
    NewsItemsFetched: newsCount,
    ScrapeStatus: errorMessage ? "error" : "ok",
    Error: errorMessage || "",
    ScrapedAtUTC: new Date().toISOString()
  };
}

function mapNewsRows(symbol, companyName, yahooSymbol, tradingDate, newsItems) {
  return newsItems.map((newsItem) => {
    const publishedAt = newsItem.providerPublishTime
      ? new Date(newsItem.providerPublishTime * 1000).toISOString()
      : "";

    return {
      Symbol: symbol,
      CompanyName: companyName,
      YahooSymbol: yahooSymbol,
      TradingDate: tradingDate || "",
      Title: String(newsItem.title || ""),
      Publisher: String(newsItem.publisher || ""),
      PublishedAtUTC: publishedAt,
      Link: String(newsItem.link || ""),
      Type: String(newsItem.type || ""),
      RelatedTickers: Array.isArray(newsItem.relatedTickers)
        ? newsItem.relatedTickers.join(",")
        : "",
      ScrapedAtUTC: new Date().toISOString()
    };
  });
}

async function processSymbol(item, options, tradingDate) {
  const yahooSymbol = `${item.symbol}.NS`;

  try {
    const [quoteData, summaryData] = await Promise.all([
      fetchYahooQuote(yahooSymbol),
      fetchYahooFinancialData(yahooSymbol)
    ]);

    await sleep(options.sleepMs);

    let newsItems = [];
    if (options.includeNews) {
      newsItems = await fetchYahooNews(yahooSymbol, options.newsCount);
      await sleep(options.sleepMs);
    }

    return {
      fundamentalRow: buildFundamentalRow({
        symbol: item.symbol,
        companyName: item.companyName,
        tradingDate,
        quoteData,
        financialData: summaryData.financialData,
        assetProfile: summaryData.assetProfile,
        newsCount: newsItems.length,
        errorMessage: ""
      }),
      newsRows: mapNewsRows(
        item.symbol,
        item.companyName,
        yahooSymbol,
        tradingDate,
        newsItems
      )
    };
  } catch (error) {
    const message =
      error?.result?.error?.description ||
      error?.response?.statusText ||
      error?.message ||
      "Unknown scrape error";

    return {
      fundamentalRow: buildFundamentalRow({
        symbol: item.symbol,
        companyName: item.companyName,
        tradingDate,
        quoteData: {},
        financialData: {},
        assetProfile: {},
        newsCount: 0,
        errorMessage: message
      }),
      newsRows: []
    };
  }
}

async function mapWithConcurrency(items, concurrency, workerFn, onProgress) {
  const results = new Array(items.length);
  let currentIndex = 0;
  let completed = 0;

  async function worker() {
    while (true) {
      const index = currentIndex;
      currentIndex += 1;

      if (index >= items.length) {
        return;
      }

      results[index] = await workerFn(items[index], index);
      completed += 1;

      if (onProgress) {
        onProgress(completed, items.length, items[index]);
      }
    }
  }

  const workers = [];
  for (let i = 0; i < concurrency; i += 1) {
    workers.push(worker());
  }

  await Promise.all(workers);
  return results;
}

function autoFitColumns(worksheet, minWidth = 12, maxWidth = 64) {
  worksheet.columns.forEach((column) => {
    let longest = minWidth;
    column.eachCell({ includeEmpty: true }, (cell) => {
      const len = String(cell.value || "").length;
      if (len > longest) {
        longest = len;
      }
    });
    column.width = Math.min(maxWidth, Math.max(minWidth, longest + 2));
  });
}

async function writeWorkbook(filePath, fundamentals, newsRows, metadataRows) {
  const workbook = new ExcelJS.Workbook();

  const fundamentalsSheet = workbook.addWorksheet("Fundamentals");
  const newsSheet = workbook.addWorksheet("News");
  const metaSheet = workbook.addWorksheet("Meta");

  const fundamentalsKeys = Object.keys(fundamentals[0] || { Symbol: "" });
  fundamentalsSheet.columns = fundamentalsKeys.map((key) => ({ header: key, key }));
  fundamentals.forEach((row) => fundamentalsSheet.addRow(row));
  fundamentalsSheet.getRow(1).font = { bold: true };
  fundamentalsSheet.views = [{ state: "frozen", ySplit: 1 }];
  autoFitColumns(fundamentalsSheet);

  const newsKeys = Object.keys(newsRows[0] || { Symbol: "", Title: "", Link: "" });
  newsSheet.columns = newsKeys.map((key) => ({ header: key, key }));
  newsRows.forEach((row) => newsSheet.addRow(row));
  newsSheet.getRow(1).font = { bold: true };
  newsSheet.views = [{ state: "frozen", ySplit: 1 }];
  autoFitColumns(newsSheet);

  metaSheet.columns = [
    { header: "Key", key: "Key", width: 26 },
    { header: "Value", key: "Value", width: 88 }
  ];
  metadataRows.forEach((row) => metaSheet.addRow(row));
  metaSheet.getRow(1).font = { bold: true };

  await workbook.xlsx.writeFile(filePath);
}

function getExportPath(outputDir, tradingDate) {
  const safeDate = /^\d{4}-\d{2}-\d{2}$/.test(tradingDate || "")
    ? tradingDate
    : new Date().toISOString().slice(0, 10);

  return path.join(outputDir, `${EXPORT_FILE_PREFIX}${safeDate}.xlsx`);
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  fs.mkdirSync(options.outputDir, { recursive: true });

  console.log("Loading NSE symbol universe...");
  const [companyMap, latestBhavcopy] = await Promise.all([
    fetchCompanyMap(),
    fetchLatestBhavcopy(DEFAULT_LOOKBACK_DAYS)
  ]);

  const tradingDate = ddmmyyyyToIso(latestBhavcopy.dateKey);
  const bhavRows = parseCsv(latestBhavcopy.csv);
  let symbols = getSymbolListFromBhavcopy(bhavRows, companyMap);

  if (options.limit > 0) {
    symbols = symbols.slice(0, options.limit);
  }

  if (!symbols.length) {
    throw new Error("No symbols found from latest NSE bhavcopy.");
  }

  const exportPath = getExportPath(options.outputDir, tradingDate);
  if (fs.existsSync(exportPath) && !options.overwrite) {
    throw new Error(
      `Output file already exists: ${exportPath}. Re-run with --overwrite to replace.`
    );
  }

  console.log(
    `Scraping ${symbols.length} symbols | trading date ${tradingDate} | concurrency ${options.concurrency}`
  );

  const startedAt = Date.now();
  const results = await mapWithConcurrency(
    symbols,
    options.concurrency,
    (item) => processSymbol(item, options, tradingDate),
    (done, total, item) => {
      if (done % 25 === 0 || done === total) {
        console.log(`Progress ${done}/${total} | last ${item.symbol}`);
      }
    }
  );

  const fundamentals = [];
  const newsRows = [];

  results.forEach((result) => {
    fundamentals.push(result.fundamentalRow);
    result.newsRows.forEach((row) => newsRows.push(row));
  });

  const okCount = fundamentals.filter((row) => row.ScrapeStatus === "ok").length;
  const errorCount = fundamentals.length - okCount;

  const metadataRows = [
    { Key: "TradingDate", Value: tradingDate || "" },
    { Key: "SymbolsRequested", Value: symbols.length },
    { Key: "SymbolsScrapedOK", Value: okCount },
    { Key: "SymbolsScrapedError", Value: errorCount },
    { Key: "NewsRows", Value: newsRows.length },
    { Key: "IncludeNews", Value: options.includeNews },
    { Key: "NewsCountPerSymbolRequested", Value: options.newsCount },
    { Key: "Concurrency", Value: options.concurrency },
    { Key: "SleepMs", Value: options.sleepMs },
    { Key: "BhavcopySource", Value: latestBhavcopy.sourceUrl },
    { Key: "GeneratedAtUTC", Value: new Date().toISOString() },
    { Key: "DurationSeconds", Value: round((Date.now() - startedAt) / 1000, 2) }
  ];

  await writeWorkbook(exportPath, fundamentals, newsRows, metadataRows);

  console.log(`Export complete: ${exportPath}`);
  console.log(`Symbols scraped: ${symbols.length} | ok ${okCount} | errors ${errorCount}`);
  console.log(`News rows: ${newsRows.length}`);
}

main().catch((error) => {
  console.error(
    "Scrape failed:",
    error.response?.data || error.message || String(error)
  );
  process.exitCode = 1;
});
