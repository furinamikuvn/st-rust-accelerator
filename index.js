/**
 * Extension Entrypoint & 6-Layer Acceleration Suite for SillyTavern.
 * Orchestrates all acceleration layers:
 * 1. Network Interceptor & JSON Pruning (Shield 2)
 * 2. WASM LZ4 Chat Vault & Tokenizer (Shield 3)
 * 3. DOM Virtual Scroller (15-18 messages window, ResizeObserver + Scroll Anchoring)
 * 4. Unified Chat Observer (#chat single observer + Early Text-Stream Filter)
 * 5. CSS Compositor & Layer Guard (layout containment and keyframe pausing)
 * 6. Canvas Motion Throttler (adaptive 0/30/60 FPS pacing, Iframe-Only rAF)
 * Provides an interactive UI Settings Drawer for real-time telemetry and A/B controls.
 */

import { WorldbookFastScanner, worldbookFastScanner, buildWorldbookMatcher, scanWorldbookFast } from './worldbook-fast-scanner.js';
import { TokenCacheGuard, tokenCacheGuard } from './token-cache-guard.js';
import { VirtualScroller } from './dom-virtual-scroller.js';
import { UnifiedChatObserver } from './unified-chat-observer.js';
import { ProxyVariableGuard } from './proxy-variable-guard.js';
import { CssCompositorGuard } from './css-compositor-guard.js';
import { CanvasThrottler } from './canvas-throttler.js';
import { IframeAssetHoister } from './iframe-asset-hoister.js';
import { IframePoolManager, clampPoolSlots } from './iframe-pool-manager.js';
import { RehydrationGuard, extractVaultRefHex } from './rehydration-guard.js';
import { VaultClient } from './vault-client.js';

/**
 * Lightweight pure-JS 64-bit FNV-1a hash helper (zero Main-Thread WASM dependency).
 *
 * @param {string} str
 * @returns {string} 16-char hex digest
 */
function fastHash64Hex(str) {
    const s = String(str || '');
    let h1 = 0x811c9dc5;
    let h2 = 0x01000193;
    for (let i = 0; i < s.length; i++) {
        const ch = s.charCodeAt(i);
        h1 ^= ch & 0xff;
        h1 = Math.imul(h1, 0x01000193) >>> 0;
        h2 ^= (ch >>> 8) ^ (ch & 0xff);
        h2 = Math.imul(h2, 0x01000193) >>> 0;
    }
    return h1.toString(16).padStart(8, '0') + h2.toString(16).padStart(8, '0');
}

function estimateTokensFallback(text) {
    return Math.ceil(String(text || '').length / 3.5);
}

function trimContextFallback(messages, maxTokens, reserveTokens = 0, keepFirst = true) {
    const list = Array.isArray(messages) ? messages : [];
    const budget = Math.max(0, Number(maxTokens || 0) - Number(reserveTokens || 0));
    if (list.length === 0) {
        return { kept_indices: [], total_kept_tokens: 0, dropped_count: 0 };
    }
    if (budget <= 0) {
        return { kept_indices: list.map((_, i) => i), total_kept_tokens: 0, dropped_count: 0 };
    }
    const kept = [];
    let used = 0;
    if (keepFirst && list.length > 0) {
        const t0 = estimateTokensFallback(list[0] && (list[0].mes || JSON.stringify(list[0])));
        if (t0 <= budget) {
            kept.push(0);
            used += t0;
        }
    }
    const startLimit = keepFirst ? 1 : 0;
    const tail = [];
    for (let i = list.length - 1; i >= startLimit; i--) {
        const t = estimateTokensFallback(list[i] && (list[i].mes || JSON.stringify(list[i])));
        if (used + t <= budget) {
            tail.push(i);
            used += t;
        } else {
            break;
        }
    }
    tail.reverse();
    const keptIndices = [...kept, ...tail];
    return {
        kept_indices: keptIndices,
        total_kept_tokens: used,
        dropped_count: Math.max(0, list.length - keptIndices.length),
    };
}

function debugLog(message, ...args) {
    if (typeof window !== 'undefined' && window.__ST_RUST_DEBUG) {
        console.debug(`[ST-Rust] ${message}`, ...args);
    }
}

let originalFetch = null;
let wrappedFetchFn = null;
let initExtensionPromise = null;
const hookedEventSources = new WeakSet();
let pointerPrehydrateInstalled = false;
let activeChatKeyTracked = '';

const GEAR_STATUS_URL = '/api/plugins/st-rust-accelerator/status';
const GEAR_CHARACTERS_ALL_FAST_URL = '/api/plugins/st-rust-accelerator/characters-all-fast';
const GEAR_CHAT_TAIL_FAST_URL = '/api/plugins/st-rust-accelerator/chat-tail-fast';
const GEAR_PROBE_TIMEOUT_MS = 800;

let gearProbePromise = null;
const dualGearState = {
    gear: 1,
    probed: false,
    rustReady: false,
    protocolVersion: 0,
    version: '',
    readOnlyFastEndpoints: false,
    capabilities: {
        charactersAllFast: false,
        chatTailFast: false,
    },
    uptime: 0,
    probeMs: 0,
    fallbackReason: 'not-probed',
    charactersAllFastHits: 0,
    charactersAllFastFallbacks: 0,
    lastFastScanMs: 0,
};

function getDualGearState() {
    return {
        ...dualGearState,
        capabilities: { ...dualGearState.capabilities },
    };
}

function buildForwardedJsonHeaders(init, resource = null) {
    const headers = {};
    const applySource = (src) => {
        if (!src) return;
        if (typeof Headers !== 'undefined' && src instanceof Headers) {
            src.forEach((v, k) => {
                if (typeof v === 'string' && v.length > 0) headers[k] = v;
            });
            return;
        }
        if (Array.isArray(src)) {
            for (const pair of src) {
                if (Array.isArray(pair) && pair.length >= 2 && typeof pair[1] === 'string') {
                    headers[String(pair[0])] = pair[1];
                }
            }
            return;
        }
        if (typeof src === 'object') {
            for (const k of Object.keys(src)) {
                if (typeof src[k] === 'string' && src[k].length > 0) {
                    headers[k] = src[k];
                }
            }
        }
    };

    if (resource && typeof resource === 'object' && resource.headers) {
        applySource(resource.headers);
    }
    if (init && init.headers) {
        applySource(init.headers);
    }

    const hasCsrf = Object.keys(headers).some(k => k.toLowerCase() === 'x-csrf-token' && headers[k]);
    if (!hasCsrf) {
        const ctx = getActiveStContext();
        const extraSources = [];
        if (ctx && typeof ctx.getRequestHeaders === 'function') {
            try { extraSources.push(ctx.getRequestHeaders()); } catch (_) {}
        }
        if (typeof window !== 'undefined' && typeof window.getRequestHeaders === 'function') {
            try { extraSources.push(window.getRequestHeaders()); } catch (_) {}
        }
        for (const extra of extraSources) {
            if (!extra || typeof extra !== 'object') continue;
            for (const k of Object.keys(extra)) {
                const lower = k.toLowerCase();
                const already = Object.keys(headers).some(hk => hk.toLowerCase() === lower);
                if (!already && typeof extra[k] === 'string' && extra[k].length > 0) {
                    headers[k] = extra[k];
                }
            }
        }
    }

    const hasContentType = Object.keys(headers).some(k => k.toLowerCase() === 'content-type');
    if (!hasContentType) {
        headers['Content-Type'] = 'application/json';
    }
    return headers;
}

async function probeDualGearStatus({ force = false, timeoutMs = GEAR_PROBE_TIMEOUT_MS } = {}) {
    if (!force && dualGearState.probed) {
        return getDualGearState();
    }
    if (!force && gearProbePromise) {
        return gearProbePromise;
    }

    const probeFetch = originalFetch || (typeof window !== 'undefined' && typeof window.fetch === 'function' ? window.fetch.bind(window) : null);
    if (typeof probeFetch !== 'function') {
        dualGearState.gear = 1;
        dualGearState.probed = true;
        dualGearState.rustReady = false;
        dualGearState.readOnlyFastEndpoints = false;
        dualGearState.capabilities = { charactersAllFast: false, chatTailFast: false };
        dualGearState.fallbackReason = 'no-fetch';
        return getDualGearState();
    }

    const run = (async () => {
        const t0 = typeof performance !== 'undefined' ? performance.now() : Date.now();
        const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
        const effectiveTimeout = Math.max(50, Number(timeoutMs) || GEAR_PROBE_TIMEOUT_MS);
        let timedOut = false;
        const timer = controller
            ? setTimeout(() => {
                timedOut = true;
                try { controller.abort(); } catch (_) {}
            }, effectiveTimeout)
            : null;

        try {
            const fetchPromise = probeFetch(GEAR_STATUS_URL, {
                method: 'GET',
                cache: 'no-store',
                credentials: 'same-origin',
                ...(controller ? { signal: controller.signal } : {}),
            });
            const res = await Promise.race([
                fetchPromise,
                new Promise((_, reject) => setTimeout(() => {
                    timedOut = true;
                    reject(new Error('Dual-Gear status probe timeout'));
                }, effectiveTimeout)),
            ]);

            const elapsed = (typeof performance !== 'undefined' ? performance.now() : Date.now()) - t0;
            dualGearState.probeMs = Number(elapsed.toFixed(2));
            dualGearState.probed = true;

            if (!res || !isResponseOk(res)) {
                dualGearState.gear = 1;
                dualGearState.rustReady = false;
                dualGearState.readOnlyFastEndpoints = false;
                dualGearState.capabilities = { charactersAllFast: false, chatTailFast: false };
                dualGearState.fallbackReason = res ? `http-${res.status}` : 'no-response';
                return getDualGearState();
            }

            const data = await res.json();
            const charsFast = Boolean(data && data.capabilities && data.capabilities.charactersAllFast === true);
            const chatTailFast = Boolean(data && data.capabilities && data.capabilities.chatTailFast === true);
            const validGear2 = Boolean(
                data &&
                data.rust_ready === true &&
                Number(data.protocolVersion) === 2 &&
                data.readOnlyFastEndpoints === true &&
                charsFast
            );

            if (validGear2) {
                dualGearState.gear = 2;
                dualGearState.rustReady = true;
                dualGearState.protocolVersion = Number(data.protocolVersion);
                dualGearState.version = String(data.version || '4.0.0');
                dualGearState.readOnlyFastEndpoints = true;
                dualGearState.capabilities = {
                    charactersAllFast: charsFast,
                    chatTailFast,
                };
                dualGearState.uptime = Number(data.uptime || 0);
                dualGearState.fallbackReason = '';
            } else {
                dualGearState.gear = 1;
                dualGearState.rustReady = false;
                dualGearState.protocolVersion = Number(data?.protocolVersion || 0);
                dualGearState.version = String(data?.version || '');
                dualGearState.readOnlyFastEndpoints = false;
                dualGearState.capabilities = { charactersAllFast: false, chatTailFast: false };
                dualGearState.fallbackReason = 'invalid-payload';
            }
            return getDualGearState();
        } catch (_) {
            const elapsed = (typeof performance !== 'undefined' ? performance.now() : Date.now()) - t0;
            dualGearState.probeMs = Number(elapsed.toFixed(2));
            dualGearState.probed = true;
            dualGearState.gear = 1;
            dualGearState.rustReady = false;
            dualGearState.readOnlyFastEndpoints = false;
            dualGearState.capabilities = { charactersAllFast: false, chatTailFast: false };
            dualGearState.fallbackReason = timedOut ? 'timeout' : 'network-error';
            return getDualGearState();
        } finally {
            if (timer !== null) clearTimeout(timer);
            if (gearProbePromise === run) {
                gearProbePromise = null;
            }
        }
    })();

    gearProbePromise = run;
    return run;
}

let scrollerInstance = null;
let unifiedObserverInstance = null;
let assetHoisterInstance = null;
let compositorGuardInstance = null;
let canvasThrottlerInstance = null;
let iframePoolInstance = null;

const vaultClient = new VaultClient({
    storagePreference: 'memory',
    codecPreference: 'lz4',
    arenaMaxBytes: 32 * 1024 * 1024,
});

const rehydrationGuard = new RehydrationGuard({
    getOriginalFetch: () => originalFetch,
    vaultClient,
});

let isInterceptorEnabled = true;
let isScrollerEnabled = true;
let isAssetHoisterEnabled = true;
let isCompositorGuardEnabled = true;
let isCanvasThrottlerEnabled = true;
let isIframePoolEnabled = true;

let totalStrippedBytes = 0;
let totalInterceptedChats = 0;
let totalInterceptedCards = 0;

const STORAGE_STRIPPED_BYTES = 'st_rust_total_stripped_bytes';
const STORAGE_INTERCEPTED_CARDS = 'st_rust_total_cards';
const STORAGE_INTERCEPTED_CHATS = 'st_rust_total_chats';
const STORAGE_VAULT_CODEC = 'st_rust_vault_codec';
const STORAGE_DOM_VIRTUAL_MODE = 'st_rust_dom_virtual_mode';

function loadSavedDomVirtualMode() {
    try {
        if (typeof localStorage !== 'undefined') {
            const v = localStorage.getItem(STORAGE_DOM_VIRTUAL_MODE);
            if (v === 'content-visibility' || v === 'detach') return v;
        }
    } catch (_) {}
    return 'detach';
}

function saveDomVirtualMode(mode) {
    const normalized = mode === 'content-visibility' ? 'content-visibility' : 'detach';
    try {
        if (typeof localStorage !== 'undefined') {
            localStorage.setItem(STORAGE_DOM_VIRTUAL_MODE, normalized);
        }
    } catch (_) {}
    return normalized;
}

let domVirtualMode = loadSavedDomVirtualMode();

function loadSavedCodecPreference() {
    try {
        if (typeof localStorage !== 'undefined') {
            const v = localStorage.getItem(STORAGE_VAULT_CODEC);
            if (v === 'lz4' || v === 'zstd') return v;
        }
    } catch (_) {}
    return 'lz4';
}

function saveCodecPreference(pref) {
    try {
        if (typeof localStorage !== 'undefined') {
            localStorage.setItem(STORAGE_VAULT_CODEC, pref === 'lz4' ? 'lz4' : 'zstd');
        }
    } catch (_) {}
}

/**
 * Restores telemetry values from sessionStorage to persist across page reloads.
 */
function loadTelemetryStorage() {
    try {
        const savedCodec = loadSavedCodecPreference();
        vaultClient.codecPreference = savedCodec;
        vaultClient.lastStats.codecPreference = savedCodec;
        domVirtualMode = loadSavedDomVirtualMode();
        if (typeof sessionStorage !== 'undefined') {
            const b = sessionStorage.getItem(STORAGE_STRIPPED_BYTES);
            const c = sessionStorage.getItem(STORAGE_INTERCEPTED_CARDS);
            const ch = sessionStorage.getItem(STORAGE_INTERCEPTED_CHATS);
            if (b) totalStrippedBytes = parseInt(b, 10) || 0;
            if (c) totalInterceptedCards = parseInt(c, 10) || 0;
            if (ch) totalInterceptedChats = parseInt(ch, 10) || 0;
        }
    } catch (_) {}
}

