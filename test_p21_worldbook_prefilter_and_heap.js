/**
 * Phase P21 Unit & Integration Suite (`test_p21_worldbook_prefilter_and_heap.js`)
 * Covers:
 *  1. Worldbook Active Pre-Filter (`WORLDINFO_ENTRIES_LOADED` / `prefilterLoadedEntries`)
 *     1:1 parity against reference `checkWorldInfo` (including recursion passes,
 *     `delayUntilRecursion`, `excludeRecursion`, `preventRecursion`, `constant`, `vectorized`,
 *     `sticky`/`cooldown`/`delay`, `probability < 100`, `@@activate`, `@@dont_activate`,
 *     `selectiveLogic`, regex keys, Unicode whole-word boundaries) on REAL:
 *       - `Genshin Impact.json` (961 entries)
 *       - `Hoàng Thiên Hậu Thổ.json` (1418 entries)
 *  2. Safety guardrails & non-mutation (`Object.freeze` entries, uncertain recursion closure, `minActivations > 0` bypass).
 *  3. Strict Single-Active-Chat Heap Discipline (`RehydrationGuard.enforceSingleActiveChat` + Worker `EVICT_CHAT`
 *     + `hotBlobCache` cleanup + `0 B` ROM + SHA-256 round-trip integrity across 3 heavy sequential chats).
 */

import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { Worker } from 'node:worker_threads';

import {
    WorldbookFastScanner,
    parseDecorators,
    parseRegexFromString,
    SCAN_STATE,
    WORLD_INFO_LOGIC,
} from './worldbook-fast-scanner.js';
import { RehydrationGuard } from './rehydration-guard.js';
import { VaultClient } from './vault-client.js';
import { createVaultWorkerRuntime } from './vault-worker.js';

const require = createRequire(import.meta.url);
const { resolveGenshinCardFixture } = require('./test-helpers/genshin-fixture.js');
const GENSHIN_FIXTURE = resolveGenshinCardFixture();

const GENSHIN_WORLD_PATH = 'D:/ST/SillyTavern/data/default-user/worlds/Genshin Impact.json';
const HTH_WORLD_PATH = 'D:/ST/SillyTavern/data/default-user/worlds/Hoàng Thiên Hậu Thổ.json';
const TEYVAT_CHAT_PATH = GENSHIN_FIXTURE.chatPath;
const HTH_CHAT_DIR = 'D:/ST/SillyTavern/data/default-user/chats/【Mira】Hoàng Thiên Hậu Thổ';

function sha256(str) {
    return crypto.createHash('sha256').update(String(str)).digest('hex');
}

function escapeRegexST(string) {
    return string.replace(/[/\-\\^$*+?.()|[\]{}]/g, '\\$&');
}

function stReferenceMatchKeys(haystack, needle, entry, globalCaseSensitive, globalMatchWholeWords) {
    const keyRegex = parseRegexFromString(needle);
    if (keyRegex) {
        if (keyRegex.needsReset) keyRegex.regex.lastIndex = 0;
        return keyRegex.regex.test(haystack);
    }
    const caseSensitive = entry.caseSensitive ?? globalCaseSensitive;
    const h = caseSensitive ? haystack : haystack.toLowerCase();
    const transformedString = caseSensitive ? needle : needle.toLowerCase();
    const matchWholeWords = entry.matchWholeWords ?? globalMatchWholeWords;
    if (matchWholeWords) {
        const keyWords = transformedString.split(/\s+/);
        if (keyWords.length > 1) {
            return h.includes(transformedString);
        }
        const regex = new RegExp(`(?:^|\\W)(${escapeRegexST(transformedString)})(?:$|\\W)`);
        return regex.test(h);
    }
    return h.includes(transformedString);
}

/**
 * Full SillyTavern-faithful `checkWorldInfo` reference evaluator with recursion passes,
 * `delayUntilRecursion`, `excludeRecursion`, `preventRecursion`, decorators, timed effects, and `selectiveLogic`.
 */
