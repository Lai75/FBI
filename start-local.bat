@echo off
chcp 65001 >nul
cd /d "%~dp0"
if exist "%~dp0..\.tools\node-v20.18.1-win-x64\node.exe" (
  set "PATH=%~dp0..\.tools\node-v20.18.1-win-x64;%PATH%"
)
echo 正在启动 FBI 档案库 (http://127.0.0.1:3000) ...
start "" "http://127.0.0.1:3000"
node server.js
pause
