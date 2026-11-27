/**
 * Phase P14/P20: Active `<iframe>` Pool Manager & Invisible Double-Buffered Auto-Wake (`iframe-pool-manager.js`).
 *
 * Enforces an upper bound of `K` (default 4, clamp 2..8) live Blink `<iframe>` Sub-Realms at any
 * moment under `distance-lru` eviction. Offscreen HUD iframes are safely stripped of listeners/observers,
 * snapshotted (static HTML without `<script>`, shared parent `CSSStyleSheet` via `adoptedStyleSheets`,
 * and `<canvas>` bitmaps converted to `<img>`), and replaced with `content-visibility: auto` open
 * `ShadowRoot` hosts with ZERO hibernation badge. Stopping scroll for `150 ms` (dwell) or
 * `pointerenter` / `touchstart` / `focusin` triggers an invisible Double-Buffered Auto-Wake staging
 * iframe and swaps atomically on `load` + `rAF` with `0 ms` white flash and `0` Document/Frame leaks.
 */

import { fnv1a64Hex, getAccessibleContentDocument, hasStrictSandbox } from './iframe-asset-hoister.js';

const DEFAULT_MAX_ACTIVE_SLOTS = 4;
const MIN_POOL_SLOTS = 2;
const MAX_POOL_SLOTS = 8;
const DEFAULT_PINNED_COOLDOWN_MS = 5000;
const DEFAULT_REHYDRATE_TARGET_MS = 50;
const DEFAULT_DWELL_MS = 150;
const DEFAULT_REHYDRATE_COOLDOWN_MS = 1200;
const DEFAULT_MAX_VISIBLE_BURST = 12;
const DEFAULT_SWAP_TIMEOUT_MS = 1500;

const SHADOW_SHELL_CSS = `
:host {
  display: block;
  position: relative;
  width: 100%;
  box-sizing: border-box;
  contain: layout style;
  content-visibility: auto;
}
.st-snapshot-body {
  width: 100%;
  min-height: 100%;
  box-sizing: border-box;
  overflow: hidden;
  pointer-events: auto;
}
`;

function debugLog(message, ...args) {
    if (typeof window !== 'undefined' && window.__ST_RUST_DEBUG) {
        console.debug(`[ST-Rust][IframePool] ${message}`, ...args);
    }
}

function nowMs() {
    return typeof performance !== 'undefined' && typeof performance.now === 'function'
        ? performance.now()
        : Date.now();
}

function clampPoolSlots(val) {
    const num = Number(val);
    if (!Number.isFinite(num)) return DEFAULT_MAX_ACTIVE_SLOTS;
    return Math.max(MIN_POOL_SLOTS, Math.min(MAX_POOL_SLOTS, Math.round(num)));
}

/**
 * Extracts integer `mesid` from ancestor `.mes` element or `TH-message--<id>--...` iframe id.
 *
 * @param {HTMLElement} el
 * @returns {number}
 */
function resolveMesId(el) {
    if (!el) return -1;
    let cur = el;
    while (cur) {
        if (typeof cur.getAttribute === 'function') {
            const raw = cur.getAttribute('mesid');
            if (raw !== null && raw !== '') {
                const parsed = parseInt(raw, 10);
                if (Number.isFinite(parsed)) return parsed;
            }
        }
        cur = cur.parentNode;
    }
    const idStr = (el.getAttribute && el.getAttribute('id')) || el.id || el.name || '';
    const m = String(idStr).match(/TH-message--(-?\d+)/);
    if (m) {
        const parsed = parseInt(m[1], 10);
        if (Number.isFinite(parsed)) return parsed;
    }
    return -1;
}

/**
 * Resolves a stable iframe identifier string for pool & snapshot maps.
 *
 * @param {HTMLIFrameElement} iframe
 * @param {number} fallbackSeq
 * @returns {string}
 */
function resolveIframeId(iframe, fallbackSeq) {
    const idAttr = iframe && ((iframe.getAttribute && iframe.getAttribute('id')) || iframe.id);
    if (idAttr) return String(idAttr);
    const nameAttr = iframe && ((iframe.getAttribute && iframe.getAttribute('name')) || iframe.name);
    if (nameAttr) return String(nameAttr);
    const assigned = `st-hud-frame-${fallbackSeq}`;
    if (iframe && typeof iframe.setAttribute === 'function') {
        iframe.setAttribute('id', assigned);
    }
    return assigned;
}

/**
 * Checks whether an iframe is an eligible HUD browsing context for Pool virtualization.
 *
 * @param {HTMLIFrameElement} iframe
 * @param {boolean} [targetAllSrcdoc=false]
 * @returns {boolean}
 */
function isPoolEligibleIframe(iframe, targetAllSrcdoc = false) {
    if (!iframe || iframe.tagName !== 'IFRAME') return false;
    if (iframe.hasAttribute && iframe.hasAttribute('data-st-hoist-ignore')) return false;
    if (iframe.hasAttribute && iframe.getAttribute('data-st-staging-wake') === '1') return false;
    const id = String((iframe.getAttribute && iframe.getAttribute('id')) || iframe.id || '');
    const cls = String((iframe.getAttribute && iframe.getAttribute('class')) || iframe.className || '');
    if (id.startsWith('TH-message--') || cls.includes('hud-frame') || (iframe.hasAttribute && iframe.hasAttribute('data-st-hud'))) {
        return true;
    }
    if (targetAllSrcdoc && iframe.hasAttribute && iframe.hasAttribute('srcdoc')) {
        return true;
    }
    return false;
}

/**
 * Captures pixel snapshots of all `<canvas>` nodes inside an accessible iframe `Document`.
 *
 * @param {Document} doc
 * @returns {Array<{ selector: string, width: number, height: number, dataUrl: string, cssWidth: string, cssHeight: string, style: string }>}
 */
function captureCanvasSnapshots(doc) {
    if (!doc || typeof doc.querySelectorAll !== 'function') return [];
    const canvases = Array.from(doc.querySelectorAll('canvas'));
    const items = [];

    for (let i = 0; i < canvases.length; i++) {
        const canvas = canvases[i];
        const width = Number(canvas.width) || (canvas.getBoundingClientRect ? Math.round(canvas.getBoundingClientRect().width) : 0) || 160;
        const height = Number(canvas.height) || (canvas.getBoundingClientRect ? Math.round(canvas.getBoundingClientRect().height) : 0) || 60;
        const styleAttr = (canvas.getAttribute && canvas.getAttribute('style')) || '';
        const cssWidth = (canvas.style && canvas.style.width) || `${width}px`;
        const cssHeight = (canvas.style && canvas.style.height) || `${height}px`;
        let dataUrl = '';
        if (typeof canvas.toDataURL === 'function') {
            try {
                dataUrl = canvas.toDataURL('image/png');
            } catch (_) {
                dataUrl = '';
            }
        }
        const idPart = canvas.id ? `#${canvas.id}` : `canvas:nth-of-type(${i + 1})`;
        items.push({
            selector: idPart,
            width,
            height,
            dataUrl,
            cssWidth,
            cssHeight,
            style: styleAttr,
        });
    }

    return items;
}

/**
 * Clones `doc.body` content cleanly while removing executable `<script>` elements
 * and replacing `<canvas>` elements with static `<img>` snapshot placeholders.
 *
 * @param {Document} doc
 * @param {Array} canvasSnapshots
 * @returns {{ htmlBody: string, bodyClass: string, bodyStyle: string }}
 */
function extractStaticSnapshotBody(doc, canvasSnapshots) {
    if (!doc || !doc.body) {
        return { htmlBody: '', bodyClass: '', bodyStyle: '' };
    }

    const body = doc.body;
    const bodyClass = (body.getAttribute && body.getAttribute('class')) || '';
    const bodyStyle = (body.getAttribute && body.getAttribute('style')) || '';

    if (typeof body.cloneNode === 'function') {
        const clone = body.cloneNode(true);
        if (typeof clone.querySelectorAll === 'function') {
            const scripts = clone.querySelectorAll('script, noscript');
            for (const s of scripts) {
                if (typeof s.remove === 'function') s.remove();
                else if (s.parentNode) s.parentNode.removeChild(s);
            }

            const canvases = Array.from(clone.querySelectorAll('canvas'));
            for (let i = 0; i < canvases.length; i++) {
                const cv = canvases[i];
                const snap = canvasSnapshots[i];
                const replacement = doc.createElement(snap && snap.dataUrl ? 'img' : 'div');
                replacement.setAttribute('data-st-canvas-snapshot', '1');
                if (snap && snap.dataUrl) {
                    replacement.setAttribute('src', snap.dataUrl);
                }
                if (snap) {
                    replacement.setAttribute('width', String(snap.width));
                    replacement.setAttribute('height', String(snap.height));
                    const extraStyle = snap.style ? `${snap.style};` : '';
                    replacement.setAttribute(
                        'style',
                        `${extraStyle}display:inline-block;width:${snap.cssWidth};height:${snap.cssHeight};`
                    );
                }
                if (cv.parentNode) {
                    cv.parentNode.replaceChild(replacement, cv);
                }
            }

            // Remove inline DOM event handlers from static snapshot nodes
            const allEls = clone.querySelectorAll('*');
            for (const el of allEls) {
                if (el.attributes) {
                    for (let j = el.attributes.length - 1; j >= 0; j--) {
                        const attrName = el.attributes[j] && el.attributes[j].name;
                        if (attrName && attrName.toLowerCase().startsWith('on')) {
                            el.removeAttribute(attrName);
                        }
                    }
                }
            }
        }

        const inner = typeof clone.innerHTML === 'string' ? clone.innerHTML : '';
        return {
            htmlBody: inner.replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, ''),
            bodyClass,
            bodyStyle,
        };
    }

    let raw = typeof body.innerHTML === 'string' ? body.innerHTML : '';
    raw = raw.replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, '');
    return { htmlBody: raw, bodyClass, bodyStyle };
}

