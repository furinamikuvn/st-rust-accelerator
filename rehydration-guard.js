/**
 * Safety Cache & Write-Back Re-hydration Guard (Phase P9 — Zero Data-Loss Invariant).
 * Protects character cards (`json_data`, `character_book`, `tavern_helper`, `regex_scripts`)
 * and chat payloads (`chat_metadata`, `variables`, cold/proxied entries) from destructive
 * write-backs when fields are stripped or Copy-on-Write proxied in RAM.
 */

import { ProxyVariableGuard } from './proxy-variable-guard.js';

const STRIPPED_SENTINEL = '__ST_RUST_STRIPPED__';
const UNSET_SENTINEL = '__@@UNSET@@__';
const MERGE_CONTROL_KEYS = new Set(['avatar', 'avatars', 'filter', 'json_data']);
const DEFAULT_MAX_CACHE_BYTES = 8 * 1024 * 1024;
const DEFAULT_MAX_CHATS = 1;

function debugLog(message, ...args) {
    if (typeof window !== 'undefined' && window.__ST_RUST_DEBUG) {
        console.debug(`[ST-Rust][Rehydration] ${message}`, ...args);
    }
}

/**
 * Recursively applies partial attribute updates into a target object (in-place),
 * respecting SillyTavern's `__@@UNSET@@__` sentinel deletion convention.
 *
 * @param {Object} target
 * @param {Object} source
 * @returns {Object}
 */
function deepMergeInPlace(target, source) {
    if (!target || typeof target !== 'object' || !source || typeof source !== 'object') {
        return target;
    }
    for (const key of Object.keys(source)) {
        const srcVal = source[key];
        if (srcVal === undefined) continue;
        if (srcVal === UNSET_SENTINEL) {
            delete target[key];
            continue;
        }
        if (
            srcVal !== null &&
            typeof srcVal === 'object' &&
            !Array.isArray(srcVal) &&
            target[key] !== null &&
            typeof target[key] === 'object' &&
            !Array.isArray(target[key])
        ) {
            deepMergeInPlace(target[key], srcVal);
        } else {
            target[key] = srcVal;
        }
    }
    return target;
}

/**
 * Removes `/api/characters/merge-attributes` control keys (`avatar`, `avatars`, `filter`, `json_data`)
 * so they are never merged into root card JSON data.
 *
 * @param {Object} mergePayload
 * @returns {Object}
 */
function sanitizeMergePayload(mergePayload) {
    if (!mergePayload || typeof mergePayload !== 'object') return {};
    const clean = {};
    for (const key of Object.keys(mergePayload)) {
        if (!MERGE_CONTROL_KEYS.has(key)) {
            clean[key] = mergePayload[key];
        }
    }
    return clean;
}

/**
 * Checks whether an object or any nested key carries actual ST-Rust strip/vault markers
 * (`__st_rust_stripped`, `__st_rust_vault_ref !== undefined`, or non-`mes` `STRIPPED_SENTINEL`).
 * Ignores raw occurrences inside plain message text strings (such as `mes`).
 *
 * @param {any} value
 * @returns {boolean}
 */
function hasVaultPlaceholders(value, seen = new WeakSet()) {
    if (!value || typeof value !== 'object') return false;
    if (seen.has(value)) return false;
    seen.add(value);

    if (value.__st_rust_stripped || value.__st_rust_vault_ref !== undefined) {
        return true;
    }
    if (Array.isArray(value)) {
        for (let i = 0; i < value.length; i++) {
            if (hasVaultPlaceholders(value[i], seen)) return true;
        }
        return false;
    }
    for (const key of Object.keys(value)) {
        const child = value[key];
        if (key !== 'mes' && child === STRIPPED_SENTINEL) {
            return true;
        }
        if (hasVaultPlaceholders(child, seen)) return true;
    }
    return false;
}

/**
 * Checks whether an object or any nested key carries ST-Rust strip/vault markers or CoW proxies.
 *
 * @param {any} value
 * @returns {boolean}
 */
function hasStrippedOrProxyState(value, seen = new WeakSet()) {
    if (!value || typeof value !== 'object') return false;
    if (ProxyVariableGuard.isCoWProxy(value)) return true;
    if (seen.has(value)) return false;
    seen.add(value);

    if (value.__st_rust_stripped || value.__st_rust_vault_ref !== undefined) {
        return true;
    }
    if (Array.isArray(value)) {
        for (let i = 0; i < value.length; i++) {
            if (hasStrippedOrProxyState(value[i], seen)) return true;
        }
        return false;
    }
    for (const key of Object.keys(value)) {
        const child = value[key];
        if (key !== 'mes' && child === STRIPPED_SENTINEL) {
            return true;
        }
        if (hasStrippedOrProxyState(child, seen)) return true;
    }
    return false;
}

/**
 * Strips internal marker properties prior to disk serialization.
 *
 * @param {Object} obj
 */
function cleanInternalMarkers(obj) {
    if (!obj || typeof obj !== 'object') return;
    delete obj.__st_rust_stripped;
    delete obj.__st_rust_vault_ref;
    delete obj.__st_rust_restripped_shallow;
    if (obj.chat_metadata && typeof obj.chat_metadata === 'object') {
        delete obj.chat_metadata.__st_rust_stripped;
        delete obj.chat_metadata.__st_rust_vault_ref;
    }
}

function extractVaultRefHex(value) {
    if (value && typeof value === 'object' && typeof value.__st_rust_vault_ref === 'string') {
        return value.__st_rust_vault_ref;
    }
    return null;
}

class RehydrationGuard {
    /**
     * @param {Object} [options={}]
     * @param {number} [options.maxCacheBytes=8388608] - LRU cap for in-memory character json_data safety cache (<= 8 MiB)
     * @param {number} [options.maxChatSnapshots=5] - Bounded LRU count for chat Line 0 / stripped backups
     * @param {number} [options.maxWarmReadBytes=8388608] - Bounded LRU cap for warm cold-chat read cache
     * @param {Function} [options.getOriginalFetch] - Returns un-intercepted native fetch function
     * @param {Function} [options.getLine0FromVault] - Optional WASM vault Line 0 getter
     * @param {Function} [options.getMessageFromVault] - Optional WASM vault message getter
     */
    constructor(options = {}) {
        this.maxCacheBytes = options.maxCacheBytes ?? DEFAULT_MAX_CACHE_BYTES;
        this.maxChatSnapshots = options.maxChatSnapshots ?? DEFAULT_MAX_CHATS;
        this.maxWarmReadBytes = options.maxWarmReadBytes ?? 8 * 1024 * 1024;
        this.getOriginalFetch = options.getOriginalFetch || (() => (typeof window !== 'undefined' ? window.fetch : null));
        this.getRequestHeaders = options.getRequestHeaders || null;
        this.getLine0FromVault = options.getLine0FromVault || (() => null);
        this.getMessageFromVault = options.getMessageFromVault || (() => null);
        this.vaultClient = options.vaultClient || null;

        this.characterCache = new Map();
        this.knownStrippedAvatars = new Set();
        this.workerBackedAvatars = new Set();
        this.hydratedColdPathsByAvatar = new Map();
        this.knownStrippedChats = new Set();
        this.activeHydratedAvatar = null;
        this.currentCacheBytes = 0;

        this.chatCache = new Map();
        this.latestChatKey = null;
        this.warmReadCache = new Map();
        this.warmReadCacheBytes = 0;

        this.stats = {
            charactersCaptured: 0,
            charactersEvictedToServerFallback: 0,
            charactersRehydrated: 0,
            characterFormSyncs: 0,
            cacheMissRecoveries: 0,
            workerVaultCharHits: 0,
            workerVaultChatHydrations: 0,
            activeCardSubtreeRehydrations: 0,
            failClosedEditBlocks: 0,
            failClosedChatSaveBlocks: 0,
            mergeAttributePatches: 0,
            invalidations: 0,
            chatsCaptured: 0,
            chatsRehydrated: 0,
            proxiesUnwrapped: 0,
            coldReadVaultRefsDetected: 0,
            warmReadHydrations: 0,
            warmReadCacheHits: 0,
            warmChatVariablesHydrated: 0,
            singleChatEvictions: 0,
            singleChatFreedWarmBytes: 0,
            singleChatEvictedVaultChats: 0,
        };
    }

    setVaultClient(client) {
        this.vaultClient = client || null;
    }

    registerKnownStrippedAvatars(avatars = [], fromWorker = true) {
        if (!Array.isArray(avatars)) return;
        for (let i = 0; i < avatars.length; i++) {
            const key = String(avatars[i] || '').trim();
            if (!key) continue;
            this.knownStrippedAvatars.add(key);
            if (fromWorker) {
                this.workerBackedAvatars.add(key);
            }
        }
    }

    markStrippedChat(chatKey) {
        const key = String(chatKey || 'active_chat');
        this.knownStrippedChats.add(key);
        this.latestChatKey = key;
    }

    hasTrackedStrippedChats() {
        return this.knownStrippedChats.size > 0 || this.chatCache.size > 0;
    }

    /**
     * Evicts all main-thread + Worker Vault state associated with a deleted or renamed chatKey.
     *
     * @param {string} chatKey
     * @param {Object} [options={}]
     * @returns {Promise<{ clearedLocal: boolean, vaultResult: Object|null }>}
     */
    async evictChat(chatKey, options = {}) {
        const key = String(chatKey || '').trim();
        if (!key) return { clearedLocal: false, vaultResult: null };

        let clearedLocal = false;
        if (this.chatCache.has(key)) {
            this.chatCache.delete(key);
            clearedLocal = true;
        }
        if (this.knownStrippedChats.has(key)) {
            this.knownStrippedChats.delete(key);
            clearedLocal = true;
        }
        if (this.latestChatKey === key) {
            this.latestChatKey = '';
            clearedLocal = true;
        }
        const prefix = `${key}::`;
        for (const [warmKey, entry] of this.warmReadCache.entries()) {
            if (warmKey.startsWith(prefix)) {
                this.warmReadCache.delete(warmKey);
                if (entry) {
                    this.warmReadCacheBytes = Math.max(0, this.warmReadCacheBytes - entry.bytes);
                }
                clearedLocal = true;
            }
        }

        let vaultResult = null;
        if (options.evictVault !== false && this.vaultClient && typeof this.vaultClient.evictChat === 'function') {
            try {
                vaultResult = await this.vaultClient.evictChat(key);
            } catch (_) {}
        }
        return { clearedLocal, vaultResult };
    }

