const simulatorMeta = document.getElementById("simulatorMeta");
const refreshSimulatorBtn = document.getElementById("refreshSimulatorBtn");
const depositForm = document.getElementById("depositForm");
const depositAmountInput = document.getElementById("depositAmount");
const buyForm = document.getElementById("buyForm");
const buySymbolInput = document.getElementById("buySymbol");
const buyQuantityInput = document.getElementById("buyQuantity");
const buyPricePreview = document.getElementById("buyPricePreview");
const buyCostPreview = document.getElementById("buyCostPreview");
const symbolOptions = document.getElementById("symbolOptions");
const portfolioBody = document.getElementById("portfolioBody");
const simulatorMessage = document.getElementById("simulatorMessage");

const cashBalanceValue = document.getElementById("cashBalanceValue");
const investedValueValue = document.getElementById("investedValueValue");
const currentValueValue = document.getElementById("currentValueValue");
const totalEquityValue = document.getElementById("totalEquityValue");
const totalPnlValue = document.getElementById("totalPnlValue");

let symbolLookup = new Map();

function asNumber(v) {
  if (typeof v === "number") return v;
  if (v === null || v === undefined || v === "") return NaN;
  const n = Number(String(v).replace(/,/g, ""));
  return Number.isNaN(n) ? NaN : n;
}

function formatCurrency(v) {
  const n = asNumber(v);
  if (Number.isNaN(n)) return "-";
  return n.toLocaleString("en-IN", {
    style: "currency",
    currency: "INR",
    maximumFractionDigits: 2
  });
}

function formatNumber(v, digits = 2) {
  const n = asNumber(v);
  if (Number.isNaN(n)) return "-";
  return n.toLocaleString("en-IN", { maximumFractionDigits: digits });
}

function formatPercent(v) {
  const n = asNumber(v);
  if (Number.isNaN(n)) return "-";
  return `${n.toFixed(2)}%`;
}

function formatIstTime(timestamp) {
  return new Date(timestamp).toLocaleTimeString("en-GB", {
    hour12: false,
    timeZone: "Asia/Kolkata"
  });
}

function normalizeSymbol(v) {
  return String(v || "").trim().toUpperCase();
}

function showMessage(text, type = "neutral") {
  simulatorMessage.textContent = text || "";
  simulatorMessage.className = `simulator-message ${type}`.trim();
}

async function requestJson(url, options = {}) {
  const res = await fetch(url, options);
  let payload = null;
  try {
    payload = await res.json();
  } catch (_ignored) {}

  if (!res.ok) {
    const detail =
      payload?.detail || payload?.error || `Request failed with status ${res.status}`;
    throw new Error(detail);
  }

  return payload;
}

function renderAccount(account) {
  cashBalanceValue.textContent = formatCurrency(account.cashBalance);
  investedValueValue.textContent = formatCurrency(account.investedValue);
  currentValueValue.textContent = formatCurrency(account.currentValue);
  totalEquityValue.textContent = formatCurrency(account.totalEquity);

  const pnlText = `${formatCurrency(account.totalPnl)} (${formatPercent(
    account.totalPnlPercent
  )})`;
  totalPnlValue.textContent = pnlText;

  totalPnlValue.classList.remove("pnl-up", "pnl-down");
  const pnl = asNumber(account.totalPnl);
  if (!Number.isNaN(pnl)) {
    totalPnlValue.classList.add(pnl >= 0 ? "pnl-up" : "pnl-down");
  }
}

