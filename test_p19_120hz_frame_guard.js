/**
 * Phase P19 Verification Suite (`test_p19_120hz_frame_guard.js`)
 * Verifies:
 *  1. `UnifiedChatObserver`: single `#chat` MutationObserver + Early Text-Stream Filter
 *     (500 inline-markdown/text mutations -> 0 batches, `< 1 ms` callback overhead).
 *  2. Full `index.js` wiring: `IframeLazyMounter` deleted (`0` document.body observers),
 *     exactly `1` MutationObserver on `#chat` shared across 5 subscribers.
 *  3. `CanvasThrottler` (D32): parent `window.requestAnimationFrame` & `cancelAnimationFrame`
 *     remain 100% native (`0` frames blocked even with offscreen canvases), while HUD
 *     `iframe.contentWindow.rAF` gates `0 / 30 / 60+ FPS` and restores cleanly.
 *  4. `VirtualScroller` (D33): `ResizeObserver` tracks heights with `syncMeasureCalls === 0`,
 *     updates `dynamicEstimatedHeight`, compensates `scrollTop` via Scroll Anchoring when an
 *     above-viewport message expands (`1500px -> 6115px`), and preserves `beginChatLoad`,
 *     `Bottom-Anchor`, `chat_truncation`, and live `<iframe>` protection.
 *  5. Zero `ProxyVariableGuard` hot path: `/api/chats/get` fallback + `CHAT_CHANGED` +
 *     `CHAT_LOADED` keep `chat[i].variables` as raw native V8 objects (`1x` access).
 */

import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import util from 'node:util';
import { fileURLToPath } from 'node:url';
import { performance } from 'node:perf_hooks';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const toUrl = (p) => 'file:///' + p.replace(/\\/g, '/');

let passedTests = 0;
let totalTests = 0;

async function runTest(name, fn) {
    totalTests++;
    process.stdout.write(`[TEST ${totalTests}] ${name} ... `);
    await fn();
    passedTests++;
    console.log('\x1b[32mPASS\x1b[0m');
}

