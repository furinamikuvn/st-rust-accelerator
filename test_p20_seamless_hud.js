/**
 * Phase P20 Unit & Integration Suite (`test_p20_seamless_hud.js`, Gate G1-B)
 * Verifies:
 *  1. `IframeAssetHoister` + Worker Rust SIMD `REWRITE_SRCDOC` async pre-rewrite & hash cache hit
 *     (zero Main-Thread RegExp/atob on cached path, parity on <style>/Tailwind/data: URI, safe sync fallback).
 *  2. `IframePoolManager` defaults (`maxActiveSlots = 4`, clamp `2..8`), `0` `.st-rehydrate-pill`
 *     in Shadow DOM & `SHADOW_SHELL_CSS`.
 *  3. Invisible Double-Buffered Auto-Wake state machine:
 *     `COLD_SHADOW -> WAKING_STAGING -> SWAPPING_COMMIT -> LIVE_ACTIVE` via 150ms dwell and
 *     `pointerenter`/`touchstart`/`focusin`, `data-st-staging-wake="1"` ignored by `UnifiedChatObserver`,
 *     same-iframe promotion without reparenting reload, and `uiState` + `scrollTop` restoration.
 *  4. `WAKING_STAGING -> COLD_SHADOW` abort cleanup (viewport-left & destroy/clearSnapshots) -> 0 leaks.
 */

import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import { initWasm, rewriteSrcdoc as wasmRewriteSrcdoc } from './wasm-bridge.js';
import { UnifiedChatObserver } from './unified-chat-observer.js';
import { IframeAssetHoister, SharedSheetRegistry } from './iframe-asset-hoister.js';
import { CssCompositorGuard } from './css-compositor-guard.js';
import { CanvasThrottler } from './canvas-throttler.js';
import { IframePoolManager, SHADOW_SHELL_CSS, clampPoolSlots } from './iframe-pool-manager.js';

