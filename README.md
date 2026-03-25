# NSE Stock Prices Website

Simple Node.js website that shows all NSE equity stock prices from the latest available NSE bhavcopy (official archive).

## Run

1. Install dependencies:
   npm install
2. Install Python dependencies for XGBoost training:
   python -m pip install -r requirements.txt
3. Start server:
   npm start
4. Open:
   http://localhost:3000
5. Use top nav:
   - `Stocks` for live NSE table
   - `Recommendations` for XGBoost buy recommendations
   - `Simulator` for virtual trading with fake INR balance and portfolio P/L
6. One-click launcher (updates data, retrains model, starts server, opens site):
   `powershell -ExecutionPolicy Bypass -File .\start_website.ps1`
   Optional flags: `-Port 3000 -Concurrency 4 -NewsCount 3 -LstmMode fast|full -TrainBothLstmModes -OpenAllPages -AuditNpmDuringInstall`

## Notes

- Data is fetched from NSE archives and cached for 60 seconds on the server.
- `start_website.ps1` skips `npm audit` during install by default so non-blocking vulnerability warnings do not interrupt startup logs. Use `-AuditNpmDuringInstall` to enable audit output.
- `start_website.ps1` auto-installs missing Python ML dependencies from `requirements.txt` before retraining XGBoost.
- The backend automatically finds the latest available trading-day bhavcopy file.
- A daily Excel export is written in the project folder as `NSE_Stocks_YYYY-MM-DD.xlsx`.
- Fundamentals/news scrape script:
  `npm run scrape:fundamentals -- --output-dir="C:\Anil\Dev\Stock_Project" --concurrency=4 --news-count=3 --overwrite`
  Output file: `NSE_Fundamentals_News_YYYY-MM-DD.xlsx` with sheets `Fundamentals`, `News`, and `Meta`.
- XGBoost training script:
  `python train_xgboost_good_buy.py --input "NSE_Fundamentals_News_2026-02-10.xlsx" --output-dir "C:\Anil\Dev\Stock_Project"`
  Optional tuning flags: `--search-iterations 24 --cv-folds 4 --min-precision-threshold 0.45`
  Improvements: stratified CV hyperparameter search, class-imbalance handling, and validation-based probability thresholding.
  Outputs: `xgboost_good_buy_model.joblib`, predictions CSV/XLSX, report, metadata JSON.
- Advanced Recommendation supports two LSTM modes:
  - `fast` mode (default): optimized for quick refresh.
  - `full` mode: deeper training (more epochs/capacity) for higher quality.
- API:
  - `/api/recommendations/advanced?mode=fast`
  - `/api/recommendations/advanced?mode=full&force=1`
- Standalone LSTM trainer script:
  - `node train_lstm_advanced_recommendations.js --mode full --output-dir "C:\Anil\Dev\Stock_Project"`
  - Optional input file: `--input xgboost_good_buy_predictions_YYYYMMDD_HHMMSS.csv`
  - Writes:
    - timestamped JSON: `advanced_lstm_recommendations_<mode>_<timestamp>.json`
    - mode latest JSON: `advanced_lstm_recommendations_latest_fast.json` / `advanced_lstm_recommendations_latest_full.json`
    - legacy latest JSON: `advanced_lstm_recommendations_latest.json`
- Simulator state is saved in `simulator_state.json` (or path from `SIMULATOR_STATE_FILE` env var).
- Table supports search, sort by column, and auto-refresh every 60 seconds.
- Endpoint: `/api/stocks`
- Endpoints: `/api/recommendations`, `/api/recommendations/advanced`, `/api/simulator/state`, `/api/simulator/deposit`, `/api/simulator/buy`, `/api/simulator/sell`
