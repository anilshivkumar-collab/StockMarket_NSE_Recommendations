param(
  [int]$Port = 3000,
  [int]$Concurrency = 4,
  [int]$NewsCount = 3,
  [ValidateSet("fast", "full")]
  [string]$LstmMode = "fast",
  [switch]$TrainBothLstmModes,
  [switch]$OpenAllPages,
  [switch]$AuditNpmDuringInstall
)

$ErrorActionPreference = "Stop"

$ProjectRoot = Split-Path -Parent $MyInvocation.MyCommand.Path
Set-Location $ProjectRoot

function Write-Step {
  param([string]$Message)
  Write-Host ""
  Write-Host "[STEP] $Message" -ForegroundColor Cyan
}

function Require-Command {
  param([string]$Name)
  if (-not (Get-Command $Name -ErrorAction SilentlyContinue)) {
    throw "Required command '$Name' was not found in PATH."
  }
}

function Run-Checked {
  param(
    [string]$FilePath,
    [string[]]$Arguments
  )

  $argDisplay = ($Arguments -join " ")
  Write-Host "[RUN] $FilePath $argDisplay" -ForegroundColor DarkGray
  & $FilePath @Arguments
  if ($LASTEXITCODE -ne 0) {
    throw "Command failed: $FilePath $argDisplay"
  }
}

function Test-PythonModule {
  param([string]$ModuleName)

  & python -c "import importlib.util,sys; sys.exit(0 if importlib.util.find_spec('$ModuleName') else 1)" | Out-Null
  return ($LASTEXITCODE -eq 0)
}

function Ensure-PythonDependencies {
  param([string]$RequirementsPath)

  if (-not (Test-Path $RequirementsPath)) {
    throw "Python requirements file not found: $RequirementsPath"
  }

  $requiredModules = @("joblib", "numpy", "pandas", "sklearn", "xgboost", "openpyxl")
  $missingModules = @()

  foreach ($moduleName in $requiredModules) {
    if (-not (Test-PythonModule -ModuleName $moduleName)) {
      $missingModules += $moduleName
    }
  }

  if ($missingModules.Count -eq 0) {
    Write-Host "[INFO] Python ML dependencies are already installed." -ForegroundColor Yellow
    return
  }

  Write-Host "[INFO] Missing Python modules detected: $($missingModules -join ', ')." -ForegroundColor Yellow
  & python -m pip --version | Out-Null
  if ($LASTEXITCODE -ne 0) {
    Write-Host "[INFO] pip is not available for this Python. Bootstrapping with ensurepip." -ForegroundColor Yellow
    Run-Checked "python" @("-m", "ensurepip", "--upgrade")
  }

  Write-Host "[INFO] Installing Python requirements from: $RequirementsPath" -ForegroundColor Yellow
  Run-Checked "python" @("-m", "pip", "install", "--disable-pip-version-check", "--upgrade", "pip")
  Run-Checked "python" @("-m", "pip", "install", "--disable-pip-version-check", "--no-cache-dir", "-r", $RequirementsPath)

  $stillMissing = @()
  foreach ($moduleName in $requiredModules) {
    if (-not (Test-PythonModule -ModuleName $moduleName)) {
      $stillMissing += $moduleName
    }
  }

  if ($stillMissing.Count -gt 0) {
    throw "Python dependency installation did not provide required modules: $($stillMissing -join ', ')."
  }

  Write-Host "[INFO] Python ML dependencies installed successfully." -ForegroundColor Yellow
}

function Get-LatestFundamentalFile {
  $latest = Get-ChildItem -Path $ProjectRoot -Filter "NSE_Fundamentals_News_*.xlsx" |
    Sort-Object LastWriteTime -Descending |
    Select-Object -First 1

  if (-not $latest) {
    throw "Could not find NSE_Fundamentals_News_*.xlsx after scrape."
  }

  return $latest
}

