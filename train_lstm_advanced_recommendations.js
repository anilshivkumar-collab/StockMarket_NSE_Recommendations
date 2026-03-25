const fs = require("fs");
const path = require("path");
const tf = require("@tensorflow/tfjs");

const PREDICTION_FILE_PREFIX = "xgboost_good_buy_predictions_";
const PREDICTION_FILE_SUFFIX = ".csv";
const ADVANCED_RECOMMENDATION_FILE_PREFIX = "advanced_lstm_recommendations_";
const ADVANCED_RECOMMENDATION_FILE_SUFFIX = ".json";
const ADVANCED_RECOMMENDATION_LATEST_FILE_PREFIX = "advanced_lstm_recommendations_latest_";
const ADVANCED_RECOMMENDATION_LEGACY_LATEST_FILE = "advanced_lstm_recommendations_latest.json";
const LSTM_LOOKBACK = 20;
const LSTM_EPOCHS = 16;
const LSTM_BATCH_SIZE = 32;
const LSTM_BUY_THRESHOLD = 0.55;

function parseArgs(argv) {
  const options = {
    input: "",
    outputDir: process.cwd(),
    mode: "full",
    saveLatest: true
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--input" && argv[i + 1]) {
      options.input = argv[i + 1];
      i += 1;
      continue;
    }
    if (arg === "--output-dir" && argv[i + 1]) {
      options.outputDir = argv[i + 1];
      i += 1;
      continue;
    }
    if (arg === "--mode" && argv[i + 1]) {
      options.mode = argv[i + 1];
      i += 1;
      continue;
    }
    if (arg === "--save-latest" && argv[i + 1]) {
      const value = String(argv[i + 1]).toLowerCase();
      options.saveLatest = value !== "false" && value !== "0" && value !== "no";
      i += 1;
      continue;
    }
    if (arg === "--help" || arg === "-h") {
      console.log("Usage:");
      console.log(
        "  node train_lstm_advanced_recommendations.js [--input <csv>] [--output-dir <dir>] [--mode fast|full] [--save-latest true|false]"
      );
      process.exit(0);
    }
  }

  options.outputDir = path.resolve(options.outputDir);
  options.mode = normalizeLstmMode(options.mode);
  return options;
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
    const row = {};
    headers.forEach((key, idx) => {
      row[key] = (values[idx] || "").trim();
    });
    rows.push(row);
  }
  return rows;
}

function toNumber(value) {
  const normalized = String(value || "")
    .replace(/,/g, "")
    .trim();
  if (!normalized || normalized === "-" || normalized === "--") {
    return NaN;
  }
  const parsed = Number(normalized);
  return Number.isFinite(parsed) ? parsed : NaN;
}

function normalizeSymbol(value) {
  return String(value || "")
    .trim()
    .toUpperCase();
}