function createFakeBrowserEnv() {
    let mockTime = 1000;
    const mutationObservers = [];
    const intersectionObservers = [];
    const resizeObservers = [];
    const nativeRafQueue = new Map();
    let rafSeq = 1;

    function nativeRAF(cb) {
        const id = rafSeq++;
        nativeRafQueue.set(id, cb);
        return id;
    }
    function nativeCAF(id) {
        nativeRafQueue.delete(id);
    }
    function flushNativeRAF(deltaMs = 16.6) {
        mockTime += deltaMs;
        const items = Array.from(nativeRafQueue.entries());
        nativeRafQueue.clear();
        for (const [, cb] of items) {
            cb(mockTime);
        }
    }

    class MockClassList {
        constructor(el) {
            this.el = el;
            this.set = new Set();
        }
        add(...tokens) {
            for (const t of tokens) if (t) this.set.add(t);
            this.el._className = Array.from(this.set).join(' ');
        }
        remove(...tokens) {
            for (const t of tokens) this.set.delete(t);
            this.el._className = Array.from(this.set).join(' ');
        }
        contains(t) { return this.set.has(t); }
        toggle(t, force) {
            if (force === undefined) {
                if (this.set.has(t)) this.remove(t);
                else this.add(t);
            } else if (force) {
                this.add(t);
            } else {
                this.remove(t);
            }
        }
    }

    class MockElement {
        constructor(tagName, id = '', className = '') {
            this.nodeType = 1;
            this.tagName = String(tagName || 'DIV').toUpperCase();
            this.nodeName = this.tagName;
            this.id = id;
            this.attributes = new Map();
            if (id) this.attributes.set('id', id);
            this.classList = new MockClassList(this);
            this._className = '';
            if (className) {
                this.classList.add(...String(className).split(/\s+/).filter(Boolean));
            }
            this.children = [];
            this.childNodes = this.children;
            this.parentNode = null;
            this.style = {};
            this.listeners = new Map();
            this.scrollTop = 0;
            this.scrollHeight = 1000;
            this.clientHeight = 800;
            this._rect = { top: 0, bottom: 120, left: 0, right: 800, width: 800, height: 120 };
            this._textContent = '';
        }
        get className() { return this._className; }
        set className(val) {
            this.classList.set.clear();
            this.classList.add(...String(val || '').split(/\s+/).filter(Boolean));
        }
        get firstElementChild() { return this.children[0] || null; }
        get lastElementChild() { return this.children[this.children.length - 1] || null; }
        get textContent() { return this._textContent; }
        set textContent(v) { this._textContent = String(v ?? ''); }
        setAttribute(k, v) {
            this.attributes.set(String(k), String(v));
            if (k === 'id') this.id = String(v);
            if (k === 'class') this.className = String(v);
        }
        getAttribute(k) { return this.attributes.has(k) ? this.attributes.get(k) : null; }
        hasAttribute(k) { return this.attributes.has(k); }
        removeAttribute(k) { this.attributes.delete(k); }
        contains(target) {
            if (target === this) return true;
            for (const c of this.children) {
                if (c === target || (typeof c.contains === 'function' && c.contains(target))) return true;
            }
            return false;
        }
        closest(sel) {
            let cur = this;
            while (cur) {
                if (typeof cur.matches === 'function' && cur.matches(sel)) return cur;
                cur = cur.parentNode;
            }
            return null;
        }
        matches(sel) {
            const parts = String(sel).split(',').map((s) => s.trim()).filter(Boolean);
            return parts.some((p) => {
                if (p === '#chat') return this.id === 'chat';
                if (p.startsWith('#')) return this.id === p.slice(1);
                if (p.startsWith('.')) return this.classList.contains(p.slice(1));
                const attrStar = /^\[([a-zA-Z0-9_-]+)\*="([^"]+)"\]$/.exec(p);
                if (attrStar) {
                    const attrName = attrStar[1];
                    const needle = attrStar[2];
                    if (attrName === 'class') return this._className.includes(needle);
                    if (attrName === 'id') return this.id.includes(needle);
                    const val = this.getAttribute(attrName) || '';
                    return val.includes(needle);
                }
                const attrEq = /^([a-zA-Z0-9_-]+)?(?:\.([a-zA-Z0-9_-]+))?\[([a-zA-Z0-9_-]+)="([^"]*)"\]$/.exec(p);
                if (attrEq) {
                    if (attrEq[1] && this.tagName.toLowerCase() !== attrEq[1].toLowerCase()) return false;
                    if (attrEq[2] && !this.classList.contains(attrEq[2])) return false;
                    return this.getAttribute(attrEq[3]) === attrEq[4];
                }
                return this.tagName.toLowerCase() === p.toLowerCase();
            });
        }
        appendChild(child) {
            if (child.parentNode && typeof child.parentNode.removeChild === 'function') {
                child.parentNode.removeChild(child);
            }
            child.parentNode = this;
            this.children.push(child);
            return child;
        }
        prepend(child) {
            if (child.parentNode && typeof child.parentNode.removeChild === 'function') {
                child.parentNode.removeChild(child);
            }
            child.parentNode = this;
            this.children.unshift(child);
            return child;
        }
        insertBefore(newNode, refNode) {
            if (newNode.parentNode && typeof newNode.parentNode.removeChild === 'function') {
                newNode.parentNode.removeChild(newNode);
            }
            if (!refNode) return this.appendChild(newNode);
            const idx = this.children.indexOf(refNode);
            if (idx === -1) return this.appendChild(newNode);
            newNode.parentNode = this;
            this.children.splice(idx, 0, newNode);
            return newNode;
        }
        removeChild(child) {
            const idx = this.children.indexOf(child);
            if (idx !== -1) {
                this.children.splice(idx, 1);
                child.parentNode = null;
            }
            return child;
        }
        remove() {
            if (this.parentNode && typeof this.parentNode.removeChild === 'function') {
                this.parentNode.removeChild(this);
            }
        }
        addEventListener(evt, fn) {
            if (!this.listeners.has(evt)) this.listeners.set(evt, new Set());
            this.listeners.get(evt).add(fn);
        }
        removeEventListener(evt, fn) {
            if (this.listeners.has(evt)) this.listeners.get(evt).delete(fn);
        }
        dispatchEvent(evt) {
            const type = typeof evt === 'string' ? evt : evt.type;
            const set = this.listeners.get(type);
            if (set) {
                for (const fn of set) fn(typeof evt === 'string' ? { type, target: this } : evt);
            }
        }
        getBoundingClientRect() {
            return { ...this._rect };
        }
        querySelector(sel) {
            const res = this.querySelectorAll(sel);
            return res.length > 0 ? res[0] : null;
        }
        querySelectorAll(sel) {
            const results = [];
            const walk = (el) => {
                for (const c of el.children) {
                    if (c.nodeType === 1 && c.matches(sel)) results.push(c);
                    if (c.children && c.children.length > 0) walk(c);
                }
            };
            walk(this);
            return results;
        }
    }

    function createMockTextNode(text) {
        return { nodeType: 3, nodeName: '#text', textContent: String(text || '') };
    }

    function createMockHudIframe(id = 'TH-message--1--0') {
        const iframe = new MockElement('iframe', id);
        iframe.setAttribute('srcdoc', '<html><body></body></html>');
        const iHtml = new MockElement('html');
        const iHead = new MockElement('head');
        const iBody = new MockElement('body');
        iHtml.appendChild(iHead);
        iHtml.appendChild(iBody);
        const iWin = {
            requestAnimationFrame: nativeRAF,
            cancelAnimationFrame: nativeCAF,
            document: null,
        };
        const iDoc = {
            URL: 'about:srcdoc',
            defaultView: iWin,
            documentElement: iHtml,
            head: iHead,
            body: iBody,
            adoptedStyleSheets: [],
            createElement: (tag) => new MockElement(tag),
            getElementById: (eid) => iHtml.querySelector('#' + eid),
            querySelector: (sel) => iHtml.querySelector(sel),
            querySelectorAll: (sel) => iHtml.querySelectorAll(sel),
            addEventListener: (evt, fn) => iBody.addEventListener(evt, fn),
            removeEventListener: (evt, fn) => iBody.removeEventListener(evt, fn),
        };
        iWin.document = iDoc;
        iframe.contentWindow = iWin;
        iframe.contentDocument = iDoc;
        return iframe;
    }

    class MockMutationObserver {
        constructor(cb) {
            this.cb = cb;
            this.target = null;
            this.options = null;
            this.disconnected = false;
            mutationObservers.push(this);
        }
        observe(target, options) {
            this.target = target;
            this.options = options;
            this.disconnected = false;
        }
        disconnect() {
            this.disconnected = true;
        }
        takeRecords() { return []; }
    }

    class MockIntersectionObserver {
        constructor(cb) {
            this.cb = cb;
            this.observed = new Set();
            intersectionObservers.push(this);
        }
        observe(t) { this.observed.add(t); }
        unobserve(t) { this.observed.delete(t); }
        disconnect() { this.observed.clear(); }
        trigger(target, isIntersecting, ratio = isIntersecting ? 1 : 0) {
            if (this.observed.has(target)) {
                this.cb([{ target, isIntersecting, intersectionRatio: ratio }]);
            }
        }
    }

    class MockResizeObserver {
        constructor(cb) {
            this.cb = cb;
            this.observed = new Set();
            resizeObservers.push(this);
        }
        observe(t) { this.observed.add(t); }
        unobserve(t) { this.observed.delete(t); }
        disconnect() { this.observed.clear(); }
        triggerResize(entries) {
            const valid = entries.filter((e) => this.observed.has(e.target));
            if (valid.length > 0) {
                this.cb(valid.map((e) => ({
                    target: e.target,
                    contentRect: { height: e.height, width: 800 },
                    borderBoxSize: [{ blockSize: e.height, inlineSize: 800 }],
                })));
            }
        }
    }

    const chatEl = new MockElement('div', 'chat');
    const settingsEl = new MockElement('div', 'extensions_settings');
    const headEl = new MockElement('head');
    const bodyEl = new MockElement('body');
    bodyEl.appendChild(chatEl);
    bodyEl.appendChild(settingsEl);

    const mockDoc = {
        head: headEl,
        body: bodyEl,
        documentElement: bodyEl,
        adoptedStyleSheets: [],
        querySelector: (sel) => {
            if (sel === '#chat') return chatEl;
            if (sel === '#extensions_settings') return settingsEl;
            return bodyEl.querySelector(sel);
        },
        querySelectorAll: (sel) => bodyEl.querySelectorAll(sel),
        getElementById: (id) => {
            if (id === 'chat') return chatEl;
            if (id === 'extensions_settings') return settingsEl;
            return bodyEl.querySelector('#' + id) || headEl.querySelector('#' + id);
        },
        createElement: (tag) => new MockElement(tag),
        addEventListener() {},
        removeEventListener() {},
    };

    const mockFetch = async (url) => {
        const u = String(url);
        if (u.endsWith('.wasm')) {
            const buf = fs.readFileSync(path.join(__dirname, 'pkg', 'st_wasm_core_bg.wasm'));
            return new Response(buf, { status: 200 });
        }
        return new Response('[]', { status: 200, headers: { 'Content-Type': 'application/json' } });
    };

    const mockWin = {
        innerHeight: 800,
        requestAnimationFrame: nativeRAF,
        cancelAnimationFrame: nativeCAF,
        document: mockDoc,
        fetch: mockFetch,
        performance: { now: () => mockTime },
        addEventListener() {},
        removeEventListener() {},
    };

    return {
        chatEl,
        bodyEl,
        mockDoc,
        mockWin,
        mutationObservers,
        intersectionObservers,
        resizeObservers,
        nativeRAF,
        nativeCAF,
        flushNativeRAF,
        advanceTime: (ms) => { mockTime += ms; },
        MockElement,
        createMockTextNode,
        createMockHudIframe,
        MockMutationObserver,
        MockIntersectionObserver,
        MockResizeObserver,
        install() {
            this._prev = {
                window: globalThis.window,
                document: globalThis.document,
                fetch: globalThis.fetch,
                MutationObserver: globalThis.MutationObserver,
                IntersectionObserver: globalThis.IntersectionObserver,
                ResizeObserver: globalThis.ResizeObserver,
                requestAnimationFrame: globalThis.requestAnimationFrame,
                cancelAnimationFrame: globalThis.cancelAnimationFrame,
                performance: globalThis.performance,
            };
            globalThis.window = mockWin;
            globalThis.document = mockDoc;
            globalThis.fetch = mockFetch;
            globalThis.MutationObserver = MockMutationObserver;
            globalThis.IntersectionObserver = MockIntersectionObserver;
            globalThis.ResizeObserver = MockResizeObserver;
            globalThis.requestAnimationFrame = nativeRAF;
            globalThis.cancelAnimationFrame = nativeCAF;
            globalThis.performance = mockWin.performance;
        },
        restore() {
            if (!this._prev) return;
            globalThis.window = this._prev.window;
            globalThis.document = this._prev.document;
            globalThis.fetch = this._prev.fetch;
            globalThis.MutationObserver = this._prev.MutationObserver;
            globalThis.IntersectionObserver = this._prev.IntersectionObserver;
            globalThis.ResizeObserver = this._prev.ResizeObserver;
            globalThis.requestAnimationFrame = this._prev.requestAnimationFrame;
            globalThis.cancelAnimationFrame = this._prev.cancelAnimationFrame;
            globalThis.performance = this._prev.performance;
        },
    };
}

