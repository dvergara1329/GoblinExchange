const http = require('http');
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const zlib = require('zlib');
const {promisify} = require('util');
const {spawnSync} = require('child_process');
const Scan = require('./scan-control');
const Constants = require('./backend/src/constants');
const RealmList = require('./backend/src/realmList');

const gunzipAsync = promisify(zlib.gunzip);
const REALM_SUMMARY_CACHE_LIMIT = 120;
const realmSummaryCache = new Map();
const ITEM_BIN_RE = /^(\d+)\/(?:pet\/)?\d+\/(\d+)(?:-(\d+)(?:-(\d+))?)?\.bin$/;

const HOSTS = (process.env.HOST ? [process.env.HOST] : ['127.0.0.1', '::1']);
const PORT = parseInt(process.env.PORT || '3000', 10) || 3000;

const ROOT_DIR = __dirname;
const DIST_DIR = path.resolve(ROOT_DIR, 'frontend', 'dist');
const JSON_DIR = path.resolve(ROOT_DIR, 'frontend', 'json');
const REALMS_DIR = path.resolve(ROOT_DIR, 'backend', 'realms');
const DATA_DIR = path.resolve(ROOT_DIR, 'backend', 'data');
const SETTINGS_FILE = path.resolve(DATA_DIR, 'settings.json');

const MIME_TYPES = {
    '.html': 'text/html; charset=utf-8',
    '.js': 'application/javascript; charset=utf-8',
    '.mjs': 'application/javascript; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.json': 'application/json; charset=utf-8',
    '.map': 'application/json; charset=utf-8',
    '.svg': 'image/svg+xml',
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.webp': 'image/webp',
    '.gif': 'image/gif',
    '.ico': 'image/x-icon',
    '.woff': 'font/woff',
    '.woff2': 'font/woff2',
    '.ttf': 'font/ttf',
    '.txt': 'text/plain; charset=utf-8',
    '.bin': 'application/octet-stream',
};

function safeResolve(baseDir, relUrlPath) {
    let decoded;
    try {
        decoded = decodeURIComponent(relUrlPath);
    } catch {
        return null;
    }
    const cleanRel = decoded.replace(/^\/+/, '');
    const resolved = path.resolve(baseDir, cleanRel);
    if (resolved !== baseDir && !resolved.startsWith(baseDir + path.sep)) {
        return null;
    }
    return resolved;
}

function parseRange(rangeHeader, fileSize) {
    if (!rangeHeader || !rangeHeader.startsWith('bytes=')) {
        return null;
    }
    const spec = rangeHeader.slice(6).split(',')[0].trim();
    const match = /^(\d*)-(\d*)$/.exec(spec);
    if (!match) {
        return {invalid: true};
    }
    let start = match[1] === '' ? null : parseInt(match[1], 10);
    let end = match[2] === '' ? null : parseInt(match[2], 10);
    if (start === null && end === null) {
        return {invalid: true};
    }
    if (start === null) {
        start = Math.max(0, fileSize - end);
        end = fileSize - 1;
    } else if (end === null) {
        end = fileSize - 1;
    }
    if (isNaN(start) || isNaN(end) || start > end || start >= fileSize) {
        return {invalid: true};
    }
    end = Math.min(end, fileSize - 1);
    return {start, end};
}