/**
 * Extracts inline `<style>` rules remaining inside an iframe `Document`.
 *
 * @param {Document} doc
 * @returns {string}
 */
function extractInlineFallbackCss(doc) {
    if (!doc || typeof doc.querySelectorAll !== 'function') return '';
    const styles = doc.querySelectorAll('style');
    const chunks = [];
    for (const s of styles) {
        if (!s || s.id === 'st-css-compositor-styles') continue;
        const txt = String(s.textContent || '').trim();
        if (txt) chunks.push(txt);
    }
    return chunks.join('\n');
}

/**
 * Snapshots all preserved iframe element attributes so rehydration reproduces an identical `<iframe>`.
 *
 * @param {HTMLIFrameElement} iframe
 * @param {string} iframeId
 * @returns {Object}
 */
function captureIframeRestoreSpec(iframe, iframeId) {
    const attrs = {};
    if (iframe && iframe.attributes && typeof iframe.attributes.length === 'number') {
        for (let i = 0; i < iframe.attributes.length; i++) {
            const attr = iframe.attributes[i];
            if (!attr || !attr.name) continue;
            const lower = attr.name.toLowerCase();
            if (lower === 'srcdoc' || lower === 'src') continue;
            attrs[attr.name] = attr.value;
        }
    } else if (iframe) {
        if (iframe.id) attrs.id = iframe.id;
        if (iframe.name) attrs.name = iframe.name;
        if (iframe.className) attrs.class = iframe.className;
    }
    if (!attrs.id) attrs.id = iframeId;
    if (!attrs.name) attrs.name = iframeId;

    const srcdoc = (iframe && typeof iframe.getAttribute === 'function' && iframe.getAttribute('srcdoc')) ||
        (iframe && iframe.srcdoc) ||
        '';
    const src = (iframe && typeof iframe.getAttribute === 'function' && iframe.getAttribute('src')) || '';

    return { attrs, srcdoc: String(srcdoc || ''), src: String(src || '') };
}

/**
 * Computes a deterministic child-index path relative to `rootBody`, skipping `<script>` elements
 * so paths align 1:1 between live iframe `body` and script-stripped Shadow DOM `bodyContainer`.
 *
 * @param {Element} el
 * @param {Element} rootBody
 * @returns {number[]|null}
 */
function computeNonScriptPath(el, rootBody) {
    if (!el || !rootBody || el === rootBody) return [];
    const path = [];
    let cur = el;
    while (cur && cur !== rootBody) {
        const parent = cur.parentElement;
        if (!parent || !parent.children) return null;
        let idx = 0;
        let found = false;
        for (let i = 0; i < parent.children.length; i++) {
            const sib = parent.children[i];
            if (!sib) continue;
            if (String(sib.tagName || '').toUpperCase() === 'SCRIPT') continue;
            if (sib === cur) {
                found = true;
                break;
            }
            idx++;
        }
        if (!found) return null;
        path.push(idx);
        cur = parent;
    }
    if (cur !== rootBody) return null;
    path.reverse();
    return path;
}

/**
 * Resolves a node inside `rootBody` from its `computeNonScriptPath`, falling back to `id` / `name`+`tag`.
 *
 * @param {Element} rootBody
 * @param {{ path?: number[]|null, id?: string, name?: string, tag?: string }} item
 * @returns {Element|null}
 */
function resolveNonScriptPath(rootBody, item) {
    if (!rootBody || !item) return null;
    if (Array.isArray(item.path) && rootBody.children) {
        let cur = rootBody;
        let ok = true;
        for (let depth = 0; depth < item.path.length; depth++) {
            const targetIdx = item.path[depth];
            if (!cur || !cur.children) {
                ok = false;
                break;
            }
            let nonScriptIdx = 0;
            let matched = null;
            for (let i = 0; i < cur.children.length; i++) {
                const child = cur.children[i];
                if (!child) continue;
                if (String(child.tagName || '').toUpperCase() === 'SCRIPT') continue;
                if (nonScriptIdx === targetIdx) {
                    matched = child;
                    break;
                }
                nonScriptIdx++;
            }
            if (!matched) {
                ok = false;
                break;
            }
            cur = matched;
        }
        if (ok && cur && (!item.tag || String(cur.tagName || '').toUpperCase() === item.tag)) {
            return cur;
        }
    }
    if (item.id && typeof rootBody.querySelector === 'function') {
        try {
            const byId = rootBody.querySelector(`#${item.id.replace(/[^a-zA-Z0-9_-]/g, '\\$&')}`);
            if (byId) return byId;
        } catch (_) {}
    }
    return null;
}

/**
 * Captures volatile local UI state (inputs, selects, checkboxes, `<details open>`, nested scroll offsets)
 * before an `<iframe>` is collapsed into a Shadow DOM snapshot.
 *
 * @param {Document} doc
 * @returns {{ controls: Array<Object>, scrolls: Array<Object> }}
 */
function captureIframeUiState(doc) {
    const empty = { controls: [], scrolls: [] };
    if (!doc || !doc.body || typeof doc.body.querySelectorAll !== 'function') return empty;

    const root = doc.body;
    const controls = [];
    const scrolls = [];

    try {
        const controlEls = root.querySelectorAll('input, textarea, select, details');
        for (let i = 0; i < controlEls.length; i++) {
            const el = controlEls[i];
            if (!el) continue;
            const tag = String(el.tagName || '').toUpperCase();
            if (tag === 'INPUT' && String(el.type || '').toLowerCase() === 'file') continue;

            const path = computeNonScriptPath(el, root);
            const base = {
                path,
                tag,
                id: el.id ? String(el.id) : '',
                name: el.name ? String(el.name) : '',
            };

            if (tag === 'DETAILS') {
                controls.push({ ...base, open: Boolean(el.open) });
            } else if (tag === 'SELECT') {
                const selectedValues = [];
                if (el.options) {
                    for (let k = 0; k < el.options.length; k++) {
                        if (el.options[k] && el.options[k].selected) {
                            selectedValues.push(String(el.options[k].value));
                        }
                    }
                }
                controls.push({
                    ...base,
                    multiple: Boolean(el.multiple),
                    selectedIndex: Number.isInteger(el.selectedIndex) ? el.selectedIndex : -1,
                    selectedValues,
                    value: el.value !== undefined ? String(el.value) : '',
                });
            } else if (tag === 'INPUT') {
                const inputType = String(el.type || 'text').toLowerCase();
                if (inputType === 'checkbox' || inputType === 'radio') {
                    controls.push({ ...base, inputType, checked: Boolean(el.checked) });
                } else {
                    controls.push({
                        ...base,
                        inputType,
                        value: el.value !== undefined ? String(el.value) : '',
                    });
                }
            } else if (tag === 'TEXTAREA') {
                controls.push({
                    ...base,
                    value: el.value !== undefined ? String(el.value) : '',
                });
            }
        }
    } catch (_) {}

    try {
        const allEls = root.querySelectorAll('*');
        for (let i = 0; i < allEls.length; i++) {
            const el = allEls[i];
            if (!el) continue;
            const st = Number(el.scrollTop || 0);
            const sl = Number(el.scrollLeft || 0);
            if (st > 0 || sl > 0) {
                scrolls.push({
                    path: computeNonScriptPath(el, root),
                    tag: String(el.tagName || '').toUpperCase(),
                    id: el.id ? String(el.id) : '',
                    scrollTop: st,
                    scrollLeft: sl,
                });
            }
        }
    } catch (_) {}

    return { controls, scrolls };
}

/**
 * Restores captured UI state (`uiState`) onto either a Shadow DOM `bodyContainer` or a rehydrated iframe `body`.
 *
 * @param {Element} rootBody
 * @param {{ controls?: Array<Object>, scrolls?: Array<Object> }|null} uiState
 * @param {Object} [options={}]
 */
function applyUiStateToRoot(rootBody, uiState, options = {}) {
    if (!rootBody || !uiState) return;
    const controls = Array.isArray(uiState.controls) ? uiState.controls : [];
    const scrolls = Array.isArray(uiState.scrolls) ? uiState.scrolls : [];

    for (let i = 0; i < controls.length; i++) {
        const item = controls[i];
        const target = resolveNonScriptPath(rootBody, item);
        if (!target) continue;
        try {
            if (item.tag === 'DETAILS') {
                target.open = Boolean(item.open);
                if (item.open && typeof target.setAttribute === 'function') {
                    target.setAttribute('open', '');
                } else if (!item.open && typeof target.removeAttribute === 'function') {
                    target.removeAttribute('open');
                }
            } else if (item.tag === 'SELECT') {
                if (item.multiple && target.options && Array.isArray(item.selectedValues)) {
                    const wanted = new Set(item.selectedValues);
                    for (let k = 0; k < target.options.length; k++) {
                        target.options[k].selected = wanted.has(String(target.options[k].value));
                    }
                } else {
                    if (item.value !== undefined) target.value = item.value;
                    if (Number.isInteger(item.selectedIndex) && item.selectedIndex >= 0 && target.selectedIndex !== item.selectedIndex) {
                        target.selectedIndex = item.selectedIndex;
                    }
                    if (target.options) {
                        for (let k = 0; k < target.options.length; k++) {
                            const isSel = k === target.selectedIndex || (item.value !== undefined && String(target.options[k].value) === item.value);
                            if (typeof target.options[k].setAttribute === 'function') {
                                if (isSel) target.options[k].setAttribute('selected', '');
                                else target.options[k].removeAttribute('selected');
                            }
                        }
                    }
                }
            } else if (item.tag === 'INPUT') {
                if (item.inputType === 'checkbox' || item.inputType === 'radio') {
                    target.checked = Boolean(item.checked);
                    if (typeof target.setAttribute === 'function') {
                        if (item.checked) target.setAttribute('checked', '');
                        else if (typeof target.removeAttribute === 'function') target.removeAttribute('checked');
                    }
                } else if (item.value !== undefined) {
                    target.value = item.value;
                    if (options.isShadowSnapshot && typeof target.setAttribute === 'function') {
                        target.setAttribute('value', item.value);
                    }
                }
            } else if (item.tag === 'TEXTAREA' && item.value !== undefined) {
                target.value = item.value;
                if (options.isShadowSnapshot) {
                    target.textContent = item.value;
                }
            }
        } catch (_) {}
    }

    const applyScrolls = () => {
        for (let i = 0; i < scrolls.length; i++) {
            const s = scrolls[i];
            const target = resolveNonScriptPath(rootBody, s);
            if (!target) continue;
            try {
                if (s.scrollTop > 0) target.scrollTop = s.scrollTop;
                if (s.scrollLeft > 0) target.scrollLeft = s.scrollLeft;
            } catch (_) {}
        }
    };

    applyScrolls();
    if (scrolls.length > 0 && typeof requestAnimationFrame === 'function') {
        requestAnimationFrame(applyScrolls);
    }
}

