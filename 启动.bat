@echo off
title 直播源归集 - 全栈版
cd /d "%~dp0"
if not defined PORT if exist "data\port.txt" set /p PORT=<data\port.txt
if not defined PORT set "PORT=8787"

set "NODE_EXE="
for %%i in (node.exe) do if not "%%~$PATH:i"=="" set "NODE_EXE=%%~$PATH:i"
if not defined NODE_EXE if exist "C:\Users\Administrator\.workbuddy\binaries\node\versions\22.23.4-6\node.exe" set "NODE_EXE=C:\Users\Administrator\.workbuddy\binaries\node\versions\22.23.4-6\node.exe"
if not defined NODE_EXE (
  echo.
  echo 未找到 Node.js。请先安装 Node.js 22.5 或更高版本，然后重新双击本文件。
  echo 官网下载：https://nodejs.org/
  echo.
  pause
  exit /b 1
)

echo.
echo ============================================
echo   直播源归集 - 全栈版
echo ============================================
echo.
echo 正在启动服务，首次启动需要联网抓取直播源，请稍候...
echo 启动后浏览器访问：http://127.0.0.1:%PORT%
echo.
echo 关闭这个窗口就等于停止服务。
echo ============================================
echo.

start "" /b powershell -NoProfile -Command "Start-Sleep -Seconds 6; Start-Process 'http://127.0.0.1:%PORT%'"

chcp 65001 >nul
"%NODE_EXE%" --experimental-sqlite server/index.js
chcp 936 >nul

echo.
echo 服务已停止。
pause
