/**
 * Phase P16 Verification Suite (`test_p16_g0_zero_rom.js`):
 * Gate G0 v4 Acceptance Tests:
 *   1. Frozen `docs/G0_V4_CONTRACT.md` completeness (4 pillars & invariants)
 *   2. Zero-ROM default (`storagePreference = 'memory'`, `codecPreference = 'lz4'`, 32 MiB cap, 0 OPFS/IDB calls, 0 B ROM)
 *   3. Worker In-Memory LZ4 Ring Arena cap eviction + server `/api/characters/get` recovery & Fail-Closed 403
 *   4. Single WASM Instance (zero Main-Thread `initWasm()` in `index.js`, pure-JS `protectActiveChatTail` CoW dedup)
 *   5. `RehydrationGuard.characterCache <= 8 MiB` enforcement (LRU + oversized card + `applyMergeAttributes`) & Fail-Closed SHA-256
 *   6. `D:\ST\SillyTavern` core cleanliness & explicit opt-in OPFS compatibility
 */

import assert from 'node:assert';
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

function sha256(input) {
    return crypto.createHash('sha256').update(input).digest('hex');
}

function createReadableJsonResponse(text, chunkSize = 16384) {
    const bytes = Buffer.from(text, 'utf8');
    let offset = 0;
    const stream = new ReadableStream({
        pull(controller) {
            if (offset >= bytes.length) {
                controller.close();
                return;
            }
            const end = Math.min(offset + chunkSize, bytes.length);
            controller.enqueue(new Uint8Array(bytes.subarray(offset, end)));
            offset = end;
        },
    });
    return new Response(stream, {
        status: 200,
        headers: {
            'Content-Type': 'application/json',
            'Content-Length': String(bytes.length),
        },
    });
}

function createMockWorkerBridge(runtime) {
    const listeners = new Set();
    let terminated = false;
    let queue = Promise.resolve();

    return {
        addEventListener(type, fn) {
            if (type === 'message') listeners.add(fn);
        },
        postMessage(req, transfer = []) {
            if (terminated) return;
            const clonedReq = structuredClone(req, { transfer });
            queue = queue
                .then(() => runtime.handleRpc(clonedReq))
                .then(({ response, transfers = [] }) => {
                    if (terminated) return;
                    const clonedRes = structuredClone(response, { transfer: transfers });
                    for (const fn of listeners) {
                        fn({ data: clonedRes });
                    }
                });
        },
        terminate() {
            terminated = true;
            listeners.clear();
        },
    };
}

function createSpyOpfsAndIdb() {
    let opfsTouches = 0;
    let idbTouches = 0;

    const spyOpfsRoot = {
        getDirectoryHandle() {
            opfsTouches++;
            throw new Error('Zero-ROM violation: OPFS getDirectoryHandle() must NOT be called in default memory mode');
        },
    };

    const spyIdbFactory = {
        open() {
            idbTouches++;
            throw new Error('Zero-ROM violation: indexedDB.open() must NOT be called in default memory mode');
        },
    };

    return {
        spyOpfsRoot,
        spyIdbFactory,
        getCounts: () => ({ opfsTouches, idbTouches }),
    };
}