class IframePoolManager {
    /**
     * @param {Object} [options={}]
     * @param {string} [options.chatSelector='#chat']
     * @param {number} [options.maxActiveSlots=4]
     * @param {number} [options.pinnedCooldownMs=5000]
     * @param {number} [options.rehydrateTargetMs=50]
     * @param {number} [options.dwellMs=150]
     * @param {number} [options.swapTimeoutMs=1500]
     * @param {boolean} [options.targetAllSrcdoc=false]
     * @param {Object|null} [options.hoister=null]
     * @param {Object|null} [options.compositorGuard=null]
     * @param {Object|null} [options.canvasThrottler=null]
     */
    constructor(options = {}) {
        this.options = {
            chatSelector: '#chat',
            pinnedCooldownMs: DEFAULT_PINNED_COOLDOWN_MS,
            rehydrateTargetMs: DEFAULT_REHYDRATE_TARGET_MS,
            dwellMs: DEFAULT_DWELL_MS,
            rehydrateCooldownMs: DEFAULT_REHYDRATE_COOLDOWN_MS,
            maxVisibleBurst: DEFAULT_MAX_VISIBLE_BURST,
            swapTimeoutMs: DEFAULT_SWAP_TIMEOUT_MS,
            targetAllSrcdoc: false,
            ...options,
            maxActiveSlots: clampPoolSlots(options.maxActiveSlots ?? DEFAULT_MAX_ACTIVE_SLOTS),
        };

        this.hoister = options.hoister || null;
        this.compositorGuard = options.compositorGuard || null;
        this.canvasThrottler = options.canvasThrottler || null;
        this.unifiedObserver = options.unifiedObserver || null;
        this.unifiedUnsubscribe = null;

        this.isEnabled = true;
        this.container = null;
        this.mutationObserver = null;
        this.intersectionObserver = null;
        this.scrollHandler = null;
        this.scrollTimer = null;
        this.isScrolling = false;
        this.reconcileScheduled = false;
        this.reconcileTimer = null;
        this.tailwindUnsubscribe = null;

        this.nextSeq = 1;
        // Keyed ONLY by live mounted iframe (entry removed completely upon dehydrate/removal)
        this.liveSlots = new Map();       // HTMLIFrameElement -> { iframeId, mesId, seq, lastUsedAt, pinnedUntil, isIntersecting, onLoad, onInteract, pendingTimer }
        // Hibernated snapshot state keyed by string iframeId (NEVER retains iframe/Window/Document outside active WAKING_STAGING!)
        this.snapshots = new Map();       // iframeId -> { record, host, shadowRoot, restoreSpec, sheetKeys, tailwindSig, state, isIntersecting, dwellTimer, staging, wakePromise, listeners }
        this.snapshotHosts = new WeakMap(); // host Element -> iframeId
        this.strictSkippedFrames = new WeakSet();
        this.shadowShellSheet = null;

        this.stats = {
            maxActiveSlots: this.options.maxActiveSlots,
            evictionsTotal: 0,
            rehydrationsTotal: 0,
            lastRehydrateMs: 0,
            maxRehydrateMs: 0,
            lastDehydrateMs: 0,
            fallbackStrictSkipped: 0,
            snapshotsGenerated: 0,
            canvasBitmapsCaptured: 0,
            autoWakesStarted: 0,
            autoWakesCompleted: 0,
            autoWakesAborted: 0,
            whiteFlashSwaps: 0,
        };
    }

    init() {
        if (typeof document === 'undefined') return;
        this.container = document.querySelector(this.options.chatSelector) || document.body;
        if (!this.container) return;

        if (!this.shadowShellSheet && typeof CSSStyleSheet === 'function' && typeof CSSStyleSheet.prototype.replaceSync === 'function') {
            try {
                const s = new CSSStyleSheet();
                s.replaceSync(SHADOW_SHELL_CSS);
                this.shadowShellSheet = s;
            } catch (_) {}
        }

        if (this.hoister && typeof this.hoister.onTailwindReady === 'function' && !this.tailwindUnsubscribe) {
            this.tailwindUnsubscribe = this.hoister.onTailwindReady((twSig, sheetKey) => {
                this._applyLateTailwindToSnapshots(twSig, sheetKey);
            });
        }

        this.initIntersectionObserver();
        if (this.unifiedObserver && typeof this.unifiedObserver.subscribe === 'function') {
            if (!this.unifiedUnsubscribe) {
                this.unifiedUnsubscribe = this.unifiedObserver.subscribe('iframe-pool-manager', (batch) => {
                    this.handleUnifiedBatch(batch);
                });
            }
        } else {
            this.initMutationObserver();
        }
        this.initScrollObserver();
        this.scanExistingIframes();
        this.reconcilePool();
    }

    handleUnifiedBatch(batch) {
        if (!this.isEnabled || !batch) return;
        if (batch.chatCleared) {
            this.clearSnapshots();
            return;
        }
        let changed = false;
        if (Array.isArray(batch.addedIframes)) {
            for (const iframe of batch.addedIframes) {
                if (this.registerLiveIframe(iframe)) changed = true;
            }
        }
        if (Array.isArray(batch.removedIframes)) {
            for (const iframe of batch.removedIframes) {
                if (this._forgetLiveIframe(iframe)) changed = true;
            }
        }
        if (changed) {
            this.scheduleReconcile();
        }
    }

    initIntersectionObserver() {
        if (typeof IntersectionObserver === 'undefined') return;
        this.intersectionObserver = new IntersectionObserver((entries) => {
            if (!this.isEnabled) return;
            const now = nowMs();
            let touched = false;
            for (const entry of entries) {
                const slot = this.liveSlots.get(entry.target);
                if (slot) {
                    slot.isIntersecting = !!(entry.isIntersecting && entry.intersectionRatio > 0);
                    if (slot.isIntersecting) {
                        slot.lastUsedAt = now;
                    }
                    touched = true;
                    continue;
                }
                const snapId = this.snapshotHosts.get(entry.target);
                if (snapId) {
                    const snap = this.snapshots.get(snapId);
                    if (!snap) continue;
                    const visible = !!(entry.isIntersecting && entry.intersectionRatio > 0);
                    snap.isIntersecting = visible;
                    if (visible) {
                        if (snap.state === 'COLD_SHADOW' && !this.isScrolling) {
                            this._scheduleDwellWake(snapId);
                        }
                    } else {
                        if (snap.dwellTimer) {
                            clearTimeout(snap.dwellTimer);
                            snap.dwellTimer = null;
                        }
                        if (snap.state === 'WAKING_STAGING') {
                            this.abortAutoWake(snapId, 'viewport-left');
                        }
                    }
                }
            }
            if (touched) {
                this.scheduleReconcile();
            }
        }, {
            root: null,
            threshold: [0, 0.05],
        });
    }

    initMutationObserver() {
        if (typeof MutationObserver === 'undefined' || !this.container) return;
        this.mutationObserver = new MutationObserver((mutations) => {
            if (!this.isEnabled) return;
            let changed = false;
            for (const m of mutations) {
                if (m.type !== 'childList') continue;
                for (const node of m.addedNodes) {
                    if (node && node.nodeType === 1) {
                        if (this._inspectAddedSubtree(node)) changed = true;
                    }
                }
                for (const node of m.removedNodes) {
                    if (node && node.nodeType === 1) {
                        if (this._inspectRemovedSubtree(node)) changed = true;
                    }
                }
            }
            if (changed) {
                this.scheduleReconcile();
            }
        });

        this.mutationObserver.observe(this.container, {
            childList: true,
            subtree: true,
        });
    }

    initScrollObserver() {
        if (!this.container || typeof this.container.addEventListener !== 'function') return;
        this.scrollHandler = () => {
            if (!this.isEnabled) return;
            this.isScrolling = true;
            for (const snap of this.snapshots.values()) {
                if (snap.dwellTimer) {
                    clearTimeout(snap.dwellTimer);
                    snap.dwellTimer = null;
                }
            }
            if (this.scrollTimer) clearTimeout(this.scrollTimer);
            this.scrollTimer = setTimeout(() => {
                this.scrollTimer = null;
                this.isScrolling = false;
                this._refreshViewportEstimates();
                this.reconcilePool();
                for (const [snapId, snap] of this.snapshots.entries()) {
                    if (snap.state === 'COLD_SHADOW' && (snap.isIntersecting || this._estimateIntersecting(snap.host))) {
                        snap.isIntersecting = true;
                        this._scheduleDwellWake(snapId);
                    }
                }
            }, 40);
        };
        this.container.addEventListener('scroll', this.scrollHandler, { passive: true });
    }

    _inspectAddedSubtree(rootEl) {
        let addedAny = false;
        if (rootEl.tagName === 'IFRAME') {
            if (this.registerLiveIframe(rootEl)) addedAny = true;
        } else if (typeof rootEl.querySelectorAll === 'function') {
            const frames = rootEl.querySelectorAll('iframe');
            for (const f of frames) {
                if (this.registerLiveIframe(f)) addedAny = true;
            }
        }
        return addedAny;
    }