/**
 * Persists telemetry values into sessionStorage.
 */
function saveTelemetryStorage() {
    try {
        if (typeof sessionStorage !== 'undefined') {
            sessionStorage.setItem(STORAGE_STRIPPED_BYTES, totalStrippedBytes.toString());
            sessionStorage.setItem(STORAGE_INTERCEPTED_CARDS, totalInterceptedCards.toString());
            sessionStorage.setItem(STORAGE_INTERCEPTED_CHATS, totalInterceptedChats.toString());
        }
    } catch (_) {}
}

/**
 * Resolves the active SillyTavern characters array across standard globals and module context.
 *
 * @returns {Array}
 */
function getActiveCharactersArray() {
    if (typeof SillyTavern !== 'undefined' && SillyTavern.getContext) {
        try {
            const ctx = SillyTavern.getContext();
            if (ctx) {
                if (Array.isArray(ctx.characters)) return ctx.characters;
                if (typeof ctx.getCharacters === 'function') return ctx.getCharacters() || [];
            }
        } catch (_) {}
    }
    if (typeof window !== 'undefined') {
        if (Array.isArray(window.characters)) return window.characters;
        if (window.SillyTavern && window.SillyTavern.getContext) {
            try {
                const ctx = window.SillyTavern.getContext();
                if (ctx && Array.isArray(ctx.characters)) return ctx.characters;
            } catch (_) {}
        }
    }
    return [];
}

/**
 * Actively scans and prunes unneeded raw JSON metadata from character objects in V8 memory
 * after safely capturing originals in RehydrationGuard.
 */
function pruneCharactersInMemory() {
    let newlyPrunedBytes = 0;
    const chars = getActiveCharactersArray();

    if (Array.isArray(chars) && chars.length > 0) {
        for (let i = 0; i < chars.length; i++) {
            const charObj = chars[i];
            if (!charObj) continue;

            if (typeof charObj.json_data === 'string' && charObj.json_data.length > 1000) {
                rehydrationGuard.captureCharacter(charObj);
                const len = charObj.json_data.length;
                totalStrippedBytes += len;
                totalInterceptedCards++;
                newlyPrunedBytes += len;

                debugLog(`Pruned ${(len / (1024 * 1024)).toFixed(2)} MB json_data from "${charObj.name || ('chara_' + i)}" directly in RAM.`);
                charObj.json_data = "";
                charObj.__st_rust_stripped = true;
            }

            if (charObj.data && typeof charObj.data.json_data === 'string' && charObj.data.json_data.length > 1000) {
                const len = charObj.data.json_data.length;
                totalStrippedBytes += len;
                newlyPrunedBytes += len;
                charObj.data.json_data = "";
            }
        }
    }

    if (newlyPrunedBytes > 0) {
        saveTelemetryStorage();
        updateTelemetryUI();
    }
}

function isResponseOk(res) {
    if (!res) return false;
    if (typeof res.ok === 'boolean') return res.ok;
    const st = Number(res.status);
    return Number.isFinite(st) ? st >= 200 && st < 300 : true;
}

function resolveFetchUrl(resource) {
    if (typeof resource === 'string') return resource;
    if (resource && typeof resource.url === 'string') return resource.url;
    return '';
}

function tryParseJsonBody(body) {
    if (typeof body !== 'string') return null;
    try {
        return JSON.parse(body);
    } catch (_) {
        return null;
    }
}

function createJsonResponse(payloadObj, originalResponse) {
    let headers;
    if (typeof Headers !== 'undefined') {
        headers = new Headers(originalResponse.headers || {});
        headers.delete('content-length');
        headers.delete('content-encoding');
        headers.set('content-type', 'application/json; charset=utf-8');
    } else {
        headers = { ...(originalResponse.headers || {}) };
        for (const key of Object.keys(headers)) {
            const lower = key.toLowerCase();
            if (lower === 'content-length' || lower === 'content-encoding') {
                delete headers[key];
            }
        }
        headers['Content-Type'] = 'application/json; charset=utf-8';
    }
    return new Response(JSON.stringify(payloadObj), {
        status: originalResponse.status,
        statusText: originalResponse.statusText,
        headers,
    });
}

let activeHydrationEpoch = 0;
const inflightHydrations = new Map();

function getActiveStContext() {
    if (typeof SillyTavern !== 'undefined' && SillyTavern.getContext) {
        try {
            const ctx = SillyTavern.getContext();
            if (ctx) return ctx;
        } catch (_) {}
    }
    if (typeof window !== 'undefined') {
        if (window.SillyTavern && window.SillyTavern.getContext) {
            try {
                const ctx = window.SillyTavern.getContext();
                if (ctx) return ctx;
            } catch (_) {}
        }
        return window;
    }
    return null;
}

function hasStrippedColdSubtrees(charObj) {
    if (!charObj || !charObj.data || typeof charObj.data !== 'object') return false;
    const d = charObj.data;
    return (
        d.character_book === '__ST_RUST_STRIPPED__' ||
        Boolean(d.extensions && (
            d.extensions.tavern_helper === '__ST_RUST_STRIPPED__' ||
            d.extensions.regex_scripts === '__ST_RUST_STRIPPED__'
        ))
    );
}

function findGroupByChatOrId(groupsList, chatOrGroupId, activeGroupId) {
    if (!Array.isArray(groupsList)) return null;
    for (let i = 0; i < groupsList.length; i++) {
        const g = groupsList[i];
        if (!g) continue;
        if (activeGroupId !== undefined && activeGroupId !== null && activeGroupId !== '' && String(g.id) === String(activeGroupId)) {
            return g;
        }
        if (chatOrGroupId && (String(g.id) === String(chatOrGroupId) || g.chat_id === chatOrGroupId || (Array.isArray(g.chats) && g.chats.includes(chatOrGroupId)))) {
            return g;
        }
    }
    return null;
}

function getActiveProtectedAvatars(overrideAvatar = null) {
    const protectedSet = new Set();
    if (overrideAvatar) protectedSet.add(String(overrideAvatar));

    const ctx = getActiveStContext();
    const chars = getActiveCharactersArray();
    if (ctx && Array.isArray(chars)) {
        if (ctx.groupId !== undefined && ctx.groupId !== null && ctx.groupId !== '') {
            const group = findGroupByChatOrId(ctx.groups, ctx.chatId, ctx.groupId);
            if (group && Array.isArray(group.members)) {
                for (const member of group.members) {
                    const mChar = chars.find(c => c && (c.avatar === member || c.name === member));
                    const k = mChar ? rehydrationGuard.getCharacterKey(mChar) : '';
                    if (k) protectedSet.add(k);
                }
            }
        }
        if (ctx.characterId !== undefined && ctx.characterId !== null && ctx.characterId !== '') {
            const c = chars[Number(ctx.characterId)];
            const k = c ? rehydrationGuard.getCharacterKey(c) : '';
            if (k && !overrideAvatar) protectedSet.add(k);
        }
    }
    return protectedSet;
}

async function ensureActiveCharacterHydrated(avatar, options = {}) {
    const key = String(avatar || '').trim();
    if (!key) return false;
    const keepOthers = Boolean(options && options.keepOthers);
    const chars = getActiveCharactersArray();
    const target = Array.isArray(chars) ? chars.find(c => rehydrationGuard.getCharacterKey(c) === key) : null;
    if (!target) return false;

    const myEpoch = keepOthers ? activeHydrationEpoch : ++activeHydrationEpoch;

    if (!keepOthers) {
        const protectedSet = getActiveProtectedAvatars(key);
        if (
            rehydrationGuard.activeHydratedAvatar &&
            rehydrationGuard.activeHydratedAvatar !== key &&
            !protectedSet.has(rehydrationGuard.activeHydratedAvatar)
        ) {
            const prev = chars.find(c => rehydrationGuard.getCharacterKey(c) === rehydrationGuard.activeHydratedAvatar);
            if (prev) rehydrationGuard.reStripCharacterColdFields(prev);
        }
    }

    if (!hasStrippedColdSubtrees(target)) {
        if (!keepOthers && myEpoch === activeHydrationEpoch) {
            rehydrationGuard.activeHydratedAvatar = key;
        }
        return false;
    }

    let promise = inflightHydrations.get(key);
    if (!promise) {
        const fetchFn = originalFetch || (typeof window !== 'undefined' && typeof window.fetch === 'function' ? window.fetch.bind(window) : null);
        promise = rehydrationGuard
            .hydrateCharacterColdFields(target, fetchFn)
            .finally(() => {
                if (inflightHydrations.get(key) === promise) {
                    inflightHydrations.delete(key);
                }
            });
        inflightHydrations.set(key, promise);
    }

    const hydrated = await promise;

    if (!keepOthers) {
        if (myEpoch === activeHydrationEpoch) {
            rehydrationGuard.activeHydratedAvatar = key;
        } else if (rehydrationGuard.activeHydratedAvatar !== key && !getActiveProtectedAvatars().has(key)) {
            rehydrationGuard.reStripCharacterColdFields(target);
        }
    } else if (!rehydrationGuard.activeHydratedAvatar) {
        rehydrationGuard.activeHydratedAvatar = key;
    }

    return hydrated;
}

async function ensureGroupMembersHydrated(chatOrGroupId = null) {
    const ctx = getActiveStContext();
    const chars = getActiveCharactersArray();
    if (!ctx || !Array.isArray(ctx.groups) || !Array.isArray(chars)) return false;

    const group = findGroupByChatOrId(ctx.groups, chatOrGroupId || ctx.chatId, ctx.groupId);
    if (!group || !Array.isArray(group.members) || group.members.length === 0) return false;

    const myEpoch = ++activeHydrationEpoch;
    const memberKeys = [];
    for (const member of group.members) {
        const mChar = chars.find(c => c && (c.avatar === member || c.name === member));
        const k = mChar ? rehydrationGuard.getCharacterKey(mChar) : '';
        if (k) memberKeys.push(k);
    }
    if (memberKeys.length === 0) return false;

    const results = await Promise.all(
        memberKeys.map(k => ensureActiveCharacterHydrated(k, { keepOthers: true }).catch(() => false))
    );
    if (myEpoch === activeHydrationEpoch && !rehydrationGuard.activeHydratedAvatar) {
        rehydrationGuard.activeHydratedAvatar = memberKeys[0];
    }
    return results.some(Boolean);
}

async function ensureCurrentSelectionHydrated() {
    const ctx = getActiveStContext();
    if (!ctx) return false;
    if (ctx.groupId !== undefined && ctx.groupId !== null && ctx.groupId !== '') {
        return ensureGroupMembersHydrated(ctx.chatId || ctx.groupId);
    }
    if (ctx.characterId !== undefined && ctx.characterId !== null && ctx.characterId !== '') {
        const chars = getActiveCharactersArray();
        const curChar = Array.isArray(chars) ? chars[Number(ctx.characterId)] : null;
        const av = curChar ? rehydrationGuard.getCharacterKey(curChar) : '';
        if (av) return ensureActiveCharacterHydrated(av);
    }
    return false;
}

function getActiveChatArray() {
    const ctx = getActiveStContext();
    if (ctx && Array.isArray(ctx.chat)) {
        return ctx.chat;
    }
    if (typeof window !== 'undefined' && Array.isArray(window.chat)) {
        return window.chat;
    }
    return null;
}

async function handleCharacterReadResponse(fetchCtx, args, init) {
    const resource = args && args[0];
    const url = resolveFetchUrl(resource);
    const isSingleChar = url.includes('/api/characters/get');

    if (!isSingleChar) {
        await probeDualGearStatus();
        if (dualGearState.gear === 2 && dualGearState.capabilities.charactersAllFast) {
            const t0 = typeof performance !== 'undefined' ? performance.now() : Date.now();
            try {
                const fastRes = await originalFetch.call(fetchCtx, GEAR_CHARACTERS_ALL_FAST_URL, {
                    method: 'POST',
                    headers: buildForwardedJsonHeaders(init, resource),
                    body: (init && init.body) !== undefined ? init.body : '{}',
                    credentials: (init && init.credentials) || 'same-origin',
                });
                if (isResponseOk(fastRes)) {
                    const hdrScanMs = fastRes.headers && typeof fastRes.headers.get === 'function'
                        ? Number(fastRes.headers.get('x-st-rust-scan-ms'))
                        : NaN;
                    const wallMs = (typeof performance !== 'undefined' ? performance.now() : Date.now()) - t0;
                    dualGearState.charactersAllFastHits++;
                    dualGearState.lastFastScanMs = Number.isFinite(hdrScanMs) && hdrScanMs > 0
                        ? hdrScanMs
                        : Number(wallMs.toFixed(2));
                    updateTelemetryUI();
                    return fastRes;
                }
                dualGearState.charactersAllFastFallbacks++;
                dualGearState.gear = 1;
                dualGearState.rustReady = false;
                dualGearState.fallbackReason = `characters-all-fast-http-${fastRes ? fastRes.status : 'none'}`;
            } catch (_) {
                dualGearState.charactersAllFastFallbacks++;
                dualGearState.gear = 1;
                dualGearState.rustReady = false;
                dualGearState.fallbackReason = 'characters-all-fast-error';
            }
            updateTelemetryUI();
        }
    }

    const response = await originalFetch.apply(fetchCtx, args);
    if (!isResponseOk(response)) return response;

    const reqBody = tryParseJsonBody(init && init.body);
    const reqAvatar = reqBody ? (reqBody.avatar_url || reqBody.avatar || '') : '';

    if (vaultClient.isSupported() && response.body && typeof response.body.getReader === 'function') {
        try {
            const workerReady = await vaultClient.ensureReady();
            if (workerReady) {
                const scrubFlags = isSingleChar
                    ? (1 | 256) // Strip only duplicated json_data on active card unshallow; keep active card subtrees ready
                    : (1 | 32 | 256); // D41: Strip json_data + character_book only; keep tavern_helper (MVU) & regex_scripts native on Gear 1
                const streamed = await vaultClient.streamResponse(
                    response,
                    {
                        mode: 'CHAR_LIST',
                        scrubFlags,
                        coldThresholdBytes: 512,
                        dedupCharSubtrees: !isSingleChar,
                        isFullGallery: !isSingleChar,
                        bootFastLz4: !isSingleChar,
                        avatar: reqAvatar,
                    },
                    (stats) => {
                        if (stats) {
                            totalStrippedBytes += stats.deltaStrippedBytes || 0;
                            const count = Array.isArray(stats.strippedAvatars) && stats.strippedAvatars.length > 0
                                ? stats.strippedAvatars.length
                                : (stats.strippedBlobs > 0 ? 1 : 0);
                            totalInterceptedCards += count;
                            if (Array.isArray(stats.strippedAvatars)) {
                                rehydrationGuard.registerKnownStrippedAvatars(stats.strippedAvatars, true);
                            } else if (reqAvatar && stats.strippedBlobs > 0) {
                                rehydrationGuard.registerKnownStrippedAvatars([reqAvatar], true);
                            }
                            saveTelemetryStorage();
                            updateTelemetryUI();
                        }
                    }
                );
                if (streamed) {
                    return streamed;
                }
            }
        } catch (err) {
            debugLog('Worker streaming /api/characters failed before commit, using fallback:', err);
        }
    }

    try {
        const cloned = response.clone();
        const data = await cloned.json();
        let modified = false;

        const pruneCard = (charObj) => {
            if (charObj && typeof charObj.json_data === 'string' && charObj.json_data.length > 1000) {
                rehydrationGuard.captureCharacter(charObj);
                const strippedLen = charObj.json_data.length;
                totalStrippedBytes += strippedLen;
                totalInterceptedCards++;

                debugLog(`Intercepted and pruned ${(strippedLen / (1024 * 1024)).toFixed(2)} MB json_data from "${charObj.name || 'chara'}".`);
                charObj.json_data = "";
                charObj.__st_rust_stripped = true;
                modified = true;
            }
        };

        if (Array.isArray(data)) {
            data.forEach(item => pruneCard(item));
        } else {
            const charObj = (data && data.character) ? data.character : data;
            pruneCard(charObj);
        }

        if (modified) {
            saveTelemetryStorage();
            updateTelemetryUI();

            return createJsonResponse(data, response);
        }
    } catch (err) {
        console.warn('[ST-Rust] Error intercepting character payload (pass-through active):', err);
    }
    return response;
}