async function runTests() {
    console.log('=== PHASE P16 (GATE G0 v4): ZERO-ROM, SINGLE-WASM & 8 MiB CACHE VERIFICATION ===\n');

    const { createVaultWorkerRuntime, MEMORY_BACKEND_MAX_COMPRESSED_BYTES } = await import('./vault-worker.js');
    const { VaultClient } = await import('./vault-client.js');
    const { RehydrationGuard, DEFAULT_MAX_CACHE_BYTES } = await import('./rehydration-guard.js');

    // -------------------------------------------------------------------------
    // TEST 1: Frozen `docs/G0_V4_CONTRACT.md` Completeness
    // -------------------------------------------------------------------------
    {
        const contractPath = path.join(__dirname, 'docs', 'G0_V4_CONTRACT.md');
        assert(fs.existsSync(contractPath), 'docs/G0_V4_CONTRACT.md must exist');
        const contractSrc = fs.readFileSync(contractPath, 'utf8');
        for (const required of [
            'G0_V4_PROTOCOL_VERSION = 2',
            "ZERO_ROM_DEFAULT_STORAGE = 'memory'",
            'WORKER_ARENA_MAX_BYTES = 32 * 1024 * 1024',
            'REHYDRATION_MAX_CACHE_BYTES = 8 * 1024 * 1024',
            '/api/plugins/st-rust-accelerator/characters-all-fast',
            '/api/plugins/st-rust-accelerator/chat-tail-fast',
            'toShallow',
            'UnifiedChatObserver',
            'DoubleBufferedAutoWake',
            'WORLDINFO_ENTRIES_LOADED',
        ]) {
            assert(contractSrc.includes(required), `docs/G0_V4_CONTRACT.md missing required contract token: ${required}`);
        }
        console.log('[PASS] Test 1: docs/G0_V4_CONTRACT.md locked with all 4 v4 pillars');
    }

    // -------------------------------------------------------------------------
    // TEST 2: Zero-ROM Default (0 OPFS/IDB Touches, 32 MiB Cap, LZ4 Default)
    // -------------------------------------------------------------------------
    {
        assert.strictEqual(MEMORY_BACKEND_MAX_COMPRESSED_BYTES, 32 * 1024 * 1024, 'Worker Memory Arena cap must be 32 MiB');
        const spy = createSpyOpfsAndIdb();
        const runtime = createVaultWorkerRuntime({
            opfsRootOverride: spy.spyOpfsRoot,
            idbFactoryOverride: spy.spyIdbFactory,
        });
        // Construct VaultClient with NO storagePreference / codecPreference options
        const client = new VaultClient({
            workerFactory: () => createMockWorkerBridge(runtime),
        });

        assert.strictEqual(client.storagePreference, 'memory', 'Default storagePreference must be memory');
        assert.strictEqual(client.codecPreference, 'lz4', 'Default codecPreference must be lz4');
        assert.strictEqual(client.arenaMaxBytes, 32 * 1024 * 1024, 'Default arenaMaxBytes must be 32 MiB');

        const ready = await client.ensureReady();
        assert.strictEqual(ready, true, 'Default Zero-ROM Worker must boot cleanly');

        const stats = await client.refreshStats();
        assert.strictEqual(stats.storageBackend, 'memory');
        assert.strictEqual(stats.codecPreference, 'lz4');
        assert.strictEqual(stats.zeroRomMode, true);
        assert.strictEqual(stats.romBytesUsed, 0);
        assert.strictEqual(stats.arenaMaxBytes, 32 * 1024 * 1024);
        assert.strictEqual(stats.opfsMaxCompressedBytes, 32 * 1024 * 1024);
        assert.strictEqual(stats.hasSharedArrayBuffer, false);
        assert(stats.linearMemoryBytes <= 8 * 1024 * 1024, `Worker WASM linear mem must stay <= 8 MiB: ${stats.linearMemoryBytes}`);
        assert.deepStrictEqual(spy.getCounts(), { opfsTouches: 0, idbTouches: 0 }, 'Zero-ROM default must NEVER touch OPFS or IndexedDB');

        // Stream CHAR_LIST + CHAT_LOAD in Zero-ROM LZ4 mode & verify lossless SHA-256 round-trip
        const cardJson = JSON.stringify({
            spec: 'chara_card_v2',
            data: {
                name: 'ZeroRomCard',
                character_book: { entries: [{ keys: ['Archon'], content: 'Lore '.repeat(250) }] },
                extensions: { tavern_helper: { scripts: [{ id: 'hud', content: 'console.log(1);'.repeat(80) }] } },
            },
        });
        const charsPayload = JSON.stringify([{ name: 'ZeroRomCard', avatar: 'ZeroRomCard.png', json_data: cardJson, data: JSON.parse(cardJson).data }]);
        const charResp = await client.streamResponse(
            createReadableJsonResponse(charsPayload, 512),
            { mode: 'CHAR_LIST', scrubFlags: 1 | 2 | 256, coldThresholdBytes: 512 }
        );
        const strippedChars = await charResp.json();
        assert.strictEqual(strippedChars[0].json_data, '');
        assert.strictEqual(strippedChars[0].data.character_book, '__ST_RUST_STRIPPED__');

        const hydChar = await client.hydrateCharacter('ZeroRomCard.png', ['json_data']);
        assert.strictEqual(sha256(hydChar.jsonData), sha256(cardJson), 'Zero-ROM character hydration SHA-256 mismatch');

        const chatOrig = [
            { user_name: 'Sensei', chat_metadata: { multiverse_hypervisor: { state: 'M'.repeat(16384), epoch: 4 } } },
            {
                name: 'ZeroRomCard',
                mes: 'Old message',
                variables: { hp: 100, inventory: 'Sword '.repeat(1200) },
                swipes: ['S'.repeat(6000)],
                extra: { world_backstage_v1: { state: 'W'.repeat(8000) } },
            },
            { name: 'ZeroRomCard', mes: 'Recent message', variables: { hp: 99, inventory: 'Shield '.repeat(1200) } },
        ];
        const guard = new RehydrationGuard({ vaultClient: client });
        const chatResp = await client.streamResponse(
            createReadableJsonResponse(JSON.stringify(chatOrig), 512),
            { mode: 'CHAT_LOAD', coldThresholdBytes: 4096, keepLastMessages: 1, expectedTotalMessages: 0, chatKey: 'ZeroRom::c1' },
            () => guard.markStrippedChat('ZeroRom::c1')
        );
        const scrubbedChat = await chatResp.json();
        assert(scrubbedChat[0].chat_metadata.multiverse_hypervisor.__st_rust_vault_ref);
        assert(scrubbedChat[1].extra.world_backstage_v1.__st_rust_vault_ref, 'D37: allowlisted extra.world_backstage_v1 must cold-scrub');
        assert.strictEqual(scrubbedChat[1].variables.__st_rust_vault_ref, undefined, 'D37: old msg variables must NEVER scrub');
        assert.strictEqual(scrubbedChat[1].variables.hp, 100);
        assert.strictEqual(scrubbedChat[1].swipes[0], 'S'.repeat(6000), 'D37: old msg swipes must NEVER scrub');
        assert.strictEqual(scrubbedChat[2].variables.__st_rust_vault_ref, undefined, 'Tail message must stay hydrated');

        const saveInit = {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ ch_name: 'ZeroRomCard', file_name: 'c1', chat: scrubbedChat }),
        };
        const saveRes = await guard.guardChatSaveInit(saveInit);
        assert.strictEqual(saveRes.modified, true);
        const savedChatObj = JSON.parse(new TextDecoder().decode(saveInit.body));
        assert.strictEqual(sha256(JSON.stringify(savedChatObj.chat)), sha256(JSON.stringify(chatOrig)), 'Zero-ROM chat save SHA-256 mismatch');

        const postStats = await client.refreshStats();
        assert.strictEqual(postStats.romBytesUsed, 0);
        assert.deepStrictEqual(spy.getCounts(), { opfsTouches: 0, idbTouches: 0 });
        await client.shutdown();
        console.log('[PASS] Test 2: Zero-ROM default (0 OPFS/IDB calls, 0 B ROM, LZ4, 32 MiB cap, SHA-256 100%)');
    }

    // -------------------------------------------------------------------------
    // TEST 3: Ring Arena Hard Cap Eviction + Server Fallback + Fail-Closed 403
    // -------------------------------------------------------------------------
    {
        const capBytes = 128 * 1024;
        const runtime = createVaultWorkerRuntime({ arenaMaxBytes: capBytes });
        const client = new VaultClient({
            workerFactory: () => createMockWorkerBridge(runtime),
            storagePreference: 'memory',
            arenaMaxBytes: capBytes,
        });
        await client.ensureReady();

        const serverCards = new Map();
        const cardObjs = [];
        for (let i = 0; i < 6; i++) {
            // Random uncompressible base64 so compressed size per card ~ 65 KiB -> 6 cards > 128 KiB cap
            const rnd = crypto.randomBytes(48 * 1024).toString('base64');
            const jsonData = JSON.stringify({ spec: 'chara_card_v2', data: { name: `Ring_${i}`, bio: rnd } });
            const av = `Ring_${i}.png`;
            serverCards.set(av, { name: `Ring_${i}`, avatar: av, json_data: jsonData });
            cardObjs.push({ name: `Ring_${i}`, avatar: av, json_data: jsonData, data: { name: `Ring_${i}` } });
        }

        const resp = await client.streamResponse(
            createReadableJsonResponse(JSON.stringify(cardObjs), 8192),
            { mode: 'CHAR_LIST', scrubFlags: 1 | 2 | 256, coldThresholdBytes: 512 }
        );
        await resp.text();

        const stats = await client.refreshStats();
        assert.strictEqual(stats.storageBackend, 'memory');
        assert.strictEqual(stats.romBytesUsed, 0);
        assert(stats.lruEvictions >= 1, `Expected ring eviction >= 1, got ${stats.lruEvictions}`);
        assert(stats.totalCompressedBytes <= capBytes, `Compressed bytes ${stats.totalCompressedBytes} exceeded Ring Arena cap ${capBytes}`);

        // Ring_0 (oldest) was evicted from Worker Arena -> RehydrationGuard must recover via /api/characters/get with CSRF!
        const evictedHyd = await client.hydrateCharacter('Ring_0.png', ['json_data']);
        assert.strictEqual(evictedHyd.found, true ? false : false); // Ring_0 should be evicted
        let serverGets = 0;
        let force403 = false;
        const guard = new RehydrationGuard({
            vaultClient: client,
            maxCacheBytes: 1024,
            getRequestHeaders: () => ({ 'X-CSRF-Token': 'csrf-ring' }),
            getOriginalFetch: () => async (url, opts) => {
                if (url === '/api/characters/get') {
                    if (force403) return new Response('Forbidden', { status: 403 });
                    serverGets++;
                    const body = JSON.parse(opts.body);
                    return new Response(JSON.stringify(serverCards.get(body.avatar_url)), { status: 200 });
                }
                return new Response('{}', { status: 404 });
            },
        });
        guard.registerKnownStrippedAvatars(cardObjs.map((c) => c.avatar), true);

        const fdOk = new FormData();
        fdOk.set('avatar_url', 'Ring_0.png');
        fdOk.set('json_data', '');
        const editOk = await guard.guardCharacterEditInit({ method: 'POST', body: fdOk });
        assert.strictEqual(editOk.modified, true);
        assert.strictEqual(serverGets, 1, 'Evicted Ring Arena card must recover via /api/characters/get');
        assert.strictEqual(sha256(fdOk.get('json_data')), sha256(serverCards.get('Ring_0.png').json_data));

        // Fail-Closed when server 403 and card evicted from LRU + Worker
        guard.invalidateCharacter('Ring_0.png', { keepKnownFlag: true, keepWorker: true });
        force403 = true;
        const fdFail = new FormData();
        fdFail.set('avatar_url', 'Ring_0.png');
        fdFail.set('json_data', '');
        await assert.rejects(
            () => guard.guardCharacterEditInit({ method: 'POST', body: fdFail }),
            /Fail-closed data-loss protection/i,
            'Must fail-closed when Ring Arena evicted card cannot be recovered from server'
        );

        await client.shutdown();
        console.log(`[PASS] Test 3: Ring Arena cap (${stats.totalCompressedBytes}/${capBytes} B, evictions=${stats.lruEvictions}), server recovery & fail-closed 403`);
    }

    // -------------------------------------------------------------------------
    // TEST 4: Single WASM Instance (Zero Main-Thread initWasm in index.js)
    // -------------------------------------------------------------------------
    {
        const indexSrc = fs.readFileSync(path.join(__dirname, 'index.js'), 'utf8');
        assert(!indexSrc.includes('wasm-bridge.js'), 'index.js MUST NOT import wasm-bridge.js on Main Thread');
        assert(!/\binitWasm\s*\(/.test(indexSrc), 'index.js MUST NOT call initWasm() on Main Thread');

        execFileSync(process.execPath, ['--expose-gc', __filename], {
            env: { ...process.env, P16_SUBTEST: 'single-wasm-main' },
            stdio: 'inherit',
        });
        console.log('[PASS] Test 4: Single WASM instance verified (0 Main-Thread WASM load + pure-JS chat tail CoW dedup)');
    }

    // -------------------------------------------------------------------------
    // TEST 5: RehydrationGuard.characterCache <= 8 MiB Cap & Fail-Closed Parity
    // -------------------------------------------------------------------------
    {
        assert.strictEqual(DEFAULT_MAX_CACHE_BYTES, 8 * 1024 * 1024, 'DEFAULT_MAX_CACHE_BYTES must be 8 MiB');
        const guard = new RehydrationGuard();
        assert.strictEqual(guard.maxCacheBytes, 8 * 1024 * 1024);

        // Capture 5 cards of 2.5 MiB each (total 12.5 MiB) -> cache MUST stay <= 8 MiB
        for (let i = 0; i < 5; i++) {
            const payload = JSON.stringify({
                spec: 'chara_card_v2',
                data: { name: `Cache_${i}`, bio: 'X'.repeat(Math.floor(2.5 * 1024 * 1024)) },
            });
            guard.captureCharacter({ avatar: `Cache_${i}.png`, name: `Cache_${i}`, json_data: payload });
            assert(
                guard.currentCacheBytes <= 8 * 1024 * 1024,
                `characterCache exceeded 8 MiB after Cache_${i}: ${guard.currentCacheBytes}`
            );
            assert(guard.knownStrippedAvatars.has(`Cache_${i}.png`), 'Evicted card must remain in knownStrippedAvatars');
        }
        assert.strictEqual(guard.getCachedCharacterJson('Cache_0.png'), null, 'Oldest card must be evicted from 8 MiB LRU');
        assert(guard.getCachedCharacterJson('Cache_4.png') !== null, 'Newest card must stay in 8 MiB LRU');

        // Capture oversized 9 MiB card -> must NOT exceed 8 MiB cache
        const hugePayload = JSON.stringify({ spec: 'chara_card_v2', data: { name: 'Huge_9M', bio: 'Y'.repeat(9 * 1024 * 1024) } });
        guard.captureCharacter({ avatar: 'Huge_9M.png', name: 'Huge_9M', json_data: hugePayload });
        assert(guard.currentCacheBytes <= 8 * 1024 * 1024, 'Oversized card must not bloat characterCache beyond 8 MiB');
        assert.strictEqual(guard.getCachedCharacterJson('Huge_9M.png'), null);
        assert(guard.knownStrippedAvatars.has('Huge_9M.png'), 'Oversized card must stay Fail-Closed protected');

        // applyMergeAttributes growing a cached card must still respect 8 MiB cap
        const nearCapCard = JSON.stringify({ spec: 'chara_card_v2', data: { name: 'Grower', bio: 'Z'.repeat(2 * 1024 * 1024) } });
        guard.captureCharacter({ avatar: 'Grower.png', name: 'Grower', json_data: nearCapCard });
        guard.applyMergeAttributes('Grower.png', { data: { extra_pad: 'P'.repeat(4 * 1024 * 1024) } }, null);
        assert(
            guard.currentCacheBytes <= 8 * 1024 * 1024,
            `applyMergeAttributes pushed characterCache over 8 MiB: ${guard.currentCacheBytes}`
        );
        console.log(`[PASS] Test 5: RehydrationGuard.characterCache strictly bounded <= 8 MiB (current=${guard.currentCacheBytes} B)`);
    }

    // -------------------------------------------------------------------------
    // TEST 6: D:\ST\SillyTavern Cleanliness & Opt-In OPFS Compatibility
    // -------------------------------------------------------------------------
    {
        const stDiff = execFileSync('git', ['-C', 'D:/ST/SillyTavern', 'status', '--short'], { encoding: 'utf8' }).trim();
        assert.strictEqual(stDiff, '', `D:\\ST\\SillyTavern must remain untouched! Found: ${stDiff}`);

        // Explicit opt-in storagePreference: 'opfs' must still route to OPFS when requested
        let touched = 0;
        const optInRuntime = createVaultWorkerRuntime({
            opfsRootOverride: {
                async getDirectoryHandle(name) {
                    touched++;
                    const dir = {
                        async getDirectoryHandle() { return dir; },
                        async getFileHandle() {
                            return {
                                async createSyncAccessHandle() {
                                    return { getSize: () => 0, truncate() {}, read() { return 0; }, write: (b) => b.byteLength, flush() {}, close() {} };
                                },
                            };
                        },
                        async removeEntry() {},
                    };
                    return dir;
                },
            },
        });
        const optClient = new VaultClient({
            workerFactory: () => createMockWorkerBridge(optInRuntime),
            storagePreference: 'opfs',
        });
        assert.strictEqual(await optClient.ensureReady(), true);
        assert.strictEqual(optClient.getStats().storageBackend, 'opfs-sync');
        assert(touched > 0, 'Explicit opt-in storagePreference: opfs must still activate OPFS');
        await optClient.shutdown();

        console.log('[PASS] Test 6: D:\\ST\\SillyTavern clean + explicit opt-in storagePreference compatibility preserved');
    }

    console.log('\n=============================================================');
    console.log('KẾT QUẢ KIỂM THỬ PHASE P16 (G0 v4): 6/6 BÀI TEST PASS 100%!');
    console.log('=============================================================');
}

