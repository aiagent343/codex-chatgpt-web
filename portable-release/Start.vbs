Option Explicit
Dim shell, fso, root, bun, script, command, result
Set shell = CreateObject("WScript.Shell")
Set fso = CreateObject("Scripting.FileSystemObject")
root = fso.GetParentFolderName(WScript.ScriptFullName)
bun = fso.BuildPath(root, "app\resources\runtime\runtime\bun.exe")
script = fso.BuildPath(root, "portable.cjs")
If Not fso.FileExists(bun) Or Not fso.FileExists(script) Then
  MsgBox "Extract the complete ZIP first. Bundled runtime is missing.", 16, "ZhiLuoPan AI"
  WScript.Quit 1
End If
command = Chr(34) & bun & Chr(34) & " " & Chr(34) & script & Chr(34)
result = shell.Run(command, 0, True)
If result <> 0 Then MsgBox "Startup check failed. Run Check.cmd and read README.txt. No existing login was removed.", 16, "ZhiLuoPan AI"
WScript.Quit result