    /**
     * Builds canonical `chatKey` and evicts on chat delete / rename / group delete.
     *
     * @param {string} scopeKey `avatar_url` for 1-1 chat or `'group'` for group chat
     * @param {string} chatFile Chat filename or group chat id (with or without `.jsonl`)
     */
    async evictChatByFile(scopeKey, chatFile) {
        const scope = String(scopeKey || '').trim();
        const fileBase = String(chatFile || '').replace(/\.jsonl$/i, '').trim();
        if (!fileBase) return { clearedLocal: false, vaultResult: null };
        const candidateKeys = new Set();
        if (scope) {
            candidateKeys.add(`${scope}::${fileBase}`);
        }
        for (const tracked of this.knownStrippedChats) {
            if (tracked === fileBase || tracked.endsWith(`::${fileBase}`)) {
                candidateKeys.add(tracked);
            }
        }
        for (const cached of this.chatCache.keys()) {
            if (cached === fileBase || cached.endsWith(`::${fileBase}`)) {
                candidateKeys.add(cached);
            }
        }
        let lastRes = { clearedLocal: false, vaultResult: null };
        for (const k of candidateKeys) {
            lastRes = await this.evictChat(k);
        }
        return lastRes;
    }

    /**
     * Strict Single-Active-Chat Heap Discipline (D36 / P21):
     * Immediately reclaims `chatCache`, `warmReadCache`, Worker Ring Arena chat entries,
     * and non-active character LRU caches whenever the user switches to a different chat.
     *
     * @param {string} activeChatKey
     * @param {Object} [options={}]
     * @returns {Promise<{ activeChatKey: string, evictedChats: number, freedWarmBytes: number, evictedVaultChats: number }>}
     */
    async enforceSingleActiveChat(activeChatKey, options = {}) {
        const keepKey = String(activeChatKey || '').trim();
        let evictedChats = 0;
        let freedWarmBytes = 0;
        let evictedVaultChats = 0;

        for (const k of Array.from(this.chatCache.keys())) {
            if (keepKey && k === keepKey) continue;
            this.chatCache.delete(k);
            evictedChats++;
        }

        const keepPrefix = keepKey ? `${keepKey}::` : '';
        for (const [warmKey, entry] of Array.from(this.warmReadCache.entries())) {
            if (keepPrefix && warmKey.startsWith(keepPrefix)) continue;
            this.warmReadCache.delete(warmKey);
            if (entry && entry.bytes) {
                this.warmReadCacheBytes = Math.max(0, this.warmReadCacheBytes - entry.bytes);
                freedWarmBytes += entry.bytes;
            }
        }

        const oldVaultKeys = [];
        for (const k of Array.from(this.knownStrippedChats)) {
            if (keepKey && k === keepKey) continue;
            this.knownStrippedChats.delete(k);
            oldVaultKeys.push(k);
        }

        if (options.evictVault !== false && this.vaultClient && typeof this.vaultClient.evictChat === 'function') {
            for (const oldKey of oldVaultKeys) {
                try {
                    const res = await this.vaultClient.evictChat(oldKey);
                    if (res && res.evicted) evictedVaultChats++;
                } catch (_) {}
            }
        }

        const activeAvatar = String(options.activeAvatar || '').trim();
        if (activeAvatar) {
            for (const [av, entry] of Array.from(this.characterCache.entries())) {
                if (av !== activeAvatar) {
                    this.characterCache.delete(av);
                    if (entry) {
                        this.currentCacheBytes = Math.max(0, this.currentCacheBytes - entry.byteLength);
                    }
                }
            }
            for (const av of Array.from(this.hydratedColdPathsByAvatar.keys())) {
                if (av !== activeAvatar) {
                    this.hydratedColdPathsByAvatar.delete(av);
                }
            }
            this.activeHydratedAvatar = activeAvatar;
        }

        if (keepKey) {
            this.latestChatKey = keepKey;
        }

        if (evictedChats > 0 || freedWarmBytes > 0 || evictedVaultChats > 0) {
            this.stats.singleChatEvictions++;
            this.stats.singleChatFreedWarmBytes += freedWarmBytes;
            this.stats.singleChatEvictedVaultChats += evictedVaultChats;
        }

        return {
            activeChatKey: keepKey,
            evictedChats,
            freedWarmBytes,
            evictedVaultChats,
        };
    }

    /**
     * Derives canonical lookup key for a character card object.
     *
     * @param {Object} charObj
     * @returns {string}
     */
    getCharacterKey(charObj) {
        if (!charObj || typeof charObj !== 'object') return '';
        return String(charObj.avatar || charObj.avatar_url || charObj.name || '').trim();
    }

    /**
     * Evicts oldest cached `json_data` entries when cache budget is exceeded.
     * Evicted avatars remain tracked in `knownStrippedAvatars` for lossless `/api/characters/get` recovery.
     *
     * @param {number} incomingBytes
     */
    _evictIfNeeded(incomingBytes) {
        if (incomingBytes > this.maxCacheBytes) return;
        while (this.currentCacheBytes + incomingBytes > this.maxCacheBytes && this.characterCache.size > 0) {
            const oldestKey = this.characterCache.keys().next().value;
            const oldest = this.characterCache.get(oldestKey);
            this.characterCache.delete(oldestKey);
            if (oldest) {
                this.currentCacheBytes -= oldest.byteLength;
                this.stats.charactersEvictedToServerFallback++;
            }
        }
    }

    /**
     * Captures intact `json_data` into the bounded LRU cache before RAM stripping occurs.
     *
     * @param {Object} charObj
     * @returns {boolean} True if captured
     */
    captureCharacter(charObj) {
        if (!charObj || typeof charObj.json_data !== 'string') return false;
        const raw = charObj.json_data;
        if (raw.length === 0 || raw === STRIPPED_SENTINEL) return false;

        const key = this.getCharacterKey(charObj);
        if (!key) return false;

        this.knownStrippedAvatars.add(key);

        if (raw.length > this.maxCacheBytes) {
            // Too large for local LRU; drop previous RAM copy only and rely on Worker Vault / disk /api/characters/get fallback.
            this.invalidateCharacter(key, { keepKnownFlag: true, keepWorker: true });
            this.stats.charactersCaptured++;
            this.stats.charactersEvictedToServerFallback++;
            return true;
        }

        if (this.characterCache.has(key)) {
            const prev = this.characterCache.get(key);
            this.currentCacheBytes -= prev.byteLength;
            this.characterCache.delete(key);
        }

        this._evictIfNeeded(raw.length);
        this.characterCache.set(key, {
            avatar: key,
            name: charObj.name || '',
            rawJsonData: raw,
            byteLength: raw.length,
            updatedAt: Date.now(),
        });
        this.currentCacheBytes += raw.length;
        this.stats.charactersCaptured++;
        return true;
    }

    /**
     * Returns cached `json_data` string for an avatar if currently hot in LRU.
     *
     * @param {string} avatar
     * @returns {string|null}
     */
    getCachedCharacterJson(avatar) {
        const key = String(avatar || '').trim();
        if (!key || !this.characterCache.has(key)) return null;
        const entry = this.characterCache.get(key);
        // Refresh LRU recency order.
        this.characterCache.delete(key);
        this.characterCache.set(key, entry);
        return entry.rawJsonData;
    }

    /**
     * Marks cached `json_data` invalid (for edits, renames, or deletes).
     *
     * @param {string} avatar
     * @param {Object} [options={}]
     */
    invalidateCharacter(avatar, options = {}) {
        const key = String(avatar || '').trim();
        if (!key) return;
        const existing = this.characterCache.get(key);
        if (existing) {
            this.currentCacheBytes -= existing.byteLength;
            this.characterCache.delete(key);
        }
        if (!options.keepKnownFlag) {
            this.knownStrippedAvatars.delete(key);
        }
        if (!options.keepWorker) {
            this.workerBackedAvatars.delete(key);
            this.hydratedColdPathsByAvatar.delete(key);
            if (this.vaultClient && typeof this.vaultClient.invalidateCharacters === 'function') {
                this.vaultClient.invalidateCharacters({ avatar: key }).catch(() => {});
            }
        }
        this.stats.invalidations++;
    }

    /**
     * Clears the entire warm character LRU cache (used for bulk `avatars: []` merge-attributes).
     * Preserves `knownStrippedAvatars` by default so Fail-Closed protection stays armed.
     *
     * @param {Object} [options={}]
     */
    clearCharacterCache(options = { keepKnownFlag: true }) {
        const clearedCount = this.characterCache.size;
        this.characterCache.clear();
        this.currentCacheBytes = 0;
        if (options.keepKnownFlag === false) {
            this.knownStrippedAvatars.clear();
        }
        if (!options.keepWorker) {
            this.workerBackedAvatars.clear();
            if (this.vaultClient && typeof this.vaultClient.invalidateCharacters === 'function') {
                this.vaultClient.invalidateCharacters({ clearAll: true }).catch(() => {});
            }
        }
        this.stats.invalidations += clearedCount || 1;
    }