    _inspectRemovedSubtree(rootEl) {
        let removedAny = false;
        if (rootEl.tagName === 'IFRAME') {
            if (this._forgetLiveIframe(rootEl)) removedAny = true;
        } else if (typeof rootEl.querySelectorAll === 'function') {
            const frames = rootEl.querySelectorAll('iframe');
            for (const f of frames) {
                if (this._forgetLiveIframe(f)) removedAny = true;
            }
            const hosts = rootEl.querySelectorAll('.st-shadow-snapshot-host');
            for (const h of hosts) {
                this._forgetDetachedSnapshotHost(h);
            }
        }
        if (rootEl.classList && rootEl.classList.contains('st-shadow-snapshot-host')) {
            this._forgetDetachedSnapshotHost(rootEl);
        }
        return removedAny;
    }

    _isVirtuallyDetached(node) {
        let cur = node;
        while (cur) {
            if (typeof cur.getAttribute === 'function' && cur.getAttribute('data-st-virtual-detached') === '1') {
                return true;
            }
            cur = cur.parentElement || cur.parentNode || null;
        }
        return false;
    }

    _detachSnapshotHostListeners(entry) {
        if (!entry || !entry.host) return;
        const host = entry.host;
        if (entry.dwellTimer) {
            clearTimeout(entry.dwellTimer);
            entry.dwellTimer = null;
        }
        if (this.intersectionObserver) {
            try { this.intersectionObserver.unobserve(host); } catch (_) {}
        }
        this.snapshotHosts.delete(host);
        if (typeof host.removeEventListener === 'function') {
            if (entry.listeners) {
                for (const [evt, fn] of Object.entries(entry.listeners)) {
                    if (fn) host.removeEventListener(evt, fn);
                }
            } else if (entry.onClick) {
                host.removeEventListener('click', entry.onClick);
            }
        }
    }

    _forgetDetachedSnapshotHost(host) {
        const iframeId = host && host.getAttribute ? host.getAttribute('data-st-iframe-id') : null;
        if (!iframeId) return;
        if (this._isVirtuallyDetached(host)) {
            return;
        }
        const entry = this.snapshots.get(iframeId);
        if (entry && entry.host === host && !host.isConnected) {
            this.abortAutoWake(iframeId, 'host-detached');
            this._detachSnapshotHostListeners(entry);
            this.snapshots.delete(iframeId);
        }
    }

    _cleanupReplacedSnapshotHost(iframeId, parentNode) {
        const staleHosts = new Set();
        const existingEntry = iframeId ? this.snapshots.get(iframeId) : null;
        if (existingEntry && existingEntry.host) {
            staleHosts.add(existingEntry.host);
        }
        if (parentNode && typeof parentNode.querySelectorAll === 'function') {
            const siblings = parentNode.querySelectorAll('.st-shadow-snapshot-host');
            for (const h of siblings) {
                const hId = h && h.getAttribute ? h.getAttribute('data-st-iframe-id') : null;
                if (!iframeId || !hId || hId === iframeId) {
                    staleHosts.add(h);
                }
            }
        }
        if (staleHosts.size === 0 && !existingEntry) return;

        for (const host of staleHosts) {
            const hostId = (host && host.getAttribute && host.getAttribute('data-st-iframe-id')) || iframeId;
            const entry = hostId ? this.snapshots.get(hostId) : null;
            if (hostId) {
                this.abortAutoWake(hostId, 'host-replaced');
            }
            if (entry) {
                this._detachSnapshotHostListeners(entry);
            }
            if (host && typeof host.remove === 'function') {
                host.remove();
            } else if (host && host.parentNode && typeof host.parentNode.removeChild === 'function') {
                host.parentNode.removeChild(host);
            }
            if (hostId) {
                this.snapshots.delete(hostId);
            }
        }
        if (iframeId && this.snapshots.has(iframeId)) {
            this.snapshots.delete(iframeId);
        }
    }

    scanExistingIframes() {
        const root = this.container || (typeof document !== 'undefined' ? document.body : null);
        if (!root || typeof root.querySelectorAll !== 'function') return;
        const frames = root.querySelectorAll('iframe');
        for (const f of frames) {
            this.registerLiveIframe(f);
        }
    }

    _estimateIntersecting(iframe) {
        if (!iframe || typeof iframe.getBoundingClientRect !== 'function') return true;
        try {
            const rect = iframe.getBoundingClientRect();
            const vh = (typeof window !== 'undefined' && window.innerHeight) || 900;
            if (rect.width === 0 && rect.height === 0) return false;
            return rect.bottom >= 0 && rect.top <= vh;
        } catch (_) {
            return true;
        }
    }

    registerLiveIframe(iframe) {
        if (!isPoolEligibleIframe(iframe, this.options.targetAllSrcdoc)) return false;
        if (this.liveSlots.has(iframe)) return false;
        if (hasStrictSandbox(iframe)) {
            if (!this.strictSkippedFrames.has(iframe)) {
                this.strictSkippedFrames.add(iframe);
                this.stats.fallbackStrictSkipped++;
            }
            return false;
        }

        const seq = this.nextSeq++;
        const iframeId = resolveIframeId(iframe, seq);
        const mesId = resolveMesId(iframe);
        const ts = nowMs();

        // JS-Slash-Runner Iframe.vue swipe / edit / reloadAll removes old <iframe> but does not remove
        // our hibernated `.st-shadow-snapshot-host` inside the same `.TH-render` container.
        this._cleanupReplacedSnapshotHost(iframeId, iframe.parentNode);

        const slot = {
            iframeId,
            mesId,
            seq,
            lastUsedAt: ts,
            pinnedUntil: 0,
            isIntersecting: this._estimateIntersecting(iframe),
            onLoad: null,
            onInteract: null,
            pendingTimer: null,
        };

        slot.onInteract = () => {
            const t = nowMs();
            slot.lastUsedAt = t;
            slot.pinnedUntil = t + this.options.pinnedCooldownMs;
        };

        slot.onLoad = () => {
            if (slot.pendingTimer) {
                clearTimeout(slot.pendingTimer);
                slot.pendingTimer = null;
            }
            if (this.isEnabled) {
                this.scheduleReconcile();
            }
        };

        if (typeof iframe.addEventListener === 'function') {
            iframe.addEventListener('load', slot.onLoad);
            iframe.addEventListener('pointerdown', slot.onInteract, { passive: true });
            iframe.addEventListener('mouseenter', slot.onInteract, { passive: true });
        }
        if (this.intersectionObserver) {
            this.intersectionObserver.observe(iframe);
        }

        this.liveSlots.set(iframe, slot);
        return true;
    }

    _forgetLiveIframe(iframe) {
        const slot = this.liveSlots.get(iframe);
        if (!slot) return false;
        if (slot.pendingTimer) {
            clearTimeout(slot.pendingTimer);
            slot.pendingTimer = null;
        }
        if (typeof iframe.removeEventListener === 'function') {
            if (slot.onLoad) iframe.removeEventListener('load', slot.onLoad);
            if (slot.onInteract) {
                iframe.removeEventListener('pointerdown', slot.onInteract);
                iframe.removeEventListener('mouseenter', slot.onInteract);
            }
        }
        if (this.intersectionObserver) {
            this.intersectionObserver.unobserve(iframe);
        }
        this.liveSlots.delete(iframe);
        return true;
    }

    _refreshViewportEstimates() {
        const now = nowMs();
        for (const [iframe, slot] of this.liveSlots.entries()) {
            const visible = this._estimateIntersecting(iframe);
            slot.isIntersecting = visible;
            if (visible) {
                slot.lastUsedAt = now;
            }
        }
    }

    _isFrameReadyForSnapshot(iframe) {
        const doc = getAccessibleContentDocument(iframe);
        if (!doc || !doc.body) return false;
        const slot = this.liveSlots.get(iframe);
        if (slot && slot.needsUiRestore) {
            return false;
        }
        const hasSrcdoc = Boolean(
            iframe.hasAttribute &&
            iframe.hasAttribute('srcdoc') &&
            String(iframe.srcdoc || '').trim().length > 0
        );
        const docUrl = String(doc.URL || (doc.location && doc.location.href) || '');
        if (hasSrcdoc && (docUrl === 'about:blank' || (doc.readyState && doc.readyState !== 'complete'))) {
            return false;
        }
        const hasDomContent =
            (doc.body.children && doc.body.children.length > 0) ||
            String(doc.body.textContent || '').trim().length > 0 ||
            String(doc.body.innerHTML || '').trim().length > 0;
        if (!hasDomContent) return false;
        return doc.readyState === 'complete' || (doc.body.children && doc.body.children.length > 0);
    }

    _computeViewportDistance(iframe) {
        if (!iframe || typeof iframe.getBoundingClientRect !== 'function') return 0;
        try {
            const rect = iframe.getBoundingClientRect();
            const vh = (typeof window !== 'undefined' && window.innerHeight) || 900;
            const viewCenter = vh / 2;
            const frameCenter = rect.top + rect.height / 2;
            return Math.abs(frameCenter - viewCenter);
        } catch (_) {
            return 0;
        }
    }

    scheduleReconcile() {
        if (!this.isEnabled || this.reconcileScheduled) return;
        this.reconcileScheduled = true;
        queueMicrotask(() => {
            this.reconcileScheduled = false;
            if (this.isEnabled) {
                this.reconcilePool();
            }
        });
    }

    _getMvhViewport(iframe) {
        if (!iframe) return null;
        let cur = iframe.parentNode || null;
        while (cur) {
            if (cur.classList && cur.classList.contains('mv-hud-viewport')) {
                return cur;
            }
            cur = cur.parentNode || null;
        }
        if (iframe.hasAttribute && iframe.hasAttribute('data-mv-slot-id')) {
            return iframe.parentNode || null;
        }
        return null;
    }