async function getRealmSummaryIndex(realmId) {
    const statePath = path.resolve(DATA_DIR, realmId, 'state.bin');
    let stat;
    try {
        stat = await fsp.stat(statePath);
        if (!stat.isFile()) {
            realmSummaryCache.delete(realmId);
            return null;
        }
    } catch (err) {
        realmSummaryCache.delete(realmId);
        return null;
    }

    const cached = realmSummaryCache.get(realmId);
    if (cached && cached.mtimeMs === stat.mtimeMs) {
        realmSummaryCache.delete(realmId);
        realmSummaryCache.set(realmId, cached);
        return cached;
    }

    let buf;
    try {
        buf = await gunzipAsync(await fsp.readFile(statePath));
    } catch (err) {
        return null;
    }
    if (buf.length < 15) {
        return null;
    }
    const version = buf.readUInt8(0);
    if (version !== 3 && version !== 4 && version !== 5) {
        return null;
    }
    const exactCopper = version >= 5;
    const recordSize = exactCopper ? 22 : 20;
    const realmSnapshotSec = buf.readUInt32LE(1);
    const snapshotsCount = buf.readUInt16LE(9);
    const summaryOffset = 1 + 4 + 4 + 2 + snapshotsCount * 4;
    if (summaryOffset + 4 > buf.length) {
        return null;
    }
    const summaryCount = buf.readUInt32LE(summaryOffset);
    const recordsStart = summaryOffset + 4;
    if (recordsStart + summaryCount * recordSize > buf.length) {
        return null;
    }

    const entry = {
        mtimeMs: stat.mtimeMs,
        mtimeUtc: stat.mtime.toUTCString(),
        version,
        exactCopper,
        recordSize,
        realmSnapshotSec,
        buf,
        recordsStart,
        summaryCount,
    };
    realmSummaryCache.set(realmId, entry);
    if (realmSummaryCache.size > REALM_SUMMARY_CACHE_LIMIT) {
        const oldestKey = realmSummaryCache.keys().next().value;
        realmSummaryCache.delete(oldestKey);
    }

    return entry;
}

function parseItemBinRel(rel) {
    const match = ITEM_BIN_RE.exec(rel);
    if (!match) {
        return null;
    }
    return {
        realmId: match[1],
        itemId: parseInt(match[2], 10),
        itemLevel: match[3] ? parseInt(match[3], 10) : 0,
        itemSuffix: match[4] ? parseInt(match[4], 10) : 0,
    };
}

function findRealmSummaryRecord(index, itemId, itemLevel, itemSuffix) {
    const {buf, recordsStart, summaryCount, recordSize, exactCopper} = index;
    for (let i = 0, pos = recordsStart; i < summaryCount; i++, pos += recordSize) {
        if (
            buf.readUInt32LE(pos) === itemId &&
            buf.readUInt16LE(pos + 4) === itemLevel &&
            buf.readUInt16LE(pos + 6) === itemSuffix
        ) {
            return {
                snapshotSec: buf.readUInt32LE(pos + 8),
                priceCopper: exactCopper
                    ? Constants.readUInt48LE(buf, pos + 12)
                    : buf.readUInt32LE(pos + 12) * Constants.COPPER_SILVER,
                quantity: buf.readUInt32LE(pos + (exactCopper ? 18 : 16)),
            };
        }
    }
    return null;
}

function sendSynthesizedItemState(req, res, index, record) {
    const out = Buffer.alloc(23);
    out.writeUInt8(6, 0);
    out.writeUInt32LE(record.snapshotSec, 1);
    Constants.writeUInt48LE(out, record.priceCopper, 5);
    out.writeUInt32LE(record.quantity, 11);

    const gz = zlib.gzipSync(out);
    res.writeHead(200, {
        'Content-Type': 'application/octet-stream',
        'Content-Encoding': 'gzip',
        'Content-Length': gz.length,
        'Last-Modified': index.mtimeUtc,
        'Cache-Control': 'no-store',
    });
    if (req.method === 'HEAD') {
        res.end();
    } else {
        res.end(gz);
    }
}

/**
 * In fast scan mode, per-item .bin files are not written. Synthesize a minimal v6 ItemState
 * (current price in exact copper, quantity, snapshot; empty listings/history) from
 * <realmId>/state.bin so Detail view's Base Stats and Current Regional Prices table keep working seamlessly.
 */
