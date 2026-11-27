/**
 * Phase P18 Verification Suite (`test_p18_dual_gear_native.js`):
 *   1. Read-Only Binary & Server Plugin Route Audit (zero write exports/routes, SHA-256 sync)
 *   2. 1:1 `toShallow` Schema Parity & Stat Cache Invalidation across ALL real SillyTavern PNGs
 *   3. Read-Only `read_chat_tail_fast` + `POST /chat-tail-fast` + CWE-22 Path Traversal Security
 *   4. Client `index.js` Dual-Gear Auto-Detect (Gear 2 CSRF forward, Gear 1 <=800ms timeout fallback, runtime 500 downgrade)
 */

import assert from 'node:assert';
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const ST_CHARS_DIR = 'D:/ST/SillyTavern/data/default-user/characters';
const ST_CHATS_DIR = 'D:/ST/SillyTavern/data/default-user/chats';

function sha256File(filePath) {
    return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

function humanizedDateTime(timestamp = Date.now()) {
    const date = new Date(timestamp);
    const dt = {
        year: date.getFullYear(),
        month: date.getMonth() + 1,
        day: date.getDate(),
        hour: date.getHours(),
        minute: date.getMinutes(),
        second: date.getSeconds(),
        millisecond: date.getMilliseconds(),
    };
    for (const key in dt) {
        const padLength = key === 'millisecond' ? 3 : 2;
        dt[key] = dt[key].toString().padStart(padLength, '0');
    }
    return `${dt.year}-${dt.month}-${dt.day}@${dt.hour}h${dt.minute}m${dt.second}s${dt.millisecond}ms`;
}

function buildMinimalPngWithChara(cardObj) {
    const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
    const makeChunk = (type, data) => {
        const len = Buffer.alloc(4);
        len.writeUInt32BE(data.length, 0);
        const typeBuf = Buffer.from(type, 'ascii');
        const crc = Buffer.alloc(4);
        return Buffer.concat([len, typeBuf, data, crc]);
    };
    const ihdr = makeChunk('IHDR', Buffer.alloc(13));
    const b64 = Buffer.from(JSON.stringify(cardObj), 'utf8').toString('base64');
    const textData = Buffer.concat([Buffer.from('chara\0', 'ascii'), Buffer.from(b64, 'ascii')]);
    const text = makeChunk('tEXt', textData);
    const iend = makeChunk('IEND', Buffer.alloc(0));
    return Buffer.concat([sig, ihdr, text, iend]);
}

function calculateDataSizeJs(data) {
    return typeof data === 'object' && data !== null
        ? Object.values(data).reduce((acc, val) => acc + String(val).length, 0)
        : 0;
}

function calculateChatSizeJs(charDir) {
    let chatSize = 0;
    let dateLastChat = 0;
    if (fs.existsSync(charDir)) {
        for (const entry of fs.readdirSync(charDir)) {
            const st = fs.statSync(path.join(charDir, entry));
            chatSize += st.size;
            dateLastChat = Math.max(dateLastChat, st.mtimeMs);
        }
    }
    return { chatSize, dateLastChat };
}

function lodashGet(obj, pathStr, defaultVal) {
    let cur = obj;
    for (const seg of pathStr.split('.')) {
        if (cur === null || cur === undefined || typeof cur !== 'object') return defaultVal;
        cur = cur[seg];
    }
    return cur === undefined ? defaultVal : cur;
}

function referenceToShallow(rawCardJson, avatar, chatDir) {
    const parsed = JSON.parse(rawCardJson);
    const data = parsed.data || {};
    const ext = data.extensions || {};
    const { chatSize, dateLastChat } = calculateChatSizeJs(chatDir);
    return {
        shallow: true,
        name: lodashGet(parsed, 'data.name', parsed.name),
        avatar,
        chat: parsed.chat,
        fav: lodashGet(parsed, 'data.extensions.fav', false),
        chat_size: chatSize,
        date_last_chat: Math.trunc(dateLastChat),
        data_size: calculateDataSizeJs(data),
        tags: lodashGet(parsed, 'data.tags', parsed.tags ?? []),
        data: {
            name: lodashGet(parsed, 'data.name', ''),
            character_version: lodashGet(parsed, 'data.character_version', ''),
            creator: lodashGet(parsed, 'data.creator', ''),
            creator_notes: lodashGet(parsed, 'data.creator_notes', ''),
            tags: lodashGet(parsed, 'data.tags', []),
            extensions: {
                fav: lodashGet(parsed, 'data.extensions.fav', false),
                world: lodashGet(parsed, 'data.extensions.world', ''),
            },
        },
    };
}

function createMockExpressRouter() {
    const routes = { GET: new Map(), POST: new Map() };
    const app = {
        get: (p, handler) => routes.GET.set(p, handler),
        post: (p, handler) => routes.POST.set(p, handler),
    };
    async function invoke(method, routePath, req = {}) {
        const handler = routes[method].get(routePath);
        assert(handler, `Route not registered: ${method} ${routePath}`);
        let statusCode = 200;
        const headers = {};
        let bodySent = null;
        const res = {
            status(code) {
                statusCode = code;
                return res;
            },
            setHeader(k, v) {
                headers[k.toLowerCase()] = v;
            },
            json(obj) {
                headers['content-type'] = 'application/json; charset=utf-8';
                bodySent = obj;
                return res;
            },
            send(payload) {
                bodySent = typeof payload === 'string' ? JSON.parse(payload) : payload;
                return res;
            },
        };
        await handler(req, res);
        return { statusCode, headers, body: bodySent };
    }
    return { app, routes, invoke };
}

async function runMainTests() {
    console.log('=== PHASE P18: DUAL-GEAR AUTO-DETECT & READ-ONLY RUST NATIVE VERIFICATION ===\n');

    const rootAddonPath = path.join(__dirname, 'st_server_addon.node');
    const pluginAddonPath = path.join(__dirname, 'server-plugin', 'st_server_addon.node');
    const addon = require(rootAddonPath);
    const pluginMod = await import('./server-plugin/index.js');

    // -------------------------------------------------------------------------
    // TEST 1: Read-Only Binary & Server Plugin Audit
    // -------------------------------------------------------------------------
    {
        assert.strictEqual(addon.getAddonVersion(), '4.0.0', 'Addon version must be 4.0.0');
        assert.strictEqual(sha256File(rootAddonPath), sha256File(pluginAddonPath), 'Root and server-plugin .node binaries must match SHA-256');

        for (const removedWriteFn of ['appendMessageDelta', 'updateLastMessageDelta', 'saveFullChatAtomic', 'extractLine0Snapshot']) {
            assert.strictEqual(addon[removedWriteFn], undefined, `Write function ${removedWriteFn} must NOT be exported in Read-Only v4`);
        }
        assert.strictEqual(typeof addon.scanCharactersShallowBatch, 'function');
        assert.strictEqual(typeof addon.readChatTailFast, 'function');
        assert.strictEqual(typeof addon.clearCharacterStatCache, 'function');

        const { app, routes, invoke } = createMockExpressRouter();
        await pluginMod.init(app);
        const allRoutes = [...routes.GET.keys(), ...routes.POST.keys()];
        for (const forbidden of ['/append-chat', '/update-last-chat', '/extract-line0', '/extract-card']) {
            assert(!allRoutes.some((r) => r.includes(forbidden)), `Forbidden legacy route found: ${forbidden}`);
        }
        assert(routes.GET.has('/status'));
        assert(routes.POST.has('/characters-all-fast'));
        assert(routes.POST.has('/chat-tail-fast'));

        const statusRes = await invoke('GET', '/status');
        assert.strictEqual(statusRes.statusCode, 200);
        assert.strictEqual(statusRes.body.protocolVersion, 2);
        assert.strictEqual(statusRes.body.gear, 2);
        assert.strictEqual(statusRes.body.rust_ready, true);
        assert.strictEqual(statusRes.body.version, '4.0.0');
        assert.strictEqual(statusRes.body.readOnlyFastEndpoints, true);
        assert.deepStrictEqual(statusRes.body.capabilities, { charactersAllFast: true, chatTailFast: true });

        console.log('[PASS] Test 1: Read-Only addon v4.0.0 + server-plugin contract & zero write routes verified');
    }

    // -------------------------------------------------------------------------
    // TEST 2: 1:1 `toShallow` Parity across ALL Real PNGs + Stat Cache
    // -------------------------------------------------------------------------
    {
        const realPngs = fs.readdirSync(ST_CHARS_DIR).filter((f) => f.endsWith('.png'));
        assert(realPngs.length >= 70, `Expected >= 70 real PNGs, found ${realPngs.length}`);

        const sampleAvatars = [...new Set([...realPngs.slice(0, 5), 'Hồng Lâu Xuân Mộng bản Family Guy.png'].filter((av) => realPngs.includes(av)))];
        const beforeShas = new Map(sampleAvatars.map((av) => [av, sha256File(path.join(ST_CHARS_DIR, av))]));

        addon.clearCharacterStatCache();
        const coldScan = addon.scanCharactersShallowBatch(ST_CHARS_DIR, ST_CHATS_DIR);
        assert.strictEqual(coldScan.count, realPngs.length, `Expected ${realPngs.length} shallow cards, got ${coldScan.count}`);
        assert.strictEqual(coldScan.skipped, 0);
        assert.strictEqual(coldScan.cacheMisses, realPngs.length);
        assert.strictEqual(coldScan.cacheHits, 0);

        const warmScan = addon.scanCharactersShallowBatch(ST_CHARS_DIR, ST_CHATS_DIR);
        assert.strictEqual(warmScan.count, realPngs.length);
        assert.strictEqual(warmScan.cacheHits, realPngs.length);
        assert.strictEqual(warmScan.cacheMisses, 0);

        const cards = JSON.parse(warmScan.jsonPayload);
        assert.strictEqual(cards.length, realPngs.length);

        for (const c of cards) {
            assert.strictEqual(c.shallow, true);
            assert(typeof c.name === 'string' && c.name.length > 0);
            assert(typeof c.avatar === 'string' && c.avatar.endsWith('.png'));
            assert(typeof c.chat === 'string' && c.chat.length > 0);
            assert(typeof c.fav === 'boolean');
            assert(typeof c.date_added === 'number' && c.date_added > 0);
            assert(typeof c.create_date === 'string' && c.create_date.length > 0);
            assert(typeof c.date_last_chat === 'number');
            assert(typeof c.chat_size === 'number');
            assert(typeof c.data_size === 'number');
            assert(Array.isArray(c.tags) || c.tags === null);
            assert(c.data && typeof c.data === 'object');
            assert(typeof c.data.name === 'string');
            assert(typeof c.data.character_version === 'string');
            assert(typeof c.data.creator === 'string');
            assert(typeof c.data.creator_notes === 'string');
            assert(Array.isArray(c.data.tags) || c.data.tags === null || typeof c.data.tags === 'string');
            assert(c.data.extensions && typeof c.data.extensions.fav === 'boolean');
            assert(typeof c.data.extensions.world === 'string');
        }

        // Cross-check 5 real cards 1:1 against JS reference
        for (const av of sampleAvatars) {
            const rustCard = cards.find((c) => c.avatar === av);
            assert(rustCard, `Missing ${av} in Rust scan`);
            const raw = addon.extractCharacterCard(path.join(ST_CHARS_DIR, av), false);
            const ref = referenceToShallow(raw.dataJson, av, path.join(ST_CHATS_DIR, av.replace('.png', '')));
            assert.strictEqual(rustCard.shallow, ref.shallow);
            assert.strictEqual(rustCard.name, ref.name);
            assert.strictEqual(rustCard.avatar, ref.avatar);
            assert.strictEqual(rustCard.chat, ref.chat);
            assert.strictEqual(rustCard.fav, ref.fav);
            assert.strictEqual(rustCard.chat_size, ref.chat_size);
            assert.strictEqual(Math.trunc(rustCard.date_last_chat), ref.date_last_chat);
            assert.strictEqual(rustCard.data_size, ref.data_size, `data_size mismatch for ${av}`);
            assert.deepStrictEqual(rustCard.tags, ref.tags);
            assert.deepStrictEqual(rustCard.data, ref.data);
            assert.strictEqual(sha256File(path.join(ST_CHARS_DIR, av)), beforeShas.get(av), `PNG SHA-256 mutated for ${av}`);
        }

        // Verify Express /characters-all-fast endpoint
        const { app, invoke } = createMockExpressRouter();
        await pluginMod.init(app);
        const fastRes = await invoke('POST', '/characters-all-fast', {
            user: { directories: { characters: ST_CHARS_DIR, chats: ST_CHATS_DIR } },
        });
        assert.strictEqual(fastRes.statusCode, 200);
        assert.strictEqual(fastRes.headers['x-st-rust-gear'], '2');
        assert.strictEqual(fastRes.body.length, realPngs.length);

        // Verify V1 card local-time humanizedDateTime parity (P2-3) & UTC create_date parity
        const v1Sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'st-p25-localtime-'));
        try {
            const v1Chars = path.join(v1Sandbox, 'characters');
            const v1Chats = path.join(v1Sandbox, 'chats');
            fs.mkdirSync(v1Chars, { recursive: true });
            fs.mkdirSync(v1Chats, { recursive: true });

            const v1PngPath = path.join(v1Chars, 'V1NoDate.png');
            fs.writeFileSync(v1PngPath, buildMinimalPngWithChara({
                name: 'V1NoDate',
                description: 'V1 card without chat or create_date',
            }));
            const stat = fs.statSync(v1PngPath);

            addon.clearCharacterStatCache();
            const v1Scan = addon.scanCharactersShallowBatch(v1Chars, v1Chats);
            assert.strictEqual(v1Scan.count, 1);
            const [v1Card] = JSON.parse(v1Scan.jsonPayload);
            const expectedChat = `${v1Card.name} - ${humanizedDateTime(v1Card.date_added)}`;
            assert.strictEqual(
                v1Card.chat,
                expectedChat,
                `V1 card chat must match Node local humanizedDateTime(ctimeMs): got ${v1Card.chat}, expected ${expectedChat}`
            );
            assert.strictEqual(
                v1Card.create_date,
                new Date(v1Card.date_added).toISOString(),
                'create_date must match UTC toISOString(ctimeMs)'
            );
            const expectedBirthtime = Math.trunc(stat.birthtimeMs || stat.ctimeMs);
            assert(
                Math.abs(v1Card.date_added - expectedBirthtime) <= 50,
                `date_added (${v1Card.date_added}) should match file birthtimeMs (${expectedBirthtime})`
            );
        } finally {
            addon.clearCharacterStatCache();
            fs.rmSync(v1Sandbox, { recursive: true, force: true });
        }

        console.log(
            `[PASS] Test 2: ${realPngs.length} real PNGs scanned (cold=${coldScan.durationMs.toFixed(1)}ms, warm=${warmScan.durationMs.toFixed(1)}ms), 1:1 toShallow + V1 local-time parity & SHA-256 100%`
        );
    }

    // -------------------------------------------------------------------------
    // TEST 3: Read-Only `chat-tail-fast` + CWE-22 Security Audit
    // -------------------------------------------------------------------------
    {
        const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'st-p18-tail-'));
        try {
            const chatsRoot = path.join(sandbox, 'chats');
            const charChatDir = path.join(chatsRoot, 'TawaTest');
            fs.mkdirSync(charChatDir, { recursive: true });

            const chatPath = path.join(charChatDir, 'chat_heavy.jsonl');
            const line0 = {
                user_name: 'Sensei',
                character_name: 'TawaTest',
                chat_metadata: {
                    integrity: 'ok-123',
                    multiverse_hypervisor: { huge: 'X'.repeat(5 * 1024 * 1024) },
                },
            };
            const lines = [JSON.stringify(line0)];
            for (let i = 1; i < 120; i++) {
                lines.push(JSON.stringify({ name: i % 2 ? 'TawaTest' : 'Sensei', is_user: i % 2 === 0, mes: `Line ${i}` }));
            }
            fs.writeFileSync(chatPath, lines.join('\n') + '\n', 'utf8');
            const origSha = sha256File(chatPath);

            const { app, invoke } = createMockExpressRouter();
            await pluginMod.init(app);

            const tailRes = await invoke('POST', '/chat-tail-fast', {
                user: { directories: { chats: chatsRoot } },
                body: {
                    avatar_url: 'TawaTest.png',
                    file_name: 'chat_heavy',
                    keepLastMessages: 15,
                    maxLine0FieldBytes: 4194304,
                },
            });
            assert.strictEqual(tailRes.statusCode, 200);
            assert.strictEqual(tailRes.headers['x-st-rust-gear'], '2');
            assert.strictEqual(tailRes.body.mode, 'chat-tail-fast');
            assert.strictEqual(tailRes.body.totalLines, 120);
            assert.strictEqual(tailRes.body.tailStartIndex, 105);
            assert.strictEqual(tailRes.body.messages.length, 15);
            assert.strictEqual(tailRes.body.messages[0].mes, 'Line 105');
            assert.strictEqual(tailRes.body.messages[14].mes, 'Line 119');
            assert.deepStrictEqual(tailRes.body.coldRefs, {
                line0StrippedKeys: ['multiverse_hypervisor'],
                coldMessageCount: 104,
            });
            assert.strictEqual(tailRes.body.line0.chat_metadata.integrity, 'ok-123');
            assert.strictEqual(tailRes.body.line0.chat_metadata.multiverse_hypervisor, undefined);
            assert.strictEqual(sha256File(chatPath), origSha, 'chat-tail-fast MUST NOT alter .jsonl file');
            assert.strictEqual(fs.existsSync(path.join(charChatDir, 'chat_heavy.meta.json')), false, 'Zero .meta.json files allowed');

            // CWE-22 traversal & missing file tests
            for (const badBody of [
                { avatar_url: '../evil.png', file_name: 'chat_heavy' },
                { avatar_url: 'TawaTest.png', file_name: '..\\..\\secret' },
                { avatar_url: 'TawaTest.png\0.png', file_name: 'chat_heavy' },
                { avatar_url: 'TawaTest.png', file_name: 'sub/chat_heavy' },
                { avatar_url: 'NotPng.txt', file_name: 'chat_heavy' },
            ]) {
                const badRes = await invoke('POST', '/chat-tail-fast', {
                    user: { directories: { chats: chatsRoot } },
                    body: badBody,
                });
                assert.strictEqual(badRes.statusCode, 403, `Expected 403 for CWE-22 payload ${JSON.stringify(badBody)}, got ${badRes.statusCode}`);
            }

            const missingRes = await invoke('POST', '/chat-tail-fast', {
                user: { directories: { chats: chatsRoot } },
                body: { avatar_url: 'TawaTest.png', file_name: 'does_not_exist' },
            });
            assert.strictEqual(missingRes.statusCode, 404);
        } finally {
            fs.rmSync(sandbox, { recursive: true, force: true });
        }

        console.log('[PASS] Test 3: Read-Only /chat-tail-fast + 5MB Line0 strip + CWE-22 protection verified');
    }

    // -------------------------------------------------------------------------
    // TEST 4: Client Dual-Gear Auto-Detect (Gear 2, Gear 1 Timeout, Runtime Downgrade)
    // -------------------------------------------------------------------------
    {
        for (const subcase of ['gear2', 'gear1-timeout', 'gear1-downgrade']) {
            execFileSync(process.execPath, ['--expose-gc', __filename], {
                env: { ...process.env, P18_SUBTEST: subcase },
                stdio: 'inherit',
            });
        }
        console.log('[PASS] Test 4: Client Dual-Gear Auto-Detect (Gear 2 CSRF + Gear 1 timeout + runtime 500 downgrade) verified');
    }

    console.log('\n=============================================================');
    console.log('KẾT QUẢ KIỂM THỬ PHASE P18: 4/4 BÀI TEST PASS 100%!');
    console.log('=============================================================');
}