async function processLoadedChatResponse(response, chatKey, { allowPrune = true } = {}) {
    if (!allowPrune || !isResponseOk(response)) return response;

    if (vaultClient.isSupported() && response.body && typeof response.body.getReader === 'function') {
        try {
            const workerReady = await vaultClient.ensureReady();
            if (workerReady) {
                const isMvhActive = typeof window !== 'undefined' && Boolean(window.MultiverseHypervisor);
                const streamed = await vaultClient.streamResponse(
                    response,
                    {
                        mode: 'CHAT_LOAD',
                        coldThresholdBytes: 4096,
                        keepLastMessages: 15,
                        expectedTotalMessages: 0,
                        chatKey,
                        hydrateLine0MaxBytes: isMvhActive ? 64 * 1024 * 1024 : 4 * 1024 * 1024,
                    },
                    (stats) => {
                        totalInterceptedChats++;
                        if (stats && stats.deltaStrippedBytes) {
                            totalStrippedBytes += stats.deltaStrippedBytes;
                        }
                        rehydrationGuard.markStrippedChat(chatKey);
                        saveTelemetryStorage();
                        updateTelemetryUI();
                    }
                );
                if (streamed) {
                    return streamed;
                }
            }
        } catch (err) {
            debugLog('Worker streaming chat response failed before commit, using fallback:', err);
        }
    }

    try {
        const cloned = response.clone();
        const chatArray = await cloned.json();

        if (Array.isArray(chatArray) && chatArray.length > 0) {
            totalInterceptedChats++;
            saveTelemetryStorage();

            rehydrationGuard.captureChat(chatKey, chatArray, {
                snapshotLine0: true,
                hasProxiedVariables: false,
            });

            return createJsonResponse(chatArray, response);
        }
    } catch (err) {
        console.warn('[ST-Rust] Error intercepting chat payload (pass-through active):', err);
    }
    return response;
}

async function enforceSingleActiveChatHeap(nextChatKey, activeAvatar = '') {
    const normalizedKey = String(nextChatKey || '').trim();
    if (normalizedKey && activeChatKeyTracked && normalizedKey !== activeChatKeyTracked) {
        if (iframePoolInstance) {
            iframePoolInstance.clearSnapshots();
        }
    }
    const res = await rehydrationGuard.enforceSingleActiveChat(normalizedKey, { activeAvatar });
    if (normalizedKey) {
        activeChatKeyTracked = normalizedKey;
    }
    return res;
}

async function handleChatGetResponse(fetchCtx, args, init) {
    if (scrollerInstance) scrollerInstance.beginChatLoad();
    if (iframePoolInstance) iframePoolInstance.clearSnapshots();

    const reqBody = tryParseJsonBody(init && init.body);
    const avatarUrl = reqBody ? (reqBody.avatar_url || '') : '';
    const chatKey = reqBody
        ? `${reqBody.avatar_url || reqBody.ch_name || ''}::${reqBody.file_name || ''}`
        : 'active_chat';

    await enforceSingleActiveChatHeap(chatKey, avatarUrl).catch(() => {});

    const hydrateCharPromise = avatarUrl
        ? ensureActiveCharacterHydrated(avatarUrl).catch(() => false)
        : Promise.resolve(false);

    const [response] = await Promise.all([
        originalFetch.apply(fetchCtx, args),
        hydrateCharPromise,
    ]);

    return processLoadedChatResponse(response, chatKey, { allowPrune: isInterceptorEnabled });
}

async function handleGroupChatGetResponse(fetchCtx, args, init) {
    if (scrollerInstance) scrollerInstance.beginChatLoad();
    if (iframePoolInstance) iframePoolInstance.clearSnapshots();

    const reqBody = tryParseJsonBody(init && init.body);
    const chatId = reqBody && reqBody.id ? String(reqBody.id) : '';
    const chatKey = chatId ? `group::${chatId}` : 'active_chat';

    await enforceSingleActiveChatHeap(chatKey, '').catch(() => {});

    const hydrateGroupPromise = ensureGroupMembersHydrated(chatId || null).catch(() => false);
    const [response] = await Promise.all([
        originalFetch.apply(fetchCtx, args),
        hydrateGroupPromise,
    ]);

    return processLoadedChatResponse(response, chatKey, { allowPrune: isInterceptorEnabled });
}

async function handleCharacterEditRequest(fetchCtx, resource, init) {
    const guardResult = await rehydrationGuard.guardCharacterEditInit(init, originalFetch);
    const response = await originalFetch.call(fetchCtx, resource, init);
    if (isResponseOk(response) && guardResult.avatar) {
        rehydrationGuard.invalidateCharacter(guardResult.avatar, { keepKnownFlag: true });
    }
    return response;
}

async function handleCharacterMergeAttributes(fetchCtx, resource, init) {
    await rehydrationGuard.guardCharacterMergeAttributesInit(init, originalFetch);
    const reqObj = tryParseJsonBody(init && init.body);
    const response = await originalFetch.call(fetchCtx, resource, init);
    if (isResponseOk(response) && reqObj) {
        if (Array.isArray(reqObj.avatars)) {
            if (reqObj.avatars.length === 0) {
                rehydrationGuard.clearCharacterCache({ keepKnownFlag: true });
            } else {
                for (const av of reqObj.avatars) {
                    rehydrationGuard.invalidateCharacter(av, { keepKnownFlag: true });
                }
            }
        } else if (reqObj.avatar) {
            rehydrationGuard.applyMergeAttributes(reqObj.avatar, reqObj);
        }
    }
    return response;
}

/**
 * Installs synchronous fetch interceptor for character loading, editing, and chat persistence.
 * Safe to invoke synchronously at module top-level before WASM finishes instantiating.
 */
function initNetworkInterceptor() {
    if (typeof window === 'undefined' || typeof window.fetch !== 'function') return;
    if (window.fetch.__stRustWrapped && window.fetch === wrappedFetchFn) return;

    originalFetch = window.fetch;

    const saveQueueByUrl = new Map();
    const enqueueChatSave = (queueKey, fn) => {
        const prev = saveQueueByUrl.get(queueKey) || Promise.resolve();
        const run = prev.then(fn, fn);
        saveQueueByUrl.set(queueKey, run.catch(() => {}));
        return run;
    };

    const wrappedFetch = async function (resource, init) {
        const fetchCtx = (this && this !== wrappedFetch) ? this : (typeof window !== 'undefined' ? window : globalThis);
        const url = resolveFetchUrl(resource);

        if (url.includes('/api/characters/edit')) {
            if (isInterceptorEnabled || rehydrationGuard.hasTrackedStrippedCharacters()) {
                return handleCharacterEditRequest(fetchCtx, resource, init);
            }
            return originalFetch.apply(fetchCtx, arguments);
        }

        if (url.includes('/api/characters/merge-attributes')) {
            if (isInterceptorEnabled || rehydrationGuard.hasTrackedStrippedCharacters()) {
                return handleCharacterMergeAttributes(fetchCtx, resource, init);
            }
            return originalFetch.apply(fetchCtx, arguments);
        }

        if (url.includes('/api/characters/delete') || url.includes('/api/characters/rename')) {
            if (isInterceptorEnabled || rehydrationGuard.hasTrackedStrippedCharacters()) {
                const reqObj = tryParseJsonBody(init && init.body);
                const response = await originalFetch.apply(fetchCtx, arguments);
                if (isResponseOk(response) && reqObj) {
                    rehydrationGuard.invalidateCharacter(reqObj.avatar_url || reqObj.avatar);
                }
                return response;
            }
            return originalFetch.apply(fetchCtx, arguments);
        }

        if (url.includes('/api/characters/import')) {
            if (isInterceptorEnabled || rehydrationGuard.hasTrackedStrippedCharacters()) {
                let preservedAvatar = '';
                if (typeof FormData !== 'undefined' && init && init.body instanceof FormData) {
                    const pName = String(init.body.get('preserved_name') || '').trim();
                    if (pName) {
                        preservedAvatar = pName.endsWith('.png') ? pName : `${pName}.png`;
                    }
                }
                const response = await originalFetch.apply(fetchCtx, arguments);
                if (isResponseOk(response)) {
                    try {
                        const data = await response.clone().json();
                        if (data && data.file_name) {
                            const fName = String(data.file_name).trim();
                            const importedAvatar = fName.endsWith('.png') ? fName : `${fName}.png`;
                            rehydrationGuard.invalidateCharacter(importedAvatar);
                        }
                    } catch (_) {}
                    if (preservedAvatar) {
                        rehydrationGuard.invalidateCharacter(preservedAvatar);
                    }
                    updateTelemetryUI();
                }
                return response;
            }
            return originalFetch.apply(fetchCtx, arguments);
        }

        if (url.includes('/api/chats/delete') || url.includes('/api/chats/group/delete') || url.includes('/api/chats/rename')) {
            if (isInterceptorEnabled || rehydrationGuard.hasTrackedStrippedChats()) {
                const reqObj = tryParseJsonBody(init && init.body);
                const response = await originalFetch.apply(fetchCtx, arguments);
                if (isResponseOk(response) && reqObj) {
                    if (url.includes('/api/chats/group/delete')) {
                        await rehydrationGuard.evictChatByFile('group', reqObj.id || '');
                    } else if (url.includes('/api/chats/rename')) {
                        const scope = reqObj.is_group ? 'group' : (reqObj.avatar_url || '');
                        await rehydrationGuard.evictChatByFile(scope, reqObj.original_file || '');
                    } else {
                        await rehydrationGuard.evictChatByFile(reqObj.avatar_url || '', reqObj.chatfile || '');
                    }
                    updateTelemetryUI();
                }
                return response;
            }
            return originalFetch.apply(fetchCtx, arguments);
        }

        if (url.includes('/api/chats/save') || url.includes('/api/chats/group/save')) {
            const reqMeta = tryParseJsonBody(init && init.body);
            const saveKey = (reqMeta && (reqMeta.file_name || reqMeta.id || reqMeta.avatar_url))
                ? `${url}::${reqMeta.avatar_url || ''}::${reqMeta.file_name || reqMeta.id || ''}`
                : url;
            return enqueueChatSave(saveKey, async () => {
                if (isInterceptorEnabled || rehydrationGuard.hasTrackedStrippedChats()) {
                    await rehydrationGuard.guardChatSaveInit(init);
                }
                return originalFetch.call(fetchCtx, resource, init);
            });
        }

        if (url.includes('/api/tokenizers/') && isInterceptorEnabled) {
            return tokenCacheGuard.handleFetch(fetchCtx, resource, init, originalFetch);
        }

        // Always keep character subtrees hydrated across chat switches even after toggleInterceptor(false)
        if (url.includes('/api/chats/group/get')) {
            if (isInterceptorEnabled || rehydrationGuard.hasTrackedStrippedCharacters()) {
                return handleGroupChatGetResponse(fetchCtx, arguments, init);
            }
            return originalFetch.apply(fetchCtx, arguments);
        }

        if (url.includes('/api/chats/get')) {
            if (isInterceptorEnabled || rehydrationGuard.hasTrackedStrippedCharacters()) {
                return handleChatGetResponse(fetchCtx, arguments, init);
            }
            return originalFetch.apply(fetchCtx, arguments);
        }

        if (!isInterceptorEnabled) {
            return originalFetch.apply(fetchCtx, arguments);
        }

        if (url.includes('/api/characters/get') || url.includes('/api/characters/all')) {
            return handleCharacterReadResponse(fetchCtx, arguments, init);
        }

        return originalFetch.apply(fetchCtx, arguments);
    };

    wrappedFetch.__stRustWrapped = true;
    wrappedFetchFn = wrappedFetch;
    window.fetch = wrappedFetch;

    probeDualGearStatus().catch(() => {});
    tokenCacheGuard.setEnabled(isInterceptorEnabled);
    tokenCacheGuard.installJQueryHook();

    debugLog('Network Fetch & Tokenizer Interceptor registered synchronously.');
}

/**
 * Injects the extension settings drawer and control panel into SillyTavern UI.
 */