    /**
     * Keeps cached `json_data` and active `#character_json_data` form field aligned
     * when extensions write attributes via `/api/characters/merge-attributes`.
     *
     * @param {string} avatar
     * @param {Object} mergePayload
     * @param {Document} [doc]
     */
    applyMergeAttributes(avatar, mergePayload, doc = typeof document !== 'undefined' ? document : null) {
        const key = String(avatar || '').trim();
        if (!key || !mergePayload || typeof mergePayload !== 'object') return false;

        const cleanUpdate = sanitizeMergePayload(mergePayload);
        if (Object.keys(cleanUpdate).length === 0) return false;

        const cached = this.getCachedCharacterJson(key);
        if (!cached) {
            this.invalidateCharacter(key, { keepKnownFlag: true });
            return false;
        }

        try {
            const parsed = JSON.parse(cached);
            deepMergeInPlace(parsed, cleanUpdate);
            const updatedStr = JSON.stringify(parsed);

            const prev = this.characterCache.get(key);
            if (prev) {
                this.currentCacheBytes -= prev.byteLength;
                this.characterCache.delete(key);
            }
            if (updatedStr.length <= this.maxCacheBytes) {
                this._evictIfNeeded(updatedStr.length);
                this.characterCache.set(key, {
                    avatar: key,
                    name: prev ? prev.name : '',
                    rawJsonData: updatedStr,
                    byteLength: updatedStr.length,
                    updatedAt: Date.now(),
                });
                this.currentCacheBytes += updatedStr.length;
            }

            if (doc && doc.querySelector) {
                const avatarPole = doc.querySelector('#avatar_url_pole');
                const formJsonEl = doc.querySelector('#character_json_data');
                if (formJsonEl && (!avatarPole || avatarPole.value === key)) {
                    formJsonEl.value = updatedStr;
                }
            }
            this.stats.mergeAttributePatches++;
            return true;
        } catch (err) {
            debugLog('Failed to merge attributes in cache; invalidating for server fetch:', err);
            this.invalidateCharacter(key, { keepKnownFlag: true });
            return false;
        }
    }

    /**
     * Collects SillyTavern request headers (`X-CSRF-Token`, etc.) for authenticated fallback fetches.
     *
     * @param {HeadersInit|null} [extraHeaders=null]
     * @returns {Object}
     */
    _buildJsonHeaders(extraHeaders = null) {
        const headers = {};
        const headerSources = [];

        if (typeof this.getRequestHeaders === 'function') {
            try { headerSources.push(this.getRequestHeaders()); } catch (_) {}
        }
        if (typeof SillyTavern !== 'undefined' && SillyTavern.getContext) {
            try {
                const ctx = SillyTavern.getContext();
                if (ctx && typeof ctx.getRequestHeaders === 'function') {
                    headerSources.push(ctx.getRequestHeaders());
                }
            } catch (_) {}
        }
        if (typeof window !== 'undefined' && typeof window.getRequestHeaders === 'function') {
            try { headerSources.push(window.getRequestHeaders()); } catch (_) {}
        }

        for (const src of headerSources) {
            if (!src || typeof src !== 'object') continue;
            for (const k of Object.keys(src)) {
                if (typeof src[k] === 'string' && src[k].length > 0) {
                    headers[k] = src[k];
                }
            }
        }

        if (extraHeaders) {
            const csrfFromExtra = this._readHeader(extraHeaders, 'x-csrf-token');
            if (csrfFromExtra) {
                headers['X-CSRF-Token'] = csrfFromExtra;
            }
        }

        headers['Content-Type'] = 'application/json';
        return headers;
    }

    /**
     * Checks whether this card's `json_data` was previously stripped by ST-Rust.
     *
     * @param {string} avatar
     * @returns {boolean}
     */
    _isAvatarKnownStripped(avatar) {
        const key = String(avatar || '').trim();
        if (!key) return false;
        if (this.knownStrippedAvatars.has(key)) return true;

        try {
            let chars = null;
            if (typeof SillyTavern !== 'undefined' && SillyTavern.getContext) {
                chars = SillyTavern.getContext()?.characters;
            }
            if (!Array.isArray(chars) && typeof window !== 'undefined') {
                chars = window.characters;
            }
            if (Array.isArray(chars)) {
                return chars.some(c => c && this.getCharacterKey(c) === key && Boolean(c.__st_rust_stripped));
            }
        } catch (_) {}
        return false;
    }

    /**
     * Resolves full `json_data` from warm cache, falling back to authenticated `/api/characters/get`.
     *
     * @param {string} avatar
     * @param {Function|null} [fetchFn=null]
     * @param {HeadersInit|null} [extraHeaders=null]
     * @returns {Promise<string|null>}
     */
    async resolveCharacterJsonData(avatar, fetchFn = null, extraHeaders = null) {
        const key = String(avatar || '').trim();
        if (!key) return null;

        const cached = this.getCachedCharacterJson(key);
        if (cached) return cached;

        if (this.vaultClient && typeof this.vaultClient.hydrateCharacter === 'function') {
            try {
                const res = await this.vaultClient.hydrateCharacter(key, ['json_data']);
                if (res && res.found && typeof res.jsonData === 'string' && res.jsonData.length > 0) {
                    this.stats.workerVaultCharHits++;
                    this.captureCharacter({ avatar: key, json_data: res.jsonData });
                    return res.jsonData;
                }
            } catch (err) {
                debugLog(`Worker OPFS vault char lookup failed for "${key}":`, err);
            }
        }

        const upstreamFetch = fetchFn || this.getOriginalFetch();
        if (typeof upstreamFetch !== 'function') return null;

        try {
            const res = await upstreamFetch('/api/characters/get', {
                method: 'POST',
                headers: this._buildJsonHeaders(extraHeaders),
                body: JSON.stringify({ avatar_url: key }),
            });
            if (!res || !res.ok) return null;

            const payload = await res.json();
            const charObj = payload && payload.character ? payload.character : payload;
            const rawJson = charObj && typeof charObj.json_data === 'string' && charObj.json_data.length > 0
                ? charObj.json_data
                : null;

            if (rawJson) {
                this.captureCharacter({ avatar: key, name: charObj.name || '', json_data: rawJson });
                this.stats.cacheMissRecoveries++;
                return rawJson;
            }
        } catch (err) {
            debugLog(`Cache-miss server recovery failed for "${key}":`, err);
        }
        return null;
    }

    /**
     * Rehydrates cold character subtrees (`character_book`, `tavern_helper`, `regex_scripts`)
     * on the active card prior to character editor opening or script execution.
     */
    async hydrateCharacterColdFields(charObj, fetchFn = null, extraHeaders = null) {
        if (!charObj || typeof charObj !== 'object') return false;
        const avatar = this.getCharacterKey(charObj);
        if (!avatar) return false;

        const dataObj = charObj.data && typeof charObj.data === 'object' ? charObj.data : null;
        if (!dataObj) return false;

        const needed = [];
        if (dataObj.character_book === STRIPPED_SENTINEL) needed.push('data.character_book');
        if (dataObj.extensions && dataObj.extensions.tavern_helper === STRIPPED_SENTINEL) {
            needed.push('data.extensions.tavern_helper');
        }
        if (dataObj.extensions && dataObj.extensions.regex_scripts === STRIPPED_SENTINEL) {
            needed.push('data.extensions.regex_scripts');
        }
        if (needed.length === 0) return false;

        let hydratedAny = false;
        let trackedSet = this.hydratedColdPathsByAvatar.get(avatar);
        const markHydratedPath = (fieldPath) => {
            hydratedAny = true;
            if (!trackedSet) {
                trackedSet = new Set();
                this.hydratedColdPathsByAvatar.set(avatar, trackedSet);
            }
            trackedSet.add(fieldPath);
        };

        if (this.vaultClient && typeof this.vaultClient.hydrateCharacter === 'function') {
            try {
                const res = await this.vaultClient.hydrateCharacter(avatar, needed);
                if (res && res.fields) {
                    if (res.fields['data.character_book'] !== undefined) {
                        dataObj.character_book = res.fields['data.character_book'];
                        markHydratedPath('data.character_book');
                    }
                    if (res.fields['data.extensions.tavern_helper'] !== undefined && dataObj.extensions) {
                        dataObj.extensions.tavern_helper = res.fields['data.extensions.tavern_helper'];
                        markHydratedPath('data.extensions.tavern_helper');
                    }
                    if (res.fields['data.extensions.regex_scripts'] !== undefined && dataObj.extensions) {
                        dataObj.extensions.regex_scripts = res.fields['data.extensions.regex_scripts'];
                        markHydratedPath('data.extensions.regex_scripts');
                    }
                }
            } catch (err) {
                debugLog(`Worker subtree hydration failed for "${avatar}":`, err);
            }
        }

        // Fallback to server if any requested subtree remains a sentinel
        const stillMissing =
            dataObj.character_book === STRIPPED_SENTINEL ||
            dataObj.extensions?.tavern_helper === STRIPPED_SENTINEL ||
            dataObj.extensions?.regex_scripts === STRIPPED_SENTINEL;

        if (stillMissing) {
            const upstreamFetch = fetchFn || this.getOriginalFetch();
            if (typeof upstreamFetch === 'function') {
                try {
                    const res = await upstreamFetch('/api/characters/get', {
                        method: 'POST',
                        headers: this._buildJsonHeaders(extraHeaders),
                        body: JSON.stringify({ avatar_url: avatar }),
                    });
                    if (res && res.ok) {
                        const payload = await res.json();
                        const fullChar = payload && payload.character ? payload.character : payload;
                        if (fullChar && fullChar.data) {
                            if (dataObj.character_book === STRIPPED_SENTINEL && fullChar.data.character_book !== undefined) {
                                dataObj.character_book = fullChar.data.character_book;
                                markHydratedPath('data.character_book');
                            }
                            if (dataObj.extensions?.tavern_helper === STRIPPED_SENTINEL && fullChar.data.extensions?.tavern_helper !== undefined) {
                                dataObj.extensions.tavern_helper = fullChar.data.extensions.tavern_helper;
                                markHydratedPath('data.extensions.tavern_helper');
                            }
                            if (dataObj.extensions?.regex_scripts === STRIPPED_SENTINEL && fullChar.data.extensions?.regex_scripts !== undefined) {
                                dataObj.extensions.regex_scripts = fullChar.data.extensions.regex_scripts;
                                markHydratedPath('data.extensions.regex_scripts');
                            }
                        }
                    }
                } catch (_) {}
            }
        }

        const hasRemainingSentinel =
            dataObj.character_book === STRIPPED_SENTINEL ||
            dataObj.extensions?.tavern_helper === STRIPPED_SENTINEL ||
            dataObj.extensions?.regex_scripts === STRIPPED_SENTINEL;
        if (!hasRemainingSentinel && charObj.__st_rust_restripped_shallow) {
            charObj.shallow = false;
            delete charObj.__st_rust_restripped_shallow;
        }

        if (hydratedAny) {
            this.stats.activeCardSubtreeRehydrations++;
        }
        return hydratedAny;
    }

