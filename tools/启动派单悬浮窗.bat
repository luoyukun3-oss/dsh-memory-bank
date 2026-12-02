@echo off
rem 派单悬浮窗启动器（2026-12-02）
rem
rem 为什么要有这个文件：
rem   直接双击 .py 会用 python.exe 启动，弹出一个黑控制台；
rem   关掉那个控制台，python 进程就被杀了 ⇒ 悬浮窗跟着消失（实测踩过）。
rem   所以这里转交给 ensure-float.ps1：它用 pythonw.exe（无控制台）启动，
rem   而且**幂等** —— 已经在跑就不会重复拉起第二个窗口。
rem
rem 用法：双击本文件即可；想关掉悬浮窗，右键它 → 退出（5 分钟内会被守护任务重新拉起，
rem       真要停掉得先停计划任务「派单悬浮窗守护」）。

start "" powershell.exe -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File "E:\2\_dsh_memory\tools\ensure-float.ps1"
exit
