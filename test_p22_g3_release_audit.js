/**
 * Phase P22 Gate G3 Release Audit (`test_p22_g3_release_audit.js`)
 *
 * Verifies:
 *   1. Version 4.0.1 consistency (`manifest.json`, `server-plugin/package.json`),
 *      deleted `iframe-lazy-mounter.js`, clean `D:\ST\SillyTavern` core, and
 *      unpatched `window.requestAnimationFrame` (`parentWindowRafPatched === false`).
 *   2. Settings Drawer v4.0.1 UI & runtime telemetry across Gear 1 (404 fallback)
 *      and Gear 2 (200 Read-Only native plugin), including `0.00 MB (0 B)` ROM,
 *      `0 Main-Thread WASM`, `UnifiedChatObserver` skipped text-stream mutations,
 *      `autoWakes` & `0 badge` in Pool telemetry, `Iframe-Only rAF`, `lz4` default
 *      codec, `0` `.st-rehydrate-pill` nodes, and `getStats().version === '4.0.1'`.
 *   3. `WorldbookFastScanner.prefilterLoadedEntries` updates `#st-rust-stat-worldbook`
 *      with real `preFilterSkippedEntries > 0`, and `VaultClient` enforces default
 *      Zero-ROM invariants (`storageBackend === 'memory'`, `romBytesUsed === 0`,
 *      `codecPreference === 'lz4'`, `arenaMaxBytes <= 32 MiB`).
 */

import assert from 'node:assert';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

import { VaultClient } from './vault-client.js';
import { createVaultWorkerRuntime } from './vault-worker.js';
import { CanvasThrottler } from './canvas-throttler.js';
import {
    initExtension,
    worldbookFastScanner as singletonScanner,
} from './index.js';

