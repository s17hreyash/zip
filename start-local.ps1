# One-command local startup for .ZIP (Windows PowerShell)
# Never prints .env or any secret values.
$ErrorActionPreference = "Stop"

Write-Host "=== .ZIP Local Startup ===" -ForegroundColor Cyan

if (-not (Test-Path ".env")) {
  Write-Host "ERROR: .env file not found." -ForegroundColor Red
  Write-Host "Copy .env.example to .env and fill in your local PostgreSQL password first."
  exit 1
}

if (-not (Test-Path "node_modules")) {
  Write-Host "Installing packages..." -ForegroundColor Yellow
  npm install
}

# Quick TCP check for PostgreSQL on 127.0.0.1:5432
$pgReady = $false
try {
  $tcp = New-Object System.Net.Sockets.TcpClient
  $iar = $tcp.BeginConnect("127.0.0.1", 5432, $null, $null)
  if ($iar.AsyncWaitHandle.WaitOne(1500, $false) -and $tcp.Connected) {
    $pgReady = $true
  }
  $tcp.Close()
} catch {
  $pgReady = $false
}

if (-not $pgReady) {
  Write-Host "WARNING: PostgreSQL does not appear to be running on 127.0.0.1:5432." -ForegroundColor Yellow
  Write-Host "Please start the PostgreSQL 16 service in Windows Services and try again."
  exit 1
}

Write-Host ""
Write-Host "Open these pages once the server starts:" -ForegroundColor Green
Write-Host "  Home / Links:  http://127.0.0.1:3000/test"
Write-Host "  Customer App:  http://127.0.0.1:3000/test/customer"
Write-Host "  Kitchen Queue: http://127.0.0.1:3000/test/kitchen"
Write-Host "  Counter & Bills: http://127.0.0.1:3000/test/counter"
Write-Host ""
Write-Host "Press Ctrl+C to stop the server." -ForegroundColor Gray
Write-Host ""

npm run dev
