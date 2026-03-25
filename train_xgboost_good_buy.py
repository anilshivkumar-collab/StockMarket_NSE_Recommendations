import argparse
import json
import os
from datetime import datetime, timezone

import joblib
import numpy as np
import pandas as pd
from sklearn.compose import ColumnTransformer
from sklearn.impute import SimpleImputer
from sklearn.metrics import (
    accuracy_score,
    average_precision_score,
    classification_report,
    confusion_matrix,
    f1_score,
    precision_recall_curve,
    precision_score,
    recall_score,
    roc_auc_score,
)
from sklearn.model_selection import RandomizedSearchCV, StratifiedKFold, train_test_split
from sklearn.pipeline import Pipeline
from sklearn.preprocessing import OneHotEncoder
from xgboost import XGBClassifier


POSITIVE_WORDS = {
    "gain",
    "gains",
    "growth",
    "surge",
    "surges",
    "record",
    "strong",
    "beat",
    "beats",
    "up",
    "upgrade",
    "profit",
    "profits",
    "bullish",
    "outperform",
    "buy",
    "higher",
}

NEGATIVE_WORDS = {
    "fall",
    "falls",
    "drop",
    "drops",
    "weak",
    "miss",
    "misses",
    "downgrade",
    "loss",
    "losses",
    "bearish",
    "underperform",
    "sell",
    "lower",
    "cut",
    "cuts",
}


def parse_args():
    parser = argparse.ArgumentParser(
        description="Train XGBoost model to classify NSE stocks as good buy / not."
    )
    parser.add_argument(
        "--input",
        default="NSE_Fundamentals_News_2026-02-10.xlsx",
        help="Input Excel file path.",
    )
    parser.add_argument(
        "--output-dir",
        default=".",
        help="Directory to write model and predictions.",
    )
    parser.add_argument(
        "--positive-quantile",
        type=float,
        default=0.65,
        help="Quantile threshold used to derive positive class from investment score.",
    )
    parser.add_argument(
        "--test-size",
        type=float,
        default=0.2,
        help="Test split fraction.",
    )
    parser.add_argument(
        "--random-state",
        type=int,
        default=42,
        help="Random seed.",
    )
    parser.add_argument(
        "--search-iterations",
        type=int,
        default=24,
        help="RandomizedSearchCV iteration count for XGBoost tuning.",
    )
    parser.add_argument(
        "--cv-folds",
        type=int,
        default=4,
        help="Cross-validation folds for hyperparameter search.",
    )
    parser.add_argument(
        "--min-precision-threshold",
        type=float,
        default=0.45,
        help="Minimum precision while selecting optimal probability threshold.",
    )
    return parser.parse_args()


def normalize_series(df, column):
    series = pd.to_numeric(df[column], errors="coerce")
    return series


def percentile_rank(series):
    return series.rank(pct=True, method="average")


def prepare_news_features(news_df):
    if news_df is None or news_df.empty:
        return pd.DataFrame(columns=["Symbol", "NewsSentimentScore", "NewsUniquePublishers"])

    news_df = news_df.copy()
    news_df["Title"] = news_df["Title"].astype(str).str.lower()

    def title_sentiment(title):
        tokens = set(str(title).replace("-", " ").replace("/", " ").split())
        pos = len(tokens.intersection(POSITIVE_WORDS))
        neg = len(tokens.intersection(NEGATIVE_WORDS))
        return pos - neg

    news_df["TitleSentiment"] = news_df["Title"].apply(title_sentiment)

    grouped = news_df.groupby("Symbol", as_index=False).agg(
        NewsSentimentScore=("TitleSentiment", "mean"),
        NewsUniquePublishers=("Publisher", "nunique"),
    )

    return grouped


