const bodyEl = document.getElementById("stocksBody");
const metaText = document.getElementById("metaText");
const searchInput = document.getElementById("searchInput");
const refreshBtn = document.getElementById("refreshBtn");
const rowTemplate = document.getElementById("rowTemplate");
const headers = document.querySelectorAll("#stocksTable thead th");

let stocks = [];
let filtered = [];
let sortState = { key: "symbol", dir: "asc" };

function getValue(obj, key) {
  return key.split(".").reduce((acc, part) => (acc ? acc[part] : undefined), obj);
}

function asNumber(v) {
  if (typeof v === "number") return v;
  if (v === null || v === undefined || v === "") return NaN;
  const num = Number(String(v).replace(/,/g, ""));
  return Number.isNaN(num) ? NaN : num;
}

function sortRows(rows) {
  const { key, dir } = sortState;
  const factor = dir === "asc" ? 1 : -1;

  rows.sort((a, b) => {
    const av = getValue(a, key);
    const bv = getValue(b, key);

    const an = asNumber(av);
    const bn = asNumber(bv);

    if (!Number.isNaN(an) && !Number.isNaN(bn)) {
      return (an - bn) * factor;
    }

    return String(av || "").localeCompare(String(bv || "")) * factor;
  });

  return rows;
}

function formatNumber(v, maximumFractionDigits = 2) {
  const n = asNumber(v);
  if (Number.isNaN(n)) return "-";
  return n.toLocaleString("en-IN", { maximumFractionDigits });
}

function renderStocks() {
  bodyEl.innerHTML = "";
  const frag = document.createDocumentFragment();

  sortRows(filtered).forEach((row) => {
    const node = rowTemplate.content.firstElementChild.cloneNode(true);

    node.querySelector(".symbol").textContent = row.symbol || "-";
    node.querySelector(".company").textContent = row.meta?.companyName || "-";
    node.querySelector(".price").textContent = formatNumber(row.lastPrice, 2);

    const ch = node.querySelector(".change");
    const pch = node.querySelector(".pchange");
    const changeVal = asNumber(row.change);
    const pChangeVal = asNumber(row.pChange);

    ch.textContent = formatNumber(row.change, 2);
    pch.textContent = `${formatNumber(row.pChange, 2)}%`;

    if (!Number.isNaN(changeVal)) {
      ch.classList.add(changeVal >= 0 ? "up" : "down");
    }

    if (!Number.isNaN(pChangeVal)) {
      pch.classList.add(pChangeVal >= 0 ? "up" : "down");
    }

    node.querySelector(".volume").textContent = formatNumber(
      row.totalTradedVolume,
      0
    );

    frag.appendChild(node);
  });

  bodyEl.appendChild(frag);
}

function applyFilter() {
  const q = searchInput.value.trim().toLowerCase();
  if (!q) {
    filtered = [...stocks];
  } else {
    filtered = stocks.filter((s) => {
      const sym = String(s.symbol || "").toLowerCase();
      const name = String(s.meta?.companyName || "").toLowerCase();
      return sym.includes(q) || name.includes(q);
    });
  }

  renderStocks();
}

async function loadStocks() {
  metaText.textContent = "Loading...";

  try {
    const res = await fetch("/api/stocks", { cache: "no-store" });
    if (!res.ok) {
      let detail = `Failed with status ${res.status}`;
      try {
        const errPayload = await res.json();
        detail = errPayload.detail || errPayload.error || detail;
      } catch (_ignored) {}
      throw new Error(detail);
    }

    const payload = await res.json();
    stocks = payload.data || [];
    filtered = [...stocks];
    renderStocks();

    const at = new Date(payload.fetchedAt);
    const summary = [`Showing ${payload.count} stocks`, payload.source || "nse"];

    if (payload.tradingDate) {
      summary.push(`Trade date ${payload.tradingDate}`);
    }

    summary.push(at.toLocaleTimeString());
    metaText.textContent = summary.join(" | ");
  } catch (error) {
    metaText.textContent = `Error: ${error.message}`;
    bodyEl.innerHTML = "";
  }
}

headers.forEach((th) => {
  th.addEventListener("click", () => {
    const key = th.getAttribute("data-key");
    if (!key) return;

    if (sortState.key === key) {
      sortState.dir = sortState.dir === "asc" ? "desc" : "asc";
    } else {
      sortState.key = key;
      sortState.dir = "asc";
    }

    renderStocks();
  });
});

searchInput.addEventListener("input", applyFilter);
refreshBtn.addEventListener("click", loadStocks);

loadStocks();
setInterval(loadStocks, 60000);
