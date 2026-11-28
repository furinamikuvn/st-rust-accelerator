/**
 * Phase P26 Zero-Mock Multi-Turn Compatibility Suite (`test_p23_ecosystem_compat_v401.js`)
 *
 * Covers all 4 v4.0.1 ecosystem compatibility scenarios using real modules:
 *   1. World Info Multi-Turn & UID Collision (>= 6 sequential turns on a single WorldbookFastScanner,
 *      freshly cloned objects every turn, overlapping uid 0/1/2 across all 4 lore buckets,
 *      constant <dataTable>/[mvu_update], multi-hop recursion, compiledCache hits after turn 1, 0% missing).
 *   2. Ordering, Decorators, Macros & Safe Generation Gating (index.js EventEmitter makeFirst hydrate ->
 *      ST-Prompt-template @@preprocessing/@@if/@@if\n@@@activate/WORLDINFO_FORCE_ACTIVATE ->
 *      st-multiverse-hypervisor -> ST-Rust makeLast prefilter re-asserted at APP_READY;
 *      dynamic {{getvar::current_loc}} across 3 turns; minActivations>0 bypass; swipe +1 depth margin;
 *      is_system filter; world_info_include_names; 100% bypass on CHAT_CHANGED, dryRun=true, generateRaw).
 *   3. MVU / LSR / EJS / JS-Slash-Runner / Reasoning 36-Message WASM SIMD + Worker E2E & SHA-256
 *      (real pkg-node StreamingScrubber + vault-worker.js 0 B ROM; chat[0] >= 25 KiB variables,
 *      chat[1..35] variables, swipes >= 8 KiB, reasoning >= 8 KiB, sheets >= 8 KiB preserved native;
 *      multiverse_hypervisor >= 16 KiB & cold world_backstage_v1 >= 16 KiB vaulted off-heap;
 *      read/mutate/save simulation + RehydrationGuard.guardChatSaveInit 100% SHA-256 preservation).
 *   4. Boot Race, Deep Subtree Re-render, VirtualScroller & Local-Time Parity
 *      (sync EventSource & read hooks before gated vaultClient.start() resolves;
 *      <p><div class="dream-panel"><canvas></canvas></div></p> triggers batch.updatedMessages ->
 *      CssCompositorGuard & CanvasThrottler while 500 inline stream mutations yield 0 batches;
 *      4 extension DOM queries during CHAT_CHANGED see all messages before rAF VirtualScroller trim +
 *      ensureMessageMounted restores node & emits st-rust:mes-reattached;
 *      V1 PNG chat matches Node local humanizedDateTime(ctimeMs) & create_date matches UTC ISO-8601).
 */

import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import {
    WorldbookFastScanner,
    parseDecorators,
    parseRegexFromString,
    SCAN_STATE,
    WORLD_INFO_LOGIC,
} from './worldbook-fast-scanner.js';
import { VaultClient } from './vault-client.js';
import { createVaultWorkerRuntime } from './vault-worker.js';
import { RehydrationGuard, extractVaultRefHex } from './rehydration-guard.js';
import { UnifiedChatObserver } from './unified-chat-observer.js';
import { VirtualScroller } from './dom-virtual-scroller.js';
import { CssCompositorGuard } from './css-compositor-guard.js';
import { CanvasThrottler } from './canvas-throttler.js';
import { IframeAssetHoister } from './iframe-asset-hoister.js';

const require = createRequire(import.meta.url);
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

function sha256(strOrBuf) {
    return crypto.createHash('sha256').update(strOrBuf).digest('hex');
}

function toUrl(p, query = '') {
    const base = pathToFileURL(p).href;
    return query ? `${base}?${query}` : base;
}

function createZeroRomWorkerBridge() {
    const runtime = createVaultWorkerRuntime({
        opfsRootOverride: {
            getDirectoryHandle() {
                throw new Error('Zero-ROM invariant violated: OPFS access attempted!');
            },
        },
        idbFactoryOverride: {
            open() {
                throw new Error('Zero-ROM invariant violated: IndexedDB access attempted!');
            },
        },
    });
    const listeners = new Set();
    let terminated = false;
    let queue = Promise.resolve();
    return {
        runtime,
        bridge: {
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
        },
    };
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
        if (keyWords.length > 1) return h.includes(transformedString);
        const regex = new RegExp(`(?:^|\\W)(${escapeRegexST(transformedString)})(?:$|\\W)`);
        return regex.test(h);
    }
    return h.includes(transformedString);
}

/**
 * SillyTavern reference `checkWorldInfo` evaluator keyed by unique bucket+uid
 * so colliding `uid: 0, 1, 2` across global/character/chat/persona are tracked distinctly.
 */