    /**
     * Releases cold subtrees back to sentinels when switching away from a previously active character
     * whose intact copy is safely backed in the Worker OPFS/IDB Cold Vault.
     */
    reStripCharacterColdFields(charObj) {
        if (!charObj || typeof charObj !== 'object') return false;
        const avatar = this.getCharacterKey(charObj);
        if (!avatar || !this.workerBackedAvatars.has(avatar) || !this.vaultClient?.isReady()) {
            return false;
        }
        const trackedPaths = this.hydratedColdPathsByAvatar.get(avatar);
        let changed = false;
        let strippedSubtree = false;
        if (typeof charObj.json_data === 'string' && charObj.json_data.length > 1000) {
            charObj.json_data = '';
            charObj.__st_rust_stripped = true;
            changed = true;
        }
        if (trackedPaths && charObj.data && typeof charObj.data === 'object') {
            if (
                trackedPaths.has('data.character_book') &&
                charObj.data.character_book &&
                typeof charObj.data.character_book === 'object'
            ) {
                charObj.data.character_book = STRIPPED_SENTINEL;
                changed = true;
                strippedSubtree = true;
            }
            // D41: Never re-strip data.extensions.tavern_helper or regex_scripts when switching cards,
            // so MVU scripts & Character Regex remain intact in RAM without write-back wipe risk.
        }
        if (strippedSubtree && !charObj.shallow) {
            charObj.shallow = true;
            charObj.__st_rust_restripped_shallow = true;
        }
        return changed;
    }

    _containsStrippedSentinel(val, seen = new WeakSet()) {
        if (val === STRIPPED_SENTINEL) return true;
        if (!val || typeof val !== 'object') return false;
        if (seen.has(val)) return false;
        seen.add(val);
        if (Array.isArray(val)) {
            for (let i = 0; i < val.length; i++) {
                if (this._containsStrippedSentinel(val[i], seen)) return true;
            }
            return false;
        }
        for (const k of Object.keys(val)) {
            if (this._containsStrippedSentinel(val[k], seen)) return true;
        }
        return false;
    }

    _repairStrippedTreeFromSource(target, source, seen = new WeakSet()) {
        let repairedCount = 0;
        let unresolvedCount = 0;
        if (!target || typeof target !== 'object') {
            return { repairedCount, unresolvedCount };
        }
        if (seen.has(target)) {
            return { repairedCount, unresolvedCount };
        }
        seen.add(target);

        const cloneValue = (v) => (v !== null && typeof v === 'object' ? JSON.parse(JSON.stringify(v)) : v);

        if (Array.isArray(target)) {
            for (let i = 0; i < target.length; i++) {
                const item = target[i];
                if (item === STRIPPED_SENTINEL) {
                    if (Array.isArray(source) && i < source.length && source[i] !== STRIPPED_SENTINEL) {
                        target[i] = cloneValue(source[i]);
                        repairedCount++;
                    } else {
                        unresolvedCount++;
                    }
                } else if (item && typeof item === 'object') {
                    const sub = this._repairStrippedTreeFromSource(item, Array.isArray(source) ? source[i] : null, seen);
                    repairedCount += sub.repairedCount;
                    unresolvedCount += sub.unresolvedCount;
                }
            }
            return { repairedCount, unresolvedCount };
        }

        for (const key of Object.keys(target)) {
            const val = target[key];
            if (val === STRIPPED_SENTINEL) {
                if (source && typeof source === 'object' && Object.prototype.hasOwnProperty.call(source, key) && source[key] !== STRIPPED_SENTINEL) {
                    target[key] = cloneValue(source[key]);
                    repairedCount++;
                } else {
                    unresolvedCount++;
                }
            } else if (val && typeof val === 'object') {
                const srcChild = source && typeof source === 'object' ? source[key] : null;
                const sub = this._repairStrippedTreeFromSource(val, srcChild, seen);
                repairedCount += sub.repairedCount;
                unresolvedCount += sub.unresolvedCount;
            }
        }
        return { repairedCount, unresolvedCount };
    }

    async _resolveSourceCardDataOrThrow(avatar, fetchFn, extraHeaders, resolvedJsonCache = null) {
        let rawJson = resolvedJsonCache;
        if (!rawJson) {
            rawJson = await this.resolveCharacterJsonData(avatar, fetchFn, extraHeaders);
        }
        if (!rawJson) {
            this.stats.failClosedEditBlocks++;
            throw new Error(
                `[ST-Rust] Fail-closed data-loss protection: aborted character write for "${avatar}" because original extensions/data could not be recovered.`
            );
        }
        try {
            const parsed = JSON.parse(rawJson);
            const dataObj = parsed && parsed.data && typeof parsed.data === 'object' ? parsed.data : parsed;
            return { rawJson, dataObj };
        } catch (_) {
            this.stats.failClosedEditBlocks++;
            throw new Error(
                `[ST-Rust] Fail-closed data-loss protection: aborted character write for "${avatar}" due to malformed source card JSON.`
            );
        }
    }

    async _rehydrateExtensionsFieldOrThrow(rawExtensionsStr, avatar, fetchFn, extraHeaders, resolvedJsonCache = null) {
        if (typeof rawExtensionsStr !== 'string' || !rawExtensionsStr.includes(STRIPPED_SENTINEL)) {
            return { modified: false, value: rawExtensionsStr, resolvedJson: resolvedJsonCache };
        }
        let extObj;
        try {
            extObj = JSON.parse(rawExtensionsStr);
        } catch (_) {
            this.stats.failClosedEditBlocks++;
            throw new Error(
                `[ST-Rust] Fail-closed data-loss protection: aborted character write for "${avatar}" because extensions JSON was unparseable while carrying ${STRIPPED_SENTINEL}.`
            );
        }
        if (!this._containsStrippedSentinel(extObj)) {
            return { modified: false, value: rawExtensionsStr, resolvedJson: resolvedJsonCache };
        }
        if (!avatar) {
            this.stats.failClosedEditBlocks++;
            throw new Error(
                `[ST-Rust] Fail-closed data-loss protection: aborted character write because extensions contained ${STRIPPED_SENTINEL} without an avatar key.`
            );
        }
        const { rawJson, dataObj } = await this._resolveSourceCardDataOrThrow(avatar, fetchFn, extraHeaders, resolvedJsonCache);
        const sourceExt = dataObj && dataObj.extensions && typeof dataObj.extensions === 'object' ? dataObj.extensions : null;
        const rep = this._repairStrippedTreeFromSource(extObj, sourceExt);
        if (!sourceExt || rep.unresolvedCount > 0 || this._containsStrippedSentinel(extObj)) {
            this.stats.failClosedEditBlocks++;
            throw new Error(
                `[ST-Rust] Fail-closed data-loss protection: aborted character write for "${avatar}" because extensions still contained ${STRIPPED_SENTINEL}.`
            );
        }
        return { modified: true, value: JSON.stringify(extObj), resolvedJson: rawJson };
    }

    /**
     * Resolves stripped `json_data` for `/api/characters/edit` or fails closed to prevent PNG data loss.
     */
    async _resolveStrippedJsonOrThrow(avatar, fetchFn, extraHeaders) {
        const restored = await this.resolveCharacterJsonData(avatar, fetchFn, extraHeaders);
        if (restored) {
            return restored;
        }
        if (this._isAvatarKnownStripped(avatar)) {
            this.stats.failClosedEditBlocks++;
            throw new Error(
                `[ST-Rust] Fail-closed data-loss protection: aborted POST /api/characters/edit for stripped card "${avatar}" because json_data re-hydration failed.`
            );
        }
        return null;
    }

    /**
     * Populates `#character_json_data` when SillyTavern opens Character Editor (`CHARACTER_EDITOR_OPENED`).
     * Ensures manual edits and `world-info.js` Primary World Unlink parse valid JSON instead of `""`.
     *
     * @param {number|string} chid
     * @param {Array} charactersList
     * @param {Document} [doc]
     * @returns {Promise<boolean>}
     */
    async syncCharacterFormDom(chid, charactersList, doc = typeof document !== 'undefined' ? document : null) {
        if (!doc || !doc.querySelector || !Array.isArray(charactersList)) return false;
        const idx = Number(chid);
        const charObj = Number.isInteger(idx) ? charactersList[idx] : null;
        if (!charObj) return false;

        const key = this.getCharacterKey(charObj);
        if (key && this.activeHydratedAvatar && this.activeHydratedAvatar !== key) {
            const prev = charactersList.find(c => this.getCharacterKey(c) === this.activeHydratedAvatar);
            if (prev) this.reStripCharacterColdFields(prev);
        }
        await this.hydrateCharacterColdFields(charObj);
        if (key) this.activeHydratedAvatar = key;

        const formJsonEl = doc.querySelector('#character_json_data');
        if (!formJsonEl) return false;

        const currentVal = typeof formJsonEl.value === 'string' ? formJsonEl.value.trim() : '';
        if (currentVal.length > 0 && currentVal !== STRIPPED_SENTINEL) {
            return false;
        }

        if (!key) return false;
        if (!charObj.__st_rust_stripped && !this.knownStrippedAvatars.has(key) && !this.characterCache.has(key)) {
            return false;
        }

        const cached = this.getCachedCharacterJson(key);
        if (cached) {
            formJsonEl.value = cached;
            this.stats.characterFormSyncs++;
            return true;
        }

        const recovered = await this.resolveCharacterJsonData(key);
        if (!recovered) return false;

        // Guard against rapid character switching before async recovery settles.
        const avatarPole = doc.querySelector('#avatar_url_pole');
        if (avatarPole && avatarPole.value && avatarPole.value !== key) {
            return false;
        }
        if (!formJsonEl.value || formJsonEl.value.trim() === '' || formJsonEl.value === STRIPPED_SENTINEL) {
            formJsonEl.value = recovered;
            this.stats.characterFormSyncs++;
            return true;
        }
        return false;
    }

