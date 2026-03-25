const recommendationBody = document.getElementById("recommendationBody");
const recommendationMeta = document.getElementById("recommendationMeta");
const advancedRecommendationBody = document.getElementById("advancedRecommendationBody");
const advancedRecommendationMeta = document.getElementById("advancedRecommendationMeta");
const refreshRecommendationBtn = document.getElementById("refreshRecommendationBtn");

function asNumber(v) {
  if (typeof v === "number") return v;
  if (v === null || v === undefined || v === "") return NaN;
  const num = Number(String(v).replace(/,/g, ""));
  return Number.isNaN(num) ? NaN : num;
}

function formatNumber(v, maximumFractionDigits = 2) {
  const n = asNumber(v);
  if (Number.isNaN(n)) return "-";
  return n.toLocaleString("en-IN", { maximumFractionDigits });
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

function formatProbability(v) {
  const n = asNumber(v);
  if (Number.isNaN(n)) return "-";
  const pct = n <= 1 ? n * 100 : n;
  return `${pct.toFixed(2)}%`;
}

function renderFallback(tbody, colSpan, message) {
  tbody.innerHTML = "";
  const row = document.createElement("tr");
  const cell = document.createElement("td");
  cell.colSpan = colSpan;
  cell.className = "recommendation-fallback";
  cell.textContent = message;
  row.appendChild(cell);
  tbody.appendChild(row);
}

function renderRecommendations(rows) {
  recommendationBody.innerHTML = "";

  if (!Array.isArray(rows) || rows.length === 0) {
    renderFallback(recommendationBody, 7, "No recommendation records available.");
    return;
  }

  const frag = document.createDocumentFragment();
  rows.slice(0, 100).forEach((item) => {
    const tr = document.createElement("tr");

    const fields = [
      item.symbol || "-",
      item.companyName || "-",
      formatProbability(item.modelBuyProbability),
      formatNumber(item.lastPrice, 2),
      formatNumber(item.peRatio, 2),
      formatNumber(item.roePercent, 2),
      formatNumber(item.dividendYieldPercent, 2)
    ];

    fields.forEach((value, index) => {
      const td = document.createElement("td");
      td.textContent = value;
      if (index === 0) td.className = "symbol";
      if (index === 2) td.className = "recommendation-probability";
      tr.appendChild(td);
    });

    frag.appendChild(tr);
  });

  recommendationBody.appendChild(frag);
}

function renderAdvancedRecommendations(rows) {
  advancedRecommendationBody.innerHTML = "";

  if (!Array.isArray(rows) || rows.length === 0) {
    renderFallback(
      advancedRecommendationBody,
      5,
      "No advanced recommendations available yet."
    );
    return;
  }

  const frag = document.createDocumentFragment();
  rows.slice(0, 100).forEach((item) => {
    const tr = document.createElement("tr");
    const classification = String(item.classification || "").toUpperCase();

    const fields = [
      item.symbol || "-",
      item.companyName || "-",
      formatProbability(item.lstmBuyProbability),
      classification || "-",
      formatCurrency(item.lastPrice)
    ];

    fields.forEach((value, index) => {
      const td = document.createElement("td");
      td.textContent = value;
      if (index === 0) td.className = "symbol";
      if (index === 2) td.className = "recommendation-probability";
      if (index === 3) {
        td.className =
          classification === "BUY"
            ? "advanced-classification buy"
            : "advanced-classification sell";
      }
      tr.appendChild(td);
    });

    frag.appendChild(tr);
  });

  advancedRecommendationBody.appendChild(frag);
}

async function fetchJson(url) {
  const res = await fetch(url, { cache: "no-store" });
  if (!res.ok) {
    let detail = `Failed with status ${res.status}`;
    try {
      const errPayload = await res.json();
      detail = errPayload.detail || errPayload.error || detail;
    } catch (_ignored) {}
    throw new Error(detail);
  }
  return res.json();
}

async function loadRecommendations(force = false) {
  recommendationMeta.textContent = "Loading model predictions...";
  const url = force ? "/api/recommendations?force=1" : "/api/recommendations";

  try {
    const payload = await fetchJson(url);
    renderRecommendations(payload.allGoodToBuy || payload.topRecommendations || []);

    const at = new Date(payload.generatedAt);
    const summary = [
      `${payload.goodToBuyCount || 0} GOOD_TO_BUY`,
      `${payload.totalPredictions || 0} total`,
      payload.sourceFile || "prediction file",
      at.toLocaleTimeString()
    ];
    recommendationMeta.textContent = summary.join(" | ");
  } catch (error) {
    recommendationMeta.textContent = `Recommendation error: ${error.message}`;
    renderFallback(recommendationBody, 7, "Recommendation data is not available.");
  }
}

async function loadAdvancedRecommendations(force = false, mode = "fast") {
  const selectedMode = String(mode || "fast").toLowerCase() === "full" ? "full" : "fast";
  advancedRecommendationMeta.textContent =
    selectedMode === "full"
      ? "Training LSTM model (FULL mode)..."
      : "Loading LSTM model (FAST mode)...";
  const forcePart = force ? "force=1&" : "";
  const url = `/api/recommendations/advanced?${forcePart}mode=${selectedMode}`;

  try {
    const payload = await fetchJson(url);
    renderAdvancedRecommendations(payload.recommendations || []);
    const at = new Date(payload.generatedAt || Date.now());
    const modeLabel = String(payload.modelMode || selectedMode).toUpperCase();
    advancedRecommendationMeta.textContent = [
      `${modeLabel} mode`,
      `${payload.buyCount || 0} BUY`,
      `${payload.sellCount || 0} SELL`,
      `${payload.trainSamples || 0} train samples`,
      at.toLocaleTimeString()
    ].join(" | ");
  } catch (error) {
    advancedRecommendationMeta.textContent = `Advanced recommendation error: ${error.message}`;
    renderFallback(
      advancedRecommendationBody,
      5,
      "Advanced recommendation data is not available."
    );
  }
}

async function refreshRecommendations(force = false, mode = "fast") {
  refreshRecommendationBtn.disabled = true;
  await Promise.all([loadRecommendations(force), loadAdvancedRecommendations(force, mode)]);
  refreshRecommendationBtn.disabled = false;
}

refreshRecommendationBtn.addEventListener("click", () => {
  refreshRecommendationBtn.disabled = true;
  Promise.all([loadRecommendations(true), loadAdvancedRecommendations(false, "full")])
    .catch(() => {})
    .finally(() => {
      refreshRecommendationBtn.disabled = false;
    });
});

refreshRecommendations(false, "fast").catch(() => {
  refreshRecommendationBtn.disabled = false;
});
setInterval(() => {
  refreshRecommendations(false, "fast").catch(() => {
    refreshRecommendationBtn.disabled = false;
  });
}, 60000);
