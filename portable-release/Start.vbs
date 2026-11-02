Option Explicit
Dim shell, fso, root, bun, script, command, result, cache, env
Set shell = CreateObject("WScript.Shell")
Set fso = CreateObject("Scripting.FileSystemObject")
root = fso.GetParentFolderName(WScript.ScriptFullName)
cache = fso.BuildPath(root, "cache")
If Not fso.FolderExists(cache) Then fso.CreateFolder cache
If Not fso.FolderExists(fso.BuildPath(cache, "bootstrap-temp")) Then fso.CreateFolder fso.BuildPath(cache, "bootstrap-temp")
Set env = shell.Environment("Process")
env("TEMP") = fso.BuildPath(cache, "bootstrap-temp")
env("TMP") = env("TEMP")
env("BUN_RUNTIME_TRANSPILER_CACHE_PATH") = fso.BuildPath(cache, "bun-bootstrap")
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
