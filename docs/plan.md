---
name: Despliegue local de Undermine Exchange sin paywall (Windows 10/11 - Region US)
overview: Plan técnico actualizado para ejecutar una instancia local simplificada de Project Shatari en Windows 10/11 usando únicamente Node.js (sin Docker, nginx ni PHP local), escaneando todos los reinos conectados de Americas (US) con Arbitrage Mode y funciones de Patreon habilitadas.
todos:
  - id: fork-and-layout
    content: Preparar paquete autocontenido (frontend compilado, backend Node.js, server.js y start.bat) orientado a Windows 10/11
    status: completed
  - id: unlock-frontend-paywall
    content: Desbloquear Account/isPaid, ocultar overlays de Patreon, ajustar CSP para localhost, fijar región US y corregir Locales.ts (sin forever)
    status: completed
  - id: optimize-backend-state
    content: Simplificar shatari (solo US, sin addon/pingbacks/api ni state.free.bin, MAX_HISTORY 2 días, ciclo continuo, pipes Windows en runOnce y reintentos EPERM/EBUSY en shatariWriter)
    status: completed
  - id: prepare-db2-pipeline
    content: Descargar DB2 del build 12.1.7.71263 desde wago.tools en la VM, ejecutar shatari-data y empaquetar los JSON estáticos pregenerados
    status: completed
  - id: setup-node-server-and-launcher
    content: Implementar servidor HTTP Node.js propio (Content-Encoding gzip en /data, rewrite /data/cached/, Range y fallback bound JSON), launcher start.bat y README.md en español
    status: completed
  - id: verify-local-run
    content: Verificar build del front, pipeline sintético + server.js en VM, y documentar pruebas pendientes con API real de Battle.net en Windows
    status: completed
---

> Nota (repositorio GoblinExchange): este plan describe el paquete zip original, que incluia los JSON del juego ya generados. En este repositorio **no** se versionan los datos generados de Blizzard (`frontend/json/`, `backend/game/`): se generan localmente con `shatari-data` (ver README, seccion 3).

# Plan Técnico: Undermine Exchange Local (Sin Paywall)

Este plan detalla cómo desplegar una instancia local propia de Undermine Exchange a partir de los tres repositorios Apache-2.0/ISC de Erorus (`shatari-data`, `shatari`, `shatari-front`), desbloqueando todas las funcionalidades restringidas a Patreon y adaptando la arquitectura de archivos estáticos para correr en el computador del usuario con sus propias credenciales de Battle.net.

---

## 1. Inventario exacto de chequeos `isPaid` / `Account` y cambios necesarios

### 1.1 Resumen de arquitectura de gating
No existe ningún servidor de cuentas o Patreon dentro de los tres repositorios públicos: el sitio de producción consulta un microservicio privado en `/account/user` (configurado en `shatari-front/vite.config.js` apuntando a `http://localhost:8011`).
En el **backend (`shatari`)**, la única diferenciación free vs paid es la escritura paralela de `state.free.bin` junto al archivo completo `state.bin`. Todo el resto de los archivos binarios (`<itemKey>.bin`, `region-<region>.bin`, `deals-<region>.bin`, `token-<region>.bin`, `global/state.bin`) ya contienen **el 100% de los datos sin censura**. Toda la lógica de bloqueo de UI, filtros y vistas está en el **frontend (`shatari-front`)**.

### 1.2 Inventario en el Frontend (`shatari-front`)