function installSettingsDrawer() {
    if (typeof document === 'undefined') return;
    if (document.getElementById('st-rust-accelerator-drawer')) return;

    const container = document.querySelector('#extensions_settings') || document.querySelector('#rm_extensions_block') || document.body;
    if (!container) {
        setTimeout(installSettingsDrawer, 1000);
        return;
    }

    const currentPoolMax = iframePoolInstance ? iframePoolInstance.getStats().maxActiveSlots : 4;
    const drawer = document.createElement('div');
    drawer.id = 'st-rust-accelerator-drawer';
    drawer.className = 'inline-drawer st-rust-drawer';
    drawer.innerHTML = `
        <div class="inline-drawer-toggle inline-drawer-header">
            <b>🚀 ST Rust Accelerator v4.0.2 (Dual-Gear Zero-ROM Rust Hypervisor)</b>
            <div class="inline-drawer-icon fa-solid fa-circle-chevron-down down"></div>
        </div>
        <div class="inline-drawer-content" style="padding: 10px; font-size: 0.9em; display: none;">
            <div class="st-rust-v3-panel">
                <div style="display: flex; justify-content: space-between; align-items: center; margin-bottom: 6px; gap: 6px;">
                    <span><b>Runtime Engine:</b></span>
                    <span id="st-rust-server-badge" style="padding: 3px 8px; border-radius: 4px; background: #15803d; color: #fff; font-size: 0.82em; font-weight: bold;">🟢 Gear 1: Pure WASM SIMD (Zero-ROM)</span>
                </div>
                <div id="st-rust-server-desc" style="font-size: 0.82em; opacity: 0.88; line-height: 1.4;">
                    1-Click Pure WASM simd128 + In-Memory LZ4 Ring Arena (&lt;= 32 MiB, 0.00 MB ROM). Đang dò tùy chọn Server Plugin Gear 2...
                </div>
            </div>

            <div class="st-rust-v3-toggle-row">
                <label class="st-rust-v3-toggle-label">
                    <input type="checkbox" id="st-rust-toggle-interceptor" ${isInterceptorEnabled ? 'checked' : ''}>
                    <span><b>1. Dual-Gear Stream, In-Memory LZ4 Arena &amp; Token Cache</b></span>
                </label>
                <label style="display: flex; align-items: center; gap: 4px; font-size: 0.85em;" title="Chuẩn nén In-Memory Ring Arena: LZ4 (mặc định v4 >2 GB/s) hoặc Zstd (tương thích)">
                    <span>Codec:</span>
                    <select id="st-rust-codec-select" style="padding: 2px 6px; border-radius: 4px; background: rgba(15,23,42,0.85); color: inherit; border: 1px solid rgba(148,163,184,0.35);">
                        <option value="lz4" ${vaultClient.codecPreference === 'lz4' ? 'selected' : ''}>LZ4</option>
                        <option value="zstd" ${vaultClient.codecPreference === 'zstd' ? 'selected' : ''}>Zstd</option>
                    </select>
                </label>
            </div>

            <div class="st-rust-v3-toggle-row">
                <label class="st-rust-v3-toggle-label">
                    <input type="checkbox" id="st-rust-toggle-scroller" ${isScrollerEnabled ? 'checked' : ''}>
                    <span><b>2. ResizeObserver Virtual Scroller</b> <small style="opacity: 0.8;">(18 tin + Anchoring)</small></span>
                </label>
                <label style="display: flex; align-items: center; gap: 4px; font-size: 0.85em;" title="Chế độ ảo hóa DOM: Detach (mặc định, giữ 18 tin trong DOM) hoặc Content-Vis (giữ nguyên DOM cho extension khác)">
                    <span>Mode:</span>
                    <select id="st-rust-virtual-mode-select" style="padding: 2px 6px; border-radius: 4px; background: rgba(15,23,42,0.85); color: inherit; border: 1px solid rgba(148,163,184,0.35);">
                        <option value="detach" ${domVirtualMode === 'detach' ? 'selected' : ''}>Detach</option>
                        <option value="content-visibility" ${domVirtualMode === 'content-visibility' ? 'selected' : ''}>Content-Vis</option>
                    </select>
                </label>
            </div>

            <div class="st-rust-v3-toggle-row">
                <label class="st-rust-v3-toggle-label">
                    <input type="checkbox" id="st-rust-toggle-hoister" ${isAssetHoisterEnabled ? 'checked' : ''}>
                    <span><b>3. SIMD Hoister &amp; Shared CSSStyleSheet</b></span>
                </label>
            </div>

            <div class="st-rust-v3-toggle-row">
                <label class="st-rust-v3-toggle-label">
                    <input type="checkbox" id="st-rust-toggle-pool" ${isIframePoolEnabled ? 'checked' : ''}>
                    <span><b>4. 4-Slot Invisible Auto-Wake Pool</b></span>
                </label>
                <label style="display: flex; align-items: center; gap: 4px; font-size: 0.85em;" title="Số iframe sống tối đa (2..8)">
                    <span>Slots:</span>
                    <input type="number" id="st-rust-pool-max-slots" class="st-rust-v3-slots-input" min="2" max="8" value="${currentPoolMax}">
                </label>
            </div>

            <div class="st-rust-v3-toggle-row">
                <label class="st-rust-v3-toggle-label">
                    <input type="checkbox" id="st-rust-toggle-compositor" ${isCompositorGuardEnabled ? 'checked' : ''}>
                    <span><b>5. Deep CSS Compositor Guard</b></span>
                </label>
            </div>

            <div class="st-rust-v3-toggle-row" style="margin-bottom: 12px;">
                <label class="st-rust-v3-toggle-label">
                    <input type="checkbox" id="st-rust-toggle-canvas" ${isCanvasThrottlerEnabled ? 'checked' : ''}>
                    <span><b>6. Iframe-Only CanvasThrottler</b> <small style="opacity: 0.8;">(120Hz UI Guard)</small></span>
                </label>
            </div>

            <div class="st-rust-v3-panel" style="margin-bottom: 12px;">
                <div style="font-weight: bold; margin-bottom: 6px; color: #38bdf8;">📊 Telemetry Đo Lường Thực Tế v4.0.2 (100% Runtime):</div>
                <div class="st-rust-v3-telemetry-grid">
                    <div>• Dữ liệu cắt tỉa: <b id="st-rust-stat-stripped" style="color: #4ade80;">0.00 MB</b></div>
                    <div>• Card / Chat bóc tách: <b id="st-rust-stat-cards">0 / 0</b></div>
                    <div class="st-rust-v3-telemetry-span2">• ROM Disk Used (OPFS/IDB): <b id="st-rust-stat-rom" style="color: #4ade80;">0.00 MB (0 B)</b></div>
                    <div class="st-rust-v3-telemetry-span2">• In-Memory LZ4 Ring Arena: <b id="st-rust-stat-vault" style="color: #4ade80;">Chờ khởi tạo</b></div>
                    <div class="st-rust-v3-telemetry-span2">• Re-hydration Guard: <b id="st-rust-stat-rehydration" style="color: #38bdf8;">0</b></div>
                    <div class="st-rust-v3-telemetry-span2">• Worldbook Active Pre-Filter &amp; Token Cache: <b id="st-rust-stat-worldbook" style="color: #a78bfa;">0</b></div>
                    <div class="st-rust-v3-telemetry-span2">• SIMD Hoister &amp; 4-Slot Invisible Auto-Wake Pool: <b id="st-rust-stat-hoister-pool" style="color: #fbbf24;">0</b></div>
                    <div class="st-rust-v3-telemetry-span2">• UnifiedChatObserver: <b id="st-rust-stat-observer" style="color: #38bdf8;">0 subs, 0 text-stream skipped</b></div>
                    <div>• DOM #chat: <b id="st-rust-stat-dom">0</b></div>
                    <div>• WASM simd128: <b id="st-rust-stat-wasm" style="color: #4ade80;">Đang nạp</b></div>
                    <div>• Compositor Guard: <b id="st-rust-stat-hud" style="color: #4ade80;">0</b></div>
                    <div>• Canvas Throttler: <b id="st-rust-stat-canvas-mode" style="color: #38bdf8;">NONE (Iframe-Only rAF)</b></div>
                    <div class="st-rust-v3-telemetry-span2">• Frame Canvas tiết kiệm: <b id="st-rust-stat-frames-saved" style="color: #4ade80;">0 frames</b></div>
                </div>
            </div>

            <div style="display: flex; gap: 8px;">
                <button id="st-rust-btn-refresh" class="menu_button" style="flex: 1; padding: 6px 10px; cursor: pointer;">🔄 Làm Mới Số Liệu</button>
                <button id="st-rust-btn-check-server" class="menu_button" style="flex: 1; padding: 6px 10px; cursor: pointer;">⚡ Kiểm Tra Runtime</button>
            </div>
        </div>
    `;

    container.appendChild(drawer);

    const toggleHeader = drawer.querySelector('.inline-drawer-toggle');
    const content = drawer.querySelector('.inline-drawer-content');
    const icon = drawer.querySelector('.inline-drawer-icon');
    if (!toggleHeader || !content) return;

    toggleHeader.addEventListener('click', () => {
        if (typeof window.$ === 'undefined' || !window.$.fn || !window.$.fn.slideToggle) {
            const isHidden = content.style.display === 'none';
            content.style.display = isHidden ? 'block' : 'none';
            if (icon) {
                icon.classList.toggle('down', !isHidden);
                icon.classList.toggle('up', isHidden);
            }
        }
        setTimeout(() => {
            vaultClient.refreshStats().catch(() => {}).finally(() => updateTelemetryUI());
            checkServerStatus();
        }, 60);
    });

    const chkScroller = drawer.querySelector('#st-rust-toggle-scroller');
    chkScroller.addEventListener('change', (e) => {
        isScrollerEnabled = e.target.checked;
        if (scrollerInstance) scrollerInstance.setEnabled(isScrollerEnabled);
        debugLog(`Virtual Scroller toggled: ${isScrollerEnabled}`);
        updateTelemetryUI();
    });

    const selectVirtualMode = drawer.querySelector('#st-rust-virtual-mode-select');
    if (selectVirtualMode) {
        selectVirtualMode.addEventListener('change', (e) => {
            domVirtualMode = saveDomVirtualMode(e.target.value);
            if (scrollerInstance) scrollerInstance.setDomVirtualMode(domVirtualMode);
            debugLog(`Virtual Scroller mode changed: ${domVirtualMode}`);
            updateTelemetryUI();
        });
    }

    const chkInterceptor = drawer.querySelector('#st-rust-toggle-interceptor');
    chkInterceptor.addEventListener('change', (e) => {
        isInterceptorEnabled = e.target.checked;
        tokenCacheGuard.setEnabled(isInterceptorEnabled);
        debugLog(`Network Interceptor & Token Cache toggled: ${isInterceptorEnabled}`);
        updateTelemetryUI();
    });

    const selectCodec = drawer.querySelector('#st-rust-codec-select');
    if (selectCodec) {
        selectCodec.addEventListener('change', (e) => {
            const nextCodec = e.target.value === 'lz4' ? 'lz4' : 'zstd';
            saveCodecPreference(nextCodec);
            vaultClient.setCodecPreference(nextCodec).catch(() => {}).finally(() => updateTelemetryUI());
            debugLog(`OPFS Vault codec changed: ${nextCodec}`);
        });
    }

    const chkHoister = drawer.querySelector('#st-rust-toggle-hoister');
    chkHoister.addEventListener('change', (e) => {
        isAssetHoisterEnabled = e.target.checked;
        if (assetHoisterInstance) assetHoisterInstance.setEnabled(isAssetHoisterEnabled);
        debugLog(`Iframe Asset Hoister toggled: ${isAssetHoisterEnabled}`);
        updateTelemetryUI();
    });

    const chkPool = drawer.querySelector('#st-rust-toggle-pool');
    chkPool.addEventListener('change', (e) => {
        isIframePoolEnabled = e.target.checked;
        if (iframePoolInstance) iframePoolInstance.setEnabled(isIframePoolEnabled);
        debugLog(`Iframe Pool toggled: ${isIframePoolEnabled}`);
        updateTelemetryUI();
    });

    const inputPoolSlots = drawer.querySelector('#st-rust-pool-max-slots');
    inputPoolSlots.addEventListener('change', (e) => {
        const clamped = iframePoolInstance ? iframePoolInstance.setMaxActiveSlots(e.target.value) : clampPoolSlots(e.target.value);
        e.target.value = String(clamped);
        debugLog(`Iframe Pool maxActiveSlots updated: ${clamped}`);
        updateTelemetryUI();
    });

    const chkCompositor = drawer.querySelector('#st-rust-toggle-compositor');
    chkCompositor.addEventListener('change', (e) => {
        isCompositorGuardEnabled = e.target.checked;
        if (compositorGuardInstance) compositorGuardInstance.setEnabled(isCompositorGuardEnabled);
        debugLog(`Compositor Guard toggled: ${isCompositorGuardEnabled}`);
        updateTelemetryUI();
    });

    const chkCanvas = drawer.querySelector('#st-rust-toggle-canvas');
    chkCanvas.addEventListener('change', (e) => {
        isCanvasThrottlerEnabled = e.target.checked;
        if (canvasThrottlerInstance) canvasThrottlerInstance.setEnabled(isCanvasThrottlerEnabled);
        debugLog(`Canvas Throttler toggled: ${isCanvasThrottlerEnabled}`);
        updateTelemetryUI();
    });

    drawer.querySelector('#st-rust-btn-refresh').addEventListener('click', () => {
        vaultClient.refreshStats().catch(() => {}).finally(() => {
            pruneCharactersInMemory();
            updateTelemetryUI();
        });
    });

    drawer.querySelector('#st-rust-btn-check-server').addEventListener('click', () => {
        vaultClient.refreshStats().catch(() => {}).finally(() => {
            checkServerStatus();
            updateTelemetryUI();
        });
    });

    checkServerStatus();
    debugLog('Settings drawer v4.0.2 installed.');
}

/**
 * Updates telemetry data displayed within the Settings Drawer UI using 100% real runtime metrics.
 */