function renderPortfolioRows(rows) {
  portfolioBody.innerHTML = "";

  if (!Array.isArray(rows) || rows.length === 0) {
    const tr = document.createElement("tr");
    const td = document.createElement("td");
    td.colSpan = 10;
    td.className = "recommendation-fallback";
    td.textContent = "No holdings yet. Add funds and buy stocks to build your portfolio.";
    tr.appendChild(td);
    portfolioBody.appendChild(tr);
    return;
  }

  const frag = document.createDocumentFragment();

  rows.forEach((row) => {
    const tr = document.createElement("tr");
    const pnl = asNumber(row.pnl);
    const pnlClass = !Number.isNaN(pnl) ? (pnl >= 0 ? "pnl-up" : "pnl-down") : "";

    const columns = [
      { value: row.symbol || "-", className: "symbol" },
      { value: row.companyName || "-" },
      { value: formatNumber(row.quantity, 0) },
      { value: formatCurrency(row.avgBuyPrice) },
      { value: formatCurrency(row.buyValue) },
      { value: formatCurrency(row.currentPrice) },
      { value: formatCurrency(row.currentValue) },
      { value: formatCurrency(row.pnl), className: pnlClass },
      { value: formatPercent(row.pnlPercent), className: pnlClass },
      { value: null }
    ];

    columns.forEach((col, index) => {
      const td = document.createElement("td");
      if (index === 9) {
        const actionWrap = document.createElement("div");
        actionWrap.className = "sell-action";

        const qtyInput = document.createElement("input");
        qtyInput.type = "number";
        qtyInput.min = "1";
        qtyInput.step = "1";
        qtyInput.max = String(Math.max(1, Number(row.quantity) || 1));
        qtyInput.value = "1";
        qtyInput.className = "sell-qty-input";
        qtyInput.setAttribute("data-symbol", row.symbol || "");
        qtyInput.setAttribute("aria-label", `Sell quantity for ${row.symbol || "stock"}`);

        const sellBtn = document.createElement("button");
        sellBtn.type = "button";
        sellBtn.className = "sell-btn";
        sellBtn.textContent = "Sell";
        sellBtn.setAttribute("data-symbol", row.symbol || "");

        actionWrap.appendChild(qtyInput);
        actionWrap.appendChild(sellBtn);
        td.appendChild(actionWrap);
      } else {
        td.textContent = col.value;
      }
      if (col.className) {
        td.className = col.className;
      }
      tr.appendChild(td);
    });

    frag.appendChild(tr);
  });

  portfolioBody.appendChild(frag);
}

function renderSnapshot(snapshot) {
  renderAccount(snapshot.account || {});
  renderPortfolioRows(snapshot.positions || []);

  const tradeDateText = snapshot.tradingDate
    ? `Trade date ${snapshot.tradingDate}`
    : "Trade date -";
  const fetchTimeSource = snapshot.priceFetchedAt || snapshot.asOf || Date.now();
  const bhavcopyTimeText = formatIstTime(fetchTimeSource);
  const liveTimeText = snapshot.livePriceUpdatedAt
    ? ` | Live ${formatIstTime(snapshot.livePriceUpdatedAt)} IST`
    : "";
  simulatorMeta.textContent = `${tradeDateText} | Bhavcopy ${bhavcopyTimeText} IST${liveTimeText}`;
}

function updateBuyPreview() {
  const symbol = normalizeSymbol(buySymbolInput.value);
  const qty = Math.floor(asNumber(buyQuantityInput.value));
  const quote = symbolLookup.get(symbol);

  if (!quote || !Number.isFinite(asNumber(quote.lastPrice))) {
    buyPricePreview.textContent = "-";
    buyCostPreview.textContent = "-";
    return;
  }

  const price = asNumber(quote.lastPrice);
  const quantity = Number.isFinite(qty) && qty > 0 ? qty : 0;
  const cost = price * quantity;

  buyPricePreview.textContent = formatCurrency(price);
  buyCostPreview.textContent = quantity > 0 ? formatCurrency(cost) : "-";
}

async function loadStockUniverse(force = false) {
  const url = force ? "/api/stocks?force=1" : "/api/stocks";
  const payload = await requestJson(url, { cache: "no-store" });
  symbolLookup = new Map();
  symbolOptions.innerHTML = "";

  (payload.data || []).forEach((item) => {
    const symbol = normalizeSymbol(item.symbol);
    if (!symbol) return;

    symbolLookup.set(symbol, {
      symbol,
      companyName: item.meta?.companyName || "",
      lastPrice: item.lastPrice
    });

    const option = document.createElement("option");
    option.value = symbol;
    option.label = `${symbol} - ${item.meta?.companyName || ""}`;
    symbolOptions.appendChild(option);
  });

  updateBuyPreview();
}

async function loadSimulatorState() {
  const snapshot = await requestJson("/api/simulator/state", { cache: "no-store" });
  renderSnapshot(snapshot);
}

async function refreshAll(force = false) {
  showMessage("", "neutral");
  const stateUrl = force ? "/api/simulator/state?force=1" : "/api/simulator/state";
  const [universeResult, stateResult] = await Promise.allSettled([
    loadStockUniverse(force),
    requestJson(stateUrl, { cache: "no-store" }).then(renderSnapshot)
  ]);

  if (stateResult.status === "rejected") {
    throw stateResult.reason;
  }
  if (universeResult.status === "rejected") {
    showMessage(`Stock universe refresh skipped: ${universeResult.reason.message}`, "error");
  }
}