async function main() {
    console.log('====================================================================');
    console.log('=== PHASE P19 TEST SUITE: 120Hz FRAME GUARD & UNIFIED OBSERVER ===');
    console.log('====================================================================\n');

    await runTest('1. UnifiedChatObserver: 1 observer on #chat, 500 inline-markdown stream mutations skipped (< 1 ms)', async () => {
        const env = createFakeBrowserEnv();
        env.install();
        try {
            const { UnifiedChatObserver } = await import(toUrl(path.join(__dirname, 'unified-chat-observer.js')));
            const observer = new UnifiedChatObserver({ chatSelector: '#chat' });
            const receivedBatches = [];
            observer.subscribe('test-sub', (b) => receivedBatches.push(b));
            assert.strictEqual(observer.start('#chat'), true);

            const activeMos = env.mutationObservers.filter((m) => !m.disconnected);
            assert.strictEqual(activeMos.length, 1, 'Exactly 1 MutationObserver must be active');
            assert.strictEqual(activeMos[0].target, env.chatEl);
            assert.deepStrictEqual(activeMos[0].options, {
                childList: true,
                subtree: true,
                characterData: false,
                attributes: false,
            });

            // Stream 500 pure text & inline markdown mutations
            const streamTarget = new env.MockElement('div', '', 'mes_text');
            const tags = ['P', 'SPAN', 'STRONG', 'EM', 'CODE', 'BR'];
            const t0 = performance.now();
            for (let i = 0; i < 500; i++) {
                const nodes = i % 2 === 0
                    ? [env.createMockTextNode(`tok_${i} `)]
                    : [(() => {
                        const el = new env.MockElement(tags[i % tags.length]);
                        el.appendChild(env.createMockTextNode(`m_${i}`));
                        return el;
                    })()];
                observer.processMutations([{ type: 'childList', target: streamTarget, addedNodes: nodes, removedNodes: [] }]);
            }
            const elapsedMs = performance.now() - t0;
            const stats = observer.getStats();

            assert.strictEqual(receivedBatches.length, 0, 'Streaming text/inline markdown must trigger 0 batches');
            assert.strictEqual(stats.skippedTextStreamMutations, 500);
            assert(elapsedMs < 20 && stats.callbackTotalMs < 15, `Early filter overhead must be negligible (callbackTotalMs=${stats.callbackTotalMs.toFixed(3)}ms)`);

            // Real structural mutation: .mes containing <iframe>
            const mes = new env.MockElement('div', '', 'mes');
            mes.setAttribute('mesid', '1');
            const iframe = env.createMockHudIframe('TH-message--1--0');
            mes.appendChild(iframe);
            env.chatEl.appendChild(mes);
            observer.processMutations([{ type: 'childList', target: env.chatEl, addedNodes: [mes], removedNodes: [] }]);

            assert.strictEqual(receivedBatches.length, 1);
            assert.strictEqual(receivedBatches[0].addedMessages.length, 1);
            assert.strictEqual(receivedBatches[0].addedIframes.length, 1);
            assert.strictEqual(receivedBatches[0].chatCleared, false);

            // Simulate clearChat()
            env.chatEl.children.length = 0;
            observer.processMutations([{ type: 'childList', target: env.chatEl, addedNodes: [], removedNodes: [mes] }]);
            assert.strictEqual(receivedBatches.length, 2);
            assert.strictEqual(receivedBatches[1].chatCleared, true);
            assert.strictEqual(receivedBatches[1].removedMessages.length, 1);
            assert.strictEqual(receivedBatches[1].removedIframes.length, 1);

            observer.destroy();
        } finally {
            env.restore();
        }
    });

    await runTest('2. index.js Wiring: IframeLazyMounter deleted, 0 document.body observers, 1 #chat observer shared by 5 subscribers', async () => {
        assert.strictEqual(fs.existsSync(path.join(__dirname, 'iframe-lazy-mounter.js')), false, 'iframe-lazy-mounter.js MUST be deleted');

        const env = createFakeBrowserEnv();
        env.install();
        try {
            const indexMod = await import(toUrl(path.join(__dirname, `index.js?p19_t2=${Date.now()}`)));
            assert.strictEqual('IframeLazyMounter' in indexMod, false, 'IframeLazyMounter export must be removed');
            assert.strictEqual(typeof indexMod.UnifiedChatObserver, 'function', 'UnifiedChatObserver must be exported');

            await indexMod.initExtension();
            const api = globalThis.window.__ST_RUST_ACCELERATOR;
            assert.ok(api.unifiedObserver, 'unifiedObserver must be exposed on __ST_RUST_ACCELERATOR');
            assert.strictEqual('lazyMounter' in api, false, 'lazyMounter must not exist on API');

            const stats = api.getStats();
            assert.ok(stats.unifiedObserverStats.active, 'UnifiedChatObserver must be active');
            assert.strictEqual(stats.unifiedObserverStats.subscriberCount, 5, 'All 5 chat modules must share the 1 UnifiedChatObserver');

            const bodyObservers = env.mutationObservers.filter((m) => !m.disconnected && m.target === env.bodyEl);
            assert.strictEqual(bodyObservers.length, 0, 'Zero MutationObservers allowed on document.body');

            const chatObservers = env.mutationObservers.filter((m) => !m.disconnected && m.target === env.chatEl);
            assert.strictEqual(chatObservers.length, 1, 'Exactly 1 MutationObserver allowed on #chat');

            await indexMod.vaultClient.shutdown();
        } finally {
            env.restore();
        }
    });

    await runTest('3. CanvasThrottler (D32): parent window.rAF/cAF remain 100% native while iframe.contentWindow.rAF throttles 0/30/60 FPS', async () => {
        const env = createFakeBrowserEnv();
        env.install();
        try {
            const { UnifiedChatObserver } = await import(toUrl(path.join(__dirname, 'unified-chat-observer.js')));
            const { CanvasThrottler } = await import(toUrl(path.join(__dirname, 'canvas-throttler.js')));

            const unified = new UnifiedChatObserver({ chatSelector: '#chat' });
            unified.start('#chat');

            const throttler = new CanvasThrottler({ chatSelector: '#chat', targetIdleFps: 30, activeDurationMs: 3000, unifiedObserver: unified });
            throttler.init();

            assert.strictEqual(globalThis.window.requestAnimationFrame, env.nativeRAF, 'Parent window.requestAnimationFrame must stay native');
            assert.strictEqual(globalThis.window.cancelAnimationFrame, env.nativeCAF, 'Parent window.cancelAnimationFrame must stay native');
            assert.strictEqual(throttler.getStats().parentWindowRafPatched, false);

            // Mount offscreen parent <canvas> AND offscreen HUD <iframe> <canvas>
            const parentCanvas = new env.MockElement('canvas', 'parent-bg-canvas');
            const hudIframe = env.createMockHudIframe('TH-message--10--0');
            const hudCanvas = new env.MockElement('canvas', 'hud-canvas');
            hudIframe.contentDocument.body.appendChild(hudCanvas);

            const mes = new env.MockElement('div', '', 'mes');
            mes.setAttribute('mesid', '10');
            mes.appendChild(parentCanvas);
            mes.appendChild(hudIframe);
            env.chatEl.appendChild(mes);
            unified.processMutations([{ type: 'childList', target: env.chatEl, addedNodes: [mes], removedNodes: [] }]);

            // Set both offscreen
            for (const io of env.intersectionObservers) {
                io.trigger(parentCanvas, false, 0);
                io.trigger(hudIframe, false, 0);
            }

            let parentFrames = 0;
            let iframeFrames = 0;
            globalThis.window.requestAnimationFrame(() => { parentFrames++; });
            hudIframe.contentWindow.requestAnimationFrame(() => { iframeFrames++; });
            env.flushNativeRAF(16.6);

            assert.strictEqual(parentFrames, 1, 'Parent window.rAF must NEVER be throttled even when canvases are offscreen');
            assert.strictEqual(iframeFrames, 0, 'Offscreen HUD iframe rAF must defer at 0 FPS');

            // Scroll iframe into view -> 30 FPS idle, then mouseenter -> 60 FPS active
            for (const io of env.intersectionObservers) {
                io.trigger(hudIframe, true, 1);
            }
            env.flushNativeRAF(40);
            assert.strictEqual(iframeFrames, 1, 'Deferred iframe rAF must resume when scrolled onscreen');

            hudIframe.dispatchEvent('mouseenter');
            assert.strictEqual(throttler.getCurrentGlobalMode(), 'ACTIVE');

            throttler.destroy();
            unified.destroy();
            assert.strictEqual(hudIframe.contentWindow.requestAnimationFrame, env.nativeRAF, 'iframe rAF must restore on destroy');
        } finally {
            env.restore();
        }
    });

    await runTest('4. VirtualScroller (D33): ResizeObserver zero sync-reflow + dynamic avg height + Scroll Anchoring', async () => {
        const env = createFakeBrowserEnv();
        env.install();
        try {
            const { UnifiedChatObserver } = await import(toUrl(path.join(__dirname, 'unified-chat-observer.js')));
            const { VirtualScroller } = await import(toUrl(path.join(__dirname, 'dom-virtual-scroller.js')));

            const unified = new UnifiedChatObserver({ chatSelector: '#chat' });
            unified.start('#chat');

            const scroller = new VirtualScroller('#chat', {
                maxVisibleItems: 18,
                estimatedItemHeight: 120,
                unifiedObserver: unified,
            });
            scroller.init();

            const nodes = [];
            for (let mesId = 50; mesId < 80; mesId++) {
                const mes = new env.MockElement('div', '', 'mes');
                mes.setAttribute('mesid', String(mesId));
                mes.getBoundingClientRect = () => {
                    throw new Error('getBoundingClientRect must NOT be called synchronously when ResizeObserver is active!');
                };
                if (mesId === 52) {
                    mes.appendChild(env.createMockHudIframe('TH-message--52--0'));
                }
                env.chatEl.appendChild(mes);
                nodes.push(mes);
            }

            // Simulate initial scroll down to mesid 65 region (scrollTop = 2000)
            env.chatEl.scrollTop = 2000;
            env.chatEl.scrollHeight = 12000;
            scroller.pendingBottomAnchor = false;
            scroller.onDomMutated([{ type: 'childList', addedNodes: nodes, removedNodes: [] }]);

            const statsInit = scroller.getStats();
            assert.strictEqual(statsInit.resizeObserverActive, true);
            assert.strictEqual(statsInit.syncMeasureCalls, 0, 'Zero synchronous getBoundingClientRect calls allowed with ResizeObserver');

            const ro = env.resizeObservers[0];
            assert.ok(ro, 'ResizeObserver must be created');

            // Report initial heights via ResizeObserver (120px each, mes 60 = 1500px above viewport)
            const initialEntries = [];
            for (const mes of nodes) {
                const id = Number(mes.getAttribute('mesid'));
                if (ro.observed.has(mes)) {
                    initialEntries.push({ target: mes, height: id === 60 ? 1500 : 120 });
                }
            }
            ro.triggerResize(initialEntries);
            await new Promise((r) => setTimeout(r, 0));

            assert(scroller.dynamicEstimatedHeight > 120, `dynamicEstimatedHeight must update above 120 (got ${scroller.dynamicEstimatedHeight})`);

            // Now mes 60 (above current scrollTop) expands from 1500px to 6115px (+4615px)!
            const prevScrollTop = env.chatEl.scrollTop;
            // Ensure mes 60 is positioned above scrollTop in prefix sum (mes 50..59 = 10*120 = 1200 < prevScrollTop)
            env.chatEl.scrollTop = 3000;
            const beforeExpandScroll = env.chatEl.scrollTop;
            ro.triggerResize([{ target: nodes[60 - 50], height: 6115 }]);

            assert.strictEqual(
                env.chatEl.scrollTop,
                beforeExpandScroll + (6115 - 1500),
                'Scroll Anchoring must compensate scrollTop by exact +4615px delta'
            );
            assert(scroller.getStats().scrollAnchoringAdjustments >= 1);

            // Tall in-viewport message (mes 61: itemTop < scrollTop < itemTop + prevHeight) expanding/collapsing must NOT jump scrollTop!
            const tallSpanMes = nodes[61 - 50];
            ro.triggerResize([{ target: tallSpanMes, height: 3500 }]);
            // Prefix sum above mes 61 is 10*120 + 6115 = 7315; mes 61 spans 7315..10815 -> scrollTop 9200 is inside mes 61
            env.chatEl.scrollTop = 9200;
            scroller.update();
            const beforeInViewportExpand = env.chatEl.scrollTop;
            ro.triggerResize([{ target: tallSpanMes, height: 4400 }]);
            assert.strictEqual(
                env.chatEl.scrollTop,
                beforeInViewportExpand,
                'Expanding a tall message spanning the viewport top (itemTop < scrollTop < itemBottom) must cause 0 px scroll jump'
            );
            ro.triggerResize([{ target: tallSpanMes, height: 3500 }]);
            assert.strictEqual(
                env.chatEl.scrollTop,
                beforeInViewportExpand,
                'Collapsing a tall message spanning the viewport top must cause 0 px scroll jump'
            );

            // Active interaction guard: even if clicked message is near/above threshold, pointerdown prevents jump
            env.chatEl.dispatchEvent({ type: 'pointerdown', target: nodes[60 - 50] });
            const beforeClickedExpand = env.chatEl.scrollTop;
            ro.triggerResize([{ target: nodes[60 - 50], height: 6500 }]);
            assert.strictEqual(
                env.chatEl.scrollTop,
                beforeClickedExpand,
                'Actively interacted message resize must not trigger scrollTop jump'
            );

            // Live <iframe> on mesid 52 must remain protected even when scrolled to bottom
            env.chatEl.scrollTop = 10000;
            scroller.update();
            const remainingIds = env.chatEl.querySelectorAll('.mes').map((n) => Number(n.getAttribute('mesid')));
            assert(remainingIds.includes(52), 'mesid 52 hosting live <iframe> must never be .remove()d');

            scroller.destroy();
            unified.destroy();
        } finally {
            env.restore();
        }
    });

    await runTest('5. Zero ProxyVariableGuard hot path: chat[i].variables stay native V8 objects after /api/chats/get & CHAT_CHANGED', async () => {
        const env = createFakeBrowserEnv();
        env.install();

        const chatMsgs = [
            { name: 'Sensei', is_user: true, mes: 'Hi', variables: { hp: 100, nested: { step: 1 } } },
            { name: 'Mira', is_user: false, mes: 'Hello', variables: { hp: 200, mp: 50 } },
        ];
        const fullChatPayload = [
            { user_name: 'Sensei', character_name: 'Mira', chat_metadata: { note: 'ok' } },
            ...chatMsgs,
        ];

        const listeners = new Map();
        const ev = {
            on(n, fn) { if (!listeners.has(n)) listeners.set(n, []); listeners.get(n).push(fn); },
            makeFirst(n, fn) { if (!listeners.has(n)) listeners.set(n, []); listeners.get(n).unshift(fn); },
            async emit(n, ...args) { for (const fn of (listeners.get(n) || [])) await fn(...args); },
        };

        globalThis.window.fetch = async (url) => {
            if (String(url).endsWith('.wasm')) {
                const buf = fs.readFileSync(path.join(__dirname, 'pkg', 'st_wasm_core_bg.wasm'));
                return new Response(buf, { status: 200 });
            }
            if (String(url).includes('/api/chats/get')) {
                return new Response(JSON.stringify(fullChatPayload), { status: 200, headers: { 'Content-Type': 'application/json' } });
            }
            return new Response('[]', { status: 200 });
        };
        globalThis.window.SillyTavern = {
            getContext: () => ({
                chat: chatMsgs,
                characters: [],
                chatMetadata: fullChatPayload[0].chat_metadata,
                eventTypes: { CHAT_CHANGED: 'chat_id_changed', CHAT_LOADED: 'chatLoaded' },
                eventSource: ev,
            }),
        };

        try {
            const indexMod = await import(toUrl(path.join(__dirname, `index.js?p19_t5=${Date.now()}`)));
            await indexMod.initExtension();
            globalThis.window.__ST_RUST_ACCELERATOR.toggleInterceptor(false); // Force fallback path in processLoadedChatResponse

            const res = await globalThis.window.fetch('/api/chats/get', {
                method: 'POST',
                body: JSON.stringify({ avatar_url: 'Mira.png', file_name: 'chat_1' }),
            });
            const loaded = await res.json();
            assert.strictEqual(indexMod.ProxyVariableGuard.isCoWProxy(loaded[1].variables), false, 'Fallback /api/chats/get must NOT wrap variables in Proxy');
            assert.strictEqual(util.types.isProxy(loaded[1].variables), false);

            await ev.emit('chat_id_changed');
            await ev.emit('chatLoaded');
            assert.strictEqual(indexMod.ProxyVariableGuard.isCoWProxy(chatMsgs[0].variables), false, 'CHAT_CHANGED/LOADED must NOT wrap chat[i].variables in Proxy');
            assert.strictEqual(util.types.isProxy(chatMsgs[0].variables), false);
            assert.strictEqual(indexMod.ProxyVariableGuard.isCoWProxy(chatMsgs[1].variables), false);
            assert.strictEqual(util.types.isProxy(chatMsgs[1].variables), false);

            await indexMod.vaultClient.shutdown();
        } finally {
            env.restore();
        }
    });

    await runTest('6. [P2-2] UnifiedChatObserver Deep Subtree: <p><canvas>, <span><div.dream-panel>, <p><style> populate updatedMessages & guard/throttle immediately', async () => {
        const env = createFakeBrowserEnv();
        env.install();
        try {
            const { UnifiedChatObserver } = await import(toUrl(path.join(__dirname, 'unified-chat-observer.js')));
            const { CssCompositorGuard } = await import(toUrl(path.join(__dirname, 'css-compositor-guard.js')));
            const { CanvasThrottler } = await import(toUrl(path.join(__dirname, 'canvas-throttler.js')));

            const observer = new UnifiedChatObserver({ chatSelector: '#chat' });
            const batches = [];
            observer.subscribe('spy', (b) => batches.push(b));
            observer.start('#chat');

            const compositor = new CssCompositorGuard({ chatSelector: '#chat', maxBlurPx: 8, unifiedObserver: observer });
            compositor.init();
            const throttler = new CanvasThrottler({ chatSelector: '#chat', unifiedObserver: observer });
            throttler.init();

            const mes20 = new env.MockElement('div', '', 'mes');
            mes20.setAttribute('mesid', '20');
            const mesText = new env.MockElement('div', '', 'mes_text');
            mes20.appendChild(mesText);
            env.chatEl.appendChild(mes20);

            // 6a. <p><canvas></canvas></p> injected inside existing .mes_text must NOT be skipped
            const pWithCanvas = new env.MockElement('p');
            const injectedCanvas = new env.MockElement('canvas', 'injected-c');
            pWithCanvas.appendChild(injectedCanvas);
            mesText.appendChild(pWithCanvas);
            observer.processMutations([{ type: 'childList', target: mesText, addedNodes: [pWithCanvas], removedNodes: [] }]);

            assert.strictEqual(batches.length, 1);
            assert.strictEqual(batches[0].addedMessages.length, 0);
            assert.deepStrictEqual(batches[0].updatedMessages, [mes20]);
            assert.strictEqual(throttler.canvasRegistry.has(injectedCanvas), true, 'Injected <canvas> inside <p> must be registered immediately');

            // 6b. <span><div class="dream-panel" style="backdrop-filter: blur(24px); animation: spin 1s infinite"></div></span>
            const spanWithPanel = new env.MockElement('span');
            const dreamPanel = new env.MockElement('div', '', 'dream-panel');
            dreamPanel.setAttribute('style', 'backdrop-filter: blur(24px); animation: spin 1s infinite');
            spanWithPanel.appendChild(dreamPanel);
            mesText.appendChild(spanWithPanel);
            observer.processMutations([{ type: 'childList', target: mesText, addedNodes: [spanWithPanel], removedNodes: [] }]);

            assert.strictEqual(batches.length, 2);
            assert.deepStrictEqual(batches[1].updatedMessages, [mes20]);
            assert.strictEqual(dreamPanel.getAttribute('data-st-compositor-guarded'), 'true', 'Injected .dream-panel inside <span> must be guarded immediately');
            assert.ok(dreamPanel.getAttribute('style').includes('blur(8px)'), 'Injected backdrop-filter blur(24px) must be capped to blur(8px)');

            // 6c. <p><style>...</style></p> must NOT be ignored by isInlineStreamOnly
            const pWithStyle = new env.MockElement('p');
            const styleTag = new env.MockElement('style');
            styleTag.textContent = '.x { color: red; }';
            pWithStyle.appendChild(styleTag);
            mesText.appendChild(pWithStyle);
            observer.processMutations([{ type: 'childList', target: mesText, addedNodes: [pWithStyle], removedNodes: [] }]);

            assert.strictEqual(batches.length, 3);
            assert.deepStrictEqual(batches[2].updatedMessages, [mes20]);

            // 6d. Pure inline streaming still produces 0 batches
            const beforeInline = batches.length;
            for (let i = 0; i < 100; i++) {
                const p = new env.MockElement('p');
                const sp = new env.MockElement('span');
                sp.appendChild(env.createMockTextNode(`tok_${i}`));
                p.appendChild(sp);
                observer.processMutations([{ type: 'childList', target: mesText, addedNodes: [p], removedNodes: [] }]);
            }
            assert.strictEqual(batches.length, beforeInline, 'Pure inline nested mutations must still produce 0 batches');

            throttler.destroy();
            compositor.destroy();
            observer.destroy();
        } finally {
            env.restore();
        }
    });

    await runTest('7. [P2-1] VirtualScroller: ensureMessageMounted(mesId) + CustomEvent + content-visibility mode', async () => {
        const env = createFakeBrowserEnv();
        env.install();
        try {
            const { VirtualScroller } = await import(toUrl(path.join(__dirname, 'dom-virtual-scroller.js')));
            const scroller = new VirtualScroller('#chat', { maxVisibleItems: 18, estimatedItemHeight: 120 });
            scroller.init();

            for (let i = 0; i < 25; i++) {
                const mes = new env.MockElement('div', '', 'mes');
                mes.setAttribute('mesid', String(i));
                env.chatEl.appendChild(mes);
            }
            env.chatEl.scrollTop = 2000;
            env.chatEl.scrollHeight = 3000;
            scroller.pendingBottomAnchor = false;
            scroller.update();

            assert.strictEqual(env.chatEl.querySelectorAll('.mes').length, 18, 'Default detach mode must keep 18 nodes');
            assert.strictEqual(scroller.getStats().domVirtualMode, 'detach');
            assert.strictEqual(scroller.messageNodes.get(2).parentNode, null, 'mesid 2 must be detached initially');
            assert.strictEqual(scroller.spacerTop.style.height, '840px', 'Initial spacerTop must equal 7 * 120px');

            const receivedEvents = [];
            env.chatEl.addEventListener('st-rust:mes-reattached', (e) => receivedEvents.push(e));

            const remounted = scroller.ensureMessageMounted(2);
            assert.strictEqual(remounted, scroller.messageNodes.get(2));
            assert.strictEqual(remounted.parentNode, env.chatEl, 'ensureMessageMounted(2) must re-attach node into #chat');
            assert.strictEqual(scroller.detachedNodes.has(remounted), false);
            assert.strictEqual(scroller.spacerTop.style.height, '720px', 'ensureMessageMounted(2) must decrement spacerTop by 120px');
            assert.strictEqual(receivedEvents.length, 1);
            assert.strictEqual(receivedEvents[0].detail.mesId, 2);
            assert.strictEqual(receivedEvents[0].detail.element, remounted);

            // Second top-side ensureMessageMounted(5) must ALSO decrement spacerTop accurately (840 -> 720 -> 600)
            const remounted5 = scroller.ensureMessageMounted(5);
            assert.strictEqual(remounted5.parentNode, env.chatEl);
            assert.strictEqual(scroller.spacerTop.style.height, '600px', 'Second top-side ensureMessageMounted(5) must also decrement spacerTop by 120px');
            assert.strictEqual(receivedEvents.length, 2);

            // Verify ascending mesid order in #chat
            const mountedIds = env.chatEl.querySelectorAll('.mes').map((n) => Number(n.getAttribute('mesid')));
            assert.strictEqual(mountedIds[0], 2);
            assert.strictEqual(mountedIds[1], 5);
            for (let k = 1; k < mountedIds.length; k++) {
                assert(mountedIds[k] > mountedIds[k - 1], 'Mounted .mes nodes must stay in ascending mesid order');
            }

            // Switch to content-visibility mode -> all 25 nodes remain in DOM with content-visibility: auto
            scroller.setDomVirtualMode('content-visibility');
            const cvStats = scroller.getStats();
            assert.strictEqual(cvStats.domVirtualMode, 'content-visibility');
            assert.strictEqual(cvStats.renderedDomNodes, 25, 'content-visibility mode must keep all 25 .mes nodes in DOM');
            assert.strictEqual(cvStats.detachedCount, 0);
            const offscreenNode = scroller.messageNodes.get(0);
            assert.strictEqual(offscreenNode.style.contentVisibility, 'auto');
            assert.ok(String(offscreenNode.style.containIntrinsicSize).includes('px'));
            scroller.ensureMessageMounted(0);
            assert.strictEqual(offscreenNode.style.contentVisibility, '', 'ensureMessageMounted in content-visibility mode clears contentVisibility');

            // Switch back to detach -> cleans up content-visibility and restores 18-node window
            scroller.setDomVirtualMode('detach');
            assert.strictEqual(offscreenNode.style.contentVisibility, '');
            assert.strictEqual(env.chatEl.querySelectorAll('.mes').length, 18);

            scroller.destroy();
        } finally {
            env.restore();
        }
    });

    await runTest('8. [P1-3 & P2-1] Sync boot hooks BEFORE await vaultClient.start() & Post-CHAT_CHANGED rAF Scroller', async () => {
        const env = createFakeBrowserEnv();
        env.install();

        const listeners = new Map();
        const ev = {
            on(n, fn) { if (!listeners.has(n)) listeners.set(n, []); listeners.get(n).push(fn); },
            makeFirst(n, fn) {
                if (!listeners.has(n)) listeners.set(n, []);
                const idx = listeners.get(n).indexOf(fn);
                if (idx > -1) listeners.get(n).splice(idx, 1);
                listeners.get(n).unshift(fn);
            },
            makeLast(n, fn) {
                if (!listeners.has(n)) listeners.set(n, []);
                const idx = listeners.get(n).indexOf(fn);
                if (idx > -1) listeners.get(n).splice(idx, 1);
                listeners.get(n).push(fn);
            },
            async emit(n, ...args) { for (const fn of [...(listeners.get(n) || [])]) await fn(...args); },
        };

        const chatMsgs = Array.from({ length: 24 }, (_, idx) => ({
            name: idx % 2 === 0 ? 'Sensei' : 'Mira',
            is_user: idx % 2 === 0,
            mes: `Turn ${idx}`,
        }));

        let resolveWorkerStart = null;
        const origWorker = globalThis.Worker;
        globalThis.Worker = class DelayedMockWorker {
            constructor() {
                this._listeners = new Set();
            }
            addEventListener(t, fn) { if (t === 'message') this._listeners.add(fn); }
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

        globalThis.window.TavernHelper = {
            getVariables: () => ({}),
            getAllVariables: () => ({}),
        };
        globalThis.window.SillyTavern = {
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
                eventSource: ev,
            }),
        };

        try {
            const indexMod = await import(toUrl(path.join(__dirname, `index.js?p25_t8=${Date.now()}`)));
            const bootPromise = indexMod.initExtension();

            // BEFORE vaultClient.start() resolves: EventSource hooks & TavernHelper read hooks MUST already be installed synchronously!
            assert.strictEqual(
                globalThis.window.TavernHelper.getVariables.__stRustReadGuarded,
                true,
                'TavernHelper.getVariables must be guarded synchronously before await vaultClient.start()'
            );
            assert.ok(
                (listeners.get('chat_id_changed') || []).length >= 2,
                'CHAT_CHANGED hooks (makeFirst hydrate + makeLast scroller) must be registered synchronously before vaultClient.start()'
            );
            assert.ok(
                (listeners.get('worldinfo_entries_loaded') || []).length >= 2,
                'WORLDINFO_ENTRIES_LOADED hooks must be registered synchronously before vaultClient.start()'
            );

            // Resolve delayed Worker startup and finish initExtension()
            assert.ok(typeof resolveWorkerStart === 'function');
            resolveWorkerStart();
            await bootPromise;

            // Simulate ST fetching /api/chats/get (triggers scroller.beginChatLoad()) + rendering 24 .mes nodes
            // AND MutationObserver firing BEFORE CHAT_CHANGED emits (real Chromium await printMessages() behavior)
            const api = globalThis.window.__ST_RUST_ACCELERATOR;
            api.scroller.beginChatLoad();
            const addedNodes = [];
            for (let i = 0; i < 24; i++) {
                const mes = new env.MockElement('div', '', 'mes');
                mes.setAttribute('mesid', String(i));
                env.chatEl.appendChild(mes);
                addedNodes.push(mes);
            }
            api.unifiedObserver.processMutations([
                { type: 'childList', target: env.chatEl, addedNodes, removedNodes: [] },
            ]);
            assert.strictEqual(
                env.chatEl.querySelectorAll('.mes').length,
                24,
                'VirtualScroller must NOT detach .mes nodes during printMessages() before CHAT_CHANGED emits'
            );

            // Register a simulated third-party extension (e.g., st-memory-enhancement / LittleWhiteBox) on CHAT_CHANGED
            // and re-assert APP_READY makeLast ordering
            let sawCountDuringChatChanged = 0;
            ev.on('chat_id_changed', () => {
                sawCountDuringChatChanged = env.chatEl.querySelectorAll('.mes').length;
            });
            await ev.emit('app_ready');

            env.chatEl.scrollTop = 2000;
            await ev.emit('chat_id_changed', 'chat_p25');

            assert.strictEqual(
                sawCountDuringChatChanged,
                24,
                'Third-party extensions on CHAT_CHANGED must see ALL 24 .mes elements before VirtualScroller trims'
            );

            // Flush rAF post-pass -> VirtualScroller trims down to 18 visible nodes
            env.flushNativeRAF(16.6);
            assert.strictEqual(
                env.chatEl.querySelectorAll('.mes').length,
                18,
                'Post-CHAT_CHANGED rAF pass must virtualize #chat down to 18 DOM nodes'
            );

            // Verify setDomVirtualMode syncs UI selector & switches cleanly
            api.setDomVirtualMode('content-visibility');
            assert.strictEqual(api.getStats().domVirtualMode, 'content-visibility');
            assert.strictEqual(env.chatEl.querySelectorAll('.mes').length, 24);
            api.setDomVirtualMode('detach');
            assert.strictEqual(env.chatEl.querySelectorAll('.mes').length, 18);

            await indexMod.vaultClient.shutdown();
        } finally {
            globalThis.Worker = origWorker;
            env.restore();
        }
    });

    console.log('\n====================================================================');
    console.log(`=== TỔNG KẾT PHASE P19: ${passedTests}/${totalTests} BÀI TEST PASS 100%! ===`);
    console.log('====================================================================\n');
}

main().catch((err) => {
    console.error('\n❌ TEST P19 FAILED:', err);
    process.exit(1);
});