function updateTelemetryUI() {
    if (typeof document === 'undefined' || typeof document.getElementById !== 'function') return;
    const elStripped = document.getElementById('st-rust-stat-stripped');
    const elCards = document.getElementById('st-rust-stat-cards');
    const elRom = document.getElementById('st-rust-stat-rom');
    const elVault = document.getElementById('st-rust-stat-vault');
    const elRehydration = document.getElementById('st-rust-stat-rehydration');
    const elWorldbook = document.getElementById('st-rust-stat-worldbook');
    const elHoisterPool = document.getElementById('st-rust-stat-hoister-pool');
    const elObserver = document.getElementById('st-rust-stat-observer');
    const elDom = document.getElementById('st-rust-stat-dom');
    const elWasm = document.getElementById('st-rust-stat-wasm');
    const elHud = document.getElementById('st-rust-stat-hud');
    const elCanvasMode = document.getElementById('st-rust-stat-canvas-mode');
    const elFramesSaved = document.getElementById('st-rust-stat-frames-saved');
    const inputPoolSlots = document.getElementById('st-rust-pool-max-slots');

    const vStats = vaultClient.getStats();
    const rStats = rehydrationGuard.getStats();
    const wbStats = worldbookFastScanner.getStats();
    const tcStats = tokenCacheGuard.getStats();
    const hoistStats = assetHoisterInstance ? assetHoisterInstance.getStats() : null;
    const poolStats = iframePoolInstance ? iframePoolInstance.getStats() : null;
    const obsStats = unifiedObserverInstance ? unifiedObserverInstance.getStats() : null;

    if (elStripped) elStripped.textContent = `${(totalStrippedBytes / (1024 * 1024)).toFixed(2)} MB`;
    if (elCards) elCards.textContent = `${totalInterceptedCards} cards / ${totalInterceptedChats} chats`;
    if (elRom) {
        const romBytes = Number(vStats.romBytesUsed || 0);
        const romMb = (romBytes / (1024 * 1024)).toFixed(2);
        elRom.textContent = `${romMb} MB (${romBytes} B)`;
    }
    if (elWasm) {
        const linearMiB = ((vStats.linearMemoryBytes || 0) / (1024 * 1024)).toFixed(2);
        elWasm.textContent = vStats.ready
            ? `Worker WASM simd128 (${linearMiB} MiB, 0 Main-Thread WASM)`
            : (vStats.degraded ? 'Fallback JS' : 'Đang nạp');
    }

    if (elVault) {
        const backendName = vStats.storageBackend || (vStats.degraded ? 'degraded' : 'initializing');
        const capMiB = Math.round((vStats.arenaMaxBytes || vStats.opfsMaxCompressedBytes || 32 * 1024 * 1024) / (1024 * 1024));
        const isZeroRom = backendName === 'memory' || vStats.zeroRomMode;
        const capTag = isZeroRom ? ` [cap ${capMiB} MiB, 0 B ROM]` : '';
        const codecLabel = String(vStats.codecPreference || vaultClient.codecPreference || 'lz4').toUpperCase();
        const rawMb = ((vStats.totalRawBytes || 0) / (1024 * 1024)).toFixed(2);
        const compMb = ((vStats.totalCompressedBytes || 0) / (1024 * 1024)).toFixed(2);
        const blobs = vStats.blobsStored || 0;
        const dedup = vStats.dedupHits || 0;
        elVault.textContent = `${backendName}${capTag}/${codecLabel} | ${rawMb} MB -> ${compMb} MB | ${blobs} blobs (${dedup} dedup)`;
    }

    if (elRehydration) {
        const blocks = (rStats.failClosedEditBlocks || 0) + (rStats.failClosedChatSaveBlocks || 0);
        elRehydration.textContent =
            `Chars ${rStats.charactersRehydrated || 0} (+${rStats.activeCardSubtreeRehydrations || 0} subtree) | ` +
            `Chats ${rStats.chatsRehydrated || 0} (+${rStats.warmReadHydrations || 0} warm) | Blocks ${blocks}`;
    }

    if (elWorldbook) {
        const scanMs = Number(wbStats.lastPreFilterMs || wbStats.lastScanMs || 0).toFixed(2);
        elWorldbook.textContent =
            `Pre-Filter ${wbStats.preFilterRuns || 0} runs (skipped ${wbStats.preFilterSkippedEntries || 0} entries, ${scanMs} ms) | ` +
            `Tokens ${tcStats.cacheHits || 0} hits / ${tcStats.singleflightCoalesced || 0} coalesced`;
    }

    if (elHoisterPool) {
        const hDedup = hoistStats ? hoistStats.dedupedStyleSheets : 0;
        const hUnique = hoistStats ? hoistStats.cachedUniqueSheets : 0;
        const hTw = hoistStats ? hoistStats.hoistedTailwindFrames : 0;
        const hSimd = hoistStats ? ((hoistStats.simdWorkerRewrites || 0) + (hoistStats.simdCacheHits || 0)) : 0;
        const pLive = poolStats ? poolStats.activeLiveIframes : 0;
        const pMax = poolStats ? poolStats.maxActiveSlots : 4;
        const pSnap = poolStats ? poolStats.hibernatedSnapshots : 0;
        const pAutoWakes = poolStats ? (poolStats.autoWakesCompleted || 0) : 0;
        const pMs = poolStats ? Number(poolStats.lastRehydrateMs || 0).toFixed(1) : '0.0';
        elHoisterPool.textContent =
            `CSS ${hDedup} (${hUnique} uniq) | TW ${hTw} | SIMD ${hSimd} | Pool ${pLive}/${pMax} live (${pSnap} shadow, autoWakes ${pAutoWakes}, 0 badge, ${pMs} ms)`;
    }

    if (elObserver && obsStats) {
        elObserver.textContent = `${obsStats.subscriberCount} subs, ${obsStats.skippedTextStreamMutations} text-stream skipped`;
    }

    if (inputPoolSlots && poolStats && document.activeElement !== inputPoolSlots) {
        inputPoolSlots.value = String(poolStats.maxActiveSlots);
    }
    const selectVirtualMode = document.getElementById('st-rust-virtual-mode-select');
    if (selectVirtualMode && document.activeElement !== selectVirtualMode) {
        selectVirtualMode.value = domVirtualMode;
    }

    if (elDom) {
        if (scrollerInstance && isScrollerEnabled) {
            const stats = scrollerInstance.getStats();
            elDom.textContent = `${stats.renderedDomNodes} / ${stats.totalMessages} tin`;
        } else {
            const total = document.querySelectorAll('#chat .mes').length;
            elDom.textContent = `${total} / ${total} tin (Chưa ảo hóa)`;
        }
    }

    if (elHud && compositorGuardInstance) {
        const compStats = compositorGuardInstance.getStats();
        elHud.textContent =
            `${compStats.observedContainersCount} DOM (${compStats.pausedContainersCount} paused) | ` +
            `${compStats.guardedIframesCount} HUD (${compStats.pausedInIframesCount} paused)`;
    }

    if (canvasThrottlerInstance) {
        const canStats = canvasThrottlerInstance.getStats();
        if (elCanvasMode) elCanvasMode.textContent = `${canStats.currentMode} (Iframe-Only rAF)`;
        if (elFramesSaved) elFramesSaved.textContent = `${canStats.totalFramesSaved} frames`;
    }
}

/**
 * Reports pure client-side engine readiness and optionally probes optional N-API server plugin.
 */
async function checkServerStatus() {
    const vStats = vaultClient.getStats();
    const backendLabel = vStats.storageBackend || 'memory';
    const capMiB = Math.round((vStats.arenaMaxBytes || vStats.opfsMaxCompressedBytes || 32 * 1024 * 1024) / (1024 * 1024));
    const romMb = ((vStats.romBytesUsed || 0) / (1024 * 1024)).toFixed(2);
    const badge = (typeof document !== 'undefined' && typeof document.getElementById === 'function')
        ? document.getElementById('st-rust-server-badge')
        : null;
    const desc = (typeof document !== 'undefined' && typeof document.getElementById === 'function')
        ? document.getElementById('st-rust-server-desc')
        : null;

    if (badge) {
        badge.style.background = '#15803d';
        badge.textContent = '🟢 Gear 1: Pure WASM SIMD (Zero-ROM)';
    }

    const state = await probeDualGearStatus({ force: true });
    if (!badge || !desc) return state;

    badge.style.background = '#15803d';
    if (state.gear === 2 && state.rustReady) {
        badge.textContent = '🟢 Gear 2: Turbo Rust Native (Read-Only) + WASM SIMD';
        desc.textContent = `Read-Only rayon+mmap v${state.version || '4.0.0'} (${state.probeMs} ms probe, fast hits: ${state.charactersAllFastHits}) + Worker ${backendLabel} LZ4 Ring Arena (<= ${capMiB} MiB, ${romMb} MB ROM).`;
    } else {
        badge.textContent = '🟢 Gear 1: Pure WASM SIMD (Zero-ROM)';
        desc.textContent = `1-Click Pure WASM simd128 + <= ${capMiB} MiB LZ4 Ring Arena (${romMb} MB ROM, fallback: ${state.fallbackReason || 'server-offline'}).`;
    }
    return state;
}

function hasColdMessageRefs(msg) {
    if (!msg || typeof msg !== 'object') return false;
    if (extractVaultRefHex(msg.variables) || extractVaultRefHex(msg.swipes)) return true;
    if (msg.extra && typeof msg.extra === 'object') {
        if (
            extractVaultRefHex(msg.extra.world_backstage) ||
            extractVaultRefHex(msg.extra.world_backstage_v1) ||
            extractVaultRefHex(msg.extra.reasoning)
        ) {
            return true;
        }
    }
    return false;
}

function prehydrateMessageByIndex(mesIdx) {
    if (!Number.isInteger(mesIdx) || mesIdx < 0) return;
    const activeChat = getActiveChatArray();
    if (!Array.isArray(activeChat) || !activeChat[mesIdx]) return;
    if (hasColdMessageRefs(activeChat[mesIdx])) {
        rehydrationGuard
            .hydrateColdMessage(activeChat, mesIdx, rehydrationGuard.latestChatKey || '')
            .catch(() => {});
    }
}

function installPointerPrehydrate() {
    if (pointerPrehydrateInstalled || typeof document === 'undefined' || typeof document.addEventListener !== 'function') {
        return;
    }
    pointerPrehydrateInstalled = true;

    const handleInteraction = (event) => {
        const target = event && event.target && typeof event.target.closest === 'function' ? event.target : null;
        if (!target) return;

        // 1. Pre-hydrate character cold fields when user presses a character card in the selector list
        const charEl = target.closest('.character_select[chid], [data-chid]');
        if (charEl && typeof charEl.getAttribute === 'function') {
            const rawChid = charEl.getAttribute('chid') ?? charEl.getAttribute('data-chid');
            if (rawChid !== null && rawChid !== '') {
                const chars = getActiveCharactersArray();
                const charObj = Array.isArray(chars) ? chars[Number(rawChid)] : null;
                if (charObj) {
                    const av = rehydrationGuard.getCharacterKey(charObj);
                    if (av) ensureActiveCharacterHydrated(av).catch(() => {});
                }
            }
        }

        // 2. Pre-hydrate old message (< last 15) cold fields when user interacts with .mes or Edit/Swipe buttons
        const actionOrMesEl = target.closest(
            '.mes_edit, .swipe_left, .swipe_right, .mes_edit_done, .mes_edit_copy, .mes_edit_delete, .mes_edit_up, .mes_edit_down, .mes_buttons, .extraMesButtons, #chat .mes[mesid], #chat .mes[data-mesid]'
        );
        if (actionOrMesEl) {
            const mesContainer = actionOrMesEl.closest('.mes[mesid], .mes[data-mesid], [mesid], [data-st-mesid]');
            if (mesContainer && typeof mesContainer.getAttribute === 'function') {
                const rawMes =
                    mesContainer.getAttribute('mesid') ??
                    mesContainer.getAttribute('data-mesid') ??
                    mesContainer.getAttribute('data-st-mesid');
                if (rawMes !== null && rawMes !== '') {
                    prehydrateMessageByIndex(parseInt(rawMes, 10));
                }
            }
        }
    };

    document.addEventListener('pointerdown', handleInteraction, true);
}

async function warmActiveChatColdReads() {
    const activeChat = getActiveChatArray();
    const ctx = getActiveStContext();
    const targetChat = Array.isArray(activeChat) && activeChat.length > 0
        ? activeChat
        : (ctx && ctx.chatMetadata ? [{ chat_metadata: ctx.chatMetadata }] : null);

    if (!targetChat) return { warmed: false, bytes: 0, mvhHydrated: false, worldBackstageHydrated: false };

    const chatKey = rehydrationGuard.latestChatKey || '';
    const isMvhActive = typeof window !== 'undefined' && Boolean(window.MultiverseHypervisor);
    const res = await rehydrationGuard.hydrateWarmChatVariables(targetChat, chatKey, {
        chatMetadata: ctx && ctx.chatMetadata ? ctx.chatMetadata : undefined,
        autoWarmMaxFieldBytes: 4 * 1024 * 1024,
        hydrateMultiverseHypervisor: isMvhActive,
        hydrateWorldBackstage: true,
        hydrateSheets: true,
    });

    if (ctx && ctx.chatMetadata) {
        const line0Meta = targetChat[0] && targetChat[0].chat_metadata;
        if (line0Meta && ctx.chatMetadata !== line0Meta) {
            const fieldsToSync = Array.isArray(res.hydratedFields) && res.hydratedFields.length > 0
                ? res.hydratedFields
                : ['world_backstage', 'world_backstage_v1', 'variables', 'sheets', ...(res.mvhHydrated ? ['multiverse_hypervisor'] : [])];
            for (const fk of fieldsToSync) {
                if (!extractVaultRefHex(line0Meta[fk]) && line0Meta[fk] !== undefined) {
                    ctx.chatMetadata[fk] = line0Meta[fk];
                }
            }
        }
        // Fallback if ctx.chatMetadata independently holds any cold ref <= 4 MiB
        for (const fk of Object.keys(ctx.chatMetadata)) {
            if (!extractVaultRefHex(ctx.chatMetadata[fk])) continue;
            const cap = fk === 'multiverse_hypervisor' && isMvhActive ? 64 * 1024 * 1024 : 4 * 1024 * 1024;
            await rehydrationGuard.hydrateColdField(ctx.chatMetadata, fk, chatKey, { maxBytes: cap });
        }
    }
    return res;
}

async function prehydrateGenerationContext() {
    const activeChat = getActiveChatArray();
    const ctx = getActiveStContext();
    const targetChat = Array.isArray(activeChat) && activeChat.length > 0
        ? activeChat
        : (ctx && ctx.chatMetadata ? [{ chat_metadata: ctx.chatMetadata }] : null);
    if (!targetChat) return { hydratedMessages: 0, hydratedFields: 0, bytes: 0 };

    const chatKey = rehydrationGuard.latestChatKey || resolveActiveChatKeyAndAvatar(ctx).chatKey || '';
    const isMvhActive = typeof window !== 'undefined' && Boolean(window.MultiverseHypervisor);
    const res = await rehydrationGuard.prehydrateGenerationMessages(targetChat, chatKey, {
        chatMetadata: ctx && ctx.chatMetadata ? ctx.chatMetadata : undefined,
        maxFieldBytes: 4 * 1024 * 1024,
        maxTotalBytes: 8 * 1024 * 1024,
        lookbackMessages: 32,
        hydrateMultiverseHypervisor: isMvhActive,
    });

    if (ctx && ctx.chatMetadata) {
        const line0Meta = targetChat[0] && targetChat[0].chat_metadata;
        if (line0Meta && ctx.chatMetadata !== line0Meta) {
            for (const fk of Object.keys(line0Meta)) {
                if (extractVaultRefHex(ctx.chatMetadata[fk]) && !extractVaultRefHex(line0Meta[fk]) && line0Meta[fk] !== undefined) {
                    ctx.chatMetadata[fk] = line0Meta[fk];
                }
            }
        }
        for (const fk of Object.keys(ctx.chatMetadata)) {
            if (!extractVaultRefHex(ctx.chatMetadata[fk])) continue;
            const cap = fk === 'multiverse_hypervisor' && isMvhActive ? 64 * 1024 * 1024 : 4 * 1024 * 1024;
            await rehydrationGuard.hydrateColdField(ctx.chatMetadata, fk, chatKey, { maxBytes: cap });
        }
    }
    return res;
}

function resolveMessageIndexForOption(activeChat, rawMsgId) {
    if (!Array.isArray(activeChat) || activeChat.length === 0) return -1;
    if (rawMsgId === undefined || rawMsgId === null || rawMsgId === 'latest' || rawMsgId === -1) {
        return activeChat.length - 1;
    }
    let idx = Number(rawMsgId);
    if (!Number.isInteger(idx)) return -1;
    if (idx < 0) idx = activeChat.length + idx;
    return idx >= 0 && idx < activeChat.length ? idx : -1;
}

function extractMessageVariablesSlice(cachedValue, swipeId) {
    if (Array.isArray(cachedValue)) {
        const slot = cachedValue[swipeId];
        return slot && typeof slot === 'object' ? slot : {};
    }
    return cachedValue && typeof cachedValue === 'object' ? cachedValue : {};
}