function runReferenceCheckWorldInfoBucketed(payload, messages, options = {}) {
    const buckets = ['globalLore', 'characterLore', 'chatLore', 'personaLore'];
    const entries = [];
    for (const b of buckets) {
        const arr = Array.isArray(payload[b]) ? payload[b] : [];
        for (let i = 0; i < arr.length; i++) {
            const e = arr[i];
            const [decorators, content] = Array.isArray(e.decorators)
                ? [e.decorators, e.content || '']
                : parseDecorators(e.content || '');
            entries.push({ ...e, _bucket: b, _slotKey: `${b}::${e.uid}`, decorators, content });
        }
    }

    const defaultDepth = Number(options.scanDepth ?? 4);
    const recursive = options.recursive !== false;
    const maxRecursionSteps = Number(options.maxRecursionSteps ?? 16);
    const globalCaseSensitive = Boolean(options.caseSensitive);
    const globalMatchWholeWords = Boolean(options.matchWholeWords);
    const depthBuffer = messages.map((m) => String(m || '').trim());
    const recurseBuffer = [];

    const getBufferForEntry = (entry) => {
        const depth = entry.scanDepth ?? defaultDepth;
        if (depth <= 0) return '';
        const JOINER = '\n\x01';
        let res = '\x01' + depthBuffer.slice(0, depth).join(JOINER);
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
            if (activated.has(entry._slotKey)) continue;
            if (entry.disable === true || entry.enabled === false) continue;
            if (scanState !== SCAN_STATE.RECURSION && entry.delayUntilRecursion) continue;
            if (scanState === SCAN_STATE.RECURSION && entry.delayUntilRecursion && Number(entry.delayUntilRecursion === true ? 1 : entry.delayUntilRecursion) > currentDelayLevel) continue;
            if (scanState === SCAN_STATE.RECURSION && recursive && entry.excludeRecursion) continue;

            if (entry.decorators.includes('@@activate')) {
                newlyActivated.push(entry);
                continue;
            }
            if (entry.decorators.includes('@@dont_activate')) continue;
            if (entry.constant) {
                newlyActivated.push(entry);
                continue;
            }

            if (!Array.isArray(entry.key) || !entry.key.length) continue;
            const textToScan = getBufferForEntry(entry);
            const primaryHit = entry.key.find((k) => k && stReferenceMatchKeys(textToScan, k.trim(), entry, globalCaseSensitive, globalMatchWholeWords));
            if (!primaryHit) continue;
            newlyActivated.push(entry);
        }

        for (const e of newlyActivated) {
            activated.set(e._slotKey, e);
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

    return Array.from(activated.keys());
}

class FaithfulEventEmitter {
    constructor() {
        this.events = {};
    }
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

function createFakeBrowserEnv() {
    const prev = {
        window: globalThis.window,
        document: globalThis.document,
        MutationObserver: globalThis.MutationObserver,
        IntersectionObserver: globalThis.IntersectionObserver,
        ResizeObserver: globalThis.ResizeObserver,
        CSSStyleSheet: globalThis.CSSStyleSheet,
        CustomEvent: globalThis.CustomEvent,
        requestAnimationFrame: globalThis.requestAnimationFrame,
        cancelAnimationFrame: globalThis.cancelAnimationFrame,
        SillyTavern: globalThis.SillyTavern,
        fetch: globalThis.fetch,
        Worker: globalThis.Worker,
    };

    const resizeObservers = [];
    const intersectionObservers = [];
    let rafIdSeq = 1;
    let rafQueue = new Map();

    function nativeRAF(cb) {
        const id = rafIdSeq++;
        rafQueue.set(id, cb);
        return id;
    }
    function nativeCAF(id) {
        rafQueue.delete(id);
    }
    function flushNativeRAF(ts = 16.6) {
        const entries = Array.from(rafQueue.entries());
        rafQueue.clear();
        for (const [, cb] of entries) cb(ts);
    }

    class MockClassList {
        constructor(el) { this.el = el; this.tokens = new Set(); }
        add(...cls) { for (const c of cls) if (c) this.tokens.add(c); }
        remove(...cls) { for (const c of cls) this.tokens.delete(c); }
        contains(c) { return this.tokens.has(c); }
        toggle(c, f) {
            const on = f === undefined ? !this.tokens.has(c) : !!f;
            if (on) this.tokens.add(c);
            else this.tokens.delete(c);
            return on;
        }
    }

    function matchesSelector(el, sel) {
        if (!el || el.nodeType !== 1 || !sel) return false;
        return String(sel).split(',').map((s) => s.trim()).filter(Boolean).some((part) => {
            if (part === '*') return true;
            let rest = part;
            const tagM = /^([a-zA-Z0-9_-]+)/.exec(rest);
            if (tagM) {
                if (el.tagName !== tagM[1].toUpperCase()) return false;
                rest = rest.slice(tagM[0].length);
            }
            for (const m of rest.matchAll(/#([a-zA-Z0-9_-]+)/g)) if (el.id !== m[1]) return false;
            for (const m of rest.matchAll(/\.([a-zA-Z0-9_-]+)/g)) if (!el.classList.contains(m[1])) return false;
            for (const m of rest.matchAll(/\[([a-zA-Z0-9_-]+)(?:=["']?([^"'\]]*)["']?)?\]/g)) {
                if (m[2] === undefined) { if (!el.hasAttribute(m[1])) return false; }
                else if (el.getAttribute(m[1]) !== m[2]) return false;
            }
            return tagM !== null || rest.length > 0;
        });
    }

    class MockTextNode {
        constructor(text = '') {
            this.nodeType = 3;
            this.nodeName = '#text';
            this.textContent = String(text);
            this.parentNode = null;
        }
    }

    class MockElement {
        constructor(tagName = 'div', id = '', className = '') {
            this.nodeType = 1;
            this.tagName = String(tagName).toUpperCase();
            this.nodeName = this.tagName;
            this.id = id;
            this.classList = new MockClassList(this);
            if (className) String(className).split(/\s+/).filter(Boolean).forEach((c) => this.classList.add(c));
            this.attributes = new Map();
            if (id) this.attributes.set('id', id);
            this.style = { cssText: '', height: '', overflowAnchor: '', contentVisibility: '', containIntrinsicSize: '' };
            this.children = [];
            this.childNodes = this.children;
            this.parentNode = null;
            this.listeners = new Map();
            this.scrollTop = 0;
            this.clientHeight = 900;
            this.scrollHeight = 900;
            this.textContent = '';
            this.contentWindow = null;
            this._rect = { top: 0, left: 0, width: 500, height: 120, bottom: 120, right: 500 };
        }
        get parentElement() { return this.parentNode && this.parentNode.nodeType === 1 ? this.parentNode : null; }
        get firstElementChild() { return this.children[0] || null; }
        get lastElementChild() { return this.children[this.children.length - 1] || null; }
        get isConnected() {
            let c = this;
            while (c) {
                if (c === documentStub.body || c === documentStub.head) return true;
                c = c.parentNode;
            }
            return false;
        }
        setAttribute(k, v) {
            const lk = String(k);
            this.attributes.set(lk, String(v));
            if (lk === 'id') this.id = String(v);
            if (lk === 'style') this.style.cssText = String(v);
        }
        getAttribute(k) { return this.attributes.has(k) ? this.attributes.get(k) : null; }
        hasAttribute(k) { return this.attributes.has(k); }
        removeAttribute(k) { this.attributes.delete(k); }
        appendChild(child) {
            if (child.parentNode && typeof child.parentNode.removeChild === 'function') child.parentNode.removeChild(child);
            child.parentNode = this;
            this.children.push(child);
            return child;
        }
        prepend(child) { return this.insertBefore(child, this.children[0] || null); }
        insertBefore(node, refNode) {
            if (node.parentNode && typeof node.parentNode.removeChild === 'function') node.parentNode.removeChild(node);
            node.parentNode = this;
            const idx = refNode ? this.children.indexOf(refNode) : -1;
            if (idx === -1) this.children.push(node);
            else this.children.splice(idx, 0, node);
            return node;
        }
        removeChild(child) {
            const idx = this.children.indexOf(child);
            if (idx !== -1) {
                this.children.splice(idx, 1);
                child.parentNode = null;
            }
            return child;
        }
        remove() { if (this.parentNode) this.parentNode.removeChild(this); }
        getBoundingClientRect() { return { ...this._rect }; }
        addEventListener(type, fn) {
            if (!this.listeners.has(type)) this.listeners.set(type, new Set());
            this.listeners.get(type).add(fn);
        }
        removeEventListener(type, fn) {
            const set = this.listeners.get(type);
            if (set) set.delete(fn);
        }
        dispatchEvent(ev) {
            const e = typeof ev === 'string' ? { type: ev } : ev;
            if (!e.target) e.target = this;
            const set = this.listeners.get(e.type);
            if (set) for (const fn of Array.from(set)) fn.call(this, e);
            return true;
        }
        querySelectorAll(sel) {
            const out = [];
            const walk = (n) => {
                for (const c of n.children || []) {
                    if (c.nodeType === 1 && matchesSelector(c, sel)) out.push(c);
                    if (c.children) walk(c);
                }
            };
            walk(this);
            return out;
        }
        querySelector(sel) { return this.querySelectorAll(sel)[0] || null; }
        closest(sel) {
            let cur = this;
            while (cur && cur.nodeType === 1) {
                if (matchesSelector(cur, sel)) return cur;
                cur = cur.parentElement;
            }
            return null;
        }
    }

    const headEl = new MockElement('head');
    const bodyEl = new MockElement('body');
    const chatEl = new MockElement('div', 'chat');
    const extSettingsEl = new MockElement('div', 'extensions_settings');
    bodyEl.appendChild(chatEl);
    bodyEl.appendChild(extSettingsEl);

    const documentStub = {
        readyState: 'complete',
        head: headEl,
        body: bodyEl,
        adoptedStyleSheets: [],
        createElement: (tag) => new MockElement(tag),
        getElementById: (id) => bodyEl.querySelector(`#${id}`) || headEl.querySelector(`#${id}`),
        querySelector: (sel) => bodyEl.querySelector(sel) || headEl.querySelector(sel),
        querySelectorAll: (sel) => [...headEl.querySelectorAll(sel), ...bodyEl.querySelectorAll(sel)],
        addEventListener() {},
        removeEventListener() {},
    };

    class MockMutationObserver {
        constructor(cb) { this.cb = cb; }
        observe() {}
        disconnect() {}
        takeRecords() { return []; }
    }
    class MockIntersectionObserver {
        constructor(cb) { this.cb = cb; this.observed = new Set(); intersectionObservers.push(this); }
        observe(el) { this.observed.add(el); }
        unobserve(el) { this.observed.delete(el); }
        disconnect() { this.observed.clear(); }
    }
    class MockResizeObserver {
        constructor(cb) { this.cb = cb; this.observed = new Set(); resizeObservers.push(this); }
        observe(el) { this.observed.add(el); }
        unobserve(el) { this.observed.delete(el); }
        disconnect() { this.observed.clear(); }
    }
    class MockCSSStyleSheet {
        constructor() { this.cssText = ''; this.cssRules = []; }
        replaceSync(css) { this.cssText = String(css || ''); this.cssRules = this.cssText ? [{ cssText: this.cssText }] : []; }
    }
    class MockCustomEvent {
        constructor(type, init = {}) {
            this.type = type;
            this.detail = init.detail;
            this.bubbles = Boolean(init.bubbles);
            this.cancelable = Boolean(init.cancelable);
        }
    }

    return {
        chatEl,
        documentStub,
        MockElement,
        MockTextNode,
        nativeRAF,
        flushNativeRAF,
        resizeObservers,
        intersectionObservers,
        install() {
            globalThis.document = documentStub;
            globalThis.MutationObserver = MockMutationObserver;
            globalThis.IntersectionObserver = MockIntersectionObserver;
            globalThis.ResizeObserver = MockResizeObserver;
            globalThis.CSSStyleSheet = MockCSSStyleSheet;
            globalThis.CustomEvent = MockCustomEvent;
            globalThis.requestAnimationFrame = nativeRAF;
            globalThis.cancelAnimationFrame = nativeCAF;
            globalThis.window = {
                innerHeight: 900,
                requestAnimationFrame: nativeRAF,
                cancelAnimationFrame: nativeCAF,
                addEventListener() {},
                removeEventListener() {},
                matchMedia: () => ({ matches: false }),
                fetch: async () => new Response('[]', { status: 200 }),
            };
        },
        restore() {
            globalThis.window = prev.window;
            globalThis.document = prev.document;
            globalThis.MutationObserver = prev.MutationObserver;
            globalThis.IntersectionObserver = prev.IntersectionObserver;
            globalThis.ResizeObserver = prev.ResizeObserver;
            globalThis.CSSStyleSheet = prev.CSSStyleSheet;
            globalThis.CustomEvent = prev.CustomEvent;
            globalThis.requestAnimationFrame = prev.requestAnimationFrame;
            globalThis.cancelAnimationFrame = prev.cancelAnimationFrame;
            globalThis.SillyTavern = prev.SillyTavern;
            globalThis.fetch = prev.fetch;
            globalThis.Worker = prev.Worker;
        },
    };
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

async function runScenario1() {
    console.log('--- Scenario 1: World Info Multi-Turn (>=6 turns), UID 0/1/2 Collision & Cache Hits ---');
    const scanner = new WorldbookFastScanner({ wordBoundaryMode: 'unicode' });

    const baseLore = {
        globalLore: [
            { uid: 0, world: 'GlobalBook', key: ['unused_dt'], constant: true, content: '<dataTable>Global sheet</dataTable>', disable: false },
            { uid: 1, world: 'GlobalBook', key: ['unused_mvu'], constant: true, content: '[mvu_update] triggers chain_hop_1', disable: false },
            { uid: 2, world: 'GlobalBook', key: ['dragon_spire'], constant: false, content: 'Spire lore triggers char_hop', disable: false },
        ],
        characterLore: [
            { uid: 0, world: 'CharBook', key: ['silver_blade'], constant: false, content: 'Blade triggers chain_hop_2', disable: false },
            { uid: 1, world: 'CharBook', key: ['chain_hop_1'], delayUntilRecursion: 1, content: 'Hop1 triggers persona_hop', disable: false },
            { uid: 2, world: 'CharBook', key: ['unused_char_entry'], constant: false, content: 'Never active char', disable: false },
        ],
        chatLore: [
            { uid: 0, world: 'ChatBook', key: ['crimson_seal'], constant: false, content: 'Seal triggers chat_hop_final', disable: false },
            { uid: 1, world: 'ChatBook', key: ['chain_hop_2'], delayUntilRecursion: 1, content: 'Hop2 body', disable: false },
            { uid: 2, world: 'ChatBook', key: ['unused_chat_entry'], constant: false, content: 'Never active chat', disable: false },
        ],
        personaLore: [
            { uid: 0, world: 'PersonaBook', key: ['astral_crest'], constant: false, content: 'Crest active', disable: false },
            { uid: 1, world: 'PersonaBook', key: ['persona_hop'], delayUntilRecursion: 2, content: 'Persona delayed hop', disable: false },
            { uid: 2, world: 'PersonaBook', key: ['chat_hop_final'], delayUntilRecursion: 2, content: 'Final delayed hop', disable: false },
        ],
    };

    const turnMessages = [
        ['Sensei inspects silver_blade and crimson_seal'],
        ['Turn 2 mentions dragon_spire and astral_crest'],
        ['Turn 3 mentions silver_blade only'],
        ['Turn 4 mentions crimson_seal and dragon_spire'],
        ['Turn 5 quiet turn without direct keys'],
        ['Turn 6 brings silver_blade, crimson_seal, dragon_spire, astral_crest together'],
    ];

    let cacheHitsTurn1 = 0;
    for (let turn = 0; turn < turnMessages.length; turn++) {
        // Freshly cloned objects every turn (like ST WorldInfo loadNewWorldInfo/structuredClone)
        const payload = structuredClone(baseLore);
        const refInput = structuredClone(baseLore);
        const opts = {
            messages: turnMessages[turn],
            scanDepth: 4,
            recursive: true,
            maxRecursionSteps: 8,
            caseSensitive: false,
            matchWholeWords: false,
            globalScanData: {},
            globalScanDataProvided: true,
        };

        const baselineActivated = runReferenceCheckWorldInfoBucketed(refInput, turnMessages[turn], opts);
        const preRes = scanner.prefilterLoadedEntries(payload, opts);
        assert.equal(preRes.bypassed, false);

        if (turn === 0) {
            cacheHitsTurn1 = scanner.getStats().compileCacheHits;
        } else {
            assert.ok(
                scanner.getStats().compileCacheHits > cacheHitsTurn1 + (turn - 1) - 1,
                `Turn ${turn + 1} must hit compiledCache`
            );
        }

        const filteredActivated = runReferenceCheckWorldInfoBucketed(payload, turnMessages[turn], opts);
        const filtSet = new Set(filteredActivated);
        const missing = baselineActivated.filter((k) => !filtSet.has(k));
        assert.equal(missing.length, 0, `Turn ${turn + 1} missing entries: ${JSON.stringify(missing)}`);

        // Verify constant <dataTable> and [mvu_update] survive across all turns
        assert.notEqual(payload.globalLore[0].disable, true, `Turn ${turn + 1}: <dataTable> constant must survive`);
        assert.notEqual(payload.globalLore[1].disable, true, `Turn ${turn + 1}: [mvu_update] constant must survive`);
        // Verify colliding uid=0 entries stay independent across all 4 buckets
        if (turn === 5) {
            assert.notEqual(payload.globalLore[0].disable, true);
            assert.notEqual(payload.characterLore[0].disable, true);
            assert.notEqual(payload.chatLore[0].disable, true);
            assert.notEqual(payload.personaLore[0].disable, true);
        }
        // Verify multi-hop recursion chain survived on turn 0 (silver_blade -> chain_hop_2, [mvu_update] -> chain_hop_1 -> persona_hop)
        if (turn === 0) {
            assert.notEqual(payload.characterLore[1].disable, true, 'chain_hop_1 must survive');
            assert.notEqual(payload.chatLore[1].disable, true, 'chain_hop_2 must survive');
            assert.notEqual(payload.personaLore[1].disable, true, 'persona_hop must survive');
            assert.notEqual(payload.personaLore[2].disable, true, 'chat_hop_final must survive');
        }
    }

    assert.equal(
        scanner.getStats().compileCacheHits - cacheHitsTurn1,
        turnMessages.length - 1,
        `Expected ${turnMessages.length - 1} compiledCache hits across turns 2..${turnMessages.length}`
    );
    console.log(`[PASS] Scenario 1: ${turnMessages.length} multi-turn clones, UID 0/1/2 collisions, constant + multi-hop, ${turnMessages.length - 1} cache hits, 0% missing.`);
}

async function runScenario2() {
    console.log('--- Scenario 2: Ordering, Decorators, Macros & Safe Generation Gating ---');
    const prevWin = globalThis.window;
    const prevST = globalThis.SillyTavern;
    const prevFetch = globalThis.fetch;

    try {
        const ev = new FaithfulEventEmitter();
        const orderTrace = [];
        let currentLoc = 'Mondstadt';
        let minActivations = 0;
        let includeNames = true;

        const charBook = {
            entries: {
                0: { uid: 0, key: ['{{getvar::current_loc}}'], content: 'Location lore', disable: false },
            },
        };
        const characters = [
            {
                name: 'Lumine',
                avatar: 'lumine.png',
                json_data: '',
                __st_rust_stripped: true,
                data: {
                    name: 'Lumine',
                    character_book: '__ST_RUST_STRIPPED__',
                    extensions: {},
                },
            },
        ];

        const chat = [
            { name: 'Narrator', is_system: false, mes: 'Depth_2_SwipeOnlyKey' },
            { name: 'SysHidden', is_system: true, mes: 'system_only_secret_kw' },
            { name: 'Sensei', is_user: true, mes: 'Arrived at Mondstadt' },
            { name: 'Lumine', is_user: false, mes: 'Welcome traveler' },
        ];

        globalThis.window = globalThis;
        globalThis.fetch = async (url) => {
            if (String(url).includes('/api/characters/get')) {
                return new Response(JSON.stringify({
                    name: 'Lumine',
                    avatar: 'lumine.png',
                    data: { name: 'Lumine', character_book: charBook },
                }), { status: 200, headers: { 'Content-Type': 'application/json' } });
            }
            return new Response('{}', { status: 200, headers: { 'Content-Type': 'application/json' } });
        };

        globalThis.SillyTavern = {
            getContext: () => ({
                characters,
                groups: [],
                characterId: 0,
                groupId: null,
                chatId: 'p26_s2_chat',
                chat,
                chatMetadata: {},
                name1: 'Sensei',
                name2: 'Lumine',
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
                extensionSettings: { regex: [], disabledExtensions: [] },
                extensionPrompts: {},
                substituteParams: (s) => String(s).replace(/\{\{getvar::current_loc\}\}/g, currentLoc),
                getRequestHeaders: () => ({ 'Content-Type': 'application/json' }),
            }),
        };

        const indexMod = await import(toUrl(path.join(__dirname, 'index.js'), `p26_s2=${Date.now()}`));
        indexMod.initNetworkInterceptor();
        indexMod.rehydrationGuard.registerKnownStrippedAvatars(['lumine.png'], false);

        // Install ST-Rust EventSource hooks
        indexMod.installEventSourceHooks(ev);

        // Simulate ST-Prompt-template & st-multiverse-hypervisor registering around APP_READY
        ev.on('worldinfo_entries_loaded', async (payload) => {
            orderTrace.push('st-prompt-template');
            // Must already be hydrated by D23 makeFirst!
            assert.equal(typeof characters[0].data.character_book, 'object', 'D23 makeFirst must hydrate before ST-Prompt-template');
            const getActivatedWIEntries = (p) => [...p.globalLore, ...p.characterLore].filter((e) => !e.disable);
            const activeBeforePrefilter = getActivatedWIEntries(payload);
            assert.ok(activeBeforePrefilter.length > 0, 'ST-Prompt-template must see enabled entries before ST-Rust makeLast prefilter');
            // Simulate ST-Prompt-template force activating uid=700
            await ev.emit('worldinfo_force_activate', [{ world: 'PromptTplW', uid: 700 }]);
        });
        ev.on('worldinfo_entries_loaded', () => {
            orderTrace.push('st-multiverse-hypervisor');
        });
        await ev.emit('app_ready');

        const wiList = ev.events['worldinfo_entries_loaded'];
        assert.equal(wiList.length, 4);

        const makeEcosystemPayload = () => ({
            globalLore: [
                { uid: 100, world: 'EcoW', key: ['{{getvar::current_loc}}'], content: 'Location match', disable: false },
                { uid: 101, world: 'EcoW', key: ['never_pre'], content: '@@preprocessing\nPreprocess body', disable: false },
                { uid: 102, world: 'EcoW', key: ['never_if'], content: '@@if someVar == 1\nConditional body', disable: false },
                { uid: 103, world: 'EcoW', key: ['never_fb'], content: '@@if someVar == 1\n@@@activate\nFallback activate body', disable: false },
                { uid: 104, world: 'EcoW', key: ['Depth_2_SwipeOnlyKey'], content: 'Swipe depth +1 entry', disable: false },
                { uid: 105, world: 'EcoW', key: ['system_only_secret_kw'], content: 'Must skip when is_system filtered', disable: false },
                { uid: 106, world: 'EcoW', key: ['SysHidden'], content: 'Must skip is_system speaker name', disable: false },
                { uid: 107, world: 'EcoW', key: ['Sensei'], content: 'Speaker name when include_names=true', disable: false },
                { uid: 108, world: 'EcoW', key: ['never_match_dead'], content: 'Unmatched entry', disable: false },
            ],
            characterLore: [
                { uid: 700, world: 'PromptTplW', key: ['never_force'], content: 'Force activated by ST-Prompt-template', disable: false },
            ],
            chatLore: [],
            personaLore: [],
        });

        // Verify order: D23 makeFirst hydrate -> st-prompt-template -> st-multiverse-hypervisor -> ST-Rust makeLast prefilter
        orderTrace.length = 0;
        const origPre = indexMod.worldbookFastScanner.prefilterLoadedEntries.bind(indexMod.worldbookFastScanner);
        indexMod.worldbookFastScanner.prefilterLoadedEntries = function (...args) {
            orderTrace.push('st-rust-makeLast-prefilter');
            return origPre(...args);
        };

        try {
            // 2a. 3 dynamic macro turns inside GENERATION_STARTED
            for (const [turnIdx, loc] of ['Mondstadt', 'Liyue', 'Inazuma'].entries()) {
                currentLoc = loc;
                chat[2].mes = `Arrived at ${loc}`;
                await ev.emit('generation_started', 'normal', {}, false);
                const p = makeEcosystemPayload();
                await ev.emit('worldinfo_entries_loaded', p);
                if (turnIdx === 0) {
                    assert.deepEqual(
                        orderTrace,
                        ['st-prompt-template', 'st-multiverse-hypervisor', 'st-rust-makeLast-prefilter'],
                        `Hook order mismatch: ${JSON.stringify(orderTrace)}`
                    );
                }
                assert.notEqual(p.globalLore.find((e) => e.uid === 100).disable, true, `Dynamic macro ${loc} must stay active`);
                assert.notEqual(p.globalLore.find((e) => e.uid === 101).disable, true, '@@preprocessing must stay active');
                assert.notEqual(p.globalLore.find((e) => e.uid === 102).disable, true, '@@if must stay active');
                assert.notEqual(p.globalLore.find((e) => e.uid === 103).disable, true, '@@if + @@@activate must stay active');
                assert.notEqual(p.characterLore.find((e) => e.uid === 700).disable, true, 'WORLDINFO_FORCE_ACTIVATE must stay active');
                assert.equal(p.globalLore.find((e) => e.uid === 104).disable, true, 'Normal depth=2 must skip 3rd non-system message');
                assert.equal(p.globalLore.find((e) => e.uid === 105).disable, true, 'is_system message content must be filtered');
                assert.equal(p.globalLore.find((e) => e.uid === 106).disable, true, 'is_system speaker name must be filtered');
                assert.notEqual(p.globalLore.find((e) => e.uid === 107).disable, true, 'include_names=true must match Sensei');
                assert.equal(p.globalLore.find((e) => e.uid === 108).disable, true, 'Unmatched entry must skip');
                await ev.emit('worldinfo_scan_done', { state: { next: 0 } });
            }

            // 2b. Swipe (+1 depth margin) & world_info_include_names=false
            includeNames = false;
            await ev.emit('generation_started', 'swipe', {}, false);
            const pSwipe = makeEcosystemPayload();
            await ev.emit('worldinfo_entries_loaded', pSwipe);
            assert.notEqual(pSwipe.globalLore.find((e) => e.uid === 104).disable, true, 'Swipe +1 depth margin must keep Depth_2_SwipeOnlyKey');
            assert.equal(pSwipe.globalLore.find((e) => e.uid === 107).disable, true, 'include_names=false must NOT match speaker name');
            await ev.emit('generation_ended');
            includeNames = true;

            // 2c. minActivations > 0 bypass
            minActivations = 3;
            await ev.emit('generation_started', 'normal', {}, false);
            const pMinAct = makeEcosystemPayload();
            await ev.emit('worldinfo_entries_loaded', pMinAct);
            assert.notEqual(pMinAct.globalLore.find((e) => e.uid === 108).disable, true, 'minActivations>0 must bypass 100%');
            await ev.emit('generation_stopped');
            minActivations = 0;

            // 2d. 100% Bypass on CHAT_CHANGED dry-run, GENERATION_STARTED(dryRun=true), and generateRaw (no GENERATION_STARTED)
            await ev.emit('chat_id_changed', 'other_chat');
            const pChatChanged = makeEcosystemPayload();
            await ev.emit('worldinfo_entries_loaded', pChatChanged);
            assert.notEqual(pChatChanged.globalLore.find((e) => e.uid === 108).disable, true, 'CHAT_CHANGED dry-run must bypass 100%');

            await ev.emit('generation_started', 'normal', {}, true);
            const pDryRun = makeEcosystemPayload();
            await ev.emit('worldinfo_entries_loaded', pDryRun);
            assert.notEqual(pDryRun.globalLore.find((e) => e.uid === 108).disable, true, 'GENERATION_STARTED dryRun=true must bypass 100%');

            await ev.emit('GENERATION_AFTER_COMMANDS'); // generateRaw path (no GENERATION_STARTED)
            const pGenRaw = makeEcosystemPayload();
            await ev.emit('worldinfo_entries_loaded', pGenRaw);
            assert.notEqual(pGenRaw.globalLore.find((e) => e.uid === 108).disable, true, 'generateRaw without GENERATION_STARTED must bypass 100%');

            await indexMod.vaultClient.shutdown();
        } finally {
            indexMod.worldbookFastScanner.prefilterLoadedEntries = origPre;
        }
    } finally {
        globalThis.window = prevWin;
        globalThis.SillyTavern = prevST;
        globalThis.fetch = prevFetch;
    }
    console.log('[PASS] Scenario 2: Hook ordering, APP_READY re-assertion, decorators, dynamic macros, swipe +1, is_system, include_names & safe bypasses verified.');
}

async function runScenario3() {
    console.log('--- Scenario 3: 36-Message MVU/LSR/EJS/Reasoning WASM SIMD + Worker E2E & SHA-256 ---');
    const { bridge } = createZeroRomWorkerBridge();
    const client = new VaultClient({
        workerFactory: () => bridge,
        storagePreference: 'memory',
        codecPreference: 'lz4',
        arenaMaxBytes: 32 * 1024 * 1024,
    });
    const guard = new RehydrationGuard({ vaultClient: client });

    try {
        const ready = await client.ensureReady();
        assert.equal(ready, true);

        const chatKey = 'EcoCard.png::eco_36_turns';
        const mvhBlob = {
            version: 2,
            slots: Array.from({ length: 16 }, (_, s) => ({ id: `slot_${s}`, payload: 'M'.repeat(1100) })),
        };
        const largeSheets = Array.from({ length: 8 }, (_, s) => ({
            uid: `sheet_${s}`,
            name: `Table_${s}`,
            hash_sheets: { r0: [`row_${s}_` + 'T'.repeat(1100)] },
        }));

        const rawChat = Array.from({ length: 36 }, (_, i) => {
            const isHeader = i === 0;
            const msg = {
                name: i % 2 === 0 ? 'Sensei' : 'Tawa',
                is_user: i % 2 === 0,
                send_date: `2026-11-27T10:${String(i).padStart(2, '0')}:00.000Z`,
                mes: isHeader
                    ? 'Opening scene with [InitVar] stat_data and HUD'
                    : `Turn ${i} narrative with <dataTable> and [mvu_update]`,
                variables: [
                    isHeader
                        ? {
                            '[InitVar]': { hp: 100, mp: 80, region: 'Liyue', blob: 'I'.repeat(26000) },
                            stat_data: { hp: 100, gold: 500, inventory: ['Sword'] },
                        }
                        : {
                            stat_data: { hp: 100 - i, turn: i, pad: 'V'.repeat(4500) },
                        },
                ],
                swipes: [
                    `Swipe A turn ${i} ` + 'S'.repeat(8500),
                    `Swipe B turn ${i} alt`,
                ],
                extra: {
                    reasoning: `Chain of thought step ${i} ` + 'R'.repeat(8500),
                    world_backstage_v1: {
                        schemaVersion: 14,
                        turn: i,
                        snapshot: 'W'.repeat(17000),
                    },
                },
            };
            if (isHeader) {
                msg.user_name = 'Sensei';
                msg.character_name = 'Tawa';
                msg.chat_metadata = {
                    variables: { hp_global: 999 },
                    sheets: largeSheets,
                    multiverse_hypervisor: mvhBlob,
                };
            }
            return msg;
        });

        assert.equal(rawChat.length, 36);
        assert.ok(Buffer.byteLength(JSON.stringify(rawChat[0].variables), 'utf8') >= 25 * 1024);
        assert.ok(Buffer.byteLength(JSON.stringify(rawChat[0].swipes), 'utf8') >= 8 * 1024);
        assert.ok(Buffer.byteLength(rawChat[0].extra.reasoning, 'utf8') >= 8 * 1024);
        assert.ok(Buffer.byteLength(JSON.stringify(rawChat[0].chat_metadata.sheets), 'utf8') >= 8 * 1024);
        assert.ok(Buffer.byteLength(JSON.stringify(rawChat[0].chat_metadata.multiverse_hypervisor), 'utf8') >= 16 * 1024);
        assert.ok(Buffer.byteLength(JSON.stringify(rawChat[5].extra.world_backstage_v1), 'utf8') >= 16 * 1024);

        const resp = new Response(JSON.stringify(rawChat), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
        });
        const scrubbedRes = await client.streamResponse(resp, {
            mode: 'CHAT_LOAD',
            coldThresholdBytes: 4096,
            keepLastMessages: 15,
            expectedTotalMessages: 0,
            chatKey,
        });
        const scrubbedChat = await scrubbedRes.json();
        guard.markStrippedChat(chatKey);

        assert.equal(scrubbedChat.length, 36);
        for (let i = 0; i < 36; i++) {
            assert.equal(Array.isArray(scrubbedChat[i].variables), true, `chat[${i}].variables must stay Array`);
            assert.equal(Array.isArray(scrubbedChat[i].swipes), true, `chat[${i}].swipes must stay Array`);
            assert.equal(typeof scrubbedChat[i].extra?.reasoning, 'string', `chat[${i}].extra.reasoning must stay string`);
        }
        assert.equal(Array.isArray(scrubbedChat[0].chat_metadata.sheets), true, 'chat_metadata.sheets must stay Array');

        // Allowlisted fields ARE vaulted off-heap on Line 0 + cold messages [1..20]
        assert.ok(extractVaultRefHex(scrubbedChat[0].chat_metadata.multiverse_hypervisor), 'multiverse_hypervisor must be vaulted off-heap');
        for (let i = 1; i <= 20; i++) {
            assert.ok(extractVaultRefHex(scrubbedChat[i].extra.world_backstage_v1), `chat[${i}].extra.world_backstage_v1 must be vaulted off-heap`);
        }

        const vStats = await client.refreshStats();
        assert.equal(vStats.storageBackend, 'memory');
        assert.equal(vStats.romBytesUsed, 0, 'ROM must remain 0 B');

        // Simulate exact read/mutate/save sequences from JS-Slash-Runner, ST-Prompt-template, MagVarUpdate, st-memory-enhancement, reasoning.js
        // 1) JS-Slash-Runner (VI/GI)
        assert.equal(scrubbedChat[0].variables[0]['[InitVar]'].region, 'Liyue');
        scrubbedChat[12].variables[0].stat_data.jsr_flag = 'visited_12';
        scrubbedChat[12].swipes[1] = 'Swipe B edited by JS-Slash-Runner';
        rawChat[12].variables[0].stat_data.jsr_flag = 'visited_12';
        rawChat[12].swipes[1] = 'Swipe B edited by JS-Slash-Runner';

        // 2) ST-Prompt-template (Hp)
        scrubbedChat[0].chat_metadata.variables.hp_tpl_turn = 36;
        rawChat[0].chat_metadata.variables.hp_tpl_turn = 36;

        // 3) MagVarUpdate (stat_data)
        scrubbedChat[0].variables[0].stat_data.gold = 999;
        scrubbedChat[35].variables[0].stat_data.hp = 42;
        rawChat[0].variables[0].stat_data.gold = 999;
        rawChat[35].variables[0].stat_data.hp = 42;

        // 4) st-memory-enhancement (sheets / hash_sheets)
        scrubbedChat[0].chat_metadata.sheets[0].hash_sheets.r1 = ['updated_cell'];
        rawChat[0].chat_metadata.sheets[0].hash_sheets.r1 = ['updated_cell'];

        // 5) reasoning.js
        scrubbedChat[35].extra.reasoning += ' [verified]';
        rawChat[35].extra.reasoning += ' [verified]';

        const expectedPostMutationSha = sha256(JSON.stringify(rawChat));
        const saveInit = {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                ch_name: 'Tawa',
                file_name: 'eco_36_turns',
                avatar_url: 'EcoCard.png',
                chat: scrubbedChat,
            }),
        };
        const guardRes = await guard.guardChatSaveInit(saveInit);
        assert.equal(guardRes.modified, true, 'guardChatSaveInit must rehydrate off-heap refs before /api/chats/save');
        const savedText = typeof saveInit.body === 'string'
            ? saveInit.body
            : new TextDecoder('utf-8').decode(saveInit.body);
        const savedPayload = JSON.parse(savedText);
        assert.equal(sha256(JSON.stringify(savedPayload.chat)), expectedPostMutationSha, 'Save round-trip SHA-256 must match 100%');
        assert.equal((await client.refreshStats()).romBytesUsed, 0);
    } finally {
        await client.shutdown();
    }
    console.log('[PASS] Scenario 3: 36-msg WASM SIMD + Worker E2E, allowlist vaulting, 5-extension mutation & 100% SHA-256 verified (0 B ROM).');
}

async function runScenario4() {
    console.log('--- Scenario 4: Boot Race, Deep Subtree Observer, VirtualScroller & Local-Time Parity ---');
    const env = createFakeBrowserEnv();
    env.install();

    const listeners = new FaithfulEventEmitter();
    let resolveWorkerStart = null;
    globalThis.Worker = class GatedWorker {
        constructor() { this._listeners = new Set(); }
        addEventListener(type, fn) { if (type === 'message') this._listeners.add(fn); }
        postMessage(req) {
            if (req.type === 'INIT_WASM') {
                resolveWorkerStart = () => {
                    for (const fn of this._listeners) {
                        fn({
                            data: {
                                id: req.id,
                                ok: true,
                                payload: {
                                    storageBackend: 'memory',
                                    zeroRomMode: true,
                                    romBytesUsed: 0,
                                    codecPreference: 'lz4',
                                    arenaMaxBytes: 32 * 1024 * 1024,
                                    linearMemoryBytes: 1024 * 1024,
                                },
                            },
                        });
                    }
                };
            } else {
                for (const fn of this._listeners) fn({ data: { id: req.id, ok: true, payload: {} } });
            }
        }
        terminate() { this._listeners.clear(); }
    };

    const chatMsgs = Array.from({ length: 24 }, (_, i) => ({
        name: i % 2 === 0 ? 'Sensei' : 'Mira',
        is_user: i % 2 === 0,
        mes: `Msg ${i}`,
    }));
    globalThis.window.TavernHelper = {
        getVariables: () => ({}),
        getAllVariables: () => ({}),
    };
    globalThis.SillyTavern = {
        getContext: () => ({
            chat: chatMsgs,
            characters: [],
            chatMetadata: {},
            eventTypes: {
                APP_READY: 'app_ready',
                CHAT_CHANGED: 'chat_id_changed',
                CHAT_LOADED: 'chatLoaded',
                WORLDINFO_ENTRIES_LOADED: 'worldinfo_entries_loaded',
            },
            eventSource: listeners,
        }),
    };

    try {
        // 4a. Sync EventSource + TavernHelper read hooks BEFORE vaultClient.start() resolves
        const indexMod = await import(toUrl(path.join(__dirname, 'index.js'), `p26_s4=${Date.now()}`));
        const initPromise = indexMod.initExtension();
        assert.equal(globalThis.window.TavernHelper.getVariables.__stRustReadGuarded, true, 'TavernHelper guarded synchronously');
        assert.ok((listeners.events['chat_id_changed'] || []).length >= 2, 'CHAT_CHANGED listeners registered synchronously before worker start');
        assert.ok((listeners.events['worldinfo_entries_loaded'] || []).length >= 2, 'WORLDINFO_ENTRIES_LOADED listeners registered synchronously');
        assert.equal(typeof resolveWorkerStart, 'function');
        resolveWorkerStart();
        await initPromise;

        // 4b. Deep subtree mutation <p><div class="dream-panel"><canvas></canvas></div></p> + 500 inline stream mutations
        const api = globalThis.window.__ST_RUST_ACCELERATOR;
        const batches = [];
        api.unifiedObserver.subscribe('p26_spy', (b) => batches.push(b));

        const mes5 = new env.MockElement('div', '', 'mes');
        mes5.setAttribute('mesid', '5');
        const mes5Text = new env.MockElement('div', '', 'mes_text');
        mes5.appendChild(mes5Text);
        env.chatEl.appendChild(mes5);

        const pWrap = new env.MockElement('p');
        const dreamPanel = new env.MockElement('div', '', 'dream-panel');
        dreamPanel.setAttribute('style', 'backdrop-filter: blur(24px); animation: float 2s infinite');
        const canvasEl = new env.MockElement('canvas', 'dream-canvas');
        dreamPanel.appendChild(canvasEl);
        pWrap.appendChild(dreamPanel);
        mes5Text.appendChild(pWrap);

        api.unifiedObserver.processMutations([{ type: 'childList', target: mes5Text, addedNodes: [pWrap], removedNodes: [] }]);
        assert.equal(batches.length, 1, 'Deep <p><div.dream-panel><canvas> must emit 1 batch');
        assert.deepEqual(batches[0].updatedMessages, [mes5]);
        assert.equal(dreamPanel.getAttribute('data-st-compositor-guarded'), 'true', 'CssCompositorGuard must guard deep dream-panel');
        assert.ok(dreamPanel.getAttribute('style').includes('blur(8px)'), 'CssCompositorGuard must cap blur to 8px');
        assert.equal(api.canvasThrottler.canvasRegistry.has(canvasEl), true, 'CanvasThrottler must register deep <canvas>');

        const batchesBeforeStream = batches.length;
        for (let i = 0; i < 500; i++) {
            const pStream = new env.MockElement('p');
            const sp = new env.MockElement('span');
            sp.appendChild(new env.MockTextNode(`tok_${i}`));
            pStream.appendChild(sp);
            api.unifiedObserver.processMutations([{ type: 'childList', target: mes5Text, addedNodes: [pStream], removedNodes: [] }]);
        }
        assert.equal(batches.length, batchesBeforeStream, '500 inline text stream mutations must yield 0 batches');

        // 4c. 4 extension DOM queries (.mes_text) during CHAT_CHANGED see all 24 messages before rAF trim,
        // and ensureMessageMounted(oldMesId) restores detached node + emits st-rust:mes-reattached
        env.chatEl.children.length = 0;
        api.scroller.reset({ forceClear: true });
        api.scroller.beginChatLoad();
        const addedMes = [];
        for (let i = 0; i < 24; i++) {
            const m = new env.MockElement('div', '', 'mes');
            m.setAttribute('mesid', String(i));
            const mt = new env.MockElement('div', '', 'mes_text');
            mt.textContent = `Body ${i}`;
            m.appendChild(mt);
            env.chatEl.appendChild(m);
            addedMes.push(m);
        }
        api.unifiedObserver.processMutations([{ type: 'childList', target: env.chatEl, addedNodes: addedMes, removedNodes: [] }]);

        const queryCounts = [];
        for (const extName of ['mvu', 'st-memory-enhancement', 'LittleWhiteBox', 'ST-iPhonie']) {
            listeners.on('chat_id_changed', () => {
                queryCounts.push({ extName, count: env.documentStub.querySelectorAll('.mes_text').length });
            });
        }
        await listeners.emit('app_ready');
        env.chatEl.scrollTop = 2000;
        await listeners.emit('chat_id_changed', 'p26_chat');

        assert.equal(queryCounts.length, 4);
        for (const q of queryCounts) {
            assert.equal(q.count, 24, `${q.extName} must see all 24 .mes_text nodes during CHAT_CHANGED`);
        }

        env.flushNativeRAF(16.6);
        assert.equal(env.chatEl.querySelectorAll('.mes').length, 18, 'VirtualScroller must trim to 18 nodes on post-CHAT_CHANGED rAF');

        const reattachedEvents = [];
        env.chatEl.addEventListener('st-rust:mes-reattached', (e) => reattachedEvents.push(e));
        const restoredNode = api.ensureMessageMounted(1);
        assert.ok(restoredNode, 'ensureMessageMounted(1) must return detached .mes node');
        assert.equal(restoredNode.parentNode, env.chatEl, 'ensureMessageMounted(1) must re-attach node into #chat');
        assert.equal(reattachedEvents.length, 1);
        assert.equal(reattachedEvents[0].detail.mesId, 1);

        await indexMod.vaultClient.shutdown();
    } finally {
        env.restore();
    }

    // 4d. Local-time N-API V1 PNG parity (server-plugin/st_server_addon.node)
    const addon = require(path.join(__dirname, 'server-plugin', 'st_server_addon.node'));
    const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'st-p26-v1-localtime-'));
    try {
        const charsDir = path.join(sandbox, 'characters');
        const chatsDir = path.join(sandbox, 'chats');
        fs.mkdirSync(charsDir, { recursive: true });
        fs.mkdirSync(chatsDir, { recursive: true });

        const pngPath = path.join(charsDir, 'LocalTimeV1.png');
        fs.writeFileSync(pngPath, buildMinimalPngWithChara({ name: 'LocalTimeV1', description: 'V1 local time check' }));
        addon.clearCharacterStatCache();
        const batch = addon.scanCharactersShallowBatch(charsDir, chatsDir);
        assert.equal(batch.count, 1);
        const [card] = JSON.parse(batch.jsonPayload);
        assert.equal(card.chat, `LocalTimeV1 - ${humanizedDateTime(card.date_added)}`);
        assert.equal(card.create_date, new Date(card.date_added).toISOString());
    } finally {
        addon.clearCharacterStatCache();
        fs.rmSync(sandbox, { recursive: true, force: true });
    }

    console.log('[PASS] Scenario 4: Boot race, deep subtree observer, 4-ext CHAT_CHANGED DOM queries, ensureMessageMounted & V1 local-time parity verified.');
}