def derive_target(df, positive_quantile):
    scoring = df.copy()

    numeric_for_score = [
        "ROEPercent",
        "ProfitMarginPercent",
        "RevenueGrowthPercent",
        "EPS",
        "NetProfitPAT",
        "DebtToEquity",
        "PERatio",
        "DividendYieldPercent",
        "LastPrice",
        "FiftyTwoWeekHigh",
        "FiftyTwoWeekLow",
        "NewsSentimentScore",
    ]

    for col in numeric_for_score:
        scoring[col] = pd.to_numeric(scoring[col], errors="coerce")

    # Small stabilization to avoid division by zero.
    scoring["FiftyTwoWeekHighSafe"] = scoring["FiftyTwoWeekHigh"].replace(0, np.nan)
    scoring["FiftyTwoWeekLowSafe"] = scoring["FiftyTwoWeekLow"].replace(0, np.nan)

    scoring["HeadroomTo52WHigh"] = (
        (scoring["FiftyTwoWeekHighSafe"] - scoring["LastPrice"])
        / scoring["FiftyTwoWeekHighSafe"]
    ).clip(lower=-1, upper=1)

    scoring["DistanceFrom52WLow"] = (
        (scoring["LastPrice"] - scoring["FiftyTwoWeekLowSafe"])
        / scoring["FiftyTwoWeekLowSafe"]
    ).clip(lower=-1, upper=5)

    scoring["PATLog"] = np.sign(scoring["NetProfitPAT"]) * np.log1p(
        np.abs(scoring["NetProfitPAT"])
    )

    score_components = {}
    score_components["roe"] = percentile_rank(scoring["ROEPercent"])
    score_components["margin"] = percentile_rank(scoring["ProfitMarginPercent"])
    score_components["rev_growth"] = percentile_rank(scoring["RevenueGrowthPercent"])
    score_components["eps"] = percentile_rank(scoring["EPS"])
    score_components["pat"] = percentile_rank(scoring["PATLog"])
    score_components["debt_low_better"] = 1 - percentile_rank(scoring["DebtToEquity"])
    score_components["pe_low_better"] = 1 - percentile_rank(scoring["PERatio"])
    score_components["dividend"] = percentile_rank(scoring["DividendYieldPercent"])
    score_components["headroom"] = percentile_rank(scoring["HeadroomTo52WHigh"])
    score_components["news"] = percentile_rank(scoring["NewsSentimentScore"])

    weights = {
        "roe": 0.18,
        "margin": 0.14,
        "rev_growth": 0.14,
        "eps": 0.08,
        "pat": 0.12,
        "debt_low_better": 0.12,
        "pe_low_better": 0.1,
        "dividend": 0.05,
        "headroom": 0.04,
        "news": 0.03,
    }

    investment_score = pd.Series(0.0, index=scoring.index)
    for name, component in score_components.items():
        investment_score += component.fillna(0.5) * weights[name]

    threshold = investment_score.quantile(positive_quantile)
    target = (investment_score >= threshold).astype(int)

    return target, investment_score, float(threshold)