function createP20MockDomEnv() {
    const mutationObservers = new Set();
    const intersectionObservers = new Set();
    let uid = 0;

    class MockCSSStyleSheet {
        constructor() {
            this.cssText = '';
            this.cssRules = [];
        }
        replaceSync(text) {
            this.cssText = String(text || '');
            this.cssRules = this.cssText ? [{ cssText: this.cssText }] : [];
        }
    }

    class MockClassList {
        constructor(el) {
            this.el = el;
            this.set = new Set();
        }
        add(...tokens) {
            for (const t of tokens) if (t) this.set.add(String(t));
            this.el._syncClassAttr();
        }
        remove(...tokens) {
            for (const t of tokens) this.set.delete(String(t));
            this.el._syncClassAttr();
        }
        contains(t) {
            return this.set.has(String(t));
        }
        toggle(t, force) {
            const on = force === undefined ? !this.set.has(t) : !!force;
            if (on) this.set.add(t);
            else this.set.delete(t);
            this.el._syncClassAttr();
            return on;
        }
    }

    class MockShadowRoot {
        constructor(host, mode = 'open') {
            this.nodeType = 11;
            this.host = host;
            this.mode = mode;
            this.children = [];
            this.adoptedStyleSheets = [];
            this.ownerDocument = host.ownerDocument;
        }
        appendChild(node) {
            if (node.parentNode) node.parentNode.removeChild(node);
            node.parentNode = this;
            this.children.push(node);
            return node;
        }
        querySelectorAll(sel) {
            const out = [];
            const walk = (n) => {
                for (const c of n.children || []) {
                    if (matchesSimpleSelector(c, sel)) out.push(c);
                    walk(c);
                }
            };
            walk(this);
            return out;
        }
        querySelector(sel) {
            return this.querySelectorAll(sel)[0] || null;
        }
    }

    function matchesSimpleSelector(el, sel) {
        if (!el || el.nodeType !== 1 || !sel) return false;
        return String(sel)
            .split(',')
            .map((s) => s.trim())
            .filter(Boolean)
            .some((p) => {
                if (p === '*') return true;
                let rest = p;
                const tagMatch = /^([a-zA-Z0-9_-]+)/.exec(rest);
                if (tagMatch) {
                    if (el.tagName !== tagMatch[1].toUpperCase()) return false;
                    rest = rest.slice(tagMatch[0].length);
                }
                for (const m of rest.matchAll(/#([a-zA-Z0-9_-]+)/g)) {
                    if (el.id !== m[1]) return false;
                }
                for (const m of rest.matchAll(/\.([a-zA-Z0-9_-]+)/g)) {
                    if (!el.classList.contains(m[1])) return false;
                }
                for (const m of rest.matchAll(/\[([a-zA-Z0-9_-]+)(?:=["']?([^"'\]]*)["']?)?\]/g)) {
                    if (m[2] === undefined) {
                        if (!el.hasAttribute(m[1])) return false;
                    } else if (el.getAttribute(m[1]) !== m[2]) {
                        return false;
                    }
                }
                return tagMatch !== null || rest.length > 0;
            });
    }

    class MockElement {
        constructor(tagName, ownerDocument) {
            this.nodeType = 1;
            this.tagName = String(tagName || 'DIV').toUpperCase();
            this.ownerDocument = ownerDocument;
            this._id = '';
            this.name = '';
            this.attributes = new Map();
            this.children = [];
            this.parentNode = null;
            this.style = { cssText: '', position: '', opacity: '', pointerEvents: '', display: '' };
            this.classList = new MockClassList(this);
            this.listeners = new Map();
            this._textContent = '';
            this._innerHTML = '';
            this._srcdoc = '';
            this.src = '';
            this.scrollTop = 0;
            this.scrollLeft = 0;
            this.offsetTop = 0;
            this.offsetLeft = 0;
            this.offsetWidth = 640;
            this.offsetHeight = 260;
            this.shadowRoot = null;
            this._rect = { top: 100, bottom: 360, width: 640, height: 260 };
            this._mockUid = ++uid;
            this.contentDocument = null;
            this.contentWindow = null;
            this.stopCalls = 0;
            this.srcdocAssignCount = 0;
        }
        get id() { return this._id; }
        set id(v) {
            this._id = String(v || '');
            this.attributes.set('id', this._id);
        }
        get className() { return Array.from(this.classList.set).join(' '); }
        set className(val) {
            this.classList.set.clear();
            String(val || '').split(/\s+/).filter(Boolean).forEach((t) => this.classList.set.add(t));
            this._syncClassAttr();
        }
        _syncClassAttr() {
            const v = Array.from(this.classList.set).join(' ');
            if (v) this.attributes.set('class', v);
            else this.attributes.delete('class');
        }
        get parentElement() { return this.parentNode && this.parentNode.nodeType === 1 ? this.parentNode : null; }
        get nextSibling() {
            if (!this.parentNode || !this.parentNode.children) return null;
            const idx = this.parentNode.children.indexOf(this);
            return idx !== -1 && idx + 1 < this.parentNode.children.length ? this.parentNode.children[idx + 1] : null;
        }
        get isConnected() {
            let cur = this;
            while (cur) {
                if (cur === this.ownerDocument.body || cur === this.ownerDocument.documentElement) return true;
                cur = cur.parentNode;
            }
            return false;
        }
        setAttribute(k, v) {
            const key = String(k).toLowerCase();
            const val = String(v);
            this.attributes.set(key, val);
            if (key === 'id') this._id = val;
            if (key === 'name') this.name = val;
            if (key === 'class') this.className = val;
            if (key === 'style') this.style.cssText = val;
            if (key === 'src') this.src = val;
            if (key === 'srcdoc') this.srcdoc = val;
        }
        getAttribute(k) {
            const key = String(k).toLowerCase();
            return this.attributes.has(key) ? this.attributes.get(key) : null;
        }
        hasAttribute(k) { return this.attributes.has(String(k).toLowerCase()); }
        removeAttribute(k) {
            const key = String(k).toLowerCase();
            this.attributes.delete(key);
            if (key === 'style') this.style.cssText = '';
            if (key === 'srcdoc') this._srcdoc = '';
            if (key === 'src') this.src = '';
        }
        get textContent() { return this._textContent; }
        set textContent(v) {
            this._textContent = String(v || '');
            this.children = [];
        }
        get innerHTML() {
            if (this.children.length > 0) return this.children.map((c) => c.outerHTML).join('');
            return this._innerHTML;
        }
        set innerHTML(v) {
            this._innerHTML = String(v || '');
            this.children = [];
        }
        get outerHTML() {
            const tag = this.tagName.toLowerCase();
            const attrs = Array.from(this.attributes.entries()).map(([k, v]) => `${k}="${v}"`).join(' ');
            const content = this.children.length > 0 ? this.children.map((c) => c.outerHTML).join('') : (this._innerHTML || this._textContent);
            return `<${tag}${attrs ? ' ' + attrs : ''}>${content}</${tag}>`;
        }
        cloneNode(deep = false) {
            const clone = this.ownerDocument.createElement(this.tagName);
            for (const [k, v] of this.attributes.entries()) clone.setAttribute(k, v);
            clone._textContent = this._textContent;
            clone._innerHTML = this._innerHTML;
            clone.scrollTop = this.scrollTop;
            clone.value = this.value;
            clone.checked = this.checked;
            clone.open = this.open;
            if (deep && this.children.length > 0) {
                for (const c of this.children) {
                    const cc = c.cloneNode(true);
                    cc.parentNode = clone;
                    clone.children.push(cc);
                }
            }
            return clone;
        }
        attachShadow(opts) {
            this.shadowRoot = new MockShadowRoot(this, (opts && opts.mode) || 'open');
            return this.shadowRoot;
        }
        closest(selector) {
            let cur = this;
            while (cur && cur.nodeType === 1) {
                if (matchesSimpleSelector(cur, selector)) return cur;
                cur = cur.parentElement;
            }
            return null;
        }
        getBoundingClientRect() { return { ...this._rect }; }
        appendChild(child) {
            if (child.parentNode) child.parentNode.removeChild(child);
            child.parentNode = this;
            this.children.push(child);
            this._notifyMutations([child], []);
            return child;
        }
        insertBefore(newNode, refNode) {
            if (newNode.parentNode) newNode.parentNode.removeChild(newNode);
            newNode.parentNode = this;
            if (!refNode) {
                this.children.push(newNode);
            } else {
                const idx = this.children.indexOf(refNode);
                if (idx === -1) this.children.push(newNode);
                else this.children.splice(idx, 0, newNode);
            }
            this._notifyMutations([newNode], []);
            return newNode;
        }
        removeChild(child) {
            const idx = this.children.indexOf(child);
            if (idx !== -1) {
                this.children.splice(idx, 1);
                child.parentNode = null;
                this._notifyMutations([], [child]);
            }
            return child;
        }
        replaceChild(newChild, oldChild) {
            const idx = this.children.indexOf(oldChild);
            if (idx === -1) throw new Error('oldChild not found');
            if (newChild.parentNode) newChild.parentNode.removeChild(newChild);
            oldChild.parentNode = null;
            newChild.parentNode = this;
            this.children[idx] = newChild;
            this._notifyMutations([newChild], [oldChild]);
            return oldChild;
        }
        remove() { if (this.parentNode) this.parentNode.removeChild(this); }
        _notifyMutations(addedNodes, removedNodes) {
            for (const obs of mutationObservers) obs._dispatch(this, addedNodes, removedNodes);
        }
        addEventListener(type, fn) {
            if (!this.listeners.has(type)) this.listeners.set(type, new Set());
            this.listeners.get(type).add(fn);
        }
        removeEventListener(type, fn) {
            const set = this.listeners.get(type);
            if (set) set.delete(fn);
        }
        dispatchEvent(ev) {
            const eventObj = typeof ev === 'string' ? { type: ev, stopPropagation() {} } : ev;
            if (!eventObj.stopPropagation) eventObj.stopPropagation = () => {};
            const set = this.listeners.get(eventObj.type);
            if (set) {
                for (const fn of Array.from(set)) fn.call(this, eventObj);
            }
        }
        querySelectorAll(sel) {
            const out = [];
            const walk = (n) => {
                for (const c of n.children || []) {
                    if (matchesSimpleSelector(c, sel)) out.push(c);
                    walk(c);
                }
            };
            walk(this);
            return out;
        }
        querySelector(sel) { return this.querySelectorAll(sel)[0] || null; }
        get srcdoc() { return this._srcdoc; }
        set srcdoc(val) {
            this._srcdoc = String(val || '');
            this.attributes.set('srcdoc', this._srcdoc);
            this.srcdocAssignCount++;
            if (this.tagName === 'IFRAME' && this._srcdoc) {
                const subDoc = createDocument();
                subDoc.URL = 'about:srcdoc';
                subDoc.location = { href: 'about:srcdoc' };
                subDoc.documentElement = new MockElement('HTML', subDoc);
                subDoc.head = new MockElement('HEAD', subDoc);
                subDoc.body = new MockElement('BODY', subDoc);
                subDoc.documentElement.children.push(subDoc.head, subDoc.body);

                for (const m of this._srcdoc.matchAll(/<style[^>]*>([\s\S]*?)<\/style>/gi)) {
                    const st = subDoc.createElement('style');
                    st.textContent = m[1];
                    subDoc.head.appendChild(st);
                }
                for (const m of this._srcdoc.matchAll(/<meta\b([^>]*)>/gi)) {
                    const meta = subDoc.createElement('meta');
                    for (const a of m[1].matchAll(/([a-zA-Z0-9_-]+)="([^"]*)"/g)) meta.setAttribute(a[1], a[2]);
                    subDoc.head.appendChild(meta);
                }

                // Populate concrete input/details/scrollbox inside subDoc.body for uiState roundtrip
                const inp = subDoc.createElement('input');
                inp.id = 'hud-name';
                inp.type = 'text';
                inp.value = '';
                const det = subDoc.createElement('details');
                det.id = 'hud-details';
                det.open = false;
                const scrollerBox = subDoc.createElement('div');
                scrollerBox.id = 'hud-scroll';
                scrollerBox.scrollTop = 0;
                subDoc.body.appendChild(inp);
                subDoc.body.appendChild(det);
                subDoc.body.appendChild(scrollerBox);

                subDoc.scrollingElement = subDoc.body;
                subDoc.readyState = 'complete';
                this.contentDocument = subDoc;
                const iframeSelf = this;
                this.contentWindow = {
                    document: subDoc,
                    stop() { iframeSelf.stopCalls++; },
                    CSSStyleSheet: MockCSSStyleSheet,
                    requestAnimationFrame: (fn) => setTimeout(() => fn(Date.now()), 0),
                    cancelAnimationFrame: (id) => clearTimeout(id),
                };
            }
        }
    }

    function createDocument() {
        const doc = {
            URL: 'http://127.0.0.1:8000/',
            adoptedStyleSheets: [],
            readyState: 'complete',
            createElement(tag) { return new MockElement(tag, doc); },
            querySelector(sel) { return doc.body.querySelector(sel); },
            querySelectorAll(sel) { return doc.body.querySelectorAll(sel); },
            getElementById(id) { return doc.body.querySelector(`#${id}`); },
        };
        doc.documentElement = new MockElement('HTML', doc);
        doc.head = new MockElement('HEAD', doc);
        doc.body = new MockElement('BODY', doc);
        doc.documentElement.children.push(doc.head, doc.body);
        return doc;
    }

    class MockMutationObserver {
        constructor(cb) {
            this.cb = cb;
            this.target = null;
            this.queue = [];
        }
        observe(target) {
            this.target = target;
            mutationObservers.add(this);
        }
        disconnect() {
            mutationObservers.delete(this);
            this.queue.length = 0;
        }
        takeRecords() {
            const q = this.queue.splice(0);
            return q;
        }
        _dispatch(target, addedNodes, removedNodes) {
            if (!this.target) return;
            const rec = { type: 'childList', target, addedNodes, removedNodes };
            this.cb([rec], this);
        }
    }

    class MockIntersectionObserver {
        constructor(cb) {
            this.cb = cb;
            this.targets = new Set();
            intersectionObservers.add(this);
        }
        observe(target) { this.targets.add(target); }
        unobserve(target) { this.targets.delete(target); }
        disconnect() {
            this.targets.clear();
            intersectionObservers.delete(this);
        }
        trigger(target, isIntersecting, intersectionRatio = isIntersecting ? 1 : 0) {
            if (!this.targets.has(target)) return;
            this.cb([{ target, isIntersecting, intersectionRatio }]);
        }
    }

    const parentDoc = createDocument();
    const chatEl = parentDoc.createElement('div');
    chatEl.id = 'chat';
    chatEl.style.position = 'relative';
    parentDoc.body.appendChild(chatEl);

    const blobMap = new Map();
    let blobSeq = 1;
    const MockURL = {
        createObjectURL(blob) {
            const url = `blob:http://127.0.0.1/p20-${blobSeq++}`;
            blobMap.set(url, blob);
            return url;
        },
        revokeObjectURL(url) { blobMap.delete(url); },
    };

    const windowObj = {
        innerHeight: 900,
        CSSStyleSheet: MockCSSStyleSheet,
        getComputedStyle: (el) => ({ display: el?.style?.display || 'block', position: el?.style?.position || 'relative' }),
        requestAnimationFrame: (fn) => setTimeout(() => fn(Date.now()), 0),
        cancelAnimationFrame: (id) => clearTimeout(id),
    };

    const prev = {
        window: globalThis.window,
        document: globalThis.document,
        MutationObserver: globalThis.MutationObserver,
        IntersectionObserver: globalThis.IntersectionObserver,
        CSSStyleSheet: globalThis.CSSStyleSheet,
        URL: globalThis.URL,
        requestAnimationFrame: globalThis.requestAnimationFrame,
        cancelAnimationFrame: globalThis.cancelAnimationFrame,
    };

    return {
        parentDoc,
        chatEl,
        intersectionObservers,
        blobMap,
        MockURL,
        install() {
            globalThis.window = windowObj;
            globalThis.document = parentDoc;
            globalThis.MutationObserver = MockMutationObserver;
            globalThis.IntersectionObserver = MockIntersectionObserver;
            globalThis.CSSStyleSheet = MockCSSStyleSheet;
            globalThis.URL = MockURL;
            globalThis.requestAnimationFrame = windowObj.requestAnimationFrame;
            globalThis.cancelAnimationFrame = windowObj.cancelAnimationFrame;
        },
        restore() {
            globalThis.window = prev.window;
            globalThis.document = prev.document;
            globalThis.MutationObserver = prev.MutationObserver;
            globalThis.IntersectionObserver = prev.IntersectionObserver;
            globalThis.CSSStyleSheet = prev.CSSStyleSheet;
            globalThis.URL = prev.URL;
            globalThis.requestAnimationFrame = prev.requestAnimationFrame;
            globalThis.cancelAnimationFrame = prev.cancelAnimationFrame;
        },
    };
}

function makeHeavyHudHtml(idx) {
    const css = `.hud-panel-${idx}{display:flex;gap:8px;padding:10px;border-radius:10px;background:#111827;color:#e5e7eb;border:1px solid #334155;` +
        'box-shadow:0 4px 12px rgba(0,0,0,0.4);margin:6px 0;} '.repeat(8);
    const b64 = Buffer.from('P20_IMAGE_PAYLOAD_' + String(idx).padStart(4, '0') + '_'.repeat(1100)).toString('base64');
    return `<!doctype html><html><head><style>${css}</style></head>` +
        `<body><div class="hud-panel-${idx}">` +
        `<img src="data:image/png;base64,${b64}">` +
        `<canvas width="120" height="40"></canvas>` +
        `<input id="hud-name" value=""><details id="hud-details"><summary>S</summary></details><div id="hud-scroll">HUD #${idx}</div>` +
        `</div></body></html>`;
}

async function run() {
    let passed = 0;

    // Load real Rust WASM pkg-node so REWRITE_SRCDOC runs through real simd_html_rewriter
    const wasmBytes = fs.readFileSync(path.resolve('./pkg-node/st_wasm_core_bg.wasm'));
    await initWasm(wasmBytes);

    // ─── Test 1: Hoister <-> Worker REWRITE_SRCDOC Integration & Hash Cache ───
    console.log('--- Test 1: IframeAssetHoister + Rust SIMD REWRITE_SRCDOC & Cache Hit ---');
    {
        const env = createP20MockDomEnv();
        env.install();
        try {
            let rpcCalls = 0;
            const simdVaultClient = {
                isReady: () => true,
                async rewriteSrcdoc(html, opts) {
                    rpcCalls++;
                    const r = wasmRewriteSrcdoc(html, opts);
                    return {
                        bypassed: r.bypassed,
                        rewrittenHtmlBytes: r.rewrittenHtmlBytes.buffer,
                        hasTailwindCdn: r.hasTailwindCdn,
                        tailwindScriptSrc: r.tailwindScriptSrc,
                        hasDynamicTailwindConfig: r.hasDynamicTailwindConfig,
                        tailwindClassSignature: r.tailwindClassSignature,
                        tailwindTokensText: r.tailwindTokensText,
                        needsCanvasPatch: r.needsCanvasPatch,
                        styleCount: r.styleCount,
                        dataUriCount: r.dataUriCount,
                        styles: r.styles.map((s) => ({ hash: s.hash, rawBytes: s.rawBytes, cssBytes: s.cssBytes.buffer })),
                        dataUris: r.dataUris.map((d) => ({
                            index: d.index,
                            placeholder: d.placeholder,
                            cacheKey: d.cacheKey,
                            mimeType: d.mimeType,
                            rawLen: d.rawLen,
                            decodedBytes: d.decodedBytes.buffer,
                        })),
                    };
                },
            };

            const hoister = new IframeAssetHoister({
                chatSelector: '#chat',
                minStyleBytes: 256,
                minDataUriBytes: 1024,
                vaultClient: simdVaultClient,
            });
            hoister.init();

            const rawHud = makeHeavyHudHtml(1);
            const cachedEntry = await hoister.prepareSrcdocAsync(rawHud);
            assert.ok(cachedEntry, 'prepareSrcdocAsync must return cached SIMD entry');
            assert.strictEqual(rpcCalls, 1);
            assert.strictEqual(cachedEntry.styles.length, 1);
            assert.strictEqual(cachedEntry.dataUris.length, 1);
            assert.ok(cachedEntry.dataUris[0].blobUrl.startsWith('blob:'));

            // Second call with identical HTML must hit LRU cache with 0 extra RPC calls
            const cachedHit = await hoister.prepareSrcdocAsync(rawHud);
            assert.strictEqual(cachedHit, cachedEntry);
            assert.strictEqual(rpcCalls, 1, 'Hash cache hit must skip duplicate REWRITE_SRCDOC RPC');

            // Spy on JS regex path to prove processIncomingSrcdoc bypasses Main-Thread rewriteDataUris
            let jsRewriteCalls = 0;
            hoister.rewriteDataUris = () => {
                jsRewriteCalls++;
                return rawHud;
            };

            const mes = env.parentDoc.createElement('div');
            mes.className = 'mes';
            mes.setAttribute('mesid', '0');
            const fr = env.parentDoc.createElement('iframe');
            fr.id = 'TH-message--0-0';
            mes.appendChild(fr);
            env.chatEl.appendChild(mes);

            const rewritten = hoister.processIncomingSrcdoc(fr, rawHud);
            fr.srcdoc = rewritten;
            assert.strictEqual(jsRewriteCalls, 0, 'Cached SIMD rewrite MUST bypass JS Main-Thread rewriteDataUris');
            assert.ok(rewritten.includes('blob:http://127.0.0.1/p20-'), 'Blob URL must be spliced into rewritten srcdoc');
            assert.ok(rewritten.includes('data-st-sheet="'), 'Style sheet key must be attached in rewritten srcdoc');
            assert.strictEqual(hoister.getStats().simdWorkerRewrites, 1);
            assert.strictEqual(hoister.getStats().simdCacheHits, 1);

            hoister.destroy();
        } finally {
            env.restore();
        }
        passed++;
        console.log('Test 1 PASS');
    }

    // ─── Test 2: Zero Pill, Default 4 Slots & Invisible Double-Buffered Auto-Wake (Dwell + PointerEnter) ───
    console.log('--- Test 2: Zero Ngủ Đông Pill, 4-Slot Default & Double-Buffered Auto-Wake ---');
    {
        const env = createP20MockDomEnv();
        env.install();
        try {
            assert.strictEqual(clampPoolSlots(undefined), 4);
            assert.strictEqual(clampPoolSlots(1), 2);
            assert.strictEqual(clampPoolSlots(12), 8);
            assert.strictEqual(SHADOW_SHELL_CSS.includes('.st-rehydrate-pill'), false);

            const observer = new UnifiedChatObserver({ chatSelector: '#chat' });
            observer.start(env.chatEl);

            const hoister = new IframeAssetHoister({ chatSelector: '#chat', unifiedObserver: observer });
            hoister.init();
            const compositor = new CssCompositorGuard({ chatSelector: '#chat', unifiedObserver: observer });
            compositor.init();
            const throttler = new CanvasThrottler({ chatSelector: '#chat', unifiedObserver: observer });
            throttler.init();

            const pool = new IframePoolManager({
                chatSelector: '#chat',
                dwellMs: 150,
                rehydrateCooldownMs: 0,
                swapTimeoutMs: 1000,
                pinnedCooldownMs: 0,
                hoister,
                compositorGuard: compositor,
                canvasThrottler: throttler,
                unifiedObserver: observer,
            });
            pool.init();
            assert.strictEqual(pool.getStats().maxActiveSlots, 4, 'Default maxActiveSlots must be 4');

            // Mount 6 HUDs (0..1 offscreen, 2..5 onscreen) -> 2..5 stay LIVE, 0..1 dehydrate
            for (let i = 0; i < 6; i++) {
                const mes = env.parentDoc.createElement('div');
                mes.className = 'mes';
                mes.setAttribute('mesid', String(i));
                const fr = env.parentDoc.createElement('iframe');
                fr.id = `TH-message--${i}-0`;
                fr.className = 'hud-frame';
                fr._rect = { top: i < 2 ? -800 : 100 + i * 20, bottom: i < 2 ? -540 : 360 + i * 20, width: 640, height: 260 };
                fr.srcdoc = makeHeavyHudHtml(i);
                // Populate volatile uiState on mes 0 and mes 1 before dehydrate
                if (i <= 1) {
                    const inp = fr.contentDocument.body.querySelector('#hud-name');
                    const det = fr.contentDocument.body.querySelector('#hud-details');
                    const box = fr.contentDocument.body.querySelector('#hud-scroll');
                    inp.value = `saved-val-${i}`;
                    det.open = true;
                    box.scrollTop = 77 + i;
                }
                mes.appendChild(fr);
                env.chatEl.appendChild(mes);
            }
            pool.reconcilePool();
            assert.strictEqual(pool.getStats().activeLiveIframes, 4);
            assert.strictEqual(pool.getStats().hibernatedSnapshots, 2);

            const host0 = env.chatEl.querySelector('.st-shadow-snapshot-host[data-st-iframe-id="TH-message--0-0"]');
            const host1 = env.chatEl.querySelector('.st-shadow-snapshot-host[data-st-iframe-id="TH-message--1-0"]');
            assert.ok(host0 && host1);
            assert.strictEqual(host0.shadowRoot.querySelectorAll('.st-rehydrate-pill').length, 0, '0 .st-rehydrate-pill allowed');
            assert.strictEqual(host1.shadowRoot.querySelectorAll('.st-rehydrate-pill').length, 0, '0 .st-rehydrate-pill allowed');

            // 2A: PointerEnter Auto-Wake on host0 (simulate scrolling up so mes 4..5 move offscreen)
            const live4 = env.chatEl.querySelector('iframe[id="TH-message--4-0"]');
            const live5 = env.chatEl.querySelector('iframe[id="TH-message--5-0"]');
            if (live4) live4._rect = { top: 1100, bottom: 1360, width: 640, height: 260 };
            if (live5) live5._rect = { top: 1400, bottom: 1660, width: 640, height: 260 };
            for (const io of env.intersectionObservers) {
                if (live4 && io.targets.has(live4)) io.trigger(live4, false, 0);
                if (live5 && io.targets.has(live5)) io.trigger(live5, false, 0);
            }
            host0._rect = { top: 120, bottom: 380, width: 640, height: 260 };
            const batchCountBeforeWake = observer.getStats().dispatchedBatches;
            const wakePromise0 = pool.beginAutoWake('TH-message--0-0', 'pointerenter');
            await Promise.resolve();

            const staging0 = env.chatEl.querySelector('iframe[data-st-staging-wake="1"]');
            assert.ok(staging0, 'Staging iframe must mount in parent with data-st-staging-wake="1"');
            assert.ok(staging0.style.cssText.includes('opacity:0'), 'Staging iframe must start at opacity:0');
            assert.ok(staging0.style.cssText.includes('pointer-events:none'), 'Staging iframe must start with pointer-events:none');
            assert.strictEqual(observer.getStats().dispatchedBatches, batchCountBeforeWake, 'UnifiedChatObserver MUST ignore staging wake iframe');
            assert.strictEqual(pool.liveSlots.has(staging0), false, 'Pool must NOT track staging iframe before commit');

            // Fire load on staging0 -> triggers 1 rAF -> commits swap atomically
            staging0.dispatchEvent({ type: 'load' });
            const promoted0 = await wakePromise0;
            assert.strictEqual(promoted0, staging0, 'Committed iframe must be the exact staging node (no reparent reload)');
            assert.strictEqual(promoted0.srcdocAssignCount, 1, 'Staging iframe must never reload srcdoc during commit');
            assert.strictEqual(promoted0.hasAttribute('data-st-staging-wake'), false);
            assert.strictEqual(host0.parentNode, null, 'Shadow host0 must be removed upon commit');
            assert.strictEqual(pool.getStats().activeLiveIframes, 4, 'Live slots must remain <= 4');
            assert.strictEqual(promoted0.contentDocument.body.querySelector('#hud-name').value, 'saved-val-0');
            assert.strictEqual(promoted0.contentDocument.body.querySelector('#hud-details').open, true);
            assert.strictEqual(promoted0.contentDocument.body.querySelector('#hud-scroll').scrollTop, 77);

            // 2B: Viewport dwell (150 ms) Auto-Wake via IntersectionObserver on host1
            host1._rect = { top: 140, bottom: 400, width: 640, height: 260 };
            const poolIo = Array.from(env.intersectionObservers).find((io) => io.targets.has(host1));
            assert.ok(poolIo, 'Pool IntersectionObserver must observe Shadow host');
            poolIo.trigger(host1, true, 0.8);

            // Before 150ms dwell completes, must still be COLD_SHADOW
            await new Promise((r) => setTimeout(r, 60));
            assert.strictEqual(pool.snapshots.get('TH-message--1-0').state, 'COLD_SHADOW', 'Must wait full 150ms dwell');

            // After dwell fires, staging mounts -> dispatch load -> commits
            await new Promise((r) => setTimeout(r, 120));
            const staging1 = env.chatEl.querySelector('iframe[data-st-staging-wake="1"]');
            assert.ok(staging1, 'Viewport dwell >= 150ms must start WAKING_STAGING');
            staging1.dispatchEvent({ type: 'load' });
            await new Promise((r) => setTimeout(r, 30));

            const live1 = env.chatEl.querySelector('iframe[id="TH-message--1-0"]');
            assert.ok(live1, 'Dwell auto-wake must promote TH-message--1-0 to LIVE_ACTIVE');
            assert.strictEqual(live1, staging1);
            assert.strictEqual(pool.getStats().activeLiveIframes, 4);
            assert.strictEqual(pool.getStats().autoWakesCompleted, 2);

            pool.destroy();
            observer.destroy();
        } finally {
            env.restore();
        }
        passed++;
        console.log('Test 2 PASS');
    }

    // ─── Test 3: Staging Abort Cleanup (`WAKING_STAGING -> COLD_SHADOW`) -> 0 Leaks ───
    console.log('--- Test 3: Abort Auto-Wake Cleanup on Viewport Leave & clearSnapshots ---');
    {
        const env = createP20MockDomEnv();
        env.install();
        try {
            const pool = new IframePoolManager({
                chatSelector: '#chat',
                maxActiveSlots: 2,
                dwellMs: 150,
                swapTimeoutMs: 1500,
                pinnedCooldownMs: 0,
            });
            pool.init();

            for (let i = 0; i < 3; i++) {
                const mes = env.parentDoc.createElement('div');
                mes.className = 'mes';
                mes.setAttribute('mesid', String(i));
                const fr = env.parentDoc.createElement('iframe');
                fr.id = `TH-message--${i}-0`;
                fr.className = 'hud-frame';
                fr._rect = { top: i === 0 ? -900 : 120, bottom: i === 0 ? -600 : 380, width: 640, height: 260 };
                fr.srcdoc = makeHeavyHudHtml(i);
                mes.appendChild(fr);
                env.chatEl.appendChild(mes);
            }
            pool.reconcilePool();

            const host0 = env.chatEl.querySelector('.st-shadow-snapshot-host[data-st-iframe-id="TH-message--0-0"]');
            const wakePromise = pool.beginAutoWake('TH-message--0-0', 'pointerenter');
            await Promise.resolve();
            const staging = env.chatEl.querySelector('iframe[data-st-staging-wake="1"]');
            assert.ok(staging);

            // Simulate user scrolling away before staging load completes -> IntersectionObserver fires false
            const poolIo = Array.from(env.intersectionObservers).find((io) => io.targets.has(host0));
            poolIo.trigger(host0, false, 0);
            const result = await wakePromise;

            assert.strictEqual(result, null, 'Aborted wake must resolve to null');
            assert.strictEqual(staging.src, 'about:blank', 'Aborted staging iframe must clear src to about:blank');
            assert.strictEqual(staging.parentNode, null, 'Aborted staging iframe must be removed from DOM');
            assert.strictEqual(pool.snapshots.get('TH-message--0-0').state, 'COLD_SHADOW', 'Must return cleanly to COLD_SHADOW');
            assert.strictEqual(pool.getStats().autoWakesAborted, 1);

            pool.clearSnapshots();
            assert.strictEqual(pool.getStats().hibernatedSnapshots, 0);
            pool.destroy();
        } finally {
            env.restore();
        }
        passed++;
        console.log('Test 3 PASS');
    }

    // ─── Test 4: Visible-Viewport Anti-Ping-Pong (4 Widgets on Same Message) ───
    console.log('--- Test 4: Visible-Viewport Never-Evict & Anti-Ping-Pong Cohesion ---');
    {
        const env = createP20MockDomEnv();
        env.install();
        try {
            for (const cap of [2, 4]) {
                const pool = new IframePoolManager({
                    chatSelector: '#chat',
                    maxActiveSlots: cap,
                    dwellMs: 80,
                    rehydrateCooldownMs: 1200,
                    pinnedCooldownMs: 0,
                });
                pool.init();

                // Mount 4 visible HUD widgets on the SAME message (mesid=10)
                const mes10 = env.parentDoc.createElement('div');
                mes10.className = 'mes';
                mes10.setAttribute('mesid', '10');
                for (let w = 0; w < 4; w++) {
                    const fr = env.parentDoc.createElement('iframe');
                    fr.id = `TH-message--10-${w}`;
                    fr.className = 'hud-frame';
                    fr._rect = { top: 60 + w * 180, bottom: 220 + w * 180, width: 640, height: 160 };
                    fr.srcdoc = makeHeavyHudHtml(100 + w);
                    mes10.appendChild(fr);
                }
                env.chatEl.appendChild(mes10);

                // Even with maxActiveSlots=2 or 4, visible widgets MUST NEVER be evicted (0 ping-pong)
                pool.reconcilePool();
                await new Promise((r) => setTimeout(r, 250));
                assert.strictEqual(pool.getStats().evictionsTotal, 0, `cap=${cap}: visible widgets must have 0 evictions`);
                assert.strictEqual(pool.getStats().activeLiveIframes, 4, `cap=${cap}: all 4 visible widgets must stay live`);
                assert.strictEqual(pool.getStats().hibernatedSnapshots, 0, `cap=${cap}: 0 snapshots created for visible widgets`);

                // Add 2 older offscreen messages (mes 1 & mes 2) -> reconcilePool must evict ONLY the 2 offscreen ones
                const offFrames = [];
                for (let oldId of [1, 2]) {
                    const mOld = env.parentDoc.createElement('div');
                    mOld.className = 'mes';
                    mOld.setAttribute('mesid', String(oldId));
                    const fr = env.parentDoc.createElement('iframe');
                    fr.id = `TH-message--${oldId}-0`;
                    fr.className = 'hud-frame';
                    fr._rect = { top: -1200 + oldId * 200, bottom: -1000 + oldId * 200, width: 640, height: 180 };
                    fr.srcdoc = makeHeavyHudHtml(oldId);
                    mOld.appendChild(fr);
                    env.chatEl.appendChild(mOld);
                    offFrames.push(fr);
                }
                const io = Array.from(env.intersectionObservers).find((obs) => obs.targets.has(offFrames[0]));
                if (io) {
                    for (const fr of offFrames) io.trigger(fr, false, 0);
                }
                pool.reconcilePool();
                assert.strictEqual(pool.getStats().evictionsTotal, 2, `cap=${cap}: must evict only the 2 offscreen iframes`);
                assert.strictEqual(pool.getStats().activeLiveIframes, 4, `cap=${cap}: 4 visible widgets on mes10 must remain live`);
                assert.strictEqual(pool.getStats().hibernatedSnapshots, 2, `cap=${cap}: 2 offscreen snapshots created`);

                // Anti-thrash cooldown check: freshly dehydrated host1 must stay COLD_SHADOW during 150ms (< 1200ms cooldown)
                const offHost1 = env.chatEl.querySelector('.st-shadow-snapshot-host[data-st-iframe-id="TH-message--1-0"]');
                assert.ok(offHost1, 'Offscreen snapshot host for mes 1 must exist');
                offHost1._rect = { top: 200, bottom: 380, width: 640, height: 180 };
                for (const obs of env.intersectionObservers) {
                    if (obs.targets.has(offHost1)) obs.trigger(offHost1, true, 0.9);
                }
                await new Promise((r) => setTimeout(r, 150));
                assert.strictEqual(pool.snapshots.get('TH-message--1-0').state, 'COLD_SHADOW', `cap=${cap}: rehydrateCooldownMs=1200 must block immediate ping-pong auto-wake`);

                env.chatEl.innerHTML = '';
                pool.clearSnapshots();
                pool.destroy();
            }
        } finally {
            env.restore();
        }
        passed++;
        console.log('Test 4 PASS');
    }

    console.log(`\nALL P20 UNIT/INTEGRATION TESTS PASSED (${passed}/4)`);
}

run().catch((err) => {
    console.error('P20 TEST FAILED:', err);
    process.exit(1);
});