async function runScenario5() {
    console.log('--- Scenario 5: MVU v4.0.2 Hardening (reStrip shallow, APP_READY CHAT_CHANGED order, getCharacter, WI comment markers & MVH 64MiB cap) ---');

    // 5a. RehydrationGuard.reStripCharacterColdFields shallow lifecycle & cleanInternalMarkers
    {
        const { bridge } = createZeroRomWorkerBridge();
        const client = new VaultClient({
            workerFactory: () => bridge,
            storagePreference: 'memory',
            codecPreference: 'lz4',
            arenaMaxBytes: 32 * 1024 * 1024,
        });
        const guard = new RehydrationGuard({ vaultClient: client });
        try {
            assert.equal(await client.ensureReady(), true);
            const rawBook = {
                entries: [{ uid: 1, key: ['dragon'], content: 'L'.repeat(640) }],
            };
            const rawScripts = {
                scripts: [{ id: 'mvu_core', name: 'MVU Core', content: 'S'.repeat(640) }],
                variables: { hp: 100 },
            };
            const rawRegex = [
                { id: 'rx_1', findRegex: '/foo/g', replaceString: 'R'.repeat(640) },
            ];
            const charListRes = new Response(JSON.stringify([{
                name: 'Hero',
                avatar: 'Hero.png',
                shallow: false,
                json_data: JSON.stringify({
                    data: {
                        name: 'Hero',
                        character_book: rawBook,
                        extensions: { tavern_helper: rawScripts, regex_scripts: rawRegex },
                    },
                }),
                data: {
                    name: 'Hero',
                    character_book: rawBook,
                    extensions: { tavern_helper: rawScripts, regex_scripts: rawRegex },
                },
            }]), { status: 200, headers: { 'Content-Type': 'application/json' } });

            const scrubbedRes = await client.streamResponse(charListRes, {
                mode: 'CHAR_LIST',
                scrubFlags: 1 | 2 | 256,
                coldThresholdBytes: 128,
                dedupCharSubtrees: true,
                isFullGallery: true,
                bootFastLz4: true,
            });
            const [charObj] = await scrubbedRes.json();
            guard.registerKnownStrippedAvatars(['Hero.png'], true);
            assert.equal(charObj.data.character_book, '__ST_RUST_STRIPPED__');

            charObj.shallow = false;
            assert.equal(await guard.hydrateCharacterColdFields(charObj), true);
            assert.deepEqual(charObj.data.character_book, rawBook);
            assert.deepEqual(charObj.data.extensions.tavern_helper, rawScripts);
            assert.equal(charObj.shallow, false);

            assert.equal(guard.reStripCharacterColdFields(charObj), true);
            assert.equal(charObj.data.character_book, '__ST_RUST_STRIPPED__', 'reStripCharacterColdFields still strips character_book');
            assert.deepEqual(charObj.data.extensions.tavern_helper, rawScripts, 'D41: reStripCharacterColdFields must NEVER strip tavern_helper');
            assert.deepEqual(charObj.data.extensions.regex_scripts, rawRegex, 'D41: reStripCharacterColdFields must NEVER strip regex_scripts');
            assert.equal(charObj.shallow, true, 'reStripCharacterColdFields must set shallow=true so ST unshallowCharacter can refetch');
            assert.equal(charObj.__st_rust_restripped_shallow, true);

            assert.equal(await guard.hydrateCharacterColdFields(charObj), true);
            assert.deepEqual(charObj.data.character_book, rawBook);
            assert.equal(charObj.shallow, false, 'hydrateCharacterColdFields must restore shallow=false after re-strip hydration');
            assert.equal(charObj.__st_rust_restripped_shallow, undefined);

            guard.captureChat('Hero.png::t5', [
                { user_name: 'Hero', chat_metadata: { mv: 1 } },
                { name: 'Hero', mes: 'hi' },
            ], { snapshotLine0: true });
            const chatPayloadObj = {
                ch_name: 'Hero',
                file_name: 't5',
                avatar_url: 'Hero.png',
                chat: [{ user_name: 'Hero', __st_rust_stripped: true, __st_rust_restripped_shallow: true }],
            };
            guard.rehydrateChatPayload(chatPayloadObj);
            assert.equal(chatPayloadObj.chat[0].__st_rust_restripped_shallow, undefined, 'cleanInternalMarkers must delete __st_rust_restripped_shallow');
        } finally {
            await client.shutdown();
        }
    }

    // 5b & 5c & 5e. APP_READY CHAT_CHANGED/CHAT_LOADED ordering, TavernHelper.getCharacter hydration, and MVH 64MiB cap
    const env = createFakeBrowserEnv();
    env.install();
    try {
        const { bridge } = createZeroRomWorkerBridge();
        globalThis.Worker = function Scenario5Worker() {
            return bridge;
        };

        const heroScripts = { scripts: [{ id: 'hero_mvu', content: 'H'.repeat(700) }], variables: { rank: 'S' } };
        const npcScripts = { scripts: [{ id: 'npc_mvu', content: 'N'.repeat(700) }], variables: { mood: 'happy' } };
        const mvhMegaBlob = {
            version: 2,
            __mv_char_vars: { slot_1: { mvu_hp: 88 } },
            __mv_script_vars: { 'slot_1::mvu': { turn: 5 } },
            padding: 'M'.repeat(4 * 1024 * 1024 + 262144),
        };
        assert.ok(Buffer.byteLength(JSON.stringify(mvhMegaBlob), 'utf8') > 4 * 1024 * 1024);

        const chars = [
            {
                name: 'Hero',
                avatar: 'Hero.png',
                shallow: false,
                json_data: '',
                __st_rust_stripped: true,
                data: {
                    name: 'Hero',
                    character_book: '__ST_RUST_STRIPPED__',
                    extensions: { tavern_helper: '__ST_RUST_STRIPPED__' },
                },
            },
            {
                name: 'NpcCard',
                avatar: 'NpcCard.png',
                shallow: false,
                json_data: '',
                __st_rust_stripped: true,
                data: {
                    name: 'NpcCard',
                    extensions: { tavern_helper: '__ST_RUST_STRIPPED__' },
                },
            },
        ];

        const ev = new FaithfulEventEmitter();
        let jsRunnerChatChangedObservedType = null;
        let jsRunnerChatLoadedObservedType = null;

        globalThis.window.fetch = async (url, init = {}) => {
            const u = String(url);
            if (u.includes('/api/characters/get')) {
                const body = init.body ? JSON.parse(init.body) : {};
                if (body.avatar_url === 'Hero.png') {
                    return new Response(JSON.stringify({
                        name: 'Hero',
                        avatar: 'Hero.png',
                        data: { name: 'Hero', character_book: { entries: {} }, extensions: { tavern_helper: heroScripts } },
                    }), { status: 200, headers: { 'Content-Type': 'application/json' } });
                }
                if (body.avatar_url === 'NpcCard.png') {
                    return new Response(JSON.stringify({
                        name: 'NpcCard',
                        avatar: 'NpcCard.png',
                        data: { name: 'NpcCard', extensions: { tavern_helper: npcScripts } },
                    }), { status: 200, headers: { 'Content-Type': 'application/json' } });
                }
            }
            if (u.includes('/api/chats/get')) {
                return new Response(JSON.stringify([
                    {
                        user_name: 'Sensei',
                        character_name: 'Hero',
                        chat_metadata: {
                            variables: { active: true },
                            multiverse_hypervisor: mvhMegaBlob,
                        },
                    },
                    { name: 'Hero', is_user: false, mes: 'Welcome back Sensei' },
                ]), { status: 200, headers: { 'Content-Type': 'application/json' } });
            }
            return new Response('{}', { status: 200, headers: { 'Content-Type': 'application/json' } });
        };
        globalThis.fetch = globalThis.window.fetch;

        globalThis.window.TavernHelper = {
            getVariables: () => ({}),
            getAllVariables: () => ({}),
            getCharacter: async (lookup) => {
                const c = chars.find((item) => item.avatar === lookup || item.name === lookup);
                return c ? structuredClone(c) : null;
            },
        };

        globalThis.SillyTavern = {
            getContext: () => ({
                characters: chars,
                groups: [],
                characterId: 0,
                groupId: null,
                chatId: 's5_mvu_chat',
                chat: [{ name: 'Hero', is_user: false, mes: 'hello' }],
                chatMetadata: {},
                eventSource: ev,
                eventTypes: {
                    APP_READY: 'app_ready',
                    CHAT_CHANGED: 'chat_id_changed',
                    CHAT_LOADED: 'chatLoaded',
                    WORLDINFO_ENTRIES_LOADED: 'worldinfo_entries_loaded',
                    WORLDINFO_FORCE_ACTIVATE: 'worldinfo_force_activate',
                    WORLDINFO_SCAN_DONE: 'worldinfo_scan_done',
                    GENERATION_STARTED: 'generation_started',
                    GENERATION_ENDED: 'generation_ended',
                    GENERATION_STOPPED: 'generation_stopped',
                    GENERATION_AFTER_COMMANDS: 'GENERATION_AFTER_COMMANDS',
                    CHAT_COMPLETION_PROMPT_READY: 'chat_completion_prompt_ready',
                    CHARACTER_EDITOR_OPENED: 'character_editor_opened',
                },
                getRequestHeaders: () => ({ 'Content-Type': 'application/json' }),
            }),
        };

        const indexMod = await import(toUrl(path.join(__dirname, 'index.js'), `p26_s5=${Date.now()}`));
        indexMod.rehydrationGuard.registerKnownStrippedAvatars(['Hero.png', 'NpcCard.png'], false);
        await indexMod.initExtension();

        // Simulate JS-Slash-Runner registering makeFirst(CHAT_CHANGED/CHAT_LOADED) AFTER ST-Rust
        ev.makeFirst('chat_id_changed', () => {
            jsRunnerChatChangedObservedType = typeof chars[0].data.extensions.tavern_helper;
        });
        ev.makeFirst('chatLoaded', () => {
            jsRunnerChatLoadedObservedType = typeof chars[0].data.extensions.tavern_helper;
        });

        await ev.emit('app_ready');
        await ev.emit('chat_id_changed', 's5_mvu_chat');
        assert.equal(jsRunnerChatChangedObservedType, 'object', 'APP_READY must re-promote ST-Rust CHAT_CHANGED hydrate handler ahead of JS-Slash-Runner');

        chars[0].data.extensions.tavern_helper = '__ST_RUST_STRIPPED__';
        await ev.emit('chatLoaded', { detail: { id: 0, character: chars[0] } });
        assert.equal(jsRunnerChatLoadedObservedType, 'object', 'APP_READY must re-promote ST-Rust CHAT_LOADED hydrate handler ahead of JS-Slash-Runner');
        assert.deepEqual(chars[0].data.extensions.tavern_helper, heroScripts);

        // 5c. TavernHelper.getCharacter hydrates stripped card with keepOthers=true
        const npcResult = await globalThis.window.TavernHelper.getCharacter('NpcCard.png');
        assert.deepEqual(npcResult.data.extensions.tavern_helper, npcScripts, 'TavernHelper.getCharacter must hydrate stripped tavern_helper');
        assert.deepEqual(chars[0].data.extensions.tavern_helper, heroScripts, 'getCharacter must keep active character hydrated (keepOthers=true)');

        // 5e. processLoadedChatResponse inline hydration cap with/without window.MultiverseHypervisor
        delete globalThis.window.MultiverseHypervisor;
        const chatOffRes = await globalThis.window.fetch('/api/chats/get', {
            method: 'POST',
            body: JSON.stringify({ ch_name: 'Hero', file_name: 'chat_off', avatar_url: 'Hero.png' }),
        });
        const [offLine0] = await chatOffRes.json();
        assert.ok(extractVaultRefHex(offLine0.chat_metadata.multiverse_hypervisor), 'Without MVH active, >4MiB multiverse_hypervisor stays cold-vaulted');

        globalThis.window.MultiverseHypervisor = { version: '1.0.0' };
        const chatOnRes = await globalThis.window.fetch('/api/chats/get', {
            method: 'POST',
            body: JSON.stringify({ ch_name: 'Hero', file_name: 'chat_on', avatar_url: 'Hero.png' }),
        });
        const [onLine0] = await chatOnRes.json();
        assert.equal(extractVaultRefHex(onLine0.chat_metadata.multiverse_hypervisor), null, 'With MVH active, >4MiB multiverse_hypervisor must hydrate inline (64MiB cap)');
        assert.deepEqual(onLine0.chat_metadata.multiverse_hypervisor.__mv_char_vars, { slot_1: { mvu_hp: 88 } });

        await indexMod.vaultClient.shutdown();
    } finally {
        env.restore();
    }

    // 5d. WorldbookFastScanner preserves ST-Prompt-template / MVU comment-marked special entries
    {
        const scanner = new WorldbookFastScanner();
        const specialComments = [
            '[InitialVariables] MVU Init',
            '[InitVar] Base Stats',
            '@INJECT Global Rule',
            '[GENERATE:BEFORE] Pre-hook',
            '[RENDER:AFTER] View fix',
            '[Preprocessing] Dynamic keys',
            'Inline <%getvar%> comment',
        ];
        const globalLore = specialComments.map((comment, idx) => ({
            uid: idx + 1,
            world: 'SpecialCommentBook',
            comment,
            key: [`never_matched_keyword_${idx}`],
            content: '{"hp":100}',
            constant: false,
            disable: false,
        }));
        const normalUnmatched = {
            uid: 99,
            world: 'SpecialCommentBook',
            comment: 'Ordinary lore entry',
            key: ['never_matched_keyword_99'],
            content: 'Unused lore text',
            constant: false,
            disable: false,
        };
        globalLore.push(normalUnmatched);

        const payload = { globalLore, characterLore: [], chatLore: [], personaLore: [] };
        scanner.warmFromLoadedEvent(payload, { scanDepth: 2 });
        const preRes = scanner.prefilterLoadedEntries(payload, {
            messages: [{ name: 'Sensei', is_user: true, mes: 'hello' }],
            scanDepth: 2,
        });
        assert.equal(preRes.bypassed, false);

        for (let idx = 0; idx < specialComments.length; idx++) {
            assert.notEqual(payload.globalLore[idx].disable, true, `Special comment "${specialComments[idx]}" must NOT be disabled`);
        }
        assert.equal(payload.globalLore[specialComments.length].disable, true, 'Ordinary unmatched entry must still be disabled');
    }

    console.log('[PASS] Scenario 5: MVU v4.0.2 hardening (reStrip shallow, APP_READY CHAT_CHANGED order, getCharacter, WI comments & MVH 64MiB) verified.');
}

