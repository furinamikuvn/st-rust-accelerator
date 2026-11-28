/**
 * Isolated Real SillyTavern + Real Chrome CDP Gate G3-v4.0.1 Verification (`benchmarks/v401_isolated_cdp.mjs`)
 *
 * Strictly Zero-Touch against the user's live SillyTavern instance on port 8000 and `D:\ST\SillyTavern\data\default-user\*`:
 *   - Creates an isolated `os.tmpdir()` workspace (`tmpDataRoot` + `config-gear2.yaml` / `config-gear1.yaml`).
 *   - Installs the freshly built `v4.0.1` client extension into `<tmpDataRoot>/default-user/extensions/st-rust-accelerator`
 *     (which `src/users.js:1101-1104` & `src/endpoints/extensions.js:497-508` serve with higher priority than global `third-party/`).
 *   - Keeps `JS-Slash-Runner`, `ST-Prompt-template`, and `st-memory-enhancement` enabled in the isolated session to test real live ecosystem parity.
 *   - Boots isolated `D:\ST\SillyTavern\server.js` via `--configPath <tmpConfig> --dataRoot <tmpDataRoot> --port 8195..8197 --browserLaunchEnabled false`.
 *   - Never modifies `D:\ST\SillyTavern\data\default-user\*`, `public/scripts/extensions/third-party/st-rust-accelerator`, or `plugins/st-rust-accelerator`.
 *   - Cleans up all spawned Chrome/Node process trees via `killProcessTree` and removes temp directories in `finally`.
 */

import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { killProcessTree, removeDirWithRetry } from './cdp-cleanup.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');

const CHROME_PATH = process.env.CHROME_PATH || 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
const ST_ROOT = 'D:/ST/SillyTavern';
const ST_CONFIG_SRC = path.join(ST_ROOT, 'config.yaml');
const ST_DEFAULT_USER_SRC = path.join(ST_ROOT, 'data', 'default-user');
const ST_PORT_BASE = 8195;
const CDP_PORT_BASE = 9365;

const EXTENSION_COPY_FILES = [
    'manifest.json',
    'index.js',
    'style.css',
    'vault-client.js',
    'vault-worker.js',
    'rehydration-guard.js',
    'worldbook-fast-scanner.js',
    'token-cache-guard.js',
    'proxy-variable-guard.js',
    'wasm-bridge.js',
    'dom-virtual-scroller.js',
    'unified-chat-observer.js',
    'css-compositor-guard.js',
    'canvas-throttler.js',
    'iframe-asset-hoister.js',
    'iframe-pool-manager.js',
];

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
        const timeoutMs = options.timeoutMs ?? 25000;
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
    const isBenignNoise = (entry) => {
        const text = typeof entry === 'string' ? entry : `${entry?.text || ''} ${entry?.url || ''}`;
        return (
            text.includes('No messages exist; initialization stopped') ||
            text.includes('about:srcdoc') ||
            text.includes('updateTableConfigs') ||
            text.includes('Failed to load resource: the server responded with a status of 404') ||
            (text.includes('TypeError: Failed to fetch') &&
                (text.includes('JS-Slash-Runner') || text.includes('st-memory-enhancement')))
        );
    };
    const relevantConsoleErrors = consoleErrors.filter((e) => !isBenignNoise(e));
    const relevantPageExceptions = pageExceptions.filter((e) => !isBenignNoise(e));
    return {
        totalConsoleErrors: consoleErrors.length,
        totalPageExceptions: pageExceptions.length,
        relevantConsoleErrors,
        relevantPageExceptions,
    };
}

function copyDirRecursive(src, dest) {
    fs.mkdirSync(dest, { recursive: true });
    for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
        const s = path.join(src, entry.name);
        const d = path.join(dest, entry.name);
        if (entry.isDirectory()) copyDirRecursive(s, d);
        else fs.copyFileSync(s, d);
    }
}

function buildIsolatedConfig(dataRoot, enableServerPlugins) {
    let raw = fs.readFileSync(ST_CONFIG_SRC, 'utf8').replace(/\r\n/g, '\n');
    const yamlDataRoot = dataRoot.replace(/\\/g, '/');
    raw = raw.replace(/^dataRoot:\s*.*$/m, `dataRoot: ${JSON.stringify(yamlDataRoot)}`);
    raw = raw.replace(/^enableServerPlugins:\s*.*$/m, `enableServerPlugins: ${enableServerPlugins ? 'true' : 'false'}`);
    raw = raw.replace(/^enableServerPluginsAutoUpdate:\s*.*$/m, 'enableServerPluginsAutoUpdate: false');
    raw = raw.replace(/^(\s*autoUpdate:\s*)true$/m, '$1false');
    raw = raw.replace(/^(\s*enabled:\s*)true(\n\s*browser:)/m, '$1false$2');
    return raw;
}

