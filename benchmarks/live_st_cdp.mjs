/**
 * Live SillyTavern Server + Real Chrome CDP A/B & Gate G3 Verification (`benchmarks/live_st_cdp.mjs`)
 *
 * Boots REAL `D:\ST\SillyTavern\server.js` (Zero Core Modification) and connects headless Chrome via CDP
 * across THREE isolated passes for true v4.0.0 Gate G3 A/B verification:
 *   - Pass 1 (BASELINE): `third-party/st-rust-accelerator` disabled via `extension_settings.disabledExtensions`
 *   - Pass 2 (GEAR 2): `st-rust-accelerator` v4.0.0 enabled (Read-Only Rust Native `rayon`+`mmap` + Worker WASM simd128, 0 B ROM)
 *   - Pass 3 (GEAR 1 FALLBACK): Server plugin temporarily hidden -> 1-Click Pure Client WASM simd128 (0 B ROM)
 *
 * Zero User Data Mutation Guarantee:
 *   Snapshots real character PNGs, chats, and `settings.json` into `os.tmpdir()` before starting
 *   and restores every touched file back to its exact original SHA-256 in `finally`.
 */

import assert from 'node:assert';
import { execFileSync, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { cleanupOrphanedCdpTempDirs, killProcessTree, removeDirWithRetry } from './cdp-cleanup.mjs';

const require = createRequire(import.meta.url);
const { resolveGenshinCardFixture, resolveHeavyChatWithMvh } = require('../test-helpers/genshin-fixture.js');

const CHROME_PATH = process.env.CHROME_PATH || 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
const ST_ROOT = 'D:/ST/SillyTavern';
const ST_PLUGIN_DEST = path.join(ST_ROOT, 'plugins', 'st-rust-accelerator');
const ST_USER_DIR = path.join(ST_ROOT, 'data/default-user');
const ST_SETTINGS_PATH = path.join(ST_USER_DIR, 'settings.json');
const CHAR_DIR = path.join(ST_USER_DIR, 'characters');
const CHATS_DIR = path.join(ST_USER_DIR, 'chats');

const GENSHIN_FIXTURE = resolveGenshinCardFixture({ charactersDir: CHAR_DIR, chatsDir: CHATS_DIR });
const HEAVY_MVH_FIXTURE = resolveHeavyChatWithMvh({ chatsDir: CHATS_DIR });

const TEYVAT_AVATAR = GENSHIN_FIXTURE.avatar;
const MUSHOKU_CANDIDATES = [
    'Mushoku Tensei 1.0.1丨AvarsiSkull Dịch.png',
    '【Mira】Thất Nghiệp Chuyển Sinh[mushokutensei] V2.7.png',
];
const MIRA_VANDAO_AVATAR = '【Mira】Vấn Đạo.png';
const TEYVAT_CHAT_NAME = GENSHIN_FIXTURE.chatName;
const TEYVAT_CHAT_PATH = GENSHIN_FIXTURE.chatPath;
const DISK_PNG_COUNT = fs.readdirSync(CHAR_DIR).filter((f) => f.toLowerCase().endsWith('.png')).length;

const ST_PORT_BASE = 8189;
const CDP_PORT_BASE = 9349;

function sha256File(filePath) {
    return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

function sha256(strOrBuf) {
    return crypto.createHash('sha256').update(strOrBuf).digest('hex');
}

class CdpClient {
    constructor(wsUrl) {
        this.wsUrl = wsUrl;
        this.ws = null;
        this.nextId = 1;
        this.pending = new Map();
    }

    connect(timeoutMs = 10000) {
        return new Promise((resolve, reject) => {
            const ws = new WebSocket(this.wsUrl);
            this.ws = ws;
            const timer = setTimeout(() => {
                try { ws.close(); } catch (_) {}
                reject(new Error(`CDP connect timeout (${timeoutMs}ms)`));
            }, timeoutMs);
            ws.addEventListener('open', () => {
                clearTimeout(timer);
                resolve();
            });
            ws.addEventListener('error', (err) => {
                clearTimeout(timer);
                reject(err.error || new Error('CDP WebSocket error'));
            });
            ws.addEventListener('message', (ev) => {
                const msg = JSON.parse(String(ev.data));
                if (typeof msg.id === 'number') {
                    const p = this.pending.get(msg.id);
                    if (p) {
                        this.pending.delete(msg.id);
                        clearTimeout(p.timer);
                        if (msg.error) p.reject(new Error(`${msg.error.message} (${msg.error.code})`));
                        else p.resolve(msg.result);
                    }
                }
            });
        });
    }

    send(method, params = {}, options = {}) {
        const timeoutMs = options.timeoutMs ?? 20000;
        const id = this.nextId++;
        return new Promise((resolve, reject) => {
            if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
                reject(new Error(`CDP closed for ${method}`));
                return;
            }
            const timer = setTimeout(() => {
                if (this.pending.has(id)) {
                    this.pending.delete(id);
                    reject(new Error(`CDP timeout after ${timeoutMs}ms: ${method}`));
                }
            }, timeoutMs);
            this.pending.set(id, { resolve, reject, timer });
            this.ws.send(JSON.stringify({ id, method, params }));
        });
    }

    async evaluate(expression, options = {}) {
        const res = await this.send(
            'Runtime.evaluate',
            { expression, awaitPromise: true, returnByValue: true },
            options
        );
        if (res.exceptionDetails) {
            throw new Error(
                `Page eval exception: ${res.exceptionDetails.text} ${JSON.stringify(res.exceptionDetails.exception || {})}`
            );
        }
        return res.result?.value;
    }

    async forceGc() {
        try { await this.send('HeapProfiler.collectGarbage', {}, { timeoutMs: 5000 }); } catch (_) {}
    }

    close() {
        try { this.ws?.close(); } catch (_) {}
    }
}

function getWindowsPrivateBytesByPid(pid) {
    try {
        const out = execFileSync(
            'powershell',
            ['-NoProfile', '-Command', `(Get-Process -Id ${Number(pid)} -ErrorAction SilentlyContinue).PrivateMemorySize64`],
            { encoding: 'utf8', timeout: 5000 }
        ).trim();
        const val = Number(out);
        return Number.isFinite(val) && val > 0 ? val : 0;
    } catch (_) {
        return 0;
    }
}

function findRendererPid(userDataDir) {
    try {
        const norm = path.basename(userDataDir).replace(/'/g, "''");
        const cmd =
            `Get-CimInstance Win32_Process -Filter "Name='chrome.exe'" | ` +
            `Where-Object { $_.CommandLine -like '*${norm}*' -and $_.CommandLine -like '*--type=renderer*' } | ` +
            `Select-Object ProcessId, WorkingSetSize | ConvertTo-Json -Compress`;
        const out = execFileSync('powershell', ['-NoProfile', '-Command', cmd], { encoding: 'utf8', timeout: 6000 }).trim();
        if (!out) return null;
        const parsed = JSON.parse(out);
        const list = Array.isArray(parsed) ? parsed : [parsed];
        list.sort((a, b) => (b.WorkingSetSize || 0) - (a.WorkingSetSize || 0));
        return list[0]?.ProcessId || null;
    } catch (_) {
        return null;
    }
}

async function waitForHttpOk(url, timeoutMs = 45000) {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
        try {
            const res = await fetch(url);
            if (res.ok) return true;
        } catch (_) {}
        await new Promise((r) => setTimeout(r, 400));
    }
    throw new Error(`Timed out waiting for ${url}`);
}

function findChatRelativeName(avatar, partialName) {
    const charFolderName = avatar.replace(/\.png$/i, '');
    const dir = path.join(CHATS_DIR, charFolderName);
    if (!fs.existsSync(dir)) return null;
    const files = fs.readdirSync(dir)
        .filter((f) => f.endsWith('.jsonl'))
        .map((f) => ({ name: f, size: fs.statSync(path.join(dir, f)).size }))
        .sort((a, b) => b.size - a.size);
    if (files.length === 0) return null;
    const hit = (partialName ? files.find((f) => f.name.includes(partialName)) : null) || files[0];
    return hit ? hit.name.replace(/\.jsonl$/i, '') : null;
}

function resolveMushokuFixture() {
    for (const avatar of MUSHOKU_CANDIDATES) {
        if (!fs.existsSync(path.join(CHAR_DIR, avatar))) continue;
        const chatName = findChatRelativeName(avatar, 'imported') || findChatRelativeName(avatar, '');
        if (chatName) {
            return {
                avatar,
                chatName,
                chatPath: path.join(CHATS_DIR, avatar.replace(/\.png$/i, ''), `${chatName}.jsonl`),
            };
        }
    }
    return { avatar: MUSHOKU_CANDIDATES[0], chatName: null, chatPath: null };
}

function backupProtectedFiles(filePaths, backupRoot) {
    const records = [];
    for (let i = 0; i < filePaths.length; i++) {
        const origPath = filePaths[i];
        if (!origPath || !fs.existsSync(origPath)) continue;
        const bakPath = path.join(backupRoot, `bak_${i}_${path.basename(origPath)}`);
        fs.copyFileSync(origPath, bakPath);
        records.push({
            origPath,
            bakPath,
            origSha: sha256File(origPath),
            origSize: fs.statSync(origPath).size,
        });
    }
    return records;
}

function restoreProtectedFiles(records) {
    const restored = [];
    for (const rec of records) {
        if (!fs.existsSync(rec.bakPath)) continue;
        const curExists = fs.existsSync(rec.origPath);
        const curSha = curExists ? sha256File(rec.origPath) : null;
        if (curSha !== rec.origSha) {
            fs.copyFileSync(rec.bakPath, rec.origPath);
            restored.push(path.basename(rec.origPath));
        }
        assert.strictEqual(
            sha256File(rec.origPath),
            rec.origSha,
            `SHA-256 restore verification failed for ${rec.origPath}`
        );
    }
    return restored;
}

async function captureCdpMetrics(cdp, profileDir) {
    await cdp.forceGc();
    await new Promise((r) => setTimeout(r, 350));
    const perfRes = await cdp.send('Performance.getMetrics');
    const metricMap = Object.fromEntries((perfRes.metrics || []).map((m) => [m.name, m.value]));
    const rendererPid = findRendererPid(profileDir);
    const privateBytes = rendererPid ? getWindowsPrivateBytesByPid(rendererPid) : 0;
    return {
        rendererPrivateMB: Number((privateBytes / 1048576).toFixed(2)),
        jsHeapUsedMB: Number(((metricMap.JSHeapUsedSize || 0) / 1048576).toFixed(2)),
        documents: metricMap.Documents || 0,
        frames: metricMap.Frames || 0,
        nodes: metricMap.Nodes || 0,
    };
}

function classifyErrors(consoleErrors, pageExceptions) {
    const isBenignThirdPartyNoise = (entry) => {
        const text = typeof entry === 'string' ? entry : `${entry?.text || ''} ${entry?.url || ''}`;
        return (
            text.includes('No messages exist; initialization stopped') ||
            text.includes('about:srcdoc') ||
            text.includes('updateTableConfigs') ||
            (text.includes('TypeError: Failed to fetch') &&
                (text.includes('JS-Slash-Runner') || text.includes('st-memory-enhancement')))
        );
    };
    const relevantConsoleErrors = consoleErrors.filter((e) => !isBenignThirdPartyNoise(e));
    const relevantPageExceptions = pageExceptions.filter((e) => !isBenignThirdPartyNoise(e));
    return {
        totalConsoleErrors: consoleErrors.length,
        totalPageExceptions: pageExceptions.length,
        filteredConsoleNoiseCount: consoleErrors.length - relevantConsoleErrors.length,
        filteredPageNoiseCount: pageExceptions.length - relevantPageExceptions.length,
        relevantConsoleErrors,
        relevantPageExceptions,
        noiseEntries: [
            ...consoleErrors.filter(isBenignThirdPartyNoise).map((e) => ({ kind: 'console', ...e })),
            ...pageExceptions.filter(isBenignThirdPartyNoise).map((e) => ({ kind: 'exception', ...e })),
        ],
    };
}

async function runLiveSession({ mode, portOffset = 0, mushokuAvatar, mushokuChatName, miraVanDaoChatName, miraExpectedCount, backupRecords }) {
    const isBaseline = mode === 'baseline';
    const isGear1Fallback = mode === 'gear1-fallback';
    const stPort = ST_PORT_BASE + portOffset;
    const cdpPort = CDP_PORT_BASE + portOffset;
    const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), `st-live-cdp-${mode}-`));
    const tempChatFolder = path.join(CHATS_DIR, GENSHIN_FIXTURE.cardName);
    const tempChatName = `__st_rust_live_verify_${Date.now()}`;
    const tempChatPath = path.join(tempChatFolder, `${tempChatName}.jsonl`);

    // Ensure clean starting state for every pass, then toggle disabledExtensions explicitly
    restoreProtectedFiles(backupRecords);
    {
        const settings = JSON.parse(fs.readFileSync(ST_SETTINGS_PATH, 'utf8'));
        if (!settings.extension_settings) settings.extension_settings = {};
        let disabled = Array.isArray(settings.extension_settings.disabledExtensions)
            ? [...settings.extension_settings.disabledExtensions]
            : [];
        if (isBaseline) {
            if (!disabled.includes('third-party/st-rust-accelerator')) {
                disabled.push('third-party/st-rust-accelerator');
            }
        } else {
            disabled = disabled.filter((x) => x !== 'third-party/st-rust-accelerator');
        }
        settings.extension_settings.disabledExtensions = disabled;
        fs.writeFileSync(ST_SETTINGS_PATH, JSON.stringify(settings, null, 4), 'utf8');
    }

    const stProc = spawn('node', ['server.js', '--port', String(stPort), '--browserLaunchEnabled', 'false'], {
        cwd: ST_ROOT,
        stdio: ['ignore', 'pipe', 'pipe'],
    });
    const stLogs = [];
    stProc.stdout.on('data', (d) => stLogs.push(d.toString('utf8')));
    stProc.stderr.on('data', (d) => stLogs.push(d.toString('utf8')));

    let chromeProc = null;
    let cdp = null;

    try {
        await waitForHttpOk(`http://127.0.0.1:${stPort}/version`, 60000);
        chromeProc = spawn(
            CHROME_PATH,
            [
                `--remote-debugging-port=${cdpPort}`,
                `--user-data-dir=${profileDir}`,
                '--headless=new',
                '--disable-gpu',
                '--no-first-run',
                '--no-default-browser-check',
                '--window-size=1440,900',
                'about:blank',
            ],
            { stdio: 'ignore' }
        );

        await waitForHttpOk(`http://127.0.0.1:${cdpPort}/json/version`, 20000);
        const targets = await (await fetch(`http://127.0.0.1:${cdpPort}/json/list`)).json();
        const pageTarget = targets.find((t) => t.type === 'page') || targets[0];
        assert(pageTarget && pageTarget.webSocketDebuggerUrl, 'No Chrome page target found');

        cdp = new CdpClient(pageTarget.webSocketDebuggerUrl);
        await cdp.connect();
        await cdp.send('Runtime.enable');
        await cdp.send('Page.enable');
        await cdp.send('DOM.enable');
        await cdp.send('HeapProfiler.enable');
        await cdp.send('Performance.enable');

        let currentPhase = 'boot';
        const consoleErrors = [];
        const pageExceptions = [];
        cdp.ws.addEventListener('message', (ev) => {
            try {
                const msg = JSON.parse(String(ev.data));
                if (msg.method === 'Runtime.consoleAPICalled') {
                    const txt = (msg.params.args || []).map((a) => a.value || a.description || '').join(' ');
                    if (msg.params?.type === 'error') {
                        const topFrame = msg.params?.stackTrace?.callFrames?.[0];
                        consoleErrors.push({
                            phase: currentPhase,
                            text: txt,
                            url: topFrame?.url || '',
                            line: topFrame?.lineNumber ?? null,
                        });
                    }
                } else if (msg.method === 'Runtime.exceptionThrown') {
                    const details = msg.params?.exceptionDetails;
                    pageExceptions.push({
                        phase: currentPhase,
                        text: details?.exception?.description || details?.text || 'exceptionThrown',
                        url: details?.url || '',
                    });
                }
            } catch (_) {}
        });

        const bootT0 = performance.now();
        await cdp.send('Page.navigate', { url: `http://127.0.0.1:${stPort}/` });

        const bootReport = await cdp.evaluate(`(async () => {
            const deadline = Date.now() + 60000;
            while (Date.now() < deadline) {
                const ctx = window.SillyTavern && window.SillyTavern.getContext && window.SillyTavern.getContext();
                const charsLoaded = ctx && Array.isArray(ctx.characters) && ctx.characters.length >= ${DISK_PNG_COUNT};
                if (${isBaseline}) {
                    if (charsLoaded) break;
                } else {
                    const api = window.__ST_RUST_ACCELERATOR;
                    const drawerMounted = Boolean(document.getElementById('st-rust-accelerator-drawer'));
                    if (api && api.vaultClient && api.vaultClient.isReady() && charsLoaded && drawerMounted) break;
                }
                await new Promise(r => setTimeout(r, 250));
            }
            await new Promise(r => setTimeout(r, 1200));
            const ctx = window.SillyTavern.getContext();
            const api = window.__ST_RUST_ACCELERATOR;
            if (api && api.vaultClient) {
                await api.vaultClient.refreshStats().catch(() => {});
            }
            if (api && typeof api.checkServer === 'function') {
                await api.checkServer().catch(() => {});
            }
            const stats = api && typeof api.getStats === 'function' ? api.getStats() : null;
            return {
                hasStRustApi: Boolean(api),
                apiVersion: stats ? stats.version : null,
                mainThreadWasmLoaded: stats ? stats.mainThreadWasmLoaded : null,
                disabledExtensions: ctx.extensionSettings?.disabledExtensions || [],
                charCount: (ctx.characters || []).length,
                drawerReady: Boolean(document.getElementById('st-rust-accelerator-drawer')),
                drawerBadgeText: document.getElementById('st-rust-server-badge')?.textContent || '',
                drawerRomText: document.getElementById('st-rust-stat-rom')?.textContent || '',
                codecSelectVal: document.getElementById('st-rust-codec-select')?.value || null,
                nativeRafPreserved: typeof window.requestAnimationFrame === 'function' && window.requestAnimationFrame.toString().includes('[native code]'),
                rehydratePillCount: document.querySelectorAll('.st-rehydrate-pill').length,
                dualGear: stats ? stats.dualGear : null,
                vStats: api ? api.vaultClient.getStats() : null,
            };
        })()`, { timeoutMs: 70000 });
        const bootMs = Number((performance.now() - bootT0).toFixed(1));

        if (isBaseline) {
            assert.strictEqual(
                bootReport.hasStRustApi,
                false,
                `Baseline must have st-rust-accelerator disabled (disabledExtensions=${JSON.stringify(bootReport.disabledExtensions)})`
            );
        } else {
            assert.strictEqual(bootReport.hasStRustApi, true, 'Optimized must have st-rust-accelerator active');
            assert.strictEqual(bootReport.apiVersion, '4.0.0', 'API version must be 4.0.0');
            assert.strictEqual(bootReport.mainThreadWasmLoaded, false, 'Main thread must load 0 WASM instances');
            assert.strictEqual(bootReport.drawerReady, true, 'Drawer v4.0.0 must mount in real ST UI');
            assert.strictEqual(bootReport.codecSelectVal, 'lz4', 'Codec selector should initialize to lz4 in v4');
            assert.strictEqual(bootReport.vStats.storageBackend, 'memory', 'Real Chrome v4 MUST default to Zero-ROM memory backend');
            assert.strictEqual(bootReport.vStats.zeroRomMode, true, 'zeroRomMode must be true');
            assert.strictEqual(bootReport.vStats.romBytesUsed, 0, 'romBytesUsed must be 0 B');
            assert.strictEqual(bootReport.vStats.codecPreference, 'lz4', 'Default codecPreference must be lz4');
            assert.strictEqual(bootReport.vStats.hasSharedArrayBuffer, false);
            assert(bootReport.vStats.totalCompressedBytes <= 32 * 1024 * 1024, `Ring Arena compressed bytes must stay <= 32 MiB, got ${bootReport.vStats.totalCompressedBytes}`);
            if (isGear1Fallback) {
                assert(bootReport.vStats.linearMemoryBytes <= 56 * 1024 * 1024, `Gear 1 WASM linear memory (Scrubber + <=32MiB Ring Arena) must stay <= 56 MiB, got ${bootReport.vStats.linearMemoryBytes}`);
            } else {
                assert(bootReport.vStats.linearMemoryBytes <= 8 * 1024 * 1024, `Gear 2 WASM linear memory <= 8 MiB, got ${bootReport.vStats.linearMemoryBytes}`);
            }
            assert.strictEqual(bootReport.nativeRafPreserved, true, 'window.requestAnimationFrame must stay [native code]');
            assert.strictEqual(bootReport.rehydratePillCount, 0, '0 .st-rehydrate-pill badges allowed in v4');
            assert.ok(bootReport.drawerRomText.includes('0.00 MB (0 B)'), `Expected Drawer ROM 0.00 MB (0 B), got "${bootReport.drawerRomText}"`);

            if (isGear1Fallback) {
                assert.strictEqual(bootReport.dualGear?.gear, 1, `Gear 1 fallback expected, got ${JSON.stringify(bootReport.dualGear)}`);
                assert.strictEqual(bootReport.dualGear?.charactersAllFastHits, 0);
                assert.ok(bootReport.drawerBadgeText.includes('Gear 1: Pure WASM SIMD (Zero-ROM)'), `Expected Gear 1 badge, got "${bootReport.drawerBadgeText}"`);
            } else {
                assert.strictEqual(bootReport.dualGear?.gear, 2, `Gear 2 expected, got ${JSON.stringify(bootReport.dualGear)}`);
                assert.strictEqual(bootReport.dualGear?.rustReady, true);
                assert(bootReport.dualGear?.charactersAllFastHits >= 1, `Expected charactersAllFastHits >= 1, got ${bootReport.dualGear?.charactersAllFastHits}`);
                assert.ok(bootReport.drawerBadgeText.includes('Gear 2: Turbo Rust Native (Read-Only) + WASM SIMD'), `Expected Gear 2 badge, got "${bootReport.drawerBadgeText}"`);
            }
        }
        assert(bootReport.charCount >= DISK_PNG_COUNT, `Expected >= ${DISK_PNG_COUNT} characters in Live ST, got ${bootReport.charCount}`);

        const bootMetrics = await captureCdpMetrics(cdp, profileDir);

        if (isGear1Fallback) {
            const errSummary = classifyErrors(consoleErrors, pageExceptions);
            assert.strictEqual(errSummary.relevantConsoleErrors.length, 0, `[${mode}] Console errors: ${JSON.stringify(errSummary.relevantConsoleErrors)}`);
            assert.strictEqual(errSummary.relevantPageExceptions.length, 0, `[${mode}] Page exceptions: ${JSON.stringify(errSummary.relevantPageExceptions)}`);
            return { mode, bootMs, bootReport, bootMetrics, errorSummary: errSummary };
        }

        // Open Teyvat3 heavy chat (45.34 MB)
        currentPhase = 'teyvat3-open';
        const teyvatReport = await cdp.evaluate(`(async () => {
            if (!window.__liveDiagInstalled) {
                window.__liveDiagInstalled = true;
                window.__liveDiagLogs = [];
                const origF = window.fetch;
                window.fetch = async function(res, init) {
                    const url = typeof res === 'string' ? res : (res && res.url ? res.url : '');
                    const out = await origF.apply(this, arguments);
                    if (url.includes('/api/chats/save')) {
                        window.__liveDiagLogs.push({
                            url: '/api/chats/save',
                            ok: out?.ok,
                            status: out?.status,
                        });
                    }
                    return out;
                };
            }
            const initCtx = window.SillyTavern.getContext();
            const chars = initCtx.characters || [];
            const teyvatIdx = chars.findIndex((c) => c.avatar === ${JSON.stringify(TEYVAT_AVATAR)});
            const t0 = performance.now();
            await initCtx.selectCharacterById(teyvatIdx);
            if (chars[teyvatIdx]?.chat !== ${JSON.stringify(TEYVAT_CHAT_NAME)}) {
                await initCtx.openCharacterChat(${JSON.stringify(TEYVAT_CHAT_NAME)});
            }
            await new Promise((r) => setTimeout(r, 2000));
            const ctx = window.SillyTavern.getContext();
            const thVars = window.TavernHelper && typeof window.TavernHelper.getVariables === 'function'
                ? window.TavernHelper.getVariables({ type: 'chat' })
                : null;
            return {
                elapsedMs: Number((performance.now() - t0).toFixed(1)),
                chatLen: (ctx.chat || []).length,
                hasVarsRefLeftover: Boolean(ctx.chatMetadata?.variables?.__st_rust_vault_ref),
                hasWbRefLeftover: Boolean(ctx.chatMetadata?.world_backstage_v1?.__st_rust_vault_ref),
                hasSheetsRefLeftover: Boolean(ctx.chatMetadata?.sheets?.__st_rust_vault_ref),
                thVarCount: thVars && typeof thVars === 'object' ? Object.keys(thVars).length : 0,
                non200SaveCount: (window.__liveDiagLogs || []).filter((l) => l.url === '/api/chats/save' && (!l.ok || l.status !== 200)).length,
            };
        })()`, { timeoutMs: 90000 });

        assert.strictEqual(teyvatReport.hasVarsRefLeftover, false);
        assert.strictEqual(teyvatReport.hasWbRefLeftover, false);
        assert.strictEqual(teyvatReport.hasSheetsRefLeftover, false);
        assert(teyvatReport.thVarCount > 0, 'TavernHelper.getVariables({type:"chat"}) must return real keys');
        assert.strictEqual(teyvatReport.non200SaveCount, 0);

        const teyvatMetrics = await captureCdpMetrics(cdp, profileDir);

        // Run functional hybrid-chat verification only in Optimized pass
        let liveFeatureReport = null;
        if (!isBaseline) {
            const teyvatLines = fs.readFileSync(TEYVAT_CHAT_PATH, 'utf8').split(/\r?\n/).filter(Boolean);
            const origTeyvatChat = teyvatLines.map(JSON.parse);
            const testMessages = Array.from({ length: 22 }, (_, i) => ({
                name: i % 2 === 0 ? 'Sensei' : 'Tawa',
                is_user: i % 2 === 0,
                send_date: `2026-11-14@${i}`,
                mes: `Tin nhắn kiểm thử thứ ${i} tại Phố Cổ Hà Nội`,
                variables: [{ turnVar: i, historyBlob: 'V'.repeat(4800) }],
                swipes: [`Tin nhắn ${i} swipe A ` + 'S'.repeat(4600), `Tin nhắn ${i} swipe B`],
                extra: {
                    reasoning: `Lý luận ẩn bước ${i} ` + 'R'.repeat(4600),
                    world_backstage: { turnNote: `backstage_${i}_` + 'B'.repeat(4600) },
                },
            }));
            const largeVars = {};
            for (let i = 0; i < 60; i++) {
                largeVars[`prompt_tpl_var_${i}`] = 'X'.repeat(42000);
            }
            const expectedWorldBackstage = {
                schemaVersion: 14,
                recoveryPoints: [
                    {
                        id: 'rp_live_1',
                        createdAt: '2026-11-14T00:00:00.000Z',
                        reason: 'manual',
                        label: 'Live ST Point',
                        schemaVersion: 14,
                        state: { customNote: 'W'.repeat(8000) },
                    },
                ],
                loreState: { activeChapter: 9 },
            };
            const mvhSource = HEAVY_MVH_FIXTURE.found && HEAVY_MVH_FIXTURE.line0?.chat_metadata?.multiverse_hypervisor
                ? HEAVY_MVH_FIXTURE.line0.chat_metadata.multiverse_hypervisor
                : { megaBlob: 'M'.repeat(Math.floor(4.5 * 1024 * 1024)) };
            const hybridLine0 = {
                ...origTeyvatChat[0],
                chat_metadata: {
                    ...(origTeyvatChat[0].chat_metadata || {}),
                    variables: largeVars,
                    world_backstage_v1: expectedWorldBackstage,
                    custom_p15_small: { tag: 'live_auto_warm', payload: 'C'.repeat(8000) },
                    multiverse_hypervisor: mvhSource,
                },
            };
            const hybridFullChat = [hybridLine0, ...testMessages];
            fs.mkdirSync(tempChatFolder, { recursive: true });
            fs.writeFileSync(tempChatPath, hybridFullChat.map((line) => JSON.stringify(line)).join('\n') + '\n', 'utf8');

            currentPhase = 'hybrid-temp-chat';
            liveFeatureReport = await cdp.evaluate(`(async () => {
                const initCtx = window.SillyTavern.getContext();
                const api = window.__ST_RUST_ACCELERATOR;
                // Wait briefly for any background debounced save from Teyvat3 open to settle before switching
                await new Promise((r) => setTimeout(r, 2000));
                for (let attempt = 0; attempt < 5; attempt++) {
                    try {
                        await initCtx.openCharacterChat(${JSON.stringify(tempChatName)});
                        break;
                    } catch (err) {
                        if (attempt === 4 || !String(err).includes('Timed out waiting for condition')) throw err;
                        await new Promise((r) => setTimeout(r, 1500));
                    }
                }
                await new Promise((r) => setTimeout(r, 1500));
                const ctx = window.SillyTavern.getContext();

                const wbAfterOpen = ctx.chatMetadata.world_backstage_v1;
                const varsAfterOpen = ctx.chatMetadata.variables;
                const customAfterOpen = ctx.chatMetadata.custom_p15_small;
                const mvhAfterOpen = ctx.chatMetadata.multiverse_hypervisor;
                const wbHasRef = Boolean(wbAfterOpen && wbAfterOpen.__st_rust_vault_ref);
                const varsHasRef = Boolean(varsAfterOpen && varsAfterOpen.__st_rust_vault_ref);
                const customWarmOk = Boolean(customAfterOpen && !customAfterOpen.__st_rust_vault_ref && customAfterOpen.tag === 'live_auto_warm');
                const mvhStayedCold = Boolean(mvhAfterOpen && mvhAfterOpen.__st_rust_vault_ref);
                const wbValid = Boolean(wbAfterOpen && wbAfterOpen.recoveryPoints && wbAfterOpen.recoveryPoints[0]?.id === 'rp_live_1');
                const largeVarsCount = varsAfterOpen ? Object.keys(varsAfterOpen).length : 0;

                const mes1El = document.querySelector('#chat .mes[mesid="1"] .mes_edit') || document.querySelector('#chat .mes[mesid="1"]');
                if (mes1El) {
                    mes1El.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, cancelable: true }));
                    await new Promise((r) => setTimeout(r, 250));
                }
                for (let t = 0; t < 20 && (ctx.chat[1]?.swipes?.__st_rust_vault_ref || ctx.chat[1]?.variables?.__st_rust_vault_ref); t++) {
                    await new Promise((r) => setTimeout(r, 50));
                }
                const oldMsgHydratedOnPointer =
                    Array.isArray(ctx.chat[1]?.swipes) &&
                    !ctx.chat[1]?.variables?.__st_rust_vault_ref &&
                    !ctx.chat[1]?.extra?.world_backstage?.__st_rust_vault_ref;

                ctx.chatMetadata.liveSaveCheck = 'yes_saved';
                const saveT0 = performance.now();
                await ctx.saveChat();
                const saveMs = Number((performance.now() - saveT0).toFixed(1));

                const vp = document.createElement('div');
                vp.className = 'mv-hud-viewport';
                vp.style.cssText = 'position:relative;width:400px;height:200px;';
                const makeTab = (id, slot, hidden) => {
                    const f = document.createElement('iframe');
                    f.id = id;
                    f.setAttribute('data-mv-slot-id', slot);
                    f.style.display = hidden ? 'none' : 'block';
                    f.srcdoc = '<html><body><div>MVH ' + slot + '</div></body></html>';
                    return f;
                };
                const f0 = makeTab('TH-message--999--0', 'slot_0', false);
                const f1 = makeTab('TH-message--999--1', 'slot_1', true);
                const f2 = makeTab('TH-message--999--2', 'slot_2', true);
                vp.append(f0, f1, f2);
                document.getElementById('chat').appendChild(vp);
                await new Promise((r) => setTimeout(r, 250));
                const hiddenTabsConnected = f1.isConnected && f2.isConnected && f1.parentNode === vp && f2.parentNode === vp;
                vp.remove();

                const sel = document.getElementById('st-rust-codec-select');
                if (sel) {
                    sel.value = 'zstd';
                    sel.dispatchEvent(new Event('change', { bubbles: true }));
                    await new Promise((r) => setTimeout(r, 250));
                }
                await api.vaultClient.refreshStats().catch(() => {});
                const postCodec = api.vaultClient.getStats().codecPreference;
                if (sel) {
                    sel.value = 'lz4';
                    sel.dispatchEvent(new Event('change', { bubbles: true }));
                    await new Promise((r) => setTimeout(r, 150));
                }

                return {
                    wbHasRef,
                    varsHasRef,
                    customWarmOk,
                    mvhStayedCold,
                    wbValid,
                    largeVarsCount,
                    oldMsgHydratedOnPointer,
                    saveMs,
                    hiddenTabsConnected,
                    postCodec,
                    non200SaveCount: (window.__liveDiagLogs || []).filter((l) => l.url === '/api/chats/save' && (!l.ok || l.status !== 200)).length,
                };
            })()`, { timeoutMs: 45000 });

            const diskSavedLines = fs.readFileSync(tempChatPath, 'utf8').split(/\r?\n/).filter(Boolean).map(JSON.parse);
            const savedWb = diskSavedLines[0].chat_metadata.world_backstage_v1;
            assert(savedWb && typeof savedWb === 'object' && !savedWb.__st_rust_vault_ref);
            assert.deepStrictEqual(savedWb.loreState, expectedWorldBackstage.loreState);
            assert.strictEqual(
                sha256(JSON.stringify(savedWb.recoveryPoints[0].state)),
                sha256(JSON.stringify(expectedWorldBackstage.recoveryPoints[0].state))
            );
            const savedVars = diskSavedLines[0].chat_metadata.variables || {};
            for (let i = 0; i < 60; i++) {
                assert.strictEqual(savedVars[`prompt_tpl_var_${i}`], 'X'.repeat(42000));
            }
            assert.strictEqual(
                sha256(JSON.stringify(diskSavedLines[0].chat_metadata.multiverse_hypervisor)),
                sha256(JSON.stringify(hybridLine0.chat_metadata.multiverse_hypervisor))
            );
            assert.strictEqual(diskSavedLines.length, hybridFullChat.length);
            assert.strictEqual(liveFeatureReport.wbHasRef, false);
            assert.strictEqual(liveFeatureReport.varsHasRef, false);
            assert.strictEqual(liveFeatureReport.customWarmOk, true, 'Line 0 <= 4 MiB custom field must auto-warm');
            assert.strictEqual(liveFeatureReport.mvhStayedCold, true, 'Line 0 > 4 MiB MVH must stay cold when MVH off');
            assert.strictEqual(liveFeatureReport.wbValid, true);
            assert(liveFeatureReport.largeVarsCount >= 60);
            assert.strictEqual(liveFeatureReport.oldMsgHydratedOnPointer, true);
            assert.strictEqual(liveFeatureReport.hiddenTabsConnected, true);
            assert.strictEqual(liveFeatureReport.postCodec, 'zstd');
            assert.strictEqual(liveFeatureReport.non200SaveCount, 0);

            await cdp.evaluate(`(async () => {
                await new Promise((r) => setTimeout(r, 600));
                await window.SillyTavern.getContext().openCharacterChat(${JSON.stringify(TEYVAT_CHAT_NAME)});
                await new Promise((r) => setTimeout(r, 1000));
            })()`, { timeoutMs: 45000 });
        }

        // Open Mushoku heavy chat
        currentPhase = 'mushoku-open';
        let mushokuReport = null;
        if (mushokuChatName && mushokuAvatar) {
            mushokuReport = await cdp.evaluate(`(async () => {
                const initCtx = window.SillyTavern.getContext();
                const chars = initCtx.characters || [];
                const idx = chars.findIndex((c) => c.avatar === ${JSON.stringify(mushokuAvatar)});
                if (idx >= 0) {
                    const t0 = performance.now();
                    for (let attempt = 0; attempt < 20; attempt++) {
                        await window.SillyTavern.getContext().selectCharacterById(idx);
                        if (String(window.SillyTavern.getContext().characterId) === String(idx)) break;
                        await new Promise((r) => setTimeout(r, 250));
                    }
                    await new Promise((r) => setTimeout(r, 800));
                    await window.SillyTavern.getContext().openCharacterChat(${JSON.stringify(mushokuChatName)});
                    await new Promise((r) => setTimeout(r, 1500));
                    const ctx = window.SillyTavern.getContext();
                    return {
                        opened: true,
                        elapsedMs: Number((performance.now() - t0).toFixed(1)),
                        chatLen: (ctx.chat || []).length,
                    };
                }
                return { opened: false };
            })()`, { timeoutMs: 45000 });
        }

        // Open 【Mira】Vấn Đạo (dynamic message count from disk .jsonl) & verify zero tail truncation
        currentPhase = 'mira-vandao-open';
        let miraVanDaoReport = null;
        if (miraVanDaoChatName && miraExpectedCount > 0) {
            const expectedLastId = miraExpectedCount - 1;
            const tailIds = Array.from(
                { length: Math.min(8, miraExpectedCount) },
                (_, idx) => expectedLastId - idx
            ).reverse();
            miraVanDaoReport = await cdp.evaluate(`(async () => {
                const initCtx = window.SillyTavern.getContext();
                const chars = initCtx.characters || [];
                const idx = chars.findIndex((c) => c.avatar === ${JSON.stringify(MIRA_VANDAO_AVATAR)});
                if (idx >= 0) {
                    const t0 = performance.now();
                    for (let attempt = 0; attempt < 20; attempt++) {
                        await window.SillyTavern.getContext().selectCharacterById(idx);
                        if (String(window.SillyTavern.getContext().characterId) === String(idx)) break;
                        await new Promise((r) => setTimeout(r, 250));
                    }
                    await new Promise((r) => setTimeout(r, 800));
                    await window.SillyTavern.getContext().openCharacterChat(${JSON.stringify(miraVanDaoChatName)});
                    await new Promise((r) => setTimeout(r, 2200));
                    const ctx = window.SillyTavern.getContext();
                    const mesEls = Array.from(document.querySelectorAll('#chat .mes'));
                    const mesIds = mesEls.map((el) => Number(el.getAttribute('mesid'))).filter((n) => !Number.isNaN(n));
                    const tailIdsExpected = ${JSON.stringify(tailIds)};
                    const lastMes = document.querySelector('#chat .mes[mesid="${expectedLastId}"]');
                    const hasAnyIframe = mesEls.some((el) => Boolean(el.querySelector('iframe') || el.querySelector('.st-shadow-snapshot-host')));
                    const api = window.__ST_RUST_ACCELERATOR;
                    return {
                        opened: true,
                        elapsedMs: Number((performance.now() - t0).toFixed(1)),
                        chatLen: (ctx.chat || []).length,
                        domCount: mesEls.length,
                        mesIds,
                        expectedLastId: ${expectedLastId},
                        hasTailIds: tailIdsExpected.every((id) => mesIds.includes(id)),
                        lastMesHasIframe: Boolean(lastMes && (lastMes.querySelector('iframe') || lastMes.querySelector('.st-shadow-snapshot-host'))),
                        hasAnyIframe,
                        lastMesHeight: lastMes ? Math.round(lastMes.getBoundingClientRect().height) : 0,
                        scrollerStats: api && api.scroller ? api.scroller.getStats() : null,
                    };
                }
                return { opened: false };
            })()`, { timeoutMs: 45000 });
            if (miraVanDaoReport && miraVanDaoReport.opened) {
                assert.strictEqual(miraVanDaoReport.chatLen, miraExpectedCount, `[${mode}] Mira Van Dao chatLen must be ${miraExpectedCount}`);
                assert.strictEqual(miraVanDaoReport.hasTailIds, true, `[${mode}] Mira Van Dao DOM must retain tail ${JSON.stringify(tailIds)} (got ${JSON.stringify(miraVanDaoReport.mesIds)})`);
                assert.strictEqual(miraVanDaoReport.hasAnyIframe, true, `[${mode}] Mira Van Dao must retain iframe/snapshot at tail`);
                if (!isBaseline && miraVanDaoReport.scrollerStats) {
                    assert.strictEqual(miraVanDaoReport.scrollerStats.totalMessages, miraExpectedCount, `[${mode}] scroller.totalMessages must be ${miraExpectedCount}`);
                }
            }
        }

        let v4RuntimeAudit = null;
        if (!isBaseline) {
            v4RuntimeAudit = await cdp.evaluate(`(async () => {
                const ctx = window.SillyTavern.getContext();
                const api = window.__ST_RUST_ACCELERATOR;
                const fakePayload = {
                    globalLore: [
                        { uid: 'g3_const', world: 'g3_audit', comment: 'g3_const', key: [], constant: true, content: 'keep', disable: false },
                        { uid: 'g3_miss_1', world: 'g3_audit', comment: 'g3_miss_1', key: ['__g3_unmatched_key_1__'], content: 'skip', disable: false },
                        { uid: 'g3_miss_2', world: 'g3_audit', comment: 'g3_miss_2', key: ['__g3_unmatched_key_2__'], content: 'skip', disable: false },
                    ],
                    characterLore: [],
                    chatLore: [],
                    personaLore: [],
                };
                const wiEvent = (ctx.eventTypes && ctx.eventTypes.WORLDINFO_ENTRIES_LOADED) || 'worldinfo_entries_loaded';
                await ctx.eventSource.emit(wiEvent, fakePayload);
                await api.vaultClient.refreshStats().catch(() => {});
                const stats = api.getStats();
                return {
                    constDisabled: Boolean(fakePayload.globalLore[0].disable),
                    miss1Disabled: Boolean(fakePayload.globalLore[1].disable),
                    miss2Disabled: Boolean(fakePayload.globalLore[2].disable),
                    nativeRafPreserved: typeof window.requestAnimationFrame === 'function' && window.requestAnimationFrame.toString().includes('[native code]'),
                    rehydratePillCount: document.querySelectorAll('.st-rehydrate-pill').length,
                    stats,
                };
            })()`, { timeoutMs: 25000 });

            assert.strictEqual(v4RuntimeAudit.constDisabled, false, 'Constant WI entry must never be disabled');
            assert.strictEqual(v4RuntimeAudit.miss1Disabled, true, 'Unmatched WI entry 1 must be pre-filtered');
            assert.strictEqual(v4RuntimeAudit.miss2Disabled, true, 'Unmatched WI entry 2 must be pre-filtered');
            assert.strictEqual(v4RuntimeAudit.nativeRafPreserved, true, 'window.rAF must remain [native code]');
            assert.strictEqual(v4RuntimeAudit.rehydratePillCount, 0, '0 .st-rehydrate-pill allowed');
            assert.strictEqual(v4RuntimeAudit.stats.vaultStats.storageBackend, 'memory');
            assert.strictEqual(v4RuntimeAudit.stats.vaultStats.romBytesUsed, 0);
            assert(v4RuntimeAudit.stats.vaultStats.chatEntries <= 1, `Single-Active-Chat Heap must hold <= 1 chat, got ${v4RuntimeAudit.stats.vaultStats.chatEntries}`);
            assert(v4RuntimeAudit.stats.worldbookScannerStats.preFilterRuns >= 1, 'preFilterRuns must be >= 1');
            assert(v4RuntimeAudit.stats.worldbookScannerStats.preFilterSkippedEntries > 0, 'preFilterSkippedEntries must be > 0');
            assert.strictEqual(v4RuntimeAudit.stats.canvasStats.parentWindowRafPatched, false, 'CanvasThrottler must not patch parent window.rAF');
        }

        const finalMetrics = await captureCdpMetrics(cdp, profileDir);
        const errorSummary = classifyErrors(consoleErrors, pageExceptions);
        if (!isBaseline) {
            assert.strictEqual(
                errorSummary.relevantConsoleErrors.length,
                0,
                `[${mode}] Expected 0 relevant console errors, got: ${JSON.stringify(errorSummary.relevantConsoleErrors)}`
            );
            assert.strictEqual(
                errorSummary.relevantPageExceptions.length,
                0,
                `[${mode}] Expected 0 relevant page exceptions, got: ${JSON.stringify(errorSummary.relevantPageExceptions)}`
            );
        }

        return {
            mode,
            bootMs,
            bootReport,
            bootMetrics,
            teyvatReport,
            teyvatMetrics,
            mushokuReport,
            miraVanDaoReport,
            v4RuntimeAudit,
            finalMetrics,
            liveFeatureReport,
            errorSummary,
        };
    } finally {
        try { fs.rmSync(tempChatPath, { force: true }); } catch (_) {}
        try { cdp?.close(); } catch (_) {}
        await killProcessTree(chromeProc?.pid);
        await killProcessTree(stProc?.pid);
        await removeDirWithRetry(profileDir, 8, 350);
    }
}