| Archivo | Líneas | Qué chequea / bloquea | Función afectada |
| :--- | :--- | :--- | :--- |
| `src/ts/Account.ts` | L30 | `isPaid = (): boolean => !!user?.paid` | Fuente única del estado de pago en todo el frontend. |
| `src/ts/Account.ts` | L36-40 | Click en `.search-bar .filter > div`: si `!isPaid()`, llama `showBenefitsText()` | Bloquea interacción con el panel **Filter**. |
| `src/ts/Account.ts` | L46-49 | `.logout .red-button` redirige a `patreon.com` | Botón "Become a Patron". |
| `src/ts/Account.ts` | L55-68 | `updateUser()` fija `mainElement.dataset.account = 'paid' \| 'free' \| 'none'` y pone `.disabled = !paid` en todos los `input`/`select` de `.filter > div` | Deshabilita todos los controles de **Filter** cuando `!paid`. |
| `src/ts/Account.ts` | L72-87 | `fetchUser()` hace `fetch('/account/user')` | Sin backend de auth devuelve 404 y deja `user = null` (`isPaid() === false`). |
| `src/ts/main.ts` | L4, L77 | Llama `Account.init()` al arrancar | Inicializa estado de cuenta y bloqueo de filtros. |
| `src/ts/Auctions.ts` | L14, L623 | `const filename = isPaid() ? 'state.bin' : 'state.free.bin'` | Si `!isPaid()`, descarga `state.free.bin` (sin precios/cantidades de variantes). |
| `src/ts/Items.ts` | L8, L303, L317 | `useVariants = !paid \|\| !checkbox("transmog-mode").checked` | Bloquea **Ignore Varieties** (agrupar/separar variantes). |
| `src/ts/Items.ts` | L359-370 | `if (paid)` lee `rarity-from` / `rarity-to`; si no, fuerza `[0..5]` | Bloquea filtro por **rareza**. |
| `src/ts/Items.ts` | L373-383 | `if (paid)` lee `level-min` / `level-max` | Bloquea filtro por **rango de nivel**. |
| `src/ts/Items.ts` | L390-395 | `if (paid)` lee `select.expansion` | Bloquea filtro por **expansión/era**. |
| `src/ts/Items.ts` | L480-488 | `if (!paid && !forSuggestions)` vacía variantes si `expansion !== maxExpansion \|\| quality < 2`, dejando solo `id-0-0` | Bloquea **precios por item level** en expansiones pasadas o calidad < Poco común. |
| `src/ts/Items.ts` | L579-584 | Para `ITEM_PET_CAGE` (`82800`), `if (!paid)` colapsa variantes a `82800-speciesId-0` | Bloquea **precios por raza de mascota**. |
| `src/ts/Search.ts` | L13, L159 | `isArbitrageMode = () => isPaid() && getArbitrageModeControl().checked` | Bloquea **Arbitrage Mode**. |
| `src/ts/Search.ts` | L203 | `regionMedian: isPaid() && getRegionMedianControl().checked` | Bloquea columna **Region Median**. |
| `src/ts/Search.ts` | L503, L862 | `if (!restricted && !isPaid())` oculta/anula `itemLevel` en tabla y ordenación | Oculta columna **iLvl** en resultados. |
| `src/ts/Search.ts` | L723-729 | `showOutOfStock = !paid \|\| ...`, `vendorFlip = paid && ...`, `showingRedactedStatsList = !paid && bonusStat != null` | Bloquea **ocultar sin stock**, **Only Below Vendor Price** y marca resultados de **estadísticas terciarias** como redactados. |
| `src/ts/Search.ts` | L799, L388-560 | `restricted = !paid && !!(item.bonusSuffix \|\| (item.bonusLevel && item.id !== ITEM_PET_CAGE))` | Censura precio (`123456` borroso), icono (`inv_misc_questionmark`), nombre (`Blessed Blade of the Windseeker`), cantidad (`67`) y redirige click a `showBenefitsText`. |
| `src/ts/Search.ts` | L908-914 | `if (!paid && bonusStat != null)` muestra banner `"Become a patron to unlock their info!"` | Banner de bloqueo en búsqueda por **estadísticas terciarias**. |
| `src/ts/Detail.ts` | L22, L120-133 | `if (!isPaid() && (item.bonusSuffix \|\| (item.bonusLevel && item.id !== ITEM_PET_CAGE)))` reemplaza por ítem base `ilvl=0, suffix=0` | Bloquea ver detalle por **item level** o sufijo. |
| `src/ts/Detail.ts` | L2024-2139 | `makeSectionControls()`: si `!paid`, ignora `localStorage('detail-section-order')` y los botones arriba/abajo llaman `showBenefitsText` | Bloquea **reordenar secciones** del detalle. |
| `index.html` | L31-32, L126-177, L209-218 | Overlays `For Patrons Only!`, bloque `.info.account` y formularios `/account/login` y `/account/logout` | UI y mensajes de Patreon. |
| `src/scss/main.scss` | L1499-1519 | Reglas `.main[data-account="..."]` y oscurecimiento `.filter > div:after` cuando `data-account != "paid"` | Oscurece el menú **Filter** y controla visibilidad `.paid-only` / `.free-only` / `.logged-out-only`. |

### 1.3 Inventario en el Backend (`shatari`)