function createWorkerBridge(runtime) {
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

function createDrawerMockDom() {
    const observers = new Set();
    const elementsById = new Map();

    class MockCSSStyleSheet {
        constructor() { this.cssText = ''; this.cssRules = []; }
        replaceSync(t) { this.cssText = String(t || ''); this.cssRules = this.cssText ? [{ cssText: this.cssText }] : []; }
    }
    class MockClassList {
        constructor(el) { this.el = el; this.set = new Set(); }
        add(...t) { t.forEach((x) => x && this.set.add(x)); this.el._syncClass(); }
        remove(...t) { t.forEach((x) => this.set.delete(x)); this.el._syncClass(); }
        contains(t) { return this.set.has(t); }
        toggle(t, f) {
            const on = f === undefined ? !this.set.has(t) : !!f;
            if (on) this.set.add(t);
            else this.set.delete(t);
            this.el._syncClass();
            return on;
        }
    }
    function matchesSel(el, sel) {
        if (!el || el.nodeType !== 1 || !sel) return false;
        return String(sel).split(',').map((s) => s.trim()).filter(Boolean).some((p) => {
            if (p === '*') return true;
            let rest = p;
            const tm = /^([a-zA-Z0-9_-]+)/.exec(rest);
            if (tm) {
                if (el.tagName !== tm[1].toUpperCase()) return false;
                rest = rest.slice(tm[0].length);
            }
            for (const m of rest.matchAll(/#([a-zA-Z0-9_-]+)/g)) if (el.id !== m[1]) return false;
            for (const m of rest.matchAll(/\.([a-zA-Z0-9_-]+)/g)) if (!el.classList.contains(m[1])) return false;
            for (const m of rest.matchAll(/\[([a-zA-Z0-9_-]+)(?:=["']?([^"'\]]*)["']?)?\]/g)) {
                if (m[2] === undefined) { if (!el.hasAttribute(m[1])) return false; }
                else if (el.getAttribute(m[1]) !== m[2]) return false;
            }
            return tm !== null || rest.length > 0;
        });
    }
    class MockElement {
        constructor(tag, doc) {
            this.nodeType = 1;
            this.tagName = String(tag || 'DIV').toUpperCase();
            this.ownerDocument = doc;
            this.attributes = new Map();
            this.children = [];
            this.parentNode = null;
            this.style = { cssText: '', display: '' };
            this.classList = new MockClassList(this);
            this.listeners = new Map();
            this._id = '';
            this._innerHTML = '';
            this._textContent = '';
            this._srcdoc = '';
            this.value = '';
            this.checked = false;
            this._rect = { top: 0, bottom: 260, width: 520, height: 260 };
        }
        get id() { return this._id; }
        set id(v) {
            if (this._id && elementsById.get(this._id) === this) elementsById.delete(this._id);
            this._id = String(v || '');
            this.attributes.set('id', this._id);
            if (this._id) elementsById.set(this._id, this);
        }
        get className() { return Array.from(this.classList.set).join(' '); }
        set className(v) {
            this.classList.set.clear();
            String(v || '').split(/\s+/).filter(Boolean).forEach((t) => this.classList.set.add(t));
            this._syncClass();
        }
        _syncClass() {
            const v = this.className;
            if (v) this.attributes.set('class', v);
            else this.attributes.delete('class');
        }
        get parentElement() { return this.parentNode && this.parentNode.nodeType === 1 ? this.parentNode : null; }
        get isConnected() { let c = this; while (c) { if (c === this.ownerDocument.body) return true; c = c.parentNode; } return false; }
        setAttribute(k, v) {
            const lk = String(k).toLowerCase();
            const sv = String(v);
            this.attributes.set(lk, sv);
            if (lk === 'id') this.id = sv;
            if (lk === 'class') this.className = sv;
            if (lk === 'value') this.value = sv;
            if (lk === 'srcdoc') this.srcdoc = sv;
        }
        getAttribute(k) { const lk = String(k).toLowerCase(); return this.attributes.has(lk) ? this.attributes.get(lk) : null; }
        hasAttribute(k) { return this.attributes.has(String(k).toLowerCase()); }
        removeAttribute(k) { const lk = String(k).toLowerCase(); this.attributes.delete(lk); }
        get textContent() { return this._textContent; }
        set textContent(v) { this._textContent = String(v ?? ''); this.children = []; }
        get innerHTML() { return this.children.length > 0 ? this.children.map((c) => c.outerHTML).join('') : this._innerHTML; }
        set innerHTML(v) {
            this._innerHTML = String(v ?? '');
            this.children = [];
            this._parseSimpleHtml(this._innerHTML);
        }
        _parseSimpleHtml(html) {
            const tagRe = /<(div|span|b|input|button|label|small|select|option)\b([^>]*)>/gi;
            let m;
            let lastSelect = null;
            while ((m = tagRe.exec(html)) !== null) {
                const tag = m[1].toLowerCase();
                const el = this.ownerDocument.createElement(tag);
                for (const a of m[2].matchAll(/([a-zA-Z0-9_-]+)(?:="([^"]*)")?/g)) {
                    if (a[1] === 'checked') el.checked = true;
                    else if (a[1] === 'selected') el.selected = true;
                    else if (a[2] !== undefined) el.setAttribute(a[1], a[2]);
                }
                if (tag === 'select') {
                    lastSelect = el;
                } else if (tag === 'option' && lastSelect) {
                    if (el.selected && !lastSelect.value) lastSelect.value = el.value;
                    el.parentNode = lastSelect;
                    lastSelect.children.push(el);
                    continue;
                }
                el.parentNode = this;
                this.children.push(el);
            }
        }
        get outerHTML() {
            const tag = this.tagName.toLowerCase();
            const attrs = Array.from(this.attributes.entries()).map(([k, v]) => `${k}="${v}"`).join(' ');
            return `<${tag}${attrs ? ' ' + attrs : ''}>${this.innerHTML || this._textContent}</${tag}>`;
        }
        closest(sel) { let c = this; while (c && c.nodeType === 1) { if (matchesSel(c, sel)) return c; c = c.parentElement; } return null; }
        getBoundingClientRect() { return { ...this._rect }; }
        appendChild(ch) { if (ch.parentNode) ch.parentNode.removeChild(ch); ch.parentNode = this; this.children.push(ch); this._notify([ch], []); return ch; }
        prepend(ch) { return this.insertBefore(ch, this.children[0] || null); }
        insertBefore(n, r) { if (n.parentNode) n.parentNode.removeChild(n); n.parentNode = this; const idx = r ? this.children.indexOf(r) : -1; if (idx === -1) this.children.push(n); else this.children.splice(idx, 0, n); this._notify([n], []); return n; }
        removeChild(ch) { const i = this.children.indexOf(ch); if (i !== -1) { this.children.splice(i, 1); ch.parentNode = null; this._notify([], [ch]); } return ch; }
        replaceChild(n, o) { const i = this.children.indexOf(o); if (i !== -1) { o.parentNode = null; n.parentNode = this; this.children[i] = n; this._notify([n], [o]); } return o; }
        remove() { if (this.parentNode) this.parentNode.removeChild(this); }
        _notify(add, rem) { for (const obs of observers) obs._dispatch(this, add, rem); }
        addEventListener(t, fn) { if (!this.listeners.has(t)) this.listeners.set(t, new Set()); this.listeners.get(t).add(fn); }
        removeEventListener(t, fn) { const s = this.listeners.get(t); if (s) s.delete(fn); }
        dispatchEvent(ev) {
            const e = typeof ev === 'string' ? { type: ev, stopPropagation() {} } : ev;
            if (!e.stopPropagation) e.stopPropagation = () => {};
            e.target = this;
            const s = this.listeners.get(e.type);
            if (s) for (const fn of Array.from(s)) fn.call(this, e);
        }
        click() { this.dispatchEvent({ type: 'click', target: this, stopPropagation() {} }); }
        _qsa(sel) {
            const out = [];
            const walk = (n) => {
                for (const c of n.children || []) {
                    if (matchesSel(c, sel)) out.push(c);
                    walk(c);
                }
            };
            walk(this);
            return out;
        }
        querySelectorAll(sel) { return this._qsa(sel); }
        querySelector(sel) { return this._qsa(sel)[0] || null; }
    }

    const doc = {
        nodeType: 9,
        adoptedStyleSheets: [],
        readyState: 'complete',
        createElement: (t) => new MockElement(t, doc),
        getElementById: (id) => elementsById.get(id) || null,
        querySelector: (s) => (doc.documentElement ? doc.documentElement.querySelector(s) : null),
        querySelectorAll: (s) => (doc.documentElement ? doc.documentElement.querySelectorAll(s) : []),
        addEventListener() {},
    };
    doc.documentElement = new MockElement('HTML', doc);
    doc.head = new MockElement('HEAD', doc);
    doc.body = new MockElement('BODY', doc);
    doc.documentElement.children.push(doc.head, doc.body);
    doc.scrollingElement = doc.body;

    const chat = doc.createElement('div'); chat.id = 'chat'; chat.clientHeight = 900; chat.scrollHeight = 900;
    const extSettings = doc.createElement('div'); extSettings.id = 'extensions_settings';
    doc.body.appendChild(chat);
    doc.body.appendChild(extSettings);

    class MockMutationObserver {
        constructor(cb) { this.cb = cb; this.target = null; this.subtree = false; }
        observe(t, o = {}) { this.target = t; this.subtree = !!o.subtree; observers.add(this); }
        disconnect() { observers.delete(this); }
        _dispatch(p, add, rem) {
            if (!this.target) return;
            let cur = p;
            let ok = false;
            while (cur) { if (cur === this.target) { ok = true; break; } if (!this.subtree) break; cur = cur.parentNode; }
            if (ok) this.cb([{ type: 'childList', target: p, addedNodes: add, removedNodes: rem }]);
        }
    }
    class MockIntersectionObserver {
        observe() {}
        unobserve() {}
        disconnect() {}
    }

    return { doc, chat, MockCSSStyleSheet, MockMutationObserver, MockIntersectionObserver };
}

async function runTests() {
    let passed = 0;

    // ─── Test 1: Version 4.0.1, Core Hygiene & Unpatched window.rAF ───
    console.log('--- Test 1: Version 4.0.1, Core Hygiene & Native window.rAF Guard ---');
    {
        const manifest = JSON.parse(fs.readFileSync(path.resolve('./manifest.json'), 'utf8'));
        const pluginPkg = JSON.parse(fs.readFileSync(path.resolve('./server-plugin/package.json'), 'utf8'));
        assert.strictEqual(manifest.version, '4.0.1');
        assert.ok(manifest.display_name.includes('v4'), 'manifest display_name must reflect v4');
        assert.strictEqual(pluginPkg.version, '4.0.1');
        assert.strictEqual(fs.existsSync(path.resolve('./iframe-lazy-mounter.js')), false, 'iframe-lazy-mounter.js must stay removed');

        const stStatus = execFileSync('git', ['-C', 'D:/ST/SillyTavern', 'status', '--short'], { encoding: 'utf8' }).trim();
        assert.strictEqual(stStatus, '', `D:\\ST\\SillyTavern core must stay clean, found: ${stStatus}`);

        const throttler = new CanvasThrottler();
        assert.strictEqual(throttler.getStats().parentWindowRafPatched, false, 'CanvasThrottler must never patch window.rAF');
        passed++;
        console.log('Test 1 PASS');
    }

    // ─── Test 2: Settings Drawer v4.0.1 Dual-Gear Badge & Runtime Telemetry ───
    console.log('--- Test 2: Settings Drawer v4.0.1 Dual-Gear Badge & Telemetry Fields ---');
    const prevDoc = globalThis.document;
    const prevWin = globalThis.window;
    const prevCss = globalThis.CSSStyleSheet;
    const prevMut = globalThis.MutationObserver;
    const prevInt = globalThis.IntersectionObserver;
    const prevRaf = globalThis.requestAnimationFrame;

    try {
        const env = createDrawerMockDom();
        const nativeRaf = function nativeMockRaf(cb) { return setTimeout(() => cb(Date.now()), 0); };
        let serverOnline = false;

        globalThis.document = env.doc;
        globalThis.CSSStyleSheet = env.MockCSSStyleSheet;
        globalThis.MutationObserver = env.MockMutationObserver;
        globalThis.IntersectionObserver = env.MockIntersectionObserver;
        globalThis.requestAnimationFrame = nativeRaf;

        globalThis.window = {
            innerHeight: 900,
            requestAnimationFrame: nativeRaf,
            fetch: async (url) => {
                if (String(url).includes('/api/plugins/st-rust-accelerator/status')) {
                    if (!serverOnline) return new Response('{}', { status: 404 });
                    return new Response(JSON.stringify({
                        status: 'ok',
                        protocolVersion: 2,
                        gear: 2,
                        rust_ready: true,
                        version: '4.0.0',
                        uptime: 12.5,
                        readOnlyFastEndpoints: true,
                        capabilities: { charactersAllFast: true, chatTailFast: true },
                    }), { status: 200, headers: { 'Content-Type': 'application/json' } });
                }
                return new Response('[]', { status: 200 });
            },
            addEventListener() {},
            removeEventListener() {},
            SillyTavern: {
                getContext: () => ({
                    chat: [],
                    characters: [],
                    extensionSettings: {},
                    eventTypes: {},
                }),
            },
        };

        await initExtension();
        await new Promise((r) => setTimeout(r, 40));
        assert.strictEqual(globalThis.window.requestAnimationFrame, nativeRaf, 'window.requestAnimationFrame must remain untouched');

        const api = globalThis.window.__ST_RUST_ACCELERATOR;
        assert.strictEqual(api.getStats().version, '4.0.1');
        assert.strictEqual(api.getStats().mainThreadWasmLoaded, false);

        const badge = env.doc.getElementById('st-rust-server-badge');
        const desc = env.doc.getElementById('st-rust-server-desc');
        assert.ok(badge.textContent.includes('🟢 Gear 1: Pure WASM SIMD (Zero-ROM)'), `Unexpected Gear 1 badge: ${badge.textContent}`);
        assert.ok(desc.textContent.includes('0.00 MB ROM'), `Gear 1 desc must report 0.00 MB ROM: ${desc.textContent}`);

        // Simulate text-stream mutation skipped by UnifiedChatObserver
        const pNode = env.doc.createElement('p');
        env.chat._notify([pNode], []);
        await new Promise((r) => setTimeout(r, 25));

        // Switch server plugin online -> click "Kiểm Tra Runtime" -> verify Gear 2 badge
        serverOnline = true;
        env.doc.getElementById('st-rust-btn-check-server').click();
        await new Promise((r) => setTimeout(r, 40));

        assert.strictEqual(badge.textContent, '🟢 Gear 2: Turbo Rust Native (Read-Only) + WASM SIMD');
        assert.ok(desc.textContent.includes('Read-Only rayon+mmap') && desc.textContent.includes('0.00 MB ROM'));

        const romText = env.doc.getElementById('st-rust-stat-rom').textContent;
        const obsText = env.doc.getElementById('st-rust-stat-observer').textContent;
        const poolText = env.doc.getElementById('st-rust-stat-hoister-pool').textContent;
        const canvasText = env.doc.getElementById('st-rust-stat-canvas-mode').textContent;
        const codecSelect = env.doc.getElementById('st-rust-codec-select');

        assert.ok(romText.includes('0.00 MB (0 B)'), `Expected 0.00 MB ROM, got "${romText}"`);
        assert.ok(obsText.includes('subs') && obsText.includes('text-stream skipped'), `Unexpected observer stat: "${obsText}"`);
        assert.ok(poolText.includes('autoWakes') && poolText.includes('0 badge'), `Unexpected pool stat: "${poolText}"`);
        assert.ok(canvasText.includes('Iframe-Only rAF'), `Unexpected canvas mode stat: "${canvasText}"`);
        assert.strictEqual(codecSelect.value, 'lz4');
        assert.strictEqual(env.doc.querySelectorAll('.st-rehydrate-pill').length, 0);

        // ─── Test 3: Worldbook Active Pre-Filter Telemetry & Zero-ROM Worker Invariant ───
        console.log('--- Test 3: Worldbook Pre-Filter Drawer Telemetry & Zero-ROM Worker Invariant ---');
        const payload = {
            globalLore: [
                { uid: 'keep_const', world: 'g3_test', key: [], constant: true, content: 'always', disable: false },
                { uid: 'skip_miss', world: 'g3_test', key: ['__never_matches_g3__'], content: 'skip', disable: false },
            ],
            characterLore: [],
            chatLore: [],
            personaLore: [],
        };
        const preRes = singletonScanner.prefilterLoadedEntries(payload, {
            messages: ['Hello Tawa in Teyvat'],
            scanDepth: 4,
            recursive: true,
        });
        assert.strictEqual(preRes.skipped, 1);
        env.doc.getElementById('st-rust-btn-refresh').click();
        await new Promise((r) => setTimeout(r, 25));
        const wbText = env.doc.getElementById('st-rust-stat-worldbook').textContent;
        assert.ok(wbText.includes('Pre-Filter 1 runs (skipped 1 entries'), `Expected Worldbook pre-filter stat, got "${wbText}"`);

        const memRuntime = createVaultWorkerRuntime();
        const memClient = new VaultClient({
            workerFactory: () => createWorkerBridge(memRuntime),
        });
        await memClient.ensureReady();
        const stats = await memClient.refreshStats();
        assert.strictEqual(stats.storageBackend, 'memory');
        assert.strictEqual(stats.zeroRomMode, true);
        assert.strictEqual(stats.romBytesUsed, 0);
        assert.strictEqual(stats.codecPreference, 'lz4');
        assert(stats.arenaMaxBytes <= 32 * 1024 * 1024);
        assert(stats.linearMemoryBytes <= 8 * 1024 * 1024);
        await memClient.shutdown();

        passed += 2;
        console.log('Test 2 & Test 3 PASS');
    } finally {
        globalThis.document = prevDoc;
        globalThis.window = prevWin;
        globalThis.CSSStyleSheet = prevCss;
        globalThis.MutationObserver = prevMut;
        globalThis.IntersectionObserver = prevInt;
        globalThis.requestAnimationFrame = prevRaf;
    }

    console.log(`\nALL P22 G3 RELEASE AUDIT TESTS PASSED (${passed}/3)`);
}

runTests().catch((err) => {
    console.error('[FAIL] P22 G3 Release Audit failed:', err);
    process.exit(1);
});