function resolveMessageUpperBoundFromContext(iframeCtx, activeChat) {
    if (!Array.isArray(activeChat) || activeChat.length === 0) return -1;
    if (iframeCtx && typeof iframeCtx === 'object') {
        const frameId =
            iframeCtx.__TH_IFRAME_ID ||
            (iframeCtx.frameElement && iframeCtx.frameElement.id) ||
            iframeCtx.name ||
            '';
        const match = String(frameId).match(/TH-message--(\d+)/);
        if (match) {
            const parsed = Number(match[1]);
            if (Number.isInteger(parsed) && parsed >= 0) {
                return Math.min(activeChat.length - 1, parsed);
            }
        }
    }
    return activeChat.length - 1;
}

function sanitizeVaultSentinelsShallow(obj) {
    if (!obj || typeof obj !== 'object') return obj;
    if (extractVaultRefHex(obj)) {
        delete obj.__st_rust_vault_ref;
    }
    return obj;
}

function installExtensionReadHooks() {
    if (typeof window === 'undefined') return;

    const th = window.TavernHelper;
    if (th && typeof th === 'object') {
        const bindHost = th._bind && typeof th._bind === 'object' ? th._bind : null;
        const singleVarTargets = [
            typeof th.getVariables === 'function' ? { obj: th, key: 'getVariables' } : null,
            bindHost && typeof bindHost._getVariables === 'function' ? { obj: bindHost, key: '_getVariables' } : null,
            bindHost && typeof bindHost.getVariables === 'function' ? { obj: bindHost, key: 'getVariables' } : null,
        ].filter(Boolean);

        for (const target of singleVarTargets) {
            const orig = target.obj[target.key];
            if (!orig || orig.__stRustReadGuarded) continue;

            const wrappedGetVariables = function stRustGuardedGetVariables(option = {}) {
                const activeChat = getActiveChatArray();
                const ctx = getActiveStContext();
                const chatKey = rehydrationGuard.latestChatKey || '';
                const opt = option && typeof option === 'object' ? option : { type: 'chat' };
                const type = opt.type || 'chat';

                const res = orig.apply(this, arguments);
                let coldRefHex = extractVaultRefHex(res);

                if (type === 'message' && Array.isArray(activeChat)) {
                    const msgId = resolveMessageIndexForOption(activeChat, opt.message_id);
                    if (msgId >= 0) {
                        const msg = activeChat[msgId];
                        const swipeId = msg && msg.swipe_id !== undefined ? Number(msg.swipe_id) : 0;
                        const msgVars = msg ? msg.variables : null;
                        const slotVars = Array.isArray(msgVars) ? msgVars[swipeId] : null;
                        const detectedMsgRef =
                            extractVaultRefHex(msgVars) ||
                            extractVaultRefHex(slotVars) ||
                            coldRefHex;

                        if (detectedMsgRef) {
                            coldRefHex = detectedMsgRef;
                            rehydrationGuard.stats.coldReadVaultRefsDetected++;
                            rehydrationGuard.hydrateColdMessage(activeChat, msgId, chatKey).catch(() => {});
                            const cached = rehydrationGuard.warmReadCache.get(`${chatKey}::${detectedMsgRef}`);
                            if (cached && cached.value && typeof cached.value === 'object') {
                                rehydrationGuard.stats.warmReadCacheHits++;
                                return extractMessageVariablesSlice(cached.value, swipeId);
                            }
                            return {};
                        }
                    }
                } else if (type === 'chat' && ctx && ctx.chatMetadata) {
                    const chatRef = extractVaultRefHex(ctx.chatMetadata.variables) || coldRefHex;
                    if (chatRef) {
                        coldRefHex = chatRef;
                        rehydrationGuard.stats.coldReadVaultRefsDetected++;
                        rehydrationGuard.hydrateColdField(ctx.chatMetadata, 'variables', chatKey).catch(() => {});
                        const cached = rehydrationGuard.warmReadCache.get(`${chatKey}::${chatRef}`);
                        if (cached && cached.value && typeof cached.value === 'object') {
                            rehydrationGuard.stats.warmReadCacheHits++;
                            return cached.value;
                        }
                        return {};
                    }
                }

                if (coldRefHex) {
                    rehydrationGuard.stats.coldReadVaultRefsDetected++;
                    const cached = rehydrationGuard.warmReadCache.get(`${chatKey}::${coldRefHex}`);
                    if (cached && cached.value && typeof cached.value === 'object') {
                        rehydrationGuard.stats.warmReadCacheHits++;
                        return cached.value;
                    }
                    return {};
                }
                return res;
            };
            wrappedGetVariables.__stRustReadGuarded = true;
            target.obj[target.key] = wrappedGetVariables;
        }

        const allVarTargets = [
            typeof th.getAllVariables === 'function' ? { obj: th, key: 'getAllVariables' } : null,
            bindHost && typeof bindHost._getAllVariables === 'function' ? { obj: bindHost, key: '_getAllVariables' } : null,
        ].filter(Boolean);

        for (const target of allVarTargets) {
            const orig = target.obj[target.key];
            if (!orig || orig.__stRustReadGuarded) continue;

            const wrappedGetAllVariables = function stRustGuardedGetAllVariables() {
                const activeChat = getActiveChatArray();
                const ctx = getActiveStContext();
                const chatKey = rehydrationGuard.latestChatKey || '';
                const overlayWarmChunks = [];

                if (ctx && ctx.chatMetadata) {
                    const chatRef = extractVaultRefHex(ctx.chatMetadata.variables);
                    if (chatRef) {
                        rehydrationGuard.stats.coldReadVaultRefsDetected++;
                        rehydrationGuard.hydrateColdField(ctx.chatMetadata, 'variables', chatKey).catch(() => {});
                        const cached = rehydrationGuard.warmReadCache.get(`${chatKey}::${chatRef}`);
                        if (cached && cached.value && typeof cached.value === 'object') {
                            rehydrationGuard.stats.warmReadCacheHits++;
                            overlayWarmChunks.push(cached.value);
                        }
                    }
                }

                const upperIdx = resolveMessageUpperBoundFromContext(this, activeChat);
                if (Array.isArray(activeChat) && upperIdx >= 0) {
                    for (let i = 0; i <= upperIdx; i++) {
                        const msg = activeChat[i];
                        if (!msg) continue;
                        const swipeId = msg.swipe_id !== undefined ? Number(msg.swipe_id) : 0;
                        const msgVars = msg.variables;
                        const slotVars = Array.isArray(msgVars) ? msgVars[swipeId] : null;
                        const refHex = extractVaultRefHex(msgVars) || extractVaultRefHex(slotVars);
                        if (refHex) {
                            rehydrationGuard.stats.coldReadVaultRefsDetected++;
                            rehydrationGuard.hydrateColdMessage(activeChat, i, chatKey).catch(() => {});
                            const cached = rehydrationGuard.warmReadCache.get(`${chatKey}::${refHex}`);
                            if (cached && cached.value && typeof cached.value === 'object') {
                                rehydrationGuard.stats.warmReadCacheHits++;
                                overlayWarmChunks.push(extractMessageVariablesSlice(cached.value, swipeId));
                            }
                        }
                    }
                }

                const res = orig.apply(this, arguments);
                const out = res && typeof res === 'object' ? sanitizeVaultSentinelsShallow(res) : {};
                for (let k = 0; k < overlayWarmChunks.length; k++) {
                    Object.assign(out, overlayWarmChunks[k]);
                }
                delete out.__st_rust_vault_ref;
                return out;
            };
            wrappedGetAllVariables.__stRustReadGuarded = true;
            target.obj[target.key] = wrappedGetAllVariables;
        }

        const getCharTargets = [
            typeof th.getCharacter === 'function' ? { obj: th, key: 'getCharacter' } : null,
            bindHost && typeof bindHost._getCharacter === 'function' ? { obj: bindHost, key: '_getCharacter' } : null,
            bindHost && typeof bindHost.getCharacter === 'function' ? { obj: bindHost, key: 'getCharacter' } : null,
        ].filter(Boolean);

        for (const target of getCharTargets) {
            const orig = target.obj[target.key];
            if (!orig || orig.__stRustReadGuarded) continue;

            const wrappedGetCharacter = async function stRustGuardedGetCharacter(nameOrId = 'current') {
                try {
                    const chars = getActiveCharactersArray();
                    const ctx = getActiveStContext();
                    if (Array.isArray(chars) && chars.length > 0) {
                        let targetChar = null;
                        if (nameOrId === 'current' || nameOrId === undefined || nameOrId === null) {
                            const cid = ctx && ctx.characterId !== undefined && ctx.characterId !== null && ctx.characterId !== ''
                                ? Number(ctx.characterId)
                                : -1;
                            if (Number.isInteger(cid) && cid >= 0 && cid < chars.length) {
                                targetChar = chars[cid];
                            }
                        } else if (typeof nameOrId === 'number' || /^\d+$/.test(String(nameOrId).trim())) {
                            const cid = Number(nameOrId);
                            if (Number.isInteger(cid) && cid >= 0 && cid < chars.length) {
                                targetChar = chars[cid];
                            }
                        } else {
                            const lookup = String(nameOrId);
                            targetChar = chars.find(c => c && (c.avatar === lookup || c.name === lookup)) || null;
                        }
                        if (targetChar && hasStrippedColdSubtrees(targetChar)) {
                            const av = rehydrationGuard.getCharacterKey(targetChar);
                            if (av) {
                                await ensureActiveCharacterHydrated(av, { keepOthers: true }).catch(() => false);
                            }
                        }
                    }
                } catch (_) {}
                return orig.apply(this, arguments);
            };
            wrappedGetCharacter.__stRustReadGuarded = true;
            target.obj[target.key] = wrappedGetCharacter;
        }
    }
}

function resolveActiveChatKeyAndAvatar(ctx) {
    if (!ctx || typeof ctx !== 'object') {
        return { chatKey: rehydrationGuard.latestChatKey || '', activeAvatar: '' };
    }
    const chars = Array.isArray(ctx.characters) ? ctx.characters : [];
    const chid = Number(ctx.characterId);
    const activeChar = Number.isInteger(chid) && chid >= 0 ? chars[chid] : null;
    const activeAvatar = activeChar ? rehydrationGuard.getCharacterKey(activeChar) : '';
    if (ctx.groupId) {
        return { chatKey: `group::${ctx.groupId}`, activeAvatar };
    }
    const chatId = ctx.chatId ? String(ctx.chatId).replace(/\.jsonl$/i, '').trim() : '';
    const chatKey = activeAvatar && chatId
        ? `${activeAvatar}::${chatId}`
        : (rehydrationGuard.latestChatKey || '');
    return { chatKey, activeAvatar };
}

let stModulesLoadAttempted = false;
let stModulesLoadPromise = null;
let cachedWorldInfoModule = null;
let cachedRegexEngineModule = null;
let cachedScriptModule = null;

async function tryDynamicImport(paths) {
    for (let i = 0; i < paths.length; i++) {
        try {
            return await import(paths[i]);
        } catch (_) {}
    }
    return null;
}

async function ensureStModulesLoaded() {
    if (stModulesLoadAttempted && cachedWorldInfoModule && cachedRegexEngineModule) {
        return {
            worldInfo: cachedWorldInfoModule,
            regexEngine: cachedRegexEngineModule,
            script: cachedScriptModule,
        };
    }
    if (stModulesLoadAttempted && !stModulesLoadPromise) {
        return {
            worldInfo: cachedWorldInfoModule,
            regexEngine: cachedRegexEngineModule,
            script: cachedScriptModule,
        };
    }
    if (!stModulesLoadPromise) {
        stModulesLoadPromise = (async () => {
            const [wi, rx, sc] = await Promise.all([
                tryDynamicImport(['../../../world-info.js', '/scripts/world-info.js']),
                tryDynamicImport(['../../../extensions/regex/engine.js', '/scripts/extensions/regex/engine.js']),
                tryDynamicImport(['../../../../script.js', '/script.js']),
            ]);
            if (wi) cachedWorldInfoModule = wi;
            if (rx) cachedRegexEngineModule = rx;
            if (sc) cachedScriptModule = sc;
            stModulesLoadAttempted = true;
            return {
                worldInfo: cachedWorldInfoModule,
                regexEngine: cachedRegexEngineModule,
                script: cachedScriptModule,
            };
        })().finally(() => {
            stModulesLoadPromise = null;
        });
    }
    return stModulesLoadPromise;
}

const GENERATION_WINDOW_TTL_MS = 30000;
let activeGenerationWindow = {
    active: false,
    type: 'normal',
    quietPrompt: '',
    startedAt: 0,
};
let generationWindowTtlTimer = null;
const wiExternalActivations = new Set();

function clearGenerationWindow({ clearExternal = false } = {}) {
    if (generationWindowTtlTimer !== null) {
        clearTimeout(generationWindowTtlTimer);
        generationWindowTtlTimer = null;
    }
    activeGenerationWindow = {
        active: false,
        type: 'normal',
        quietPrompt: '',
        startedAt: 0,
    };
    if (clearExternal) {
        wiExternalActivations.clear();
    }
}

function enterGenerationWindow(type, options) {
    if (generationWindowTtlTimer !== null) {
        clearTimeout(generationWindowTtlTimer);
        generationWindowTtlTimer = null;
    }
    activeGenerationWindow = {
        active: true,
        type: typeof type === 'string' && type ? type : 'normal',
        quietPrompt: options && typeof options.quiet_prompt === 'string' ? options.quiet_prompt : '',
        startedAt: Date.now(),
    };
    generationWindowTtlTimer = setTimeout(() => {
        clearGenerationWindow({ clearExternal: true });
    }, GENERATION_WINDOW_TTL_MS);
    if (generationWindowTtlTimer && typeof generationWindowTtlTimer.unref === 'function') {
        generationWindowTtlTimer.unref();
    }
}

function hasActivePromptOnlySynthesisRegex(ctx) {
    const extSettings = (ctx && ctx.extensionSettings) || {};
    if (Array.isArray(extSettings.disabledExtensions) && extSettings.disabledExtensions.includes('regex')) {
        return false;
    }

    let scripts = null;
    if (cachedRegexEngineModule && typeof cachedRegexEngineModule.getRegexScripts === 'function') {
        try {
            scripts = cachedRegexEngineModule.getRegexScripts({ allowedOnly: true });
        } catch (_) {}
    }

    if (!Array.isArray(scripts)) {
        const fallbackList = [];
        if (Array.isArray(extSettings.regex)) fallbackList.push(...extSettings.regex);
        if (ctx && Array.isArray(ctx.regexScripts)) fallbackList.push(...ctx.regexScripts);
        const chars = Array.isArray(ctx?.characters) ? ctx.characters : [];
        const chid = Number(ctx?.characterId);
        const activeChar = Number.isInteger(chid) && chid >= 0 ? chars[chid] : null;
        const avatar = activeChar?.avatar;
        const scopedAllowed = !Array.isArray(extSettings.character_allowed_regex) ||
            (avatar && extSettings.character_allowed_regex.includes(avatar));
        const scopedScripts = activeChar?.data?.extensions?.regex_scripts;
        if (scopedAllowed && Array.isArray(scopedScripts)) {
            fallbackList.push(...scopedScripts);
        }
        scripts = fallbackList;
    }

    for (let i = 0; i < scripts.length; i++) {
        const s = scripts[i];
        if (!s || s.disabled) continue;
        if (!s.promptOnly) continue;
        if (!s.findRegex) continue;
        if (typeof s.replaceString !== 'string' || s.replaceString.length === 0) continue;
        if (Array.isArray(s.placement) && s.placement.length > 0) {
            // Placements scanned by WI: USER_INPUT (1), AI_OUTPUT (2), REASONING (6)
            const affectsChatOrReasoning = s.placement.includes(1) || s.placement.includes(2) || s.placement.includes(6);
            if (!affectsChatOrReasoning) continue;
        }
        return true;
    }
    return false;
}

