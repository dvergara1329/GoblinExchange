#!/usr/bin/env node
'use strict';

const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const { spawn } = require('child_process');

const REPO = path.resolve(__dirname, '..');
const MEDIA_DIR = process.env.E2E_MEDIA_DIR || '';
const PORT = Number(process.env.E2E_PORT || 3124);
const BASE_URL = `http://127.0.0.1:${PORT}`;

function loadPlaywright() {
    const candidates = [
        process.env.PLAYWRIGHT_PATH,
        'playwright',
        'playwright-core',
        '/tmp/pw/node_modules/playwright-core',
    ].filter(Boolean);
    for (const candidate of candidates) {
        try {
            return require(candidate);
        } catch {
            // Try next candidate.
        }
    }
    throw new Error('Could not load playwright or playwright-core. Set PLAYWRIGHT_PATH.');
}

const { chromium } = loadPlaywright();
const Constants = require(path.join(REPO, 'backend/src/constants'));
const Battlenet = require(path.join(REPO, 'backend/src/battlenet'));
const api = new Battlenet();
const RealmState = require(path.join(REPO, 'backend/src/realmState'));
const RealmTiers = require(path.join(REPO, 'backend/src/realmTiers'));
const RegionState = require(path.join(REPO, 'backend/src/regionState'));
const DealState = require(path.join(REPO, 'backend/src/dealState'));
const RealmList = require(path.join(REPO, 'backend/src/realmList'));

const ITEMS = [
    { key: '13468:0:0', id: 13468, median: 950000, alliance: 520000, neutral: 990000, qtyA: 14, qtyN: 22, retail: 420000 },
    { key: '13510:0:0', id: 13510, median: 1450000, alliance: 880000, neutral: 1580000, qtyA: 9, qtyN: 11, retail: 760000 },
    { key: '12363:0:0', id: 12363, median: 680000, alliance: 390000, neutral: 740000, qtyA: 28, qtyN: 18, retail: 310000 },
];

async function seedTestData() {
    const dataDir = path.join(REPO, 'backend/data');
    const realmsDir = path.join(REPO, 'backend/realms');
    await fsp.mkdir(path.join(dataDir, 'global'), { recursive: true });
    await fsp.mkdir(realmsDir, { recursive: true });

    const realmList = {
        '60': { region: 'us', slug: 'stormrage', population: 4, id: 60, connectedId: 60 },
        '3676': { region: 'us', slug: 'area-52', population: 4, id: 3676, connectedId: 3676 },
    };
    const realmNamesEn = {
        '60': { name: 'Stormrage', category: 'United States' },
        '3676': { name: 'Area 52', category: 'United States' },
    };

    const forever = RealmList.buildForeverRealms('usf');
    Object.assign(realmList, forever.ids);
    Object.assign(realmNamesEn, forever.names.enus || {});

    await fsp.writeFile(path.join(realmsDir, 'realm-list.json'), JSON.stringify(realmList));
    for (const loc of Constants.LOCALES) {
        const names = { ...realmNamesEn, ...(forever.names[loc] || {}) };
        await fsp.writeFile(path.join(realmsDir, `realm-names.${loc}.json`), JSON.stringify(names));
    }

    const nowMs = Date.now() - 180_000;
    const prevMs = nowMs - 3600_000;
    const pvpAllianceId = api.encodeForeverHouseId(110);
    const pvpNeutralId = api.encodeForeverHouseId(116);

    const writeRealm = async (realmId, priceField, qtyField) => {
        const summary = {};
        const tiersItems = new Map();
        for (const it of ITEMS) {
            const p = it[priceField];
            const q = it[qtyField];
            summary[it.key] = [nowMs, p, q];
            tiersItems.set(it.key, {
                totalQuantity: q,
                totalPriceCount: 3,
                tiers: [
                    [p, Math.max(1, Math.floor(q / 2))],
                    [Math.round(p * 1.05), Math.max(1, q - Math.floor(q / 2))],
                ],
            });
        }
        await RealmState.put(realmId, {
            snapshot: nowMs,
            lastCheck: nowMs,
            snapshots: [prevMs, nowMs],
            summary,
            bonusStatItems: {},
        });
        await RealmTiers.put(realmId, { snapshot: nowMs, maxTiers: 6, items: tiersItems });
    };

    await writeRealm(3676, 'retail', 'qtyA');
    await writeRealm(32512, 'retail', 'qtyA');
    await writeRealm(pvpAllianceId, 'alliance', 'qtyA');
    await writeRealm(pvpNeutralId, 'neutral', 'qtyN');

    const usfRegionItems = {};
    const usfDealsItems = {};
    const usRegionItems = {};
    const usDealsItems = {};
    for (const it of ITEMS) {
        usfRegionItems[it.key] = it.median;
        usfDealsItems[it.key] = [it.median, it.alliance];
        usRegionItems[it.key] = Math.round(it.retail * 1.45);
        usDealsItems[it.key] = [Math.round(it.retail * 1.45), it.retail];
    }
    await RegionState.put('usf', { items: usfRegionItems, arbitrage: {} });
    await DealState.put('usf', { items: usfDealsItems });
    await RegionState.put('us', { items: usRegionItems, arbitrage: {} });
    await DealState.put('us', { items: usDealsItems });

    // Start with both products set to 'off' in settings.json
    const settings = {
        products: {
            mainline: {
                autoScan: {
                    mode: 'off',
                    intervalMin: 15,
                    sentinels: 'current',
                    expectedMinute: null,
                    leadMinutes: 5,
                    probeIntervalSec: 60,
                    maxWindowMin: 12,
                    notifyBrowser: true,
                    notifySound: true,
                    notifyVolume: 70,
                },
            },
            forever: {
                autoScan: {
                    mode: 'off',
                    intervalMin: 15,
                    sentinels: 'rulesets',
                    rulesets: ['pve', 'pvp'],
                    expectedMinute: 55,
                    leadMinutes: 5,
                    probeIntervalSec: 60,
                    maxWindowMin: 12,
                    notifyBrowser: true,
                    notifySound: true,
                    notifyVolume: 70,
                },
            },
        },
    };
    await fsp.writeFile(path.join(dataDir, 'settings.json'), JSON.stringify(settings, null, 2));
    return { pvpAllianceId, pvpNeutralId };
}

