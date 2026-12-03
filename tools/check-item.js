#!/usr/bin/env node
'use strict';

const fs = require('fs');
const path = require('path');
const http = require('http');
const https = require('https');
const zlib = require('zlib');

const ROOT_DIR = path.resolve(__dirname, '..');
const DATA_DIR = path.resolve(ROOT_DIR, 'backend', 'data');
const REALMS_DIR = path.resolve(ROOT_DIR, 'backend', 'realms');
const SEED_REALMS_PATH = path.resolve(ROOT_DIR, 'backend', 'realms-seed.json');
const SCAN_HISTORY_PATH = path.resolve(ROOT_DIR, 'backend', 'scan-history.json');
const constants = require(path.resolve(ROOT_DIR, 'backend', 'src', 'constants'));
const {buildForeverRealms} = require(path.resolve(ROOT_DIR, 'backend', 'src', 'realmList'));

const ITEM_PET_CAGE = 82800;
const COPPER_SILVER = 100;
const COPPER_GOLD = 10000;
const MS_SEC = 1000;

const COMMODITY_REALMS = {
    us: 0x7F00,
    eu: 0x7F01,
    tw: 0x7F02,
    kr: 0x7F03,
};

function isForeverRegion(region) {
    return region === 'usf';
}

function getProductForRegion(region) {
    return isForeverRegion(region) ? 'forever' : 'mainline';
}

const BREED_NAMES = {
    3: 'B/B',
    4: 'P/P',
    5: 'S/S',
    6: 'H/H',
    7: 'H/P',
    8: 'P/S',
    9: 'H/S',
    10: 'P/B',
    11: 'S/B',
    12: 'H/B',
};

const QUALITY_NAMES = {
    0: 'Poor',
    1: 'Common',
    2: 'Uncommon',
    3: 'Rare',
    4: 'Epic',
    5: 'Legendary',
};

function printHelp() {
    console.log(`Uso:
  node tools/check-item.js --realm <slug|nombre|connectedId> --item <id|nombre> [--region us|usf] [--product mainline|forever]
  node tools/check-item.js --realm <slug|nombre|connectedId> --pet-species <id|nombre> [--region us]
  node tools/check-item.js <realm> <id o nombre del item/pet> [--region us|usf]

Opciones:
  --realm, -r <valor>        Retail: slug, nombre o connectedId (ej. illidan, Tichondrius, 57, 11)
                             WoW Forever: slug (pve-a, pvp-h, rp-n, hardcore-a), nombre, houseId (111) o ID (36975)
  --item, -i <id|nombre>     ID numerico o nombre del item (ej. 8491, "Venthyr Anima Bottle", "Copper Ore")
  --pet-species, -p <id|nom> ID de especie o nombre de battle pet enjaulada (solo Retail, item 82800)
  --product <mainline|forever> Cliente de WoW (forever selecciona automaticamente --region usf)
  --region <us|usf|eu|tw|kr> Region de Battle.net (por defecto: us; usa usf para WoW Forever Americas)
  --commodity                Retail: consultar /data/wow/auctions/commodities. Forever: solo /commodities de la casa
  --no-commodity             Retail: solo reino conectado. Forever: solo /auctions/{houseId} sin /commodities
  --all-species              Con --item 82800, mostrar todas las especies enjauladas (por defecto top 30)
  --json                     Imprimir salida en formato JSON
  --help, -h                 Mostrar esta ayuda

Ejemplos:
  node tools/check-item.js Illidan "Black Tabby Cat"
  node tools/check-item.js --realm illidan --pet-species 42 --region us
  node tools/check-item.js Tichondrius "Venthyr Anima Bottle"
  node tools/check-item.js --commodity --item 210781 --region us
  node tools/check-item.js --product forever --realm pve-a --item 2770
  node tools/check-item.js --region usf --realm pvp-h --item "Copper Ore"

Credenciales:
  Lee BATTLE_NET_KEY y BATTLE_NET_SECRET de variables de entorno o del archivo "credentials"
  (igual que backend/src/battlenet.js).`);
}

function parseArgs(argv) {
    const opts = {
        realm: null,
        item: null,
        petSpecies: null,
        region: 'us',
        commodityMode: 'auto', // 'auto' | 'force' | 'never'
        allSpecies: false,
        json: false,
        help: false,
        positionals: [],
    };

    for (let i = 0; i < argv.length; i++) {
        const arg = argv[i];
        if (arg === '--help' || arg === '-h') {
            opts.help = true;
        } else if (arg === '--json') {
            opts.json = true;
        } else if (arg === '--all-species') {
            opts.allSpecies = true;
        } else if (arg === '--commodity' || arg === '--commodities') {
            opts.commodityMode = 'force';
        } else if (arg === '--no-commodity' || arg === '--realm-only') {
            opts.commodityMode = 'never';
        } else if (arg === '--realm' || arg === '-r') {
            opts.realm = argv[++i] ?? null;
        } else if (arg.startsWith('--realm=')) {
            opts.realm = arg.slice('--realm='.length);
        } else if (arg === '--item' || arg === '-i') {
            opts.item = argv[++i] ?? null;
        } else if (arg.startsWith('--item=')) {
            opts.item = arg.slice('--item='.length);
        } else if (arg === '--pet-species' || arg === '-p' || arg === '--pet' || arg === '--species') {
            opts.petSpecies = argv[++i] ?? null;
        } else if (arg.startsWith('--pet-species=')) {
            opts.petSpecies = arg.slice('--pet-species='.length);
        } else if (arg === '--region') {
            opts.region = (argv[++i] || 'us').toLowerCase();
        } else if (arg.startsWith('--region=')) {
            opts.region = arg.slice('--region='.length).toLowerCase();
        } else if (arg === '--product') {
            const p = (argv[++i] || 'mainline').toLowerCase();
            if (p === 'forever') {
                opts.region = 'usf';
            }
        } else if (arg.startsWith('--product=')) {
            const p = arg.slice('--product='.length).toLowerCase();
            if (p === 'forever') {
                opts.region = 'usf';
            }
        } else if (arg.startsWith('-')) {
            throw new Error(`Opcion desconocida: ${arg}. Usa --help para ver las opciones.`);
        } else {
            opts.positionals.push(arg);
        }
    }

    if (opts.positionals.length > 0) {
        if (!opts.realm && opts.commodityMode !== 'force' && !opts.item && !opts.petSpecies && opts.positionals.length >= 2) {
            opts.realm = opts.positionals[0];
            opts.targetQuery = opts.positionals.slice(1).join(' ');
        } else if (!opts.item && !opts.petSpecies) {
            opts.targetQuery = opts.positionals.join(' ');
        } else if (!opts.realm) {
            opts.realm = opts.positionals.join(' ');
        }
    }

    return opts;
}

function loadCredentialsFileIfNeeded() {
    if (process.env.BATTLE_NET_KEY && process.env.BATTLE_NET_SECRET) {
        return;
    }
    const candidates = [
        process.env.CREDENTIALS_FILE,
        path.resolve(ROOT_DIR, 'credentials'),
        path.resolve(ROOT_DIR, 'credentials.env'),
    ].filter(Boolean);

    for (const filePath of candidates) {
        try {
            if (!fs.existsSync(filePath)) {
                continue;
            }
            const lines = fs.readFileSync(filePath, 'utf8').split(/\r?\n/);
            for (const rawLine of lines) {
                const line = rawLine.trim();
                if (!line || line.startsWith('#')) {
                    continue;
                }
                const eq = line.indexOf('=');
                if (eq <= 0) {
                    continue;
                }
                const key = line.slice(0, eq).trim();
                let val = line.slice(eq + 1).trim();
                if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
                    val = val.slice(1, -1);
                }
                if ((key === 'BATTLE_NET_KEY' || key === 'BATTLE_NET_SECRET') && !process.env[key] && val) {
                    process.env[key] = val;
                }
            }
            if (process.env.BATTLE_NET_KEY && process.env.BATTLE_NET_SECRET) {
                return;
            }
        } catch {
            // Ignore unreadable file and try next candidate
        }
    }
}