    _isHiddenMvhTab(iframe) {
        const vp = this._getMvhViewport(iframe);
        if (!vp) return false;
        const hasSlotAttr = Boolean(iframe.hasAttribute && iframe.hasAttribute('data-mv-slot-id'));
        const isHidden = Boolean(iframe.style && iframe.style.display === 'none');
        return isHidden && (hasSlotAttr || (vp.classList && vp.classList.contains('mv-hud-viewport')));
    }

    _collectActiveMvhViewports(opts = {}) {
        const activeViewports = new Set();
        const now = nowMs();
        for (const [iframe, slot] of this.liveSlots.entries()) {
            const vp = this._getMvhViewport(iframe);
            if (!vp) continue;
            const isHidden = this._isHiddenMvhTab(iframe);
            const isPinned = iframe === opts.pinnedIframe || slot.pinnedUntil > now;
            if (isPinned || (!isHidden && (slot.isIntersecting || this._estimateIntersecting(vp)))) {
                activeViewports.add(vp);
            }
        }
        return activeViewports;
    }

    /**
     * Enforces `liveSlots.size <= maxActiveSlots` using `distance-lru` priority,
     * while protecting hidden sibling MVH tabs (`data-mv-slot-id` in active `.mv-hud-viewport`)
     * from premature `.replaceChild` detachment during tab switches.
     *
     * @param {{ pinnedIframe?: HTMLIFrameElement }} [opts={}]
     * @returns {number} Number of iframes dehydrated in this pass
     */
    reconcilePool(opts = {}) {
        if (!this.isEnabled) return 0;

        for (const iframe of Array.from(this.liveSlots.keys())) {
            if (iframe && iframe.isConnected === false && !opts.ignoreDisconnected) {
                this._forgetLiveIframe(iframe);
            }
        }

        const totalLive = this.liveSlots.size;
        if (totalLive <= this.options.maxActiveSlots) return 0;

        const now = nowMs();
        const activeMvhViewports = this._collectActiveMvhViewports(opts);
        const ranked = [];
        for (const [iframe, slot] of this.liveSlots.entries()) {
            const vp = this._getMvhViewport(iframe);
            const isMvhProtected = Boolean(
                vp && this._isHiddenMvhTab(iframe) && (activeMvhViewports.has(vp) || this._estimateIntersecting(vp))
            );
            const isPinned = iframe === opts.pinnedIframe || slot.pinnedUntil > now || isMvhProtected;
            const distance = this._computeViewportDistance(vp || iframe);
            ranked.push({
                iframe,
                slot,
                vp,
                isMvhProtected,
                isPinned,
                isIntersecting: slot.isIntersecting || Boolean(vp && this._estimateIntersecting(vp)),
                distance,
                mesId: slot.mesId,
                seq: slot.seq,
                lastUsedAt: slot.lastUsedAt,
            });
        }

        // Higher score = stays LIVE; lower score = evicted FIRST
        ranked.sort((a, b) => {
            if (a.isPinned !== b.isPinned) return a.isPinned ? -1 : 1;
            if (a.isIntersecting !== b.isIntersecting) return a.isIntersecting ? -1 : 1;
            if (a.distance !== b.distance) return a.distance - b.distance;
            if (a.mesId !== b.mesId) return b.mesId - a.mesId;
            if (a.lastUsedAt !== b.lastUsedAt) return b.lastUsedAt - a.lastUsedAt;
            return b.seq - a.seq;
        });

        // Never Evict Visible + Same-Message Cohesion:
        // Collect all mesIds that have at least one currently visible iframe in the viewport.
        const visibleMesIds = new Set();
        for (let i = 0; i < ranked.length; i++) {
            const item = ranked[i];
            if (item.isIntersecting && item.mesId >= 0) {
                visibleMesIds.add(item.mesId);
            }
        }
        const allowEvictVisible = Boolean(opts && opts.allowEvictVisible);
        const maxVisibleBurst = Math.max(
            this.options.maxActiveSlots,
            Number(this.options.maxVisibleBurst ?? DEFAULT_MAX_VISIBLE_BURST)
        );

        // Also treat MVH hidden siblings of any viewport whose primary tab survived in top maxActiveSlots as protected
        let primaryCount = 0;
        let protectedVisibleCount = 0;
        const survivingViewports = new Set(activeMvhViewports);
        const toEvict = [];
        for (let i = 0; i < ranked.length; i++) {
            const item = ranked[i];
            if (item.isMvhProtected) continue;
            const isVisibleCohesive = Boolean(
                item.isIntersecting || (item.mesId >= 0 && visibleMesIds.has(item.mesId))
            );
            if (!allowEvictVisible && isVisibleCohesive && protectedVisibleCount < maxVisibleBurst) {
                protectedVisibleCount++;
                primaryCount++;
                if (item.vp) survivingViewports.add(item.vp);
                continue;
            }
            if (primaryCount < this.options.maxActiveSlots) {
                primaryCount++;
                if (item.vp) survivingViewports.add(item.vp);
            } else if (item.vp && this._isHiddenMvhTab(item.iframe) && survivingViewports.has(item.vp)) {
                continue;
            } else {
                toEvict.push(item);
            }
        }

        let evicted = 0;

        for (const item of toEvict) {
            if (this._isHiddenMvhTab(item.iframe) && item.vp && survivingViewports.has(item.vp)) {
                continue;
            }
            if (!this._isFrameReadyForSnapshot(item.iframe)) {
                if (!item.slot.pendingTimer && typeof setTimeout === 'function') {
                    item.slot.pendingTimer = setTimeout(() => {
                        item.slot.pendingTimer = null;
                        if (this.isEnabled) this.reconcilePool();
                    }, 120);
                }
                continue;
            }
            if (this.dehydrateIframe(item.iframe)) {
                evicted++;
            }
        }

        return evicted;
    }

    _buildShadowAdoptedSheets(sheetKeys) {
        if (typeof document === 'undefined' || !('adoptedStyleSheets' in document)) return [];
        const sheets = [];
        if (this.shadowShellSheet) sheets.push(this.shadowShellSheet);
        if (this.hoister && this.hoister.sheetRegistry && Array.isArray(sheetKeys)) {
            for (const key of sheetKeys) {
                const sheet = this.hoister.sheetRegistry.getSheetForDocument(document, key);
                if (sheet && !sheets.includes(sheet)) {
                    sheets.push(sheet);
                }
            }
        }
        return sheets;
    }

    _applyLateTailwindToSnapshots(twSig, sheetKey) {
        if (!twSig || !sheetKey) return;
        for (const entry of this.snapshots.values()) {
            if (entry.tailwindSig !== twSig || entry.sheetKeys.includes(sheetKey)) continue;
            entry.sheetKeys.push(sheetKey);
            if (!entry.record.sheetHashes.includes(sheetKey)) {
                entry.record.sheetHashes.push(sheetKey);
            }
            if (entry.shadowRoot && 'adoptedStyleSheets' in entry.shadowRoot && this.hoister && this.hoister.sheetRegistry) {
                const parentSheet = this.hoister.sheetRegistry.getSheetForDocument(document, sheetKey);
                if (parentSheet) {
                    const current = Array.from(entry.shadowRoot.adoptedStyleSheets || []);
                    if (!current.includes(parentSheet)) {
                        entry.shadowRoot.adoptedStyleSheets = [...current, parentSheet];
                    }
                }
            }
        }
    }