def build_feature_table(fund_df, news_features):
    df = fund_df.copy()
    df = df[df["ScrapeStatus"] == "ok"].copy()
    df = df.drop_duplicates(subset=["Symbol"], keep="first")

    if news_features is not None and not news_features.empty:
        df = df.merge(news_features, on="Symbol", how="left")
    else:
        df["NewsSentimentScore"] = np.nan
        df["NewsUniquePublishers"] = 0

    numeric_cols = [
        "LastPrice",
        "FiftyTwoWeekHigh",
        "FiftyTwoWeekLow",
        "DividendYieldPercent",
        "PERatio",
        "EPS",
        "DebtToEquity",
        "ROEPercent",
        "NetProfitPAT",
        "MarketCap",
        "PriceToBook",
        "BookValue",
        "ProfitMarginPercent",
        "RevenueGrowthPercent",
        "EarningsGrowthPercent",
        "CurrentRatio",
        "QuickRatio",
        "NewsItemsFetched",
        "NewsSentimentScore",
        "NewsUniquePublishers",
    ]

    for col in numeric_cols:
        df[col] = normalize_series(df, col)

    df["PriceTo52WHighRatio"] = df["LastPrice"] / df["FiftyTwoWeekHigh"].replace(0, np.nan)
    df["PriceTo52WLowRatio"] = df["LastPrice"] / df["FiftyTwoWeekLow"].replace(0, np.nan)
    df["UpsideTo52WHighPct"] = (
        (df["FiftyTwoWeekHigh"] - df["LastPrice"]) / df["LastPrice"].replace(0, np.nan)
    ) * 100
    df["RangePositionPct"] = (
        (df["LastPrice"] - df["FiftyTwoWeekLow"])
        / (df["FiftyTwoWeekHigh"] - df["FiftyTwoWeekLow"]).replace(0, np.nan)
    ) * 100
    df["PATLog"] = np.sign(df["NetProfitPAT"]) * np.log1p(np.abs(df["NetProfitPAT"]))

    model_numeric_features = [
        "LastPrice",
        "FiftyTwoWeekHigh",
        "FiftyTwoWeekLow",
        "DividendYieldPercent",
        "PERatio",
        "EPS",
        "DebtToEquity",
        "ROEPercent",
        "NetProfitPAT",
        "MarketCap",
        "PriceToBook",
        "BookValue",
        "ProfitMarginPercent",
        "RevenueGrowthPercent",
        "EarningsGrowthPercent",
        "CurrentRatio",
        "QuickRatio",
        "NewsItemsFetched",
        "NewsSentimentScore",
        "NewsUniquePublishers",
        "PriceTo52WHighRatio",
        "PriceTo52WLowRatio",
        "UpsideTo52WHighPct",
        "RangePositionPct",
        "PATLog",
    ]

    model_categorical_features = ["Sector", "Industry"]

    return df, model_numeric_features, model_categorical_features


def find_best_threshold(y_true, y_prob, min_precision=0.45):
    precision, recall, thresholds = precision_recall_curve(y_true, y_prob)

    if len(thresholds) == 0:
        return 0.5, {"precision": 0.0, "recall": 0.0, "f1": 0.0}

    precision = precision[:-1]
    recall = recall[:-1]
    thresholds = thresholds

    f1 = np.where(
        (precision + recall) > 0, 2 * precision * recall / (precision + recall), 0.0
    )

    eligible = np.where(precision >= min_precision)[0]
    if len(eligible) > 0:
        best_idx = eligible[np.argmax(f1[eligible])]
    else:
        best_idx = int(np.argmax(f1))

    best_threshold = float(np.clip(thresholds[best_idx], 0.05, 0.95))
    best_stats = {
        "precision": float(precision[best_idx]),
        "recall": float(recall[best_idx]),
        "f1": float(f1[best_idx]),
    }
    return best_threshold, best_stats