function Wait-For-Server {
  param(
    [int]$WaitSeconds = 120,
    [string]$Url = "http://localhost:3000/health"
  )

  $deadline = (Get-Date).AddSeconds($WaitSeconds)
  while ((Get-Date) -lt $deadline) {
    try {
      $response = Invoke-RestMethod -Uri $Url -Method Get -TimeoutSec 5
      if ($response.ok -eq $true) {
        return $true
      }
    } catch {
      Start-Sleep -Milliseconds 800
    }
  }

  return $false
}

function Get-ProcessIdListeningOnPort {
  param([int]$TargetPort)

  try {
    $conn = Get-NetTCPConnection -LocalPort $TargetPort -State Listen -ErrorAction Stop |
      Select-Object -First 1
    if ($conn -and $conn.OwningProcess) {
      return [int]$conn.OwningProcess
    }
  } catch {
    # Fallback below for environments without Get-NetTCPConnection support.
  }

  $netstatOutput = netstat -ano | Select-String -Pattern "LISTENING"
  foreach ($line in $netstatOutput) {
    $parts = ($line.ToString() -replace "\s+", " ").Trim().Split(" ")
    if ($parts.Length -lt 5) {
      continue
    }

    $localAddress = $parts[1]
    $pidPart = $parts[4]
    if ($localAddress -match ":(\d+)$") {
      $linePort = [int]$matches[1]
      if ($linePort -eq $TargetPort) {
        return [int]$pidPart
      }
    }
  }

  return $null
}

Write-Step "Validating environment"
Require-Command "node"
Require-Command "npm"
Require-Command "python"

Write-Step "Ensuring Python ML dependencies"
$requirementsPath = Join-Path $ProjectRoot "requirements.txt"
Ensure-PythonDependencies -RequirementsPath $requirementsPath

Write-Step "Installing/updating npm dependencies"
$npmInstallArgs = @("install", "--fund=false")
if (-not $AuditNpmDuringInstall) {
  $npmInstallArgs += "--no-audit"
}
Run-Checked "npm" $npmInstallArgs
if (-not $AuditNpmDuringInstall) {
  Write-Host "[INFO] npm audit is skipped during startup to avoid non-blocking vulnerability noise. Run 'npm audit' manually when needed." -ForegroundColor Yellow
}

Write-Step "Updating latest NSE daily stock export"
Run-Checked "node" @("export_nse_daily.js", "--overwrite", "--output-dir=$ProjectRoot")

Write-Step "Scraping latest fundamentals + news (this can take several minutes)"
Run-Checked "node" @(
  "scrape_nse_fundamentals_news.js",
  "--overwrite",
  "--output-dir=$ProjectRoot",
  "--concurrency=$Concurrency",
  "--news-count=$NewsCount"
)

$latestFundamental = Get-LatestFundamentalFile
Write-Host "[INFO] Latest fundamental file: $($latestFundamental.Name)" -ForegroundColor Yellow

Write-Step "Retraining XGBoost model + refreshing recommendation output"
Run-Checked "python" @(
  "train_xgboost_good_buy.py",
  "--input",
  $latestFundamental.Name,
  "--output-dir",
  $ProjectRoot
)

Write-Step "Training advanced LSTM recommendations ($LstmMode mode)"
if ($TrainBothLstmModes) {
  Write-Host "[INFO] Training both LSTM modes: fast and full." -ForegroundColor Yellow
  foreach ($mode in @("fast", "full")) {
    Run-Checked "node" @(
      "train_lstm_advanced_recommendations.js",
      "--output-dir",
      $ProjectRoot,
      "--mode",
      $mode,
      "--save-latest",
      "true"
    )
  }
} else {
  Run-Checked "node" @(
    "train_lstm_advanced_recommendations.js",
    "--output-dir",
    $ProjectRoot,
    "--mode",
    $LstmMode,
    "--save-latest",
    "true"
  )
}

Write-Step "Starting npm server on port $Port"
$existingPid = Get-ProcessIdListeningOnPort -TargetPort $Port
if ($existingPid) {
  Write-Host "[INFO] Port $Port is already in use by PID $existingPid. Stopping it first." -ForegroundColor Yellow
  Stop-Process -Id $existingPid -Force
  Start-Sleep -Milliseconds 700
}

