# GoblinExchange - Undermine Exchange local (Windows 10/11 - Region US)

> Este proyecto es una copia derivada de Shatari (Erorus) para uso personal y local, no oficial. No esta afiliado a Erorus, Undermine Exchange, Blizzard Entertainment ni Battle.net. No esta pensado para distribucion publica ni uso comercial. Las funciones de pago de Undermine Exchange (Patreon) quedan habilitadas solo en esta copia local. Si usas el sitio original, apoya a su autor.

Version local simplificada de Undermine Exchange (`shatari` + `shatari-front` + `shatari-data`) para escanear bajo demanda las casas de subastas de **Americas (US)** tanto en **World of Warcraft Retail (Midnight)** como en **WoW Forever (Classic Era / `usf`)**, buscar items o mascotas en todos los reinos/mercados a la vez con **Arbitrage Mode** y las funciones de pago habilitadas en esta copia local.

El servidor y el escaner usan solo **Node.js** (sin Docker ni nginx). El frontend ya viene compilado en `frontend/dist/`. Los **datos estaticos del juego** (items, mascotas, bonuses, categorias y traducciones, derivados de los archivos DB2 de Blizzard) **no se incluyen en este repositorio: se generan localmente** en tu PC con `shatari-data` (seccion 3, se hace una vez por parche de WoW). La fuente de interfaz de Blizzard **Friz Quadrata** (`frizqt__.ttf`) tampoco se incluye; el texto usa una fuente del sistema. Los logos oficiales de WoW en la barra lateral son opcionales y locales en `frontend/dist/logos/` (`wow-midnight.png` y `wow-forever.png`, excluidos del repositorio); si no estan presentes, la interfaz muestra automaticamente emblemas SVG propios.

---

## 1. Requisito previo

- **Node.js (version LTS, v18 o superior)** instalado en Windows: https://nodejs.org/
  Durante la instalacion, deja marcada la opcion de agregar Node.js al `PATH`.

---

## 2. Obtener `BATTLE_NET_KEY` y `BATTLE_NET_SECRET`

1. Entra a **https://develop.battle.net/** e inicia sesion con tu cuenta de Battle.net.
2. Ve a **API Access** (o **My Clients**) y haz clic en **Create New Client**.
3. Completa el formulario:
   - **Client Name**: cualquier nombre, por ejemplo `Undermine Local`.
   - **Redirect URIs**: escribe `http://localhost` (el portal exige una URL aunque el escaner usa autenticacion `client_credentials`).
   - **Service URL** (si la pide): puedes dejarla vacia o poner `http://localhost:3000`.
4. Guarda el cliente y abre sus detalles para copiar:
   - **Client ID** -> es tu `BATTLE_NET_KEY`
   - **Client Secret** -> es tu `BATTLE_NET_SECRET`

> Nota: Blizzard puede pedir verificacion en 2 pasos (Battle.net Authenticator) para crear clientes de API.

---

## 3. Generar los datos del juego (una vez por parche de WoW)