async function tryServeItemFallback(req, res, rel) {
    const parsed = parseItemBinRel(rel);
    if (!parsed) {
        return false;
    }

    const index = await getRealmSummaryIndex(parsed.realmId);
    if (!index) {
        return false;
    }

    const record = findRealmSummaryRecord(index, parsed.itemId, parsed.itemLevel, parsed.itemSuffix);
    if (!record) {
        return false;
    }

    sendSynthesizedItemState(req, res, index, record);
    return true;
}

/**
 * When a user previously scanned with --history (or an older build that always wrote per-item
 * .bin files) and later runs fast scans, the old per-item .bin stays on disk with outdated
 * price/quantity while state.bin has newer data. Prefer the fresher state.bin summary whenever
 * the on-disk .bin is provably stale, while keeping rich .bin files intact when they match.
 */
async function tryServeFresherItemFromState(req, res, filePath, stat, rel) {
    const parsed = parseItemBinRel(rel);
    if (!parsed) {
        return false;
    }

    const index = await getRealmSummaryIndex(parsed.realmId);
    if (!index || index.mtimeMs <= stat.mtimeMs) {
        return false;
    }

    const record = findRealmSummaryRecord(index, parsed.itemId, parsed.itemLevel, parsed.itemSuffix);
    if (!record) {
        return false;
    }

    let buf;
    try {
        buf = await gunzipAsync(await fsp.readFile(filePath));
    } catch {
        return false;
    }
    if (buf.length < 13) {
        return false;
    }

    const binVersion = buf.readUInt8(0);
    const binExactCopper = binVersion >= 6;
    if (binExactCopper && buf.length < 15) {
        return false;
    }
    const binSnapshotSec = buf.readUInt32LE(1);
    const binPriceCopper = binExactCopper
        ? Constants.readUInt48LE(buf, 5)
        : buf.readUInt32LE(5) * Constants.COPPER_SILVER;
    const binQuantity = buf.readUInt32LE(binExactCopper ? 11 : 9);

    const isStale =
        (record.snapshotSec > binSnapshotSec && (record.priceCopper !== binPriceCopper || record.quantity !== binQuantity)) ||
        (index.exactCopper && !binExactCopper && record.priceCopper !== binPriceCopper) ||
        (index.realmSnapshotSec > binSnapshotSec && record.quantity === 0 && binQuantity > 0);
    if (!isStale) {
        return false;
    }

    sendSynthesizedItemState(req, res, index, record);
    return true;
}

