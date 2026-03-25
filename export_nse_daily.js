const fs = require("fs");
const path = require("path");
const axios = require("axios");
const ExcelJS = require("exceljs");

const NSE_ARCHIVE_LISTINGS_URL =
  "https://archives.nseindia.com/content/equities/EQUITY_L.csv";
const NSE_ARCHIVE_BHAVCOPY_PREFIX =
  "https://archives.nseindia.com/products/content/sec_bhavdata_full_";
const DEFAULT_LOOKBACK_DAYS = 20;
const EXPORT_FILE_PREFIX = "NSE_Stocks_";

function parseCsvLine(line) {
  const cells = [];
  let current = "";
  let inQuotes = false;

  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];

    if (ch === "\"") {
      if (inQuotes && line[i + 1] === "\"") {
        current += "\"";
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

function parseArgs(argv) {
  const options = {
    outputDir: __dirname,
    overwrite: false
  };

  argv.forEach((arg) => {
    if (arg === "--overwrite") {
      options.overwrite = true;
      return;
    }

    if (arg.startsWith("--output-dir=")) {
      options.outputDir = arg.slice("--output-dir=".length).trim();
    }
  });

  return options;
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

    try {
      const response = await axios.get(url, {
        timeout: 30000,
        responseType: "text",
        validateStatus: () => true
      });

      if (response.status !== 200) {
        continue;
      }

      if (typeof response.data === "string" && response.data.includes("SYMBOL")) {
        return { dateKey, sourceUrl: url, csv: response.data };
      }
    } catch (_error) {
      if (i === maxLookbackDays) {
        throw _error;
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
    const volume = toNumber(row.TTL_TRD_QNTY);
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
      Symbol: symbol,
      Company: companyMap.get(symbol) || "",
      Series: (row.SERIES || "").trim(),
      LastPrice: Number.isFinite(lastPrice) ? round(lastPrice, 2) : null,
      Change: Number.isFinite(change) ? round(change, 2) : null,
      PercentChange: Number.isFinite(pChange) ? round(pChange, 2) : null,
      Volume: Number.isFinite(volume) ? Math.round(volume) : null,
      Open: Number.isFinite(open) ? round(open, 2) : null,
      High: Number.isFinite(high) ? round(high, 2) : null,
      Low: Number.isFinite(low) ? round(low, 2) : null,
      PreviousClose: Number.isFinite(prevClose) ? round(prevClose, 2) : null,
      ClosePrice: Number.isFinite(close) ? round(close, 2) : null
    });
  });

  return output;
}

function getExportFilePath(outputDir, tradingDate) {
  const safeDate = /^\d{4}-\d{2}-\d{2}$/.test(tradingDate || "")
    ? tradingDate
    : new Date().toISOString().slice(0, 10);
  return path.join(outputDir, `${EXPORT_FILE_PREFIX}${safeDate}.xlsx`);
}

async function exportRowsToExcel(rows, exportFilePath) {
  const workbook = new ExcelJS.Workbook();
  const worksheet = workbook.addWorksheet("NSE Stocks");
  const keys = Object.keys(rows[0] || {});

  worksheet.columns = keys.map((key) => ({
    header: key,
    key,
    width: 18
  }));
  rows.forEach((row) => worksheet.addRow(row));
  worksheet.getRow(1).font = { bold: true };
  worksheet.views = [{ state: "frozen", ySplit: 1 }];

  await workbook.xlsx.writeFile(exportFilePath);
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  fs.mkdirSync(options.outputDir, { recursive: true });

  const [companyMap, bhavcopy] = await Promise.all([
    fetchCompanyMap(),
    fetchLatestBhavcopy(DEFAULT_LOOKBACK_DAYS)
  ]);

  const tradingDate = ddmmyyyyToIso(bhavcopy.dateKey);
  const rows = parseCsv(bhavcopy.csv);
  const stocks = mapStocksFromBhavcopy(rows, companyMap);
  const exportFilePath = getExportFilePath(options.outputDir, tradingDate);

  if (!options.overwrite && fs.existsSync(exportFilePath)) {
    console.log(`File already exists: ${exportFilePath}`);
    return;
  }

  if (stocks.length === 0) {
    throw new Error("No NSE stocks found in latest bhavcopy.");
  }

  await exportRowsToExcel(stocks, exportFilePath);

  console.log(`Exported ${stocks.length} stocks`);
  console.log(`Trading date: ${tradingDate}`);
  console.log(`File: ${exportFilePath}`);
  console.log(`Source: ${bhavcopy.sourceUrl}`);
}

main().catch((error) => {
  console.error(
    "Export failed:",
    error.response?.data || error.message || String(error)
  );
  process.exitCode = 1;
});
