# 重启 DSH（2026-12-02）
#
# 为什么要延迟：重启会杀掉当前会话所在的宿主进程，正在输出的那条回复就发不出去了。
# 所以由调用方给一个 DelaySec，让脚本先等几秒，回复发完再动手。
#
# 用法：
#   powershell -NoProfile -File restart-dsh.ps1 -DelaySec 10
#
# 为什么用 powershell.exe 而不是 pwsh：本机没装 PowerShell 7（实测 `where pwsh` exit=1）。

param(
    [int]$DelaySec = 10,
    [string]$Exe = 'E:\新建文件夹 (3)\DeepSeek Harness.exe'
)

Start-Sleep -Seconds $DelaySec

$procs = Get-Process -Name 'DeepSeek Harness' -ErrorAction SilentlyContinue
if (-not $procs) {
    Write-Output '没有在跑的 DSH 进程，直接拉起'
} else {
    Write-Output ("杀掉 {0} 个进程: {1}" -f $procs.Count, (($procs | Select-Object -ExpandProperty Id) -join ','))
    $procs | Stop-Process -Force -ErrorAction SilentlyContinue
}

Start-Sleep -Seconds 4
Start-Process -FilePath $Exe
Write-Output '已重新拉起'