    /**
     * Guards `POST /api/characters/edit` payloads (FormData, URLSearchParams, or JSON string).
     * Rehydrates empty/sentinel `json_data` AND sentinel-tainted `extensions` / `data`,
     * enforcing fail-closed blocking if a stripped card cannot be recovered.
     *
     * @param {RequestInit} init
     * @param {Function} [fetchFn]
     * @returns {Promise<{ modified: boolean, avatar: string, byteLength: number }>}
     */
    async guardCharacterEditInit(init, fetchFn = null) {
        if (!init || !init.body) return { modified: false, avatar: '', byteLength: 0 };

        if (typeof FormData !== 'undefined' && init.body instanceof FormData) {
            const avatar = String(init.body.get('avatar_url') || '').trim();
            const rawJson = init.body.get('json_data');
            const trimmed = typeof rawJson === 'string' ? rawJson.trim() : '';
            const rawExt = init.body.get('extensions');

            let modified = false;
            let resolvedJson = null;
            let restoredBytes = trimmed.length;

            if (rawJson !== null && (trimmed === '' || trimmed === STRIPPED_SENTINEL) && avatar) {
                resolvedJson = await this._resolveStrippedJsonOrThrow(avatar, fetchFn, init.headers);
                if (resolvedJson) {
                    init.body.set('json_data', resolvedJson);
                    restoredBytes = resolvedJson.length;
                    modified = true;
                }
            }

            if (typeof rawExt === 'string' && rawExt.includes(STRIPPED_SENTINEL)) {
                const extRes = await this._rehydrateExtensionsFieldOrThrow(rawExt, avatar, fetchFn, init.headers, resolvedJson);
                if (extRes.modified) {
                    init.body.set('extensions', extRes.value);
                    resolvedJson = extRes.resolvedJson || resolvedJson;
                    restoredBytes = Math.max(restoredBytes, extRes.value.length);
                    modified = true;
                }
            }

            if (modified) {
                this.stats.charactersRehydrated++;
                debugLog(`Rehydrated FormData edit payload (${restoredBytes} chars) for POST /api/characters/edit [${avatar}].`);
            }
            return { modified, avatar, byteLength: restoredBytes };
        }

        if (typeof URLSearchParams !== 'undefined' && init.body instanceof URLSearchParams) {
            const avatar = String(init.body.get('avatar_url') || '').trim();
            const rawJson = String(init.body.get('json_data') || '').trim();
            const rawExt = init.body.get('extensions');

            let modified = false;
            let resolvedJson = null;
            let restoredBytes = rawJson.length;

            if (init.body.has('json_data') && (rawJson === '' || rawJson === STRIPPED_SENTINEL) && avatar) {
                resolvedJson = await this._resolveStrippedJsonOrThrow(avatar, fetchFn, init.headers);
                if (resolvedJson) {
                    init.body.set('json_data', resolvedJson);
                    restoredBytes = resolvedJson.length;
                    modified = true;
                }
            }

            if (typeof rawExt === 'string' && rawExt.includes(STRIPPED_SENTINEL)) {
                const extRes = await this._rehydrateExtensionsFieldOrThrow(rawExt, avatar, fetchFn, init.headers, resolvedJson);
                if (extRes.modified) {
                    init.body.set('extensions', extRes.value);
                    restoredBytes = Math.max(restoredBytes, extRes.value.length);
                    modified = true;
                }
            }

            if (modified) {
                this.stats.charactersRehydrated++;
            }
            return { modified, avatar, byteLength: restoredBytes };
        }

        if (typeof init.body === 'string' && init.body.trim().startsWith('{')) {
            let bodyObj;
            try {
                bodyObj = JSON.parse(init.body);
            } catch (_) {
                return { modified: false, avatar: '', byteLength: 0 };
            }
            const avatar = String(bodyObj.avatar_url || bodyObj.avatar || '').trim();
            const hasJsonProp = Object.prototype.hasOwnProperty.call(bodyObj, 'json_data');
            const rawJson = typeof bodyObj.json_data === 'string' ? bodyObj.json_data.trim() : '';

            let modified = false;
            let resolvedJson = null;
            let restoredBytes = rawJson.length;

            if (hasJsonProp && (rawJson === '' || rawJson === STRIPPED_SENTINEL) && avatar) {
                resolvedJson = await this._resolveStrippedJsonOrThrow(avatar, fetchFn, init.headers);
                if (resolvedJson) {
                    bodyObj.json_data = resolvedJson;
                    restoredBytes = resolvedJson.length;
                    modified = true;
                }
            }

            if (typeof bodyObj.extensions === 'string' && bodyObj.extensions.includes(STRIPPED_SENTINEL)) {
                const extRes = await this._rehydrateExtensionsFieldOrThrow(bodyObj.extensions, avatar, fetchFn, init.headers, resolvedJson);
                if (extRes.modified) {
                    bodyObj.extensions = extRes.value;
                    resolvedJson = extRes.resolvedJson || resolvedJson;
                    modified = true;
                }
            } else if (bodyObj.extensions && typeof bodyObj.extensions === 'object' && this._containsStrippedSentinel(bodyObj.extensions)) {
                const src = await this._resolveSourceCardDataOrThrow(avatar, fetchFn, init.headers, resolvedJson);
                resolvedJson = src.rawJson;
                const sourceExt = src.dataObj && src.dataObj.extensions && typeof src.dataObj.extensions === 'object' ? src.dataObj.extensions : null;
                const rep = this._repairStrippedTreeFromSource(bodyObj.extensions, sourceExt);
                if (!sourceExt || rep.unresolvedCount > 0 || this._containsStrippedSentinel(bodyObj.extensions)) {
                    this.stats.failClosedEditBlocks++;
                    throw new Error(`[ST-Rust] Fail-closed data-loss protection: aborted POST /api/characters/edit for "${avatar}" because extensions contained ${STRIPPED_SENTINEL}.`);
                }
                modified = true;
            }

            if (bodyObj.data && typeof bodyObj.data === 'object' && this._containsStrippedSentinel(bodyObj.data)) {
                const src = await this._resolveSourceCardDataOrThrow(avatar, fetchFn, init.headers, resolvedJson);
                resolvedJson = src.rawJson;
                const rep = this._repairStrippedTreeFromSource(bodyObj.data, src.dataObj);
                if (!src.dataObj || rep.unresolvedCount > 0 || this._containsStrippedSentinel(bodyObj.data)) {
                    this.stats.failClosedEditBlocks++;
                    throw new Error(`[ST-Rust] Fail-closed data-loss protection: aborted POST /api/characters/edit for "${avatar}" because data contained ${STRIPPED_SENTINEL}.`);
                }
                modified = true;
            }

            if (modified) {
                init.body = JSON.stringify(bodyObj);
                restoredBytes = init.body.length;
                this.stats.charactersRehydrated++;
            }
            return { modified, avatar, byteLength: restoredBytes };
        }

        return { modified: false, avatar: '', byteLength: 0 };
    }

    /**
     * Guards `POST /api/characters/merge-attributes` JSON payloads against `__ST_RUST_STRIPPED__`
     * corruption in `data`, `extensions`, or character subtree keys.
     *
     * @param {RequestInit} init
     * @param {Function} [fetchFn]
     * @returns {Promise<{ modified: boolean, avatar: string }>}
     */
    async guardCharacterMergeAttributesInit(init, fetchFn = null) {
        if (!init || typeof init.body !== 'string' || !init.body.trim().startsWith('{')) {
            return { modified: false, avatar: '' };
        }
        let bodyObj;
        try {
            bodyObj = JSON.parse(init.body);
        } catch (_) {
            return { modified: false, avatar: '' };
        }
        const avatar = String(bodyObj.avatar_url || bodyObj.avatar || '').trim();
        const extStringHasSentinel = typeof bodyObj.extensions === 'string' && bodyObj.extensions.includes(STRIPPED_SENTINEL);
        if (!extStringHasSentinel && !this._containsStrippedSentinel(bodyObj)) {
            return { modified: false, avatar };
        }

        const { rawJson, dataObj } = await this._resolveSourceCardDataOrThrow(avatar, fetchFn, init.headers, null);
        const sourceExt = dataObj && dataObj.extensions && typeof dataObj.extensions === 'object' ? dataObj.extensions : null;
        let modified = false;

        if (extStringHasSentinel) {
            const extRes = await this._rehydrateExtensionsFieldOrThrow(bodyObj.extensions, avatar, fetchFn, init.headers, rawJson);
            if (extRes.modified) {
                bodyObj.extensions = extRes.value;
                modified = true;
            }
        }
        if (bodyObj.extensions && typeof bodyObj.extensions === 'object' && this._containsStrippedSentinel(bodyObj.extensions)) {
            const rep = this._repairStrippedTreeFromSource(bodyObj.extensions, sourceExt);
            if (!sourceExt || rep.unresolvedCount > 0) {
                this.stats.failClosedEditBlocks++;
                throw new Error(`[ST-Rust] Fail-closed data-loss protection: aborted POST /api/characters/merge-attributes for "${avatar}".`);
            }
            modified = true;
        }
        if (bodyObj.data && typeof bodyObj.data === 'object' && this._containsStrippedSentinel(bodyObj.data)) {
            const rep = this._repairStrippedTreeFromSource(bodyObj.data, dataObj);
            if (!dataObj || rep.unresolvedCount > 0) {
                this.stats.failClosedEditBlocks++;
                throw new Error(`[ST-Rust] Fail-closed data-loss protection: aborted POST /api/characters/merge-attributes data for "${avatar}".`);
            }
            modified = true;
        }

        const syntheticSource = {
            ...(dataObj || {}),
            ...(sourceExt || {}),
        };
        const repTop = this._repairStrippedTreeFromSource(bodyObj, syntheticSource);
        if (repTop.repairedCount > 0) modified = true;

        if (repTop.unresolvedCount > 0 || this._containsStrippedSentinel(bodyObj)) {
            this.stats.failClosedEditBlocks++;
            throw new Error(
                `[ST-Rust] Fail-closed data-loss protection: aborted POST /api/characters/merge-attributes for "${avatar}" because ${STRIPPED_SENTINEL} remained unresolved.`
            );
        }

        if (modified) {
            init.body = JSON.stringify(bodyObj);
            this.stats.charactersRehydrated++;
        }
        return { modified, avatar };
    }