| Archivo | Líneas | Qué hace | Cambio necesario |
| :--- | :--- | :--- | :--- |
| `src/realmState.js` | L150, L175, L190-198, L218, L224-228, L267-281 | En `put()`, crea un segundo buffer `freeBuf` donde `isRestricted(itemKey)` (cualquier `itemSuffix` o `itemLevel` excepto mascotas `82800`) pone en `0` timestamp, precio y cantidad, escribiendo `data/<connectedRealmId>/state.free.bin` además de `state.bin`. | Ninguno obligatorio para que funcione (porque el front leerá `state.bin`), pero se recomienda omitir la generación y escritura de `freeBuf` / `state.free.bin` para ahorrar ~50% de CPU de compresión gzip y espacio/I/O en `put()`. |
| `src/constants.js` & `src/main.js` | `constants.js` L41-44; `main.js` L439-447 | `VARIATION_EXPANSION_CUTOFF = { mainline: 12, forever: 0 }` excluye de `regionState.arbitrage` las variantes con `itemLevel > 0` de expansiones anteriores a Midnight (`expansion < 12`), excepto mascotas. | Opcional: no es paywall, es una optimización de tamaño de `region-<region>.bin`. Si se desea arbitraje también de equipo por ilvl de expansiones pasadas en una región acotada, puede bajarse este cutoff (con cuidado del tamaño del `.bin`). |

### 1.4 Cambios exactos a aplicar en nuestra copia

1. **`shatari-front/src/ts/Account.ts`** (cambio principal y limpio):
   - Hacer que `isPaid()` retorne siempre `true` (`export const isPaid = (): boolean => true;`).
   - En `init()` / `updateUser()`: eliminar la llamada HTTP a `/account/user`, asignar `mainElement.dataset.account = 'paid'` inmediatamente, habilitar todos los inputs/selects de `.filter > div` y eliminar el `setTimeout(updateUser, 4 * MS_HOUR)`.
   - Dejar `showBenefitsText` como no-op (o eliminar su invocación) y ocultar `.bottom-bar .account` y `.welcome .info.account` en `index.html`.
   - Con esto, **automáticamente** quedan habilitados: `state.bin` en `Auctions.ts`, todos los filtros en `Items.ts` (nivel, rareza, expansión, Ignore Varieties, variantes por ilvl y razas de mascotas), Arbitrage Mode / Region Median / Out-of-stock / Vendor Flip / Tertiary Stats en `Search.ts`, detalles por variante y reordenamiento de secciones en `Detail.ts`.
2. **`shatari-front/index.html`** (ajustes críticos para local):
   - **Content-Security-Policy (L15)**: el build de producción (`npm run build`) conserva el `<meta http-equiv="Content-Security-Policy">` que solo permite `https://undermine.exchange` (en dev Vite lo quita, pero en producción Nginx NO). Hay que cambiar `manifest-src`, `font-src`, `style-src`, `connect-src`, `img-src`, `script-src` de `https://undermine.exchange` a `'self'` (manteniendo `https://wow.zamimg.com` y `https://*.wowhead.com`), o retirar el meta tag para uso local.
   - Limpiar o mantener ocultos los bloques `.info.account` (L126-177) y `.bottom-bar .account` (L209-218).
3. **`shatari-front/src/ts/Locales.ts`** (ajuste crítico si solo se usa Retail/Mainline):
   - `loadGlobalStrings()` (L222-228) descarga `json/${product}/globalStrings.${locale}.json` para **todos** los valores de `Product` (`mainline` **y** `forever`). Si no se generan los datos de Classic `forever`, lanzará excepción al iniciar. Solución: filtrar `loadGlobalStrings` a `[Product.Mainline]` (o generar/copiar `json/forever/globalStrings.*.json`).
4. **`shatari-front/vite.config.js`** (solo si se usa `npm run dev`):
   - Cambiar el proxy `/data` de `https://undermine.exchange` a `http://localhost:8080` (Nginx local) para no golpear el servicio del autor ni en desarrollo.
5. **`shatari/src/realmState.js`** (optimización opcional):
   - Eliminar `freeBuf` y la escritura de `state.free.bin` en `put()`.

---

## 2. Requisitos por capa para correr en local

### 2.1 Capa 1: `shatari-data` (procesamiento estático DB2)
- **Runtime**: PHP 8.1+ CLI con extensiones `ext-curl`, `ext-gmp`, `ext-mbstring` (requeridas por `erorus/db2`), Composer, `git`, `gzip`, `brotli`.
- **Dependencias externas**:
  - `erorus/db2` (vía `composer install`).
  - `WoWDBDefs` (`https://github.com/wowdev/WoWDBDefs`) clonado en `../dbdefs` (contiene las definiciones de columnas para cada versión de DB2).
