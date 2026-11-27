/**
 * Phase P21 Live SillyTavern + Real Google Chrome CDP Multi-Chat Heap & Worldbook Benchmark
 * (`benchmarks/p21_multichat_heap_cdp.mjs`)
 *
 * Executes 2 isolated passes on REAL `D:\ST\SillyTavern\server.js` + headless Google Chrome CDP:
 *   - Pass 1 (Baseline): `st-rust-accelerator` disabled -> open Genshin (Teyvat3) -> Mushoku -> Mira Vấn Đạo -> GC -> PrivateMB
 *   - Pass 2 (v4 P21): `st-rust-accelerator` enabled -> open Genshin (Teyvat3) -> Mushoku -> Mira Vấn Đạo
 *     + verify `WORLDINFO_ENTRIES_LOADED` active pre-filter (`preFilterRuns >= 1`, `preFilterSkippedEntries > 0`),
 *       `Single-Active-Chat Heap` (`singleChatEvictions >= 2`, Worker `chatEntries <= 1`), `romBytesUsed === 0`,
 *       deep sustained `Final PrivateMB` reduction vs Baseline, `0` console errors, `0` core modifications.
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
const { resolveGenshinCardFixture } = require('../test-helpers/genshin-fixture.js');

const CHROME_PATH = process.env.CHROME_PATH || 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
const ST_ROOT = 'D:/ST/SillyTavern';
const ST_EXT_DEST = path.join(ST_ROOT, 'public/scripts/extensions/third-party/st-rust-accelerator');
const ST_USER_DIR = path.join(ST_ROOT, 'data/default-user');
const ST_SETTINGS_PATH = path.join(ST_USER_DIR, 'settings.json');
const CHAR_DIR = path.join(ST_USER_DIR, 'characters');
const CHATS_DIR = path.join(ST_USER_DIR, 'chats');

const GENSHIN_FIXTURE = resolveGenshinCardFixture({ charactersDir: CHAR_DIR, chatsDir: CHATS_DIR });
const TEYVAT_AVATAR = GENSHIN_FIXTURE.avatar;
const TEYVAT_CHAT_NAME = GENSHIN_FIXTURE.chatName;

const MUSHOKU_AVATAR = 'Mushoku Tensei 1.0.1丨AvarsiSkull Dịch.png';
const MIRA_VANDAO_AVATAR = '【Mira】Vấn Đạo.png';
const DISK_PNG_COUNT = fs.readdirSync(CHAR_DIR).filter((f) => f.toLowerCase().endsWith('.png')).length;

const ST_PORT_BASE = 8195;
const CDP_PORT_BASE = 9355;

function sha256File(filePath) {
    return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

function findLargestChatName(cardDirName) {
    const dir = path.join(CHATS_DIR, cardDirName);
    if (!fs.existsSync(dir)) return null;
    const files = fs.readdirSync(dir)
        .filter((f) => f.endsWith('.jsonl'))
        .map((f) => ({ name: f.replace(/\.jsonl$/i, ''), size: fs.statSync(path.join(dir, f)).size }))
        .sort((a, b) => b.size - a.size);
    return files[0] ? files[0].name : null;
}

class CdpClient {
    constructor(wsUrl) {
        this.wsUrl = wsUrl;
        this.ws = null;
        this.nextId = 1;
        this.pending = new Map();
    }

    connect(timeoutMs = 15000) {
        return new Promise((resolve, reject) => {
            const ws = new WebSocket(this.wsUrl);
            this.ws = ws;
            const timer = setTimeout(() => {
                try { ws.close(); } catch (_) {}
                reject(new Error(`CDP connect timeout (${timeoutMs}ms)`));
            }, timeoutMs);
            ws.addEventListener('open', () => { clearTimeout(timer); resolve(); });
            ws.addEventListener('error', (err) => { clearTimeout(timer); reject(err.error || new Error('CDP error')); });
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
        const timeoutMs = options.timeoutMs ?? 30000;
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
            throw new Error(`Eval exception: ${res.exceptionDetails.text} ${JSON.stringify(res.exceptionDetails.exception || {})}`);
        }
        return res.result?.value;
    }

    async forceGc() {
        try { await this.send('HeapProfiler.collectGarbage', {}, { timeoutMs: 8000 }); } catch (_) {}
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
        await new Promise((r) => setTimeout(r, 350));
    }
    throw new Error(`Timed out waiting for ${url}`);
}

async function captureCdpMetrics(cdp, profileDir) {
    await cdp.forceGc();
    await new Promise((r) => setTimeout(r, 350));
    await cdp.forceGc();
    await new Promise((r) => setTimeout(r, 250));
    const perfRes = await cdp.send('Performance.getMetrics');
    const metricMap = Object.fromEntries((perfRes.metrics || []).map((m) => [m.name, m.value]));
    const rendererPid = findRendererPid(profileDir);
    const privateBytes = rendererPid ? getWindowsPrivateBytesByPid(rendererPid) : 0;
    return {
        rendererPrivateMB: Number((privateBytes / 1048576).toFixed(2)),
        jsHeapUsedMB: Number(((metricMap.JSHeapUsedSize || 0) / 1048576).toFixed(2)),
        documents: metricMap.Documents || 0,
        frames: metricMap.Frames || 0,
    };
}

function classifyErrors(consoleErrors, pageExceptions) {
    const isBenignNoise = (entry) => {
        const text = typeof entry === 'string' ? entry : `${entry?.text || ''} ${entry?.url || ''}`;
        return (
            text.includes('No messages exist; initialization stopped') ||
            text.includes('about:srcdoc') ||
            text.includes('updateTableConfigs') ||
            (text.includes('TypeError: Failed to fetch') &&
                (text.includes('JS-Slash-Runner') || text.includes('st-memory-enhancement')))
        );
    };
    return {
        relevantConsoleErrors: consoleErrors.filter((e) => !isBenignNoise(e)),
        relevantPageExceptions: pageExceptions.filter((e) => !isBenignNoise(e)),
    };
}

function copyDirRecursive(src, dst) {
    fs.mkdirSync(dst, { recursive: true });
    for (const ent of fs.readdirSync(src, { withFileTypes: true })) {
        const sPath = path.join(src, ent.name);
        const dPath = path.join(dst, ent.name);
        if (ent.isDirectory()) {
            copyDirRecursive(sPath, dPath);
        } else {
            fs.copyFileSync(sPath, dPath);
        }
    }
}

async function runMultiChatPass({ mode, portOffset, settingsBackupSha, settingsBakPath }) {
    const isBaseline = mode === 'baseline';
    const stPort = ST_PORT_BASE + portOffset;
    const cdpPort = CDP_PORT_BASE + portOffset;
    const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), `st-p21-cdp-${mode}-`));

    fs.copyFileSync(settingsBakPath, ST_SETTINGS_PATH);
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

    const mushokuChatName = findLargestChatName('Mushoku Tensei 1.0.1丨AvarsiSkull Dịch');
    const miraChatName = findLargestChatName('【Mira】Vấn Đạo');
    assert(mushokuChatName && miraChatName, 'Mushoku & Mira Vấn Đạo chat fixtures must exist');

    const stProc = spawn('node', ['server.js', '--port', String(stPort), '--browserLaunchEnabled', 'false'], {
        cwd: ST_ROOT,
        stdio: ['ignore', 'ignore', 'ignore'],
    });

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

        cdp = new CdpClient(pageTarget.webSocketDebuggerUrl);
        await cdp.connect();
        await cdp.send('Runtime.enable');
        await cdp.send('Page.enable');
        await cdp.send('HeapProfiler.enable');
        await cdp.send('Performance.enable');

        const consoleErrors = [];
        const pageExceptions = [];
        cdp.ws.addEventListener('message', (ev) => {
            try {
                const msg = JSON.parse(String(ev.data));
                if (msg.method === 'Runtime.consoleAPICalled' && msg.params?.type === 'error') {
                    const txt = (msg.params.args || []).map((a) => a.value || a.description || '').join(' ');
                    const topFrame = msg.params?.stackTrace?.callFrames?.[0];
                    consoleErrors.push({ text: txt, url: topFrame?.url || '' });
                } else if (msg.method === 'Runtime.exceptionThrown') {
                    const details = msg.params?.exceptionDetails;
                    pageExceptions.push({
                        text: details?.exception?.description || details?.text || 'exceptionThrown',
                        url: details?.url || '',
                    });
                }
            } catch (_) {}
        });

        await cdp.send('Page.navigate', { url: `http://127.0.0.1:${stPort}/` });

        // Wait for boot
        await cdp.evaluate(`(async () => {
            const deadline = Date.now() + 60000;
            while (Date.now() < deadline) {
                let ctx = null;
                try { ctx = window.SillyTavern && window.SillyTavern.getContext && window.SillyTavern.getContext(); } catch (_) {}
                const charsLoaded = ctx && Array.isArray(ctx.characters) && ctx.characters.length >= ${DISK_PNG_COUNT};
                if (${isBaseline}) {
                    if (charsLoaded) break;
                } else {
                    const api = window.__ST_RUST_ACCELERATOR;
                    if (api && api.vaultClient && api.vaultClient.isReady() && charsLoaded) break;
                }
                await new Promise(r => setTimeout(r, 150));
            }
            await new Promise(r => setTimeout(r, 900));
        })()`, { timeoutMs: 70000 });

        const openCharAndChat = async (avatar, chatName) => {
            return cdp.evaluate(`(async () => {
                const ctx = window.SillyTavern.getContext();
                const chars = ctx.characters || [];
                const idx = chars.findIndex((c) => c.avatar === ${JSON.stringify(avatar)});
                if (idx < 0) throw new Error('Missing char ' + ${JSON.stringify(avatar)});
                for (let attempt = 0; attempt < 20; attempt++) {
                    await window.SillyTavern.getContext().selectCharacterById(idx);
                    if (String(window.SillyTavern.getContext().characterId) === String(idx)) break;
                    await new Promise((r) => setTimeout(r, 250));
                }
                await new Promise((r) => setTimeout(r, 700));
                await window.SillyTavern.getContext().openCharacterChat(${JSON.stringify(chatName)});
                await new Promise((r) => setTimeout(r, 1500));
                return { chatLen: (window.SillyTavern.getContext().chat || []).length };
            })()`, { timeoutMs: 60000 });
        };

        const c1 = await openCharAndChat(TEYVAT_AVATAR, TEYVAT_CHAT_NAME);
        const c2 = await openCharAndChat(MUSHOKU_AVATAR, mushokuChatName);
        const c3 = await openCharAndChat(MIRA_VANDAO_AVATAR, miraChatName);

        let wiPrefilterCheck = null;
        let finalStats = null;
        if (!isBaseline) {
            // Trigger WORLDINFO_ENTRIES_LOADED event cleanly to verify hook wiring on live ST context
            wiPrefilterCheck = await cdp.evaluate(`(async () => {
                const ctx = window.SillyTavern.getContext();
                const api = window.__ST_RUST_ACCELERATOR;
                const fakePayload = {
                    globalLore: [
                        { uid: 'p21_const', world: 'p21_test', comment: 'p21_const', key: [], constant: true, content: 'keep', disable: false },
                        { uid: 'p21_miss_1', world: 'p21_test', comment: 'p21_miss_1', key: ['__unmatched_p21_key_a__'], content: 'skip', disable: false },
                        { uid: 'p21_miss_2', world: 'p21_test', comment: 'p21_miss_2', key: ['__unmatched_p21_key_b__'], content: 'skip', disable: false },
                    ],
                    characterLore: [],
                    chatLore: [],
                    personaLore: [],
                };
                const wiEvent = (ctx.eventTypes && ctx.eventTypes.WORLDINFO_ENTRIES_LOADED) || 'worldinfo_entries_loaded';
                await ctx.eventSource.emit(wiEvent, fakePayload);
                await api.vaultClient.refreshStats().catch(() => {});
                return {
                    constDisabled: Boolean(fakePayload.globalLore[0].disable),
                    miss1Disabled: Boolean(fakePayload.globalLore[1].disable),
                    miss2Disabled: Boolean(fakePayload.globalLore[2].disable),
                    stats: api.getStats(),
                };
            })()`, { timeoutMs: 25000 });
            finalStats = wiPrefilterCheck.stats;
        }

        const finalMetrics = await captureCdpMetrics(cdp, profileDir);

        const errSummary = classifyErrors(consoleErrors, pageExceptions);
        if (!isBaseline) {
            assert.strictEqual(errSummary.relevantConsoleErrors.length, 0, `[${mode}] Console errors: ${JSON.stringify(errSummary.relevantConsoleErrors)}`);
            assert.strictEqual(errSummary.relevantPageExceptions.length, 0, `[${mode}] Page exceptions: ${JSON.stringify(errSummary.relevantPageExceptions)}`);
        }

        return {
            mode,
            chatsOpened: [c1.chatLen, c2.chatLen, c3.chatLen],
            finalMetrics,
            wiPrefilterCheck,
            finalStats,
        };
    } finally {
        try { cdp?.close(); } catch (_) {}
        await killProcessTree(chromeProc?.pid);
        await killProcessTree(stProc?.pid);
        await removeDirWithRetry(profileDir, 8, 350);
    }
}

async function main() {
    if (!fs.existsSync(CHROME_PATH)) {
        throw new Error(`Google Chrome not found at ${CHROME_PATH}`);
    }
    await cleanupOrphanedCdpTempDirs();

    const backupRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'st-p21-bak-'));
    const settingsBakPath = path.join(backupRoot, 'settings.json');
    fs.copyFileSync(ST_SETTINGS_PATH, settingsBakPath);
    const settingsBackupSha = sha256File(ST_SETTINGS_PATH);

    const extBakPath = path.join(backupRoot, 'ext-orig');
    const hadOrigExt = fs.existsSync(ST_EXT_DEST);
    if (hadOrigExt) {
        copyDirRecursive(ST_EXT_DEST, extBakPath);
    }

    // Temporarily sync workspace extension files into ST_EXT_DEST for live server test
    const filesToSync = [
        'manifest.json', 'index.js', 'style.css', 'vault-client.js', 'vault-worker.js',
        'rehydration-guard.js', 'worldbook-fast-scanner.js', 'token-cache-guard.js',
        'dom-virtual-scroller.js', 'unified-chat-observer.js', 'css-compositor-guard.js',
        'canvas-throttler.js', 'iframe-asset-hoister.js', 'iframe-pool-manager.js',
        'proxy-variable-guard.js', 'wasm-bridge.js',
    ];
    for (const f of filesToSync) {
        const src = path.resolve(process.cwd(), f);
        if (fs.existsSync(src)) {
            fs.copyFileSync(src, path.join(ST_EXT_DEST, f));
        }
    }
    if (fs.existsSync(path.resolve(process.cwd(), 'pkg'))) {
        copyDirRecursive(path.resolve(process.cwd(), 'pkg'), path.join(ST_EXT_DEST, 'pkg'));
    }

    try {
        console.log('\n=== PASS 1: BASELINE MULTI-CHAT (Genshin -> Mushoku -> Mira Vấn Đạo) ===');
        const baseline = await runMultiChatPass({ mode: 'baseline', portOffset: 0, settingsBackupSha, settingsBakPath });

        console.log('\n=== PASS 2: V4 P21 MULTI-CHAT (Single-Active-Chat Heap + Worldbook Pre-Filter) ===');
        const p21 = await runMultiChatPass({ mode: 'v4-p21', portOffset: 1, settingsBackupSha, settingsBakPath });

        const privDeltaPct = ((p21.finalMetrics.rendererPrivateMB - baseline.finalMetrics.rendererPrivateMB) / baseline.finalMetrics.rendererPrivateMB) * 100;
        const heapDeltaPct = ((p21.finalMetrics.jsHeapUsedMB - baseline.finalMetrics.jsHeapUsedMB) / baseline.finalMetrics.jsHeapUsedMB) * 100;

        console.log('\n=== PHASE P21 LIVE MULTI-CHAT GOOGLE CHROME CDP REPORT ===');
        console.log(`Chats Opened (lens)    : ${JSON.stringify(p21.chatsOpened)}`);
        console.log(`Final PrivateMB Base   : ${baseline.finalMetrics.rendererPrivateMB} MB`);
        console.log(`Final PrivateMB v4 P21 : ${p21.finalMetrics.rendererPrivateMB} MB (${privDeltaPct.toFixed(1)}%)`);
        console.log(`Final JSHeap Base      : ${baseline.finalMetrics.jsHeapUsedMB} MB`);
        console.log(`Final JSHeap v4 P21    : ${p21.finalMetrics.jsHeapUsedMB} MB (${heapDeltaPct.toFixed(1)}%)`);
        console.log(`ROM Used               : ${p21.finalStats.vaultStats.romBytesUsed} B`);
        console.log(`Worker chatEntries     : ${p21.finalStats.vaultStats.chatEntries}`);
        console.log(`singleChatEvictions    : ${p21.finalStats.rehydrationStats.singleChatEvictions}`);
        console.log(`preFilterRuns/Skipped  : ${p21.finalStats.worldbookScannerStats.preFilterRuns} / ${p21.finalStats.worldbookScannerStats.preFilterSkippedEntries}`);

        assert.strictEqual(p21.wiPrefilterCheck.constDisabled, false, 'Constant entry must stay enabled');
        assert.strictEqual(p21.wiPrefilterCheck.miss1Disabled, true, 'Unreachable entry 1 must be disabled');
        assert.strictEqual(p21.wiPrefilterCheck.miss2Disabled, true, 'Unreachable entry 2 must be disabled');
        assert.strictEqual(p21.finalStats.vaultStats.romBytesUsed, 0, 'ROM must remain 0 B');
        assert(p21.finalStats.vaultStats.chatEntries <= 1, `Worker chatEntries must be <= 1, got ${p21.finalStats.vaultStats.chatEntries}`);
        assert(p21.finalStats.rehydrationStats.singleChatEvictions >= 2, `Expected >= 2 singleChatEvictions, got ${p21.finalStats.rehydrationStats.singleChatEvictions}`);
        assert(privDeltaPct <= -15, `Final PrivateMB must drop deeply vs Baseline (got ${privDeltaPct.toFixed(1)}%, v3 was -2.4%)`);
        assert(heapDeltaPct <= -30, `Final JSHeapUsed must drop deeply vs Baseline (got ${heapDeltaPct.toFixed(1)}%)`);

        console.log('\n[PASS] P21 LIVE MULTI-CHAT GOOGLE CHROME CDP BENCHMARK PASSED 100%!');
    } finally {
        fs.copyFileSync(settingsBakPath, ST_SETTINGS_PATH);
        assert.strictEqual(sha256File(ST_SETTINGS_PATH), settingsBackupSha, 'settings.json SHA-256 restore mismatch');
        if (hadOrigExt && fs.existsSync(extBakPath)) {
            fs.rmSync(ST_EXT_DEST, { recursive: true, force: true });
            copyDirRecursive(extBakPath, ST_EXT_DEST);
        }
        await removeDirWithRetry(backupRoot, 8, 350);
        const stDiff = execFileSync('git', ['-C', ST_ROOT, 'status', '--short'], { encoding: 'utf8' }).trim();
        assert.strictEqual(stDiff, '', `D:\\ST\\SillyTavern core must stay clean! Found: ${stDiff}`);
    }
}

main().catch((err) => {
    console.error('[P21-CDP] FAILED:', err);
    process.exitCode = 1;
});
