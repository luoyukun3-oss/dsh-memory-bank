' ccs-dsh-bridge.vbs —— 静默启动 CC Switch → DSH 格式转换桥接（不弹黑窗）
' 双击即可运行；也可以放到「启动」文件夹里开机自启。
' 注意：wscript 的 PATH 里没有 node，所以必须写绝对路径。
Set sh = CreateObject("WScript.Shell")
Set fso = CreateObject("Scripting.FileSystemObject")

scriptDir = fso.GetParentFolderName(WScript.ScriptFullName)
jsPath = scriptDir & "\ccs-dsh-bridge.js"
nodeExe = "E:\2\_nodebin\node.exe"

If Not fso.FileExists(nodeExe) Then
  MsgBox "找不到 node.exe：" & nodeExe, 16, "ccs-dsh-bridge"
  WScript.Quit 1
End If
If Not fso.FileExists(jsPath) Then
  MsgBox "找不到脚本：" & jsPath, 16, "ccs-dsh-bridge"
  WScript.Quit 1
End If

' 0 = 隐藏窗口，False = 不等待
sh.Run """" & nodeExe & """ """ & jsPath & """", 0, False
