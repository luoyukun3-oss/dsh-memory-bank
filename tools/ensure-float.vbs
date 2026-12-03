' 守护悬浮窗的无声启动器（2026-12-02）
'
' 为什么要有它：计划任务直接调 powershell.exe，即使加 -WindowStyle Hidden，
' 控制台窗口仍会**闪一下黑框**（Windows 的已知行为）。用 wscript 以 0 号窗口模式
' 运行，才真正不闪。
'
' 用法：wscript.exe ensure-float.vbs
Dim sh
Set sh = CreateObject("WScript.Shell")
sh.Run "powershell.exe -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File ""E:\2\_dsh_memory\tools\ensure-float.ps1""", 0, False