async function serveFile(req, res, filePath, options = {}) {
    let stat;
    try {
        stat = await fsp.stat(filePath);
        if (!stat.isFile()) {
            res.writeHead(404, {'Content-Type': 'text/plain; charset=utf-8'});
            res.end('Not Found');
            return;
        }
    } catch (err) {
        if (err.code === 'ENOENT') {
            if (options.itemFallbackRel && await tryServeItemFallback(req, res, options.itemFallbackRel)) {
                return;
            }
            if (options.fallbackEmptyJson) {
                const body = Buffer.from('{}');
                res.writeHead(200, {
                    'Content-Type': 'application/json; charset=utf-8',
                    'Content-Length': body.length,
                    'Cache-Control': 'no-cache',
                });
                if (req.method === 'HEAD') {
                    res.end();
                } else {
                    res.end(body);
                }
                return;
            }
            res.writeHead(404, {'Content-Type': 'text/plain; charset=utf-8'});
            res.end('Not Found');
            return;
        }
        res.writeHead(500, {'Content-Type': 'text/plain; charset=utf-8'});
        res.end('Internal Server Error');
        return;
    }

    if (options.itemFallbackRel && await tryServeFresherItemFromState(req, res, filePath, stat, options.itemFallbackRel)) {
        return;
    }

    const ext = path.extname(filePath).toLowerCase();
    const contentType = options.contentType || MIME_TYPES[ext] || 'application/octet-stream';
    const cacheControl = options.cacheControl || 'no-cache';
    const lastModified = stat.mtime.toUTCString();
    const etag = `W/"${stat.size}-${Math.floor(stat.mtimeMs)}"`;
    const headers = {
        'Content-Type': contentType,
        'Last-Modified': lastModified,
        'ETag': etag,
        'Accept-Ranges': 'bytes',
        'Cache-Control': cacheControl,
    };
    if (options.contentEncoding) {
        headers['Content-Encoding'] = options.contentEncoding;
    }

    if (cacheControl !== 'no-store' && !req.headers.range) {
        const ifNoneMatch = req.headers['if-none-match'];
        let notModified = false;
        if (ifNoneMatch) {
            const tags = ifNoneMatch.split(',').map(t => t.trim());
            notModified = tags.includes('*') || tags.includes(etag) || tags.includes(etag.slice(2));
        } else if (req.headers['if-modified-since']) {
            const ims = Date.parse(req.headers['if-modified-since']);
            if (Number.isFinite(ims) && Math.floor(stat.mtimeMs / 1000) * 1000 <= ims) {
                notModified = true;
            }
        }
        if (notModified) {
            res.writeHead(304, {
                'ETag': etag,
                'Last-Modified': lastModified,
                'Cache-Control': cacheControl,
            });
            res.end();
            return;
        }
    }

    const range = parseRange(req.headers.range, stat.size);
    if (range?.invalid) {
        res.writeHead(416, {'Content-Range': `bytes */${stat.size}`});
        res.end();
        return;
    }

    if (range) {
        const chunkSize = range.end - range.start + 1;
        headers['Content-Range'] = `bytes ${range.start}-${range.end}/${stat.size}`;
        headers['Content-Length'] = chunkSize;
        res.writeHead(206, headers);
        if (req.method === 'HEAD') {
            res.end();
            return;
        }
        const stream = fs.createReadStream(filePath, {start: range.start, end: range.end});
        stream.on('error', () => {
            if (!res.headersSent) {
                res.writeHead(500);
            }
            res.end();
        });
        stream.pipe(res);
        return;
    }

    headers['Content-Length'] = stat.size;
    res.writeHead(200, headers);
    if (req.method === 'HEAD') {
        res.end();
        return;
    }
    const stream = fs.createReadStream(filePath);
    stream.on('error', () => {
        if (!res.headersSent) {
            res.writeHead(500);
        }
        res.end();
    });
    stream.pipe(res);
}

const ALLOWED_HOSTS = new Set([`localhost:${PORT}`, `127.0.0.1:${PORT}`, `[::1]:${PORT}`]);

function isLoopbackSocket(req) {
    const addr = req.socket.remoteAddress;

    return addr === '127.0.0.1' || addr === '::1' || addr === '::ffff:127.0.0.1';
}

function sendJson(res, status, body) {
    const data = Buffer.from(JSON.stringify(body));
    res.writeHead(status, {
        'Content-Type': 'application/json; charset=utf-8',
        'Content-Length': data.length,
        'Cache-Control': 'no-store',
    });
    res.end(data);
}

function readJsonBody(req) {
    return new Promise((resolve, reject) => {
        const chunks = [];
        let size = 0;
        req.on('data', chunk => {
            size += chunk.length;
            if (size > 64 * 1024) {
                reject(new Scan.ApiError(413, 'Cuerpo demasiado grande.'));
                req.destroy();
                return;
            }
            chunks.push(chunk);
        });
        req.on('end', () => {
            try {
                resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {});
            } catch (e) {
                reject(new Scan.ApiError(400, 'JSON invalido.'));
            }
        });
        req.on('error', reject);
    });
}

async function readSettingsFile() {
    try {
        const raw = await fsp.readFile(SETTINGS_FILE, 'utf8');
        const parsed = JSON.parse(raw);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
            return parsed;
        }
    } catch (err) {
        if (err && err.code !== 'ENOENT') {
            console.error('[settings] No se pudo leer settings.json:', err.message);
        }
    }

    return {};
}

