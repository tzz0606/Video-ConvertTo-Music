@echo off
cd /d "%~dp0"
echo ========================================
echo   视频抓取下载器 - 启动脚本
echo ========================================
echo.

set NODE=
where node >nul 2>&1 && set NODE=node
if not defined NODE if exist "c:\cursor\resources\app\resources\helpers\node.exe" (
  set NODE=c:\cursor\resources\app\resources\helpers\node.exe
)

if defined NODE (
  echo 启动服务: http://127.0.0.1:8765
  echo 按 Ctrl+C 停止
  echo.
  "%NODE%" server.js
  goto end
)

echo 错误: 未找到 Node.js
echo 请安装 Node.js: https://nodejs.org
pause

:end