def train_xgboost(
    df,
    numeric_features,
    categorical_features,
    y,
    test_size,
    random_state,
    search_iterations,
    cv_folds,
    min_precision_threshold,
):
    X = df[numeric_features + categorical_features].copy()

    X_train_full, X_test, y_train_full, y_test = train_test_split(
        X,
        y,
        test_size=test_size,
        random_state=random_state,
        stratify=y,
    )
    X_train, X_val, y_train, y_val = train_test_split(
        X_train_full,
        y_train_full,
        test_size=0.2,
        random_state=random_state,
        stratify=y_train_full,
    )

    numeric_transformer = Pipeline(
        steps=[
            ("imputer", SimpleImputer(strategy="median")),
        ]
    )
    categorical_transformer = Pipeline(
        steps=[
            ("imputer", SimpleImputer(strategy="most_frequent")),
            ("onehot", OneHotEncoder(handle_unknown="ignore")),
        ]
    )

    preprocessor = ColumnTransformer(
        transformers=[
            ("num", numeric_transformer, numeric_features),
            ("cat", categorical_transformer, categorical_features),
        ]
    )

    pos_count = max(1, int(np.sum(y_train)))
    neg_count = max(1, int(len(y_train) - np.sum(y_train)))
    scale_pos_weight = float(neg_count / pos_count)

    model = XGBClassifier(
        random_state=random_state,
        eval_metric="logloss",
        tree_method="hist",
        n_jobs=-1,
        scale_pos_weight=scale_pos_weight,
    )

    pipeline = Pipeline(
        steps=[
            ("preprocess", preprocessor),
            ("model", model),
        ]
    )

    param_distributions = {
        "model__n_estimators": [250, 350, 500, 700],
        "model__max_depth": [3, 4, 5, 6],
        "model__learning_rate": [0.02, 0.03, 0.05, 0.08],
        "model__subsample": [0.7, 0.8, 0.9, 1.0],
        "model__colsample_bytree": [0.65, 0.75, 0.85, 1.0],
        "model__min_child_weight": [1, 2, 4, 6],
        "model__gamma": [0.0, 0.1, 0.2, 0.4],
        "model__reg_lambda": [0.5, 1.0, 2.0, 4.0],
        "model__reg_alpha": [0.0, 0.1, 0.3, 0.6],
    }

    cv = StratifiedKFold(n_splits=cv_folds, shuffle=True, random_state=random_state)
    search = RandomizedSearchCV(
        estimator=pipeline,
        param_distributions=param_distributions,
        n_iter=search_iterations,
        scoring="roc_auc",
        n_jobs=-1,
        cv=cv,
        random_state=random_state,
        verbose=0,
        refit=True,
    )
    search.fit(X_train, y_train)

    best_pipeline = search.best_estimator_

    val_prob = best_pipeline.predict_proba(X_val)[:, 1]
    threshold, threshold_stats = find_best_threshold(
        y_val, val_prob, min_precision=min_precision_threshold
    )

    y_prob = best_pipeline.predict_proba(X_test)[:, 1]
    y_pred = (y_prob >= threshold).astype(int)

    metrics = {
        "accuracy": float(accuracy_score(y_test, y_pred)),
        "precision": float(precision_score(y_test, y_pred, zero_division=0)),
        "recall": float(recall_score(y_test, y_pred, zero_division=0)),
        "f1": float(f1_score(y_test, y_pred, zero_division=0)),
        "roc_auc": float(roc_auc_score(y_test, y_prob)),
        "average_precision": float(average_precision_score(y_test, y_prob)),
        "confusion_matrix": confusion_matrix(y_test, y_pred).tolist(),
        "classification_report": classification_report(
            y_test, y_pred, digits=4, zero_division=0
        ),
        "selected_threshold": float(threshold),
        "validation_threshold_stats": threshold_stats,
        "cv_best_score": float(search.best_score_),
        "cv_best_params": search.best_params_,
        "validation_rows": int(len(X_val)),
        "test_rows": int(len(X_test)),
    }

    return best_pipeline, metrics