async function writeSettingsFile(settings) {
    if (!settings || typeof settings !== 'object' || Array.isArray(settings)) {
        throw new Scan.ApiError(400, 'El cuerpo de configuracion debe ser un objeto JSON.');
    }
    await fsp.mkdir(DATA_DIR, {recursive: true});
    const tmpPath = `${SETTINGS_FILE}.atomicWrite.${process.pid}.${Date.now()}`;
    const payload = JSON.stringify(settings, null, 2) + '\n';
    await fsp.writeFile(tmpPath, payload, 'utf8');
    try {
        await fsp.rename(tmpPath, SETTINGS_FILE);
    } catch (err) {
        try {
            await fsp.unlink(tmpPath);
        } catch {}
        throw err;
    }
}

async function handleApi(req, res, pathname) {
    try {
        // Only this machine may drive scans: check the socket, the Host header (DNS rebinding) and the Origin (CSRF).
        if (!isLoopbackSocket(req) || !ALLOWED_HOSTS.has((req.headers.host || '').toLowerCase())) {
            throw new Scan.ApiError(403, 'Acceso denegado: la API solo acepta conexiones locales.');
        }
        if (req.headers.origin) {
            let originHost = '';
            try {
                originHost = new URL(req.headers.origin).host.toLowerCase();
            } catch (e) {
                // Falls through to the denial below.
            }
            if (!ALLOWED_HOSTS.has(originHost)) {
                throw new Scan.ApiError(403, 'Origen no permitido.');
            }
        }

        if (pathname === '/api/settings') {
            if (req.method === 'GET' || req.method === 'HEAD') {
                return sendJson(res, 200, await readSettingsFile());
            }
            if (req.method === 'POST') {
                if (!/^application\/json\b/i.test(req.headers['content-type'] || '')) {
                    throw new Scan.ApiError(415, 'Se requiere Content-Type: application/json.');
                }
                const body = await readJsonBody(req);
                await writeSettingsFile(body);
                await Scan.reloadAutoConfig(body);
                return sendJson(res, 200, {ok: true});
            }
            throw new Scan.ApiError(405, 'Metodo no permitido.');
        }

        if (pathname === '/api/scan/probe' && req.method === 'POST') {
            if (!/^application\/json\b/i.test(req.headers['content-type'] || '')) {
                throw new Scan.ApiError(415, 'Se requiere Content-Type: application/json.');
            }
            const body = await readJsonBody(req);
            const auto = await Scan.probeNow(body.region);
            return sendJson(res, 200, {ok: true, auto});
        }

        if (pathname === '/api/deals/rebuild' && req.method === 'POST') {
            const body = await readJsonBody(req);
            const result = await Scan.rebuildDealsNow(body.region);
            realmSummaryCache.clear();
            return sendJson(res, 200, result);
        }

        if (pathname === '/api/scan/status' && (req.method === 'GET' || req.method === 'HEAD')) {
            const urlObj = new URL(req.url, `http://localhost:${PORT}`);
            const region = urlObj.searchParams.get('region') || 'us';
            return sendJson(res, 200, await Scan.getStatus(region));
        }

        if (req.method === 'POST' && (pathname === '/api/scan' || pathname === '/api/scan/cancel' || pathname === '/api/scan/clear')) {
            if (!/^application\/json\b/i.test(req.headers['content-type'] || '')) {
                throw new Scan.ApiError(415, 'Se requiere Content-Type: application/json.');
            }
            const body = await readJsonBody(req);
            if (pathname === '/api/scan/cancel') {
                return sendJson(res, 200, Scan.cancel());
            }
            if (pathname === '/api/scan/clear') {
                const result = await Scan.clear({
                    region: body.region,
                    realms: body.realms,
                    commodities: body.commodities,
                    onFinished: () => realmSummaryCache.clear(),
                });
                realmSummaryCache.clear();

                return sendJson(res, 202, result);
            }

            if (body.clean) {
                realmSummaryCache.clear();
            }

            return sendJson(res, 202, await Scan.start({
                region: body.region,
                realms: body.realms,
                commodities: !!body.commodities,
                concurrency: body.concurrency,
                history: !!body.history,
                categories: body.categories,
                clean: !!body.clean,
            }));
        }

        throw new Scan.ApiError(404, 'Ruta de API desconocida.');
    } catch (err) {
        if (err instanceof Scan.ApiError) {
            return sendJson(res, err.status, {error: err.message});
        }
        console.error('[api] Error inesperado:', err);

        return sendJson(res, 500, {error: 'Error interno del servidor.'});
    }
}

