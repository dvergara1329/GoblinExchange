@echo off
setlocal EnableExtensions

where node >nul 2>nul
if errorlevel 1 (
    echo [ERROR] No se encontro Node.js en el sistema.
    exit /b 1
)

if "%~1"=="" (
    node "%~dp0tools\check-item.js" --help
    exit /b 0
)

node "%~dp0tools\check-item.js" %*
exit /b %ERRORLEVEL%