    /**
     * Captures DOM/CSS/Canvas snapshot into an open `ShadowRoot` host and safely destroys the live `<iframe>`.
     *
     * @param {HTMLIFrameElement} iframe
     * @returns {Object|null} SnapshotRecord conforming to `docs/G0_CONTRACT.md`
     */
    dehydrateIframe(iframe) {
        if (!iframe || typeof document === 'undefined') return null;
        if (hasStrictSandbox(iframe)) {
            this.stats.fallbackStrictSkipped++;
            return null;
        }

        const doc = getAccessibleContentDocument(iframe);
        if (!doc) return null;

        const t0 = nowMs();
        const slot = this.liveSlots.get(iframe);
        const mesId = slot ? slot.mesId : resolveMesId(iframe);
        const iframeId = slot ? slot.iframeId : resolveIframeId(iframe, this.nextSeq++);

        let width = 0;
        let height = 0;
        if (typeof iframe.getBoundingClientRect === 'function') {
            try {
                const rect = iframe.getBoundingClientRect();
                width = Math.round(rect.width) || 0;
                height = Math.round(rect.height) || 0;
            } catch (_) {}
        }
        if (!height) {
            height = parseInt((iframe.style && iframe.style.height) || '0', 10) || 240;
        }

        const scrollTop =
            (doc.scrollingElement && doc.scrollingElement.scrollTop) ||
            (doc.body && doc.body.scrollTop) ||
            0;

        const canvasSnapshots = captureCanvasSnapshots(doc);
        const uiState = captureIframeUiState(doc);
        const { htmlBody, bodyClass, bodyStyle } = extractStaticSnapshotBody(doc, canvasSnapshots);
        const inlineFallbackCss = extractInlineFallbackCss(doc);
        const restoreSpec = captureIframeRestoreSpec(iframe, iframeId);

        const assetInfo = this.hoister && typeof this.hoister.getFrameAssetKeys === 'function'
            ? this.hoister.getFrameAssetKeys(iframe)
            : { sheetKeys: [], tailwindSig: null };

        // Ensure every CSS key represented cleanly in SnapshotRecord.sheetHashes
        const sheetHashes = [...assetInfo.sheetKeys];
        if (inlineFallbackCss && !this.hoister) {
            sheetHashes.push(fnv1a64Hex(inlineFallbackCss));
        }

        /** @type {import('./docs/G0_CONTRACT.md').SnapshotRecord} */
        const snapshotRecord = {
            mesId,
            iframeId,
            capturedAt: Date.now(),
            width,
            height,
            htmlBody,
            sheetHashes,
            inlineFallbackCss,
            canvasSnapshots,
            scrollTop,
            uiState,
            originalSrcdocHash: fnv1a64Hex(restoreSpec.srcdoc || restoreSpec.src || htmlBody),
        };

        // Construct static Shadow DOM host before detaching iframe (ZERO .st-rehydrate-pill badge!)
        const host = document.createElement('div');
        host.className = 'st-shadow-snapshot-host';
        host.setAttribute('data-st-mesid', String(mesId));
        host.setAttribute('data-st-iframe-id', iframeId);
        host.setAttribute('tabindex', '0');
        host.style.cssText =
            `display:block;position:relative;width:${width > 0 ? `${width}px` : '100%'};max-width:100%;` +
            `min-height:${height}px;contain:layout style;content-visibility:auto;` +
            `contain-intrinsic-size:auto ${height}px;`;

        let shadow = null;
        if (typeof host.attachShadow === 'function') {
            shadow = host.attachShadow({ mode: 'open' });
            const adopted = this._buildShadowAdoptedSheets(assetInfo.sheetKeys);
            if (adopted.length > 0 && 'adoptedStyleSheets' in shadow) {
                try {
                    shadow.adoptedStyleSheets = adopted;
                } catch (_) {}
            } else if (!('adoptedStyleSheets' in shadow) && this.hoister && this.hoister.sheetRegistry) {
                const shellStyle = document.createElement('style');
                shellStyle.textContent = SHADOW_SHELL_CSS;
                shadow.appendChild(shellStyle);
            }

            if (inlineFallbackCss) {
                const fallbackStyle = document.createElement('style');
                fallbackStyle.textContent = inlineFallbackCss;
                shadow.appendChild(fallbackStyle);
            }

            const bodyContainer = document.createElement('div');
            bodyContainer.className = `st-snapshot-body${bodyClass ? ` ${bodyClass}` : ''}`;
            if (bodyStyle) {
                bodyContainer.setAttribute('style', bodyStyle);
            }
            bodyContainer.innerHTML = htmlBody;
            applyUiStateToRoot(bodyContainer, uiState, { isShadowSnapshot: true });
            if (scrollTop > 0) {
                bodyContainer.scrollTop = scrollTop;
            }

            shadow.appendChild(bodyContainer);
        }

        const onPointerEnter = () => {
            this.beginAutoWake(iframeId, 'pointerenter');
        };
        const onTouchStart = () => {
            this.beginAutoWake(iframeId, 'touchstart');
        };
        const onFocusIn = () => {
            this.beginAutoWake(iframeId, 'focusin');
        };
        const onClick = (ev) => {
            if (!this.snapshots.has(iframeId)) return;
            if (ev && typeof ev.stopPropagation === 'function') ev.stopPropagation();
            this.rehydrateSnapshot(iframeId);
        };
        const listeners = {
            pointerenter: onPointerEnter,
            touchstart: onTouchStart,
            focusin: onFocusIn,
            click: onClick,
        };
        if (typeof host.addEventListener === 'function') {
            host.addEventListener('pointerenter', onPointerEnter, { passive: true });
            host.addEventListener('touchstart', onTouchStart, { passive: true });
            host.addEventListener('focusin', onFocusIn, { passive: true });
            host.addEventListener('click', onClick);
        }

        // CRITICAL: Detach ALL guards, observers & rAF wrappers BEFORE removing the iframe from DOM
        if (this.canvasThrottler && typeof this.canvasThrottler.detachFromIframe === 'function') {
            this.canvasThrottler.detachFromIframe(iframe);
        }
        if (this.compositorGuard && typeof this.compositorGuard.unprotectIframe === 'function') {
            this.compositorGuard.unprotectIframe(iframe);
        }
        if (this.hoister && typeof this.hoister.cleanupSubtree === 'function') {
            this.hoister.cleanupSubtree(iframe);
        }
        this._forgetLiveIframe(iframe);

        try {
            if (iframe.contentWindow && typeof iframe.contentWindow.stop === 'function') {
                iframe.contentWindow.stop();
            }
        } catch (_) {}

        try {
            if (typeof iframe.removeAttribute === 'function') {
                iframe.removeAttribute('srcdoc');
            }
            iframe.src = 'about:blank';
        } catch (_) {}

        const parent = iframe.parentNode;
        if (parent && typeof parent.replaceChild === 'function') {
            parent.replaceChild(host, iframe);
        } else if (typeof iframe.remove === 'function') {
            iframe.remove();
        }

        this.snapshotHosts.set(host, iframeId);
        if (this.intersectionObserver) {
            this.intersectionObserver.observe(host);
        }

        this.snapshots.set(iframeId, {
            record: snapshotRecord,
            host,
            shadowRoot: shadow,
            restoreSpec,
            sheetKeys: [...assetInfo.sheetKeys],
            tailwindSig: assetInfo.tailwindSig,
            state: 'COLD_SHADOW',
            dehydratedAt: nowMs(),
            isIntersecting: false,
            dwellTimer: null,
            staging: null,
            wakePromise: null,
            listeners,
            onClick,
        });

        this.stats.evictionsTotal++;
        this.stats.snapshotsGenerated++;
        this.stats.canvasBitmapsCaptured += canvasSnapshots.length;
        this.stats.lastDehydrateMs = Number((nowMs() - t0).toFixed(3));

        return snapshotRecord;
    }

    _scheduleDwellWake(iframeId) {
        const entry = this.snapshots.get(iframeId);
        if (!entry || entry.state !== 'COLD_SHADOW' || !this.isEnabled) return;
        if (entry.dwellTimer) {
            clearTimeout(entry.dwellTimer);
            entry.dwellTimer = null;
        }
        const dwellMs = Math.max(0, Number(this.options.dwellMs ?? DEFAULT_DWELL_MS));
        const cooldownMs = Math.max(0, Number(this.options.rehydrateCooldownMs ?? DEFAULT_REHYDRATE_COOLDOWN_MS));
        const sinceDehydrate = entry.dehydratedAt ? Math.max(0, nowMs() - entry.dehydratedAt) : cooldownMs;
        const waitMs = Math.max(dwellMs, cooldownMs - sinceDehydrate);
        entry.dwellTimer = setTimeout(() => {
            entry.dwellTimer = null;
            if (!this.isEnabled || this.isScrolling) return;
            const cur = this.snapshots.get(iframeId);
            if (!cur || cur !== entry || cur.state !== 'COLD_SHADOW') return;
            if (cur.isIntersecting || this._estimateIntersecting(cur.host)) {
                this.beginAutoWake(iframeId, 'viewport-dwell');
            }
        }, waitMs);
    }

    _restoreIframeUiAndScroll(iframe, record) {
        const doc = getAccessibleContentDocument(iframe);
        if (!doc) return false;
        if (doc.body && record.uiState) {
            applyUiStateToRoot(doc.body, record.uiState, { isShadowSnapshot: false });
        }
        if (record.scrollTop > 0) {
            try {
                if (doc.scrollingElement) doc.scrollingElement.scrollTop = record.scrollTop;
                else if (doc.body) doc.body.scrollTop = record.scrollTop;
            } catch (_) {}
        }
        return true;
    }