function buildWorldInfoPrefilterOptions(ctx) {
    if (!ctx || typeof ctx !== 'object') return {};

    const wiMod = cachedWorldInfoModule;
    const wiCtx = ctx.worldInfoSettings && typeof ctx.worldInfoSettings === 'object'
        ? ctx.worldInfoSettings
        : {};

    const scanDepth = wiMod && wiMod.world_info_depth !== undefined
        ? Number(wiMod.world_info_depth)
        : Number(wiCtx.world_info_depth ?? ctx.world_info_depth ?? 4);
    const caseSensitive = wiMod && wiMod.world_info_case_sensitive !== undefined
        ? Boolean(wiMod.world_info_case_sensitive)
        : Boolean(wiCtx.world_info_case_sensitive ?? ctx.world_info_case_sensitive ?? false);
    const matchWholeWords = wiMod && wiMod.world_info_match_whole_words !== undefined
        ? Boolean(wiMod.world_info_match_whole_words)
        : Boolean(wiCtx.world_info_match_whole_words ?? ctx.world_info_match_whole_words ?? false);
    const minActivations = wiMod && wiMod.world_info_min_activations !== undefined
        ? Number(wiMod.world_info_min_activations)
        : Number(wiCtx.world_info_min_activations ?? ctx.world_info_min_activations ?? 0);
    const includeNames = wiMod && wiMod.world_info_include_names !== undefined
        ? Boolean(wiMod.world_info_include_names)
        : Boolean(wiCtx.world_info_include_names ?? ctx.world_info_include_names ?? true);
    const recursive = wiMod && wiMod.world_info_recursive !== undefined
        ? Boolean(wiMod.world_info_recursive)
        : Boolean(wiCtx.world_info_recursive ?? ctx.world_info_recursive ?? true);
    const maxRecursionSteps = wiMod && wiMod.world_info_max_recursion_steps !== undefined
        ? Number(wiMod.world_info_max_recursion_steps)
        : Number(wiCtx.world_info_max_recursion_steps ?? ctx.world_info_max_recursion_steps ?? 16);

    const genType = activeGenerationWindow.active
        ? activeGenerationWindow.type
        : (typeof ctx.generationType === 'string' ? ctx.generationType : 'normal');
    const isSwipe = genType === 'swipe';
    const swipeMargin = isSwipe ? 1 : 0;

    const subFn = typeof ctx.substituteParams === 'function'
        ? ctx.substituteParams
        : (cachedScriptModule && typeof cachedScriptModule.substituteParams === 'function'
            ? cachedScriptModule.substituteParams
            : undefined);

    const chat = Array.isArray(ctx.chat) ? ctx.chat : [];
    const messages = [];
    for (let i = chat.length - 1; i >= 0 && messages.length < 1000; i--) {
        const m = chat[i];
        if (!m) continue;
        if (m.is_system && !(m.extra && Array.isArray(m.extra.tool_invocations))) {
            continue;
        }
        let msgText = typeof m.mes === 'string' ? m.mes : '';
        if (i === 0 && subFn && msgText.includes('{{')) {
            try {
                msgText = String(subFn(msgText) ?? msgText);
            } catch (_) {}
        }
        const titles = [];
        if (m.extra && typeof m.extra.title === 'string' && m.extra.title && m.extra.append_title !== false) {
            titles.push(m.extra.title);
        }
        if (m.extra && Array.isArray(m.extra.media)) {
            for (let j = 0; j < m.extra.media.length; j++) {
                const mediaItem = m.extra.media[j];
                if (mediaItem && typeof mediaItem.title === 'string' && mediaItem.title && mediaItem.append_title !== false) {
                    titles.push(mediaItem.title);
                }
            }
        }
        if (titles.length > 0) {
            msgText = msgText ? `${msgText}\n\n${titles.join('\n\n')}` : titles.join('\n\n');
        }
        if (includeNames && typeof m.name === 'string' && m.name.length > 0) {
            msgText = `${m.name}: ${msgText}`;
        }
        messages.push(msgText);
    }

    const chars = Array.isArray(ctx.characters) ? ctx.characters : [];
    const chid = Number(ctx.characterId);
    const activeChar = Number.isInteger(chid) && chid >= 0 ? chars[chid] : null;
    const charData = (activeChar && activeChar.data) || activeChar || {};
    const isGroupChat = Boolean(ctx.groupId);
    const isShallowActive = Boolean(activeChar && activeChar.shallow === true);
    const personaDesc = ctx.powerUserSettings && typeof ctx.powerUserSettings.persona_description === 'string'
        ? ctx.powerUserSettings.persona_description
        : '';

    const applySub = (val) => {
        const str = String(val || '');
        if (!str || !subFn || !str.includes('{{')) return str;
        try {
            return String(subFn(str) ?? str);
        } catch (_) {
            return str;
        }
    };

    let cardFields = null;
    const getCardFieldsFn = typeof ctx.getCharacterCardFields === 'function'
        ? ctx.getCharacterCardFields
        : (cachedScriptModule && typeof cachedScriptModule.getCharacterCardFields === 'function'
            ? cachedScriptModule.getCharacterCardFields
            : null);
    if (getCardFieldsFn && !isShallowActive) {
        try {
            cardFields = getCardFieldsFn();
        } catch (_) {
            cardFields = null;
        }
    }

    const globalScanData = cardFields
        ? {
            personaDescription: String(cardFields.persona || ''),
            characterDescription: String(cardFields.description || ''),
            characterPersonality: String(cardFields.personality || ''),
            characterDepthPrompt: String(cardFields.charDepthPrompt || ''),
            scenario: String(cardFields.scenario || ''),
            creatorNotes: String(cardFields.creatorNotes || ''),
        }
        : {
            personaDescription: applySub(personaDesc),
            characterDescription: applySub(charData.description || activeChar?.description || ''),
            characterPersonality: applySub(charData.personality || activeChar?.personality || ''),
            characterDepthPrompt: applySub(charData.extensions?.depth_prompt?.prompt || ''),
            scenario: applySub(ctx.chatMetadata?.scenario || charData.scenario || activeChar?.scenario || ''),
            creatorNotes: applySub(charData.creator_notes || activeChar?.creator_notes || ''),
        };

    const globalScanDataProvided = cardFields
        ? !isShallowActive
        : Boolean(!isGroupChat && !isShallowActive && (activeChar || personaDesc));

    const injectBuffer = [];
    let hasQuietPromptInExt = false;
    if (ctx.extensionPrompts && typeof ctx.extensionPrompts === 'object') {
        for (const k of Object.keys(ctx.extensionPrompts)) {
            const p = ctx.extensionPrompts[k];
            if (p && p.scan && typeof p.value === 'string' && p.value) {
                injectBuffer.push(p.value);
                if (k === 'QUIET_PROMPT' || k === 'quiet_prompt') {
                    hasQuietPromptInExt = true;
                }
            }
        }
    }
    const rawQuietPrompt = activeGenerationWindow.active && activeGenerationWindow.quietPrompt
        ? activeGenerationWindow.quietPrompt
        : (typeof ctx.quiet_prompt === 'string' ? ctx.quiet_prompt : '');
    const quietPrompt = rawQuietPrompt ? applySub(rawQuietPrompt) : '';
    if (quietPrompt && !hasQuietPromptInExt && !injectBuffer.includes(quietPrompt)) {
        injectBuffer.push(quietPrompt);
    }

    let macroStamp = `${ctx.name1 || ''}|${ctx.name2 || ''}|${ctx.characterId ?? ''}|${ctx.chatId ?? ''}`;
    if (subFn) {
        try {
            macroStamp += `|${subFn('{{user}}|{{char}}')}`;
        } catch (_) {}
    }

    const resolvedDepth = Number.isFinite(scanDepth) ? scanDepth : 4;
    return {
        messages,
        scanDepth: resolvedDepth + swipeMargin,
        perEntryScanDepthMargin: swipeMargin,
        isSwipe,
        recursive,
        maxRecursionSteps: Number.isFinite(maxRecursionSteps) ? maxRecursionSteps : 16,
        caseSensitive,
        matchWholeWords,
        minActivations: Number.isFinite(minActivations) ? minActivations : 0,
        includeNames,
        substituteParams: subFn,
        macroStamp,
        globalScanData,
        globalScanDataProvided,
        injectBuffer,
        hasPromptOnlyRegex: hasActivePromptOnlySynthesisRegex(ctx),
    };
}

function installEventSourceHooks(explicitEv = null) {
    installPointerPrehydrate();
    installExtensionReadHooks();
    tokenCacheGuard.installJQueryHook();
    ensureStModulesLoaded().catch(() => {});
    try {
        const ctx = getActiveStContext();
        const ev = explicitEv || (ctx && (ctx.eventSource || (typeof window !== 'undefined' && window.eventSource)));
        if (!ev || typeof ev.on !== 'function' || hookedEventSources.has(ev)) return;

        hookedEventSources.add(ev);
        clearGenerationWindow({ clearExternal: true });

        const subscribeFirst = (eventName, listener) => {
            if (typeof ev.makeFirst === 'function') {
                ev.makeFirst(eventName, listener);
            } else {
                ev.on(eventName, listener);
            }
        };

        const subscribeLast = (eventName, listener) => {
            if (typeof ev.makeLast === 'function') {
                ev.makeLast(eventName, listener);
            } else {
                ev.on(eventName, listener);
            }
        };

        const wiLoadedEvent = (ctx && ctx.eventTypes && ctx.eventTypes.WORLDINFO_ENTRIES_LOADED) || 'worldinfo_entries_loaded';
        const wiForceActivateEvent = (ctx && ctx.eventTypes && ctx.eventTypes.WORLDINFO_FORCE_ACTIVATE) || 'worldinfo_force_activate';
        const wiScanDoneEvent = (ctx && ctx.eventTypes && ctx.eventTypes.WORLDINFO_SCAN_DONE) || 'worldinfo_scan_done';
        const chatChangedEvent = (ctx && ctx.eventTypes && ctx.eventTypes.CHAT_CHANGED) || 'chat_id_changed';
        const chatLoadedEvent = (ctx && ctx.eventTypes && ctx.eventTypes.CHAT_LOADED) || 'chatLoaded';
        const charEditorEvent = (ctx && ctx.eventTypes && ctx.eventTypes.CHARACTER_EDITOR_OPENED) || 'character_editor_opened';
        const generationStartedEvent = (ctx && ctx.eventTypes && ctx.eventTypes.GENERATION_STARTED) || 'generation_started';
        const generationEndedEvent = (ctx && ctx.eventTypes && ctx.eventTypes.GENERATION_ENDED) || 'generation_ended';
        const generationStoppedEvent = (ctx && ctx.eventTypes && ctx.eventTypes.GENERATION_STOPPED) || 'generation_stopped';
        const generationAfterCommandsEvent = (ctx && ctx.eventTypes && ctx.eventTypes.GENERATION_AFTER_COMMANDS) || 'GENERATION_AFTER_COMMANDS';
        const chatCompletionPromptReadyEvent = (ctx && ctx.eventTypes && ctx.eventTypes.CHAT_COMPLETION_PROMPT_READY) || 'chat_completion_prompt_ready';
        const appReadyEvent = (ctx && ctx.eventTypes && ctx.eventTypes.APP_READY) || 'app_ready';

        // Listener 1 (makeFirst): Hydrate character_book BEFORE all downstream listeners (D23).
        const wiHydrateHandler = async () => {
            installExtensionReadHooks();
            await ensureCurrentSelectionHydrated();
        };

        // Listener 2 (makeLast): Run Active Pre-Filter AFTER ST-Prompt-template & st-multiverse-hypervisor.
        const wiPrefilterHandler = async (payload) => {
            if (!isInterceptorEnabled) return;
            await ensureStModulesLoaded().catch(() => {});
            const activeCtx = getActiveStContext();
            const preOpts = buildWorldInfoPrefilterOptions(activeCtx);

            const canMutate =
                activeGenerationWindow.active &&
                Number(preOpts.minActivations || 0) <= 0 &&
                !preOpts.hasPromptOnlyRegex &&
                Array.isArray(preOpts.messages) &&
                preOpts.messages.length > 0;

            if (canMutate) {
                worldbookFastScanner.prefilterLoadedEntries(payload, {
                    ...preOpts,
                    externalActivations: wiExternalActivations,
                });
            } else {
                worldbookFastScanner.warmFromLoadedEvent(payload, {
                    caseSensitive: preOpts.caseSensitive,
                    matchWholeWords: preOpts.matchWholeWords,
                    substituteParams: preOpts.substituteParams,
                    macroStamp: preOpts.macroStamp,
                });
            }
        };

        subscribeFirst(wiLoadedEvent, wiHydrateHandler);
        subscribeLast(wiLoadedEvent, wiPrefilterHandler);

        ev.on(wiForceActivateEvent, (entries) => {
            const list = Array.isArray(entries) ? entries : (entries ? [entries] : []);
            for (let i = 0; i < list.length; i++) {
                const entry = list[i];
                if (entry && entry.world !== undefined && entry.uid !== undefined) {
                    wiExternalActivations.add(`${entry.world}.${entry.uid}`);
                }
            }
        });

        ev.on(wiScanDoneEvent, (args) => {
            if (!args || !args.state || !args.state.next) {
                clearGenerationWindow({ clearExternal: true });
            }
        });

        subscribeFirst(generationStartedEvent, async (type, options, dryRun) => {
            installExtensionReadHooks();
            if (dryRun === true) {
                clearGenerationWindow({ clearExternal: false });
            } else {
                enterGenerationWindow(type, options);
            }
            await prehydrateGenerationContext().catch(() => false);
        });

        ev.on(generationEndedEvent, () => {
            clearGenerationWindow({ clearExternal: true });
        });

        ev.on(generationStoppedEvent, () => {
            clearGenerationWindow({ clearExternal: true });
        });

        subscribeFirst(generationAfterCommandsEvent, async () => {
            await prehydrateGenerationContext().catch(() => false);
        });

        subscribeFirst(chatCompletionPromptReadyEvent, async () => {
            await prehydrateGenerationContext().catch(() => false);
        });

        const syncScrollerAfterChatEvent = () => {
            const latestCtx = getActiveStContext();
            const autoScroll = !(latestCtx && latestCtx.powerUserSettings && latestCtx.powerUserSettings.auto_scroll_chat_to_bottom === false);
            if (scrollerInstance) {
                if (typeof scrollerInstance.finishChatLoad === 'function') {
                    scrollerInstance.finishChatLoad({ triggerUpdate: false });
                }
                scrollerInstance.update();
                scrollerInstance.syncScrollToBottomIfPending({ autoScroll });
            }
            if (iframePoolInstance && iframePoolInstance.isEnabled) {
                iframePoolInstance.reconcilePool();
            }
        };

        let postChatScrollerScheduled = false;
        const schedulePostChatScrollerSync = () => {
            if (postChatScrollerScheduled) return;
            postChatScrollerScheduled = true;
            const run = () => {
                postChatScrollerScheduled = false;
                syncScrollerAfterChatEvent();
            };
            if (typeof requestAnimationFrame === 'function') {
                requestAnimationFrame(run);
            } else if (typeof queueMicrotask === 'function') {
                queueMicrotask(run);
            } else {
                Promise.resolve().then(run);
            }
        };

        const chatChangedHydrateHandler = async () => {
            clearGenerationWindow({ clearExternal: true });
            installExtensionReadHooks();
            const activeCtx = getActiveStContext();
            const { chatKey, activeAvatar } = resolveActiveChatKeyAndAvatar(activeCtx);
            await enforceSingleActiveChatHeap(chatKey, activeAvatar).catch(() => {});
            await Promise.all([
                ensureCurrentSelectionHydrated(),
                warmActiveChatColdReads().catch(() => false),
            ]);
            pruneCharactersInMemory();
            updateTelemetryUI();
        };
        subscribeFirst(chatChangedEvent, chatChangedHydrateHandler);

        subscribeLast(chatChangedEvent, schedulePostChatScrollerSync);

        const chatLoadedHydrateHandler = async () => {
            installExtensionReadHooks();
            const activeCtx = getActiveStContext();
            const { chatKey, activeAvatar } = resolveActiveChatKeyAndAvatar(activeCtx);
            await enforceSingleActiveChatHeap(chatKey, activeAvatar).catch(() => {});
            await Promise.all([
                ensureCurrentSelectionHydrated(),
                warmActiveChatColdReads().catch(() => false),
            ]);
            pruneCharactersInMemory();
            updateTelemetryUI();
        };
        subscribeFirst(chatLoadedEvent, chatLoadedHydrateHandler);

        subscribeLast(chatLoadedEvent, schedulePostChatScrollerSync);

        subscribeFirst(charEditorEvent, async (chid) => {
            const chars = getActiveCharactersArray();
            const targetChar = Array.isArray(chars) ? chars[Number(chid)] : null;
            const av = targetChar ? rehydrationGuard.getCharacterKey(targetChar) : '';
            if (av) {
                await ensureActiveCharacterHydrated(av).catch(() => false);
            } else {
                await ensureCurrentSelectionHydrated();
            }
            rehydrationGuard.syncCharacterFormDom(chid, chars);
        });

        ev.on('character_page_loaded', () => {
            pruneCharactersInMemory();
            updateTelemetryUI();
        });
        subscribeLast(appReadyEvent, () => {
            ensureStModulesLoaded().catch(() => {});
            if (typeof ev.makeFirst === 'function') {
                ev.makeFirst(wiLoadedEvent, wiHydrateHandler);
                ev.makeFirst(chatChangedEvent, chatChangedHydrateHandler);
                ev.makeFirst(chatLoadedEvent, chatLoadedHydrateHandler);
            }
            if (typeof ev.makeLast === 'function') {
                ev.makeLast(wiLoadedEvent, wiPrefilterHandler);
                ev.makeLast(chatChangedEvent, schedulePostChatScrollerSync);
                ev.makeLast(chatLoadedEvent, schedulePostChatScrollerSync);
            }
            installExtensionReadHooks();
            tokenCacheGuard.installJQueryHook();
            pruneCharactersInMemory();
            updateTelemetryUI();
        });
        ev.on('character_edited', (payload) => {
            const chars = getActiveCharactersArray();
            const detailObj = payload && payload.detail ? payload.detail : payload;
            const charObj =
                (detailObj && detailObj.character) ||
                (chars && chars[Number(detailObj && detailObj.id !== undefined ? detailObj.id : payload)]);
            if (charObj) {
                rehydrationGuard.invalidateCharacter(rehydrationGuard.getCharacterKey(charObj), { keepKnownFlag: true });
            }
            updateTelemetryUI();
        });
        ev.on('characterDeleted', ({ character } = {}) => {
            if (character) {
                rehydrationGuard.invalidateCharacter(rehydrationGuard.getCharacterKey(character));
            }
        });
    } catch (_) {}
}