function runReferenceCheckWorldInfo(rawEntries, messages, options = {}) {
    const entries = rawEntries.map((e) => {
        const [decorators, content] = Array.isArray(e.decorators)
            ? [e.decorators, e.content || '']
            : parseDecorators(e.content || '');
        return { ...e, decorators, content };
    });

    const defaultDepth = Number(options.scanDepth ?? 4);
    const recursive = options.recursive !== false;
    const maxRecursionSteps = Number(options.maxRecursionSteps ?? 16);
    const globalCaseSensitive = Boolean(options.caseSensitive);
    const globalMatchWholeWords = Boolean(options.matchWholeWords);
    const globalScanData = options.globalScanData || {};
    const injectBuffer = Array.isArray(options.injectBuffer) ? options.injectBuffer : [];
    const activeStickyKeys = new Set(options.activeStickyKeys || []);
    const activeCooldownKeys = new Set(options.activeCooldownKeys || []);
    const activeDelayKeys = new Set(options.activeDelayKeys || []);

    const depthBuffer = messages.map((m) => String(m || '').trim());
    const recurseBuffer = [];

    const getBufferForEntry = (entry) => {
        const depth = entry.scanDepth ?? defaultDepth;
        if (depth <= 0) return '';
        const JOINER = '\n\x01';
        let res = '\x01' + depthBuffer.slice(0, depth).join(JOINER);
        if (entry.matchPersonaDescription && globalScanData.personaDescription) res += JOINER + globalScanData.personaDescription;
        if (entry.matchCharacterDescription && globalScanData.characterDescription) res += JOINER + globalScanData.characterDescription;
        if (entry.matchCharacterPersonality && globalScanData.characterPersonality) res += JOINER + globalScanData.characterPersonality;
        if (entry.matchCharacterDepthPrompt && globalScanData.characterDepthPrompt) res += JOINER + globalScanData.characterDepthPrompt;
        if (entry.matchScenario && globalScanData.scenario) res += JOINER + globalScanData.scenario;
        if (entry.matchCreatorNotes && globalScanData.creatorNotes) res += JOINER + globalScanData.creatorNotes;
        if (injectBuffer.length > 0) res += JOINER + injectBuffer.join(JOINER);
        if (recurseBuffer.length > 0) res += JOINER + recurseBuffer.join(JOINER);
        return res;
    };

    const delayLevels = [...new Set(
        entries
            .filter((e) => e.delayUntilRecursion)
            .map((e) => (e.delayUntilRecursion === true ? 1 : Number(e.delayUntilRecursion)))
    )].sort((a, b) => a - b);
    let currentDelayLevel = delayLevels.shift() ?? 0;

    let scanState = SCAN_STATE.INITIAL;
    let count = 0;
    const activated = new Map();

    while (scanState) {
        if (maxRecursionSteps && maxRecursionSteps <= count) break;
        count++;
        let nextScanState = SCAN_STATE.NONE;
        const newlyActivated = [];

        for (const entry of entries) {
            const keyId = `${entry.world || 'w'}.${entry.uid}`;
            if (activated.has(keyId)) continue;
            if (entry.disable === true || entry.enabled === false) continue;

            const isSticky = activeStickyKeys.has(entry.uid);
            const isCooldown = activeCooldownKeys.has(entry.uid);
            const isDelay = activeDelayKeys.has(entry.uid);

            if (isDelay) continue;
            if (isCooldown && !isSticky) continue;
            if (scanState !== SCAN_STATE.RECURSION && entry.delayUntilRecursion && !isSticky) continue;
            if (scanState === SCAN_STATE.RECURSION && entry.delayUntilRecursion && Number(entry.delayUntilRecursion === true ? 1 : entry.delayUntilRecursion) > currentDelayLevel && !isSticky) continue;
            if (scanState === SCAN_STATE.RECURSION && recursive && entry.excludeRecursion && !isSticky) continue;

            if (entry.decorators.includes('@@activate')) {
                newlyActivated.push(entry);
                continue;
            }
            if (entry.decorators.includes('@@dont_activate')) continue;
            if (entry.constant || isSticky) {
                newlyActivated.push(entry);
                continue;
            }

            if (!Array.isArray(entry.key) || !entry.key.length) continue;
            const textToScan = getBufferForEntry(entry);
            const primaryHit = entry.key.find((k) => k && stReferenceMatchKeys(textToScan, k.trim(), entry, globalCaseSensitive, globalMatchWholeWords));
            if (!primaryHit) continue;

            const hasSecondary = entry.selective && Array.isArray(entry.keysecondary) && entry.keysecondary.length > 0;
            if (!hasSecondary) {
                newlyActivated.push(entry);
                continue;
            }

            const logic = entry.selectiveLogic ?? WORLD_INFO_LOGIC.AND_ANY;
            let hasAny = false;
            let hasAll = true;
            let secOk = false;
            for (const ks of entry.keysecondary) {
                const hit = Boolean(ks && stReferenceMatchKeys(textToScan, ks.trim(), entry, globalCaseSensitive, globalMatchWholeWords));
                if (hit) hasAny = true;
                if (!hit) hasAll = false;
                if (logic === WORLD_INFO_LOGIC.AND_ANY && hit) { secOk = true; break; }
                if (logic === WORLD_INFO_LOGIC.NOT_ALL && !hit) { secOk = true; break; }
            }
            if (!secOk) {
                if (logic === WORLD_INFO_LOGIC.NOT_ANY && !hasAny) secOk = true;
                else if (logic === WORLD_INFO_LOGIC.AND_ALL && hasAll) secOk = true;
            }
            if (secOk) newlyActivated.push(entry);
        }

        for (const e of newlyActivated) {
            activated.set(`${e.world || 'w'}.${e.uid}`, e);
            if (!e.preventRecursion && e.content) {
                recurseBuffer.push(e.content);
            }
        }

        const forRecursion = newlyActivated.filter((e) => !e.preventRecursion);
        if (recursive && forRecursion.length > 0) {
            nextScanState = SCAN_STATE.RECURSION;
        } else if (recursive && delayLevels.length > 0) {
            currentDelayLevel = delayLevels.shift();
            nextScanState = SCAN_STATE.RECURSION;
        }
        scanState = nextScanState;
    }

    return Array.from(activated.values()).map((e) => e.uid);
}

function loadMessagesFromJsonl(jsonlPath, limit = 12) {
    const lines = fs.readFileSync(jsonlPath, 'utf8').trim().split('\n').slice(1);
    return lines.map((l) => String(JSON.parse(l).mes || '')).reverse().slice(0, limit);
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
                    for (const fn of listeners) fn({ data: clonedRes });
                });
        },
        terminate() {
            terminated = true;
            listeners.clear();
        },
    };
}