function buildEcosystem36MessageChat(characterName) {
    const initVarPayload = {
        stat_data: {
            turn: 1,
            hp: 100,
            mp: 85,
            location: 'Mondstadt_Plaza',
            inventory: Array.from({ length: 80 }, (_, idx) => ({
                id: `item_${idx}`,
                label: `Artifact_${idx}`,
                lore: 'M'.repeat(280),
            })),
        },
        initMarker: '[InitVar]',
    };
    const lsrCellHistory = [
        { uid: 'cell_0_0', type: 'sheet_origin', data: { value: 'Character Status' } },
        { uid: 'cell_0_1', type: 'column_header', data: { value: 'Value' } },
        ...Array.from({ length: 40 }, (_, idx) => ([
            { uid: `cell_${idx + 1}_0`, type: 'row_header', data: { value: `row_${idx}` } },
            { uid: `cell_${idx + 1}_1`, type: 'cell', data: { value: `val_${idx}_` + 'L'.repeat(180) } },
        ])).flat(),
    ];
    const lsrHashSheet = [
        ['cell_0_0', 'cell_0_1'],
        ...Array.from({ length: 40 }, (_, idx) => [`cell_${idx + 1}_0`, `cell_${idx + 1}_1`]),
    ];
    const sheetsPayload = [
        {
            uid: 'sheet_lsr_0',
            name: 'Character Status Table',
            domain: 'chat',
            type: 'dynamic',
            enable: true,
            required: false,
            tochat: true,
            triggerSend: false,
            triggerSendDeep: 1,
            cellHistory: lsrCellHistory,
            hashSheet: lsrHashSheet,
        },
    ];
    const worldBackstageMeta = {
        schemaVersion: 14,
        recoveryPoints: [
            {
                id: 'rp_v401_iso_1',
                createdAt: '2026-11-27T00:00:00.000Z',
                state: { snapshot: 'W'.repeat(12000) },
            },
        ],
        loreState: { chapter: 401 },
    };
    const megaMvh = {
        version: 'v401-test',
        megaPayload: 'H'.repeat(4.5 * 1024 * 1024),
    };

    const line0 = {
        user_name: 'Sensei',
        character_name: characterName,
        create_date: '2026-11-27@23h 00m 00s 000ms',
        chat_metadata: {
            variables: {
                globalTurn: 36,
                promptCache: 'P'.repeat(18000),
            },
            sheets: sheetsPayload,
            world_backstage_v1: worldBackstageMeta,
            multiverse_hypervisor: megaMvh,
        },
    };

    const messages = [];
    for (let i = 0; i < 36; i++) {
        const isFirst = i === 0;
        const mesText = isFirst
            ? `Opening scene at Mondstadt_Plaza with [InitVar] active.`
            : `Turn ${i}: exploring Mondstadt_Plaza and checking dragon_shrine lore token.`;
        const sendDate = `2026-11-27@23h 00m ${String(i).padStart(2, '0')}s`;
        const msg = {
            name: i % 2 === 0 ? characterName : 'Sensei',
            is_user: i % 2 === 1,
            is_system: false,
            send_date: sendDate,
            mes: mesText,
            swipe_id: 0,
            swipes: [
                mesText,
                (isFirst ? `Opening swipe 1 ` : `Turn ${i} swipe 1 `) + 'S'.repeat(6500),
            ],
            swipe_info: [
                { send_date: sendDate, extra: {} },
                { send_date: sendDate, extra: {} },
            ],
            variables: [
                isFirst
                    ? initVarPayload
                    : {
                          stat_data: {
                              turn: i + 1,
                              location: 'Mondstadt_Plaza',
                              notes: 'V'.repeat(6500),
                          },
                      },
            ],
            extra: {
                reasoning: `Chain-of-thought reasoning step ${i}: ` + 'R'.repeat(6500),
                world_backstage_v1: {
                    turnIndex: i,
                    offheapBlob: 'B'.repeat(8500),
                },
            },
        };
        if (i % 2 === 0) {
            msg.hash_sheets = {
                sheet_lsr_0: lsrHashSheet.map((row) => [...row]),
            };
        }
        messages.push(msg);
    }

    return {
        line0,
        messages,
        fullLines: [line0, ...messages],
    };
}

function crc32(buf) {
    let crc = 0xffffffff;
    for (let i = 0; i < buf.length; i++) {
        crc ^= buf[i];
        for (let j = 0; j < 8; j++) {
            crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0);
        }
    }
    return (crc ^ 0xffffffff) >>> 0;
}

function makePngChunk(typeStr, dataBuf) {
    const typeBuf = Buffer.from(typeStr, 'ascii');
    const lenBuf = Buffer.alloc(4);
    lenBuf.writeUInt32BE(dataBuf.length, 0);
    const crcBuf = Buffer.alloc(4);
    crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, dataBuf])), 0);
    return Buffer.concat([lenBuf, typeBuf, dataBuf, crcBuf]);
}

function buildMinimalV2FixturePng(cardPayload) {
    const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const ihdr = makePngChunk(
        'IHDR',
        Buffer.from([0, 0, 0, 1, 0, 0, 0, 1, 8, 6, 0, 0, 0])
    );
    const b64 = Buffer.from(JSON.stringify(cardPayload), 'utf8').toString('base64');
    const textChunk = makePngChunk('tEXt', Buffer.from(`chara\0${b64}`, 'latin1'));
    const idat = makePngChunk(
        'IDAT',
        Buffer.from([0x78, 0x9c, 0x63, 0x00, 0x01, 0x00, 0x00, 0x05, 0x00, 0x01])
    );
    const iend = makePngChunk('IEND', Buffer.alloc(0));
    return Buffer.concat([sig, ihdr, textChunk, idat, iend]);
}