function readJsonIfExists(filePath) {
    try {
        if (!fs.existsSync(filePath)) {
            return null;
        }
        return JSON.parse(fs.readFileSync(filePath, 'utf8'));
    } catch {
        return null;
    }
}

function normalizeText(value) {
    return String(value || '')
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .toLowerCase()
        .replace(/['"`]/g, '')
        .replace(/[^a-z0-9]+/g, ' ')
        .trim();
}

function normalizeSlug(value) {
    return String(value || '')
        .toLowerCase()
        .replace(/['"`]/g, '')
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-+|-+$/g, '');
}

function formatCopper(copper) {
    if (!Number.isFinite(copper) || copper <= 0) {
        return '0c';
    }
    const g = Math.floor(copper / COPPER_GOLD);
    const s = Math.floor((copper % COPPER_GOLD) / COPPER_SILVER);
    const c = Math.floor(copper % COPPER_SILVER);
    const parts = [];
    if (g > 0) {
        parts.push(`${g.toLocaleString('en-US')}g`);
    }
    if (s > 0 || g > 0) {
        parts.push(`${String(s).padStart(g > 0 ? 2 : 1, '0')}s`);
    }
    if (c > 0 || parts.length === 0) {
        parts.push(`${String(c).padStart(parts.length > 0 ? 2 : 1, '0')}c`);
    }
    return parts.join(' ');
}

function formatAge(msTimestamp, refMs = Date.now()) {
    if (!msTimestamp) {
        return 'desconocido';
    }
    const diffSec = Math.round((refMs - msTimestamp) / 1000);
    const sign = diffSec < 0 ? 'en el futuro ' : 'hace ';
    const abs = Math.abs(diffSec);
    if (abs < 60) {
        return `${sign}${abs}s`;
    }
    const mins = Math.floor(abs / 60);
    if (mins < 60) {
        return `${sign}${mins}m ${abs % 60}s`;
    }
    const hours = Math.floor(mins / 60);
    if (hours < 48) {
        return `${sign}${hours}h ${mins % 60}m`;
    }
    const days = Math.floor(hours / 24);
    return `${sign}${days}d ${hours % 24}h`;
}

function formatTimestamp(ms) {
    if (!ms) {
        return 'N/A';
    }
    return `${new Date(ms).toISOString()} (${formatAge(ms)})`;
}

function loadLocalGameMetadata(region = 'us') {
    const product = getProductForRegion(region);
    const gameDir = path.resolve(ROOT_DIR, 'backend', 'game', product);
    const frontendJsonDir = path.resolve(ROOT_DIR, 'frontend', 'json', product);
    const itemsAll = readJsonIfExists(path.join(gameDir, 'items.all.json'));
    const itemsUnbound = readJsonIfExists(path.join(frontendJsonDir, 'items.unbound.json'));
    const locales = ['enus', 'esmx', 'eses'];

    const itemNamesById = {};
    const petNamesBySpecies = {};

    for (const loc of locales) {
        const itemNames = readJsonIfExists(path.join(frontendJsonDir, `names.unbound.${loc}.json`));
        if (itemNames) {
            for (const [id, name] of Object.entries(itemNames)) {
                if (!itemNamesById[id]) {
                    itemNamesById[id] = {primary: name, names: []};
                }
                itemNamesById[id].names.push(name);
            }
        }
        const petNames = readJsonIfExists(path.join(frontendJsonDir, `battlepets.${loc}.json`));
        if (petNames) {
            for (const [speciesId, name] of Object.entries(petNames)) {
                if (!petNamesBySpecies[speciesId]) {
                    petNamesBySpecies[speciesId] = {primary: name, names: []};
                }
                petNamesBySpecies[speciesId].names.push(name);
            }
        }
    }

    return {
        product,
        itemsAll: itemsAll || {},
        itemsUnbound: itemsUnbound || {},
        itemNamesById,
        petNamesBySpecies,
        hasGameData: Boolean(itemsAll || itemsUnbound || Object.keys(itemNamesById).length || Object.keys(petNamesBySpecies).length),
    };
}

function getItemMeta(meta, itemId) {
    const key = String(itemId);
    const allRec = meta.itemsAll[key] || null;
    const unboundRec = meta.itemsUnbound[key] || null;
    const nameRec = meta.itemNamesById[key] || null;
    if (!allRec && !unboundRec && !nameRec) {
        return null;
    }
    const stack = allRec?.stack ?? unboundRec?.stack ?? null;
    const itemClass = allRec?.class ?? unboundRec?.class ?? null;
    const subClass = allRec?.subclass ?? unboundRec?.subclass ?? null;
    return {
        id: itemId,
        name: nameRec?.primary ?? null,
        class: itemClass,
        subclass: subClass,
        stack,
        isCommodityByMeta: stack != null ? stack > 1 : null,
    };
}

function searchByName(meta, query, mode) {
    const normQuery = normalizeText(query);
    if (!normQuery) {
        return {exactPets: [], partialPets: [], exactItems: [], partialItems: []};
    }

    const exactPets = [];
    const partialPets = [];
    const exactItems = [];
    const partialItems = [];

    if (mode !== 'item') {
        for (const [speciesIdStr, rec] of Object.entries(meta.petNamesBySpecies)) {
            const speciesId = parseInt(speciesIdStr, 10);
            const norms = rec.names.map(normalizeText);
            if (norms.includes(normQuery)) {
                exactPets.push({speciesId, name: rec.primary});
            } else if (norms.some(n => n.includes(normQuery))) {
                partialPets.push({speciesId, name: rec.primary});
            }
        }
    }

    if (mode !== 'pet') {
        for (const [itemIdStr, rec] of Object.entries(meta.itemNamesById)) {
            const itemId = parseInt(itemIdStr, 10);
            const norms = rec.names.map(normalizeText);
            const itemMeta = getItemMeta(meta, itemId);
            const entry = {itemId, name: rec.primary, meta: itemMeta};
            if (norms.includes(normQuery)) {
                exactItems.push(entry);
            } else if (norms.some(n => n.includes(normQuery))) {
                partialItems.push(entry);
            }
        }
    }

    return {exactPets, partialPets, exactItems, partialItems};
}

function resolveTarget(opts, meta) {
    // Explicit --pet-species
    if (opts.petSpecies != null) {
        if (/^\d+$/.test(String(opts.petSpecies).trim())) {
            const speciesId = parseInt(opts.petSpecies, 10);
            const petName = meta.petNamesBySpecies[String(speciesId)]?.primary || null;
            return {
                kind: 'pet',
                itemId: ITEM_PET_CAGE,
                petSpeciesId: speciesId,
                label: petName ? `${petName} (pet_species_id=${speciesId})` : `pet_species_id=${speciesId}`,
                itemMeta: getItemMeta(meta, ITEM_PET_CAGE),
                relatedItems: [],
            };
        }
        const hits = searchByName(meta, opts.petSpecies, 'pet');
        if (hits.exactPets.length === 1) {
            const pet = hits.exactPets[0];
            return {
                kind: 'pet',
                itemId: ITEM_PET_CAGE,
                petSpeciesId: pet.speciesId,
                label: `${pet.name} (pet_species_id=${pet.speciesId})`,
                itemMeta: getItemMeta(meta, ITEM_PET_CAGE),
                relatedItems: [],
            };
        }
        const candidates = hits.exactPets.length ? hits.exactPets : hits.partialPets;
        if (candidates.length === 1) {
            const pet = candidates[0];
            return {
                kind: 'pet',
                itemId: ITEM_PET_CAGE,
                petSpeciesId: pet.speciesId,
                label: `${pet.name} (pet_species_id=${pet.speciesId})`,
                itemMeta: getItemMeta(meta, ITEM_PET_CAGE),
                relatedItems: [],
            };
        }
        if (!meta.hasGameData) {
            throw new Error(
                `No existen los JSON locales del juego en frontend/json/mainline/ para buscar "${opts.petSpecies}" por nombre. ` +
                `Pasa el ID numerico directamente con --pet-species <id>.`
            );
        }
        if (candidates.length === 0) {
            throw new Error(`No se encontro ninguna mascota que coincida con "${opts.petSpecies}".`);
        }
        const list = candidates.slice(0, 15).map(c => `  --pet-species ${c.speciesId}  (${c.name})`).join('\n');
        throw new Error(`Nombre ambiguo "${opts.petSpecies}". Elige una especie:\n${list}`);
    }

    // Explicit --item
    if (opts.item != null) {
        if (/^\d+$/.test(String(opts.item).trim())) {
            const itemId = parseInt(opts.item, 10);
            const itemMeta = getItemMeta(meta, itemId);
            return {
                kind: itemId === ITEM_PET_CAGE ? 'pet-cage-all' : 'item',
                itemId,
                petSpeciesId: null,
                label: itemMeta?.name ? `${itemMeta.name} (item=${itemId})` : `item=${itemId}`,
                itemMeta,
                relatedItems: [],
            };
        }
        const hits = searchByName(meta, opts.item, 'item');
        const candidates = hits.exactItems.length ? hits.exactItems : hits.partialItems;
        if (candidates.length === 1) {
            const it = candidates[0];
            return {
                kind: it.itemId === ITEM_PET_CAGE ? 'pet-cage-all' : 'item',
                itemId: it.itemId,
                petSpeciesId: null,
                label: `${it.name} (item=${it.itemId})`,
                itemMeta: it.meta,
                relatedItems: [],
            };
        }
        if (!meta.hasGameData) {
            throw new Error(
                `No existen los JSON locales del juego en frontend/json/mainline/ para buscar "${opts.item}" por nombre. ` +
                `Pasa el ID numerico directamente con --item <id>.`
            );
        }
        if (candidates.length === 0) {
            throw new Error(`No se encontro ningun item que coincida con "${opts.item}".`);
        }
        const list = candidates.slice(0, 15).map(c => `  --item ${c.itemId}  (${c.name})`).join('\n');
        throw new Error(`Nombre ambiguo "${opts.item}". Elige un item:\n${list}`);
    }

    // Positional targetQuery (could be numeric item ID, pet name, or item name)
    if (opts.targetQuery) {
        if (/^\d+$/.test(opts.targetQuery.trim())) {
            const itemId = parseInt(opts.targetQuery.trim(), 10);
            const itemMeta = getItemMeta(meta, itemId);
            return {
                kind: itemId === ITEM_PET_CAGE ? 'pet-cage-all' : 'item',
                itemId,
                petSpeciesId: null,
                label: itemMeta?.name ? `${itemMeta.name} (item=${itemId})` : `item=${itemId}`,
                itemMeta,
                relatedItems: [],
            };
        }

        if (!meta.hasGameData) {
            throw new Error(
                `No existen los JSON locales del juego en frontend/json/mainline/ para buscar "${opts.targetQuery}" por nombre. ` +
                `Pasa el ID numerico directamente con --item <id> o --pet-species <id>.`
            );
        }

        const hits = searchByName(meta, opts.targetQuery, 'both');
        if (hits.exactPets.length === 1) {
            const pet = hits.exactPets[0];
            // Also find any companion item mentioning this name (e.g. "Cat Carrier (Black Tabby)")
            const relatedItems = [...hits.exactItems, ...hits.partialItems]
                .filter(it => it.meta && it.meta.class === 15 && it.meta.subclass === 2)
                .slice(0, 5);
            return {
                kind: 'pet',
                itemId: ITEM_PET_CAGE,
                petSpeciesId: pet.speciesId,
                label: `${pet.name} (pet_species_id=${pet.speciesId})`,
                itemMeta: getItemMeta(meta, ITEM_PET_CAGE),
                relatedItems,
            };
        }
        if (hits.exactItems.length === 1) {
            const it = hits.exactItems[0];
            return {
                kind: it.itemId === ITEM_PET_CAGE ? 'pet-cage-all' : 'item',
                itemId: it.itemId,
                petSpeciesId: null,
                label: `${it.name} (item=${it.itemId})`,
                itemMeta: it.meta,
                relatedItems: [],
            };
        }

        const totalPartial = hits.exactPets.length + hits.exactItems.length + hits.partialPets.length + hits.partialItems.length;
        if (totalPartial === 1) {
            if (hits.partialPets.length === 1) {
                const pet = hits.partialPets[0];
                return {
                    kind: 'pet',
                    itemId: ITEM_PET_CAGE,
                    petSpeciesId: pet.speciesId,
                    label: `${pet.name} (pet_species_id=${pet.speciesId})`,
                    itemMeta: getItemMeta(meta, ITEM_PET_CAGE),
                    relatedItems: [],
                };
            }
            const it = hits.partialItems[0];
            return {
                kind: it.itemId === ITEM_PET_CAGE ? 'pet-cage-all' : 'item',
                itemId: it.itemId,
                petSpeciesId: null,
                label: `${it.name} (item=${it.itemId})`,
                itemMeta: it.meta,
                relatedItems: [],
            };
        }
        if (totalPartial === 0) {
            throw new Error(`No se encontro ningun item ni mascota que coincida con "${opts.targetQuery}".`);
        }

        const lines = [];
        [...hits.exactPets, ...hits.partialPets].slice(0, 10).forEach(p => {
            lines.push(`  --pet-species ${p.speciesId}  [Pet] ${p.name}`);
        });
        [...hits.exactItems, ...hits.partialItems].slice(0, 10).forEach(it => {
            lines.push(`  --item ${it.itemId}  [Item] ${it.name}`);
        });
        throw new Error(`Consulta ambigua "${opts.targetQuery}". Especifica uno:\n${lines.join('\n')}`);
    }

    throw new Error('Debes indicar --item <id|nombre> o --pet-species <id|nombre> (o pasar <realm> <nombre>). Usa --help.');
}

function resolveRealm(realmArg, region) {
    if (isForeverRegion(region)) {
        if (!realmArg) {
            return null;
        }
        const raw = String(realmArg).trim();
        const realmListOnDisk = readJsonIfExists(path.join(REALMS_DIR, 'realm-list.json')) || {};
        let foreverEntries = Object.values(realmListOnDisk).filter(r => r && r.region === region);
        let foreverNames = readJsonIfExists(path.join(REALMS_DIR, 'realm-names.enus.json')) || {};
        if (!foreverEntries.length) {
            const built = buildForeverRealms(region);
            foreverEntries = Object.values(built.realmList);
            foreverNames = built.realmNames.enus || {};
        }

        const wantSlug = normalizeSlug(raw);
        const wantNorm = normalizeText(raw);
        const num = /^\d+$/.test(raw) ? parseInt(raw, 10) : null;

        const match = foreverEntries.find(rec => {
            if (num !== null) {
                return rec.connectedId === num || rec.id === num || rec.houseId === num;
            }
            const name = foreverNames[rec.id]?.name || rec.slug;
            const label = `${name} ${rec.faction || ''}`.trim();
            return (
                normalizeSlug(rec.slug) === wantSlug ||
                normalizeText(name) === wantNorm ||
                normalizeText(label) === wantNorm
            );
        });

        if (!match) {
            const available = foreverEntries.map(r => r.slug).join(', ');
            throw new Error(`No se encontro el mercado de WoW Forever "${realmArg}". Slugs validos: ${available}`);
        }
        const baseName = foreverNames[match.id]?.name || match.slug;
        return {
            connectedId: match.connectedId,
            houseId: match.houseId ?? (match.connectedId - constants.FOREVER_ID_BASE),
            rulesetId: match.rulesetId ?? constants.FOREVER_DEFAULT_QUERY_RULESET_ID,
            ruleset: match.ruleset,
            faction: match.faction,
            upcoming: !!match.upcoming,
            name: `${baseName} (${match.faction || ''})`,
            slug: match.slug,
            connectedNames: [`${baseName} (${match.faction || ''})`],
            isCommodityRealm: false,
            isForever: true,
        };
    }

    const commodityId = COMMODITY_REALMS[region];
    if (!realmArg) {
        return null;
    }

    const raw = String(realmArg).trim();
    if (/^\d+$/.test(raw)) {
        const numericId = parseInt(raw, 10);
        if (numericId === commodityId) {
            return {
                connectedId: commodityId,
                name: `${region.toUpperCase()} Commodities`,
                slug: `${region}-commodities`,
                connectedNames: [],
                isCommodityRealm: true,
            };
        }
        const realmList = readJsonIfExists(path.join(REALMS_DIR, 'realm-list.json')) || {};
        const realmNames = readJsonIfExists(path.join(REALMS_DIR, 'realm-names.enus.json')) || {};
        const seed = readJsonIfExists(SEED_REALMS_PATH) || [];

        const group = Object.values(realmList).filter(r => r && r.region === region && r.connectedId === numericId);
        if (group.length > 0) {
            const connectedNames = group.map(r => realmNames[r.id]?.name || r.slug);
            return {
                connectedId: numericId,
                name: connectedNames[0],
                slug: group[0].slug,
                connectedNames,
                isCommodityRealm: false,
            };
        }
        // Maybe the user passed a child realm ID that maps to a different connectedId
        const byRealmId = realmList[String(numericId)];
        if (byRealmId && byRealmId.region === region) {
            const cid = byRealmId.connectedId;
            const connected = Object.values(realmList).filter(r => r && r.region === region && r.connectedId === cid);
            const connectedNames = connected.map(r => realmNames[r.id]?.name || r.slug);
            return {
                connectedId: cid,
                name: realmNames[byRealmId.id]?.name || byRealmId.slug,
                slug: byRealmId.slug,
                connectedNames,
                isCommodityRealm: false,
            };
        }
        const seedRec = seed.find(s => s && s.id === numericId);
        return {
            connectedId: numericId,
            name: seedRec?.name || `Connected Realm ${numericId}`,
            slug: seedRec?.slug || String(numericId),
            connectedNames: seedRec ? [seedRec.name] : [],
            isCommodityRealm: false,
        };
    }

    const wantSlug = normalizeSlug(raw);
    const wantNorm = normalizeText(raw);
    const wantCompact = wantSlug.replace(/-/g, '');

    if (wantSlug === 'commodities' || wantSlug === 'commodity' || wantSlug === `${region}-commodities`) {
        return {
            connectedId: commodityId,
            name: `${region.toUpperCase()} Commodities`,
            slug: `${region}-commodities`,
            connectedNames: [],
            isCommodityRealm: true,
        };
    }

    const realmList = readJsonIfExists(path.join(REALMS_DIR, 'realm-list.json')) || {};
    const realmNames = readJsonIfExists(path.join(REALMS_DIR, 'realm-names.enus.json')) || {};

    for (const rec of Object.values(realmList)) {
        if (!rec || rec.region !== region) {
            continue;
        }
        const recName = realmNames[rec.id]?.name || rec.slug;
        const recSlug = normalizeSlug(rec.slug);
        const recNorm = normalizeText(recName);
        if (
            recSlug === wantSlug ||
            recSlug.replace(/-/g, '') === wantCompact ||
            recNorm === wantNorm
        ) {
            const connected = Object.values(realmList).filter(r => r && r.region === region && r.connectedId === rec.connectedId);
            return {
                connectedId: rec.connectedId,
                name: recName,
                slug: rec.slug,
                connectedNames: connected.map(r => realmNames[r.id]?.name || r.slug),
                isCommodityRealm: false,
            };
        }
    }

    // Fallback to backend/realms-seed.json (available even before realmList.js runs)
    if (region === 'us') {
        const seed = readJsonIfExists(SEED_REALMS_PATH) || [];
        for (const rec of seed) {
            if (!rec) {
                continue;
            }
            const recSlug = normalizeSlug(rec.slug);
            const recNorm = normalizeText(rec.name);
            if (
                recSlug === wantSlug ||
                recSlug.replace(/-/g, '') === wantCompact ||
                recNorm === wantNorm
            ) {
                return {
                    connectedId: rec.id,
                    name: rec.name,
                    slug: rec.slug,
                    connectedNames: [rec.name],
                    isCommodityRealm: false,
                };
            }
        }
    }

    throw new Error(
        `No se encontro el reino "${realmArg}" en region "${region}". ` +
        `Puedes pasar el connected realm ID numerico (ej. --realm 57 para Illidan, --realm 11 para Tichondrius).`
    );
}

function httpRequest(urlString, options = {}) {
    return new Promise((resolve, reject) => {
        const parsed = new URL(urlString);
        const transport = parsed.protocol === 'http:' ? http : https;
        const reqOptions = {
            protocol: parsed.protocol,
            hostname: parsed.hostname,
            port: parsed.port || (parsed.protocol === 'http:' ? 80 : 443),
            path: parsed.pathname + parsed.search,
            method: options.method || 'GET',
            headers: options.headers || {},
        };

        const req = transport.request(reqOptions, res => {
            const chunks = [];
            res.on('data', chunk => chunks.push(chunk));
            res.on('end', () => {
                const rawBuf = Buffer.concat(chunks);
                const enc = (res.headers['content-encoding'] || '').toLowerCase();
                let bodyBuf = rawBuf;
                try {
                    if (enc.includes('gzip')) {
                        bodyBuf = zlib.gunzipSync(rawBuf);
                    } else if (enc.includes('deflate')) {
                        bodyBuf = zlib.inflateSync(rawBuf);
                    } else if (enc.includes('br') && zlib.brotliDecompressSync) {
                        bodyBuf = zlib.brotliDecompressSync(rawBuf);
                    }
                } catch (decompErr) {
                    return reject(new Error(`Error descomprimiendo respuesta HTTP (${enc}): ${decompErr.message}`));
                }
                resolve({
                    status: res.statusCode || 0,
                    headers: res.headers,
                    body: bodyBuf,
                });
            });
        });

        req.on('error', reject);
        req.setTimeout(options.timeoutMs || 60000, () => {
            req.destroy(new Error(`Timeout de red consultando ${urlString}`));
        });
        if (options.body) {
            req.write(options.body);
        }
        req.end();
    });
}

async function httpRequestWithRetry(urlString, options = {}, maxAttempts = 4) {
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
        const res = await httpRequest(urlString, options);
        if ((res.status === 429 || (res.status >= 500 && res.status <= 599)) && attempt < maxAttempts - 1) {
            const retryAfter = Number(res.headers['retry-after']);
            const delayMs = Number.isFinite(retryAfter) && retryAfter >= 0
                ? Math.min(retryAfter * 1000, 15000)
                : Math.min(1000 * (2 ** attempt), 10000);
            await new Promise(r => setTimeout(r, delayMs));
            continue;
        }
        return res;
    }
    throw new Error(`Fallo tras ${maxAttempts} intentos consultando ${urlString}`);
}

async function getOAuthToken() {
    loadCredentialsFileIfNeeded();
    const key = process.env.BATTLE_NET_KEY;
    const secret = process.env.BATTLE_NET_SECRET;
    if (!key || !secret) {
        throw new Error(
            'Faltan BATTLE_NET_KEY y/o BATTLE_NET_SECRET. Configuralos en el archivo "credentials" o en variables de entorno.'
        );
    }

    const oauthUrl = process.env.BATTLE_NET_OAUTH_URL || 'https://us.battle.net/oauth/token';
    const basic = Buffer.from(`${key}:${secret}`).toString('base64');
    const body = 'grant_type=client_credentials';

    const res = await httpRequestWithRetry(oauthUrl, {
        method: 'POST',
        headers: {
            Authorization: `Basic ${basic}`,
            Accept: 'application/json',
            'Content-Type': 'application/x-www-form-urlencoded',
            'Content-Length': Buffer.byteLength(body),
        },
        body,
    });

    if (res.status < 200 || res.status >= 300) {
        const text = res.body.toString('utf8').slice(0, 300);
        throw new Error(`Battle.net OAuth respondio HTTP ${res.status}: ${text}`);
    }

    const parsed = JSON.parse(res.body.toString('utf8'));
    if (!parsed.access_token) {
        throw new Error('Battle.net OAuth no devolvio access_token.');
    }
    return parsed.access_token;
}

async function fetchAuctionsFromBlizzard(token, region, endpointPath) {
    const apiHostRegion = region.substring(0, 2);
    const namespaceSuffix = isForeverRegion(region) ? `forever-${apiHostRegion}` : region;
    const base = process.env.BATTLE_NET_API_BASE
        ? process.env.BATTLE_NET_API_BASE.replace(/\/$/, '')
        : `https://${apiHostRegion}.api.blizzard.com`;

    const sep = endpointPath.includes('?') ? '&' : '?';
    const url = `${base}${endpointPath}${sep}namespace=dynamic-${namespaceSuffix}&locale=en_US`;

    const res = await httpRequestWithRetry(url, {
        method: 'GET',
        headers: {
            Authorization: `Bearer ${token}`,
            Accept: 'application/json',
            'Accept-Encoding': 'gzip',
        },
        timeoutMs: 120000,
    });

    if (res.status < 200 || res.status >= 300) {
        const text = res.body.toString('utf8').slice(0, 300);
        throw new Error(`Blizzard API (${endpointPath}) respondio HTTP ${res.status}: ${text}`);
    }

    const data = JSON.parse(res.body.toString('utf8'));
    const lastModifiedRaw = res.headers['last-modified'] || null;
    const lastModifiedMs = lastModifiedRaw ? Date.parse(lastModifiedRaw) : null;

    return {
        url,
        endpointPath,
        status: res.status,
        lastModifiedRaw,
        lastModifiedMs: Number.isNaN(lastModifiedMs) ? null : lastModifiedMs,
        auctions: Array.isArray(data.auctions) ? data.auctions : [],
    };
}

function getAuctionPriceInfo(auction) {
    if (auction.unit_price) {
        return {price: auction.unit_price, source: 'unit_price'};
    }
    if (auction.buyout) {
        return {price: auction.buyout, source: 'buyout'};
    }
    if (auction.bid) {
        return {price: auction.bid, source: 'bid-only'};
    }
    return {price: 0, source: 'none'};
}

function normalizeBreedId(rawBreed) {
    return (((rawBreed || 3) - 3) % 10) + 3;
}

function summarizeAuctions(matchingAuctions, isPetCage) {
    let totalQuantity = 0;
    let minPrice = 0;
    let maxPrice = 0;
    const sourceCounts = {unit_price: 0, buyout: 0, 'bid-only': 0, none: 0};
    const byPrice = new Map();
    const byBreed = new Map();
    const petListings = [];

    for (const a of matchingAuctions) {
        const qty = Number(a.quantity) || 0;
        const {price, source} = getAuctionPriceInfo(a);
        sourceCounts[source] = (sourceCounts[source] || 0) + 1;
        totalQuantity += qty;

        if (price > 0) {
            if (!minPrice || price < minPrice) {
                minPrice = price;
            }
            if (price > maxPrice) {
                maxPrice = price;
            }
        }

        const priceKey = `${price}|${source}`;
        let group = byPrice.get(priceKey);
        if (!group) {
            group = {price, source, auctions: 0, quantity: 0};
            byPrice.set(priceKey, group);
        }
        group.auctions += 1;
        group.quantity += qty;

        if (isPetCage) {
            const breedId = normalizeBreedId(a.item?.pet_breed_id);
            let breedRec = byBreed.get(breedId);
            if (!breedRec) {
                breedRec = {
                    breedId,
                    breedName: BREED_NAMES[breedId] || `breed-${breedId}`,
                    auctions: 0,
                    quantity: 0,
                    minPrice: 0,
                };
                byBreed.set(breedId, breedRec);
            }
            breedRec.auctions += 1;
            breedRec.quantity += qty;
            if (price > 0 && (!breedRec.minPrice || price < breedRec.minPrice)) {
                breedRec.minPrice = price;
            }

            petListings.push({
                id: a.id,
                price,
                source,
                quantity: qty,
                speciesId: a.item?.pet_species_id ?? 0,
                breedId,
                breedName: BREED_NAMES[breedId] || `breed-${breedId}`,
                rawBreedId: a.item?.pet_breed_id ?? null,
                level: a.item?.pet_level ?? null,
                quality: a.item?.pet_quality_id ?? null,
                timeLeft: a.time_left ?? null,
            });
        }
    }

    const priceList = Array.from(byPrice.values()).sort((a, b) => a.price - b.price || a.source.localeCompare(b.source));
    const breedList = Array.from(byBreed.values()).sort((a, b) => a.breedId - b.breedId);
    petListings.sort((a, b) => a.price - b.price || a.id - b.id);

    return {
        auctionCount: matchingAuctions.length,
        totalQuantity,
        minPrice,
        maxPrice,
        sourceCounts,
        priceList,
        breedList,
        petListings,
    };
}

function readLocalStateBin(realmId) {
    const candidates = [
        path.resolve(DATA_DIR, String(realmId), 'state.bin'),
        path.resolve(REALMS_DIR, String(realmId), 'state.bin'),
    ];
    let filePath = null;
    for (const c of candidates) {
        if (fs.existsSync(c)) {
            filePath = c;
            break;
        }
    }
    if (!filePath) {
        return null;
    }

    const stat = fs.statSync(filePath);
    const buf = zlib.gunzipSync(fs.readFileSync(filePath));
    let pos = 0;
    const advance = size => {
        const cur = pos;
        pos += size;
        return cur;
    };

    const version = buf.readUInt8(advance(1));
    if (version !== 3 && version !== 4) {
        throw new Error(`Version de state.bin no soportada (${version}) en ${filePath}`);
    }

    const snapshot = buf.readUInt32LE(advance(4)) * MS_SEC;
    const lastCheck = buf.readUInt32LE(advance(4)) * MS_SEC;
    const snapshots = [];
    for (let rem = buf.readUInt16LE(advance(2)); rem > 0; rem--) {
        snapshots.push(buf.readUInt32LE(advance(4)) * MS_SEC);
    }

    const summary = new Map();
    const summaryCount = buf.readUInt32LE(advance(4));
    for (let i = 0; i < summaryCount; i++) {
        const itemId = buf.readUInt32LE(advance(4));
        const itemLevel = buf.readUInt16LE(advance(2));
        const itemSuffix = buf.readUInt16LE(advance(2));
        const itemSnapshot = buf.readUInt32LE(advance(4)) * MS_SEC;
        const price = buf.readUInt32LE(advance(4)) * COPPER_SILVER;
        const quantity = buf.readUInt32LE(advance(4));
        const key = itemSuffix
            ? `${itemId}-${itemLevel}-${itemSuffix}`
            : (itemLevel ? `${itemId}-${itemLevel}` : `${itemId}`);
        summary.set(key, {
            itemId,
            itemLevel,
            itemSuffix,
            snapshot: itemSnapshot,
            price,
            quantity,
        });
    }

    return {
        filePath,
        mtimeMs: stat.mtimeMs,
        version,
        snapshot,
        lastCheck,
        snapshotsCount: snapshots.length,
        summaryCount,
        summary,
    };
}

function readLocalPerItemBin(realmId, itemId, itemLevel = 0, itemSuffix = 0) {
    const key = itemSuffix
        ? `${itemId}-${itemLevel}-${itemSuffix}`
        : (itemLevel ? `${itemId}-${itemLevel}` : `${itemId}`);
    const filePath = itemId === ITEM_PET_CAGE
        ? path.resolve(DATA_DIR, String(realmId), 'pet', String(itemLevel % 1000), `${key}.bin`)
        : path.resolve(DATA_DIR, String(realmId), String(itemId % 1000), `${key}.bin`);

    if (!fs.existsSync(filePath)) {
        return null;
    }
    try {
        const stat = fs.statSync(filePath);
        const buf = zlib.gunzipSync(fs.readFileSync(filePath));
        if (buf.length < 13) {
            return null;
        }
        return {
            filePath,
            mtimeMs: stat.mtimeMs,
            version: buf.readUInt8(0),
            snapshot: buf.readUInt32LE(1) * MS_SEC,
            price: buf.readUInt32LE(5) * COPPER_SILVER,
            quantity: buf.readUInt32LE(9),
        };
    } catch {
        return null;
    }
}

function readScanHistoryEntry(realmId, region = 'us') {
    const history = readJsonIfExists(SCAN_HISTORY_PATH);
    return history?.byRegion?.[region]?.realms?.[String(realmId)] || history?.realms?.[String(realmId)] || null;
}

function buildLocalComparison(realmId, target, blizzardSummary, blizzardLastModifiedMs, region = 'us') {
    const state = readLocalStateBin(realmId);
    const historyEntry = readScanHistoryEntry(realmId, region);

    if (!state) {
        return {
            realmId,
            exists: false,
            statePath: path.resolve(DATA_DIR, String(realmId), 'state.bin'),
            historyEntry,
        };
    }

    const baseKey = target.kind === 'pet'
        ? `${ITEM_PET_CAGE}-${target.petSpeciesId}`
        : String(target.itemId);
    const baseEntry = state.summary.get(baseKey) || null;

    // Collect variant/breed entries in state.bin
    const variantEntries = [];
    for (const [k, rec] of state.summary.entries()) {
        if (target.kind === 'pet') {
            if (rec.itemId === ITEM_PET_CAGE && rec.itemLevel === target.petSpeciesId && rec.itemSuffix > 0) {
                variantEntries.push({
                    key: k,
                    breedId: rec.itemSuffix,
                    breedName: BREED_NAMES[rec.itemSuffix] || `breed-${rec.itemSuffix}`,
                    ...rec,
                });
            }
        } else if (target.kind === 'item') {
            if (rec.itemId === target.itemId && (rec.itemLevel > 0 || rec.itemSuffix > 0)) {
                variantEntries.push({key: k, ...rec});
            }
        }
    }
    variantEntries.sort((a, b) => a.key.localeCompare(b.key));

    const perItemBin = readLocalPerItemBin(
        realmId,
        target.itemId,
        target.kind === 'pet' ? target.petSpeciesId : 0,
        0
    );

    const localQty = baseEntry ? baseEntry.quantity : 0;
    const localPrice = baseEntry ? baseEntry.price : 0;
    const qtyDiff = blizzardSummary.totalQuantity - localQty;
    // state.bin stores prices rounded down/divided to silver (100 copper)
    const blizzardMinSilverFloor = Math.floor(blizzardSummary.minPrice / COPPER_SILVER) * COPPER_SILVER;
    const priceDiff = blizzardSummary.totalQuantity > 0 ? (blizzardMinSilverFloor - localPrice) : 0;
    const snapshotDiffSec = (blizzardLastModifiedMs && state.snapshot)
        ? Math.round((blizzardLastModifiedMs - state.snapshot) / 1000)
        : null;

    const status = (qtyDiff === 0 && (blizzardSummary.totalQuantity === 0 || priceDiff === 0))
        ? 'MATCH'
        : 'DIFF';

    return {
        realmId,
        exists: true,
        statePath: state.filePath,
        stateSnapshot: state.snapshot,
        stateLastCheck: state.lastCheck,
        summaryCount: state.summaryCount,
        baseKey,
        baseEntry,
        variantEntries,
        perItemBin,
        historyEntry,
        localQty,
        localPrice,
        qtyDiff,
        priceDiff,
        snapshotDiffSec,
        status,
    };
}

function printTextReport(report) {
    const hr = '='.repeat(74);
    console.log(hr);
    console.log(`CHECK ITEM vs BLIZZARD API (${report.region.toUpperCase()})`);
    console.log(hr);
    console.log(`Objetivo:       ${report.target.label}`);
    if (report.target.itemMeta) {
        const m = report.target.itemMeta;
        console.log(
            `Metadata local: class=${m.class ?? '?'}, subclass=${m.subclass ?? '?'}, ` +
            `stack=${m.stack ?? '?'} (${m.isCommodityByMeta === true ? 'COMMODITY region-wide' : m.isCommodityByMeta === false ? 'Subasta por reino' : 'stack desconocido'})`
        );
    }
    if (report.realm) {
        const connStr = report.realm.connectedNames.length > 1
            ? ` (conectado con: ${report.realm.connectedNames.join(', ')})`
            : '';
        console.log(`Reino:          ${report.realm.name} -> connectedId=${report.realm.connectedId}${connStr}`);
    }
    console.log(`Endpoint API:   ${report.api.endpointPath}${report.api.usedCommodityFallback ? '  [auto-fallback a commodities]' : ''}`);
    console.log(`HTTP Status:    ${report.api.status} (${report.api.totalAuctionsInResponse.toLocaleString('en-US')} subastas totales en respuesta)`);
    console.log(`Last-Modified:  ${report.api.lastModifiedRaw || 'N/A'}`);
    if (report.api.lastModifiedMs) {
        console.log(`Timestamp UTC:  ${formatTimestamp(report.api.lastModifiedMs)}`);
    }

    console.log('');
    console.log('--- DATOS CRUDOS DE BLIZZARD ---');
    const s = report.blizzard;
    console.log(`Auctions (filas): ${s.auctionCount}`);
    console.log(`Suma quantity:    ${s.totalQuantity}${s.totalQuantity !== s.auctionCount ? '  [ATENCION: hay subastas con quantity > 1]' : ''}`);
    if (s.totalQuantity > 0) {
        console.log(`Precio minimo:    ${formatCopper(s.minPrice)} (${s.minPrice} copper)`);
        console.log(`Precio maximo:    ${formatCopper(s.maxPrice)} (${s.maxPrice} copper)`);
        const srcParts = Object.entries(s.sourceCounts)
            .filter(([, count]) => count > 0)
            .map(([k, count]) => `${k}=${count}`);
        console.log(`Tipo de precio:   ${srcParts.join(', ')}`);
    }

    if (report.target.kind === 'pet-cage-all' && report.petSpeciesSummary) {
        console.log('');
        console.log(`--- PETS ENJAULADOS (item 82800): ${report.petSpeciesSummary.distinctSpecies} especies distintas ---`);
        const limit = report.petSpeciesSummary.shown;
        console.log(`Mostrando ${limit.length} de ${report.petSpeciesSummary.distinctSpecies} especies (ordenadas por cantidad):`);
        for (const row of limit) {
            const nameStr = row.name ? ` (${row.name})` : '';
            console.log(
                `  species=${String(row.speciesId).padStart(4)}  qty=${String(row.quantity).padStart(4)}  ` +
                `auctions=${String(row.auctions).padStart(4)}  min=${formatCopper(row.minPrice)}${nameStr}`
            );
        }
    }

    if (s.priceList.length > 0 && report.target.kind !== 'pet-cage-all') {
        console.log('');
        console.log('--- LISTA DE PRECIOS AGRUPADOS (Blizzard) ---');
        const maxRows = 40;
        const rows = s.priceList.slice(0, maxRows);
        for (const row of rows) {
            console.log(
                `  ${formatCopper(row.price).padStart(16)}  qty=${String(row.quantity).padStart(6)}  ` +
                `auctions=${String(row.auctions).padStart(4)}  [${row.source}]`
            );
        }
        if (s.priceList.length > maxRows) {
            console.log(`  ... (${s.priceList.length - maxRows} precios mas omitidos)`);
        }
    }

    if (report.target.kind === 'pet') {
        console.log('');
        console.log(`--- DETALLE PET ENJAULADA (item 82800, pet_species_id=${report.target.petSpeciesId}) ---`);
        if (report.allPetCagesInResponse) {
            console.log(
                `Total item 82800 en este reino: ${report.allPetCagesInResponse.totalAuctions} subastas ` +
                `(${report.allPetCagesInResponse.distinctSpecies} especies distintas)`
            );
        }
        if (s.breedList.length > 0) {
            console.log('Por breed (normalizado igual que itemKey.js):');
            for (const b of s.breedList) {
                console.log(
                    `  breed ${String(b.breedId).padStart(2)} (${b.breedName}): qty=${b.quantity}, auctions=${b.auctions}, min=${formatCopper(b.minPrice)}`
                );
            }
            console.log('Subastas individuales:');
            for (const p of s.petListings.slice(0, 30)) {
                const qName = QUALITY_NAMES[p.quality] || `q${p.quality}`;
                console.log(
                    `  ${formatCopper(p.price).padStart(16)} [${p.source}]  lvl=${p.level ?? '?'}  ${qName.padEnd(9)}  ` +
                    `breed=${p.breedName} (raw=${p.rawBreedId ?? '?'})  qty=${p.quantity}  time=${p.timeLeft || '?'}`
                );
            }
            if (s.petListings.length > 30) {
                console.log(`  ... (${s.petListings.length - 30} subastas mas)`);
            }
        }
    }

    if (report.relatedUncagedItems && report.relatedUncagedItems.length > 0) {
        console.log('');
        console.log('--- ITEMS SIN ENJAULAR RELACIONADOS (class 15, subclass 2) ---');
        for (const rel of report.relatedUncagedItems) {
            console.log(
                `  item=${rel.itemId} (${rel.name}): auctions=${rel.auctionCount}, qty=${rel.totalQuantity}` +
                (rel.minPrice ? `, min=${formatCopper(rel.minPrice)}` : '')
            );
        }
    }

    console.log('');
    console.log('--- COMPARACION CON ESTADO LOCAL (state.bin) ---');
    for (const cmp of report.localComparisons) {
        const tag = cmp.isCommodityRealm ? `COMMODITIES (${cmp.realmId})` : `REINO (${cmp.realmId})`;
        console.log(`[${tag}] ${cmp.statePath}`);
        if (!cmp.exists) {
            console.log('  No existe state.bin local para este ID.');
            if (cmp.isCommodityRealm) {
                console.log('  -> AVISO: Este item se vende como commodity region-wide. Marca "Incluir commodities" en Scan para descargarlo.');
            }
            continue;
        }
        console.log(`  Snapshot local: ${formatTimestamp(cmp.stateSnapshot)}`);
        if (cmp.snapshotDiffSec != null) {
            const absMin = Math.round(Math.abs(cmp.snapshotDiffSec) / 60);
            if (cmp.snapshotDiffSec === 0) {
                console.log('  Delta snapshot: 0s (MISMO snapshot exacto que Blizzard)');
            } else if (cmp.snapshotDiffSec > 0) {
                console.log(`  Delta snapshot: Blizzard es +${cmp.snapshotDiffSec}s (~${absMin}m) MAS NUEVO que tu state.bin local`);
            } else {
                console.log(`  Delta snapshot: tu state.bin local es ${Math.abs(cmp.snapshotDiffSec)}s mas nuevo que Last-Modified`);
            }
        }
        if (cmp.historyEntry) {
            const cats = cmp.historyEntry.categories === 'all'
                ? 'all'
                : Array.isArray(cmp.historyEntry.categories) ? cmp.historyEntry.categories.join(',') : '?';
            console.log(
                `  scan-history:   escaneado ${formatTimestamp(cmp.historyEntry.at)}, ` +
                `categories=[${cats}], history=${Boolean(cmp.historyEntry.history)}`
            );
        }

        if (report.target.kind !== 'pet-cage-all') {
            console.log(`  Clave base:     ${cmp.baseKey}`);
            if (cmp.baseEntry) {
                console.log(
                    `  Local state:    qty=${cmp.localQty}, price=${formatCopper(cmp.localPrice)} ` +
                    `(lastSeen=${formatTimestamp(cmp.baseEntry.snapshot)})`
                );
            } else {
                console.log('  Local state:    NO presente en state.bin (qty=0)');
            }

            if (cmp.variantEntries.length > 0) {
                console.log('  Variantes/breeds en state.bin:');
                for (const v of cmp.variantEntries) {
                    const label = v.breedName ? `${v.key} (${v.breedName})` : v.key;
                    console.log(`    ${label}: qty=${v.quantity}, price=${formatCopper(v.price)}`);
                }
            }

            if (cmp.perItemBin) {
                const staleNote = (cmp.perItemBin.quantity !== cmp.localQty || cmp.perItemBin.price !== cmp.localPrice)
                    ? '  <-- DESFASADO respecto a state.bin (archivo viejo de modo --history)'
                    : '';
                console.log(
                    `  Archivo .bin:   ${cmp.perItemBin.filePath}\n` +
                    `                  qty=${cmp.perItemBin.quantity}, price=${formatCopper(cmp.perItemBin.price)}, ` +
                    `snapshot=${formatTimestamp(cmp.perItemBin.snapshot)}${staleNote}`
                );
            }

            if (cmp.status === 'MATCH') {
                console.log(`  RESULTADO:      COINCIDE (Blizzard=${report.blizzard.totalQuantity} == Local=${cmp.localQty})`);
            } else {
                const sign = cmp.qtyDiff > 0 ? '+' : '';
                console.log(
                    `  RESULTADO:      DIFERENCIA -> Blizzard qty=${report.blizzard.totalQuantity} vs Local qty=${cmp.localQty} ` +
                    `(diff ${sign}${cmp.qtyDiff}) | Blizzard min=${formatCopper(report.blizzard.minPrice)} vs Local=${formatCopper(cmp.localPrice)}`
                );
                if (cmp.snapshotDiffSec != null && cmp.snapshotDiffSec > 0) {
                    console.log('  DIAGNOSTICO:    Tu escaneo local es de un snapshot anterior al actual de Blizzard. Re-escanea este reino (o commodities) para actualizar.');
                } else if (cmp.snapshotDiffSec === 0) {
                    console.log('  DIAGNOSTICO:    Mismo snapshot pero distinto conteo -> posible bug de parseo/filtro o categoria no escaneada.');
                }
            }
        }
    }
    console.log(hr);
}

async function main() {
    const opts = parseArgs(process.argv.slice(2));
    if (opts.help) {
        printHelp();
        return;
    }

    const foreverMode = isForeverRegion(opts.region);
    if (!foreverMode && !COMMODITY_REALMS[opts.region]) {
        throw new Error(`Region no soportada: "${opts.region}". Usa us, usf, eu, tw o kr.`);
    }

    const meta = loadLocalGameMetadata(opts.region);
    const target = resolveTarget(opts, meta);
    const realm = resolveRealm(opts.realm, opts.region);
    const commodityRealmId = COMMODITY_REALMS[opts.region];

    const isPet = !foreverMode && (target.kind === 'pet' || target.kind === 'pet-cage-all');
    let queryCommodities = false;
    if (!foreverMode) {
        if (opts.commodityMode === 'force') {
            queryCommodities = true;
        } else if (opts.commodityMode === 'never') {
            queryCommodities = false;
        } else if (realm?.isCommodityRealm) {
            queryCommodities = true;
        } else if (!isPet && target.itemMeta?.isCommodityByMeta === true) {
            queryCommodities = true;
        }
    }

    if (!queryCommodities && !realm) {
        throw new Error(
            foreverMode
                ? 'En WoW Forever debes indicar --realm <slug|houseId|id> (ej. --realm pve-a).'
                : 'Debes indicar --realm <slug|id> (o usar --commodity para consultar commodities region-wide).'
        );
    }

    const token = await getOAuthToken();

    let apiResult;
    let usedCommodityFallback = false;
    if (foreverMode) {
        const houseId = realm.houseId;
        const primaryRulesetId = realm.upcoming ? constants.FOREVER_DEFAULT_QUERY_RULESET_ID : realm.rulesetId;
        const fetchHouseEndpoint = async suffix => {
            const primaryPath = `/data/wow/ruleset/${primaryRulesetId}/auctions/${houseId}${suffix}`;
            try {
                return await fetchAuctionsFromBlizzard(token, opts.region, primaryPath);
            } catch (err) {
                if (primaryRulesetId !== constants.FOREVER_DEFAULT_QUERY_RULESET_ID && /HTTP 404/.test(err.message)) {
                    const fallbackPath = `/data/wow/ruleset/${constants.FOREVER_DEFAULT_QUERY_RULESET_ID}/auctions/${houseId}${suffix}`;
                    return await fetchAuctionsFromBlizzard(token, opts.region, fallbackPath);
                }
                throw err;
            }
        };

        const endpoints = [];
        if (opts.commodityMode !== 'force') {
            endpoints.push('');
        }
        if (opts.commodityMode !== 'never') {
            endpoints.push('/commodities');
        }
        const results = await Promise.all(endpoints.map(fetchHouseEndpoint));
        const mergedAuctions = [];
        let latestMs = null;
        let latestRaw = null;
        for (const r of results) {
            mergedAuctions.push(...r.auctions);
            if (r.lastModifiedMs && (!latestMs || r.lastModifiedMs > latestMs)) {
                latestMs = r.lastModifiedMs;
                latestRaw = r.lastModifiedRaw;
            }
        }
        apiResult = {
            url: results.map(r => r.url).join(' + '),
            endpointPath: results.map(r => r.endpointPath).join(' + '),
            status: results[0].status,
            lastModifiedRaw: latestRaw,
            lastModifiedMs: latestMs,
            auctions: mergedAuctions,
        };
    } else if (queryCommodities) {
        apiResult = await fetchAuctionsFromBlizzard(token, opts.region, '/data/wow/auctions/commodities');
    } else {
        apiResult = await fetchAuctionsFromBlizzard(
            token,
            opts.region,
            `/data/wow/connected-realm/${realm.connectedId}/auctions`
        );
    }

    const filterTargetAuctions = (auctions) => {
        if (target.kind === 'pet') {
            return auctions.filter(a => a.item?.id === ITEM_PET_CAGE && a.item?.pet_species_id === target.petSpeciesId);
        }
        return auctions.filter(a => a.item?.id === target.itemId);
    };

    let matching = filterTargetAuctions(apiResult.auctions);

    // If querying a non-pet Retail item in auto mode returned 0 auctions on the connected realm,
    // also check region-wide commodities (e.g. stackable Housing Decor items whose metadata wasn't loaded).
    if (!foreverMode && !queryCommodities && opts.commodityMode === 'auto' && !isPet && matching.length === 0) {
        const commResult = await fetchAuctionsFromBlizzard(token, opts.region, '/data/wow/auctions/commodities');
        const commMatching = filterTargetAuctions(commResult.auctions);
        if (commMatching.length > 0) {
            apiResult = commResult;
            matching = commMatching;
            queryCommodities = true;
            usedCommodityFallback = true;
        }
    }

    const blizzardSummary = summarizeAuctions(matching, isPet);

    let allPetCagesInResponse = null;
    let petSpeciesSummary = null;
    if (isPet) {
        const allCages = apiResult.auctions.filter(a => a.item?.id === ITEM_PET_CAGE);
        const bySpecies = new Map();
        for (const a of allCages) {
            const sp = a.item?.pet_species_id ?? 0;
            const qty = Number(a.quantity) || 0;
            const {price} = getAuctionPriceInfo(a);
            let rec = bySpecies.get(sp);
            if (!rec) {
                rec = {
                    speciesId: sp,
                    name: meta.petNamesBySpecies[String(sp)]?.primary || null,
                    auctions: 0,
                    quantity: 0,
                    minPrice: 0,
                };
                bySpecies.set(sp, rec);
            }
            rec.auctions += 1;
            rec.quantity += qty;
            if (price > 0 && (!rec.minPrice || price < rec.minPrice)) {
                rec.minPrice = price;
            }
        }
        allPetCagesInResponse = {
            totalAuctions: allCages.length,
            distinctSpecies: bySpecies.size,
        };
        if (target.kind === 'pet-cage-all') {
            const sorted = Array.from(bySpecies.values()).sort((a, b) => b.quantity - a.quantity || a.speciesId - b.speciesId);
            petSpeciesSummary = {
                distinctSpecies: sorted.length,
                shown: opts.allSpecies ? sorted : sorted.slice(0, 30),
            };
        }
    }

    // For pets, also check related uncaged companion items (class 15, subclass 2) in the same realm snapshot.
    const relatedUncagedItems = [];
    if (target.kind === 'pet' && target.relatedItems.length > 0 && !queryCommodities) {
        for (const rel of target.relatedItems) {
            const relAuctions = apiResult.auctions.filter(a => a.item?.id === rel.itemId);
            const relSummary = summarizeAuctions(relAuctions, false);
            relatedUncagedItems.push({
                itemId: rel.itemId,
                name: rel.name,
                auctionCount: relSummary.auctionCount,
                totalQuantity: relSummary.totalQuantity,
                minPrice: relSummary.minPrice,
            });
        }
    }

    const localComparisons = [];
    if (queryCommodities) {
        localComparisons.push({
            isCommodityRealm: true,
            ...buildLocalComparison(commodityRealmId, target, blizzardSummary, apiResult.lastModifiedMs, opts.region),
        });
        if (realm && !realm.isCommodityRealm) {
            const realmCmp = buildLocalComparison(realm.connectedId, target, blizzardSummary, apiResult.lastModifiedMs, opts.region);
            if (realmCmp.exists && realmCmp.baseEntry) {
                localComparisons.push({
                    isCommodityRealm: false,
                    ...realmCmp,
                });
            }
        }
    } else if (realm) {
        localComparisons.push({
            isCommodityRealm: false,
            ...buildLocalComparison(realm.connectedId, target, blizzardSummary, apiResult.lastModifiedMs, opts.region),
        });
    }

    const report = {
        region: opts.region,
        target,
        realm,
        api: {
            endpointPath: apiResult.endpointPath,
            status: apiResult.status,
            lastModifiedRaw: apiResult.lastModifiedRaw,
            lastModifiedMs: apiResult.lastModifiedMs,
            totalAuctionsInResponse: apiResult.auctions.length,
            usedCommodityFallback,
        },
        blizzard: blizzardSummary,
        allPetCagesInResponse,
        petSpeciesSummary,
        relatedUncagedItems,
        localComparisons,
    };

    if (opts.json) {
        console.log(JSON.stringify(report, null, 2));
    } else {
        printTextReport(report);
    }
}

main().catch(err => {
    console.error(`[ERROR] ${err?.message || err}`);
    process.exit(1);
});
