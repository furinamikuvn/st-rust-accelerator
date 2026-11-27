/**
 * Phase P18 Live SillyTavern + Real Chrome CDP Verification (`benchmarks/p18_live_gear2_cdp.mjs`)
 *
 * Executes 3 isolated real-server + Chrome CDP passes:
 *   - Pass 1: Baseline (extension disabled)
 *   - Pass 2: Gear 2 (Read-Only Rust Native `rayon` + `mmap` + Worker WASM SIMD, 0 B ROM)
 *     + verifies Boot Delta < 0%, Boot JSHeapUsed -80%+, `unshallowCharacter`,
 *       Edit Card SHA-256 100%, Save Chat SHA-256 100%, and `POST /chat-tail-fast` Read-Only
 *   - Pass 3: Gear 1 Fallback (server plugin absent -> Pure Client WASM SIMD, 0 B ROM)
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
const addon = require('../st_server_addon.node');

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
const TEYVAT_CHAT_NAME = GENSHIN_FIXTURE.chatName;
const TEYVAT_CHAT_PATH = GENSHIN_FIXTURE.chatPath;
const DISK_PNG_COUNT = fs.readdirSync(CHAR_DIR).filter((f) => f.endsWith('.png')).length;

const ST_PORT_BASE = 8191;
const CDP_PORT_BASE = 9351;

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
        await new Promise((r) => setTimeout(r, 350));
    }
    throw new Error(`Timed out waiting for ${url}`);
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
        });
    }
    return records;
}

function restoreProtectedFiles(records) {
    const restored = [];
    for (const rec of records) {
        if (!fs.existsSync(rec.bakPath)) continue;
        const curSha = fs.existsSync(rec.origPath) ? sha256File(rec.origPath) : null;
        if (curSha !== rec.origSha) {
            fs.copyFileSync(rec.bakPath, rec.origPath);
            restored.push(path.basename(rec.origPath));
        }
        assert.strictEqual(sha256File(rec.origPath), rec.origSha, `Restore SHA-256 mismatch for ${rec.origPath}`);
    }
    return restored;
}

async function captureCdpMetrics(cdp, profileDir) {
    await cdp.forceGc();
    await new Promise((r) => setTimeout(r, 300));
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
        relevantConsoleErrors,
        relevantPageExceptions,
    };
}

async function runLivePass({ mode, portOffset, backupRecords }) {
    const isBaseline = mode === 'baseline';
    const stPort = ST_PORT_BASE + portOffset;
    const cdpPort = CDP_PORT_BASE + portOffset;
    const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), `st-p18-cdp-${mode}-`));
    const tempChatFolder = path.join(CHATS_DIR, GENSHIN_FIXTURE.cardName);
    const tempChatName = `__st_p18_verify_${Date.now()}`;
    const tempChatPath = path.join(tempChatFolder, `${tempChatName}.jsonl`);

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

        const bootT0 = performance.now();
        await cdp.send('Page.navigate', { url: `http://127.0.0.1:${stPort}/` });

        const bootReport = await cdp.evaluate(`(async () => {
            const deadline = Date.now() + 60000;
            while (Date.now() < deadline) {
                let ctx = null;
                try {
                    ctx = window.SillyTavern && window.SillyTavern.getContext && window.SillyTavern.getContext();
                } catch (_) {
                    ctx = null;
                }
                const charsLoaded = ctx && Array.isArray(ctx.characters) && ctx.characters.length >= ${DISK_PNG_COUNT};
                if (${isBaseline}) {
                    if (charsLoaded) break;
                } else {
                    const api = window.__ST_RUST_ACCELERATOR;
                    const drawerMounted = Boolean(document.getElementById('st-rust-accelerator-drawer'));
                    if (api && api.vaultClient && api.vaultClient.isReady() && charsLoaded && drawerMounted) break;
                }
                await new Promise(r => setTimeout(r, 150));
            }
            const readyMs = performance.now();
            await new Promise(r => setTimeout(r, 900));
            const ctx = window.SillyTavern.getContext();
            const api = window.__ST_RUST_ACCELERATOR;
            if (api && api.vaultClient) {
                await api.vaultClient.refreshStats().catch(() => {});
            }
            return {
                readyMs: Number(readyMs.toFixed(1)),
                hasStRustApi: Boolean(api),
                charCount: (ctx.characters || []).length,
                shallowCount: (ctx.characters || []).filter(c => Boolean(c && c.shallow)).length,
                dualGear: api ? api.getDualGearState() : null,
                vStats: api ? api.vaultClient.getStats() : null,
            };
        })()`, { timeoutMs: 70000 });
        const bootMs = Number((performance.now() - bootT0).toFixed(1));
        const bootMetrics = await captureCdpMetrics(cdp, profileDir);

        assert(bootReport.charCount >= DISK_PNG_COUNT, `[${mode}] Expected >= ${DISK_PNG_COUNT} characters, got ${bootReport.charCount}`);

        let gear2Checks = null;
        if (mode === 'gear2') {
            assert.strictEqual(bootReport.hasStRustApi, true);
            assert.strictEqual(bootReport.dualGear.gear, 2, `Expected Gear 2, got ${JSON.stringify(bootReport.dualGear)}`);
            assert(bootReport.dualGear.charactersAllFastHits >= 1, 'Expected charactersAllFastHits >= 1');
            assert.strictEqual(bootReport.vStats.storageBackend, 'memory');
            assert.strictEqual(bootReport.vStats.zeroRomMode, true);
            assert.strictEqual(bootReport.vStats.romBytesUsed, 0);
            assert.strictEqual(bootReport.vStats.hasSharedArrayBuffer, false);
            assert(bootReport.shallowCount >= DISK_PNG_COUNT - 1, `Expected >= ${DISK_PNG_COUNT - 1} shallow boot cards in Gear 2, got ${bootReport.shallowCount}`);

            // Verify unshallowCharacter + Edit Card SHA-256 100%
            const origPngPath = path.join(CHAR_DIR, TEYVAT_AVATAR);
            const origCardRaw = addon.extractCharacterCard(origPngPath, false);
            const origParsed = JSON.parse(origCardRaw.dataJson);

            const unshallowAndEdit = await cdp.evaluate(`(async () => {
                const ctx = window.SillyTavern.getContext();
                const chars = ctx.characters || [];
                const shallowIdx = chars.findIndex((c) => c && c.shallow && c.avatar !== ${JSON.stringify(TEYVAT_AVATAR)});
                let wasShallowBefore = false;
                let isShallowAfter = true;
                if (shallowIdx >= 0) {
                    wasShallowBefore = Boolean(chars[shallowIdx]?.shallow);
                    await ctx.selectCharacterById(shallowIdx);
                    await new Promise((r) => setTimeout(r, 600));
                    isShallowAfter = Boolean(ctx.characters[shallowIdx]?.shallow);
                }

                const idx = chars.findIndex((c) => c && c.avatar === ${JSON.stringify(TEYVAT_AVATAR)});
                await ctx.selectCharacterById(idx);
                await new Promise((r) => setTimeout(r, 800));
                const afterSelect = ctx.characters[idx];
                const teyvatShallowAfter = Boolean(afterSelect?.shallow);
                const hasBook = Boolean(afterSelect?.data?.character_book);
                const hasTh = Boolean(afterSelect?.data?.extensions?.tavern_helper);

                // Submit authenticated POST /api/characters/edit with json_data="" (testing RehydrationGuard recovery!)
                const fd = new FormData();
                fd.set('avatar_url', afterSelect.avatar);
                fd.set('ch_name', afterSelect.name);
                fd.set('description', afterSelect.description || '');
                fd.set('personality', afterSelect.personality || '');
                fd.set('scenario', afterSelect.scenario || '');
                fd.set('first_mes', afterSelect.first_mes || '');
                fd.set('mes_example', afterSelect.mes_example || '');
                fd.set('creator_notes', 'P18_EDIT_VERIFY_NOTE');
                fd.set('creator', afterSelect.data?.creator || '');
                fd.set('character_version', afterSelect.data?.character_version || '');
                fd.set('tags', Array.isArray(afterSelect.tags) ? afterSelect.tags.join(', ') : '');
                fd.set('talkativeness', String(afterSelect.talkativeness ?? 0.5));
                fd.set('fav', String(Boolean(afterSelect.fav)));
                fd.set('world', '');
                fd.set('chat', afterSelect.chat || '');
                fd.set('create_date', afterSelect.create_date || '');
                fd.set('json_data', '');

                const headers = ctx.getRequestHeaders();
                delete headers['Content-Type'];
                const editRes = await fetch('/api/characters/edit', {
                    method: 'POST',
                    headers,
                    body: fd,
                });

                return {
                    wasShallowBefore,
                    isShallowAfter,
                    teyvatShallowAfter,
                    hasBook,
                    hasTh,
                    editStatus: editRes.status,
                    editOk: editRes.ok,
                };
            })()`, { timeoutMs: 45000 });

            assert.strictEqual(unshallowAndEdit.wasShallowBefore, true, 'Selected card should start shallow in Gear 2');
            assert.strictEqual(unshallowAndEdit.isShallowAfter, false, 'unshallowCharacter must clear shallow flag');
            assert.strictEqual(unshallowAndEdit.teyvatShallowAfter, false, 'Teyvat card must be unshallowed after select');
            assert.strictEqual(unshallowAndEdit.hasBook, true, 'Unshallowed card must restore character_book');
            assert.strictEqual(unshallowAndEdit.hasTh, true, 'Unshallowed card must restore tavern_helper');
            assert.strictEqual(unshallowAndEdit.editOk, true, `Edit failed with status ${unshallowAndEdit.editStatus}`);

            const editedCardRaw = addon.extractCharacterCard(origPngPath, false);
            const editedParsed = JSON.parse(editedCardRaw.dataJson);
            assert.strictEqual(editedParsed.data.creator_notes, 'P18_EDIT_VERIFY_NOTE');
            assert.strictEqual(
                sha256(JSON.stringify(editedParsed.data.character_book)),
                sha256(JSON.stringify(origParsed.data.character_book)),
                'character_book SHA-256 mismatch after Edit with stripped json_data'
            );
            assert.strictEqual(
                sha256(JSON.stringify(editedParsed.data.extensions.tavern_helper)),
                sha256(JSON.stringify(origParsed.data.extensions.tavern_helper)),
                'tavern_helper SHA-256 mismatch after Edit with stripped json_data'
            );
            assert.strictEqual(
                sha256(JSON.stringify(editedParsed.data.extensions.regex_scripts)),
                sha256(JSON.stringify(origParsed.data.extensions.regex_scripts)),
                'regex_scripts SHA-256 mismatch after Edit with stripped json_data'
            );

            // Save Chat SHA-256 + live Read-Only /chat-tail-fast check
            const teyvatLines = fs.readFileSync(TEYVAT_CHAT_PATH, 'utf8').split(/\r?\n/).filter(Boolean);
            const origLine0 = JSON.parse(teyvatLines[0]);
            const mvhSource = HEAVY_MVH_FIXTURE.found && HEAVY_MVH_FIXTURE.line0?.chat_metadata?.multiverse_hypervisor
                ? HEAVY_MVH_FIXTURE.line0.chat_metadata.multiverse_hypervisor
                : { megaBlob: 'M'.repeat(Math.floor(4.5 * 1024 * 1024)) };
            const testMessages = Array.from({ length: 20 }, (_, i) => ({
                name: i % 2 === 0 ? 'Sensei' : 'Tawa',
                is_user: i % 2 === 0,
                send_date: `2026-11-27@${i}`,
                mes: `P18 chat message ${i}`,
                variables: [{ turn: i, pad: 'V'.repeat(4500) }],
                swipes: [`Swipe A ${i} ` + 'S'.repeat(4500), `Swipe B ${i}`],
            }));
            const hybridLine0 = {
                ...origLine0,
                chat_metadata: {
                    ...(origLine0.chat_metadata || {}),
                    multiverse_hypervisor: mvhSource,
                },
            };
            const hybridFullChat = [hybridLine0, ...testMessages];
            fs.mkdirSync(tempChatFolder, { recursive: true });
            fs.writeFileSync(tempChatPath, hybridFullChat.map((l) => JSON.stringify(l)).join('\n') + '\n', 'utf8');

            const chatCheck = await cdp.evaluate(`(async () => {
                const ctx = window.SillyTavern.getContext();
                await new Promise((r) => setTimeout(r, 1200));
                await ctx.openCharacterChat(${JSON.stringify(tempChatName)});
                await new Promise((r) => setTimeout(r, 1200));
                ctx.chatMetadata.p18LiveSave = 'ok';
                await ctx.saveChat();

                const tailRes = await fetch('/api/plugins/st-rust-accelerator/chat-tail-fast', {
                    method: 'POST',
                    headers: ctx.getRequestHeaders(),
                    body: JSON.stringify({
                        avatar_url: ${JSON.stringify(TEYVAT_AVATAR)},
                        file_name: ${JSON.stringify(tempChatName)},
                        keepLastMessages: 15,
                        maxLine0FieldBytes: 4194304,
                    }),
                });
                const tailJson = tailRes.ok ? await tailRes.json() : null;
                return {
                    tailStatus: tailRes.status,
                    tailMode: tailJson?.mode || null,
                    tailMessages: tailJson?.messages?.length || 0,
                    tailColdCount: tailJson?.coldRefs?.coldMessageCount ?? -1,
                    tailStrippedKeys: tailJson?.coldRefs?.line0StrippedKeys || [],
                };
            })()`, { timeoutMs: 45000 });

            const savedDiskLines = fs.readFileSync(tempChatPath, 'utf8').split(/\r?\n/).filter(Boolean).map(JSON.parse);
            assert.strictEqual(savedDiskLines.length, hybridFullChat.length);
            assert.strictEqual(
                sha256(JSON.stringify(savedDiskLines[0].chat_metadata.multiverse_hypervisor)),
                sha256(JSON.stringify(mvhSource)),
                'Save Chat MVH SHA-256 mismatch'
            );
            for (let i = 0; i < testMessages.length; i++) {
                const diskMsg = savedDiskLines[i + 1];
                assert(!diskMsg.variables?.__st_rust_vault_ref, `Message ${i} leaked __st_rust_vault_ref in variables`);
                assert(!diskMsg.swipes?.__st_rust_vault_ref, `Message ${i} leaked __st_rust_vault_ref in swipes`);
            }
            const coldCount = Math.max(1, testMessages.length - 15);
            const coldDiskVars = savedDiskLines.slice(1, 1 + coldCount).map((m) => m.variables);
            const coldOrigVars = testMessages.slice(0, coldCount).map((m) => m.variables);
            if (sha256(JSON.stringify(coldDiskVars)) !== sha256(JSON.stringify(coldOrigVars))) {
                const diffs = [];
                for (let i = 0; i < testMessages.length; i++) {
                    const a = JSON.stringify(savedDiskLines[i + 1].variables);
                    const b = JSON.stringify(testMessages[i].variables);
                    if (a !== b) diffs.push({ i, diskLen: a?.length, origLen: b?.length, diskKeys: Object.keys(savedDiskLines[i + 1].variables?.[0] || {}) });
                }
                throw new Error(`Save Chat cold variables SHA-256 mismatch: ${JSON.stringify(diffs)}`);
            }
            assert.strictEqual(chatCheck.tailStatus, 200);
            assert.strictEqual(chatCheck.tailMode, 'chat-tail-fast');
            assert.strictEqual(chatCheck.tailMessages, 15);
            assert.strictEqual(chatCheck.tailColdCount, 5);
            assert(chatCheck.tailStrippedKeys.includes('multiverse_hypervisor'));

            gear2Checks = { unshallowAndEdit, chatCheck };
        } else if (mode === 'gear1-fallback') {
            assert.strictEqual(bootReport.hasStRustApi, true);
            assert.strictEqual(bootReport.dualGear.gear, 1, `Expected Gear 1 fallback, got ${JSON.stringify(bootReport.dualGear)}`);
            assert.strictEqual(bootReport.dualGear.charactersAllFastHits, 0);
            assert.strictEqual(bootReport.vStats.storageBackend, 'memory');
            assert.strictEqual(bootReport.vStats.zeroRomMode, true);
            assert.strictEqual(bootReport.vStats.romBytesUsed, 0);
            assert.strictEqual(bootReport.vStats.hasSharedArrayBuffer, false);
        }

        const errSummary = classifyErrors(consoleErrors, pageExceptions);
        if (!isBaseline) {
            assert.strictEqual(errSummary.relevantConsoleErrors.length, 0, `[${mode}] Console errors: ${JSON.stringify(errSummary.relevantConsoleErrors)}`);
            assert.strictEqual(errSummary.relevantPageExceptions.length, 0, `[${mode}] Page exceptions: ${JSON.stringify(errSummary.relevantPageExceptions)}`);
        }

        return { mode, bootMs, bootReport, bootMetrics, gear2Checks };
    } finally {
        try { fs.rmSync(tempChatPath, { force: true }); } catch (_) {}
        try { cdp?.close(); } catch (_) {}
        await killProcessTree(chromeProc?.pid);
        await killProcessTree(stProc?.pid);
        await removeDirWithRetry(profileDir, 8, 350);
    }
}

async function main() {
    if (!fs.existsSync(CHROME_PATH)) {
        throw new Error(`Chrome binary not found at ${CHROME_PATH}`);
    }
    const orphaned = await cleanupOrphanedCdpTempDirs();
    if (orphaned > 0) console.log(`[P18-CDP] Cleaned ${orphaned} orphaned temp dirs.`);

    const backupDir = fs.mkdtempSync(path.join(os.tmpdir(), 'st-p18-bak-'));
    const pluginHideRoot = fs.mkdtempSync(path.resolve(process.cwd(), '.tmp-p18-plugin-hide-'));
    const hiddenPluginPath = path.join(pluginHideRoot, 'st-rust-accelerator');
    let pluginMoved = false;

    const backupRecords = backupProtectedFiles(
        [
            ST_SETTINGS_PATH,
            path.join(CHAR_DIR, TEYVAT_AVATAR),
            TEYVAT_CHAT_PATH,
        ],
        backupDir
    );

    try {
        console.log('\n=== PASS 1: BASELINE (st-rust-accelerator DISABLED) ===');
        const baseline = await runLivePass({ mode: 'baseline', portOffset: 0, backupRecords });

        console.log('\n=== PASS 2: GEAR 2 (Read-Only Rust Native + WASM SIMD, 0 B ROM) ===');
        const gear2 = await runLivePass({ mode: 'gear2', portOffset: 1, backupRecords });

        const bootDeltaPct = ((gear2.bootMs - baseline.bootMs) / baseline.bootMs) * 100;
        const heapDeltaPct = ((gear2.bootMetrics.jsHeapUsedMB - baseline.bootMetrics.jsHeapUsedMB) / baseline.bootMetrics.jsHeapUsedMB) * 100;

        assert(bootDeltaPct < 0, `Gear 2 Boot Delta must be < 0%, got ${bootDeltaPct.toFixed(1)}% (${baseline.bootMs}ms -> ${gear2.bootMs}ms)`);
        assert(heapDeltaPct <= -80, `Gear 2 Boot JSHeapUsed must drop >= 80%, got ${heapDeltaPct.toFixed(1)}% (${baseline.bootMetrics.jsHeapUsedMB}MB -> ${gear2.bootMetrics.jsHeapUsedMB}MB)`);

        console.log('\n=== PASS 3: GEAR 1 FALLBACK (Server Plugin Absent, Pure WASM SIMD, 0 B ROM) ===');
        if (fs.existsSync(ST_PLUGIN_DEST)) {
            fs.renameSync(ST_PLUGIN_DEST, hiddenPluginPath);
            pluginMoved = true;
        }
        const gear1 = await runLivePass({ mode: 'gear1-fallback', portOffset: 2, backupRecords });

        console.log('\n=== P18 LIVE SILLYTAVERN + CHROME CDP REPORT ===');
        console.log(`Cards on disk      : ${DISK_PNG_COUNT}`);
        console.log(`Boot Time Baseline : ${baseline.bootMs} ms`);
        console.log(`Boot Time Gear 2   : ${gear2.bootMs} ms (${bootDeltaPct.toFixed(1)}%)`);
        console.log(`Boot Time Gear 1   : ${gear1.bootMs} ms`);
        console.log(`Boot JSHeap Base   : ${baseline.bootMetrics.jsHeapUsedMB} MB`);
        console.log(`Boot JSHeap Gear 2 : ${gear2.bootMetrics.jsHeapUsedMB} MB (${heapDeltaPct.toFixed(1)}%)`);
        console.log(`Boot JSHeap Gear 1 : ${gear1.bootMetrics.jsHeapUsedMB} MB`);
        console.log(`Boot PrivateMB     : ${baseline.bootMetrics.rendererPrivateMB} MB -> ${gear2.bootMetrics.rendererPrivateMB} MB`);
        console.log(`ROM Used (G2 / G1) : ${gear2.bootReport.vStats.romBytesUsed} B / ${gear1.bootReport.vStats.romBytesUsed} B`);
        console.log(`Gear 2 Fast Scan   : ${gear2.bootReport.dualGear.lastFastScanMs} ms (hits=${gear2.bootReport.dualGear.charactersAllFastHits})`);
        console.log(`Edit & Save SHA256 : 100% MATCH (unshallowCharacter + RehydrationGuard + chat-tail-fast)`);
        console.log('\n[PASS] P18 LIVE CHROME CDP VERIFICATION PASSED 100%!');
    } finally {
        if (pluginMoved && fs.existsSync(hiddenPluginPath)) {
            if (fs.existsSync(ST_PLUGIN_DEST)) {
                fs.rmSync(ST_PLUGIN_DEST, { recursive: true, force: true });
            }
            fs.renameSync(hiddenPluginPath, ST_PLUGIN_DEST);
        }
        const restored = restoreProtectedFiles(backupRecords);
        console.log(`[P18-CDP] Restored ${restored.length} user file(s) with SHA-256 verification.`);
        await removeDirWithRetry(backupDir, 8, 350);
        await removeDirWithRetry(pluginHideRoot, 8, 350);

        const stCoreDirty = execFileSync('git', ['-C', ST_ROOT, 'status', '--short'], { encoding: 'utf8' }).trim();
        assert.strictEqual(stCoreDirty, '', `D:\\ST\\SillyTavern core must stay clean! Found: ${stCoreDirty}`);
    }
}

main().catch((err) => {
    console.error('[P18-CDP] FAILED:', err);
    process.exitCode = 1;
});