`start.bat` se niega a arrancar si faltan `frontend\json\` y `backend\game\` (son los datos del juego generados a partir de los archivos DB2 de Blizzard, por eso no estan en el repositorio y `.gitignore` los excluye). Se generan con [shatari-data](https://github.com/erorus/shatari-data) y se copian con `tools/copy-generated-data.js`. Estas instrucciones se basan en el procedimiento usado para el paquete original (Linux, build `12.1.7.71263`, 130,446 items); **no se han probado en tu PC con Windows/WSL**.

**Requisitos** (recomendado: WSL2 con Ubuntu, porque `shatari-data` usa PHP y scripts bash): PHP 8.1 o superior en consola con las extensiones `gmp`, `mbstring` y `curl`, Composer y git.

```
sudo apt update
sudo apt install -y php-cli php-gmp php-mbstring php-curl unzip git composer
```

1. Clona e instala `shatari-data` (en WSL, por ejemplo en tu carpeta personal):

   ```
   git clone https://github.com/erorus/shatari-data.git
   cd shatari-data
   composer install
   ```

2. Consigue los archivos **`.db2` del mismo build que tienes instalado de WoW** y colocalos en `shatari-data/current/<idioma>/DBFilesClient/<Tabla>.db2`. Puedes bajarlos desde https://wago.tools/db2 (eligiendo el build) o extraerlos de tu instalacion de WoW con una herramienta CASC (por ejemplo wow.export, ruta `dbfilesclient/`).
   - `current/enUS/DBFilesClient/`: 26 tablas: `BattlePetSpecies`, `BattlePetSpeciesState`, `ContentTuning`, `CraftingQualityAtlasSet`, `CraftingQuality`, `Creature`, `CurvePoint`, `GlobalStrings`, `ImportPriceArmor`, `ImportPriceQuality`, `ImportPriceShield`, `ImportPriceWeapon`, `ItemAppearance`, `ItemBonus`, `ItemClass`, `Item`, `ItemModifiedAppearance`, `ItemNameDescription`, `ItemOffsetCurve`, `ItemPriceBase`, `ItemScalingConfig`, `ItemSparse`, `ItemSquishEra`, `ItemSubClass`, `ManifestInterfaceData`, `UiTextureAtlasElement`.
   - Para cada uno de los otros 9 idiomas (`deDE`, `esES`, `esMX`, `frFR`, `itIT`, `koKR`, `ptBR`, `ruRU`, `zhTW`): solo 5 tablas: `Creature`, `GlobalStrings`, `ItemNameDescription`, `ItemSparse`, `ItemSubClass`.
   - Si no tienes un idioma instalado, una alternativa sin probar es copiar en esa carpeta los 5 archivos de `enUS` (los nombres de ese idioma saldran en ingles).

3. Genera los JSON (dentro de `shatari-data/src`; `DBDEFS_DIR` sin definir hace que las definiciones de columnas se descarguen de WoWDBDefs, hace falta internet):

   ```
   cd src
   php -d memory_limit=-1 battlepets.php
   php -d memory_limit=-1 bonuses.php
   ./categories.sh
   php -d memory_limit=-1 crafting-quality.php
   php -d memory_limit=-1 globalstrings.php
   php -d memory_limit=-1 items.php
   ```

   Los resultados quedan en `shatari-data/out/mainline/`.

4. Desde la carpeta de GoblinExchange (en Windows, `cmd`), copia los resultados a su lugar (`backend\game\mainline\` y `frontend\json\mainline\`; y si tambien generaste WoW Forever, `backend\game\forever\` y `frontend\json\forever\`). Si generaste los datos en WSL, la ruta de Windows es `\\wsl$\Ubuntu\home\<usuario>\shatari-data\out\mainline`:

   ```
   node tools\copy-generated-data.js <ruta a shatari-data>\out\mainline
   node tools\copy-generated-data.js <ruta a shatari-data>\out\forever
   ```

   Tambien puedes pasar directamente la carpeta padre `out` para copiar ambos clientes si estan presentes (`node tools\copy-generated-data.js <ruta a shatari-data>\out`). Si solo tienes los datos de Retail, la app arranca normalmente y avisa si faltan los de WoW Forever.

Repite los pasos 2 a 4 cuando salga un parche con items o mascotas nuevas.

---

## 4. Como iniciar

1. Haz doble clic en **`start.bat`**.
2. La primera vez:
   - Verificara que Node.js este instalado y que existan los datos del juego (seccion 3).
   - Te pedira `BATTLE_NET_KEY` y `BATTLE_NET_SECRET` y los guardara en el archivo `credentials` (en esta misma carpeta).
   - Instalara las 3 dependencias del backend (`axios`, `dateformat`, `node-gzip`).
   - Descargara la lista de todos los reinos conectados de **US**.
3. Se abrira tu navegador en **http://localhost:3000**. **No se escanea nada por si solo**: la pagina muestra los datos que ya existan (al principio, ninguno).

### Selector de cliente: Retail vs WoW Forever

Arriba a la izquierda hay dos selectores:

1. **Cliente de WoW**: permite alternar entre **Retail** (`us`) y **WoW Forever** (`usf`) sin mezclar datos, favoritos ni historial de escaneo.
2. **Reino / Mercado**:
   - En **Retail**, muestra los reinos de US.
   - En **WoW Forever**, muestra las 15 casas de subastas de Americas agrupadas por **ruleset y faccion**: `PvE`, `PvP`, `Roleplay`, `Roleplay PvP` y `Hardcore (aun sin salir)` — cada una con `Alianza`, `Horda` y `Blackwater (Neutral)`.
   - **Hardcore** es seleccionable en la lista (muestra "Sin datos" mientras Blizzard no abra el ruleset), se omite por defecto al pulsar **Escanear todos**, y queda listo para funcionar automaticamente en cuanto Blizzard lo publique.
   - En **WoW Forever**, las **commodities de cada casa** (`/data/wow/ruleset/{id}/auctions/{houseId}/commodities`) se descargan automaticamente junto a las subastas normales y participan en busqueda, comparacion entre casas, ofertas y **Arbitrage Mode** (que compara todas las casas y rulesets escaneados de Forever). Los filtros y categorias exclusivos de Retail (Era, Vivienda, Profesion, Mascotas de duelo enjauladas, Gemas, Glifos, Mejoras de objeto, WoW Token y la casilla regional de commodities) se ocultan automaticamente, y se soportan **Proyectiles (6)** y **Carcajes (11)**.

### Escanear bajo demanda (boton "Scan")

Arriba, junto al boton rojo **Search**, esta el boton **Scan**. Al pulsarlo se abre un panel:

- **Todos los reinos**: escanea todos los reinos conectados de US.
- **Solo mi reino actual**: el reino elegido en el selector de arriba a la izquierda.
- **Solo los que nunca se han escaneado** / **los que nunca se escanearon o tienen mas de 1 hora**: para completar o refrescar.
- **Seleccion manual**: buscador de reinos, casillas por reino y atajos (*Marcar visibles*, *Desmarcar todos*, *Mi reino*).

En **Que escanear** puedes elegir que datos guardar y que **categorias de items** procesar:

- **Estado actual (precios para busqueda y arbitraje)** (siempre activo): guarda el resumen actual de cada reino (`<reino>/state.bin`) y calcula medianas de region (`global/region-us.bin`) y ofertas/arbitraje (`global/deals-us.bin`). Este es el **modo rapido por defecto**: omite la escritura de miles de archivos individuales por item y acelera drasticamente el escaneo en Windows. En la vista de detalle de un item seguiras viendo estadisticas base y la tabla de precios actuales por reino; los graficos historicos y el listado individual de subastas simplemente no se muestran.
- **Guardar historial por item (lento)** (desactivado por defecto): ademas escribe un archivo `.bin` por cada item de cada reino (y `auctionsMap.json`) con cada subasta individual y el historial horario/diario para los graficos. Solo activalo si necesitas esos graficos o el detalle por subasta, ya que crea/actualiza decenas de miles de archivos por reino.
- **Incluir commodities** (desactivado por defecto): materiales y otros items apilables; es una descarga grande que no hace falta para mascotas ni equipo.
- **Borrar datos antiguos antes de escanear** (desactivado por defecto, con confirmacion): elimina `backend/data/<reino>` (incluyendo `state.bin` y archivos `.bin` por item) de los reinos seleccionados y commodities (`32512`) si **Incluir commodities** esta marcado, y reconstruye `region-us.bin` y `deals-us.bin` sin mezclar datos viejos. Si ademas tienes un filtro de categorias activo, las categorias no escaneadas quedaran vacias en esos reinos. Tambien hay un boton **Borrar datos guardados** (con confirmacion, bloqueado mientras hay un escaneo activo) para limpiar datos sin lanzar un escaneo.
- **Categorias** (por defecto todas marcadas; se recuerda tu seleccion en el navegador entre sesiones): casillas generadas a partir de las clases de item reales del juego (`categories.<idioma>.json`), con atajos **Todas**, **Ninguna** y **Solo pets**.
  - **Mascotas de duelo (`pets`)** agrupa tanto las mascotas enjauladas (item `82800` / `pet_species_id`) como las mascotas companeras sin enjaular (clase `15`, subclase `2`).
  - **Filtrado temprano**: al descargar cada reino, las subastas fuera de las categorias elegidas se descartan antes de enviarlas al proceso hijo (`realmProcess.js`), evitando serializacion IPC, calculo de claves/bonuses (`bonuses.json` ni siquiera se carga si no escaneas armas/armadura/profesion) y escrituras innecesarias. *Limite de la API de Battle.net*: Blizzard entrega todas las subastas del reino en una sola respuesta HTTP, por lo que la descarga y el parseo JSON siguen ocurriendo.
  - **Categorias no escaneadas**: sus datos anteriores en `<reino>/state.bin` (precios, cantidades, `lastSeen` y `bonusStatItems`, y tambien `auctionsMap.json` en modo `--history`) **se conservan intactos** (no se borran ni se ponen en cantidad `0`). `region-us.bin` (formato v3 con IDs de item de 32 bits para soportar escaneos dispersos) y `deals-us.bin` se recalculan combinando los datos nuevos con los conservados de pasadas anteriores. Si vuelves a escanear otra categoria durante el mismo snapshot horario de Blizzard, el escaner omite `If-Modified-Since` automaticamente para no quedarse en `304 Sin cambios` hasta cubrir las categorias nuevas.
  - El panel muestra que categorias se escanearon en la **ultima pasada** (tambien en el resumen bajo la barra superior cuando fue un escaneo filtrado).

Pulsa **Escanear**: veras una barra de progreso, el estado de cada reino y el boton muestra `Scan N/M`. En esa misma barra, el selector **Hilos** (de 1 a 12) indica cuantos reinos se descargan y procesan a la vez. Como cada reino usa su propio proceso hijo en Node.js, la concurrencia por defecto se limita automaticamente segun los nucleos de CPU detectados (`min(6, max(1, os.cpus().length - 1))`), dejando un nucleo libre para el servidor/sistema y evitando saturar CPU o disparar limites de Battle.net. Si Battle.net responde 429 o un error 5xx, el escaner reintenta con espera creciente y baja la concurrencia (nunca por encima de 12). Puedes **Cancelar** (termina los reinos que ya estan en curso y calcula el arbitraje con lo escaneado). Solo puede haber un escaneo a la vez.

Al terminar, la pagina recarga sola los datos y repite tu ultima busqueda. Tanto en el panel Scan como debajo de la barra superior se muestra la **fecha/hora local del ultimo escaneo** (global y por reino en la lista manual), actualizada automaticamente al terminar o limpiar datos. **El Arbitrage Mode solo compara los reinos ya escaneados**, y el porcentaje que muestra es sobre esos reinos, no sobre los 80+ de la region. "Sin cambios" significa que Blizzard aun no publico un snapshot nuevo (los datos ya estaban al dia; Blizzard actualiza cada hora aproximadamente).

Para buscar una mascota o item en varios reinos a la vez: escanea los reinos que quieras (o todos), activa **Arbitrage Mode** en el menu **Filter** (los reinos sin escanear no cuentan) y pulsa **Search**.

Si buscas en un reino que nunca se ha escaneado, la pagina te avisa y abre el panel Scan.

### Modo automatico (opcional)

Si prefieres que escanee solo, define antes de ejecutar `start.bat`:

```
set AUTO_SCAN_MINUTES=60
start.bat
```

Escanea todos los reinos al arrancar y luego cada 60 minutos (omite el ciclo si ya hay un escaneo en curso). Por defecto esta desactivado.

---

## 5. Configuracion opcional, actualizacion y detencion

- **Ventana**: `start.bat` deja la ventana actual como **servidor web** (abre el navegador solo cuando ve "Servidor escuchando en ...") y ahi tambien se ve el progreso de los escaneos. **Detener el programa**: cierra esa ventana (o `Ctrl+C`).
- **Puerto ocupado**: si el puerto 3000 esta en uso, `start.bat` lo avisa; usa `set PORT=3001` y vuelve a ejecutarlo.
- **Cambiar puerto** (por defecto `3000`): antes de ejecutar `start.bat`, define `set PORT=8080` en `cmd`.
- **Reingresar credenciales**: si escribiste mal la clave o el secreto, borra el archivo `credentials` y vuelve a ejecutar `start.bat`.
- **Seguridad**: los endpoints de escaneo (`/api/scan`) solo aceptan conexiones desde tu propio equipo y rechazan peticiones de otros sitios web.
- **Actualizar el codigo** (`git pull` o descargando una version nueva): no toca `credentials`, `backend\data\`, `backend\realms\`, `backend\scan-history.json`, `backend\game\` ni `frontend\json\`, porque ninguno esta en el repositorio (estan en `.gitignore`).

---

## 6. Estructura del proyecto

- `start.bat`: launcher para Windows.
- `check-item.bat`: atajo de consola en Windows para comparar un item o mascota directamente contra la API de Blizzard (`tools/check-item.js`).
- `check-port.js`: comprueba que el puerto este libre antes de arrancar.
- `server.js`: servidor HTTP local (escucha en 127.0.0.1 y ::1, asi `localhost` funciona en Windows) en Node.js (sirve `frontend/dist/`, `/json/` y `/data/` con `Content-Encoding: gzip`, rewrite de `/data/cached/`, respaldo desde `<reino>/state.bin` cuando no existen archivos por item o quedaron desfasados respecto a un escaneo rapido mas reciente, y la API local `/api/scan*`).
- `scan-control.js`: lanza y controla el escaneo bajo demanda (un proceso a la vez, progreso y cancelacion).
- `frontend/`: codigo fuente de la interfaz (`src/`) y su compilacion en `dist/` (para recompilar: `cd frontend && npm install && npm run build`). `frontend/json/` (tablas del juego) se genera localmente y no esta en el repositorio.
- `tools/copy-generated-data.js`: copia la salida de `shatari-data` a `backend/game/` y `frontend/json/`.
- `tools/check-item.js`: consulta la API de Blizzard directamente (reino conectado o commodities region-wide) y compara el resultado crudo (`Last-Modified`, numero de subastas, suma de `quantity`, precios y conteo por `pet_species_id`) contra tu `backend/data/<reino>/state.bin` local.

### Verificar un item o mascota directamente contra la API de Blizzard

Si quieres comprobar si una diferencia con el Undermine Exchange publico viene de un snapshot desfasado o de tu escaneo local, ejecuta desde `cmd` (usa tus mismas credenciales del archivo `credentials`):

```
check-item.bat Illidan "Black Tabby Cat"
check-item.bat Tichondrius "Venthyr Anima Bottle"
check-item.bat --realm illidan --pet-species 42 --region us
check-item.bat --realm 11 --item 245678 --region us
check-item.bat --commodity --item 210781 --region us
check-item.bat --product forever --realm pve-a --item "Copper Ore"
```

Tambien puedes ejecutarlo directamente con `node tools/check-item.js --help`. En Retail detecta automaticamente si el item es apilable (commodity region-wide en `/data/wow/auctions/commodities`) o de reino conectado (`/data/wow/connected-realm/{id}/auctions`), y compara contra `backend/data/<reino>/state.bin` (y `backend/data/32512/state.bin` para commodities US). En WoW Forever (`--product forever` o `--region usf`) consulta `/data/wow/ruleset/{id}/auctions/{houseId}` y `/commodities` usando `namespace=dynamic-forever-us` y compara contra `backend/data/<36864+houseId>/state.bin`.
- `docs/plan.md`: plan tecnico del proyecto.
- `backend/`: (`backend/game/` se genera localmente) logica de escaneo para regiones `us` (Retail) y `usf` (WoW Forever). `node backend\src\main.js scan --region us|usf --realms all|id1,id2 [--commodities] [--history] [--clean] [--categories pets,tradegoods] [--concurrency N]` hace una pasada y termina (es lo que usa el boton Scan; `POST /api/scan` y `POST /api/scan/clear` aceptan `region: 'us' | 'usf'`, manteniendo `region-us.bin`/`deals-us.bin` y `region-usf.bin`/`deals-usf.bin` completamente aislados). Sin `--history` corre en **modo rapido** (solo estado actual, sin escribir archivos por item). `--categories` acepta slugs (`pets`, `armor`, `weapons`, `housing`, `tradegoods`, `consumables`, `gems`, `recipes`, `containers`, `projectile`, `quiver`, `enhancements`, `profession`, `glyphs`, `quest`, `miscellaneous`, o `all`) o IDs numericos de clase de WoW. `--concurrency` vale de 1 a 12 (por defecto `min(6, max(1, os.cpus().length - 1))`). Sin argumentos `main.js` sigue siendo el escaner continuo original (ya no lo usa `start.bat`). Crea `backend/realms/`, `backend/data/` y `backend/scan-history.json`.

## 7. Goblin Craft (Forever)

Craft mode is **Forever only**: paste JSON from the separate Goblin Craft Forever addon (or `frontend/public/craft-sample-export.json`), rank recipes against your local Forever AH scans, build a cart, and copy Auctionator shopping strings (caret `List^Item` and classic `***` lists) per buy house.

English workflow guide: **[`docs/goblin-craft-forever.md`](docs/goblin-craft-forever.md)**.

Smoke checks:

```
node tools/test-craft-profit.js
node tools/smoke-craft-forever.js
```

---

## 8. Notas

- Los iconos y tooltips de items/mascotas se cargan desde Wowhead (`wowhead.com` / `wow.zamimg.com`) si tienes internet.
- Este paquete mantiene ~48 horas de historial minimo en disco y omite el generador de addons LUA, pingbacks externos y otras regiones (EU/KR/TW/Classic).
- Los datos del juego derivan de archivos de Blizzard Entertainment y se generan solo en tu equipo; no los subas a ningun repositorio publico. Las credenciales de Battle.net tambien se quedan en tu `credentials` local.
## Creditos y licencia

El proyecto base es [Shatari](https://github.com/erorus/shatari), [shatari-front](https://github.com/erorus/shatari-front) y [shatari-data](https://github.com/erorus/shatari-data), de Gerard Dombroski (Erorus), licenciados bajo Apache-2.0. Este repositorio mantiene el archivo `LICENSE` original y declara que los cambios son propios (scan local en Windows, `server.js`, `scan-control.js`, categorias, nombres de reinos, borrado con progreso, `check-item`). World of Warcraft, Battle.net, Blizzard Entertainment y los nombres relacionados son marcas de Blizzard Entertainment. Los datos del juego se generan localmente desde archivos de Blizzard y no se redistribuyen.
