# Builds Pipkin for Windows (x64) and packages a zip and, with Inno Setup, an installer.
# Run from the repository root or from inside windows\:
#   powershell -ExecutionPolicy Bypass -File windows\build-windows.ps1

$ErrorActionPreference = "Stop"

$scriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$repoRoot = Split-Path -Parent $scriptDir
$outDir = Join-Path $scriptDir "dist\Pipkin"
$zipPath = Join-Path $scriptDir "dist\Pipkin-windows-x64.zip"
$setupPath = Join-Path $scriptDir "dist\Pipkin-windows-x64-setup.exe"

Write-Host "Building self-contained Pipkin Windows shell (.NET 8 + WebView2)..."
if (Test-Path $outDir) { Remove-Item -Recurse -Force $outDir }
if (Test-Path $zipPath) { Remove-Item -Force $zipPath }
if (Test-Path $setupPath) { Remove-Item -Force $setupPath }

dotnet publish (Join-Path $scriptDir "PipkinWindows.csproj") `
    -c Release `
    -r win-x64 `
    --self-contained true `
    -o $outDir

Write-Host "Bundling Python backend and web UI..."
foreach ($file in @("server.py", "agent.py", "artifacts.py", "platform_os.py", "skills.py", "scheduler.py", "quickask.py", "updater.py", "github_connector.py", "github_workflows.py", "drive_connector.py", "speech.py", "natural_voice.py")) {
    Copy-Item (Join-Path $repoRoot $file) -Destination $outDir -Force
}
Copy-Item (Join-Path $repoRoot "dist") -Destination (Join-Path $outDir "dist") -Recurse -Force

# Pipkin's own Google sign-in client (CI writes it from a repository secret; never committed).
$googleClient = Join-Path $scriptDir "google-client.json"
if (Test-Path $googleClient) {
    Copy-Item $googleClient -Destination $outDir -Force
} else {
    Write-Warning "windows\google-client.json not found: Google sign-in will offer only the Advanced own-client path."
}

# The natural voice helper for conversation mode (built by CI from pinned sherpa-onnx source).
$tts = Join-Path $scriptDir "tts"
if (Test-Path (Join-Path $tts "pipkin-tts.exe")) {
    foreach ($file in @("pipkin-tts.exe", "sherpa-onnx-c-api.dll", "onnxruntime.dll")) { Copy-Item (Join-Path $tts $file) -Destination $outDir -Force }
    New-Item -ItemType Directory -Force (Join-Path $outDir "licenses") | Out-Null
    Get-ChildItem $tts -Filter "*-LICENSE.txt" | ForEach-Object { Copy-Item $_.FullName (Join-Path $outDir "licenses") -Force }
} else {
    Write-Warning "windows\tts\pipkin-tts.exe not found: conversation mode will use system voices."
}

# The speech engine for dictation (built by CI from pinned whisper.cpp source).
$engine = Join-Path $scriptDir "whisper-cli.exe"
if (Test-Path $engine) {
    Copy-Item $engine -Destination $outDir -Force
    Copy-Item (Join-Path $scriptDir "whisper.cpp-LICENSE.txt") -Destination $outDir -Force
} else {
    Write-Warning "windows\whisper-cli.exe not found: this package will not include dictation."
}

Write-Host "Creating $zipPath..."
Compress-Archive -Path $outDir -DestinationPath $zipPath -Force
Write-Host "Done! Output: $zipPath"

$iscc = (Get-Command iscc -CommandType Application -ErrorAction SilentlyContinue).Path
if (-not $iscc -and ${env:ProgramFiles(x86)}) {
    $innoCompiler = Join-Path ${env:ProgramFiles(x86)} "Inno Setup 6\ISCC.exe"
    if (Test-Path -LiteralPath $innoCompiler -PathType Leaf) {
        $iscc = $innoCompiler
    }
}
if (-not $iscc) {
    if ($env:GITHUB_ACTIONS -eq 'true') {
        throw "Inno Setup (ISCC.exe) is required to build the Windows installer in GitHub Actions."
    }
    Write-Warning "Inno Setup (ISCC.exe) was not found. Skipping the Windows installer."
    return
}

$serverSource = Get-Content -LiteralPath (Join-Path $repoRoot "server.py") -Raw
$versionMatch = [regex]::Match($serverSource, '(?m)^APP_VERSION\s*=\s*"([0-9]+\.[0-9]+\.[0-9]+)"')
if (-not $versionMatch.Success) {
    throw "Could not read an X.Y.Z APP_VERSION from server.py."
}
$appVersion = $versionMatch.Groups[1].Value
$setupOutDir = Split-Path -Parent $setupPath

Write-Host "Creating $setupPath..."
& $iscc "/DAppVersion=$appVersion" "/DSourceDir=$outDir" "/DOutputDir=$setupOutDir" (Join-Path $scriptDir "installer.iss")
if ($LASTEXITCODE -ne 0) { throw "Inno Setup failed with exit code $LASTEXITCODE." }
if (-not (Test-Path -LiteralPath $setupPath -PathType Leaf)) { throw "Inno Setup did not produce $setupPath." }
Write-Host "Done! Output: $setupPath"