async function runClientSubtest(mode) {
    const { Worker: NodeWorker } = await import('node:worker_threads');

    const workerCode = `
        import { parentPort } from 'node:worker_threads';
        import { createVaultWorkerRuntime } from ${JSON.stringify(new URL('./vault-worker.js', import.meta.url).href)};
        const runtime = createVaultWorkerRuntime({
            opfsRootOverride: { getDirectoryHandle() { throw new Error('Zero-ROM OPFS forbidden'); } },
            idbFactoryOverride: { open() { throw new Error('Zero-ROM IDB forbidden'); } },
        });
        let queue = Promise.resolve();
        parentPort.on('message', (req) => {
            queue = queue
                .then(() => runtime.handleRpc(req))
                .then(({ response, transfers = [] }) => {
                    parentPort.postMessage(response, transfers);
                });
        });
    `;

    function createThreadedWorkerBridge() {
        const w = new NodeWorker(workerCode, { eval: true });
        const listeners = new Set();
        w.on('message', (data) => {
            for (const fn of listeners) fn({ data });
        });
        return {
            addEventListener(type, fn) {
                if (type === 'message') listeners.add(fn);
            },
            postMessage(req, transfer = []) {
                w.postMessage(req, transfer);
            },
            terminate() {
                listeners.clear();
                return w.terminate();
            },
        };
    }

    const fetchCalls = [];
    const heavyJsonData = JSON.stringify({
        spec: 'chara_card_v2',
        data: {
            name: 'FallbackCard',
            character_book: { entries: [{ keys: ['k'], content: 'L'.repeat(1200) }] },
        },
    });
    const fullCardsPayload = JSON.stringify([
        {
            name: 'FallbackCard',
            avatar: 'FallbackCard.png',
            json_data: heavyJsonData,
            data: JSON.parse(heavyJsonData).data,
        },
    ]);
    const shallowPayload = JSON.stringify([
        {
            shallow: true,
            name: 'Gear2Card',
            avatar: 'Gear2Card.png',
            chat: 'Gear2Card - 2026',
            fav: false,
            date_added: 1700000000000,
            create_date: '2026-11-27T00:00:00.000Z',
            date_last_chat: 0,
            chat_size: 0,
            data_size: 10,
            tags: [],
            data: { name: 'Gear2Card', character_version: '', creator: '', creator_notes: '', tags: [], extensions: { fav: false, world: '' } },
        },
    ]);

    const mockFetch = async (url, init = {}) => {
        fetchCalls.push({ url: String(url), method: init.method || 'GET', headers: init.headers || {} });
        if (String(url).includes('/api/plugins/st-rust-accelerator/status')) {
            if (mode === 'gear1-timeout') {
                return new Promise((resolve) => {
                    const timer = setTimeout(() => resolve(new Response('{}', { status: 200 })), 2500);
                    if (init.signal) {
                        init.signal.addEventListener('abort', () => clearTimeout(timer), { once: true });
                    }
                });
            }
            return new Response(JSON.stringify({
                status: 'ok',
                protocolVersion: 2,
                gear: 2,
                rust_ready: true,
                version: '4.0.0',
                uptime: 1.2,
                readOnlyFastEndpoints: true,
                capabilities: { charactersAllFast: true, chatTailFast: true },
            }), { status: 200, headers: { 'Content-Type': 'application/json' } });
        }

        if (String(url).includes('/api/plugins/st-rust-accelerator/characters-all-fast')) {
            if (mode === 'gear1-downgrade') {
                return new Response(JSON.stringify({ error: 'temporary' }), { status: 500 });
            }
            return new Response(shallowPayload, {
                status: 200,
                headers: { 'Content-Type': 'application/json', 'X-ST-Rust-Gear': '2', 'X-ST-Rust-Scan-Ms': '1.42' },
            });
        }

        if (String(url).includes('/api/characters/all')) {
            return new Response(fullCardsPayload, {
                status: 200,
                headers: { 'Content-Type': 'application/json' },
            });
        }
        return new Response('{}', { status: 404 });
    };

    const stContext = {
        eventSource: { on() {}, emit() {} },
        event_types: { CHAT_CHANGED: 'chat_id_changed' },
        characters: [],
        chat: [],
        chatMetadata: {},
        getRequestHeaders: () => ({ 'Content-Type': 'application/json', 'X-CSRF-Token': 'ctx-csrf-fallback' }),
    };

    const noopEl = () => ({ style: {}, classList: { add() {}, remove() {}, contains: () => false }, appendChild() {}, prepend() {}, insertBefore() {}, addEventListener() {}, querySelector: () => null, querySelectorAll: () => [], getAttribute: () => null, setAttribute() {}, children: [] });
    const chatStub = { ...noopEl(), id: 'chat', scrollTop: 0, clientHeight: 800, scrollHeight: 800 };

    global.MutationObserver = class { observe() {} disconnect() {} takeRecords() { return []; } };
    global.IntersectionObserver = class { observe() {} unobserve() {} disconnect() {} };
    global.requestAnimationFrame = () => 0;
    global.cancelAnimationFrame = () => {};
    global.Worker = class MockWorker { constructor() { return createThreadedWorkerBridge(); } };
    global.window = {
        fetch: mockFetch,
        addEventListener() {},
        setInterval: () => 0,
        clearInterval() {},
        matchMedia: () => ({ matches: false }),
        requestAnimationFrame: global.requestAnimationFrame,
    };
    global.document = {
        readyState: 'complete',
        head: noopEl(),
        body: noopEl(),
        addEventListener() {},
        getElementById: (id) => (id === 'chat' ? chatStub : null),
        querySelector: (sel) => (sel === '#chat' ? chatStub : null),
        querySelectorAll: () => [],
        createElement: noopEl,
        adoptedStyleSheets: [],
    };
    global.SillyTavern = { getContext: () => stContext };

    const tStart = performance.now();
    const indexMod = await import('./index.js');
    await indexMod.initExtension();
    await indexMod.vaultClient.ensureReady();
    const probeState = await indexMod.probeDualGearStatus();
    const probeElapsed = performance.now() - tStart;

    const res = await global.window.fetch('/api/characters/all', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': 'tok-p18-csrf' },
        body: '{}',
    });
    assert.strictEqual(res.ok, true, `[${mode}] /api/characters/all must succeed`);
    const data = await res.json();
    const dg = indexMod.getDualGearState();
    const vStats = await indexMod.vaultClient.refreshStats();

    assert.strictEqual(vStats.storageBackend, 'memory');
    assert.strictEqual(vStats.romBytesUsed, 0);

    if (mode === 'gear2') {
        assert.strictEqual(probeState.gear, 2);
        assert.strictEqual(dg.gear, 2);
        assert.strictEqual(dg.charactersAllFastHits, 1);
        assert.strictEqual(data[0].shallow, true);
        assert.strictEqual(data[0].avatar, 'Gear2Card.png');
        const fastCall = fetchCalls.find((c) => c.url.includes('/characters-all-fast'));
        assert(fastCall, 'Must route /api/characters/all to /characters-all-fast');
        assert.strictEqual(fastCall.headers['X-CSRF-Token'], 'tok-p18-csrf', 'Must forward X-CSRF-Token');
    } else if (mode === 'gear1-timeout') {
        assert.strictEqual(dg.gear, 1);
        assert.strictEqual(dg.fallbackReason, 'timeout');
        assert(probeElapsed < 1400, `Timeout probe took too long: ${probeElapsed.toFixed(1)}ms`);
        assert.strictEqual(data[0].json_data, '', 'Gear 1 fallback must scrub json_data via WASM Worker');
        assert.strictEqual(data[0].data.character_book, '__ST_RUST_STRIPPED__');
    } else if (mode === 'gear1-downgrade') {
        assert.strictEqual(dg.gear, 1);
        assert.strictEqual(dg.charactersAllFastFallbacks, 1);
        assert.strictEqual(data[0].json_data, '', 'Runtime 500 downgrade must fall back to Gear 1 WASM Scrubber');
    }

    await indexMod.vaultClient.shutdown();
    console.log(`  [SUBTEST PASS] mode=${mode} | gear=${dg.gear} | rom=${vStats.romBytesUsed}B`);
}

const subtest = process.env.P18_SUBTEST;
const runner = subtest ? () => runClientSubtest(subtest) : runMainTests;
runner().catch((err) => {
    console.error('\n❌ TEST P18 FAILED:', err);
    process.exit(1);
});
