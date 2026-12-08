# Build standalone Windows desktop app (PitWall.exe)
$ErrorActionPreference = "Stop"
Write-Host "Building Pit Wall Standalone Desktop App..."

pyinstaller `
  --noconfirm `
  --clean `
  --onefile `
  --windowed `
  --name "PitWall" `
  --icon "desktop\pitwall.ico" `
  --add-data "frontend;frontend" `
  --add-data "desktop\pitwall.ico;desktop" `
  --hidden-import "backend.replay_service" `
  --hidden-import "backend.schedule_service" `
  --hidden-import "backend.signalr_client" `
  --hidden-import "backend.standings_service" `
  --hidden-import "backend.state" `
  --hidden-import "backend.track_map_service" `
  --hidden-import "backend.transcribe_service" `
  --hidden-import "webview.platforms.edgechromium" `
  --hidden-import "clr" `
  --exclude-module "matplotlib" `
  --exclude-module "pandas" `
  --exclude-module "scipy" `
  --exclude-module "sklearn" `
  --exclude-module "yfinance" `
  --exclude-module "pypdf" `
  --exclude-module "docx" `
  --exclude-module "lxml" `
  --exclude-module "torch" `
  --exclude-module "tensorflow" `
  desktop_app.py

if ($LASTEXITCODE -ne 0) {
  throw "PyInstaller failed with exit code $LASTEXITCODE"
}
if (-not (Test-Path "dist\PitWall.exe")) {
  throw "dist\PitWall.exe was not produced"
}
Write-Host "Build complete -> dist\PitWall.exe"