- **Archivos `.db2` del cliente de WoW**:
  - Ubicación esperada: `shatari-data/current/<locale>/DBFilesClient/*.db2` (ej. `current/enUS/DBFilesClient/ItemSparse.db2`; opcionalmente `DBCache.bin` para hotfixes).
  - Lista exacta (26 archivos en `enUS` según `listfile.txt`):
    `BattlePetSpecies`, `BattlePetSpeciesState`, `ContentTuning`, `CraftingQuality`, `CraftingQualityAtlasSet`, `Creature`, `CurvePoint`, `GlobalStrings`, `ImportPriceArmor`, `ImportPriceQuality`, `ImportPriceShield`, `ImportPriceWeapon`, `Item`, `ItemAppearance`, `ItemBonus`, `ItemClass`, `ItemModifiedAppearance`, `ItemNameDescription`, `ItemPriceBase`, `ItemSparse`, `ItemSubClass`, `ManifestInterfaceData`, `ItemOffsetCurve`, `ItemScalingConfig`, `ItemSquishEra`, `UiTextureAtlasElement`.
  - Por cada idioma extra (`listfile-locales.txt`, 5 archivos): `Creature`, `GlobalStrings`, `ItemNameDescription`, `ItemSubClass`, `ItemSparse`.
  - *Tip*: si solo se usará la UI en inglés y/o español (`esES`/`esMX`), se puede reducir `LOCALES` en `src/incl.php` (y `categories.sh`) a `['enus', 'eses', 'esmx']` para no necesitar DB2 de los 10 idiomas (respaldando o limitando también `NAMES` en `shatari-front/src/ts/Locales.ts`).
- **Archivos de salida y destino** (`copy-results.sh`):
  - A `shatari/game/mainline/`: `battlepets.json`, `bonuses.json`, `items.all.json`, `names.bound.*.json`.
  - A `shatari-front/json/mainline/`: `craftingQualities.json`, `battlepets*.json`, `categories.*.json`, `items.unbound.json`, `names.unbound.*.json`, `name-suffixes.*.json`, `globalStrings.*.json`, `vendor.json`, `bonusToStats.json`, `bonusToSockets.json` (más `.gz` y `.br`).
- **Frecuencia**: Solo ejecución manual cada parche de WoW (sin cron).

### 2.2 Capa 2: `shatari` (Backend recolector en Node.js)
- **Runtime**: Node.js LTS (18/20/22) + `npm install` (`axios`, `dateformat`, `form-data`, `node-gzip`, `node-stream-zip`). Para `make-bound-json.sh`: `jq`, `gzip`, `brotli`.
- **Credenciales Battle.net**: `BATTLE_NET_KEY` y `BATTLE_NET_SECRET` (OAuth `client_credentials` contra `https://us.battle.net/oauth/token`). Las variables `CURSEFORGE_*`, `WAGO_*` y `*_PINGBACK` no se necesitan en local.
- **Datos iniciales**:
  - Archivos JSON de `shatari-data` en `game/mainline/`.
  - Ejecutar `node src/realmList.js` (`realm-list.sh`) inicialmente para crear `realms/realm-list.json` y `realms/realm-names.<locale>.json`.
- **Procesos y Cron**:
  - `node src/main.js`: proceso continuo con candado en `/tmp/shatari.sock` (`RunOnce`) y límite de ejecución `MAX_RUN_TIME = 6h`. Debe lanzarse por `cron` cada 5–10 minutos (si ya corre, sale al instante; si cumplió 6h o falló, se reinicia). Internamente verifica cada reino según su cadencia de actualización (~60 min con `If-Modified-Since`), recalcula `region-<region>.bin` y `deals-<region>.bin` cada 30 min (`DEALS_INTERVAL`), y `ids.bound.json` cada 2 h (`BOUND_ITEMS_INTERVAL`).
  - `realm-list.sh`: cron 1 vez al día (o manual).
  - `make-bound-json.sh`: cron cada 2 horas (opcional, solo si interesa mostrar ítems BoP listados por bug/hotfix).
  - `addon.sh`: **descartar** en local.
- **Espacio en disco e inodos**:
  - Global completo (4 regiones, ~186 connected realms): ~56 GB y >58 millones de archivos pequeños (<1 KB). **No viable ni necesario para un PC local.**
  - **1 reino + commodities de su región**: ~50–150 MB al inicio; ~250–600 MB tras acumular 14 días de historial horario + diario (~25k–60k archivos).
  - **10–15 reinos conectados de 1 región + commodities**: ~1–4 GB tras 14 días (~250k–600k archivos).
  - **1 región completa (ej. US o EU)**: ~15–25 GB y ~15–25M archivos a largo plazo.
  - *Nota*: Se puede ahorrar algo de espacio/inodos desactivando `putApiData` en `realmState.js` y `regionState.js` si no se va a usar la API JSON estática (`/api/`).