    /**
     * Captures chat metadata / stripped message backups so `POST /api/chats/save` stays lossless.
     *
     * @param {string} chatKey
     * @param {Array} chatArray
     * @param {Object} [options={}]
     */
    captureChat(chatKey, chatArray, options = {}) {
        if (!Array.isArray(chatArray) || chatArray.length === 0) return false;
        const resolvedKey = String(chatKey || 'active_chat');

        if (this.chatCache.has(resolvedKey)) {
            this.chatCache.delete(resolvedKey);
        }
        while (this.chatCache.size >= this.maxChatSnapshots) {
            const oldestKey = this.chatCache.keys().next().value;
            this.chatCache.delete(oldestKey);
        }

        const header = chatArray[0];
        const line0MetadataSnapshot = header && header.chat_metadata && (options.snapshotLine0 || header.__st_rust_stripped || header.chat_metadata.__st_rust_stripped)
            ? ProxyVariableGuard.unwrap(header.chat_metadata)
            : null;

        this.chatCache.set(resolvedKey, {
            chatKey: resolvedKey,
            line0MetadataSnapshot,
            strippedMessages: new Map(),
            hasStrippedOrProxied: Boolean(options.hasProxiedVariables || line0MetadataSnapshot),
            updatedAt: Date.now(),
        });
        this.latestChatKey = resolvedKey;
        this.stats.chatsCaptured++;
        return true;
    }

    /**
     * Registers cold metadata/message fields captured before intentional RAM pruning.
     *
     * @param {string} chatKey
     * @param {Object} line0Metadata
     * @param {Map<number, Object>} [strippedMessages]
     */
    registerChatBackup(chatKey, line0Metadata, strippedMessages = null) {
        const resolvedKey = String(chatKey || this.latestChatKey || 'active_chat');
        const existing = this.chatCache.get(resolvedKey) || {
            chatKey: resolvedKey,
            line0MetadataSnapshot: null,
            strippedMessages: new Map(),
            hasStrippedOrProxied: true,
            updatedAt: Date.now(),
        };
        if (line0Metadata) {
            existing.line0MetadataSnapshot = ProxyVariableGuard.unwrap(line0Metadata);
        }
        if (strippedMessages instanceof Map) {
            for (const [idx, msgSnap] of strippedMessages.entries()) {
                existing.strippedMessages.set(idx, ProxyVariableGuard.unwrap(msgSnap));
            }
        }
        existing.hasStrippedOrProxied = true;
        existing.updatedAt = Date.now();
        this.chatCache.set(resolvedKey, existing);
        this.latestChatKey = resolvedKey;
    }

    /**
     * Checks whether any character cards have been stripped/cached and require write-back guarding.
     *
     * @returns {boolean}
     */
    hasTrackedStrippedCharacters() {
        if (this.knownStrippedAvatars.size > 0 || this.workerBackedAvatars.size > 0 || this.characterCache.size > 0) {
            return true;
        }
        if (this.vaultClient && typeof this.vaultClient.getStats === 'function') {
            const st = this.vaultClient.getStats();
            if (st && st.charEntries > 0) return true;
        }
        return false;
    }

    /**
     * Checks whether any active chat has CoW proxies or stripped vault data requiring save inspection.
     *
     * @returns {boolean}
     */
    hasTrackedStrippedChats() {
        if (this.knownStrippedChats.size > 0) return true;
        if (this.vaultClient && typeof this.vaultClient.getStats === 'function') {
            const st = this.vaultClient.getStats();
            if (st && st.chatEntries > 0) return true;
        }
        for (const entry of this.chatCache.values()) {
            if (entry.hasStrippedOrProxied) return true;
        }
        return false;
    }

    /**
     * Restores stripped Line 0 metadata and cold/proxied messages inside a `/api/chats/save` payload.
     *
     * @param {Object} payload - Parsed `{ ch_name, file_name, chat, avatar_url, force }`
     * @returns {boolean} True if payload was modified/cleaned/unwrapped
     */
    rehydrateChatPayload(payload) {
        if (!payload || !Array.isArray(payload.chat) || payload.chat.length === 0) return false;

        const keyCandidates = [
            `${payload.avatar_url || ''}::${payload.file_name || ''}`,
            `${payload.ch_name || ''}::${payload.file_name || ''}`,
            payload.id ? `group::${payload.id}` : '',
            this.latestChatKey,
        ].filter(Boolean);

        let snapshotEntry = null;
        for (const k of keyCandidates) {
            if (this.chatCache.has(k)) {
                snapshotEntry = this.chatCache.get(k);
                break;
            }
        }

        let modified = false;

        // 1. Rehydrate Line 0 chatHeader if stripped or proxied.
        let header = payload.chat[0];
        if (hasStrippedOrProxyState(header)) {
            const headerWasProxied = ProxyVariableGuard.isCoWProxy(header) || (header.chat_metadata && ProxyVariableGuard.isCoWProxy(header.chat_metadata));
            header = ProxyVariableGuard.unwrap(header);
            payload.chat[0] = header;
            const headerHadPlaceholders = hasVaultPlaceholders(header);

            let vaultMeta = null;
            if (snapshotEntry && snapshotEntry.line0MetadataSnapshot) {
                vaultMeta = snapshotEntry.line0MetadataSnapshot;
            } else {
                const vaultStr = this.getLine0FromVault();
                if (typeof vaultStr === 'string' && vaultStr.length > 0) {
                    try {
                        const parsedVaultHeader = JSON.parse(vaultStr);
                        vaultMeta = parsedVaultHeader && parsedVaultHeader.chat_metadata ? parsedVaultHeader.chat_metadata : null;
                    } catch (_) {}
                }
            }

            if (vaultMeta && typeof vaultMeta === 'object') {
                const liveMeta = header.chat_metadata && typeof header.chat_metadata === 'object'
                    ? header.chat_metadata
                    : {};
                const mergedMeta = { ...vaultMeta };
                for (const mk of Object.keys(liveMeta)) {
                    const liveVal = liveMeta[mk];
                    const isPlaceholder =
                        liveVal === STRIPPED_SENTINEL ||
                        (liveVal && typeof liveVal === 'object' && liveVal.__st_rust_vault_ref !== undefined);
                    if (!isPlaceholder) {
                        mergedMeta[mk] = liveVal;
                    }
                }
                header.chat_metadata = mergedMeta;
                cleanInternalMarkers(header);
                modified = true;
            } else if (!headerHadPlaceholders) {
                cleanInternalMarkers(header);
                if (headerWasProxied) {
                    modified = true;
                }
            }
        }

        // 2. Unwrap CoW proxies and rehydrate stripped messages in payload.chat[1..N].
        for (let i = 1; i < payload.chat.length; i++) {
            const msg = payload.chat[i];
            if (!msg || typeof msg !== 'object') continue;

            const needsUnwrapOrRestore = hasStrippedOrProxyState(msg);
            if (!needsUnwrapOrRestore) continue;

            const msgHadProxy = ProxyVariableGuard.isCoWProxy(msg) || ProxyVariableGuard.isCoWProxy(msg.variables);
            const plainMsg = ProxyVariableGuard.unwrap(msg);
            if (ProxyVariableGuard.isCoWProxy(msg.variables)) {
                this.stats.proxiesUnwrapped++;
            }
            const msgHadPlaceholders = hasVaultPlaceholders(plainMsg);

            if (plainMsg.__st_rust_stripped || plainMsg.__st_rust_vault_ref !== undefined) {
                const backedMsg =
                    (snapshotEntry && snapshotEntry.strippedMessages && snapshotEntry.strippedMessages.get(i - 1)) ||
                    (snapshotEntry && snapshotEntry.strippedMessages && snapshotEntry.strippedMessages.get(i)) ||
                    this.getMessageFromVault(i);

                if (backedMsg && typeof backedMsg === 'object') {
                    const restored = { ...ProxyVariableGuard.unwrap(backedMsg) };
                    for (const pk of Object.keys(plainMsg)) {
                        if (pk.startsWith('__st_rust_')) continue;
                        const val = plainMsg[pk];
                        const isSentinel = val === STRIPPED_SENTINEL || (val && typeof val === 'object' && val.__st_rust_vault_ref !== undefined);
                        if (!isSentinel) {
                            restored[pk] = val;
                        }
                    }
                    payload.chat[i] = restored;
                    cleanInternalMarkers(payload.chat[i]);
                    modified = true;
                } else {
                    payload.chat[i] = plainMsg;
                }
            } else {
                payload.chat[i] = plainMsg;
                if (!msgHadPlaceholders) {
                    cleanInternalMarkers(payload.chat[i]);
                    if (msgHadProxy) {
                        modified = true;
                    }
                } else if (msgHadProxy) {
                    modified = true;
                }
            }
        }

        if (modified) {
            this.stats.chatsRehydrated++;
        }
        return modified;
    }