function prepareIsolatedWorkspace() {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'st-v401-isolated-cdp-'));
    const dataRoot = path.join(tmpRoot, 'data');
    const userDir = path.join(dataRoot, 'default-user');
    const charsDir = path.join(userDir, 'characters');
    const chatsDir = path.join(userDir, 'chats');
    const worldsDir = path.join(userDir, 'worlds');
    const userExtDest = path.join(userDir, 'extensions', 'st-rust-accelerator-v401');

    fs.mkdirSync(charsDir, { recursive: true });
    fs.mkdirSync(chatsDir, { recursive: true });
    fs.mkdirSync(worldsDir, { recursive: true });
    fs.mkdirSync(userExtDest, { recursive: true });

    // Install v4.0.1 client extension strictly inside isolated userDir/extensions/st-rust-accelerator-v401
    for (const file of EXTENSION_COPY_FILES) {
        const src = path.join(REPO_ROOT, file);
        if (fs.existsSync(src)) {
            fs.copyFileSync(src, path.join(userExtDest, file));
        }
    }
    copyDirRecursive(path.join(REPO_ROOT, 'pkg'), path.join(userExtDest, 'pkg'));
    if (fs.existsSync(path.join(REPO_ROOT, 'vendor'))) {
        copyDirRecursive(path.join(REPO_ROOT, 'vendor'), path.join(userExtDest, 'vendor'));
    }

    // Copy up to 8 real PNG character cards (read-only copy from source, 0 mutation on live data)
    // so Gear 2 Rust Native scans real PNG decks cleanly.
    const srcCharsDir = path.join(ST_DEFAULT_USER_SRC, 'characters');
    const srcPngs = fs.existsSync(srcCharsDir)
        ? fs.readdirSync(srcCharsDir).filter((f) => f.toLowerCase().endsWith('.png')).sort((a, b) => a.length - b.length).slice(0, 8)
        : [];
    assert(srcPngs.length >= 1, `Need at least 1 PNG character card in ${srcCharsDir} to seed isolated fixture`);
    for (const png of srcPngs) {
        fs.copyFileSync(path.join(srcCharsDir, png), path.join(charsDir, png));
    }

    // Add 1 clean minimal V2 PNG card bound directly to `__v401_ecosystem_36msg`
    // to avoid third-party character startup popups/lock timeouts in headless CDP.
    const fixtureCharFolder = '__v401_fixture_char';
    const fixtureAvatar = `${fixtureCharFolder}.png`;
    const fixtureChatName = '__v401_ecosystem_36msg';
    const fixtureCard = {
        name: fixtureCharFolder,
        description: 'Isolated v4.0.1 Ecosystem Verification Card',
        personality: 'Analytical',
        scenario: 'Mondstadt_Plaza',
        first_mes: 'Opening scene at Mondstadt_Plaza with [InitVar] active.',
        mes_example: '',
        chat: fixtureChatName,
        create_date: '2026-11-27T16:00:00.000Z',
        spec: 'chara_card_v2',
        spec_version: '2.0',
        data: {
            name: fixtureCharFolder,
            description: 'Isolated v4.0.2 Ecosystem Verification Card',
            personality: 'Analytical',
            scenario: 'Mondstadt_Plaza',
            first_mes: 'Opening scene at Mondstadt_Plaza with [InitVar] active.',
            mes_example: '',
            character_book: {
                name: 'FixtureBook',
                entries: [{ uid: 1, key: ['cdp_cold_lore'], content: 'B'.repeat(1500), disable: false }],
            },
            extensions: {
                tavern_helper: {
                    scripts: [],
                    variables: { cdp_mvu_guard: 'M'.repeat(1500) },
                },
                regex_scripts: [
                    {
                        id: 'rx_cdp_1',
                        scriptName: 'CDP Safe Regex',
                        findRegex: '/never_hit_cdp_regex/',
                        replaceString: 'R'.repeat(1500),
                        trimStrings: [],
                        placement: [2],
                        disabled: true,
                        markdownOnly: false,
                        promptOnly: false,
                        runOnEdit: false,
                        substituteRegex: 0,
                    },
                ],
            },
        },
    };
    fs.writeFileSync(path.join(charsDir, fixtureAvatar), buildMinimalV2FixturePng(fixtureCard));

    const fixtureChatDir = path.join(chatsDir, fixtureCharFolder);
    fs.mkdirSync(fixtureChatDir, { recursive: true });
    const fixtureChatData = buildEcosystem36MessageChat(fixtureCharFolder);
    const fixtureChatPath = path.join(fixtureChatDir, `${fixtureChatName}.jsonl`);
    fs.writeFileSync(
        fixtureChatPath,
        fixtureChatData.fullLines.map((l) => JSON.stringify(l)).join('\n') + '\n',
        'utf8'
    );

    // Keep JS-Slash-Runner, ST-Prompt-template, and st-memory-enhancement enabled to test real ecosystem hooks!
    const baseSettings = {
        power_user: {
            auto_scroll_chat_to_bottom: true,
        },
        world_info_depth: 6,
        world_info_case_sensitive: false,
        world_info_match_whole_words: false,
        world_info_min_activations: 0,
        world_info_recursive: true,
        world_info_include_names: true,
        extension_settings: {
            character_allowed_regex: [fixtureAvatar],
            disabledExtensions: [
                'third-party/st-rust-accelerator',
                'third-party/LittleWhiteBox',
                'third-party/ST-iPhonie',
                'third-party/st-multiverse-hypervisor',
                'third-party/world-backstage',
                'third-party/audio-st-viethoa',
                'third-party/sillytavern-farm-extension',
            ],
        },
    };

    const configG2Path = path.join(tmpRoot, 'config-gear2.yaml');
    const configG1Path = path.join(tmpRoot, 'config-gear1.yaml');
    fs.writeFileSync(configG2Path, buildIsolatedConfig(dataRoot, true), 'utf8');
    fs.writeFileSync(configG1Path, buildIsolatedConfig(dataRoot, false), 'utf8');

    return {
        tmpRoot,
        dataRoot,
        userDir,
        settingsPath: path.join(userDir, 'settings.json'),
        baseSettings,
        configG2Path,
        configG1Path,
        pngCount: srcPngs.length + 1,
        fixtureAvatar,
        fixtureChatName,
        fixtureChatPath,
        fixtureChatData,
    };
}