### 2.3 Reinos mínimos para Arbitraje Regional, Medianas y Deals
- **Arbitrage Mode (`region-<region>.bin`)**: funciona técnicamente desde **1 reino conectado** (`offered.length` se guarda en `UInt8`, 1..255), pero para comparar precios entre reinos y obtener un porcentaje real de disponibilidad hacen falta al menos **2+ reinos**, recomendándose **5–15 reinos conectados** (idealmente mezcla de población alta, media y baja).
- **Mediana/Media Regional en detalle de ítem (`Detail.ts` L1916)**: el código exige **`prices.length >= 5`** (`>= 5` reinos conectados con stock > 0) para mostrar `Region Median` y `Region Mean` en Base Stats. Con menos de 5 reinos, esos campos quedan vacíos.
- **Mediana Regional en tabla de búsqueda (`Search.ts`)**: funciona desde **1+ reino**, pero requiere **3–5+ reinos** para ser estadísticamente útil.
- **Deals Search (`main.js` L456-460)**: funciona desde **1+ reino** (ítems con mediana >= 150g), pero el umbral de oferta al percentil 33 (`offered[Math.floor(offered.length / 3)]`) solo se activa cuando **`offered.length >= 15`**. Con menos de 15 reinos, marca como "deal" todo lo que esté por debajo de la mediana.
- **Commodities**: es un único snapshot regional por región (`0x7F00` US, `0x7F01` EU, `0x7F02` TW, `0x7F03` KR), funciona igual sin importar cuántos reinos normales se monitoreen.

### 2.4 Capa 3: `shatari-front` + Servidor Estático (Nginx)
- **Build**: Node.js + `npm install && npm run build` -> genera `dist/`.
- **Requisitos críticos de Nginx** (un servidor estático genérico como `python -m http.server` **NO** sirve sin configuración especial):
  1. **`Content-Encoding: gzip` obligatorio en `/data/`**: Todos los archivos `.bin` generados por `shatari` (`state.bin`, `region-*.bin`, `deals-*.bin`, `token-*.bin`, `global/state.bin`, `<itemKey>.bin`) están **comprimidos con gzip en disco aunque su extensión sea `.bin`**, y `Auctions.ts` los lee directamente como `ArrayBuffer` esperando que el navegador los descomprima por cabecera HTTP. Sin `add_header Content-Encoding gzip;`, el navegador leerá la firma `0x1F 0x8B` y fallará con `Unknown data version`.
  2. **Alias/Rewrite `/data/cached/` -> `/data/`**: La sección *Current Regional Prices* en `Detail.ts` llama `Auctions.getItem(item, realm)` con `useCached = true`, lo que solicita `data/cached/<connectedId>/...`. Nginx debe mapear `^/data/cached/(.*)$` hacia `/data/$1` (con `expires` largo).
  3. **`/json/` y `/json/realms/`**: Servir `shatari-front/json/` en `/json/` y enlazar/alias `/json/realms/` a `shatari/realms/`. Activar `gzip_static on;` (y `brotli_static on;` si aplica).
  4. **Acceso externo opcional**: Los iconos de ítems vienen de `https://wow.zamimg.com` y tooltips de `https://*.wowhead.com` (Highstock 10.3.3 ya está incluido localmente en `public/`).

---

## 3. Empaquetado para el computador del usuario y limitación de región/reinos

### 3.1 Empaquetado recomendado: Docker Compose (multiplataforma)
Estructura sugerida de proyecto contenedorizado:
- **Servicio `web` (`nginx:alpine`)**:
  - Stage de build Node.js ejecuta `npm ci && npm run build` sobre `shatari-front` y copia `dist/` a `/usr/share/nginx/html`.
  - Monta volúmenes compartidos en solo lectura: `./data -> /usr/share/nginx/html/data`, `./json -> /usr/share/nginx/html/json`, `./realms -> /usr/share/nginx/html/json/realms`.
  - Expone puerto `8080:80` (`http://localhost:8080`) con `nginx.conf` configurado (`Content-Encoding: gzip` en `/data/`, rewrite `/data/cached/`, `gzip_static on` en `/json/`).
