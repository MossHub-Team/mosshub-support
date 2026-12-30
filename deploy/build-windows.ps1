param(
 [Parameter(Mandatory)][string]$Origin,
 [Parameter(Mandatory)][string]$Output
)
$ErrorActionPreference='Stop'
if ($Origin -notmatch '^https://[a-zA-Z0-9.-]+(:[0-9]+)?$|^http://127\.0\.0\.1:[0-9]+$') {throw 'Use an HTTPS origin without a trailing slash'}
$env:SUPPORT_ORIGIN=$Origin
$root=Split-Path $PSScriptRoot
$out=[IO.Path]::GetFullPath($Output)
if(Test-Path $out){throw 'Choose a fresh output directory'}
New-Item -ItemType Directory $out|Out-Null
function Check-Exit { if ($LASTEXITCODE -ne 0) {throw "Build failed ($LASTEXITCODE)"} }
Push-Location $root
try{
 npm.cmd ci --ignore-scripts --no-audit; Check-Exit
 npm.cmd ci --prefix deploy/runtime --ignore-scripts --no-audit; Check-Exit
 Set-Location network
 go build -trimpath -o "$out/support-host.exe" ./host; Check-Exit
 Set-Location ../desktop
 $env:CARGO_TARGET_DIR=if($env:CARGO_TARGET_DIR){[IO.Path]::GetFullPath($env:CARGO_TARGET_DIR)}else{Join-Path $PWD 'target'}
 foreach($edition in 'customer','staff'){
  $mode=if($edition -eq 'staff'){'support'}else{'customer'}
  & ../node_modules/.bin/vite.cmd build --mode $mode;Check-Exit
  $env:TAURI_CONFIG=@{identifier="org.example.support.$edition"}|ConvertTo-Json -Compress
  cargo build --release --locked;Check-Exit
  $dir=Join-Path $out $edition
  $runtime=Join-Path $dir 'modules/support/desktop'
  New-Item -ItemType Directory -Force $runtime|Out-Null
  Copy-Item "$env:CARGO_TARGET_DIR/release/support-desktop.exe" "$dir/$edition.exe"
  Copy-Item "$out/support-host.exe" $dir
  Copy-Item (Get-Command node.exe).Source "$runtime/node.exe"
  Copy-Item ../crates/desktop-runtime/launcher.mjs,../crates/desktop-runtime/desktop-tools.json $runtime
  Copy-Item ../deploy/runtime/node_modules $runtime -Recurse
  Copy-Item "$runtime/node_modules/@wonderwhy-er/desktop-commander" "$runtime/DesktopCommanderMCP" -Recurse
 }
} finally {Pop-Location}