def main():
    args = parse_args()

    os.makedirs(args.output_dir, exist_ok=True)

    input_path = args.input
    if not os.path.isabs(input_path):
        input_path = os.path.join(args.output_dir, input_path)
        if not os.path.exists(input_path):
            input_path = args.input

    if not os.path.exists(input_path):
        raise FileNotFoundError(f"Input Excel not found: {args.input}")

    fundamentals = pd.read_excel(input_path, sheet_name="Fundamentals")
    try:
        news = pd.read_excel(input_path, sheet_name="News")
    except Exception:
        news = pd.DataFrame()

    news_features = prepare_news_features(news)
    model_df, num_features, cat_features = build_feature_table(fundamentals, news_features)
    y, investment_score, threshold = derive_target(model_df, args.positive_quantile)
    model_df["InvestmentScore"] = investment_score
    model_df["GoodBuyLabel"] = y

    pipeline, metrics = train_xgboost(
        model_df,
        num_features,
        cat_features,
        y,
        args.test_size,
        args.random_state,
        args.search_iterations,
        args.cv_folds,
        args.min_precision_threshold,
    )

    full_X = model_df[num_features + cat_features]
    probs = pipeline.predict_proba(full_X)[:, 1]
    chosen_threshold = float(metrics.get("selected_threshold", 0.5))
    preds = (probs >= chosen_threshold).astype(int)

    predictions = model_df[
        [
            "Symbol",
            "CompanyName",
            "Sector",
            "Industry",
            "LastPrice",
            "PERatio",
            "EPS",
            "DebtToEquity",
            "ROEPercent",
            "NetProfitPAT",
            "DividendYieldPercent",
            "InvestmentScore",
            "GoodBuyLabel",
        ]
    ].copy()
    predictions["ModelBuyProbability"] = probs
    predictions["ModelPrediction"] = np.where(preds == 1, "GOOD_TO_BUY", "NOT_BUY")
    predictions = predictions.sort_values(
        by=["ModelBuyProbability", "InvestmentScore"], ascending=False
    )

    timestamp = datetime.now(timezone.utc).strftime("%Y%m%d_%H%M%S")
    model_path = os.path.join(args.output_dir, "xgboost_good_buy_model.joblib")
    prediction_csv_path = os.path.join(
        args.output_dir, f"xgboost_good_buy_predictions_{timestamp}.csv"
    )
    prediction_excel_path = os.path.join(
        args.output_dir, f"xgboost_good_buy_predictions_{timestamp}.xlsx"
    )
    report_path = os.path.join(args.output_dir, "xgboost_training_report.txt")
    meta_path = os.path.join(args.output_dir, "xgboost_training_metadata.json")

    joblib.dump(pipeline, model_path)
    predictions.to_csv(prediction_csv_path, index=False)
    predictions.to_excel(prediction_excel_path, index=False)

    with open(report_path, "w", encoding="utf-8") as f:
        f.write("XGBoost Good-Buy Model Training Report\n")
        f.write(f"Generated UTC: {datetime.now(timezone.utc).isoformat()}\n")
        f.write(f"Input file: {os.path.abspath(input_path)}\n")
        f.write(f"Rows used for training: {len(model_df)}\n")
        f.write(f"Positive quantile threshold: {args.positive_quantile}\n")
        f.write(f"Investment score threshold: {threshold:.6f}\n")
        f.write(f"Positive class count: {int(y.sum())}\n")
        f.write(f"Negative class count: {int((1 - y).sum())}\n\n")
        f.write(f"Search iterations: {args.search_iterations}\n")
        f.write(f"CV folds: {args.cv_folds}\n")
        f.write(f"Selected probability threshold: {chosen_threshold:.4f}\n\n")
        f.write("Metrics (test split)\n")
        f.write(json.dumps({k: v for k, v in metrics.items() if k != "classification_report"}, indent=2))
        f.write("\n\nClassification report\n")
        f.write(metrics["classification_report"])

    metadata = {
        "generated_utc": datetime.now(timezone.utc).isoformat(),
        "input_file": os.path.abspath(input_path),
        "rows_used": int(len(model_df)),
        "features_numeric": num_features,
        "features_categorical": cat_features,
        "positive_quantile": args.positive_quantile,
        "investment_score_threshold": threshold,
        "class_counts": {
            "good_buy": int(y.sum()),
            "not_buy": int((1 - y).sum()),
        },
        "selected_probability_threshold": chosen_threshold,
        "search_iterations": args.search_iterations,
        "cv_folds": args.cv_folds,
        "metrics": {k: v for k, v in metrics.items() if k != "classification_report"},
        "output_files": {
            "model": os.path.abspath(model_path),
            "predictions_csv": os.path.abspath(prediction_csv_path),
            "predictions_excel": os.path.abspath(prediction_excel_path),
            "report": os.path.abspath(report_path),
        },
    }

    with open(meta_path, "w", encoding="utf-8") as f:
        json.dump(metadata, f, indent=2)

    print(f"Training rows: {len(model_df)}")
    print(f"Class balance -> good_buy: {int(y.sum())}, not_buy: {int((1 - y).sum())}")
    print(f"Accuracy: {metrics['accuracy']:.4f}")
    print(f"F1: {metrics['f1']:.4f}")
    print(f"ROC AUC: {metrics['roc_auc']:.4f}")
    print(f"Average Precision: {metrics['average_precision']:.4f}")
    print(f"Chosen Threshold: {chosen_threshold:.4f}")
    print(f"Model saved: {model_path}")
    print(f"Predictions CSV: {prediction_csv_path}")
    print(f"Predictions Excel: {prediction_excel_path}")
    print(f"Report: {report_path}")
    print(f"Metadata: {meta_path}")


if __name__ == "__main__":
    main()