async function waitForServer(timeoutMs = 15000) {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
        try {
            const res = await fetch(`${BASE_URL}/api/scan/status?region=us`);
            if (res.ok) return;
        } catch {
            // Retry until server is listening.
        }
        await new Promise(r => setTimeout(r, 150));
    }
    throw new Error('Server did not start in time');
}

async function cleanup() {
    for (const p of [
        path.join(REPO, 'backend/data'),
        path.join(REPO, 'backend/realms'),
        path.join(REPO, 'backend/scan-history.json'),
    ]) {
        await fsp.rm(p, { recursive: true, force: true }).catch(() => {});
    }
}

async function saveShot(page, name) {
    if (!MEDIA_DIR) return;
    await fsp.mkdir(MEDIA_DIR, { recursive: true });
    await page.screenshot({ path: path.join(MEDIA_DIR, name) });
    console.log(`  Saved screenshot: ${path.join(MEDIA_DIR, name)}`);
}

async function main() {
    const { pvpAllianceId } = await seedTestData();

    const serverProc = spawn('node', [path.join(REPO, 'server.js')], {
        cwd: REPO,
        env: { ...process.env, PORT: String(PORT), HOST: '127.0.0.1' },
        stdio: ['ignore', 'pipe', 'pipe'],
    });

    const failures = [];
    const check = (name, cond, detail = '') => {
        if (!cond) {
            failures.push(`FAIL [${name}]: ${detail}`);
            console.error(`  FAIL [${name}]: ${detail}`);
        } else {
            console.log(`  PASS [${name}]`);
        }
    };

    try {
        await waitForServer();
        console.log(`Server ready on ${BASE_URL}`);

        const executablePath = fs.existsSync('/usr/local/bin/google-chrome')
            ? '/usr/local/bin/google-chrome'
            : undefined;
        const browser = await chromium.launch({
            executablePath,
            headless: true,
            args: ['--no-sandbox', '--disable-gpu'],
        });

        const context = await browser.newContext({
            viewport: { width: 1440, height: 920 },
            deviceScaleFactor: 1,
        });

        // Allow controlling Notification.permission deterministically inside the page
        await context.addInitScript(() => {
            window.__mockNotifPerm = 'granted';
            class MockNotification {
                static get permission() {
                    return window.__mockNotifPerm;
                }
                static async requestPermission() {
                    return window.__mockNotifPerm;
                }
                constructor(title, opts) {
                    this.title = title;
                    this.opts = opts;
                }
                close() {}
            }
            Object.defineProperty(window, 'Notification', {
                value: MockNotification,
                configurable: true,
                writable: true,
            });
        });

        const page = await context.newPage();
        const consoleErrors = [];
        let allowExpectedHttpErrors = false;
        let allowOptional404 = false;
        page.on('pageerror', err => consoleErrors.push(`pageerror: ${err.message}`));
        page.on('console', msg => {
            if (msg.type() === 'error' && !allowExpectedHttpErrors) {
                const txt = msg.text();
                if (/404 \(Not Found\)/.test(txt) && allowOptional404) {
                    return;
                }
                consoleErrors.push(`console.error: ${txt}`);
            }
        });

        // Dynamic mock override for /api/scan/status to test every real backend state cleanly
        let statusOverride = null; // null = pass through to real server, 'error' = 503, or fn(realData) => modified
        await page.route('**/api/scan/status*', async route => {
            if (statusOverride === 'error') {
                await route.fulfill({
                    status: 503,
                    contentType: 'application/json',
                    body: JSON.stringify({ error: 'Local scan server unreachable' }),
                });
                return;
            }
            const response = await route.fetch();
            if (!statusOverride) {
                await route.fulfill({ response });
                return;
            }
            const json = await response.json();
            const patched = statusOverride(json);
            await route.fulfill({
                status: 200,
                contentType: 'application/json',
                body: JSON.stringify(patched),
            });
        });

        const triggerFreshPoll = async (forceViaPanel = false) => {
            if (forceViaPanel) {
                await page.locator('.watch-status-pill').click();
                await page.waitForTimeout(300);
                await page.locator('.watch-status-pill').click();
                await unhover();
                await page.waitForTimeout(200);
                return;
            }
            await page.evaluate(() => {
                document.dispatchEvent(new Event('visibilitychange'));
            });
            await page.waitForTimeout(350);
        };

        const hoverWatchPill = async () => {
            await page.locator('.watch-status-pill').hover();
            await page.waitForTimeout(220);
            return page.locator('#watch-status-tooltip').innerText();
        };

        const unhover = async () => {
            await page.mouse.move(10, 10);
            await page.waitForTimeout(150);
        };

        const assertPillFitsHeader = async (tag) => {
            const metrics = await page.evaluate(() => {
                const bar = document.querySelector('.search-bar');
                const pillEl = document.querySelector('.watch-status-pill');
                if (!bar || !pillEl) return { ok: false, reason: 'missing .search-bar or .watch-status-pill' };
                const barRect = bar.getBoundingClientRect();
                const pillRect = pillEl.getBoundingClientRect();
                const chipCount = pillEl.querySelectorAll('.watch-prod-chip, .watch-products').length;
                const pillText = (pillEl.textContent || '').trim();
                const children = Array.from(pillEl.children).map(ch => {
                    const r = ch.getBoundingClientRect();
                    return {
                        cls: ch.className,
                        left: r.left,
                        right: r.right,
                        top: r.top,
                        bottom: r.bottom,
                        height: r.height,
                    };
                });
                const childOverflow = children.filter(c =>
                    c.left < pillRect.left - 1
                    || c.right > pillRect.right + 1
                    || c.top < pillRect.top - 1
                    || c.bottom > pillRect.bottom + 1
                );
                const insideBar =
                    pillRect.left >= barRect.left - 1
                    && pillRect.right <= barRect.right + 1
                    && pillRect.top >= barRect.top - 1
                    && pillRect.bottom <= barRect.bottom + 1;
                const noInternalOverflow = pillEl.scrollWidth <= pillEl.clientWidth + 1;
                const singleLine = pillRect.height > 0 && pillRect.height <= 42;
                const noProductText = !/(Retail|Forever|\bR:|\bF:)/i.test(pillText);
                return {
                    ok: insideBar && noInternalOverflow && singleLine && chipCount === 0 && childOverflow.length === 0 && noProductText,
                    insideBar,
                    noInternalOverflow,
                    singleLine,
                    chipCount,
                    noProductText,
                    pillText,
                    scrollWidth: pillEl.scrollWidth,
                    clientWidth: pillEl.clientWidth,
                    barRect: { left: barRect.left, right: barRect.right, top: barRect.top, bottom: barRect.bottom, width: barRect.width },
                    pillRect: { left: pillRect.left, right: pillRect.right, top: pillRect.top, bottom: pillRect.bottom, width: pillRect.width, height: pillRect.height },
                    childOverflow,
                };
            });
            check(`pill-bounds-${tag}`, metrics.ok, JSON.stringify(metrics));
        };

        // --- TEST 1: Paused / Off state (Retail theme) ---
        console.log('\n--- 1. Paused / Off state (Retail theme) ---');
        await page.goto(`${BASE_URL}/`, { waitUntil: 'networkidle' });
        await page.waitForTimeout(500);

        const pill = page.locator('.watch-status-pill');
        check('pill-visible-welcome', await pill.isVisible(), 'pill not visible on Welcome page');
        check('off-state-attr', (await pill.getAttribute('data-state')) === 'off', `got ${await pill.getAttribute('data-state')}`);
        check('off-not-watching', (await pill.getAttribute('data-watching')) === null, 'should not have data-watching when off');
        check('off-label', (await pill.locator('.watch-label').innerText()).trim() === 'Watch', `got ${await pill.innerText()}`);
        check('off-badge', (await pill.locator('.watch-state-badge').innerText()).trim() === 'OFF', `got ${await pill.innerText()}`);
        await assertPillFitsHeader('off-welcome-retail');

        // Select Area 52 & search to confirm pill stays visible on search results
        const retailOptVal = await page.locator('select.realm-select option').evaluateAll(opts => {
            const match = opts.find(o => /Area 52/i.test(o.textContent || ''));
            return match ? match.value : '';
        });
        await page.locator('select.realm-select').selectOption(retailOptVal);
        await page.waitForTimeout(300);
        await page.locator('.text-container input[type="text"]').fill('Flask');
        await page.locator('button.search').click();
        await page.waitForSelector('tr.result:not(.no-data-row)', { timeout: 10000 });
        check('pill-visible-search', await pill.isVisible(), 'pill not visible on Search results page');
        await assertPillFitsHeader('off-search-retail');

        const offTip = await hoverWatchPill();
        check('off-tip-content',
            /Auto-Watch Status/.test(offTip)
            && /Standby \(off\)/.test(offTip)
            && /Paused \/ Off/.test(offTip)
            && /Notifications/.test(offTip)
            && /Sound/.test(offTip)
            && /Click to open Auto settings/.test(offTip),
            `tip: ${offTip}`);
        await saveShot(page, 'watch-indicator-off-retail.png');
        await unhover();

        // --- TEST 2: Notifications only state (Retail active, Forever off) ---
        console.log('\n--- 2. Notifications only state (Retail theme) ---');
        const now = Date.now();
        statusOverride = data => {
            data.autoByRegion.us = {
                ...data.autoByRegion.us,
                mode: 'notify',
                intervalMin: 15,
                sentinels: 'current',
                expectedMinute: 55,
                leadMinutes: 5,
                maxWindowMin: 12,
                minutes: 15,
                lastProbeAt: now - 120_000,
                lastProbeOutcome: 'updated',
                lastChangeAt: now - 120_000,
                nextAt: now + 600_000,
                credentialsConfigured: true,
                pendingUpdate: {
                    product: 'mainline',
                    region: 'us',
                    houses: [3676],
                    at: now - 120_000,
                    snapshot: now - 180_000,
                },
            };
            data.autoByRegion.usf = {
                ...data.autoByRegion.usf,
                mode: 'off',
                minutes: 0,
                lastProbeAt: null,
                nextAt: null,
                pendingUpdate: null,
                credentialsConfigured: true,
            };
            if (data.region === 'us') data.auto = data.autoByRegion.us;
            return data;
        };
        await triggerFreshPoll(true);

        check('notify-state-attr', (await pill.getAttribute('data-state')) === 'notify', `got ${await pill.getAttribute('data-state')}`);
        check('notify-watching-pulse', (await pill.getAttribute('data-watching')) === '1', 'missing data-watching=1');
        check('notify-polling-live', (await pill.getAttribute('data-polling')) === 'live', `got ${await pill.getAttribute('data-polling')}`);
        check('notify-label', (await pill.locator('.watch-label').innerText()).trim() === 'Notify', `got ${await pill.innerText()}`);
        check('notify-badge', (await pill.locator('.watch-state-badge').innerText()).trim() === 'ON', `got ${await pill.innerText()}`);
        await assertPillFitsHeader('notify-retail');

        const notifyTip = await hoverWatchPill();
        check('notify-tip-details',
            /Live polling/.test(notifyTip)
            && /Retail \(Notify only\)/.test(notifyTip)
            && /Last check/.test(notifyTip)
            && /Next window/.test(notifyTip)
            && /:50–:07/.test(notifyTip)
            && /Last change/.test(notifyTip)
            && /New data/.test(notifyTip)
            && /Allowed \(on\)/.test(notifyTip)
            && /On \(70% volume\)/.test(notifyTip),
            `tip: ${notifyTip}`);
        await saveShot(page, 'watch-indicator-notify-retail.png');
        await unhover();

        // --- TEST 3: Auto-scan on state (WoW Forever theme) ---
        console.log('\n--- 3. Auto-scan on state (WoW Forever theme) ---');
        await page.locator('select.product-select').selectOption('forever');
        await page.waitForTimeout(450);
        const foreverOptVal = await page.locator('select.realm-select option').evaluateAll(opts => {
            const match = opts.find(o => /PvP.*Alliance/i.test(o.textContent || ''));
            return match ? match.value : '';
        });
        await page.locator('select.realm-select').selectOption(foreverOptVal);
        await page.waitForTimeout(350);

        statusOverride = data => {
            data.autoByRegion.us = {
                ...data.autoByRegion.us,
                mode: 'off',
                minutes: 0,
                lastProbeAt: null,
                nextAt: null,
                pendingUpdate: null,
                credentialsConfigured: true,
            };
            data.autoByRegion.usf = {
                ...data.autoByRegion.usf,
                mode: 'scan',
                intervalMin: 15,
                sentinels: 'rulesets',
                rulesets: ['pve', 'pvp'],
                expectedMinute: 55,
                leadMinutes: 5,
                maxWindowMin: 12,
                minutes: 15,
                lastProbeAt: now - 90_000,
                lastProbeOutcome: 'unchanged',
                lastChangeAt: now - 1_800_000,
                nextAt: now + 480_000,
                credentialsConfigured: true,
                pendingUpdate: null,
            };
            if (data.region === 'usf') data.auto = data.autoByRegion.usf;
            return data;
        };
        await triggerFreshPoll();

        check('scan-state-attr', (await pill.getAttribute('data-state')) === 'scan', `got ${await pill.getAttribute('data-state')}`);
        check('scan-watching-pulse', (await pill.getAttribute('data-watching')) === '1', 'missing data-watching=1');
        check('scan-label', (await pill.locator('.watch-label').innerText()).trim() === 'Auto-scan', `got ${await pill.innerText()}`);
        check('scan-badge', (await pill.locator('.watch-state-badge').innerText()).trim() === 'ON', `got ${await pill.innerText()}`);
        await assertPillFitsHeader('autoscan-forever');

        const scanTip = await hoverWatchPill();
        check('scan-tip-details',
            /WoW Forever \(Auto-scan\)/.test(scanTip)
            && /Rulesets: PvE, PvP/.test(scanTip)
            && /Last check/.test(scanTip)
            && /Last change/.test(scanTip)
            && /30 min ago/.test(scanTip),
            `tip: ${scanTip}`);
        await saveShot(page, 'watch-indicator-autoscan-forever.png');
        await unhover();

        // --- TEST 4: Mixed state (Retail = Notify only, WoW Forever = Auto-scan) ---
        console.log('\n--- 4. Mixed state (Retail Notify + Forever Auto-scan) ---');
        statusOverride = data => {
            data.autoByRegion.us = {
                ...data.autoByRegion.us,
                mode: 'notify',
                intervalMin: 15,
                sentinels: 'all',
                expectedMinute: null,
                minutes: 15,
                lastProbeAt: now - 240_000,
                lastProbeOutcome: 'unchanged',
                lastChangeAt: now - 3_600_000,
                nextAt: now + 540_000,
                credentialsConfigured: true,
                pendingUpdate: null,
            };
            data.autoByRegion.usf = {
                ...data.autoByRegion.usf,
                mode: 'scan',
                intervalMin: 15,
                sentinels: 'rulesets',
                rulesets: ['pve', 'pvp'],
                expectedMinute: 55,
                leadMinutes: 5,
                maxWindowMin: 12,
                minutes: 15,
                lastProbeAt: now - 60_000,
                lastProbeOutcome: 'updated',
                lastChangeAt: now - 60_000,
                nextAt: now + 420_000,
                credentialsConfigured: true,
                pendingUpdate: {
                    product: 'forever',
                    region: 'usf',
                    houses: [pvpAllianceId],
                    at: now - 60_000,
                    snapshot: now - 90_000,
                },
            };
            data.auto = data.region === 'usf' ? data.autoByRegion.usf : data.autoByRegion.us;
            return data;
        };
        await triggerFreshPoll();

        check('mixed-state-attr', (await pill.getAttribute('data-state')) === 'mixed', `got ${await pill.getAttribute('data-state')}`);
        check('mixed-label', (await pill.locator('.watch-label').innerText()).trim() === 'Watching', `got ${await pill.innerText()}`);
        check('mixed-badge', (await pill.locator('.watch-state-badge').innerText()).trim() === 'ON', `got ${await pill.innerText()}`);
        await assertPillFitsHeader('mixed-forever');

        const mixedTip = await hoverWatchPill();
        check('mixed-tip-both-products',
            /Retail \(Notify only\)/.test(mixedTip)
            && /WoW Forever \(Auto-scan\)/.test(mixedTip)
            && /All scanned realms/.test(mixedTip)
            && /Rulesets: PvE, PvP/.test(mixedTip),
            `tip: ${mixedTip}`);
        await saveShot(page, 'watch-indicator-mixed-both.png');
        await unhover();

        // --- TEST 5: Warning state — Notifications permission denied ---
        console.log('\n--- 5. Warning state (Notification permission denied) ---');
        await page.evaluate(() => {
            window.__mockNotifPerm = 'denied';
        });
        await triggerFreshPoll();

        check('warn-denied-state', (await pill.getAttribute('data-state')) === 'warning', `got ${await pill.getAttribute('data-state')}`);
        check('warn-denied-label', (await pill.locator('.watch-label').innerText()).trim() === 'Alerts blocked', `got ${await pill.innerText()}`);
        check('warn-denied-badge', (await pill.locator('.watch-state-badge').innerText()).trim() === 'ON', `got ${await pill.innerText()}`);
        await assertPillFitsHeader('warn-denied-forever');
        const deniedTip = await hoverWatchPill();
        check('warn-denied-tip',
            /Browser notifications are blocked \(permission denied\)/.test(deniedTip)
            && /Blocked \(denied\)/.test(deniedTip),
            `tip: ${deniedTip}`);
        await saveShot(page, 'watch-indicator-warning-notif-denied.png');
        await unhover();

        // Verify narrow viewport widths stay inside header in both Forever and Retail themes
        console.log('\n--- 5b. Narrow viewport bounding-box checks (Forever & Retail) ---');
        for (const vw of [1024, 900, 768, 600, 480]) {
            await page.setViewportSize({ width: vw, height: 920 });
            await page.waitForTimeout(120);
            await assertPillFitsHeader(`warn-denied-forever-${vw}px`);
        }
        await page.locator('select.product-select').selectOption('mainline');
        await page.waitForTimeout(300);
        for (const vw of [1024, 900, 768, 600, 480]) {
            await page.setViewportSize({ width: vw, height: 920 });
            await page.waitForTimeout(120);
            await assertPillFitsHeader(`warn-denied-retail-${vw}px`);
        }
        await page.setViewportSize({ width: 1440, height: 920 });
        await page.locator('select.product-select').selectOption('forever');
        await page.waitForTimeout(300);

        // Restore granted permission for poll-error test
        await page.evaluate(() => {
            window.__mockNotifPerm = 'granted';
        });

        // --- TEST 6: Warning state — Polling failing + live recovery ---
        console.log('\n--- 6. Warning state (Polling failure & live recovery) ---');
        allowExpectedHttpErrors = true;
        statusOverride = 'error';
        await triggerFreshPoll();

        check('warn-poll-state', (await pill.getAttribute('data-state')) === 'warning', `got ${await pill.getAttribute('data-state')}`);
        check('warn-poll-label', (await pill.locator('.watch-label').innerText()).trim() === 'Poll error', `got ${await pill.innerText()}`);
        check('warn-poll-badge', (await pill.locator('.watch-state-badge').innerText()).trim() === 'OFF', `got ${await pill.innerText()}`);
        await assertPillFitsHeader('warn-poll-forever');
        const pollErrTip = await hoverWatchPill();
        check('warn-poll-tip',
            /Polling failed/.test(pollErrTip)
            && /Could not contact the local scan server/.test(pollErrTip),
            `tip: ${pollErrTip}`);
        await saveShot(page, 'watch-indicator-warning-poll-error.png');
        await unhover();

        // Recover back to real server & verify live transition back to healthy state
        statusOverride = null;
        allowExpectedHttpErrors = false;
        await triggerFreshPoll();
        check('poll-recovered', (await pill.getAttribute('data-state')) === 'off', `expected off after recovery, got ${await pill.getAttribute('data-state')}`);
        await assertPillFitsHeader('recovered-off');

        // --- TEST 7: Clicking indicator opens Scan -> Auto tab + live mode toggle ---
        console.log('\n--- 7. Click opens Auto tab + live toggle + background-tab polling ---');
        await pill.click();
        await page.waitForTimeout(350);

        check('click-opens-panel', await page.locator('.scan-panel').isVisible(), 'scan panel did not open');
        check('click-selects-auto-tab', await page.locator('.scan-tab-auto').isVisible(), 'Auto tab not active');
        check('aria-expanded-true', (await pill.getAttribute('aria-expanded')) === 'true', 'aria-expanded not true');

        // Toggle Auto-scan mode live right inside the Auto tab
        await page.locator('.scan-tab-auto input[name="scan-auto-mode"][value="scan"]').check();
        await page.waitForTimeout(500);
        check('live-toggle-to-scan', (await pill.getAttribute('data-state')) === 'scan', `expected scan after live toggle, got ${await pill.getAttribute('data-state')}`);
        check('live-toggle-badge', (await pill.locator('.watch-state-badge').innerText()).trim() === 'ON', `got ${await pill.innerText()}`);
        await assertPillFitsHeader('live-toggle-scan');

        // Close panel by clicking the watch indicator again
        await pill.click();
        await page.waitForTimeout(250);
        check('second-click-closes-panel', !(await page.locator('.scan-panel').isVisible()), 'panel did not close on second click');

        // Verify background-tab polling stays active when hidden + watching
        await page.evaluate(() => {
            Object.defineProperty(document, 'hidden', { value: true, configurable: true });
            document.dispatchEvent(new Event('visibilitychange'));
        });
        await page.waitForTimeout(250);
        check('bg-polling-active-when-watching',
            (await pill.getAttribute('data-polling')) === 'background',
            `expected data-polling=background when hidden & watching, got ${await pill.getAttribute('data-polling')}`);

        // Restore foreground visibility
        await page.evaluate(() => {
            Object.defineProperty(document, 'hidden', { value: false, configurable: true });
            document.dispatchEvent(new Event('visibilitychange'));
        });
        await page.waitForTimeout(300);
        check('fg-polling-resumed',
            (await pill.getAttribute('data-polling')) === 'live',
            `expected data-polling=live on foreground, got ${await pill.getAttribute('data-polling')}`);

        // Check item detail view still shows indicator cleanly
        allowOptional404 = true; // per-item history .bin files are optional in synthetic seed
        await page.locator('.text-container input[type="text"]').fill('Black Lotus');
        await page.locator('button.search').click();
        await page.waitForSelector('tr.result:not(.no-data-row)', { timeout: 10000 });
        await page.locator('tr.result:not(.no-data-row) a').first().click({ force: true });
        await page.waitForTimeout(450);
        allowOptional404 = false;
        check('pill-visible-detail', await pill.isVisible(), 'pill not visible on Item Detail page');

        check('zero-console-errors', consoleErrors.length === 0, `errors: ${JSON.stringify(consoleErrors)}`);

        await browser.close();
    } finally {
        serverProc.kill('SIGTERM');
        await new Promise(r => setTimeout(r, 300));
        await cleanup();
    }

    if (failures.length) {
        console.error(`\nTOTAL FAILURES: ${failures.length}`);
        process.exit(1);
    }
    console.log('\nALL AUTO-WATCH INDICATOR E2E TESTS PASSED!');
}

main().catch(async err => {
    console.error('Fatal error:', err);
    await cleanup();
    process.exit(1);
});