async function runSingleWasmSubtest() {
    const { Worker: NodeWorker } = await import('node:worker_threads');
    const wasmBridge = await import('./wasm-bridge.js');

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

    const stContext = {
        eventSource: { on() {}, emit() {} },
        event_types: { CHAT_CHANGED: 'chat_id_changed' },
        characters: [],
        chat: [
            { name: 'A', mes: '1', variables: { hp: 100, blob: 'V'.repeat(200) } },
            { name: 'B', mes: '2', variables: { hp: 100, blob: 'V'.repeat(200) } },
        ],
        chatMetadata: {},
        getRequestHeaders: () => ({ 'Content-Type': 'application/json' }),
    };

    const noopEl = () => ({ style: {}, classList: { add() {}, remove() {}, contains: () => false }, appendChild() {}, prepend() {}, insertBefore() {}, addEventListener() {}, querySelector: () => null, querySelectorAll: () => [], getAttribute: () => null, setAttribute() {}, children: [] });
    const chatStub = { ...noopEl(), id: 'chat', scrollTop: 0, clientHeight: 800, scrollHeight: 800 };

    global.MutationObserver = class { observe() {} disconnect() {} takeRecords() { return []; } };
    global.IntersectionObserver = class { observe() {} unobserve() {} disconnect() {} };
    global.requestAnimationFrame = () => 0;
    global.cancelAnimationFrame = () => {};
    global.Worker = class MockZeroRomWorker {
        constructor() {
            return createThreadedWorkerBridge();
        }
    };
    global.window = {
        fetch: async () => new Response('[]', { status: 200, headers: { 'Content-Type': 'application/json' } }),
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

    const indexMod = await import('./index.js');
    await indexMod.initExtension();
    await indexMod.vaultClient.ensureReady();

    // Critical check: Main Thread wasm-bridge.js MUST NOT be initialized (Worker runs in isolated thread)!
    assert.strictEqual(wasmBridge.isWasmReady(), false, 'Main-Thread wasm-bridge MUST remain uninitialized (0 duplicate WASM)');
    assert.strictEqual(global.window.__ST_RUST_ACCELERATOR.getStats().mainThreadWasmLoaded, false);
    assert.strictEqual(global.window.__ST_RUST_ACCELERATOR.isReady(), true, 'Worker WASM must be ready');
    assert.strictEqual(indexMod.vaultClient.getStats().storageBackend, 'memory');
    assert.strictEqual(indexMod.vaultClient.getStats().romBytesUsed, 0);

    // Verify pure-JS protectActiveChatTail CoW deduplication without Main-Thread WASM
    const chatChangedEv = indexMod.ProxyVariableGuard.deduplicateAndProtectMessages(
        stContext.chat,
        (s) => {
            let h = 0x811c9dc5;
            for (let i = 0; i < s.length; i++) {
                h ^= s.charCodeAt(i);
                h = Math.imul(h, 0x01000193) >>> 0;
            }
            return h.toString(16);
        }
    );
    assert.strictEqual(chatChangedEv.dedupHits, 1, 'Identical message variables must deduplicate with pure-JS hash');
    stContext.chat[0].variables.hp = 50;
    assert.strictEqual(stContext.chat[1].variables.hp, 100, 'CoW proxy must isolate writes across messages');

    await indexMod.vaultClient.shutdown();
}

const subtest = process.env.P16_SUBTEST;
const runner = subtest === 'single-wasm-main' ? runSingleWasmSubtest : runTests;
runner().catch((err) => {
    console.error('\n❌ TEST P16 FAILED:', err);
    process.exit(1);
});