function round(value, digits = 2) {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

function roundMoney(value) {
  if (!Number.isFinite(value)) {
    return null;
  }
  return round(value, 2);
}

function listPredictionFiles(outputDir) {
  const entries = fs.readdirSync(outputDir, { withFileTypes: true });
  return entries
    .filter(
      (entry) =>
        entry.isFile() &&
        entry.name.startsWith(PREDICTION_FILE_PREFIX) &&
        entry.name.endsWith(PREDICTION_FILE_SUFFIX)
    )
    .map((entry) => {
      const fullPath = path.join(outputDir, entry.name);
      const stats = fs.statSync(fullPath);
      return {
        name: entry.name,
        path: fullPath,
        mtimeMs: stats.mtimeMs
      };
    })
    .sort((a, b) => b.mtimeMs - a.mtimeMs);
}

function parsePredictionRows(csvText) {
  const rows = parseCsv(csvText);
  return rows
    .map((row) => ({
      symbol: (row.SYMBOL || "").trim(),
      companyName: (row.COMPANYNAME || "").trim(),
      sector: (row.SECTOR || "").trim(),
      industry: (row.INDUSTRY || "").trim(),
      lastPrice: Number.isFinite(toNumber(row.LASTPRICE)) ? toNumber(row.LASTPRICE) : null,
      peRatio: Number.isFinite(toNumber(row.PERATIO)) ? toNumber(row.PERATIO) : null,
      eps: Number.isFinite(toNumber(row.EPS)) ? toNumber(row.EPS) : null,
      debtToEquity: Number.isFinite(toNumber(row.DEBTTOEQUITY))
        ? toNumber(row.DEBTTOEQUITY)
        : null,
      roePercent: Number.isFinite(toNumber(row.ROEPERCENT)) ? toNumber(row.ROEPERCENT) : null,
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
    return { standardized: [] };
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

  return {
    standardized: featureRows.map((row) =>
      row.map((value, idx) => clip((value - means[idx]) / stds[idx], -4, 4))
    )
  };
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
  const lastPriceScore = clip(
    Math.tanh(Math.log1p(Math.max(0, safeNumber(row.lastPrice, 0))) / 8),
    0,
    1
  );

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

async function trainAdvancedRecommendationPayload(rows, sourceFile, mode) {
  const modelMode = normalizeLstmMode(mode);
  const lstmConfig = getLstmModeConfig(modelMode);

  if (!rows.length) {
    return {
      generatedAt: Date.now(),
      modelMode,
      sourceFile,
      lookback: LSTM_LOOKBACK,
      trainSamples: 0,
      totalAnalyzed: 0,
      buyCount: 0,
      sellCount: 0,
      recommendations: [],
      detail: "No GOOD_TO_BUY symbols available in recommendation source."
    };
  }

  const engineered = rows.map((row) => ({ row, ...buildLstmFeaturesFromRecommendationRow(row) }));
  const scores = engineered.map((item) => item.score);
  const lowQuantile = quantile(scores, lstmConfig.lowQuantile);
  const highQuantile = quantile(scores, lstmConfig.highQuantile);
  const supervisedRows = engineered.filter(
    (item) => item.score <= lowQuantile || item.score >= highQuantile
  );

  if (supervisedRows.length < lstmConfig.minSupervisedRows) {
    const recommendations = rows
      .map((row) => {
        const prob = clip(safeNumber(row.modelBuyProbability, 0), 0, 1);
        return {
          symbol: normalizeSymbol(row.symbol),
          companyName: row.companyName || "",
          lastPrice: roundMoney(row.lastPrice),
          lstmBuyProbability: round(prob, 4),
          classification: prob >= LSTM_BUY_THRESHOLD ? "BUY" : "SELL",
          model: "LSTM_FALLBACK"
        };
      })
      .sort((a, b) => b.lstmBuyProbability - a.lstmBuyProbability);
    const buyCount = recommendations.filter((item) => item.classification === "BUY").length;
    return {
      generatedAt: Date.now(),
      modelMode,
      sourceFile,
      lookback: LSTM_LOOKBACK,
      trainSamples: supervisedRows.length,
      totalAnalyzed: rows.length,
      buyCount,
      sellCount: recommendations.length - buyCount,
      recommendations,
      detail: "Insufficient rows for robust supervised LSTM training; fallback used."
    };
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
    const buyCount = recommendations.filter((item) => item.classification === "BUY").length;

    return {
      generatedAt: Date.now(),
      modelMode,
      sourceFile,
      lookback: LSTM_LOOKBACK,
      epochs: lstmConfig.epochs,
      buyThreshold: thresholdStats.threshold,
      thresholdSelection: thresholdStats,
      trainSamples: trainFeatures.length,
      validationSamples: valFeatures.length,
      supervisedSamples: supervisedRows.length,
      totalAnalyzed: rows.length,
      buyCount,
      sellCount: recommendations.length - buyCount,
      recommendations
    };
  } finally {
    if (xs) xs.dispose();
    if (ys) ys.dispose();
    if (xVal) xVal.dispose();
    if (yVal) yVal.dispose();
    if (model) model.dispose();
  }
}

function resolvePredictionFile(input, outputDir) {
  if (input) {
    const absolute = path.isAbsolute(input) ? input : path.join(outputDir, input);
    if (!fs.existsSync(absolute)) {
      throw new Error(`Prediction CSV not found: ${absolute}`);
    }
    return {
      path: absolute,
      name: path.basename(absolute)
    };
  }

  const files = listPredictionFiles(outputDir);
  if (!files.length) {
    throw new Error(
      "No prediction files found. Generate xgboost_good_buy_predictions_*.csv first."
    );
  }
  return {
    path: files[0].path,
    name: files[0].name
  };
}

function getAdvancedRecommendationTimestampPath(mode, outputDir) {
  const stamp = new Date().toISOString().replace(/[:.-]/g, "").slice(0, 15);
  return path.join(
    outputDir,
    `${ADVANCED_RECOMMENDATION_FILE_PREFIX}${normalizeLstmMode(mode)}_${stamp}${ADVANCED_RECOMMENDATION_FILE_SUFFIX}`
  );
}

function getAdvancedRecommendationLatestPath(mode, outputDir) {
  return path.join(
    outputDir,
    `${ADVANCED_RECOMMENDATION_LATEST_FILE_PREFIX}${normalizeLstmMode(mode)}${ADVANCED_RECOMMENDATION_FILE_SUFFIX}`
  );
}

function getAdvancedRecommendationLegacyLatestPath(outputDir) {
  return path.join(outputDir, ADVANCED_RECOMMENDATION_LEGACY_LATEST_FILE);
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  if (!fs.existsSync(options.outputDir)) {
    fs.mkdirSync(options.outputDir, { recursive: true });
  }

  const predictionFile = resolvePredictionFile(options.input, options.outputDir);
  const csvText = fs.readFileSync(predictionFile.path, "utf8");
  const allRows = parsePredictionRows(csvText);
  const goodRows = sortRecommendations(allRows).filter(
    (row) => row.modelPrediction === "GOOD_TO_BUY"
  );

  const payload = await trainAdvancedRecommendationPayload(
    goodRows,
    predictionFile.name,
    options.mode
  );

  const outputPath = getAdvancedRecommendationTimestampPath(options.mode, options.outputDir);
  fs.writeFileSync(outputPath, JSON.stringify(payload, null, 2));

  let latestPath = null;
  let legacyLatestPath = null;
  if (options.saveLatest) {
    latestPath = getAdvancedRecommendationLatestPath(options.mode, options.outputDir);
    legacyLatestPath = getAdvancedRecommendationLegacyLatestPath(options.outputDir);
    fs.writeFileSync(latestPath, JSON.stringify(payload, null, 2));
    fs.writeFileSync(legacyLatestPath, JSON.stringify(payload, null, 2));
  }

  console.log(`Source file: ${predictionFile.name}`);
  console.log(`Mode: ${payload.modelMode}`);
  console.log(`Analyzed rows: ${payload.totalAnalyzed}`);
  console.log(`Train samples: ${payload.trainSamples || 0}`);
  console.log(`BUY: ${payload.buyCount || 0} | SELL: ${payload.sellCount || 0}`);
  if (payload.buyThreshold !== undefined) {
    console.log(`Buy threshold: ${payload.buyThreshold}`);
  }
  console.log(`Output JSON: ${outputPath}`);
  if (latestPath) {
    console.log(`Latest JSON: ${latestPath}`);
    console.log(`Legacy latest JSON: ${legacyLatestPath}`);
  }
}

main().catch((error) => {
  console.error("LSTM advanced trainer failed:", error.message || String(error));
  process.exit(1);
});