$serverProcess = Start-Process -FilePath "cmd.exe" `
  -ArgumentList @("/c", "set PORT=$Port&& npm start") `
  -WorkingDirectory $ProjectRoot `
  -PassThru

if (-not $serverProcess -or $serverProcess.HasExited) {
  throw "Failed to start npm server."
}

$healthUrl = "http://localhost:$Port/health"
$websiteUrl = "http://localhost:$Port"

Write-Step "Waiting for server health check"
if (-not (Wait-For-Server -WaitSeconds 120 -Url $healthUrl)) {
  throw "Server did not become healthy at $healthUrl within timeout."
}

try {
  $modesToWarm = if ($TrainBothLstmModes) { @("fast", "full") } else { @($LstmMode) }
  foreach ($mode in $modesToWarm) {
    $advancedUrl = "http://localhost:$Port/api/recommendations/advanced?mode=$mode"
    Invoke-RestMethod -Uri $advancedUrl -Method Get -TimeoutSec 20 | Out-Null
    Write-Host "[INFO] Advanced recommendation endpoint is reachable for mode=$mode." -ForegroundColor Yellow
  }
} catch {
  Write-Host "[WARN] Advanced recommendation endpoint check failed: $($_.Exception.Message)" -ForegroundColor Yellow
}

try {
  $simulatorStateUrl = "http://localhost:$Port/api/simulator/state"
  $simulatorRefreshUrl = "http://localhost:$Port/api/simulator/refresh-live"

  $simulatorState = Invoke-RestMethod -Uri $simulatorStateUrl -Method Get -TimeoutSec 20
  $holdingsCount = 0
  if (
    $simulatorState -and
    $simulatorState.account -and
    $null -ne $simulatorState.account.holdingsCount
  ) {
    $holdingsCount = [int]$simulatorState.account.holdingsCount
  }

  $refreshResult = Invoke-RestMethod -Uri $simulatorRefreshUrl -Method Post -TimeoutSec 40
  $updatedCount = if ($refreshResult.refreshedSymbols) { $refreshResult.refreshedSymbols.Count } else { 0 }
  $failedCount = if ($refreshResult.failedSymbols) { $refreshResult.failedSymbols.Count } else { 0 }

  if ($failedCount -gt 0) {
    $firstFailure = $refreshResult.failedSymbols[0]
    $firstSymbol = if ($firstFailure -and $firstFailure.symbol) { $firstFailure.symbol } else { "UNKNOWN" }
    $firstError = if ($firstFailure -and $firstFailure.error) { $firstFailure.error } else { "Unknown error" }
    Write-Host "[WARN] Simulator live refresh completed with failures: $updatedCount updated, $failedCount failed (first: $firstSymbol - $firstError)." -ForegroundColor Yellow
  } elseif ($holdingsCount -gt 0 -or $updatedCount -gt 0) {
    Write-Host "[INFO] Simulator live refresh succeeded: $updatedCount updated, $failedCount failed." -ForegroundColor Yellow
  } else {
    Write-Host "[INFO] Simulator has no holdings yet; live refresh warm-up skipped." -ForegroundColor Yellow
  }
} catch {
  Write-Host "[WARN] Simulator endpoint check failed: $($_.Exception.Message)" -ForegroundColor Yellow
}

Write-Step "Opening website"
Start-Process $websiteUrl | Out-Null
if ($OpenAllPages) {
  Start-Process "$websiteUrl/recommendations.html" | Out-Null
  Start-Process "$websiteUrl/simulator.html" | Out-Null
}

Write-Host ""
Write-Host "[DONE] Website opened at $websiteUrl" -ForegroundColor Green
Write-Host "[INFO] Server PID: $($serverProcess.Id)"
Write-Host "[INFO] To stop server: Stop-Process -Id $($serverProcess.Id)"