    /**
     * Guards `POST /api/chats/save` requests (both plain JSON string and gzip-compressed payloads).
     * Enforces structural verification via `hasStrippedOrProxyState()` and fails closed if any
     * stripped placeholder/vault ref remains unresolved after Worker + local recovery.
     *
     * @param {RequestInit} init
     * @returns {Promise<{ modified: boolean }>}
     */
    async guardChatSaveInit(init) {
        if (!init || !init.body) return { modified: false };

        let jsonText = null;
        let wasGzipped = false;

        if (typeof init.body === 'string') {
            jsonText = init.body;
        } else if (init.body instanceof Uint8Array || init.body instanceof ArrayBuffer) {
            const contentEnc = this._readHeader(init.headers, 'content-encoding').toLowerCase();
            if (contentEnc.includes('gzip')) {
                if (!this.hasTrackedStrippedChats() || typeof DecompressionStream === 'undefined') {
                    return { modified: false };
                }
                wasGzipped = true;
                jsonText = await this._decompressGzipBytes(init.body);
            } else {
                jsonText = new TextDecoder().decode(init.body);
            }
        }

        if (!jsonText || !jsonText.trim().startsWith('{')) {
            return { modified: false };
        }

        const hasVaultMarkers =
            jsonText.includes('__st_rust_vault_ref') ||
            jsonText.includes(STRIPPED_SENTINEL) ||
            jsonText.includes('__st_rust_stripped');

        let workerHydrated = false;
        let workerBytes = null;

        if (hasVaultMarkers && this.vaultClient && this.vaultClient.isReady()) {
            try {
                const workerRes = await this.vaultClient.hydrateChatForSave(jsonText, this.latestChatKey || '');
                if (workerRes && workerRes.bytes && (workerRes.hydratedCount > 0 || !workerRes.missingRefs.length)) {
                    // Zero-parse fast path: Worker raw byte splice resolved every ref with zero missing markers.
                    if (
                        workerRes.hydratedCount > 0 &&
                        workerRes.rawSpliced &&
                        workerRes.missingRefs.length === 0 &&
                        !workerRes.hasUnresolvedSentinel &&
                        !jsonText.includes('__st_rust_proxied')
                    ) {
                        this.stats.workerVaultChatHydrations++;
                        this.stats.chatsRehydrated++;
                        if (wasGzipped && typeof CompressionStream !== 'undefined') {
                            init.body = await this._compressGzipText(workerRes.bytes);
                        } else {
                            init.body = workerRes.bytes;
                            this._removeHeader(init.headers, 'content-encoding');
                            this._setHeader(init.headers, 'Content-Type', 'application/json');
                        }
                        debugLog(`Rehydrated /api/chats/save payload via raw byte splice (${workerRes.bytes.byteLength} bytes).`);
                        return { modified: true };
                    }
                    const outTextCheck = new TextDecoder().decode(workerRes.bytes);
                    workerHydrated = workerRes.hydratedCount > 0;
                    workerBytes = workerRes.bytes;
                    jsonText = outTextCheck;
                }
            } catch (err) {
                debugLog('Worker OPFS Vault chat hydration failed, falling back to local cache:', err);
            }
        }

        let payload;
        try {
            payload = JSON.parse(jsonText);
        } catch (_) {
            if (workerHydrated && workerBytes) {
                this.stats.workerVaultChatHydrations++;
                this.stats.chatsRehydrated++;
                if (wasGzipped && typeof CompressionStream !== 'undefined') {
                    init.body = await this._compressGzipText(workerBytes);
                } else {
                    init.body = workerBytes;
                    this._removeHeader(init.headers, 'content-encoding');
                    this._setHeader(init.headers, 'Content-Type', 'application/json');
                }
                return { modified: true };
            }
            return { modified: false };
        }

        const localModified = this.rehydrateChatPayload(payload);

        // Fail-Closed Chat Save Guard: abort rather than overwrite .jsonl with unresolved vault markers.
        if (hasStrippedOrProxyState(payload.chat || payload)) {
            this.stats.failClosedChatSaveBlocks++;
            throw new Error(
                `[ST-Rust] Fail-closed data-loss protection: aborted POST /api/chats/save (${payload.file_name || payload.ch_name || 'chat'}) because stripped vault placeholders remain unresolved.`
            );
        }

        if (!localModified && !workerHydrated) {
            return { modified: false };
        }

        if (workerHydrated) {
            this.stats.workerVaultChatHydrations++;
            if (!localModified) {
                this.stats.chatsRehydrated++;
            }
        }

        const nextBodyPayload = localModified ? JSON.stringify(payload) : (workerBytes || jsonText);
        if (wasGzipped && typeof CompressionStream !== 'undefined') {
            init.body = await this._compressGzipText(nextBodyPayload);
        } else {
            init.body = nextBodyPayload;
            this._removeHeader(init.headers, 'content-encoding');
            this._setHeader(init.headers, 'Content-Type', 'application/json');
        }

        const nextByteLen = typeof nextBodyPayload === 'string' ? nextBodyPayload.length : nextBodyPayload.byteLength;
        debugLog(`Rehydrated /api/chats/save payload (${nextByteLen} bytes).`);
        return { modified: true };
    }

    _readHeader(headers, targetName) {
        if (!headers) return '';
        const lower = targetName.toLowerCase();
        if (typeof Headers !== 'undefined' && headers instanceof Headers) {
            return headers.get(targetName) || '';
        }
        if (Array.isArray(headers)) {
            const entry = headers.find(([k]) => String(k).toLowerCase() === lower);
            return entry ? String(entry[1]) : '';
        }
        if (typeof headers === 'object') {
            const match = Object.keys(headers).find(k => k.toLowerCase() === lower);
            return match ? String(headers[match]) : '';
        }
        return '';
    }

    _removeHeader(headers, targetName) {
        if (!headers) return;
        const lower = targetName.toLowerCase();
        if (typeof Headers !== 'undefined' && headers instanceof Headers) {
            headers.delete(targetName);
        } else if (Array.isArray(headers)) {
            for (let i = headers.length - 1; i >= 0; i--) {
                if (String(headers[i][0]).toLowerCase() === lower) headers.splice(i, 1);
            }
        } else if (typeof headers === 'object') {
            for (const k of Object.keys(headers)) {
                if (k.toLowerCase() === lower) delete headers[k];
            }
        }
    }

    _setHeader(headers, name, value) {
        if (!headers) return;
        if (typeof Headers !== 'undefined' && headers instanceof Headers) {
            headers.set(name, value);
        } else if (typeof headers === 'object' && !Array.isArray(headers)) {
            headers[name] = value;
        }
    }

    async _readAllStreamBytes(stream) {
        const reader = stream.getReader();
        const chunks = [];
        let total = 0;
        while (true) {
            const { value, done } = await reader.read();
            if (done) break;
            if (value) {
                chunks.push(value);
                total += value.byteLength;
            }
        }
        const merged = new Uint8Array(total);
        let offset = 0;
        for (const chunk of chunks) {
            merged.set(chunk, offset);
            offset += chunk.byteLength;
        }
        return merged;
    }

    async _decompressGzipBytes(bytesOrBuffer) {
        const bytes = bytesOrBuffer instanceof Uint8Array ? bytesOrBuffer : new Uint8Array(bytesOrBuffer);
        const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip'));
        const outBytes = await this._readAllStreamBytes(stream);
        return new TextDecoder().decode(outBytes);
    }

    async _compressGzipText(text) {
        const stream = new Blob([text], { type: 'application/json' }).stream().pipeThrough(new CompressionStream('gzip'));
        return await this._readAllStreamBytes(stream);
    }

    /**
     * Fetches and decodes a single cold vault reference (`__st_rust_vault_ref`) from Worker Cold Vault,
     * with bounded LRU caching (`maxWarmReadBytes`) so large 40MB+ objects do not pin V8 Heap permanently.
     *
     * @param {string} refHex
     * @param {string} [chatKey]
     * @param {Object} [opts={}]
     * @param {number} [opts.maxBytes] - Optional byte cap; payloads larger than this are still returned if cacheAllowed=false or fail with `oversized` flag when capped
     * @returns {Promise<{ found: boolean, value: any, bytes: number, oversized?: boolean }>}
     */
    async hydrateVaultRef(refHex, chatKey = this.latestChatKey || '', opts = {}) {
        if (!refHex || typeof refHex !== 'string') {
            return { found: false, value: null, bytes: 0 };
        }

        const cacheKey = `${chatKey}::${refHex}`;
        const cached = this.warmReadCache.get(cacheKey);
        if (cached) {
            this.stats.warmReadCacheHits++;
            this.warmReadCache.delete(cacheKey);
            this.warmReadCache.set(cacheKey, cached);
            if (opts.maxBytes && cached.bytes > opts.maxBytes) {
                return { found: false, value: null, bytes: cached.bytes, oversized: true };
            }
            return { found: true, value: cached.value, bytes: cached.bytes };
        }

        if (!this.vaultClient || !this.vaultClient.isReady()) {
            return { found: false, value: null, bytes: 0 };
        }

        const entries = await this.vaultClient.hydrateMessages(chatKey, [refHex]);
        if (!Array.isArray(entries) || entries.length === 0 || !entries[0] || !entries[0].data) {
            return { found: false, value: null, bytes: 0 };
        }

        const rawBytes = entries[0].data;
        const byteLen = rawBytes.byteLength || rawBytes.length || 0;
        if (opts.maxBytes && byteLen > opts.maxBytes) {
            return { found: false, value: null, bytes: byteLen, oversized: true };
        }

        let parsed;
        const text = new TextDecoder('utf-8', { fatal: false }).decode(rawBytes);
        try {
            parsed = JSON.parse(text);
        } catch (err) {
            const trimmed = text.trimStart();
            if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
                debugLog(`Failed parsing cold vault ref ${refHex}:`, err);
                return { found: false, value: null, bytes: byteLen };
            }
            // String blobs such as `extra.reasoning` or raw text fields store raw UTF-8 text without JSON quotes.
            parsed = text;
        }

        this.stats.warmReadHydrations++;

        if (byteLen <= this.maxWarmReadBytes) {
            this.warmReadCache.set(cacheKey, { value: parsed, bytes: byteLen });
            this.warmReadCacheBytes += byteLen;
            while (this.warmReadCacheBytes > this.maxWarmReadBytes && this.warmReadCache.size > 0) {
                const oldestKey = this.warmReadCache.keys().next().value;
                const oldEntry = this.warmReadCache.get(oldestKey);
                this.warmReadCache.delete(oldestKey);
                if (oldEntry) {
                    this.warmReadCacheBytes = Math.max(0, this.warmReadCacheBytes - oldEntry.bytes);
                }
            }
        }

