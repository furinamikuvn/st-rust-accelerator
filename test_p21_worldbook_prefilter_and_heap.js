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

    console.log(`\nALL P21 UNIT/INTEGRATION TESTS PASSED (${passed}/3)!`);
}

runTests().catch((err) => {
    console.error('P21 TEST FAILED:', err);
    process.exit(1);
});