    /**
     * Invisible Double-Buffered Auto-Wake state machine:
     * `COLD_SHADOW -> WAKING_STAGING -> SWAPPING_COMMIT -> LIVE_ACTIVE`
     * Builds an invisible (`opacity: 0; pointer-events: none; position: absolute`) staging `<iframe>`
     * directly over the Shadow DOM snapshot host, waits for `load` + `uiState` restore + 1 `rAF`
     * (capped by `swapTimeoutMs`), and atomically reveals the live iframe while removing the Shadow host.
     *
     * @param {string} iframeId
     * @param {string} [trigger='viewport-dwell']
     * @returns {Promise<HTMLIFrameElement|null>}
     */
    beginAutoWake(iframeId, trigger = 'viewport-dwell') {
        if (!this.isEnabled || typeof document === 'undefined') return Promise.resolve(null);
        const entry = this.snapshots.get(iframeId);
        if (!entry) return Promise.resolve(null);
        if (entry.state === 'WAKING_STAGING' && entry.wakePromise) {
            return entry.wakePromise;
        }
        if (entry.state !== 'COLD_SHADOW') return Promise.resolve(null);

        if (entry.dwellTimer) {
            clearTimeout(entry.dwellTimer);
            entry.dwellTimer = null;
        }

        const parent = entry.host && entry.host.parentNode;
        if (!parent) return Promise.resolve(null);

        entry.state = 'WAKING_STAGING';
        this.stats.autoWakesStarted++;

        const stagingState = {
            iframe: null,
            timeoutId: null,
            rafId: null,
            onLoad: null,
            aborted: false,
            committed: false,
            trigger,
            t0: nowMs(),
            resolve: null,
            origStyle: '',
        };
        entry.staging = stagingState;

        const wakePromise = new Promise((resolve) => {
            stagingState.resolve = resolve;
        });
        entry.wakePromise = wakePromise;

        (async () => {
            const { restoreSpec } = entry;
            if (
                this.hoister &&
                typeof this.hoister.prepareSrcdocAsync === 'function' &&
                restoreSpec.srcdoc &&
                this.hoister.vaultClient &&
                typeof this.hoister.vaultClient.isReady === 'function' &&
                this.hoister.vaultClient.isReady()
            ) {
                await this.hoister.prepareSrcdocAsync(restoreSpec.srcdoc).catch(() => null);
                if (stagingState.aborted || this.snapshots.get(iframeId) !== entry) {
                    return;
                }
            }

            const curParent = entry.host && entry.host.parentNode;
            if (!curParent || stagingState.aborted) {
                if (!stagingState.aborted) {
                    this.abortAutoWake(iframeId, 'host-unparented');
                }
                return;
            }

            if (typeof window !== 'undefined' && typeof window.getComputedStyle === 'function' && curParent.style) {
                try {
                    if (window.getComputedStyle(curParent).position === 'static') {
                        curParent.style.position = 'relative';
                    }
                } catch (_) {}
            }

            const stagingIframe = document.createElement('iframe');
            for (const [attrName, attrVal] of Object.entries(restoreSpec.attrs || {})) {
                try {
                    stagingIframe.setAttribute(attrName, attrVal);
                } catch (_) {}
            }
            stagingState.origStyle = (restoreSpec.attrs && restoreSpec.attrs.style) || '';
            stagingIframe.setAttribute('data-st-staging-wake', '1');

            const host = entry.host;
            const topPx = Number(host.offsetTop || 0);
            const leftPx = Number(host.offsetLeft || 0);
            const wCss = host.offsetWidth ? `${host.offsetWidth}px` : (entry.record.width > 0 ? `${entry.record.width}px` : '100%');
            const hCss = host.offsetHeight ? `${host.offsetHeight}px` : `${entry.record.height || 240}px`;
            stagingIframe.style.cssText =
                `${stagingState.origStyle ? `${stagingState.origStyle};` : ''}` +
                `position:absolute;top:${topPx}px;left:${leftPx}px;width:${wCss};height:${hCss};` +
                `opacity:0;pointer-events:none;z-index:1;`;

            stagingState.iframe = stagingIframe;

            let uiApplied = false;
            const onLoad = () => {
                if (stagingState.aborted || stagingState.committed) return;
                if (!this._isFrameReadyForSnapshot(stagingIframe)) return;
                uiApplied = this._restoreIframeUiAndScroll(stagingIframe, entry.record) || uiApplied;
                if (this.hoister && typeof this.hoister.applyHoistedAssetsToIframe === 'function') {
                    this.hoister.applyHoistedAssetsToIframe(stagingIframe);
                }
                const finishInFrame = () => {
                    stagingState.rafId = null;
                    if (!stagingState.aborted && !stagingState.committed) {
                        this._commitStagingSwap(iframeId, stagingState);
                    }
                };
                if (typeof requestAnimationFrame === 'function') {
                    stagingState.rafId = requestAnimationFrame(finishInFrame);
                } else {
                    finishInFrame();
                }
            };
            stagingState.onLoad = onLoad;
            if (typeof stagingIframe.addEventListener === 'function') {
                stagingIframe.addEventListener('load', onLoad);
            }

            const swapTimeoutMs = Math.max(50, Number(this.options.swapTimeoutMs ?? DEFAULT_SWAP_TIMEOUT_MS));
            if (typeof setTimeout === 'function') {
                stagingState.timeoutId = setTimeout(() => {
                    stagingState.timeoutId = null;
                    if (!stagingState.aborted && !stagingState.committed) {
                        this._commitStagingSwap(iframeId, stagingState);
                    }
                }, swapTimeoutMs);
            }

            if (restoreSpec.srcdoc) {
                stagingIframe.srcdoc = restoreSpec.srcdoc;
            } else if (restoreSpec.src) {
                stagingIframe.setAttribute('src', restoreSpec.src);
            }
            if (typeof curParent.insertBefore === 'function') {
                curParent.insertBefore(stagingIframe, host.nextSibling || null);
            } else if (typeof curParent.appendChild === 'function') {
                curParent.appendChild(stagingIframe);
            }
            if (this.hoister && typeof this.hoister.attachLoadListener === 'function') {
                this.hoister.attachLoadListener(stagingIframe);
            }
        })();

        return wakePromise;
    }

    _commitStagingSwap(iframeId, stagingState) {
        if (!stagingState || stagingState.aborted || stagingState.committed) return null;
        stagingState.committed = true;

        if (stagingState.timeoutId) {
            clearTimeout(stagingState.timeoutId);
            stagingState.timeoutId = null;
        }
        if (stagingState.rafId !== null && typeof cancelAnimationFrame === 'function') {
            cancelAnimationFrame(stagingState.rafId);
            stagingState.rafId = null;
        }

        const entry = this.snapshots.get(iframeId);
        const stagingIframe = stagingState.iframe;
        if (!entry || entry.staging !== stagingState || !stagingIframe || !stagingIframe.parentNode) {
            if (stagingIframe) {
                this._teardownStagingIframe(stagingIframe, stagingState.onLoad);
            }
            if (stagingState.resolve) stagingState.resolve(null);
            return null;
        }

        if (stagingState.onLoad && typeof stagingIframe.removeEventListener === 'function') {
            stagingIframe.removeEventListener('load', stagingState.onLoad);
        }

        entry.state = 'SWAPPING_COMMIT';
        const frameReady = this._isFrameReadyForSnapshot(stagingIframe);
        const uiRestoredNow = frameReady ? this._restoreIframeUiAndScroll(stagingIframe, entry.record) : false;

        // Free space BEFORE promoting staging iframe so active count stays <= maxActiveSlots
        // (Only evict offscreen slots unless live visible count exceeds maxVisibleBurst)
        const maxVisibleBurst = Math.max(
            this.options.maxActiveSlots,
            Number(this.options.maxVisibleBurst ?? DEFAULT_MAX_VISIBLE_BURST)
        );
        while (this.liveSlots.size >= this.options.maxActiveSlots) {
            const victim = this._selectSingleEvictionVictim({
                allowEvictVisible: this.liveSlots.size >= maxVisibleBurst,
            });
            if (!victim) break;
            if (!this.dehydrateIframe(victim)) {
                this._forgetLiveIframe(victim);
                break;
            }
        }

        // Atomic same-frame reveal & Shadow host teardown (0 ms white flash, no reparent reload)
        if (typeof stagingIframe.removeAttribute === 'function') {
            stagingIframe.removeAttribute('data-st-staging-wake');
            if (stagingState.origStyle) {
                stagingIframe.setAttribute('style', stagingState.origStyle);
            } else {
                stagingIframe.removeAttribute('style');
            }
        } else if (stagingIframe.style) {
            stagingIframe.style.opacity = '1';
            stagingIframe.style.pointerEvents = 'auto';
        }

        this._detachSnapshotHostListeners(entry);
        if (entry.host) {
            if (typeof entry.host.remove === 'function') {
                entry.host.remove();
            } else if (entry.host.parentNode && typeof entry.host.parentNode.removeChild === 'function') {
                entry.host.parentNode.removeChild(entry.host);
            }
        }

        const seq = this.nextSeq++;
        const now = nowMs();
        const savedRecord = entry.record;
        const slot = {
            iframeId,
            mesId: savedRecord.mesId,
            seq,
            lastUsedAt: now,
            pinnedUntil: now + this.options.pinnedCooldownMs,
            isIntersecting: true,
            needsUiRestore: !uiRestoredNow,
            onLoad: null,
            onInteract: null,
            pendingTimer: null,
        };
        slot.onInteract = () => {
            const t = nowMs();
            slot.lastUsedAt = t;
            slot.pinnedUntil = t + this.options.pinnedCooldownMs;
        };
        slot.onLoad = () => {
            if (this._restoreIframeUiAndScroll(stagingIframe, savedRecord)) {
                slot.needsUiRestore = false;
            }
        };
        if (typeof stagingIframe.addEventListener === 'function') {
            stagingIframe.addEventListener('load', slot.onLoad);
            stagingIframe.addEventListener('pointerdown', slot.onInteract, { passive: true });
            stagingIframe.addEventListener('mouseenter', slot.onInteract, { passive: true });
        }
        if (this.intersectionObserver) {
            this.intersectionObserver.observe(stagingIframe);
        }

        this.liveSlots.set(stagingIframe, slot);
        this.snapshots.delete(iframeId);

        if (this.hoister && typeof this.hoister.applyHoistedAssetsToIframe === 'function') {
            this.hoister.attachLoadListener(stagingIframe);
            this.hoister.applyHoistedAssetsToIframe(stagingIframe);
        }
        if (this.compositorGuard && typeof this.compositorGuard.protectIframe === 'function') {
            this.compositorGuard.protectIframe(stagingIframe);
        }
        if (this.canvasThrottler && typeof this.canvasThrottler.attachToIframe === 'function') {
            this.canvasThrottler.attachToIframe(stagingIframe);
        }

        const elapsed = Number((nowMs() - stagingState.t0).toFixed(3));
        this.stats.rehydrationsTotal++;
        this.stats.autoWakesCompleted++;
        this.stats.lastRehydrateMs = elapsed;
        if (elapsed > this.stats.maxRehydrateMs) {
            this.stats.maxRehydrateMs = elapsed;
        }

        if (stagingState.resolve) stagingState.resolve(stagingIframe);
        return stagingIframe;
    }

    _teardownStagingIframe(iframe, onLoad) {
        if (!iframe) return;
        if (onLoad && typeof iframe.removeEventListener === 'function') {
            iframe.removeEventListener('load', onLoad);
        }
        if (this.canvasThrottler && typeof this.canvasThrottler.detachFromIframe === 'function') {
            this.canvasThrottler.detachFromIframe(iframe);
        }
        if (this.compositorGuard && typeof this.compositorGuard.unprotectIframe === 'function') {
            this.compositorGuard.unprotectIframe(iframe);
        }
        if (this.hoister && typeof this.hoister.cleanupSubtree === 'function') {
            this.hoister.cleanupSubtree(iframe);
        }
        try {
            if (iframe.contentWindow && typeof iframe.contentWindow.stop === 'function') {
                iframe.contentWindow.stop();
            }
        } catch (_) {}
        try {
            if (typeof iframe.removeAttribute === 'function') {
                iframe.removeAttribute('srcdoc');
            }
            iframe.src = 'about:blank';
        } catch (_) {}
        if (typeof iframe.remove === 'function') {
            iframe.remove();
        } else if (iframe.parentNode && typeof iframe.parentNode.removeChild === 'function') {
            iframe.parentNode.removeChild(iframe);
        }
    }

