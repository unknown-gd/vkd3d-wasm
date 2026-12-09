@echo off

cd /d "%~dp0"
echo Running the Direct3D 9 shader tests, this takes a few seconds...

powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0test.ps1" > "%~dp0results.txt" 2>&1
type "%~dp0results.txt"

echo.
echo Done. Please send the file results.txt ( in this folder ) back.

pause
