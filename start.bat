@echo off
setlocal EnableExtensions
cd /d "%~dp0"

echo ========================================================
echo   Undermine Exchange Local - Region Americas (US)
echo ========================================================
echo.

where node >nul 2>nul
if errorlevel 1 (
    echo [ERROR] No se encontro Node.js en el sistema.
    echo Descarga e instala Node.js LTS desde: https://nodejs.org/
    echo Luego cierra esta ventana y vuelve a ejecutar start.bat.
    echo.
    pause
    exit /b 1
)

for /f "tokens=*" %%V in ('node -v') do set "NODE_VER=%%V"
echo [OK] Node.js detectado: %NODE_VER%

if not exist "%~dp0frontend\json\mainline\items.unbound.json" goto :missing_data
if not exist "%~dp0backend\game\mainline\items.all.json" goto :missing_data
echo [OK] Datos de Retail (mainline) presentes.

if exist "%~dp0frontend\json\forever\items.unbound.json" (
    if exist "%~dp0backend\game\forever\items.all.json" (
        echo [OK] Datos de WoW Forever (forever) presentes.
    ) else (
        echo [AVISO] Falta backend\game\forever\items.all.json ^(Retail funciona igual; revisa README.md para WoW Forever^).
    )
) else (
    echo [AVISO] Datos de WoW Forever no encontrados ^(Retail funciona igual; revisa README.md si quieres activar WoW Forever^).
)

set "CRED_FILE=%~dp0credentials"
set "BATTLE_NET_KEY="
set "BATTLE_NET_SECRET="

if exist "%CRED_FILE%" (
    for /f "usebackq eol=# tokens=1,* delims==" %%A in ("%CRED_FILE%") do (
        if /I "%%~A"=="BATTLE_NET_KEY" set "BATTLE_NET_KEY=%%~B"
        if /I "%%~A"=="BATTLE_NET_SECRET" set "BATTLE_NET_SECRET=%%~B"
    )
)

if "%BATTLE_NET_KEY%"=="" goto :ask_creds
if "%BATTLE_NET_SECRET%"=="" goto :ask_creds
goto :creds_ok

:ask_creds
echo.
echo Se necesitan credenciales de la API de Battle.net ^(solo se piden una vez^).
echo Si aun no tienes una app, sigue los pasos de README.md en https://develop.battle.net/
echo.
set /p "BATTLE_NET_KEY=Ingresa tu BATTLE_NET_KEY (Client ID): "
set /p "BATTLE_NET_SECRET=Ingresa tu BATTLE_NET_SECRET (Client Secret): "

if "%BATTLE_NET_KEY%"=="" (
    echo [ERROR] BATTLE_NET_KEY no puede estar vacio.
    pause
    exit /b 1
)
if "%BATTLE_NET_SECRET%"=="" (
    echo [ERROR] BATTLE_NET_SECRET no puede estar vacio.
    pause
    exit /b 1
)

(
    echo BATTLE_NET_KEY=%BATTLE_NET_KEY%
    echo BATTLE_NET_SECRET=%BATTLE_NET_SECRET%
) > "%CRED_FILE%"
echo [OK] Credenciales guardadas en "%CRED_FILE%".

:creds_ok
echo [OK] Credenciales de Battle.net cargadas.

if not exist "%~dp0backend\node_modules" (
    echo.
    echo [1/3] Instalando dependencias del backend ^(solo la primera vez^)...
    pushd "%~dp0backend"
    call npm install --omit=dev
    if errorlevel 1 (
        popd
        echo [ERROR] Fallo la instalacion de dependencias en backend\.
        pause
        exit /b 1
    )
    popd
) else (
    echo [OK] Dependencias del backend ya instaladas.
)

if not exist "%~dp0backend\realms\realm-list.json" (
    echo.
    echo [2/3] Descargando lista de reinos de US desde Battle.net...
    node "%~dp0backend\src\realmList.js"
    if errorlevel 1 (
        echo.
        echo [ERROR] No se pudo obtener la lista de reinos.
        echo Verifica tu conexion a internet y que BATTLE_NET_KEY / BATTLE_NET_SECRET en "credentials" sean validos.
        echo Si te equivocaste al escribirlos, borra el archivo "credentials" y vuelve a ejecutar start.bat.
        pause
        exit /b 1
    )
) else (
    echo [OK] Lista de reinos de US ya presente.
)

if "%PORT%"=="" set "PORT=3000"

node "%~dp0check-port.js"
if errorlevel 1 (
    echo.
    echo [ERROR] El puerto %PORT% ya esta en uso por otro programa ^(o por otra copia de Undermine Exchange^).
    echo Cierra la otra ventana o usa otro puerto, por ejemplo:
    echo     set PORT=3001
    echo     start.bat
    echo.
    pause
    exit /b 1
)

echo.
echo [3/3] Iniciando el servidor web ^(sin escanear automaticamente^)...
echo.
echo ========================================================
echo   Interfaz web: http://localhost:%PORT%
echo.
echo   - Esta ventana es el SERVIDOR WEB: dejala abierta. El
echo     navegador se abrira solo cuando diga
echo     "Servidor escuchando en ...".
echo   - NO se escanea nada por si solo. Para traer subastas
echo     usa el boton "Scan" arriba en la pagina: elige todos
echo     los reinos, solo el tuyo o una seleccion manual.
echo   - La pagina muestra los datos que ya existan; el
echo     Arbitrage Mode solo compara los reinos ya escaneados.
echo   - El progreso del escaneo tambien aparece en esta ventana.
if defined AUTO_SCAN_MINUTES echo   - Modo automatico activo: se escanean todos los reinos cada %AUTO_SCAN_MINUTES% minutos.
echo   - Para detener todo, cierra esta ventana.
echo ========================================================
echo.

set "OPEN_BROWSER=1"
node "%~dp0server.js"
echo.
echo [AVISO] El servidor web se detuvo. Revisa los mensajes anteriores.
pause
exit /b 0

:missing_data
echo.
echo [ERROR] Faltan los datos del juego ^(frontend\json y backend\game^).
echo Estos archivos NO vienen en el repositorio: se generan en tu PC con shatari-data.
echo Sigue la seccion "3. Generar los datos del juego" de README.md y vuelve a ejecutar start.bat.
echo.
pause
exit /b 1