async function handleDepositSubmit(event) {
  event.preventDefault();
  const amount = asNumber(depositAmountInput.value);

  if (!Number.isFinite(amount) || amount <= 0) {
    showMessage("Enter a valid positive INR amount.", "error");
    return;
  }

  try {
    const payload = await requestJson("/api/simulator/deposit", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ amount })
    });
    renderSnapshot(payload.snapshot);
    showMessage(`INR ${formatNumber(amount, 2)} added to simulator account.`, "success");
    depositAmountInput.value = "";
  } catch (error) {
    showMessage(error.message, "error");
  }
}

async function handleBuySubmit(event) {
  event.preventDefault();
  const symbol = normalizeSymbol(buySymbolInput.value);
  const quantity = Math.floor(asNumber(buyQuantityInput.value));

  if (!symbol) {
    showMessage("Enter a stock symbol.", "error");
    return;
  }
  if (!Number.isFinite(quantity) || quantity <= 0) {
    showMessage("Quantity must be a positive whole number.", "error");
    return;
  }

  try {
    const payload = await requestJson("/api/simulator/buy", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ symbol, quantity })
    });
    renderSnapshot(payload.snapshot);
    await loadStockUniverse();
    showMessage(payload.message || `Bought ${quantity} shares of ${symbol}.`, "success");
    buyQuantityInput.value = "1";
    updateBuyPreview();
  } catch (error) {
    showMessage(error.message, "error");
  }
}

async function handleSellClick(event) {
  const sellButton = event.target.closest(".sell-btn");
  if (!sellButton) {
    return;
  }

  const symbol = normalizeSymbol(sellButton.getAttribute("data-symbol"));
  const actionWrap = sellButton.closest(".sell-action");
  const qtyInput = actionWrap ? actionWrap.querySelector(".sell-qty-input") : null;
  const quantity = qtyInput ? Math.floor(asNumber(qtyInput.value)) : NaN;

  if (!symbol) {
    showMessage("Unable to determine symbol for sell action.", "error");
    return;
  }
  if (!Number.isFinite(quantity) || quantity <= 0) {
    showMessage("Sell quantity must be a positive whole number.", "error");
    return;
  }

  sellButton.disabled = true;
  try {
    const payload = await requestJson("/api/simulator/sell", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ symbol, quantity })
    });
    renderSnapshot(payload.snapshot);
    await loadStockUniverse();
    showMessage(
      payload.message || `Sold ${quantity} shares of ${symbol}.`,
      "success"
    );
  } catch (error) {
    showMessage(error.message, "error");
  } finally {
    sellButton.disabled = false;
  }
}

refreshSimulatorBtn.addEventListener("click", async () => {
  refreshSimulatorBtn.disabled = true;
  showMessage("Refreshing live prices for held simulator stocks...", "neutral");

  try {
    const payload = await requestJson("/api/simulator/refresh-live", {
      method: "POST",
      cache: "no-store"
    });
    renderSnapshot(payload.snapshot);
    const refreshedCount = Array.isArray(payload.refreshedSymbols)
      ? payload.refreshedSymbols.length
      : 0;
    const failedCount = Array.isArray(payload.failedSymbols) ? payload.failedSymbols.length : 0;
    showMessage(
      `Live refresh complete: ${refreshedCount} updated, ${failedCount} failed.`,
      failedCount > 0 ? "error" : "success"
    );
  } catch (error) {
    simulatorMeta.textContent = `Simulator error: ${error.message}`;
    showMessage(error.message, "error");
  } finally {
    refreshSimulatorBtn.disabled = false;
  }
});
depositForm.addEventListener("submit", handleDepositSubmit);
buyForm.addEventListener("submit", handleBuySubmit);
buySymbolInput.addEventListener("input", updateBuyPreview);
buySymbolInput.addEventListener("change", updateBuyPreview);
buyQuantityInput.addEventListener("input", updateBuyPreview);
portfolioBody.addEventListener("click", handleSellClick);

refreshAll(false).catch((error) => {
  simulatorMeta.textContent = `Simulator error: ${error.message}`;
  showMessage(error.message, "error");
});
setInterval(() => {
  loadSimulatorState().catch((error) => {
    showMessage(error.message, "error");
  });
}, 60000);