    /**
     * Cancels an in-flight `WAKING_STAGING` transition cleanly (`WAKING_STAGING -> COLD_SHADOW`)
     * and disposes the hidden staging `<iframe>` with `0` Document/Frame leaks.
     *
     * @param {string} iframeId
     * @param {string} [reason='aborted']
     * @returns {boolean}
     */
    abortAutoWake(iframeId, reason = 'aborted') {
        const entry = this.snapshots.get(iframeId);
        if (!entry) return false;
        if (entry.dwellTimer) {
            clearTimeout(entry.dwellTimer);
            entry.dwellTimer = null;
        }
        const staging = entry.staging;
        if (!staging || staging.aborted || staging.committed) {
            return false;
        }
        staging.aborted = true;
        if (staging.timeoutId) {
            clearTimeout(staging.timeoutId);
            staging.timeoutId = null;
        }
        if (staging.rafId !== null && typeof cancelAnimationFrame === 'function') {
            cancelAnimationFrame(staging.rafId);
            staging.rafId = null;
        }
        if (staging.iframe) {
            this._teardownStagingIframe(staging.iframe, staging.onLoad);
            staging.iframe = null;
        }
        entry.staging = null;
        entry.wakePromise = null;
        entry.state = 'COLD_SHADOW';
        this.stats.autoWakesAborted++;
        debugLog(`Aborted auto-wake for ${iframeId}: ${reason}`);
        if (staging.resolve) staging.resolve(null);
        return true;
    }

    /**
     * Rehydrates a hibernated Shadow DOM Snapshot synchronously back into a live `<iframe>`,
     * enforcing `maxActiveSlots` by dehydrating the LRU live slot first.
     *
     * @param {string|HTMLElement} hostOrIframeId
     * @returns {HTMLIFrameElement|null}
     */
    rehydrateSnapshot(hostOrIframeId) {
        if (typeof document === 'undefined') return null;

        let iframeId = typeof hostOrIframeId === 'string' ? hostOrIframeId : null;
        if (!iframeId && hostOrIframeId && typeof hostOrIframeId.getAttribute === 'function') {
            iframeId = hostOrIframeId.getAttribute('data-st-iframe-id');
        }
        if (!iframeId) return null;

        const entry = this.snapshots.get(iframeId);
        if (!entry) return null;

        if (entry.state === 'WAKING_STAGING') {
            this.abortAutoWake(iframeId, 'sync-rehydrate');
        }

        const t0 = nowMs();

        // Free space BEFORE mounting the restored iframe so active count stays <= maxActiveSlots
        while (this.liveSlots.size >= this.options.maxActiveSlots) {
            const victim = this._selectSingleEvictionVictim({ allowEvictVisible: true });
            if (!victim) break;
            if (!this.dehydrateIframe(victim)) {
                this._forgetLiveIframe(victim);
                break;
            }
        }

        const { host, restoreSpec, record } = entry;
        this._detachSnapshotHostListeners(entry);

        const iframe = document.createElement('iframe');
        for (const [attrName, attrVal] of Object.entries(restoreSpec.attrs || {})) {
            try {
                iframe.setAttribute(attrName, attrVal);
            } catch (_) {}
        }

        const seq = this.nextSeq++;
        const now = nowMs();
        const slot = {
            iframeId,
            mesId: record.mesId,
            seq,
            lastUsedAt: now,
            pinnedUntil: now + this.options.pinnedCooldownMs,
            isIntersecting: true,
            onLoad: null,
            onInteract: null,
            pendingTimer: null,
        };
        slot.onInteract = () => {
            const t = nowMs();
            slot.lastUsedAt = t;
            slot.pinnedUntil = t + this.options.pinnedCooldownMs;
        };
        slot.onLoad = () => {
            const doc = getAccessibleContentDocument(iframe);
            if (!doc) return;
            if (doc.body && record.uiState) {
                applyUiStateToRoot(doc.body, record.uiState, { isShadowSnapshot: false });
            }
            if (record.scrollTop > 0) {
                try {
                    if (doc.scrollingElement) doc.scrollingElement.scrollTop = record.scrollTop;
                    else if (doc.body) doc.body.scrollTop = record.scrollTop;
                } catch (_) {}
            }
        };

        if (typeof iframe.addEventListener === 'function') {
            iframe.addEventListener('load', slot.onLoad);
            iframe.addEventListener('pointerdown', slot.onInteract, { passive: true });
            iframe.addEventListener('mouseenter', slot.onInteract, { passive: true });
        }
        if (this.intersectionObserver) {
            this.intersectionObserver.observe(iframe);
        }

        this.liveSlots.set(iframe, slot);
        this.snapshots.delete(iframeId);

        if (host && host.parentNode && typeof host.parentNode.replaceChild === 'function') {
            host.parentNode.replaceChild(iframe, host);
        }

        if (restoreSpec.srcdoc) {
            iframe.srcdoc = restoreSpec.srcdoc;
        } else if (restoreSpec.src) {
            iframe.setAttribute('src', restoreSpec.src);
        }

        if (this.hoister && typeof this.hoister.applyHoistedAssetsToIframe === 'function') {
            this.hoister.attachLoadListener(iframe);
            this.hoister.applyHoistedAssetsToIframe(iframe);
        }
        if (this.compositorGuard && typeof this.compositorGuard.protectIframe === 'function') {
            this.compositorGuard.protectIframe(iframe);
        }
        if (this.canvasThrottler && typeof this.canvasThrottler.attachToIframe === 'function') {
            this.canvasThrottler.attachToIframe(iframe);
        }

        const elapsed = Number((nowMs() - t0).toFixed(3));
        this.stats.rehydrationsTotal++;
        this.stats.lastRehydrateMs = elapsed;
        if (elapsed > this.stats.maxRehydrateMs) {
            this.stats.maxRehydrateMs = elapsed;
        }

        return iframe;
    }

    _selectSingleEvictionVictim(opts = {}) {
        const now = nowMs();
        const allowEvictVisible = Boolean(opts && opts.allowEvictVisible);
        const activeMvhViewports = this._collectActiveMvhViewports();
        const visibleMesIds = new Set();
        for (const [, slot] of this.liveSlots.entries()) {
            if (slot.isIntersecting && slot.mesId >= 0) {
                visibleMesIds.add(slot.mesId);
            }
        }
        let bestIframe = null;
        let bestScore = Infinity;

        for (const [iframe, slot] of this.liveSlots.entries()) {
            const vp = this._getMvhViewport(iframe);
            if (vp && this._isHiddenMvhTab(iframe) && (activeMvhViewports.has(vp) || this._estimateIntersecting(vp))) {
                continue;
            }
            const isVisibleCohesive = Boolean(
                slot.isIntersecting || (slot.mesId >= 0 && visibleMesIds.has(slot.mesId))
            );
            if (!allowEvictVisible && isVisibleCohesive) {
                continue;
            }
            const isPinned = slot.pinnedUntil > now ? 1 : 0;
            const visible = slot.isIntersecting ? 1 : 0;
            const dist = this._computeViewportDistance(vp || iframe);
            // Higher score stays; lowest score is evicted
            const score =
                isPinned * 1e9 +
                visible * 1e6 -
                dist * 10 +
                slot.mesId +
                slot.lastUsedAt * 0.001;
            if (score < bestScore) {
                bestScore = score;
                bestIframe = iframe;
            }
        }
        return bestIframe;
    }

    setMaxActiveSlots(val) {
        const next = clampPoolSlots(val);
        this.options.maxActiveSlots = next;
        this.stats.maxActiveSlots = next;
        if (this.isEnabled) {
            this.reconcilePool();
        }
        return next;
    }

    setEnabled(enabled) {
        this.isEnabled = !!enabled;
        if (this.isEnabled) {
            this.scanExistingIframes();
            this.reconcilePool();
        }
    }

    getSnapshotRecord(iframeId) {
        const entry = this.snapshots.get(iframeId);
        return entry ? entry.record : null;
    }

    getStats() {
        return {
            isEnabled: this.isEnabled,
            activeLiveIframes: this.liveSlots.size,
            hibernatedSnapshots: this.snapshots.size,
            ...this.stats,
        };
    }

    clearSnapshots() {
        for (const iframe of Array.from(this.liveSlots.keys())) {
            this._forgetLiveIframe(iframe);
        }
        this.liveSlots.clear();
        for (const [iframeId, entry] of Array.from(this.snapshots.entries())) {
            this.abortAutoWake(iframeId, 'clear-snapshots');
            this._detachSnapshotHostListeners(entry);
        }
        this.snapshots.clear();
    }

    destroy() {
        this.isEnabled = false;
        this.isScrolling = false;
        if (this.unifiedUnsubscribe) {
            this.unifiedUnsubscribe();
            this.unifiedUnsubscribe = null;
        }
        if (this.mutationObserver) {
            this.mutationObserver.disconnect();
            this.mutationObserver = null;
        }
        if (this.intersectionObserver) {
            this.intersectionObserver.disconnect();
            this.intersectionObserver = null;
        }
        if (this.scrollTimer) {
            clearTimeout(this.scrollTimer);
            this.scrollTimer = null;
        }
        if (this.reconcileTimer) {
            clearTimeout(this.reconcileTimer);
            this.reconcileTimer = null;
        }
        if (this.container && this.scrollHandler && typeof this.container.removeEventListener === 'function') {
            this.container.removeEventListener('scroll', this.scrollHandler);
            this.scrollHandler = null;
        }
        if (this.tailwindUnsubscribe) {
            this.tailwindUnsubscribe();
            this.tailwindUnsubscribe = null;
        }

        for (const iframe of Array.from(this.liveSlots.keys())) {
            this._forgetLiveIframe(iframe);
        }
        this.liveSlots.clear();

        for (const [iframeId, entry] of Array.from(this.snapshots.entries())) {
            this.abortAutoWake(iframeId, 'destroy');
            this._detachSnapshotHostListeners(entry);
        }
        this.snapshots.clear();
        this.shadowShellSheet = null;
    }
}

export {
    IframePoolManager,
    SHADOW_SHELL_CSS,
    clampPoolSlots,
    isPoolEligibleIframe,
    captureCanvasSnapshots,
    extractStaticSnapshotBody,
};