const requestHandler = async (req, res) => {
    if (req.url.split('?')[0].startsWith('/api/')) {
        return handleApi(req, res, req.url.split('?')[0]);
    }

    if (req.method !== 'GET' && req.method !== 'HEAD') {
        res.writeHead(405, {'Content-Type': 'text/plain; charset=utf-8'});
        res.end('Method Not Allowed');
        return;
    }

    let pathname;
    try {
        pathname = new URL(req.url, `http://localhost:${PORT}`).pathname;
    } catch {
        res.writeHead(400, {'Content-Type': 'text/plain; charset=utf-8'});
        res.end('Bad Request');
        return;
    }

    // Rewrite /data/cached/... -> /data/...
    if (pathname.startsWith('/data/cached/')) {
        pathname = '/data/' + pathname.slice('/data/cached/'.length);
    }

    if (pathname.startsWith('/data/')) {
        const rel = pathname.slice('/data/'.length);
        const filePath = safeResolve(DATA_DIR, rel);
        if (!filePath) {
            res.writeHead(403, {'Content-Type': 'text/plain; charset=utf-8'});
            res.end('Forbidden');
            return;
        }
        await serveFile(req, res, filePath, {
            contentType: 'application/octet-stream',
            contentEncoding: 'gzip',
            cacheControl: 'no-store',
            itemFallbackRel: rel,
        });
        return;
    }

    if (pathname === '/json/realms/realms-seed.json') {
        await serveFile(req, res, path.resolve(ROOT_DIR, 'backend', 'realms-seed.json'), {
            contentType: 'application/json; charset=utf-8',
            cacheControl: 'no-cache',
        });
        return;
    }

    if (pathname.startsWith('/json/realms/')) {
        const rel = pathname.slice('/json/realms/'.length);
        const filePath = safeResolve(REALMS_DIR, rel);
        if (!filePath) {
            res.writeHead(403, {'Content-Type': 'text/plain; charset=utf-8'});
            res.end('Forbidden');
            return;
        }
        await serveFile(req, res, filePath, {
            contentType: 'application/json; charset=utf-8',
            cacheControl: 'no-cache',
        });
        return;
    }

    if (pathname.startsWith('/json/')) {
        const rel = pathname.slice('/json/'.length);
        const filePath = safeResolve(JSON_DIR, rel);
        if (!filePath) {
            res.writeHead(403, {'Content-Type': 'text/plain; charset=utf-8'});
            res.end('Forbidden');
            return;
        }
        const isOptionalBound = /^(mainline|forever)\/(items|names)\.bound(\.[a-z]{4})?\.json$/.test(rel);
        await serveFile(req, res, filePath, {
            contentType: 'application/json; charset=utf-8',
            cacheControl: 'no-cache',
            fallbackEmptyJson: isOptionalBound,
        });
        return;
    }

    const rel = pathname === '/' ? 'index.html' : pathname.slice(1);
    const filePath = safeResolve(DIST_DIR, rel);
    if (!filePath) {
        res.writeHead(403, {'Content-Type': 'text/plain; charset=utf-8'});
        res.end('Forbidden');
        return;
    }

    await serveFile(req, res, filePath, {
        cacheControl: rel === 'index.html' ? 'no-cache' : 'public, max-age=3600',
    });
};