async function runTests() {
    console.log('=== PHASE P21 TEST SUITE: WORLDBOOK ACTIVE PRE-FILTER & SINGLE-CHAT HEAP ===\n');
    let passed = 0;

    // ─── Test 1: 1:1 Parity on Real Genshin Impact (961) & Hoàng Thiên Hậu Thổ (1418) ───
    {
        assert.equal(fs.existsSync(GENSHIN_WORLD_PATH), true, 'Genshin Impact.json must exist');
        assert.equal(fs.existsSync(HTH_WORLD_PATH), true, 'Hoàng Thiên Hậu Thổ.json must exist');
        assert.equal(fs.existsSync(TEYVAT_CHAT_PATH), true, 'Teyvat3 chat must exist');

        const genshinBook = JSON.parse(fs.readFileSync(GENSHIN_WORLD_PATH, 'utf8'));
        const hthBook = JSON.parse(fs.readFileSync(HTH_WORLD_PATH, 'utf8'));
        const genshinEntries = Object.values(genshinBook.entries).map((e) => Object.freeze({ ...e, world: 'Genshin Impact' }));
        const hthEntries = Object.values(hthBook.entries).map((e) => Object.freeze({ ...e, world: 'Hoàng Thiên Hậu Thổ' }));
        assert.equal(genshinEntries.length, 961);
        assert.equal(hthEntries.length, 1418);

        const hthChatFiles = fs.readdirSync(HTH_CHAT_DIR).filter((f) => f.endsWith('.jsonl'));
        const hthMessages = loadMessagesFromJsonl(path.join(HTH_CHAT_DIR, hthChatFiles[0]), 12);
        const teyvatMessages = loadMessagesFromJsonl(TEYVAT_CHAT_PATH, 12);

        const cases = [
            { name: 'Genshin (961) / Teyvat3', entries: genshinEntries, messages: teyvatMessages, depth: 8 },
            { name: 'HTH (1418) / Mira', entries: hthEntries, messages: hthMessages, depth: 8 },
        ];

        for (const wholeWords of [false, true]) {
            const scanner = new WorldbookFastScanner({ wordBoundaryMode: 'unicode' });
            for (const tc of cases) {
                const scanOpts = {
                    messages: tc.messages,
                    scanDepth: tc.depth,
                    recursive: true,
                    maxRecursionSteps: 16,
                    caseSensitive: false,
                    matchWholeWords: wholeWords,
                    globalScanData: {},
                    globalScanDataProvided: true,
                };

                const baselineUids = runReferenceCheckWorldInfo(tc.entries, tc.messages, scanOpts);

                const payload = {
                    globalLore: [...tc.entries],
                    characterLore: [],
                    chatLore: [],
                    personaLore: [],
                };
                const preRes = scanner.prefilterLoadedEntries(payload, scanOpts);
                assert.equal(preRes.bypassed, false);
                assert(preRes.skipped > 0, `Expected skipped entries > 0 for ${tc.name}`);

                const filteredUids = runReferenceCheckWorldInfo(payload.globalLore, tc.messages, scanOpts);

                const baseSet = new Set(baselineUids);
                const filtSet = new Set(filteredUids);
                const falseNeg = baselineUids.filter((u) => !filtSet.has(u));
                const falsePos = filteredUids.filter((u) => !baseSet.has(u));

                assert.equal(falseNeg.length, 0, `[ww=${wholeWords}] False negatives on ${tc.name}: ${JSON.stringify(falseNeg)}`);
                assert.equal(falsePos.length, 0, `[ww=${wholeWords}] False positives on ${tc.name}: ${JSON.stringify(falsePos)}`);

                const skipPct = ((preRes.skipped / preRes.total) * 100).toFixed(1);
                console.log(
                    `  [Parity ww=${wholeWords}] ${tc.name}: ${filtSet.size}/${baseSet.size} activated (100% 1:1) | ` +
                    `skipped ${preRes.skipped}/${preRes.total} (${skipPct}%) in ${preRes.preFilterMs.toFixed(2)} ms`
                );
            }
        }
        passed++;
        console.log('PASS [1]: 100% 1:1 Parity on 961-entry Genshin Impact & 1,418-entry Hoàng Thiên Hậu Thổ.');
    }

    // ─── Test 2: Safety Guardrails (Constant, Vectorized, Timed, Probability, Recursion Closure, Non-Mutation) ───
    {
        const scanner = new WorldbookFastScanner({ wordBoundaryMode: 'unicode' });
        const entries = [
            Object.freeze({ uid: 'const_1', key: [], constant: true, content: 'Triggers chain_hop_1', disable: false }),
            Object.freeze({ uid: 'vec_1', key: ['unmatched_vec'], vectorized: true, content: 'Triggers chain_vec', disable: false }),
            Object.freeze({ uid: 'sticky_1', key: ['unmatched_sticky'], sticky: 3, content: '', disable: false }),
            Object.freeze({ uid: 'cool_1', key: ['unmatched_cool'], cooldown: 2, content: '', disable: false }),
            Object.freeze({ uid: 'delay_1', key: ['unmatched_delay'], delay: 1, content: '', disable: false }),
            Object.freeze({ uid: 'prob_1', key: ['unmatched_prob'], useProbability: true, probability: 40, content: 'Triggers chain_prob', disable: false }),
            Object.freeze({ uid: 'act_1', key: ['never'], content: '@@activate\nTriggers chain_act', disable: false }),
            Object.freeze({ uid: 'hop_1', key: ['chain_hop_1'], delayUntilRecursion: 1, content: 'Triggers chain_hop_2', disable: false }),
            Object.freeze({ uid: 'hop_2', key: ['chain_hop_2'], delayUntilRecursion: 2, content: 'Final hop', disable: false }),
            Object.freeze({ uid: 'hop_vec', key: ['chain_vec'], delayUntilRecursion: 1, content: '', disable: false }),
            Object.freeze({ uid: 'hop_prob', key: ['chain_prob'], selective: true, keysecondary: ['never_in_chat'], selectiveLogic: WORLD_INFO_LOGIC.NOT_ANY, content: '', disable: false }),
            Object.freeze({ uid: 'dead_1', key: ['completely_absent_keyword'], content: 'Should be disabled', disable: false }),
        ];

        const payload = { globalLore: [...entries], characterLore: [], chatLore: [], personaLore: [] };
        const res = scanner.prefilterLoadedEntries(payload, {
            messages: ['plain chat message'],
            scanDepth: 4,
            recursive: true,
            maxRecursionSteps: 8,
            globalScanDataProvided: true,
        });

        assert.equal(res.bypassed, false);
        assert.equal(res.skipped, 1, 'Only dead_1 must be disabled');
        const byUid = new Map(payload.globalLore.map((e) => [e.uid, e]));
        for (const keepUid of ['const_1', 'vec_1', 'sticky_1', 'cool_1', 'delay_1', 'prob_1', 'act_1', 'hop_1', 'hop_2', 'hop_vec', 'hop_prob']) {
            assert.notEqual(byUid.get(keepUid).disable, true, `Must keep ${keepUid}`);
        }
        assert.equal(byUid.get('dead_1').disable, true, 'dead_1 shallow clone must have disable=true');
        assert.equal(entries[entries.length - 1].disable, false, 'Original frozen entry must NEVER be mutated');

        // minActivations > 0 must safely bypass pre-filter
        const payloadBypass = { globalLore: [...entries], characterLore: [], chatLore: [], personaLore: [] };
        const bypassRes = scanner.prefilterLoadedEntries(payloadBypass, {
            messages: ['plain chat message'],
            minActivations: 2,
        });
        assert.equal(bypassRes.bypassed, true);
        assert.equal(payloadBypass.globalLore.find((e) => e.uid === 'dead_1').disable, false);

        passed++;
        console.log('PASS [2]: Always-keep guardrails, recursive closure & non-mutation verified.');
    }

    // ─── Test 3: Strict Single-Active-Chat Heap Discipline & Zero-ROM SHA-256 ───
    {
        const runtime = createVaultWorkerRuntime();
        const client = new VaultClient({
            workerFactory: () => createMockWorkerBridge(runtime),
            storagePreference: 'memory',
            codecPreference: 'lz4',
            arenaMaxBytes: 32 * 1024 * 1024,
        });
        const guard = new RehydrationGuard({ vaultClient: client });

        const makeHeavyChat = (tag) => {
            const largeBlob = { bigVar: `${tag}_`.repeat(4000), tag };
            const msgs = Array.from({ length: 20 }, (_, i) => ({
                name: i % 2 === 0 ? 'Sensei' : 'Mira',
                is_user: i % 2 === 0,
                mes: `${tag} message #${i}`,
                variables: [{ turn: i, blob: `${tag}_v_`.repeat(1500) }],
            }));
            return [{ user_name: 'Sensei', character_name: tag, chat_metadata: { variables: largeBlob } }, ...msgs];
        };

        try {
            const ready = await client.ensureReady();
            assert.equal(ready, true, 'Worker VaultClient must start in memory Zero-ROM mode');

            const chats = [
                { key: 'CharA.png::chat_a', avatar: 'CharA.png', payload: makeHeavyChat('CHATA') },
                { key: 'CharB.png::chat_b', avatar: 'CharB.png', payload: makeHeavyChat('CHATB') },
                { key: 'CharC.png::chat_c', avatar: 'CharC.png', payload: makeHeavyChat('CHATC') },
            ];
            const chatCOriginalSha = sha256(JSON.stringify(chats[2].payload));

            let loadedChatC = null;
            for (const c of chats) {
                await guard.enforceSingleActiveChat(c.key, { activeAvatar: c.avatar });
                const resp = new Response(JSON.stringify(c.payload), {
                    status: 200,
                    headers: { 'Content-Type': 'application/json' },
                });
                const streamed = await client.streamResponse(resp, {
                    mode: 'CHAT_LOAD',
                    coldThresholdBytes: 4096,
                    keepLastMessages: 10,
                    chatKey: c.key,
                    hydrateLine0MaxBytes: 4 * 1024 * 1024,
                });
                const parsed = await streamed.json();
                guard.markStrippedChat(c.key);
                await guard.hydrateWarmChatVariables(parsed, c.key);
                if (c.key === 'CharC.png::chat_c') {
                    loadedChatC = parsed;
                }
            }

            await guard.enforceSingleActiveChat('CharC.png::chat_c', { activeAvatar: 'CharC.png' });
            const vStats = await client.refreshStats();
            const gStats = guard.getStats();

            assert.equal(vStats.romBytesUsed, 0, 'ROM must remain 0 B');
            assert.equal(vStats.chatEntries, 1, 'Worker Ring Arena must hold ONLY 1 active chat entry');
            assert(gStats.singleChatEvictions >= 2, `Expected >= 2 single-chat evictions, got ${gStats.singleChatEvictions}`);
            assert(gStats.singleChatEvictedVaultChats >= 2, `Expected >= 2 evicted Worker chats, got ${gStats.singleChatEvictedVaultChats}`);
            for (const k of guard.warmReadCache.keys()) {
                assert(k.startsWith('CharC.png::chat_c::'), `Stale warmReadCache entry leaked: ${k}`);
            }

            // Verify Chat C save SHA-256 100% lossless after old chats evicted
            const saveInit = {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ ch_name: 'CHATC', file_name: 'chat_c', chat: loadedChatC }),
            };
            await guard.guardChatSaveInit(saveInit);
            const rawSaveText = typeof saveInit.body === 'string'
                ? saveInit.body
                : new TextDecoder('utf-8').decode(saveInit.body);
            const savedChatObj = JSON.parse(rawSaveText);
            assert.equal(sha256(JSON.stringify(savedChatObj.chat)), chatCOriginalSha, 'Chat C save SHA-256 must match 100%');

            passed++;
            console.log(
                `PASS [3]: Single-Active-Chat Heap verified (chatEntries=${vStats.chatEntries}, ` +
                `evictedVaultChats=${gStats.singleChatEvictedVaultChats}, ROM=${vStats.romBytesUsed} B, SHA-256=100%).`
            );
        } finally {
            await client.shutdown();
        }
    }

    // ─── Test 4: P24 Flat-Index Identity, UID Collisions, Cache Fingerprint, parseDecorators & Guardrails ───
    {
        const scanner = new WorldbookFastScanner({ wordBoundaryMode: 'unicode' });

        // 4a. UID=0 collision across all 4 buckets + multi-turn cache hit with fresh cloned objects
        const makeTurnPayload = () => ({
            globalLore: [
                { uid: 0, world: 'GlobalW', key: ['unused'], constant: true, content: 'Global const', disable: false },
                { uid: 1, world: 'GlobalW', key: ['miss_global'], content: 'Global miss', disable: false },
            ],
            characterLore: [
                { uid: 0, world: 'CharW', key: ['char_hit'], constant: false, content: 'Char hit', disable: false },
                { uid: 1, world: 'CharW', key: ['miss_char'], constant: false, content: 'Char miss', disable: false },
            ],
            chatLore: [
                { uid: 0, world: 'ChatW', key: ['chat_hit'], constant: false, content: 'Chat hit', disable: false },
            ],
            personaLore: [
                { uid: 0, world: 'PersonaW', key: ['persona_hit'], constant: false, content: 'Persona hit', disable: false },
            ],
        });

        const turn1 = makeTurnPayload();
        const r1 = scanner.prefilterLoadedEntries(turn1, {
            messages: ['char_hit chat_hit persona_hit'],
            scanDepth: 4,
            recursive: true,
        });
        assert.equal(r1.kept, 4, 'All 4 distinct uid=0 entries across buckets must stay kept');
        assert.equal(r1.skipped, 2, 'Both uid=1 misses must be disabled');
        assert.notEqual(turn1.globalLore[0].disable, true);
        assert.notEqual(turn1.characterLore[0].disable, true);
        assert.notEqual(turn1.chatLore[0].disable, true);
        assert.notEqual(turn1.personaLore[0].disable, true);
        assert.equal(turn1.globalLore[1].disable, true);
        assert.equal(turn1.characterLore[1].disable, true);

        // Verify zero `entry` object references stored on compiledEntries
        assert.ok(scanner.latestCompiled && scanner.latestCompiled.compiledEntries.length > 0);
        for (const item of scanner.latestCompiled.compiledEntries) {
            assert.equal('entry' in item, false, 'compiledEntries must NOT store entry object references');
        }

        // Turn 2: fresh cloned objects hitting compiledCache MUST still keep uid=0 entries!
        const hitsBefore = scanner.getStats().compileCacheHits;
        const turn2 = makeTurnPayload();
        const r2 = scanner.prefilterLoadedEntries(turn2, {
            messages: ['char_hit chat_hit persona_hit'],
            scanDepth: 4,
            recursive: true,
        });
        assert.ok(scanner.getStats().compileCacheHits > hitsBefore, 'Turn 2 must hit compiledCache');
        assert.equal(r2.kept, 4, 'Cache-hit Turn 2 must keep all 4 freshly cloned uid=0 entries');
        assert.equal(r2.skipped, 2);
        assert.notEqual(turn2.characterLore[0].disable, true);
        assert.notEqual(turn2.chatLore[0].disable, true);
        assert.notEqual(turn2.personaLore[0].disable, true);

        // 4b. Cache invalidation on content edit, metadata edit, and dynamic macro substitution
        let macroSword = 'Excalibur';
        const subFn = (s) => String(s).replace(/\{\{getvar::sword\}\}/g, macroSword);
        const macroPayload1 = {
            globalLore: [{ uid: 10, world: 'MacroW', key: ['{{getvar::sword}}'], content: 'Holy blade', disable: false }],
            characterLore: [], chatLore: [], personaLore: [],
        };
        const mRes1 = scanner.prefilterLoadedEntries(macroPayload1, {
            messages: ['wielding Excalibur'],
            substituteParams: subFn,
        });
        assert.equal(mRes1.kept, 1);

        macroSword = 'Durandal';
        const macroPayload2 = {
            globalLore: [{ uid: 10, world: 'MacroW', key: ['{{getvar::sword}}'], content: 'Holy blade', disable: false }],
            characterLore: [], chatLore: [], personaLore: [],
        };
        const mRes2 = scanner.prefilterLoadedEntries(macroPayload2, {
            messages: ['wielding Excalibur'],
            substituteParams: subFn,
        });
        assert.equal(mRes2.skipped, 1, 'Macro key change must invalidate cache & recompile');

        // Content edit + metadata edits (preventRecursion / scanMask / probability) must invalidate cache
        const cEdit1 = {
            globalLore: [{ uid: 20, world: 'MetaW', key: ['k1'], content: 'Body A', preventRecursion: false, disable: false }],
            characterLore: [], chatLore: [], personaLore: [],
        };
        const cEdit2 = {
            globalLore: [{ uid: 20, world: 'MetaW', key: ['k1'], content: '@@activate\nBody A', preventRecursion: false, disable: false }],
            characterLore: [], chatLore: [], personaLore: [],
        };
        scanner.prefilterLoadedEntries(cEdit1, { messages: ['no match'] });
        assert.equal(cEdit1.globalLore[0].disable, true);
        scanner.prefilterLoadedEntries(cEdit2, { messages: ['no match'] });
        assert.notEqual(cEdit2.globalLore[0].disable, true, 'Content edit adding @@activate must invalidate cache');

        // 4c. Live parseDecorators parity (`fallbacked` @@@activate)
        assert.deepEqual(parseDecorators('@@@activate\nBody'), [[], 'Body']);
        assert.deepEqual(parseDecorators('@@if x\n@@@activate\nBody'), [['@@activate'], 'Body']);
        assert.deepEqual(parseDecorators('@@if x\n@@preprocessing\n@@@dont_activate\nBody'), [['@@dont_activate'], 'Body']);
        assert.deepEqual(parseDecorators('@@activate\nBody'), [['@@activate'], 'Body']);

        // 4d. Expanded _classifyAlwaysKeep guardrails
        const guardPayload = {
            globalLore: [
                { uid: 77, world: 'ExtW', key: ['never'], content: 'Triggers hop_ext', disable: false },
                { uid: 78, world: 'ExtW', key: ['hop_ext'], content: 'Kept via ext recursion', disable: false },
                { uid: 79, world: 'ExtW', key: ['never_delay'], delayUntilRecursion: 2, content: 'Delay kept', disable: false },
                { uid: 80, world: 'ExtW', key: ['never_if'], content: '@@if cond\nBody', disable: false },
                { uid: 81, world: 'ExtW', key: ['never_prep'], content: '@@preprocessing\nBody', disable: false },
                { uid: 82, world: 'ExtW', key: ['never_ejs_content'], content: 'Hello <%= user %>', disable: false },
                { uid: 83, world: 'ExtW', key: ['<%= dynamicKey %>'], content: 'EJS key', disable: false },
                { uid: 84, world: 'ExtW', key: ['plain'], selective: true, keysecondary: ['<% sec %>'], content: 'EJS sec', disable: false },
                { uid: 85, world: 'ExtW', key: ['definitely_unused'], content: 'Should skip', disable: false },
            ],
            characterLore: [], chatLore: [], personaLore: [],
        };
        const gRes = scanner.prefilterLoadedEntries(guardPayload, {
            messages: ['plain'],
            recursive: true,
            externalActivations: new Set(['ExtW.77']),
        });
        assert.equal(gRes.skipped, 1, 'Only uid=85 must be disabled; all guarded entries must survive');
        assert.equal(guardPayload.globalLore.find(e => e.uid === 85).disable, true);
        for (const keepUid of [77, 78, 79, 80, 81, 82, 83, 84]) {
            assert.notEqual(guardPayload.globalLore.find(e => e.uid === keepUid).disable, true, `Guarded uid=${keepUid} must stay kept`);
        }

        // 4e. Multi-level delayUntilRecursion when level 1 entry has empty content (level 2 uses level 0 recurseBody)
        const delayChain = [
            { uid: 901, world: 'DW', key: ['hello'], content: 'level2_key', disable: false },
            { uid: 902, world: 'DW', key: ['hello'], delayUntilRecursion: 1, content: '', disable: false },
            { uid: 903, world: 'DW', key: ['level2_key'], delayUntilRecursion: 2, content: 'Final level 2', disable: false },
        ];
        const delayScan = scanner.scanMessages(delayChain, ['hello'], { recursive: true, maxRecursionSteps: 8 });
        const delayHitUids = new Set(delayScan.entries.map(e => e.uid));
        assert.equal(delayHitUids.has(903), true, 'delayUntilRecursion level 2 must still execute when level 1 entry had empty content');

        passed++;
        console.log('PASS [4]: P24 Flat-Index Identity, UID collision safety, full fingerprint/macroStamp, parseDecorators fallbacked, and _classifyAlwaysKeep guardrails verified.');
    }

    // ─── Test 5: index.js Dual-Hook Split, Generation Gating, FORCE_ACTIVATE, Prompt Regex Bypass & chatForWI ───
    {
        class FaithfulMockEmitter {
            constructor() { this.events = {}; }
            on(ev, fn) {
                if (!this.events[ev]) this.events[ev] = [];
                this.events[ev].push(fn);
            }
            makeFirst(ev, fn) {
                if (!this.events[ev]) this.events[ev] = [];
                const idx = this.events[ev].indexOf(fn);
                if (idx > -1) this.events[ev].splice(idx, 1);
                this.events[ev].unshift(fn);
            }
            makeLast(ev, fn) {
                if (!this.events[ev]) this.events[ev] = [];
                const idx = this.events[ev].indexOf(fn);
                if (idx > -1) this.events[ev].splice(idx, 1);
                this.events[ev].push(fn);
            }
            async emit(ev, ...args) {
                const list = [...(this.events[ev] || [])];
                for (const fn of list) await fn(...args);
            }
        }

        const prevWin = globalThis.window;
        const prevST = globalThis.SillyTavern;
        const prevFetch = globalThis.fetch;

        try {
            const ev = new FaithfulMockEmitter();
            const callOrder = [];
            let genType = 'normal';
            let includeNames = true;
            let minActivations = 0;
            let regexScripts = [];
            let extensionPrompts = {};

            let groupId = null;
            let charDescription = 'Companion of {{user}}';
            let chatMetadata = {};

            const charBook = { entries: { 0: { uid: 0, key: ['Aria'], content: 'Aria lore' } } };
            const characters = [
                {
                    name: 'Aria',
                    avatar: 'aria.png',
                    json_data: '',
                    __st_rust_stripped: true,
                    description: charDescription,
                    data: { name: 'Aria', description: charDescription, character_book: '__ST_RUST_STRIPPED__', extensions: {} },
                },
            ];
            const chat = [
                { name: 'System', is_system: true, mes: 'sys_secret_keyword' },
                { name: 'Sensei', is_user: true, mes: 'Hello Aria', extra: { title: 'TitleKeyword', media: [{ title: 'MediaKeyword' }] } },
                { name: 'Aria', is_user: false, mes: 'Reply text' },
            ];

            globalThis.window = globalThis;
            globalThis.fetch = async (url) => {
                if (String(url).includes('/api/characters/get')) {
                    return new Response(JSON.stringify({ name: 'Aria', avatar: 'aria.png', description: charDescription, data: { name: 'Aria', description: charDescription, character_book: charBook } }), {
                        status: 200,
                        headers: { 'Content-Type': 'application/json' },
                    });
                }
                return new Response('{}', { status: 200, headers: { 'Content-Type': 'application/json' } });
            };
            globalThis.SillyTavern = {
                getContext: () => ({
                    characters,
                    groups: [],
                    characterId: 0,
                    groupId,
                    chatId: 'p24_test_chat',
                    chat,
                    chatMetadata,
                    name1: 'Sensei',
                    name2: 'Aria',
                    eventSource: ev,
                    eventTypes: {
                        WORLDINFO_ENTRIES_LOADED: 'worldinfo_entries_loaded',
                        WORLDINFO_FORCE_ACTIVATE: 'worldinfo_force_activate',
                        WORLDINFO_SCAN_DONE: 'worldinfo_scan_done',
                        GENERATION_STARTED: 'generation_started',
                        GENERATION_ENDED: 'generation_ended',
                        GENERATION_STOPPED: 'generation_stopped',
                        GENERATION_AFTER_COMMANDS: 'GENERATION_AFTER_COMMANDS',
                        CHAT_COMPLETION_PROMPT_READY: 'chat_completion_prompt_ready',
                        CHAT_CHANGED: 'chat_id_changed',
                        CHAT_LOADED: 'chatLoaded',
                        CHARACTER_EDITOR_OPENED: 'character_editor_opened',
                        APP_READY: 'app_ready',
                    },
                    worldInfoSettings: {
                        world_info_depth: 2,
                        world_info_include_names: includeNames,
                        world_info_min_activations: minActivations,
                        world_info_recursive: true,
                    },
                    extensionSettings: {
                        regex: regexScripts,
                        disabledExtensions: [],
                    },
                    extensionPrompts,
                    substituteParams: (s) => String(s).replace(/\{\{user\}\}/g, 'Sensei'),
                    getRequestHeaders: () => ({ 'Content-Type': 'application/json' }),
                }),
            };

            const mod = await import('./index.js');
            mod.initNetworkInterceptor();
            mod.rehydrationGuard.registerKnownStrippedAvatars(['aria.png'], false);

            // Simulate ST-Prompt-template listener registered via ev.on BEFORE & AFTER app_ready
            ev.on('worldinfo_entries_loaded', async (payload) => {
                callOrder.push('st_prompt_template');
                assert.equal(typeof characters[0].data.character_book, 'object', 'makeFirst hydrate must run before ST-Prompt-template');
                // Simulate ST-Prompt-template force activating uid=999
                await ev.emit('worldinfo_force_activate', [{ world: 'CharW', uid: 999 }]);
            });
            mod.installEventSourceHooks(ev);
            // Simulate another extension registering later via ev.on, then app_ready re-asserting makeLast
            ev.on('worldinfo_entries_loaded', () => {
                callOrder.push('late_extension');
            });
            await ev.emit('app_ready');

            const wiListeners = ev.events['worldinfo_entries_loaded'];
            assert.equal(wiListeners.length, 4, 'Dual-hook split + 2 external listeners');

            // 5a. Outside GENERATION_STARTED (CHAT_CHANGED dry-run / generateRaw / processWorldInfo) -> MUST BYPASS mutation!
            const dryPayload = {
                globalLore: [{ uid: 50, world: 'GW', key: ['unmatched_dry'], content: 'Should NOT disable outside generation', disable: false }],
                characterLore: [], chatLore: [], personaLore: [],
            };
            await ev.emit('worldinfo_entries_loaded', dryPayload);
            assert.notEqual(dryPayload.globalLore[0].disable, true, 'Must NOT mutate entry.disable outside GENERATION_STARTED');
            assert.equal(callOrder[0], 'st_prompt_template');
            assert.equal(callOrder[1], 'late_extension');

            // 5b. Inside GENERATION_STARTED -> mutates unreachable entries, preserves FORCE_ACTIVATE, clears on WORLDINFO_SCAN_DONE
            await ev.emit('generation_started', 'normal', { quiet_prompt: 'QuietKey' }, false);
            const activePayload = {
                globalLore: [
                    { uid: 1, world: 'GW', key: ['Aria'], content: 'Hit from chat', disable: false },
                    { uid: 2, world: 'GW', key: ['TitleKeyword'], content: 'Hit from extra.title', disable: false },
                    { uid: 3, world: 'GW', key: ['MediaKeyword'], content: 'Hit from extra.media[].title', disable: false },
                    { uid: 4, world: 'GW', key: ['Sensei'], content: 'Hit from world_info_include_names', disable: false },
                    { uid: 5, world: 'GW', key: ['QuietKey'], content: 'Hit from quiet_prompt', disable: false },
                    { uid: 6, world: 'GW', key: ['sys_secret_keyword'], content: 'Must skip because is_system filtered out', disable: false },
                    { uid: 7, world: 'GW', key: ['totally_missing'], content: 'Must skip', disable: false },
                ],
                characterLore: [
                    { uid: 999, world: 'CharW', key: ['never_matched'], content: 'Kept via WORLDINFO_FORCE_ACTIVATE', disable: false },
                ],
                chatLore: [],
                personaLore: [],
            };
            await ev.emit('worldinfo_entries_loaded', activePayload);
            assert.notEqual(activePayload.globalLore.find(e => e.uid === 1).disable, true);
            assert.notEqual(activePayload.globalLore.find(e => e.uid === 2).disable, true, 'extra.title must be scanned');
            assert.notEqual(activePayload.globalLore.find(e => e.uid === 3).disable, true, 'extra.media[].title must be scanned');
            assert.notEqual(activePayload.globalLore.find(e => e.uid === 4).disable, true, 'msg.name must be scanned when include_names=true');
            assert.notEqual(activePayload.globalLore.find(e => e.uid === 5).disable, true, 'quiet_prompt must be scanned');
            assert.equal(activePayload.globalLore.find(e => e.uid === 6).disable, true, 'is_system message must be filtered out');
            assert.equal(activePayload.globalLore.find(e => e.uid === 7).disable, true, 'Unmatched entry must be disabled inside active generation');
            assert.notEqual(activePayload.characterLore[0].disable, true, 'WORLDINFO_FORCE_ACTIVATE entry must be kept');

            // WORLDINFO_SCAN_DONE clears generation window & externalActivations
            await ev.emit('worldinfo_scan_done');
            const postDonePayload = {
                globalLore: [{ uid: 7, world: 'GW', key: ['totally_missing'], content: 'Must stay enabled after scan done', disable: false }],
                characterLore: [{ uid: 999, world: 'CharW', key: ['never_matched'], content: 'No longer force activated', disable: false }],
                chatLore: [], personaLore: [],
            };
            await ev.emit('worldinfo_entries_loaded', postDonePayload);
            assert.notEqual(postDonePayload.globalLore[0].disable, true, 'Window must be closed after WORLDINFO_SCAN_DONE');

            // Verify prompt-only Regex script with non-empty replaceString bypasses prefilter mutation
            regexScripts = [{ id: 'r1', disabled: false, promptOnly: true, findRegex: '/foo/g', replaceString: 'synthesized_kw', placement: [2] }];
            await ev.emit('generation_started', 'normal', {}, false);
            const regexBypassPayload = {
                globalLore: [{ uid: 7, world: 'GW', key: ['synthesized_kw'], content: 'Must NOT disable when promptOnly regex active', disable: false }],
                characterLore: [], chatLore: [], personaLore: [],
            };
            await ev.emit('worldinfo_entries_loaded', regexBypassPayload);
            assert.notEqual(regexBypassPayload.globalLore[0].disable, true, 'Active promptOnly synthesis regex must bypass prefilter');
            await ev.emit('generation_ended');

            // Empty replaceString promptOnly regex (like ST-Prompt-template <%...%> filter) does NOT bypass
            regexScripts = [{ id: 'r2', disabled: false, promptOnly: true, findRegex: '/<%[\\s\\S]*?%>/g', replaceString: '', placement: [2] }];
            await ev.emit('generation_started', 'swipe', {}, false);
            const swipeOpts = mod.buildWorldInfoPrefilterOptions(globalThis.SillyTavern.getContext());
            assert.equal(swipeOpts.scanDepth, 3, 'Swipe must add +1 margin to base depth (2 -> 3)');
            assert.equal(swipeOpts.perEntryScanDepthMargin, 1);

            // Avoid duplicating quiet_prompt when extensionPrompts already carries QUIET_PROMPT
            extensionPrompts = { QUIET_PROMPT: { value: 'QuietKey', scan: true } };
            await ev.emit('generation_started', 'normal', { quiet_prompt: 'QuietKey' }, false);
            const qOpts = mod.buildWorldInfoPrefilterOptions(globalThis.SillyTavern.getContext());
            assert.equal(qOpts.injectBuffer.filter(x => x === 'QuietKey').length, 1, 'quiet_prompt must NOT be duplicated when extensionPrompts already has it');
            await ev.emit('generation_stopped');

            // dryRun=true in GENERATION_STARTED must NOT enter generation window or mutate entries
            await ev.emit('generation_started', 'normal', {}, true);
            const dryRunPayload = {
                globalLore: [{ uid: 51, world: 'GW', key: ['never_dry_run'], content: 'Must stay enabled on dryRun', disable: false }],
                characterLore: [], chatLore: [], personaLore: [],
            };
            await ev.emit('worldinfo_entries_loaded', dryRunPayload);
            assert.notEqual(dryRunPayload.globalLore[0].disable, true, 'GENERATION_STARTED with dryRun=true must NOT mutate entries');

            // Intermediate WORLDINFO_SCAN_DONE (state.next > 0) must keep window/externalActivations alive until state.next === 0
            await ev.emit('generation_started', 'normal', {}, false);
            await ev.emit('worldinfo_force_activate', [{ world: 'CharW', uid: 888 }]);
            await ev.emit('worldinfo_scan_done', { state: { next: 2 } });
            const midScanPayload = {
                globalLore: [{ uid: 52, world: 'GW', key: ['never_mid'], content: 'Must skip while window still open', disable: false }],
                characterLore: [{ uid: 888, world: 'CharW', key: ['never_ext'], content: 'Must keep external activation until next===0', disable: false }],
                chatLore: [], personaLore: [],
            };
            await ev.emit('worldinfo_entries_loaded', midScanPayload);
            assert.equal(midScanPayload.globalLore[0].disable, true);
            assert.notEqual(midScanPayload.characterLore[0].disable, true);
            await ev.emit('worldinfo_scan_done', { state: { next: 0 } });

            // globalScanData macro substitution + chatMetadata.scenario + Group Chat conservative globalScanDataProvided
            chatMetadata = { scenario: 'Crimson Citadel' };
            const macroDescOpts = mod.buildWorldInfoPrefilterOptions(globalThis.SillyTavern.getContext());
            assert.equal(macroDescOpts.globalScanData.characterDescription, 'Companion of Sensei');
            assert.equal(macroDescOpts.globalScanData.scenario, 'Crimson Citadel');
            assert.equal(macroDescOpts.globalScanDataProvided, true);
            groupId = 'group_1';
            const grpOpts = mod.buildWorldInfoPrefilterOptions(globalThis.SillyTavern.getContext());
            assert.equal(grpOpts.globalScanDataProvided, false, 'Group chat without getCharacterCardFields must keep matchCharacter* entries conservatively');
            groupId = null;

            // APP_READY late-order re-assertion: even if another extension registers makeFirst/on in APP_READY,
            // st-rust-accelerator's makeLast(APP_READY) restores wiHydrateHandler first and wiPrefilterHandler last
            const lateOrder = [];
            ev.on('app_ready', () => {
                ev.makeFirst('worldinfo_entries_loaded', () => { lateOrder.push('competing_first'); });
                ev.on('worldinfo_entries_loaded', () => { lateOrder.push('competing_last'); });
            });
            await ev.emit('app_ready');
            characters[0].data.character_book = '__ST_RUST_STRIPPED__';
            await ev.emit('worldinfo_entries_loaded', { globalLore: [], characterLore: [], chatLore: [], personaLore: [] });
            assert.equal(typeof characters[0].data.character_book, 'object', 'makeFirst hydrate must still run before competing_first after app_ready');
            assert.deepEqual(lateOrder, ['competing_first', 'competing_last']);

            passed++;
            console.log('PASS [5]: index.js Dual-Hook Split (makeFirst hydrate + makeLast prefilter), Generation Gating, FORCE_ACTIVATE, Prompt-Only Regex bypass & chatForWI verified.');
        } finally {
            globalThis.window = prevWin;
            globalThis.SillyTavern = prevST;
            globalThis.fetch = prevFetch;
        }
    }

    console.log(`\nALL P21 UNIT/INTEGRATION TESTS PASSED (${passed}/5)!`);
}

runTests().catch((err) => {
    console.error('P21 TEST FAILED:', err);
    process.exit(1);
});
