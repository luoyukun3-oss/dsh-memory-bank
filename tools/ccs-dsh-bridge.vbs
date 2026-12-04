' ccs-dsh-bridge.vbs - silently start the CC Switch -> DSH format bridge
' Double-click to run, or put a shortcut in the Startup folder.
' NOTE: wscript has no node in PATH, so use an absolute path.
' NOTE: keep this file ASCII-only. VBScript reads .vbs as ANSI, so UTF-8
'       Chinese comments break parsing ("object required: 'sh'").

Set sh = CreateObject("WScript.Shell")
Set fso = CreateObject("Scripting.FileSystemObject")

scriptDir = fso.GetParentFolderName(WScript.ScriptFullName)
jsPath = scriptDir & "\ccs-dsh-bridge.js"
nodeExe = "E:\2\_nodebin\node.exe"

If Not fso.FileExists(nodeExe) Then
  MsgBox "node.exe not found: " & nodeExe, 16, "ccs-dsh-bridge"
  WScript.Quit 1
End If
If Not fso.FileExists(jsPath) Then
  MsgBox "script not found: " & jsPath, 16, "ccs-dsh-bridge"
  WScript.Quit 1
End If

' 0 = hidden window, False = do not wait
sh.Run """" & nodeExe & """ """ & jsPath & """", 0, False
