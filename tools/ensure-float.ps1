# 确保派单悬浮窗在跑（2026-12-02）
#
# 幂等：已经在跑就什么都不做，不在跑才拉起。
#
# 为什么需要它：
#   启动文件夹只在**登录**时触发，DSH 重启 / 悬浮窗被误关 都不会自动回来
#   （实测 2026-12-02：17:15 起来，17:17 重启 DSH 后就没了，日志停在「进入 mainloop」）。
#   所以这里做成可反复调用的守护脚本，由计划任务每 5 分钟跑一次。

$script = 'E:\2\_dsh_memory\tools\dispatch-float.py'
$pythonw = 'E:\develop\Python\pythonw.exe'
if (-not (Test-Path $pythonw)) { $pythonw = 'E:\develop\Python\python.exe' }

# 用 CommandLine 匹配，避免把别的 pythonw 进程误判成悬浮窗
$running = Get-CimInstance Win32_Process -Filter "Name='pythonw.exe' OR Name='python.exe'" -ErrorAction SilentlyContinue |
    Where-Object { $_.CommandLine -like '*dispatch-float.py*' }

if ($running) {
    Write-Output ("已在运行: PID " + (($running | Select-Object -ExpandProperty ProcessId) -join ','))
    exit 0
}

Start-Process -FilePath $pythonw -ArgumentList $script
Write-Output '已拉起悬浮窗'