async function runIsolatedPass({ mode, portOffset, ws }) {
    const isBaseline = mode === 'baseline';
    const isGear2 = mode === 'gear2';
    const stPort = ST_PORT_BASE + portOffset;
    const cdpPort = CDP_PORT_BASE + portOffset;
    const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), `st-v401-cdp-profile-${mode}-`));

    // Restore clean 36-msg fixture chat & per-pass settings.json before each pass
    fs.writeFileSync(
        ws.fixtureChatPath,
        ws.fixtureChatData.fullLines.map((l) => JSON.stringify(l)).join('\n') + '\n',
        'utf8'
    );
    const passSettings = structuredClone(ws.baseSettings);
    if (isBaseline) {
        passSettings.extension_settings.disabledExtensions.push('third-party/st-rust-accelerator-v401');
    }
    fs.writeFileSync(ws.settingsPath, JSON.stringify(passSettings, null, 2), 'utf8');

    const configPath = isGear2 ? ws.configG2Path : ws.configG1Path;
    const stProc = spawn(
        'node',
        [
            'server.js',
            '--configPath', configPath,
            '--dataRoot', ws.dataRoot,
            '--port', String(stPort),
            '--browserLaunchEnabled', 'false',
        ],
        {
            cwd: ST_ROOT,
            env: {
                ...process.env,
                SILLYTAVERN_ENABLESERVERPLUGINS: isGear2 ? 'true' : 'false',
            },
            stdio: ['ignore', 'pipe', 'pipe'],
        }
    );
    const stLogs = [];
    stProc.stdout.on('data', (d) => stLogs.push(d.toString('utf8')));
    stProc.stderr.on('data', (d) => stLogs.push(d.toString('utf8')));

    let chromeProc = null;
    let cdp = null;
    const consoleErrors = [];
    const pageExceptions = [];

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

        let phase = 'boot';
        cdp.ws.addEventListener('message', (ev) => {
            try {
                const msg = JSON.parse(String(ev.data));
                if (msg.method === 'Runtime.consoleAPICalled' && msg.params?.type === 'error') {
                    const txt = (msg.params.args || []).map((a) => a.value || a.description || '').join(' ');
                    const topFrame = msg.params?.stackTrace?.callFrames?.[0];
                    consoleErrors.push({ phase, text: txt, url: topFrame?.url || '' });
                } else if (msg.method === 'Runtime.exceptionThrown') {
                    const details = msg.params?.exceptionDetails;
                    pageExceptions.push({
                        phase,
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
                const charsLoaded = ctx && Array.isArray(ctx.characters) && ctx.characters.length >= ${ws.pngCount};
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
            if (api && api.vaultClient) await api.vaultClient.refreshStats().catch(() => {});
            if (api && typeof api.checkServer === 'function') await api.checkServer().catch(() => {});
            const stats = api && typeof api.getStats === 'function' ? api.getStats() : null;
            return {
                hasStRustApi: Boolean(api),
                apiVersion: stats ? stats.version : null,
                mainThreadWasmLoaded: stats ? stats.mainThreadWasmLoaded : null,
                charCount: (ctx.characters || []).length,
                drawerReady: Boolean(document.getElementById('st-rust-accelerator-drawer')),
                drawerBadgeText: document.getElementById('st-rust-server-badge')?.textContent || '',
                drawerRomText: document.getElementById('st-rust-stat-rom')?.textContent || '',
                nativeRafPreserved: typeof window.requestAnimationFrame === 'function' && window.requestAnimationFrame.toString().includes('[native code]'),
                rehydratePillCount: document.querySelectorAll('.st-rehydrate-pill').length,
                dualGear: stats ? stats.dualGear : null,
                vStats: api ? api.vaultClient.getStats() : null,
            };
        })()`, { timeoutMs: 70000 });
        const bootMs = Number((performance.now() - bootT0).toFixed(1));
        const bootMetrics = await captureCdpMetrics(cdp, profileDir);

        if (isBaseline) {
            assert.strictEqual(bootReport.hasStRustApi, false, 'Baseline must disable st-rust-accelerator');
        } else {
            assert.strictEqual(bootReport.hasStRustApi, true, 'v4.0.2 API must be loaded');
            assert.strictEqual(bootReport.apiVersion, '4.0.2', `Expected version 4.0.2, got ${bootReport.apiVersion}`);
            assert.strictEqual(bootReport.mainThreadWasmLoaded, false, 'Main thread must load 0 WASM instances');
            assert.strictEqual(bootReport.drawerReady, true, 'Drawer v4.0.2 must mount');
            assert.strictEqual(bootReport.nativeRafPreserved, true, 'window.requestAnimationFrame must stay native');
            assert.strictEqual(bootReport.rehydratePillCount, 0, '0 .st-rehydrate-pill badges allowed');
            assert.strictEqual(bootReport.vStats.storageBackend, 'memory');
            assert.strictEqual(bootReport.vStats.zeroRomMode, true);
            assert.strictEqual(bootReport.vStats.romBytesUsed, 0);
            assert.strictEqual(bootReport.vStats.codecPreference, 'lz4');
            assert.ok(bootReport.drawerRomText.includes('0.00 MB (0 B)'), `Unexpected ROM text: ${bootReport.drawerRomText}`);
            if (isGear2) {
                assert.strictEqual(bootReport.dualGear?.gear, 2, `Expected Gear 2, got ${JSON.stringify(bootReport.dualGear)}`);
                assert.strictEqual(bootReport.dualGear?.rustReady, true);
                assert(bootReport.dualGear?.charactersAllFastHits >= 1, 'Expected Gear 2 charactersAllFastHits >= 1');
            } else {
                assert.strictEqual(bootReport.dualGear?.gear, 1, `Expected Gear 1, got ${JSON.stringify(bootReport.dualGear)}`);
                assert.strictEqual(bootReport.dualGear?.charactersAllFastHits, 0);
            }
        }

        // Open 36-message MVU + LSR + EJS + Reasoning + Backstage chat
        phase = 'open-36msg-chat';
        const chatReport = await cdp.evaluate(`(async () => {
            const initCtx = window.SillyTavern.getContext();
            const chars = initCtx.characters || [];
            const idx = chars.findIndex((c) => c.avatar === ${JSON.stringify(ws.fixtureAvatar)});
            if (idx < 0) throw new Error('Fixture avatar not found: ' + ${JSON.stringify(ws.fixtureAvatar)});
            await initCtx.selectCharacterById(idx);
            await new Promise((r) => setTimeout(r, 1200));
            if ((window.SillyTavern.getContext().chat || []).length !== 36) {
                await initCtx.openCharacterChat(${JSON.stringify(ws.fixtureChatName)});
                await new Promise((r) => setTimeout(r, 1500));
            }

            const ctx = window.SillyTavern.getContext();
            const chat = ctx.chat || [];
            const allVarsArray = chat.length === 36 && chat.every((m) => Array.isArray(m.variables) && !m.variables.__st_rust_vault_ref);
            const allSwipesArray = chat.length === 36 && chat.every((m) => Array.isArray(m.swipes) && !m.swipes.__st_rust_vault_ref);
            const allReasoningString = chat.length === 36 && chat.every((m) => typeof m.extra?.reasoning === 'string');
            const initVarPreserved = chat[0]?.variables?.[0]?.initMarker === '[InitVar]' && chat[0]?.variables?.[0]?.stat_data?.inventory?.length === 80;
            const sheetsPreserved = Array.isArray(ctx.chatMetadata?.sheets) && ctx.chatMetadata.sheets[0]?.uid === 'sheet_lsr_0' && Array.isArray(ctx.chatMetadata.sheets[0]?.hashSheet) && ctx.chatMetadata.sheets[0].hashSheet.length === 41;
            const mvhColdRef = Boolean(ctx.chatMetadata?.multiverse_hypervisor && ctx.chatMetadata.multiverse_hypervisor.__st_rust_vault_ref);
            const wbMetaIntact = Boolean(ctx.chatMetadata?.world_backstage_v1 && !ctx.chatMetadata.world_backstage_v1.__st_rust_vault_ref && ctx.chatMetadata.world_backstage_v1.loreState?.chapter === 401);

            const hasTavernHelper = Boolean(window.TavernHelper && typeof window.TavernHelper.getVariables === 'function');
            const thMsg0Vars = hasTavernHelper ? window.TavernHelper.getVariables({ type: 'message', message_id: 0 }) : null;
            const thMsg0Turn = thMsg0Vars && thMsg0Vars.stat_data ? thMsg0Vars.stat_data.turn : null;

            let wiMultiTurnReport = null;
            if (!${isBaseline}) {
                const ev = ctx.eventSource;
                const et = ctx.eventTypes || {};
                const wiEvent = et.WORLDINFO_ENTRIES_LOADED || 'worldinfo_entries_loaded';
                const genStart = et.GENERATION_STARTED || 'generation_started';
                const scanDone = et.WORLDINFO_SCAN_DONE || 'worldinfo_scan_done';
                const forceAct = et.WORLDINFO_FORCE_ACTIVATE || 'worldinfo_force_activate';

                const baseEntry = {
                    comment: '',
                    keysecondary: [],
                    position: 0,
                    order: 100,
                    selective: true,
                    selectiveLogic: 0,
                    probability: 100,
                    useProbability: true,
                };
                const makeFreshPayload = () => ({
                    globalLore: [
                        { ...baseEntry, uid: 0, world: 'Global_LSR', constant: true, disable: false, key: [], content: '<dataTable>LSR Table</dataTable>' },
                        { ...baseEntry, uid: 1, world: 'Global_MVU', constant: true, disable: false, key: [], content: '[mvu_update] schema' },
                        { ...baseEntry, uid: 2, world: 'Global_Unused', constant: false, disable: false, key: ['never_hits_xyz'], content: 'unused global' },
                    ],
                    characterLore: [
                        { ...baseEntry, uid: 0, world: 'Char_Lore', constant: false, disable: false, key: ['Mondstadt_Plaza'], content: 'Triggers secret_chain_token' },
                        { ...baseEntry, uid: 1, world: 'Char_Lore', constant: false, disable: false, key: ['secret_chain_token'], content: 'Recursive hop reached' },
                        { ...baseEntry, uid: 2, world: 'Char_Lore', constant: false, disable: false, key: ['forced_only_key'], content: 'Forced entry' },
                    ],
                    chatLore: [
                        { ...baseEntry, uid: 0, world: 'Chat_Lore', constant: false, disable: false, key: ['dragon_shrine'], content: '@@if true\\n@@@activate\\nChat shrine active' },
                    ],
                    personaLore: [],
                });

                // Turn A: Outside GENERATION_STARTED (simulates CHAT_CHANGED / generateRaw) -> MUST bypass 100%
                const rawPayload = makeFreshPayload();
                await ev.emit(wiEvent, rawPayload);
                const rawDisabledCount = [
                    ...rawPayload.globalLore,
                    ...rawPayload.characterLore,
                    ...rawPayload.chatLore,
                ].filter((e) => e.disable === true).length;

                // Turn B: dryRun=true GENERATION_STARTED -> MUST bypass 100%
                await ev.emit(genStart, 'normal', {}, true);
                const dryPayload = makeFreshPayload();
                await ev.emit(wiEvent, dryPayload);
                const dryDisabledCount = [
                    ...dryPayload.globalLore,
                    ...dryPayload.characterLore,
                    ...dryPayload.chatLore,
                ].filter((e) => e.disable === true).length;

                // Turns 1..5: Standard GENERATION_STARTED with freshly cloned objects + colliding uid 0/1/2 + FORCE_ACTIVATE
                const turnResults = [];
                for (let t = 1; t <= 5; t++) {
                    await ev.emit(genStart, 'normal', {}, false);
                    await ev.emit(forceAct, [{ world: 'Char_Lore', uid: 2 }]);
                    const payload = makeFreshPayload();
                    await ev.emit(wiEvent, payload);
                    await ev.emit(scanDone, { state: { next: 0 } });
                    turnResults.push({
                        turn: t,
                        global0Active: payload.globalLore[0].disable !== true,
                        global1Active: payload.globalLore[1].disable !== true,
                        global2Skipped: payload.globalLore[2].disable === true,
                        char0Active: payload.characterLore[0].disable !== true,
                        char1RecActive: payload.characterLore[1].disable !== true,
                        char2ForcedActive: payload.characterLore[2].disable !== true,
                        chat0DecoratorActive: payload.chatLore[0].disable !== true,
                    });
                }

                wiMultiTurnReport = {
                    rawDisabledCount,
                    dryDisabledCount,
                    turnResults,
                };

                // Mutate variables + sheets and run real /api/chats/save roundtrip
                chat[0].variables[0].stat_data.turn = 401;
                ctx.chatMetadata.sheets.push({
                    uid: 'sheet_lsr_saved',
                    name: 'Saved Table',
                    domain: 'chat',
                    type: 'dynamic',
                    enable: true,
                    cellHistory: [
                        { uid: 's0', type: 'sheet_origin', data: { value: 'Saved' } },
                        { uid: 's1', type: 'column_header', data: { value: 'Col' } },
                    ],
                    hashSheet: [['s0', 's1']],
                });
                await ctx.saveChat();
                await new Promise((r) => setTimeout(r, 500));
            }

            const api = window.__ST_RUST_ACCELERATOR;
            if (api && api.vaultClient) await api.vaultClient.refreshStats().catch(() => {});

            // P27 real Chrome DOM check: TH-script--* (Trí Não) must keep <head> > <style> intact,
            // and active/gallery fixture card must preserve tavern_helper + regex_scripts natively.
            let p27Report = null;
            if (!${isBaseline}) {
                const activeChar = ctx.characters[idx];
                const charThLen = activeChar?.data?.extensions?.tavern_helper?.variables?.cdp_mvu_guard?.length || 0;
                const charRxId = activeChar?.data?.extensions?.regex_scripts?.[0]?.id || null;

                const testScriptIframe = document.createElement('iframe');
                testScriptIframe.id = 'TH-script--Trí Não--cdp-test';
                testScriptIframe.name = 'TH-script--Trí Não--cdp-test';
                testScriptIframe.style.display = 'none';
                testScriptIframe.srcdoc = '<!doctype html><html><head><style id="zn-test-style">.zhino-fab{position:fixed;width:44px;height:44px;z-index:9999;/* ' +
                    'Z'.repeat(400) + ' */}</style></head><body><script>/* _th_impl JS-Slash-Runner predefine */</script></body></html>';
                document.body.appendChild(testScriptIframe);
                await new Promise((resolve) => {
                    let settled = false;
                    const done = () => { if (!settled) { settled = true; resolve(); } };
                    testScriptIframe.addEventListener('load', done, { once: true });
                    setTimeout(done, 800);
                });
                await new Promise((r) => setTimeout(r, 150));
                const sDoc = testScriptIframe.contentDocument;
                const styleEls = sDoc ? Array.from(sDoc.querySelectorAll('head > style')) : [];
                const triNaoStyleIntact = styleEls.some((el) => String(el.textContent || '').includes('.zhino-fab'));
                const adoptedCount = sDoc && sDoc.adoptedStyleSheets ? sDoc.adoptedStyleSheets.length : 0;
                testScriptIframe.remove();

                p27Report = {
                    charThLen,
                    charRxId,
                    triNaoStyleIntact,
                    adoptedCount,
                    isTargetHud: api?.assetHoister ? api.assetHoister.isTargetHudIframe({ tagName: 'IFRAME', id: 'TH-script--Trí Não--cdp', name: 'TH-script--Trí Não--cdp' }, 'JS-Slash-Runner predefine') : null,
                };
            }

            return {
                chatLen: chat.length,
                allVarsArray,
                allSwipesArray,
                allReasoningString,
                initVarPreserved,
                sheetsPreserved,
                mvhColdRef,
                wbMetaIntact,
                hasTavernHelper,
                thMsg0Turn,
                wiMultiTurnReport,
                p27Report,
                romBytesUsed: api ? api.vaultClient.getStats().romBytesUsed : 0,
                rehydratePillCount: document.querySelectorAll('.st-rehydrate-pill').length,
                nativeRafPreserved: typeof window.requestAnimationFrame === 'function' && window.requestAnimationFrame.toString().includes('[native code]'),
            };
        })()`, { timeoutMs: 60000 });

        assert.strictEqual(chatReport.chatLen, 36, `Expected 36 messages, got ${chatReport.chatLen}`);
        assert.strictEqual(chatReport.allVarsArray, true, 'All 36 messages must preserve Array msg.variables');
        assert.strictEqual(chatReport.allSwipesArray, true, 'All 36 messages must preserve Array msg.swipes');
        assert.strictEqual(chatReport.allReasoningString, true, 'All 36 messages must preserve string msg.extra.reasoning');
        assert.strictEqual(chatReport.initVarPreserved, true, 'chat[0] [InitVar] stat_data must stay intact');
        assert.strictEqual(chatReport.sheetsPreserved, true, 'chat_metadata.sheets must stay Array & intact');
        if (chatReport.hasTavernHelper) {
            assert.strictEqual(chatReport.thMsg0Turn, 1, `TavernHelper.getVariables({type:'message', message_id:0}).stat_data.turn must be 1, got ${chatReport.thMsg0Turn}`);
        }
        assert.strictEqual(chatReport.rehydratePillCount, 0);
        assert.strictEqual(chatReport.nativeRafPreserved, true);
        assert.strictEqual(chatReport.romBytesUsed, 0);

        if (!isBaseline) {
            assert.strictEqual(chatReport.mvhColdRef, true, '4.5 MiB multiverse_hypervisor should stay vaulted off-heap');
            assert.strictEqual(chatReport.wbMetaIntact, true, 'world_backstage_v1 should auto-warm cleanly');
            assert.strictEqual(chatReport.p27Report?.charThLen, 1500, 'Character tavern_helper MVU payload must stay intact in RAM');
            assert.strictEqual(chatReport.p27Report?.charRxId, 'rx_cdp_1', 'Character regex_scripts must stay intact in RAM');
            assert.strictEqual(chatReport.p27Report?.triNaoStyleIntact, true, 'Real TH-script--Trí Não iframe must preserve <head> > <style> for parent cloning');
            assert.strictEqual(chatReport.p27Report?.adoptedCount, 0, 'TH-script--* must receive 0 hoisted adoptedStyleSheets');
            assert.strictEqual(chatReport.p27Report?.isTargetHud, false);

            const wi = chatReport.wiMultiTurnReport;
            assert.strictEqual(wi.rawDisabledCount, 0, 'generateRaw/outside generation must bypass 100%');
            assert.strictEqual(wi.dryDisabledCount, 0, 'dryRun=true must bypass 100%');
            assert.strictEqual(wi.turnResults.length, 5);
            for (const tr of wi.turnResults) {
                assert.strictEqual(tr.global0Active, true, `Turn ${tr.turn}: Global LSR constant (uid=0) must stay active`);
                assert.strictEqual(tr.global1Active, true, `Turn ${tr.turn}: Global MVU constant (uid=1) must stay active`);
                assert.strictEqual(tr.global2Skipped, true, `Turn ${tr.turn}: Unreachable global entry should be prefiltered`);
                assert.strictEqual(tr.char0Active, true, `Turn ${tr.turn}: Char entry (colliding uid=0) must stay active`);
                assert.strictEqual(tr.char1RecActive, true, `Turn ${tr.turn}: Char recursive entry (uid=1) must stay active`);
                assert.strictEqual(tr.char2ForcedActive, true, `Turn ${tr.turn}: Forced entry (uid=2) must stay active`);
                assert.strictEqual(tr.chat0DecoratorActive, true, `Turn ${tr.turn}: Chat @@if/@@@activate entry (colliding uid=0) must stay active`);
            }

            // Verify SHA-256 on disk after real /api/chats/save
            const savedLines = fs.readFileSync(ws.fixtureChatPath, 'utf8').split(/\r?\n/).filter(Boolean).map(JSON.parse);
            assert.strictEqual(savedLines.length, 37, 'Saved chat must preserve header + 36 messages');
            assert.strictEqual(savedLines[1].variables[0].stat_data.turn, 401, 'Mutated MVU stat_data.turn must persist');
            assert.strictEqual(
                sha256(JSON.stringify(savedLines[1].variables[0].stat_data.inventory)),
                sha256(JSON.stringify(ws.fixtureChatData.messages[0].variables[0].stat_data.inventory)),
                'chat[0] [InitVar] inventory SHA-256 mismatch'
            );
            assert.strictEqual(
                sha256(JSON.stringify(savedLines[0].chat_metadata.multiverse_hypervisor)),
                sha256(JSON.stringify(ws.fixtureChatData.line0.chat_metadata.multiverse_hypervisor)),
                'Off-heap multiverse_hypervisor SHA-256 mismatch on save'
            );
            assert.strictEqual(
                sha256(JSON.stringify(savedLines[0].chat_metadata.world_backstage_v1)),
                sha256(JSON.stringify(ws.fixtureChatData.line0.chat_metadata.world_backstage_v1)),
                'world_backstage_v1 SHA-256 mismatch on save'
            );
            assert.strictEqual(
                sha256(JSON.stringify(savedLines[1].extra.world_backstage_v1)),
                sha256(JSON.stringify(ws.fixtureChatData.messages[0].extra.world_backstage_v1)),
                'msg[0].extra.world_backstage_v1 SHA-256 mismatch on save'
            );
            assert.strictEqual(
                sha256(JSON.stringify(savedLines[1].extra.reasoning)),
                sha256(JSON.stringify(ws.fixtureChatData.messages[0].extra.reasoning)),
                'msg[0].extra.reasoning SHA-256 mismatch on save'
            );
            assert.strictEqual(
                sha256(JSON.stringify(savedLines[1].swipes)),
                sha256(JSON.stringify(ws.fixtureChatData.messages[0].swipes)),
                'msg[0].swipes SHA-256 mismatch on save'
            );
            assert.strictEqual(savedLines[0].chat_metadata.sheets.length, 2, 'LSR sheets save must preserve original + appended row');
        }

        const postChatMetrics = await captureCdpMetrics(cdp, profileDir);
        const errSummary = classifyErrors(consoleErrors, pageExceptions);
        assert.strictEqual(
            errSummary.relevantConsoleErrors.length,
            0,
            `[${mode}] Relevant console errors: ${JSON.stringify(errSummary.relevantConsoleErrors)}`
        );
        assert.strictEqual(
            errSummary.relevantPageExceptions.length,
            0,
            `[${mode}] Relevant page exceptions: ${JSON.stringify(errSummary.relevantPageExceptions)}`
        );

        return {
            mode,
            bootMs,
            bootReport,
            bootMetrics,
            postChatMetrics,
            chatReport,
            errSummary,
        };
    } catch (err) {
        console.error(`[${mode}] Failed during phase: ${phase}`);
        console.error(`[${mode}] Console errors:`, JSON.stringify(consoleErrors.slice(-15)));
        console.error(`[${mode}] Page exceptions:`, JSON.stringify(pageExceptions.slice(-15)));
        console.error(`[${mode}] ST server log tail:\n${stLogs.join('').slice(-2500)}`);
        throw err;
    } finally {
        cdp?.close();
        killProcessTree(chromeProc);
        killProcessTree(stProc);
        await new Promise((r) => setTimeout(r, 500));
        await removeDirWithRetry(profileDir);
    }
}

async function main() {
    console.log('======================================================================');
    console.log('=== ISOLATED REAL ST + CHROME CDP GATE G3-v4.0.1 (PORT 8195..8197) ===');
    console.log('======================================================================');

    const ws = prepareIsolatedWorkspace();
    try {
        const baseline = await runIsolatedPass({ mode: 'baseline', portOffset: 0, ws });
        console.log(
            `[PASS] Baseline: boot=${baseline.bootMs}ms | bootHeap=${baseline.bootMetrics.jsHeapUsedMB}MB | ` +
            `postChatHeap=${baseline.postChatMetrics.jsHeapUsedMB}MB | postChatPrivate=${baseline.postChatMetrics.rendererPrivateMB}MB`
        );

        const gear2 = await runIsolatedPass({ mode: 'gear2', portOffset: 1, ws });
        console.log(
            `[PASS] Gear 2 (v4.0.1): boot=${gear2.bootMs}ms | bootHeap=${gear2.bootMetrics.jsHeapUsedMB}MB | ` +
            `postChatHeap=${gear2.postChatMetrics.jsHeapUsedMB}MB | postChatPrivate=${gear2.postChatMetrics.rendererPrivateMB}MB | ` +
            `ROM=${gear2.chatReport.romBytesUsed} B | WI 5-turn=100% | SHA-256=100%`
        );

        const gear1 = await runIsolatedPass({ mode: 'gear1', portOffset: 2, ws });
        console.log(
            `[PASS] Gear 1 (v4.0.1 Fallback): boot=${gear1.bootMs}ms | bootHeap=${gear1.bootMetrics.jsHeapUsedMB}MB | ` +
            `postChatHeap=${gear1.postChatMetrics.jsHeapUsedMB}MB | postChatPrivate=${gear1.postChatMetrics.rendererPrivateMB}MB | ` +
            `ROM=${gear1.chatReport.romBytesUsed} B | WI 5-turn=100% | SHA-256=100%`
        );

        const stGitStatus = execFileSync('git', ['-C', ST_ROOT, 'status', '--short'], { encoding: 'utf8' }).trim();
        assert.strictEqual(stGitStatus, '', `D:\\ST\\SillyTavern must remain 100% clean, got: ${stGitStatus}`);

        console.log('\nSUMMARY JSON:');
        console.log(JSON.stringify({
            fixturePngCount: ws.pngCount,
            baseline: {
                bootMs: baseline.bootMs,
                bootMetrics: baseline.bootMetrics,
                postChatMetrics: baseline.postChatMetrics,
            },
            gear2: {
                bootMs: gear2.bootMs,
                bootMetrics: gear2.bootMetrics,
                postChatMetrics: gear2.postChatMetrics,
                dualGear: gear2.bootReport.dualGear,
                romBytesUsed: gear2.chatReport.romBytesUsed,
                wiTurnsVerified: gear2.chatReport.wiMultiTurnReport.turnResults.length,
                hasTavernHelper: gear2.chatReport.hasTavernHelper,
                thMsg0Turn: gear2.chatReport.thMsg0Turn,
            },
            gear1: {
                bootMs: gear1.bootMs,
                bootMetrics: gear1.bootMetrics,
                postChatMetrics: gear1.postChatMetrics,
                dualGear: gear1.bootReport.dualGear,
                romBytesUsed: gear1.chatReport.romBytesUsed,
                wiTurnsVerified: gear1.chatReport.wiMultiTurnReport.turnResults.length,
                hasTavernHelper: gear1.chatReport.hasTavernHelper,
                thMsg0Turn: gear1.chatReport.thMsg0Turn,
            },
        }, null, 2));
        console.log('\nALL ISOLATED CHROME CDP GATE G3-v4.0.1 CHECKS PASSED 100%!');
    } finally {
        await removeDirWithRetry(ws.tmpRoot);
    }
}

main().catch((err) => {
    console.error('[FATAL] v401_isolated_cdp failed:', err);
    process.exit(1);
});