- **Servicio `collector` (`node:20-alpine`)**:
  - Ejecuta `shatari` con `.env` (`BATTLE_NET_KEY`, `BATTLE_NET_SECRET`, `SHATARI_REGIONS`, `SHATARI_REALMS`).
  - Entrypoint con bucle supervisor simple (alternativa limpia a `cron` dentro de contenedor): ejecuta `node src/realmList.js` al arrancar (y cada 24h), lanza `node src/main.js` en bucle (se reinicia automáticamente tras `MAX_RUN_TIME` de 6h o errores), y ejecuta `make-bound-json.sh` cada 2h.
  - **Volúmenes**: usar **Docker named volumes** para `shatari_data` (crucial en Windows/WSL2 y macOS para evitar la penalización severa de rendimiento en bind-mounts con cientos de miles de archivos `.bin` pequeños).
- **Servicio `data-builder` (perfil `tools`, PHP 8.2-cli + Composer + `gmp`/`mbstring`/`curl` + `gzip`/`brotli`)**:
  - Contenedor bajo demanda (`docker compose run --rm data-builder`) que ejecuta `shatari-data/src/all.sh` y `copy-results.sh` sobre los `.db2` colocados en `./db2/current` cada vez que haya parche de WoW.
- *Alternativa sin Docker (scripts simples)*: En Linux o macOS nativo, un script `setup.sh` + `start.sh` usando Node, PHP, Nginx local y `crontab` del usuario logra lo mismo con menor sobrecarga de virtualización.

### 3.2 Cómo limitar a una región o pocos reinos
Para que backend, cálculo de Arbitrage y UI sean consistentes (sin porcentajes rotos ni peticiones `404`):

1. **Filtrado en `shatari/src/realmList.js` (y `src/main.js`)**:
   - Parametrizar `regions` en `main.js` y `realmList.js` mediante `process.env.SHATARI_REGIONS` (ej. `us` o `eu`).
   - En `realmList.js`, filtrar por una lista configurable `SHATARI_CONNECTED_REALMS` (IDs de `connectedId`) o `SHATARI_REALM_SLUGS` (ej. `area-52,illidan,stormrage,tichondrius,sargeras,malganis,thrall,zuljin,dalaran,proudmoore,...`) antes de escribir `realms/realm-list.json`.
   - Recomendación: **1 sola región + 5 a 15 reinos conectados** (por ejemplo, los 10–15 connected realms más poblados/representativos de US o EU). Esto habilita medianas regionales en detalle (`>= 5`), porcentaje real de Arbitrage, y opcionalmente umbral de Deals (`>= 15`), consumiendo solo ~1–4 GB en disco.
2. **Consistencia automática en `shatari-front`**:
   - Como `shatari-front/src/ts/Realms.ts` construye la lista de reinos leyendo directamente `json/realms/realm-list.json`, limitar `realmList.js` hace automáticamente que:
     - El selector de reinos muestre solo esos reinos.
     - `Realms.getRegionConnectedRealms(region).length` en `Auctions.ts` coincida con el número real de reinos escaneados, haciendo que el `%` de disponibilidad en **Arbitrage Mode** vaya de 0% a 100% correctamente.
     - `fetchOtherRealms()` en `Detail.ts` no dispare decenas de `404` hacia reinos no recolectados.

---

## 4. Pasos manuales del usuario y riesgos

### 4.1 Pasos manuales obligatorios
1. **Crear credenciales de Battle.net**:
   - Ingresar a `https://develop.battle.net/access/clients` con cuenta Battle.net.
   - Crear un nuevo cliente OAuth (redirect URI ficticia ej. `http://localhost`, ya que solo se usa `client_credentials`).
   - Copiar `Client ID` (`BATTLE_NET_KEY`) y `Client Secret` (`BATTLE_NET_SECRET`) al archivo `.env` local (nunca commitear).
2. **Obtener los archivos `.db2` del cliente de WoW**:
   - Descargar los 26 `.db2` base (`enUS`, más los 5 `.db2` por cada idioma extra deseado) para el build actual de WoW Retail (ya sea extrayéndolos de la carpeta local de WoW con una herramienta CASC o descargándolos desde `wago.tools/db2`) y ubicarlos en `shatari-data/current/<locale>/DBFilesClient/`.
   - Clonar `https://github.com/wowdev/WoWDBDefs` junto al proyecto (`../dbdefs`).
   - Ejecutar la compilación inicial de `shatari-data` para generar los JSON base.
