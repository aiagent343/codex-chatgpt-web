@echo off
"%~dp0app\resources\runtime\runtime\bun.exe" "%~dp0portable.cjs" --check
if errorlevel 1 echo Package validation failed. Extract the full download again.
pause