const URL_LOCAL = `http://localhost:${PORT}`;
let listening = 0;
let pending = HOSTS.length;

function fatalPortError(err, host) {
    if (err.code === 'EADDRINUSE') {
        console.error('');
        console.error(`[ERROR] El puerto ${PORT} ya esta en uso (${host}).`);
        console.error('Otro programa (o una copia anterior de Undermine Exchange) esta usando ese puerto.');
        console.error('Cierra la otra ventana del servidor o usa otro puerto, por ejemplo:  set PORT=3001  y luego start.bat');
    } else {
        console.error(`[ERROR] No se pudo iniciar el servidor en ${host}:${PORT}: ${err.message}`);
    }
    process.exit(1);
}

function openBrowser() {
    if (process.env.OPEN_BROWSER !== '1') {
        return;
    }
    const {spawn} = require('child_process');
    try {
        if (process.platform === 'win32') {
            spawn('cmd', ['/c', 'start', '""', URL_LOCAL], {stdio: 'ignore', detached: true}).unref();
        } else if (process.platform === 'darwin') {
            spawn('open', [URL_LOCAL], {stdio: 'ignore', detached: true}).unref();
        } else {
            spawn('xdg-open', [URL_LOCAL], {stdio: 'ignore', detached: true}).on('error', () => {}).unref();
        }
    } catch (e) {
        console.log(`No se pudo abrir el navegador automaticamente. Abre manualmente: ${URL_LOCAL}`);
    }
}

function ensureInitialData() {
    const needed = [
        'global/state.bin',
        'global/region-us.bin',
        'global/deals-us.bin',
        'global/region-usf.bin',
        'global/deals-usf.bin',
    ];
    if (!needed.every(rel => fs.existsSync(path.join(DATA_DIR, rel)))) {
        const result = spawnSync(process.execPath, [path.join(ROOT_DIR, 'backend', 'src', 'main.js'), 'init'], {
            cwd: path.join(ROOT_DIR, 'backend'),
            stdio: 'inherit',
        });
        if (result.status !== 0) {
            console.error('[AVISO] No se pudieron crear los archivos de datos iniciales (backend/data/global). Se reintentara al escanear.');
        }
    }

    RealmList.ensureForeverRealmsOnDisk(REALMS_DIR)
        .then(updated => {
            if (updated) {
                console.log('[realms] Se agregaron los mercados de WoW Forever (usf) a backend/realms/realm-list.json.');
                Scan.reloadAutoConfig();
            }
        })
        .catch(err => {
            console.error('[AVISO] No se pudo actualizar la lista de mercados de WoW Forever:', err?.message ?? err);
        });
}

function onAllBound() {
    if (!listening) {
        console.error('[ERROR] No se pudo escuchar en ninguna direccion local.');
        process.exit(1);
    }
    console.log('');
    console.log(`Servidor escuchando en ${URL_LOCAL}  (tambien http://127.0.0.1:${PORT})`);
    console.log('Deja esta ventana abierta mientras uses la pagina. Cierrala para detener el servidor.');
    console.log('');
    ensureInitialData();
    Scan.startAutoScan();
    openBrowser();
}

HOSTS.forEach((host, index) => {
    const server = http.createServer(requestHandler);
    server.on('error', err => {
        const optionalV6 = host === '::1' && !process.env.HOST;
        if (optionalV6 && err.code !== 'EADDRINUSE') {
            // IPv6 loopback not available on this machine; IPv4 is enough.
            if (--pending === 0) {
                onAllBound();
            }
            return;
        }
        fatalPortError(err, host);
    });
    server.listen({port: PORT, host, ipv6Only: host === '::1'}, () => {
        listening++;
        console.log(`Escuchando en ${host}:${PORT}`);
        if (--pending === 0) {
            onAllBound();
        }
    });
});

process.on('exit', () => Scan.stopForShutdown());
process.on('SIGINT', () => process.exit(0));
process.on('SIGTERM', () => process.exit(0));