3. **Configurar región y reinos**:
   - Definir en `.env` la región objetivo (`us`, `eu`, etc.) y la lista de 5–15 reinos conectados deseados.
4. **Levantar servicios y esperar primer ciclo**:
   - Ejecutar `docker compose up -d` (o script local), verificar logs de `collector` hasta que complete el primer snapshot de cada reino y ejecute el primer `updateDeals` (puede tardar 5–20 minutos en el primer arranque).

### 4.2 Riesgos y mitigaciones

| Riesgo | Impacto | Mitigación |
| :--- | :--- | :--- |
| **Arranque sin historial ("cold start")** | Los gráficos de 14 días, historial diario y fechas "Last Seen" comienzan vacíos porque la API de Blizzard solo entrega el snapshot vigente. | Dejar corriendo el recolector en segundo plano continuamente; tras 24–72 h ya habrá tendencias horarias y en 14 días la ventana completa. |
| **Cambios de parche / expansión en WoW** | Nuevos ítems, nuevos `ItemBonus` o cambios de layout en `.db2` rompen o desactualizan precios por `itemLevel` y sufijos. | Al salir parche mayor, actualizar `WoWDBDefs`, bajar nuevos `.db2`, revisar `SQUISH_PATCH` / `PLAYER_LEVEL_CAP` / `VARIATION_EXPANSION_CUTOFF` y re-ejecutar `shatari-data`. |
| **Omisión de `Content-Encoding: gzip` o CSP en Nginx** | Error `Unknown data version` en consola o bloqueo total de scripts/estilos en producción local. | Usar la configuración Nginx provista con `Content-Encoding: gzip` en `/data/`, rewrite de `/data/cached/`, y CSP ajustada a `'self'` en `index.html`. |
| **Rate limits de Battle.net API (429)** | Si se intenta recolectar demasiados reinos o regiones completas desde una IP doméstica, Blizzard puede limitar temporalmente. | Acotar a 1 región y 5–15 reinos; mantener `CONCURRENT_REALM_LIMIT <= 4`. |
| **Degradación de I/O e inodos en Windows/macOS** | Cientos de miles de archivos `.bin` pequeños en bind mounts de Docker Desktop (NTFS/VirtioFS) vuelven muy lento el escaneo. | Usar Docker named volume nativo (dentro de WSL2 en Windows) o correr nativamente en Linux/WSL2. |
| **Dependencia externa de Wowhead para tooltips/iconos** | Sin conexión a `wow.zamimg.com` / `wowhead.com`, la interfaz funciona pero no muestra iconos ni tooltips de ítems. | Requiere salida HTTPS normal del navegador hacia Wowhead (los precios e historial siguen siendo 100% locales). |
| **Desajuste entre `realm-list.json` y reinos recolectados** | Porcentajes incorrectos en Arbitrage Mode y ráfagas de `404` en `Detail.ts` (`fetchOtherRealms`). | Filtrar siempre en `realmList.js` para que `shatari` y `shatari-front` compartan exactamente la misma lista de reinos. |

---

## 5. Simplificación final aplicada para Windows 10/11 (paquete `undermine-local-windows.zip`)

De acuerdo con la aclaración del usuario (Windows 10/11, solo región **US**, todos los reinos conectados de US, foco en escaneo actual y **Arbitrage Mode** sin necesidad de historial largo ni Docker):

1. **Sin Docker ni Nginx**:
   - Reemplazado Nginx por `server.js` (HTTP puro en Node.js sin dependencias externas) escuchando en `http://127.0.0.1:3000` (configurable vía `PORT`), con `Content-Encoding: gzip` en `/data/`, rewrite `/data/cached/*` -> `/data/*`, soporte de `Range` (`206 Partial Content`) y `HEAD`, servicio de `/json/realms/*` desde `backend/realms/` y respuesta `{}` (`200 OK`) para `items.bound.json` / `names.bound.*.json` ausentes.
2. **Sin PHP, WoWDBDefs ni extracción manual de DB2 en el PC del usuario**:
   - Los 71 `.db2` del build **`12.1.7.71263`** se descargaron desde `wago.tools` en la VM, se compilaron con `shatari-data` + `WoWDBDefs` (130,446 ítems, mascotas, bonuses, calidades y 10 idiomas) y los JSON generados ya van empaquetados en `frontend/json/mainline/` y `backend/game/mainline/`.
