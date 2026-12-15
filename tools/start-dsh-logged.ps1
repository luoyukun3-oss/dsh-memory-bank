# start-dsh-logged.ps1
# Launch DeepSeek Harness with main-process / host logs persisted to disk.
#
# Why: DSH Desktop writes no always-on main-process log. Its host child stdout is
# piped to process.stdout (main.js), and forwardWebRequest() failures in the
# dsh-app:// protocol handler are not written anywhere. Without this launcher,
# the only artifacts are crash-*.log (fatal paths only) and harness.log (stale).
#
# Usage:  powershell -NoProfile -File E:\2\_dsh_memory\tools\start-dsh-logged.ps1
# Quit DSH first; a second instance would hit the single-instance lock and exit.
param(
    [string]$Exe = 'E:\新建文件夹 (3)\DeepSeek Harness.exe',
    [string]$LogDir = 'E:\2\_dsh_memory\logs\dsh-main',
    [int]$WaitSec = 3,
    [int]$KeepDays = 7
)
$ErrorActionPreference = 'Stop'
if (-not (Test-Path -LiteralPath $Exe)) { throw "DeepSeek Harness exe not found: $Exe" }
$running = @(Get-Process -Name 'DeepSeek Harness' -ErrorAction SilentlyContinue)
if ($running.Count -gt 0) {
    Write-Output ("DSH is already running ({0} processes). Quit it first, otherwise the new instance would just exit." -f $running.Count)
    exit 2
}
New-Item -ItemType Directory -Force -Path $LogDir | Out-Null
Get-ChildItem -LiteralPath $LogDir -File -ErrorAction SilentlyContinue |
    Where-Object { $_.LastWriteTime -lt (Get-Date).AddDays(-$KeepDays) } |
    Remove-Item -Force -ErrorAction SilentlyContinue
$stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
$out = Join-Path $LogDir ("main-{0}.out.log" -f $stamp)
$err = Join-Path $LogDir ("main-{0}.err.log" -f $stamp)
$chromium = Join-Path $LogDir ("chromium-{0}.log" -f $stamp)
$env:ELECTRON_ENABLE_LOGGING = '1'
$env:ELECTRON_LOG_FILE = $chromium
$arguments = @('--enable-logging=file', ("--log-file=`"{0}`"" -f $chromium))
$wd = Split-Path -LiteralPath $Exe -Parent
$proc = Start-Process -FilePath $Exe -WorkingDirectory $wd -ArgumentList $arguments -RedirectStandardOutput $out -RedirectStandardError $err -PassThru
Start-Sleep -Seconds $WaitSec
if ($proc.HasExited) {
    Write-Output ("DSH exited early, code={0}; see {1}" -f $proc.ExitCode, $err)
    exit 3
}
Write-Output ("started pid={0}" -f $proc.Id)
foreach ($path in @($out, $err, $chromium)) {
    if (Test-Path -LiteralPath $path) {
        Write-Output ("  {0,10} bytes  {1}" -f (Get-Item -LiteralPath $path).Length, $path)
    } else {
        Write-Output ("  MISSING            {0}" -f $path)
    }
}