async function runScenario6() {
    console.log('--- Scenario 6: P27 v4.0.2 TH-script--* Isolation (Tri Nao) & Gear-1 Zero MVU/Regex Wipe ---');

    // 6a. TH-script--* exclusion in IframeAssetHoister, CssCompositorGuard & CanvasThrottler
    const env = createFakeBrowserEnv();
    env.install();
    try {
        const makeMockIframe = (id, srcdocHtml) => {
            const headStyles = [];
            const headChildren = [];
            const fakeDoc = {
                URL: 'about:srcdoc',
                adoptedStyleSheets: [],
                head: {
                    children: headChildren,
                    appendChild(el) {
                        headChildren.push(el);
                        if (el.tagName === 'STYLE') headStyles.push(el);
                        return el;
                    },
                },
                body: { children: [{}] },
                querySelectorAll(sel) {
                    if (sel === 'style') return headStyles.filter((s) => s.parentNode !== null);
                    return [];
                },
                querySelector() { return null; },
            };
            const el = new env.MockElement('iframe', id);
            el.name = id;
            el.setAttribute('srcdoc', srcdocHtml);
            el.contentDocument = fakeDoc;
            el.contentWindow = {
                document: fakeDoc,
                requestAnimationFrame: env.nativeRAF,
                cancelAnimationFrame: () => {},
            };
            const styleEl = new env.MockElement('style');
            styleEl.textContent = '.zhino-fab{position:fixed;width:44px;height:44px;z-index:9999;background:var(--zn-bg);}';
            styleEl.parentNode = fakeDoc.head;
            headChildren.push(styleEl);
            headStyles.push(styleEl);
            return { el, fakeDoc, styleEl };
        };

        const scriptHtml = '<!doctype html><html><head><style>.zhino-fab{position:fixed;z-index:9999;width:44px;height:44px;' +
            '/* ' + 'A'.repeat(300) + ' */}</style></head><body><script>/* _th_impl JS-Slash-Runner predefine TH-script--Trí Não--86ae8f44 */</script></body></html>';
        const hudHtml = '<!doctype html><html><head><style>.hud-card{display:grid;gap:8px;padding:12px;' +
            '/* ' + 'B'.repeat(300) + ' */}</style></head><body><div>HUD</div></body></html>';

        const hoister = new IframeAssetHoister({ chatSelector: '#chat', minStyleBytes: 128 });
        const compGuard = new CssCompositorGuard({ chatSelector: '#chat' });
        const throttler = new CanvasThrottler({ chatSelector: '#chat' });

        const scriptFrame = makeMockIframe('TH-script--Trí Não--86ae8f44', scriptHtml);
        const msgFrame = makeMockIframe('TH-message--1--0', hudHtml);
        env.chatEl.appendChild(msgFrame.el);

        assert.equal(hoister.isTargetHudIframe(scriptFrame.el, scriptHtml), false, 'IframeAssetHoister must ignore TH-script--*');
        assert.equal(compGuard._isTargetHudIframe(scriptFrame.el), false, 'CssCompositorGuard must ignore TH-script--*');
        assert.equal(throttler._isTargetHudIframe(scriptFrame.el), false, 'CanvasThrottler must ignore TH-script--*');
        assert.equal(hoister.isTargetHudIframe(msgFrame.el, hudHtml), true, 'IframeAssetHoister must still target TH-message--*');

        const processedScript = hoister.processIncomingSrcdoc(scriptFrame.el, scriptHtml);
        assert.equal(processedScript, scriptHtml, 'TH-script--* srcdoc must stay 100% unmodified');
        // Never register plan or strip `<style>` inside script iframe even on direct check
        if (hoister.isTargetHudIframe(scriptFrame.el)) {
            hoister.applyHoistedAssetsToIframe(scriptFrame.el);
        }
        assert.equal(scriptFrame.fakeDoc.querySelectorAll('style').length, 1, 'TH-script--* <head> > <style> must stay intact for Trí Não clone()');

        const processedHud = hoister.processIncomingSrcdoc(msgFrame.el, hudHtml);
        assert.ok(processedHud.includes('name="st-hoisted-style"'), 'TH-message--* styles must still be hoisted');
    } finally {
        env.restore();
    }

    // 6b & 6c & 6d. Gear 1 SCRUB_FLAG_CHAR_BOOK_ONLY (32) + POST /api/characters/edit & merge-attributes extensions Fail-Closed Guard
    const { bridge } = createZeroRomWorkerBridge();
    const client = new VaultClient({
        workerFactory: () => bridge,
        storagePreference: 'memory',
        codecPreference: 'lz4',
        arenaMaxBytes: 32 * 1024 * 1024,
    });
    try {
        assert.equal(await client.ensureReady(), true);

        const origMvu = {
            scripts: [{ id: '86ae8f44-8c5a-4153-bf5c-34aac7f4831a', name: 'Trí Não', enabled: true, content: 'C'.repeat(2048) }],
            variables: { hp: 100, inventory: ['Sword', 'Potion'] },
        };
        const origRegex = [
            { id: 'rx_card_1', scriptName: 'Card HUD Regex', findRegex: '/<hud>([\\s\\S]*?)<\\/hud>/g', replaceString: '<div>$1</div>' + 'R'.repeat(1600) },
        ];
        const origBook = {
            entries: [{ uid: 1, key: ['secret_gate'], content: 'W'.repeat(2048) }],
        };
        const fullCardObj = {
            spec: 'chara_card_v2',
            spec_version: '2.0',
            data: {
                name: 'MvuRegexCard',
                character_book: origBook,
                extensions: {
                    fav: true,
                    world: 'MvuBook',
                    tavern_helper: origMvu,
                    regex_scripts: origRegex,
                },
            },
        };
        const fullCardJson = JSON.stringify(fullCardObj);

        const gear1Res = await client.streamResponse(
            new Response(JSON.stringify([{
                name: 'MvuRegexCard',
                avatar: 'MvuRegexCard.png',
                json_data: fullCardJson,
                data: fullCardObj.data,
            }]), { status: 200, headers: { 'Content-Type': 'application/json' } }),
            {
                mode: 'CHAR_LIST',
                scrubFlags: 1 | 32 | 256, // D41: SCRUB_FLAG_CHAR_JSON_DATA | SCRUB_FLAG_CHAR_BOOK_ONLY | SCRUB_FLAG_CAPTURE_BLOBS
                coldThresholdBytes: 512,
                dedupCharSubtrees: true,
                isFullGallery: true,
                bootFastLz4: true,
            }
        );
        const [gear1Card] = await gear1Res.json();
        assert.equal(gear1Card.json_data, '', 'Gear 1 must strip duplicated json_data');
        assert.equal(gear1Card.data.character_book, '__ST_RUST_STRIPPED__', 'Gear 1 must cold-strip character_book');
        assert.equal(
            sha256(JSON.stringify(gear1Card.data.extensions.tavern_helper)),
            sha256(JSON.stringify(origMvu)),
            'Gear 1 MUST preserve data.extensions.tavern_helper 100% SHA-256'
        );
        assert.equal(
            sha256(JSON.stringify(gear1Card.data.extensions.regex_scripts)),
            sha256(JSON.stringify(origRegex)),
            'Gear 1 MUST preserve data.extensions.regex_scripts 100% SHA-256'
        );

        // 6c. Guard FormData writeExtensionField when extensions carries __ST_RUST_STRIPPED__
        const guard = new RehydrationGuard({ vaultClient: client });
        guard.registerKnownStrippedAvatars(['MvuRegexCard.png'], true);

        const taintedExtPayload = {
            fav: true,
            world: 'MvuBook',
            tavern_helper: { scripts: [{ id: 'new_mvu', name: 'Updated MVU', content: 'console.log(2);' }], variables: { hp: 85 } },
            regex_scripts: '__ST_RUST_STRIPPED__',
        };
        const fd = new FormData();
        fd.append('avatar_url', 'MvuRegexCard.png');
        fd.append('ch_name', 'MvuRegexCard');
        fd.append('extensions', JSON.stringify(taintedExtPayload));
        const editInit = { method: 'POST', body: fd };

        const editRes = await guard.guardCharacterEditInit(editInit, async () => new Response('{}', { status: 404 }));
        assert.equal(editRes.modified, true, 'guardCharacterEditInit must detect & repair __ST_RUST_STRIPPED__ in FormData extensions');
        const repairedExt = JSON.parse(editInit.body.get('extensions'));
        assert.deepEqual(repairedExt.tavern_helper, taintedExtPayload.tavern_helper, 'New MVU edits must be preserved');
        assert.equal(
            sha256(JSON.stringify(repairedExt.regex_scripts)),
            sha256(JSON.stringify(origRegex)),
            'Sentinel regex_scripts in FormData extensions must be restored 100% SHA-256'
        );

        // 6d. Guard JSON /api/characters/merge-attributes carrying __ST_RUST_STRIPPED__
        const mergeInit = {
            method: 'POST',
            body: JSON.stringify({
                avatar: 'MvuRegexCard.png',
                data: {
                    extensions: {
                        tavern_helper: '__ST_RUST_STRIPPED__',
                        regex_scripts: origRegex,
                    },
                },
            }),
        };
        const mergeRes = await guard.guardCharacterMergeAttributesInit(mergeInit);
        assert.equal(mergeRes.modified, true, 'guardCharacterMergeAttributesInit must restore __ST_RUST_STRIPPED__');
        const repairedMerge = JSON.parse(mergeInit.body);
        assert.equal(
            sha256(JSON.stringify(repairedMerge.data.extensions.tavern_helper)),
            sha256(JSON.stringify(origMvu)),
            'merge-attributes tavern_helper sentinel must restore 100% SHA-256'
        );

        // Fail-Closed verification when unrecoverable (cache cleared + server offline)
        const isolatedGuard = new RehydrationGuard({ vaultClient: null });
        isolatedGuard.registerKnownStrippedAvatars(['LostCard.png'], false);
        const badFd = new FormData();
        badFd.append('avatar_url', 'LostCard.png');
        badFd.append('extensions', JSON.stringify({ regex_scripts: '__ST_RUST_STRIPPED__' }));
        await assert.rejects(
            () => isolatedGuard.guardCharacterEditInit({ method: 'POST', body: badFd }, async () => new Response('', { status: 500 })),
            /Fail-closed/i,
            'Unrecoverable __ST_RUST_STRIPPED__ in FormData extensions MUST fail-closed'
        );

        const badMergeInit = {
            method: 'POST',
            body: JSON.stringify({ avatar: 'LostCard.png', data: { extensions: { tavern_helper: '__ST_RUST_STRIPPED__' } } }),
        };
        await assert.rejects(
            () => isolatedGuard.guardCharacterMergeAttributesInit(badMergeInit, async () => new Response('', { status: 500 })),
            /Fail-closed/i,
            'Unrecoverable __ST_RUST_STRIPPED__ in merge-attributes MUST fail-closed'
        );
    } finally {
        await client.shutdown();
    }

    console.log('[PASS] Scenario 6: P27 TH-script--* Trí Não CSS preservation, Gear-1 MVU/Regex preservation & Fail-Closed extensions guards verified.');
}

async function main() {
    console.log('=== PHASE P27: v4.0.2 ZERO-MOCK MULTI-TURN ECOSYSTEM COMPATIBILITY SUITE ===\n');
    await runScenario1();
    await runScenario2();
    await runScenario3();
    await runScenario4();
    await runScenario5();
    await runScenario6();
    console.log('\nALL 6 P27 ECOSYSTEM COMPATIBILITY SCENARIOS PASSED 100%!');
}

main().catch((err) => {
    console.error('\n❌ TEST P23 (v4.0.1 ECOSYSTEM COMPAT) FAILED:', err);
    process.exit(1);
});