3. **Frontend precompilado y parcheado (`frontend/dist/`)**:
   - `Account.ts` fuerza `isPaid = () => true` y `data-account="paid"` sin consultar `/account/user`.
   - `index.html` y `main.scss` ajustan la CSP para `'self'` (`localhost`) + Wowhead/Zamimg y eliminan los overlays de Patreon.
   - `Locales.ts` filtra `loadGlobalStrings()` a `mainline` (sin `forever`) y agrega fallback en `getFactionNames()`/`getPopulationNames()`.
   - `Realms.ts` restringe `REGIONS` a `['us']`.
4. **Backend (`backend/`) simplificado para Windows y escaneo continuo**:
   - Solo `REGION_US` en `main.js` y `realmList.js`; eliminados `addon.js`, `addon.curse.js`, `interfaceVersions.js`, `luaQuote.js`, `api/`, pingbacks externos y `state.free.bin`.
   - `MAX_HISTORY = 2 * MS_DAY`, intervalo de reescaneo continuo configurable con `SCAN_INTERVAL_MINUTES` (por defecto 60 min), inicialización de `global/state.bin`, `region-us.bin` y `deals-us.bin` vacíos al arrancar para evitar 404 iniciales, y actualización inmediata de `updateDeals('us')` al terminar cada ronda con cambios.
   - `runOnce.js` adaptado a named pipes en Windows (`\\.\pipe\shatari-...`) y `shatariWriter.js` con reintentos ante `EPERM`/`EBUSY`.
5. **Launcher y documentación**:
   - `start.bat` (en español, CRLF) verifica Node.js, pide una única vez `BATTLE_NET_KEY` y `BATTLE_NET_SECRET` (guardándolos en `credentials`), instala dependencias en `backend/`, descarga `realm-list.json` de US si falta, arranca `server.js`, abre `http://localhost:3000` y ejecuta `backend/src/main.js` en consola.
   - `README.md` en español con pasos para crear el cliente OAuth en `https://develop.battle.net/`.

## 6. Cambio de modelo: escaneo bajo demanda con botón "Scan" (Fase 3)

El escaneo completo de US es lento, así que `start.bat` ya **no escanea solo** ni abre la ventana del escáner continuo. En su lugar:

1. **Backend (`backend/src/main.js`)**: nuevos modos `init` (crea `global/*.bin` vacíos) y `scan --realms all|id1,id2 [--commodities]`: una sola pasada que reutiliza `processConnectedRealm` (ahora devuelve `updated`/`unchanged`/`error`), el pool `Runner` (4 reinos en paralelo), `realmProcess.js` y `updateDeals('us')` al final (también tras cancelar). Sin timers de reintento (`setPendingTimer` es no-op en modo scan). Reporta progreso por IPC (`process.send`), acepta `{action:'cancel'}` por IPC (termina los reinos en curso), usa el mismo candado `RunOnce('shatari')` (código de salida 3 si ya hay otro escáner) y guarda `backend/scan-history.json` (hora por reino).
2. **`server.js` + `scan-control.js`**: API solo loopback (socket, cabecera `Host` y `Origin` verificados, `Content-Type: application/json` en POST): `GET /api/scan/status`, `POST /api/scan` (`{realms:'all'|[connectedIds], commodities}`; 409 si ya hay un escaneo, 400 si ids inválidos), `POST /api/scan/cancel`. Lanza el backend con `child_process.fork` y IPC. El estado incluye progreso por reino y la cobertura (reinos con `state.bin`, hora de cada uno desde `scan-history.json` con mtime como respaldo). `AUTO_SCAN_MINUTES` activa un temporizador opcional del lado del servidor (por defecto desactivado).
3. **Front (`ScanState.ts`, `Scan.ts`, `index.html`, `main.scss`)**: botón **Scan** junto a Search y panel en español con modos (todos, solo mi reino, nunca escaneados, nunca o >1 h, selección manual con buscador y multiselección), opción de commodities (desactivada por defecto), barra de progreso, cancelar, "escaneado hace X" por reino y una línea de cobertura bajo la barra superior que aclara que el Arbitrage Mode solo cubre los reinos escaneados. Al terminar un escaneo se invalidan las cachés de `Auctions` y se repite la búsqueda. El porcentaje de arbitraje usa el número de reinos escaneados como denominador. Buscar en un reino sin datos muestra un aviso y abre el panel. Corrección en `Progress.fetch`: conserva `Last-Modified` (antes se perdía y el estado cacheado nunca se refrescaba).
4. **Verificación**: ver informe final (pruebas sintéticas con API de Blizzard simulada; sin probar contra la API real ni en Windows real).