/**
 * Initializes the ST-Rust-Accelerator suite and registers all active subsystems.
 * Deduplicated so concurrent auto-boot and explicit calls share the same initialization lifecycle.
 */
async function initExtension() {
    if (initExtensionPromise) return initExtensionPromise;

    initExtensionPromise = (async () => {
        debugLog('Initializing ST-Rust-Accelerator Suite...');

        // Ensure network, tokenizer, EventSource & TavernHelper read hooks are active synchronously
        // BEFORE awaiting WASM Worker boot so early APP_READY / CHAT_CHANGED / WI events never race ([P1-3]).
        initNetworkInterceptor();
        tokenCacheGuard.installJQueryHook();
        loadTelemetryStorage();
        installExtensionReadHooks();
        installEventSourceHooks();

        // Single WASM instance lives inside the Dedicated Worker only (zero duplicate Main-Thread WASM).
        if (vaultClient.isSupported()) {
            await vaultClient.start();
        }

        // Re-assert EventSource & read hooks idempotently in case ST context/TavernHelper loaded during await.
        installExtensionReadHooks();
        installEventSourceHooks();

        if (typeof document !== 'undefined') {
            unifiedObserverInstance = new UnifiedChatObserver({ chatSelector: '#chat' });
            const startUnifiedObserver = () => {
                if (unifiedObserverInstance && !unifiedObserverInstance.start('#chat')) {
                    setTimeout(startUnifiedObserver, 250);
                }
            };
            startUnifiedObserver();

            scrollerInstance = new VirtualScroller('#chat', {
                maxVisibleItems: 18,
                estimatedItemHeight: 120,
                domVirtualMode,
                unifiedObserver: unifiedObserverInstance,
                onChatCleared: () => {
                    if (iframePoolInstance) iframePoolInstance.clearSnapshots();
                },
            });
            scrollerInstance.init();

            assetHoisterInstance = new IframeAssetHoister({
                chatSelector: '#chat',
                minStyleBytes: 256,
                minDataUriBytes: 1024,
                unifiedObserver: unifiedObserverInstance,
                vaultClient,
            });
            assetHoisterInstance.init();

            compositorGuardInstance = new CssCompositorGuard({
                chatSelector: '#chat',
                maxBlurPx: 8,
                unifiedObserver: unifiedObserverInstance,
            });
            compositorGuardInstance.init();

            canvasThrottlerInstance = new CanvasThrottler({
                chatSelector: '#chat',
                targetIdleFps: 30,
                activeDurationMs: 3000,
                unifiedObserver: unifiedObserverInstance,
            });
            canvasThrottlerInstance.init();

            const ctxForPool = getActiveStContext();
            const thRenderDepth = ctxForPool && ctxForPool.extensionSettings && ctxForPool.extensionSettings.tavern_helper &&
                ctxForPool.extensionSettings.tavern_helper.render && ctxForPool.extensionSettings.tavern_helper.render.depth;
            const configuredPoolSlots = Number.isFinite(Number(thRenderDepth)) && Number(thRenderDepth) >= 1
                ? Math.max(4, clampPoolSlots(Number(thRenderDepth) * 2))
                : 4;

            iframePoolInstance = new IframePoolManager({
                chatSelector: '#chat',
                maxActiveSlots: configuredPoolSlots,
                pinnedCooldownMs: 5000,
                rehydrateTargetMs: 50,
                dwellMs: 150,
                swapTimeoutMs: 1500,
                hoister: assetHoisterInstance,
                compositorGuard: compositorGuardInstance,
                canvasThrottler: canvasThrottlerInstance,
                unifiedObserver: unifiedObserverInstance,
            });
            iframePoolInstance.init();

            installSettingsDrawer();

            pruneCharactersInMemory();
            updateTelemetryUI();
        }

        if (typeof window !== 'undefined') {
            window.__ST_RUST_ACCELERATOR = {
                isReady: () => vaultClient.isReady(),
                scroller: scrollerInstance,
                unifiedObserver: unifiedObserverInstance,
                assetHoister: assetHoisterInstance,
                compositorGuard: compositorGuardInstance,
                canvasThrottler: canvasThrottlerInstance,
                iframePool: iframePoolInstance,
                proxyGuard: ProxyVariableGuard,
                rehydrationGuard,
                vaultClient,
                worldbookScanner: worldbookFastScanner,
                tokenCache: tokenCacheGuard,
                ensureActiveCharacterHydrated,
                ensureGroupMembersHydrated,
                ensureCurrentSelectionHydrated,
                warmActiveChatColdReads,
                prehydrateGenerationContext,
                enforceSingleActiveChatHeap,
                installExtensionReadHooks,
                installEventSourceHooks,
                buildMatcher: buildWorldbookMatcher,
                scanWorldbook: scanWorldbookFast,
                countTokens: estimateTokensFallback,
                trimContext: trimContextFallback,
                pruneRAM: pruneCharactersInMemory,
                loadStorage: loadTelemetryStorage,
                saveStorage: saveTelemetryStorage,
                toggleScroller: (val) => {
                    isScrollerEnabled = val;
                    if (scrollerInstance) scrollerInstance.setEnabled(val);
                    updateTelemetryUI();
                },
                toggleInterceptor: (val) => {
                    isInterceptorEnabled = val;
                    tokenCacheGuard.setEnabled(val);
                    updateTelemetryUI();
                },
                toggleAssetHoister: (val) => {
                    isAssetHoisterEnabled = val;
                    if (assetHoisterInstance) assetHoisterInstance.setEnabled(val);
                    updateTelemetryUI();
                },
                toggleCompositor: (val) => {
                    isCompositorGuardEnabled = val;
                    if (compositorGuardInstance) compositorGuardInstance.setEnabled(val);
                    updateTelemetryUI();
                },
                toggleCanvas: (val) => {
                    isCanvasThrottlerEnabled = val;
                    if (canvasThrottlerInstance) canvasThrottlerInstance.setEnabled(val);
                    updateTelemetryUI();
                },
                toggleIframePool: (val) => {
                    isIframePoolEnabled = val;
                    if (iframePoolInstance) iframePoolInstance.setEnabled(val);
                    updateTelemetryUI();
                },
                setIframePoolMaxSlots: (n) => {
                    const next = iframePoolInstance ? iframePoolInstance.setMaxActiveSlots(n) : clampPoolSlots(n);
                    updateTelemetryUI();
                    return next;
                },
                setDomVirtualMode: (mode) => {
                    domVirtualMode = saveDomVirtualMode(mode);
                    if (scrollerInstance) scrollerInstance.setDomVirtualMode(domVirtualMode);
                    updateTelemetryUI();
                    return domVirtualMode;
                },
                ensureMessageMounted: (mesId) => (scrollerInstance ? scrollerInstance.ensureMessageMounted(mesId) : null),
                checkServer: checkServerStatus,
                probeDualGearStatus,
                getDualGearState,
                getStats: () => ({
                    version: '4.0.2',
                    wasmReady: vaultClient.isReady(),
                    mainThreadWasmLoaded: false,
                    dualGear: getDualGearState(),
                    isScrollerEnabled,
                    domVirtualMode,
                    isInterceptorEnabled,
                    isAssetHoisterEnabled,
                    isCompositorGuardEnabled,
                    isCanvasThrottlerEnabled,
                    isIframePoolEnabled,
                    totalStrippedBytes,
                    totalStrippedMb: (totalStrippedBytes / (1024 * 1024)).toFixed(2),
                    totalInterceptedCards,
                    totalInterceptedChats,
                    vaultStats: vaultClient.getStats(),
                    rehydrationStats: rehydrationGuard.getStats(),
                    worldbookScannerStats: worldbookFastScanner.getStats(),
                    tokenCacheStats: tokenCacheGuard.getStats(),
                    scrollerStats: scrollerInstance ? scrollerInstance.getStats() : null,
                    unifiedObserverStats: unifiedObserverInstance ? unifiedObserverInstance.getStats() : null,
                    assetHoisterStats: assetHoisterInstance ? assetHoisterInstance.getStats() : null,
                    compositorStats: compositorGuardInstance ? compositorGuardInstance.getStats() : null,
                    canvasStats: canvasThrottlerInstance ? canvasThrottlerInstance.getStats() : null,
                    iframePoolStats: iframePoolInstance ? iframePoolInstance.getStats() : null,
                })
            };
        }

        debugLog('ST-Rust-Accelerator Suite initialized and ready.');
        return true;
    })();

    return initExtensionPromise;
}

// Synchronous top-level boot hook: runs BEFORE async WASM instantiation or DOMContentLoaded.
// Guarantees interception of early SillyTavern startup calls such as /api/characters/all (script.js:757).
if (typeof window !== 'undefined' && typeof window.fetch === 'function') {
    initNetworkInterceptor();
    if (vaultClient.isSupported()) {
        vaultClient.start();
    }
}

if (typeof window !== 'undefined' && typeof document !== 'undefined') {
    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', () => initExtension());
    } else {
        initExtension();
    }
}

export {
    initExtension,
    initNetworkInterceptor,
    installEventSourceHooks,
    installSettingsDrawer,
    pruneCharactersInMemory,
    loadTelemetryStorage,
    saveTelemetryStorage,
    ensureActiveCharacterHydrated,
    ensureGroupMembersHydrated,
    ensureCurrentSelectionHydrated,
    rehydrationGuard,
    RehydrationGuard,
    vaultClient,
    VaultClient,
    worldbookFastScanner,
    WorldbookFastScanner,
    tokenCacheGuard,
    TokenCacheGuard,
    VirtualScroller,
    UnifiedChatObserver,
    IframeAssetHoister,
    IframePoolManager,
    ProxyVariableGuard,
    CssCompositorGuard,
    CanvasThrottler,
    warmActiveChatColdReads,
    prehydrateGenerationContext,
    buildWorldInfoPrefilterOptions,
    hasActivePromptOnlySynthesisRegex,
    installExtensionReadHooks,
    probeDualGearStatus,
    getDualGearState,
    GEAR_STATUS_URL,
    GEAR_CHARACTERS_ALL_FAST_URL,
    GEAR_CHAT_TAIL_FAST_URL,
    getOriginalFetch,
    getStrippedStats
};

function getOriginalFetch() {
    return originalFetch;
}

function getStrippedStats() {
    return { totalStrippedBytes, totalInterceptedCards, totalInterceptedChats };
}