        return { found: true, value: parsed, bytes: byteLen };
    }

    /**
     * Hydrates a stripped/cold field on an object (e.g., `chatMetadata.multiverse_hypervisor`
     * or `chatMetadata.variables`) in-place from Worker Cold Vault.
     *
     * @param {Object} container
     * @param {string} key
     * @param {string} [chatKey]
     * @param {Object} [opts={}]
     * @returns {Promise<{ hydrated: boolean, refHex: string|null, bytes: number, oversized?: boolean }>}
     */
    async hydrateColdField(container, key, chatKey = this.latestChatKey || '', opts = {}) {
        if (!container || typeof container !== 'object' || !key) {
            return { hydrated: false, refHex: null, bytes: 0 };
        }
        const prevObj = container[key];
        const refHex = extractVaultRefHex(prevObj);
        if (!refHex) {
            return { hydrated: false, refHex: null, bytes: 0 };
        }
        this.stats.coldReadVaultRefsDetected++;
        const res = await this.hydrateVaultRef(refHex, chatKey, opts);
        if (res.found) {
            let finalVal = res.value;
            if (
                prevObj &&
                typeof prevObj === 'object' &&
                !Array.isArray(prevObj) &&
                finalVal &&
                typeof finalVal === 'object' &&
                !Array.isArray(finalVal)
            ) {
                const extraKeys = Object.keys(prevObj).filter(
                    (k) => k !== '__st_rust_vault_ref' && k !== '__st_rust_stripped' && !k.startsWith('__st_rust_')
                );
                if (extraKeys.length > 0) {
                    finalVal = { ...finalVal };
                    for (let i = 0; i < extraKeys.length; i++) {
                        finalVal[extraKeys[i]] = prevObj[extraKeys[i]];
                    }
                }
            }
            container[key] = finalVal;
            return { hydrated: true, refHex, bytes: res.bytes };
        }
        return { hydrated: false, refHex, bytes: res.bytes, oversized: res.oversized };
    }

    /**
     * Hydrates cold fields (`variables`, `swipes`, `extra.*`) on a single message `chatArray[index]`.
     *
     * @param {Array} chatArray
     * @param {number} index
     * @param {string} [chatKey]
     * @returns {Promise<{ hydrated: boolean, fields: string[] }>}
     */
    async hydrateColdMessage(chatArray, index, chatKey = this.latestChatKey || '') {
        if (!Array.isArray(chatArray) || !chatArray[index] || typeof chatArray[index] !== 'object') {
            return { hydrated: false, fields: [] };
        }
        const msg = chatArray[index];
        const hydratedFields = [];

        for (const field of ['variables', 'swipes']) {
            const res = await this.hydrateColdField(msg, field, chatKey);
            if (res.hydrated) hydratedFields.push(field);
        }

        if (msg.extra && typeof msg.extra === 'object') {
            for (const extraKey of ['world_backstage', 'world_backstage_v1', 'reasoning']) {
                const res = await this.hydrateColdField(msg.extra, extraKey, chatKey);
                if (res.hydrated) hydratedFields.push(`extra.${extraKey}`);
            }
        }

        return { hydrated: hydratedFields.length > 0, fields: hydratedFields };
    }

    /**
     * Selectively pre-warms ALL `chat[0].chat_metadata` fields whose decoded blob size is
     * `<= autoWarmMaxFieldBytes` (default `4 MiB`), while leaving mega-blobs `> 4 MiB`
     * (such as `multiverse_hypervisor` when MVH extension is off) cold in OPFS/IDB.
     *
     * @param {Array} chatArray
     * @param {string} [chatKey]
     * @param {Object} [options={}]
     * @returns {Promise<{ warmed: boolean, bytes: number, hydratedFields?: string[], skippedOversizedFields?: string[], mvhHydrated?: boolean, worldBackstageHydrated?: boolean, skippedReason?: string }>}
     */
    async hydrateWarmChatVariables(chatArray, chatKey = this.latestChatKey || '', options = {}) {
        const header = Array.isArray(chatArray) && chatArray[0] ? chatArray[0] : null;
        const meta = (header && header.chat_metadata && typeof header.chat_metadata === 'object'
            ? header.chat_metadata
            : null) || (options && options.chatMetadata && typeof options.chatMetadata === 'object' ? options.chatMetadata : null);
        if (!meta) {
            return {
                warmed: false,
                bytes: 0,
                hydratedFields: [],
                skippedOversizedFields: [],
                mvhHydrated: false,
                worldBackstageHydrated: false,
                skippedReason: 'no_chat_metadata',
            };
        }

        const autoWarmMaxFieldBytes = Number(options.autoWarmMaxFieldBytes) > 0
            ? Number(options.autoWarmMaxFieldBytes)
            : 4 * 1024 * 1024;
        const hydratedFields = [];
        const skippedOversizedFields = [];
        let warmed = false;
        let totalBytes = 0;
        let skippedReason;
        let mvhHydrated = false;
        let worldBackstageHydrated = false;
        let sawAnyColdRef = false;

        for (const k of Object.keys(meta)) {
            if (!extractVaultRefHex(meta[k])) continue;
            sawAnyColdRef = true;

            if ((k === 'world_backstage_v1' || k === 'world_backstage') && options.hydrateWorldBackstage === false) {
                continue;
            }
            if (k === 'sheets' && options.hydrateSheets === false) {
                continue;
            }

            let fieldCap = autoWarmMaxFieldBytes;
            if (k === 'multiverse_hypervisor') {
                fieldCap = options.hydrateMultiverseHypervisor
                    ? (options.maxMvhBytes ?? 64 * 1024 * 1024)
                    : autoWarmMaxFieldBytes;
            } else if (k === 'variables' && options.maxWarmVariableBytes !== undefined) {
                fieldCap = options.maxWarmVariableBytes;
            }

            const res = await this.hydrateColdField(meta, k, chatKey, { maxBytes: fieldCap });
            if (res.hydrated) {
                warmed = true;
                hydratedFields.push(k);
                totalBytes += res.bytes;
                if (k === 'variables') {
                    this.stats.warmChatVariablesHydrated++;
                } else if (k === 'world_backstage_v1' || k === 'world_backstage') {
                    worldBackstageHydrated = true;
                } else if (k === 'multiverse_hypervisor') {
                    mvhHydrated = true;
                }
            } else {
                if (res.oversized) {
                    skippedOversizedFields.push(k);
                    if (!skippedReason || k === 'variables') {
                        skippedReason = 'exceeds_warm_cap';
                    }
                } else if (!skippedReason && k === 'variables') {
                    skippedReason = 'not_found_in_vault';
                }
            }
        }

        if (!sawAnyColdRef) {
            skippedReason = 'not_cold_ref';
        }

        if (options.hydrateWorldBackstage !== false && Array.isArray(chatArray) && chatArray.length > 1) {
            const tailStart = Math.max(1, chatArray.length - 16);
            for (let i = tailStart; i < chatArray.length; i++) {
                const msg = chatArray[i];
                if (msg && msg.extra && typeof msg.extra === 'object') {
                    for (const k of ['world_backstage', 'world_backstage_v1']) {
                        if (extractVaultRefHex(msg.extra[k])) {
                            const mWbRes = await this.hydrateColdField(msg.extra, k, chatKey, { maxBytes: autoWarmMaxFieldBytes });
                            if (mWbRes.hydrated) {
                                warmed = true;
                                worldBackstageHydrated = true;
                                totalBytes += mWbRes.bytes;
                            }
                        }
                    }
                }
            }
        }

        return {
            warmed,
            bytes: totalBytes,
            hydratedFields,
            skippedOversizedFields,
            mvhHydrated,
            worldBackstageHydrated,
            ...(warmed ? {} : { skippedReason: skippedReason || 'not_cold_ref' }),
        };
    }

    /**
     * Pre-hydrates cold message fields across historical messages needed before LLM generation
     * (triggered on `GENERATION_STARTED`), bounded cleanly by `maxTotalBytes` (default `8 MiB`).
     *
     * @param {Array} chatArray
     * @param {string} [chatKey]
     * @param {Object} [options={}]
     * @returns {Promise<{ hydratedMessages: number, hydratedFields: number, bytes: number }>}
     */
    async prehydrateGenerationMessages(chatArray, chatKey = this.latestChatKey || '', options = {}) {
        if (!Array.isArray(chatArray) || chatArray.length === 0) {
            return { hydratedMessages: 0, hydratedFields: 0, bytes: 0 };
        }
        const maxFieldBytes = Number(options.maxFieldBytes) > 0 ? Number(options.maxFieldBytes) : 4 * 1024 * 1024;
        const maxTotalBytes = Number(options.maxTotalBytes) > 0 ? Number(options.maxTotalBytes) : 8 * 1024 * 1024;
        const lookbackMessages = Number(options.lookbackMessages) > 0 ? Number(options.lookbackMessages) : 32;

        let totalBytes = 0;
        let hydratedMessages = 0;
        let hydratedFields = 0;

        // First ensure header `chat_metadata` satisfies the <= 4 MiB threshold policy
        const warmMeta = await this.hydrateWarmChatVariables(chatArray, chatKey, {
            chatMetadata: options.chatMetadata,
            autoWarmMaxFieldBytes: maxFieldBytes,
            hydrateMultiverseHypervisor: Boolean(options.hydrateMultiverseHypervisor),
        });
        totalBytes += warmMeta.bytes || 0;

        const startIdx = Math.max(0, chatArray.length - lookbackMessages);
        for (let i = chatArray.length - 1; i >= startIdx && totalBytes < maxTotalBytes; i--) {
            const msg = chatArray[i];
            if (!msg || typeof msg !== 'object') continue;
            let msgTouched = false;
            const remainingBudget = Math.min(maxFieldBytes, maxTotalBytes - totalBytes);

            for (const field of ['variables', 'swipes']) {
                if (!extractVaultRefHex(msg[field])) continue;
                const res = await this.hydrateColdField(msg, field, chatKey, { maxBytes: remainingBudget });
                if (res.hydrated) {
                    totalBytes += res.bytes;
                    hydratedFields++;
                    msgTouched = true;
                }
            }
            if (msg.extra && typeof msg.extra === 'object') {
                for (const extraKey of ['world_backstage', 'world_backstage_v1', 'reasoning']) {
                    if (!extractVaultRefHex(msg.extra[extraKey])) continue;
                    const res = await this.hydrateColdField(msg.extra, extraKey, chatKey, { maxBytes: remainingBudget });
                    if (res.hydrated) {
                        totalBytes += res.bytes;
                        hydratedFields++;
                        msgTouched = true;
                    }
                }
            }
            if (msgTouched) hydratedMessages++;
        }

        return { hydratedMessages, hydratedFields, bytes: totalBytes };
    }

    getStats() {
        return {
            ...this.stats,
            hotCharacterCount: this.characterCache.size,
            hotCacheBytes: this.currentCacheBytes,
            maxCacheBytes: this.maxCacheBytes,
            knownStrippedCount: this.knownStrippedAvatars.size,
            trackedChats: this.chatCache.size,
            warmReadCacheBytes: this.warmReadCacheBytes,
        };
    }
}

export { RehydrationGuard, STRIPPED_SENTINEL, extractVaultRefHex, DEFAULT_MAX_CACHE_BYTES };