function fmtDelta(base, opt, unit = '') {
    if (!base) return 'N/A';
    const pct = (((opt - base) / base) * 100).toFixed(1);
    const sign = opt - base > 0 ? '+' : '';
    return `${base}${unit} -> ${opt}${unit} (${sign}${pct}%)`;
}

async function main() {
    if (!fs.existsSync(CHROME_PATH)) {
        throw new Error(`Chrome binary not found at ${CHROME_PATH}`);
    }

    const orphaned = await cleanupOrphanedCdpTempDirs();
    if (orphaned > 0) {
        console.log(`[LiveST] Cleaned ${orphaned} orphaned temp dir(s) before startup.`);
    }

    const mushokuFix = resolveMushokuFixture();
    const mushokuAvatar = mushokuFix.avatar;
    const mushokuChatName = mushokuFix.chatName;
    const mushokuChatPath = mushokuFix.chatPath;
    const miraVanDaoChatName = findChatRelativeName(MIRA_VANDAO_AVATAR, '2026-') || null;
    const miraVanDaoChatPath = miraVanDaoChatName
        ? path.join(CHATS_DIR, MIRA_VANDAO_AVATAR.replace(/\.png$/i, ''), `${miraVanDaoChatName}.jsonl`)
        : null;
    const miraExpectedCount = miraVanDaoChatPath && fs.existsSync(miraVanDaoChatPath)
        ? Math.max(0, fs.readFileSync(miraVanDaoChatPath, 'utf8').split(/\r?\n/).filter(Boolean).length - 1)
        : 0;

    const backupDir = fs.mkdtempSync(path.join(os.tmpdir(), 'st-live-bak-'));
    const pluginHideRoot = fs.mkdtempSync(path.resolve(process.cwd(), '.tmp-live-plugin-hide-'));
    const hiddenPluginPath = path.join(pluginHideRoot, 'st-rust-accelerator');
    let pluginMoved = false;

    const protectedPaths = [
        path.join(CHAR_DIR, TEYVAT_AVATAR),
        ...(fs.existsSync(path.join(CHAR_DIR, mushokuAvatar)) ? [path.join(CHAR_DIR, mushokuAvatar)] : []),
        ...(fs.existsSync(path.join(CHAR_DIR, MIRA_VANDAO_AVATAR)) ? [path.join(CHAR_DIR, MIRA_VANDAO_AVATAR)] : []),
        ST_SETTINGS_PATH,
        TEYVAT_CHAT_PATH,
        ...(mushokuChatPath ? [mushokuChatPath] : []),
        ...(miraVanDaoChatPath ? [miraVanDaoChatPath] : []),
    ];
    const backupRecords = backupProtectedFiles(protectedPaths, backupDir);
    console.log(`[LiveST] Active Genshin card: ${TEYVAT_AVATAR} (${(GENSHIN_FIXTURE.cardBytes / 1048576).toFixed(2)} MiB) | Mushoku: ${mushokuAvatar} | MVH fixture: ${HEAVY_MVH_FIXTURE.found ? path.basename(HEAVY_MVH_FIXTURE.chatPath) : 'synthetic'} | Mira msgs: ${miraExpectedCount}`);
    console.log(`[LiveST] Backed up ${backupRecords.length} real files to ${backupDir} (SHA-256 protected).`);

    try {
        console.log('\n=== PASS 1: BASELINE (st-rust-accelerator DISABLED) ===');
        const baseline = await runLiveSession({ mode: 'baseline', portOffset: 0, mushokuAvatar, mushokuChatName, miraVanDaoChatName, miraExpectedCount, backupRecords });

        console.log('\n=== PASS 2: GEAR 2 (st-rust-accelerator v4.0.0 Read-Only Native + WASM SIMD, 0 B ROM) ===');
        const optimized = await runLiveSession({ mode: 'gear2', portOffset: 1, mushokuAvatar, mushokuChatName, miraVanDaoChatName, miraExpectedCount, backupRecords });

        assert(optimized.bootMs < baseline.bootMs, `Gear 2 Boot must be faster than Baseline (${baseline.bootMs} ms -> ${optimized.bootMs} ms)`);
        assert(optimized.finalMetrics.rendererPrivateMB < baseline.finalMetrics.rendererPrivateMB, `Final PrivateMB must decrease (${baseline.finalMetrics.rendererPrivateMB} -> ${optimized.finalMetrics.rendererPrivateMB})`);
        assert(optimized.finalMetrics.jsHeapUsedMB < baseline.finalMetrics.jsHeapUsedMB, `Final JSHeapUsed must decrease (${baseline.finalMetrics.jsHeapUsedMB} -> ${optimized.finalMetrics.jsHeapUsedMB})`);

        console.log('\n=== PASS 3: GEAR 1 FALLBACK (Server Plugin Absent -> 1-Click Pure WASM SIMD, 0 B ROM) ===');
        if (fs.existsSync(ST_PLUGIN_DEST)) {
            fs.renameSync(ST_PLUGIN_DEST, hiddenPluginPath);
            pluginMoved = true;
        }
        const gear1 = await runLiveSession({ mode: 'gear1-fallback', portOffset: 2, mushokuAvatar, mushokuChatName, miraVanDaoChatName, miraExpectedCount, backupRecords });

        console.log('\n=== A/B COMPARISON REPORT (Real SillyTavern + Chrome CDP v4.0.0 Gate G3) ===');
        console.log('Boot time (Gear2):', fmtDelta(baseline.bootMs, optimized.bootMs, ' ms'));
        console.log('Boot time (Gear1):', fmtDelta(baseline.bootMs, gear1.bootMs, ' ms'));
        console.log('Boot PrivateMB   :', fmtDelta(baseline.bootMetrics.rendererPrivateMB, optimized.bootMetrics.rendererPrivateMB, ' MB'));
        console.log('Boot JSHeapUsed  :', fmtDelta(baseline.bootMetrics.jsHeapUsedMB, optimized.bootMetrics.jsHeapUsedMB, ' MB'));
        console.log('Boot JSHeap G1   :', fmtDelta(baseline.bootMetrics.jsHeapUsedMB, gear1.bootMetrics.jsHeapUsedMB, ' MB'));
        console.log('Genshin Open     :', fmtDelta(baseline.teyvatReport.elapsedMs, optimized.teyvatReport.elapsedMs, ' ms'));
        console.log('Genshin PrivateMB:', fmtDelta(baseline.teyvatMetrics.rendererPrivateMB, optimized.teyvatMetrics.rendererPrivateMB, ' MB'));
        console.log('Genshin JSHeap   :', fmtDelta(baseline.teyvatMetrics.jsHeapUsedMB, optimized.teyvatMetrics.jsHeapUsedMB, ' MB'));
        console.log('Final PrivateMB  :', fmtDelta(baseline.finalMetrics.rendererPrivateMB, optimized.finalMetrics.rendererPrivateMB, ' MB'));
        console.log('Final JSHeapUsed :', fmtDelta(baseline.finalMetrics.jsHeapUsedMB, optimized.finalMetrics.jsHeapUsedMB, ' MB'));
        console.log('Final Documents  :', fmtDelta(baseline.finalMetrics.documents, optimized.finalMetrics.documents));
        console.log('Final Frames     :', fmtDelta(baseline.finalMetrics.frames, optimized.finalMetrics.frames));
        console.log('Final DOM Nodes  :', fmtDelta(baseline.finalMetrics.nodes, optimized.finalMetrics.nodes));
        console.log('ROM Used (G2/G1) :', `${optimized.bootReport.vStats.romBytesUsed} B / ${gear1.bootReport.vStats.romBytesUsed} B`);
        console.log('WASM Linear(G2/1):', `${(optimized.bootReport.vStats.linearMemoryBytes / 1048576).toFixed(2)} MiB / ${(gear1.bootReport.vStats.linearMemoryBytes / 1048576).toFixed(2)} MiB`);
        console.log('V4 Gate G3 Audit :', JSON.stringify({
            gear2FastHits: optimized.bootReport.dualGear.charactersAllFastHits,
            gear2ScanMs: optimized.bootReport.dualGear.lastFastScanMs,
            gear1Gear: gear1.bootReport.dualGear.gear,
            preFilterRuns: optimized.v4RuntimeAudit.stats.worldbookScannerStats.preFilterRuns,
            preFilterSkipped: optimized.v4RuntimeAudit.stats.worldbookScannerStats.preFilterSkippedEntries,
            chatEntries: optimized.v4RuntimeAudit.stats.vaultStats.chatEntries,
            singleChatEvictions: optimized.v4RuntimeAudit.stats.rehydrationStats.singleChatEvictions,
            skippedTextStreamMutations: optimized.v4RuntimeAudit.stats.unifiedObserverStats?.skippedTextStreamMutations,
            parentWindowRafPatched: optimized.v4RuntimeAudit.stats.canvasStats?.parentWindowRafPatched,
            rehydratePills: optimized.v4RuntimeAudit.rehydratePillCount,
        }));
        if (optimized.miraVanDaoReport && optimized.miraVanDaoReport.opened) {
            console.log('Mira Van Dao DOM :', JSON.stringify({
                expectedMsgs: miraExpectedCount,
                baselineDomCount: baseline.miraVanDaoReport?.domCount,
                optimizedDomCount: optimized.miraVanDaoReport.domCount,
                hasTailIds: optimized.miraVanDaoReport.hasTailIds,
                lastMesHasIframe: optimized.miraVanDaoReport.lastMesHasIframe,
                hasAnyIframe: optimized.miraVanDaoReport.hasAnyIframe,
                lastMesHeight: optimized.miraVanDaoReport.lastMesHeight,
                scrollerStats: optimized.miraVanDaoReport.scrollerStats,
            }));
        }

        console.log('\n=== THIRD-PARTY NOISE & ERROR COMPARISON (Baseline vs Gear 2 vs Gear 1) ===');
        console.log('Baseline Errors  :', JSON.stringify({
            consoleNoise: baseline.errorSummary.filteredConsoleNoiseCount,
            pageNoise: baseline.errorSummary.filteredPageNoiseCount,
            relevantConsoleErrors: baseline.errorSummary.relevantConsoleErrors,
            relevantPageExceptions: baseline.errorSummary.relevantPageExceptions,
            noiseEntries: baseline.errorSummary.noiseEntries,
        }, null, 2));
        console.log('Gear 2 Errors    :', JSON.stringify({
            consoleNoise: optimized.errorSummary.filteredConsoleNoiseCount,
            pageNoise: optimized.errorSummary.filteredPageNoiseCount,
            relevantConsoleErrors: optimized.errorSummary.relevantConsoleErrors,
            relevantPageExceptions: optimized.errorSummary.relevantPageExceptions,
            noiseEntries: optimized.errorSummary.noiseEntries,
        }, null, 2));
        console.log('Gear 1 Errors    :', JSON.stringify({
            consoleNoise: gear1.errorSummary.filteredConsoleNoiseCount,
            pageNoise: gear1.errorSummary.filteredPageNoiseCount,
            relevantConsoleErrors: gear1.errorSummary.relevantConsoleErrors,
            relevantPageExceptions: gear1.errorSummary.relevantPageExceptions,
        }, null, 2));

        console.log('\n[PASS] Live SillyTavern A/B + Real Chrome CDP v4.0.0 Gate G3 PASSED 100%!');
    } finally {
        if (pluginMoved && fs.existsSync(hiddenPluginPath)) {
            if (fs.existsSync(ST_PLUGIN_DEST)) {
                fs.rmSync(ST_PLUGIN_DEST, { recursive: true, force: true });
            }
            fs.renameSync(hiddenPluginPath, ST_PLUGIN_DEST);
        }
        const restored = restoreProtectedFiles(backupRecords);
        console.log(`[LiveST] Restored & verified SHA-256 for ${restored.length} modified user file(s):`, restored);
        await removeDirWithRetry(backupDir, 8, 350);
        await removeDirWithRetry(pluginHideRoot, 8, 350);
        const stCoreDirty = execFileSync('git', ['-C', ST_ROOT, 'status', '--short'], { encoding: 'utf8' }).trim();
        assert.strictEqual(stCoreDirty, '', `D:\\ST\\SillyTavern core must stay clean! Found: ${stCoreDirty}`);
    }
}

main().catch((err) => {
    console.error('[LiveST] FAILED:', err);
    process.exitCode = 1;
});
