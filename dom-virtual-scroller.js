/**
 * DOM Virtual Scroller for SillyTavern Chat Container.
 * Restricts active rendered DOM elements to a 15-20 message window inside the viewport.
 * Uses ResizeObserver + dynamic running height average + Scroll Anchoring (D33)
 * and subscribes to UnifiedChatObserver to eliminate layout thrashing & reflows.
 */

const MAX_ESTIMATE_SAMPLE_HEIGHT = 800;

function debugLog(message, ...args) {
    if (typeof window !== 'undefined' && window.__ST_RUST_DEBUG) {
        console.debug(`[ST-Rust] ${message}`, ...args);
    }
}

/**
 * VirtualScroller manages high-performance DOM mounting/unmounting for chat messages.
 */
class VirtualScroller {
    /**
     * @param {string} containerSelector - CSS selector for chat message container
     * @param {Object} options - Configuration options
     * @param {number} [options.maxVisibleItems=18] - Maximum number of message nodes rendered simultaneously
     * @param {number} [options.bufferRatio=1.2] - Viewport buffer multiplier for smooth scrolling
     * @param {number} [options.estimatedItemHeight=120] - Fallback height estimate in pixels
     */
    constructor(containerSelector = '#chat', options = {}) {
        this.containerSelector = containerSelector;
        this.container = null;
        this.maxVisibleItems = options.maxVisibleItems || 18;
        this.bufferRatio = options.bufferRatio || 1.2;
        this.estimatedItemHeight = options.estimatedItemHeight || 120;
        this.dynamicEstimatedHeight = this.estimatedItemHeight;
        this.domVirtualMode = options.domVirtualMode === 'content-visibility' ? 'content-visibility' : 'detach';
        this.unifiedObserver = options.unifiedObserver || null;
        this.unifiedUnsubscribe = null;

        this.heightCache = new Map();
        this.measuredHeightSum = 0;
        this.measuredHeightCount = 0;
        this.messageNodes = new Map();
        this.detachedNodes = new Set();
        this.detachedSides = new Map();
        this.observedMesNodes = new WeakSet();
        this.totalMessages = 0;

        this.spacerTop = null;
        this.spacerBottom = null;

        this.resizeObserver = null;
        this.observer = null;
        this.scrollHandler = null;
        this.interactionHandler = null;
        this._lastInteractedMes = null;
        this.prevOverflowAnchor = null;

        this.isTicking = false;
        this.isEnabled = true;
        this.isInternalMutation = false;
        this.pendingBottomAnchor = false;
        this.deferDetachUntilChatReady = false;
        this._deferDetachTimer = null;
        this.lastScrollTop = 0;
        this.visibleRange = { start: 0, end: 0 };
        this.protectedIframeCount = 0;
        this.scrollAnchoringAdjustments = 0;
        this.syncMeasureCalls = 0;
        this._updateScheduled = false;
        this.onChatCleared = typeof options.onChatCleared === 'function' ? options.onChatCleared : null;
    }

    /**
     * Checks whether a message element hosts an active <iframe> (e.g., JS-Slash-Runner srcdoc HUD).
     * Removing a live iframe node from DOM destroys its browsing context and forces a full reload.
     *
     * @param {Element|Object} node
     * @returns {boolean}
     */
    containsActiveIframe(node) {
        if (!node) return false;
        if (node.tagName === 'IFRAME') return true;
        if (typeof node.querySelector === 'function' && node.querySelector('iframe')) {
            return true;
        }
        const kids = node.children || node.childNodes;
        if (kids && kids.length) {
            for (let i = 0; i < kids.length; i++) {
                if (this.containsActiveIframe(kids[i])) return true;
            }
        }
        return false;
    }

    /**
     * Checks whether the virtual spacer is still mounted directly inside `this.container`.
     */
    _isSpacerAttached(spacer) {
        if (!spacer || !this.container) return false;
        if (spacer.parentNode !== this.container) return false;
        if (typeof this.container.contains === 'function') {
            return this.container.contains(spacer);
        }
        if (this.container.children && typeof this.container.children.length === 'number') {
            for (let i = 0; i < this.container.children.length; i++) {
                if (this.container.children[i] === spacer) return true;
            }
            return false;
        }
        return true;
    }

    /**
     * Executes DOM mutations from VirtualScroller while discarding synchronous
     * MutationObserver records so Blink does not re-trigger `onDomMutated` on microtasks.
     */
    _runInternalMutation(fn) {
        const exec = () => {
            this.isInternalMutation = true;
            try {
                return fn();
            } finally {
                if (this.observer && typeof this.observer.takeRecords === 'function') {
                    this.observer.takeRecords();
                }
                this.isInternalMutation = false;
            }
        };
        if (this.unifiedObserver && typeof this.unifiedObserver.suppressInternal === 'function') {
            return this.unifiedObserver.suppressInternal(exec);
        }
        return exec();
    }

    /**
     * Ensures top/bottom virtual spacers are attached inside the container at exact boundary positions.
     */
    _ensureSpacers() {
        if (!this.container || typeof document === 'undefined') return;
        this._runInternalMutation(() => {
            if (!this.spacerTop) {
                this.spacerTop = document.createElement('div');
                this.spacerTop.className = 'st-virtual-spacer-top';
                this.spacerTop.style.cssText = 'width: 100%; height: 0px; pointer-events: none; margin: 0; padding: 0;';
            }
            const topAttached = this._isSpacerAttached(this.spacerTop);
            const firstChild = this.container.firstElementChild || (this.container.children && this.container.children[0]) || null;
            if (!topAttached || firstChild !== this.spacerTop) {
                if (topAttached && typeof this.spacerTop.remove === 'function') {
                    this.spacerTop.remove();
                }
                this.container.prepend(this.spacerTop);
            }

            if (!this.spacerBottom) {
                this.spacerBottom = document.createElement('div');
                this.spacerBottom.className = 'st-virtual-spacer-bottom';
                this.spacerBottom.style.cssText = 'width: 100%; height: 0px; pointer-events: none; margin: 0; padding: 0;';
            }
            const bottomAttached = this._isSpacerAttached(this.spacerBottom);
            const kids = this.container.children;
            const lastChild = this.container.lastElementChild || (kids && kids.length > 0 ? kids[kids.length - 1] : null);
            if (!bottomAttached || lastChild !== this.spacerBottom) {
                if (bottomAttached && typeof this.spacerBottom.remove === 'function') {
                    this.spacerBottom.remove();
                }
                this.container.appendChild(this.spacerBottom);
            }
        });
    }

    /**
     * Marks the start of a new chat load so initial DOM insertion anchors to the bottom
     * and defers offscreen detachment until post-`CHAT_CHANGED` sync (`rAF`) completes,
     * allowing third-party extensions to inspect all `.mes` nodes during `CHAT_CHANGED`.
     */
    beginChatLoad() {
        this.pendingBottomAnchor = true;
        this.deferDetachUntilChatReady = true;
        this.lastScrollTop = 0;
        if (this._deferDetachTimer !== null) {
            clearTimeout(this._deferDetachTimer);
            this._deferDetachTimer = null;
        }
        this._deferDetachTimer = setTimeout(() => {
            this._deferDetachTimer = null;
            if (this.deferDetachUntilChatReady) {
                this.finishChatLoad({ triggerUpdate: true });
            }
        }, 5000);
        if (this._deferDetachTimer && typeof this._deferDetachTimer.unref === 'function') {
            this._deferDetachTimer.unref();
        }
    }

    /**
     * Releases the post-`CHAT_CHANGED` detach deferral once third-party `CHAT_CHANGED` listeners finish.
     *
     * @param {Object} [options={}]
     * @param {boolean} [options.triggerUpdate=false]
     */
    finishChatLoad({ triggerUpdate = false } = {}) {
        if (this._deferDetachTimer !== null) {
            clearTimeout(this._deferDetachTimer);
            this._deferDetachTimer = null;
        }
        const wasDeferred = this.deferDetachUntilChatReady;
        this.deferDetachUntilChatReady = false;
        if (triggerUpdate && wasDeferred && this.isEnabled && this.container) {
            this.update();
        }
    }

    /**
     * Re-attaches valid detached message nodes back into `#chat` in ascending `mesid` order.
     */
    _restoreDetachedNodesToDom() {
        if (!this.container || this.detachedNodes.size === 0) return;
        const domMesNodes = Array.from(this.container.querySelectorAll('.mes'));
        if (domMesNodes.length === 0) return;

        this._ensureSpacers();
        const existingByMesId = new Map();
        for (const node of domMesNodes) {
            const raw = node && typeof node.getAttribute === 'function' ? node.getAttribute('mesid') : null;
            const mesId = raw !== null ? parseInt(raw, 10) : NaN;
            if (!isNaN(mesId)) existingByMesId.set(mesId, node);
        }

        const combined = [];
        for (const [id, node] of existingByMesId.entries()) {
            combined.push({ id, node });
        }
        for (const node of this.detachedNodes) {
            if (!node) continue;
            if (typeof node.removeAttribute === 'function') {
                node.removeAttribute('data-st-virtual-detached');
            }
            const raw = typeof node.getAttribute === 'function' ? node.getAttribute('mesid') : null;
            const mesId = raw !== null ? parseInt(raw, 10) : NaN;
            if (!isNaN(mesId) && !existingByMesId.has(mesId) && node.parentNode !== this.container) {
                combined.push({ id: mesId, node });
                existingByMesId.set(mesId, node);
            }
        }
        if (combined.length === domMesNodes.length) return;

        combined.sort((a, b) => a.id - b.id);
        this._runInternalMutation(() => {
            let nextRef = this.spacerBottom;
            for (let i = combined.length - 1; i >= 0; i--) {
                const entry = combined[i];
                if (entry.node.parentNode !== this.container) {
                    this.container.insertBefore(entry.node, nextRef);
                }
                nextRef = entry.node;
            }
        });
    }

    /**
     * Clears tracked message Maps and spacer state.
     * If `#chat` still holds `.mes` nodes (and `forceClear` is not set), safely restores
     * valid `detachedNodes` back to DOM in ascending `mesid` order first so no messages are orphaned.
     *
     * @param {Object} [options={}]
     * @param {boolean} [options.forceClear=false]
     */
    reset(options = {}) {
        const forceClear = Boolean(options && options.forceClear);
        const domMesNodes = this.container
            ? Array.from(this.container.querySelectorAll('.mes'))
            : [];

        if (!forceClear && domMesNodes.length > 0 && this.detachedNodes.size > 0) {
            this._restoreDetachedNodesToDom();
        } else {
            for (const node of this.detachedNodes) {
                if (node && typeof node.removeAttribute === 'function') {
                    node.removeAttribute('data-st-virtual-detached');
                }
            }
        }

        for (const node of this.messageNodes.values()) {
            this._unobserveMessageResize(node);
            this._clearContentVisibility(node);
        }
        this.messageNodes.clear();
        this.heightCache.clear();
        this.measuredHeightSum = 0;
        this.measuredHeightCount = 0;
        this.dynamicEstimatedHeight = this.estimatedItemHeight;
        this.detachedNodes.clear();
        this.detachedSides.clear();
        this.protectedIframeCount = 0;
        if (this.spacerTop) this.spacerTop.style.height = '0px';
        if (this.spacerBottom) this.spacerBottom.style.height = '0px';
        this._ensureSpacers();

        const remainingMes = this.container
            ? Array.from(this.container.querySelectorAll('.mes'))
            : [];
        this.totalMessages = remainingMes.length;
        if (remainingMes.length === 0) {
            this.visibleRange = { start: 0, end: 0 };
            this.pendingBottomAnchor = true;
            this.lastScrollTop = 0;
        } else {
            const ids = remainingMes
                .map((n) => parseInt(n.getAttribute && n.getAttribute('mesid'), 10))
                .filter((id) => !isNaN(id))
                .sort((a, b) => a - b);
            this.visibleRange = ids.length > 0
                ? { start: ids[0], end: ids[ids.length - 1] }
                : { start: 0, end: 0 };
        }
        debugLog('DOM Virtual Scroller state reset.');
    }

    /**
     * Initializes DOM elements, mutation observer, and scroll event listeners.
     */
    init() {
        if (typeof document === 'undefined') return;

        this.container = document.querySelector(this.containerSelector);
        if (!this.container) {
            setTimeout(() => this.init(), 500);
            return;
        }

        const existingMes = this.container.querySelectorAll('.mes');
        this.pendingBottomAnchor = existingMes.length === 0;

        this._ensureSpacers();
        if (this.container.style && this.prevOverflowAnchor === null) {
            this.prevOverflowAnchor = this.container.style.overflowAnchor || '';
            this.container.style.overflowAnchor = 'none';
        }
        this.scrollHandler = () => this.onScroll();
        this.container.addEventListener('scroll', this.scrollHandler, { passive: true });
        this.interactionHandler = (ev) => this._recordUserInteraction(ev);
        if (typeof this.container.addEventListener === 'function') {
            this.container.addEventListener('pointerdown', this.interactionHandler, { capture: true, passive: true });
            this.container.addEventListener('click', this.interactionHandler, { capture: true, passive: true });
        }

        if (typeof ResizeObserver !== 'undefined' && !this.resizeObserver) {
            this.resizeObserver = new ResizeObserver((entries) => this._onResizeEntries(entries));
        }

        if (this.unifiedObserver && typeof this.unifiedObserver.subscribe === 'function') {
            if (!this.unifiedUnsubscribe) {
                this.unifiedUnsubscribe = this.unifiedObserver.subscribe('virtual-scroller', (batch) => {
                    this.handleUnifiedBatch(batch);
                });
            }
        } else if (typeof MutationObserver !== 'undefined') {
            this.observer = new MutationObserver((mutations) => this.onDomMutated(mutations));
            this.observer.observe(this.container, { childList: true, subtree: false });
        }

        debugLog('DOM Virtual Scroller initialized (ResizeObserver + Scroll Anchoring, 120Hz frame guard).');
        this.update();
    }

    handleUnifiedBatch(batch) {
        if (this.isInternalMutation || !batch) return;
        if (batch.chatCleared) {
            this.onDomMutated([]);
            return;
        }
        const added = Array.isArray(batch.addedMessages) ? batch.addedMessages : [];
        const removed = Array.isArray(batch.removedMessages) ? batch.removedMessages : [];
        if (added.length > 0 || removed.length > 0) {
            this.onDomMutated([{
                type: 'childList',
                addedNodes: added,
                removedNodes: removed,
            }]);
        }
    }

    _recordMeasuredHeight(mesId, newHeight) {
        if (!Number.isFinite(newHeight) || newHeight <= 0) return undefined;
        const prev = this.heightCache.get(mesId);
        const sample = Math.min(newHeight, MAX_ESTIMATE_SAMPLE_HEIGHT);
        if (prev === undefined) {
            this.measuredHeightCount++;
            this.measuredHeightSum += sample;
        } else {
            const prevSample = Math.min(prev, MAX_ESTIMATE_SAMPLE_HEIGHT);
            this.measuredHeightSum += (sample - prevSample);
        }
        this.heightCache.set(mesId, newHeight);
        if (this.measuredHeightCount > 0) {
            this.dynamicEstimatedHeight = Math.max(
                40,
                Math.round(this.measuredHeightSum / this.measuredHeightCount)
            );
        }
        return prev;
    }

    _observeMessageResize(node) {
        if (!this.resizeObserver || !node || this.observedMesNodes.has(node)) return;
        try {
            this.resizeObserver.observe(node);
            this.observedMesNodes.add(node);
        } catch (_) {}
    }

    _unobserveMessageResize(node) {
        if (!this.resizeObserver || !node || !this.observedMesNodes.has(node)) return;
        try {
            this.resizeObserver.unobserve(node);
        } catch (_) {}
        this.observedMesNodes.delete(node);
    }

    _scheduleAsyncUpdate() {
        if (this._updateScheduled || !this.isEnabled) return;
        this._updateScheduled = true;
        const run = () => {
            this._updateScheduled = false;
            if (this.isEnabled) {
                this.update();
            }
        };
        if (typeof requestAnimationFrame === 'function') {
            requestAnimationFrame(run);
        } else {
            Promise.resolve().then(run);
        }
    }

    _recordUserInteraction(ev) {
        const rawTarget = ev && ev.target;
        if (!rawTarget) return;
        let mesNode = null;
        if (typeof rawTarget.closest === 'function') {
            const candidate = rawTarget.closest('.mes');
            if (candidate && typeof candidate.getAttribute === 'function' && candidate.getAttribute('mesid') !== null) {
                mesNode = candidate;
            }
        }
        if (!mesNode) {
            let cur = rawTarget;
            while (cur && cur !== this.container) {
                if (typeof cur.getAttribute === 'function' && cur.getAttribute('mesid') !== null) {
                    mesNode = cur;
                    break;
                }
                cur = cur.parentNode;
            }
        }
        if (!mesNode || typeof mesNode.getAttribute !== 'function') return;
        const mesId = parseInt(mesNode.getAttribute('mesid'), 10);
        if (!Number.isNaN(mesId)) {
            this._lastInteractedMes = { mesId, at: Date.now() };
        }
    }

    _resolveMessageTop(target, mesId, itemTopById) {
        if (target && target.parentNode === this.container && target.offsetParent && typeof target.offsetTop === 'number') {
            if (target.offsetParent === this.container) {
                return target.offsetTop;
            }
            if (
                this.container.offsetParent &&
                target.offsetParent === this.container.offsetParent &&
                typeof this.container.offsetTop === 'number'
            ) {
                return target.offsetTop - this.container.offsetTop;
            }
        }
        return itemTopById.get(mesId);
    }

    _onResizeEntries(entries) {
        if (!entries || entries.length === 0 || !this.container) return;

        const scrollTop = this.container.scrollTop || 0;
        const sortedMesIds = Array.from(this.messageNodes.keys()).sort((a, b) => a - b);
        const itemTopById = new Map();
        let accTop = 0;
        for (let i = 0; i < sortedMesIds.length; i++) {
            const id = sortedMesIds[i];
            itemTopById.set(id, accTop);
            accTop += this.heightCache.get(id) || this.dynamicEstimatedHeight;
        }

        const activeEl = typeof document !== 'undefined' ? document.activeElement : null;
        const nowTs = Date.now();
        let scrollTopDelta = 0;
        let anyChanged = false;

        for (let i = 0; i < entries.length; i++) {
            const entry = entries[i];
            const target = entry && entry.target;
            if (!target || typeof target.getAttribute !== 'function') continue;
            const rawMes = target.getAttribute('mesid');
            if (rawMes === null) continue;
            const mesId = parseInt(rawMes, 10);
            if (isNaN(mesId)) continue;

            let newHeight = 0;
            if (entry.borderBoxSize && entry.borderBoxSize.length > 0 && typeof entry.borderBoxSize[0].blockSize === 'number') {
                newHeight = entry.borderBoxSize[0].blockSize;
            } else if (entry.contentRect && typeof entry.contentRect.height === 'number') {
                newHeight = entry.contentRect.height;
            }
            if (!Number.isFinite(newHeight) || newHeight <= 0) continue;

            const prevHeight = this._recordMeasuredHeight(mesId, newHeight);
            if (prevHeight !== undefined) {
                const delta = newHeight - prevHeight;
                if (delta !== 0) {
                    anyChanged = true;
                    const resolvedTop = this._resolveMessageTop(target, mesId, itemTopById);
                    const isStrictlyAboveViewport = resolvedTop !== undefined
                        ? (resolvedTop + prevHeight) <= scrollTop + 2
                        : Boolean(this.visibleRange && mesId < this.visibleRange.start);
                    const targetHasFocus = Boolean(
                        activeEl &&
                        typeof target.contains === 'function' &&
                        (target === activeEl || target.contains(activeEl))
                    );
                    const isActivelyInteracted = targetHasFocus || Boolean(
                        this._lastInteractedMes &&
                        this._lastInteractedMes.mesId === mesId &&
                        (nowTs - this._lastInteractedMes.at) < 2000
                    );
                    if (!this.pendingBottomAnchor && scrollTop > 0 && isStrictlyAboveViewport && !isActivelyInteracted) {
                        scrollTopDelta += delta;
                    }
                }
            } else {
                anyChanged = true;
            }
        }

        if (scrollTopDelta !== 0 && !this.pendingBottomAnchor && this.container && (this.container.scrollTop || 0) > 0) {
            this.container.scrollTop = Math.max(0, this.container.scrollTop + scrollTopDelta);
            this.lastScrollTop = this.container.scrollTop;
            this.scrollAnchoringAdjustments++;
        }

        if (anyChanged && this.isEnabled) {
            this._scheduleAsyncUpdate();
        }
    }

    /**
     * Throttles scroll updates via requestAnimationFrame.
     */
    onScroll() {
        if (!this.isEnabled) return;
        if (this.container && (this.container.scrollTop || 0) > 0) {
            this.pendingBottomAnchor = false;
            this.lastScrollTop = this.container.scrollTop;
        }
        if (!this.isTicking) {
            requestAnimationFrame(() => {
                this.update();
                this.isTicking = false;
            });
            this.isTicking = true;
        }
    }

    /**
     * Reconciles external DOM changes (clearChat(), deleteMessage(), or new messages).
     *
     * @param {MutationRecord[]} [mutations=[]]
     */
    onDomMutated(mutations = []) {
        if (this.isInternalMutation) return;

        const spacersDetached = Boolean(this.spacerTop && !this._isSpacerAttached(this.spacerTop));
        const currentDomMes = this.container ? this.container.querySelectorAll('.mes') : [];

        // If SillyTavern clearChat() ran $('#chat').children().remove(), spacers were detached too.
        if (spacersDetached) {
            this.reset({ forceClear: currentDomMes.length === 0 });
            if (currentDomMes.length === 0 && this.onChatCleared) {
                try { this.onChatCleared(); } catch (_) {}
            }
        } else {
            if (Array.isArray(mutations) && mutations.length > 0) {
                for (const m of mutations) {
                    if (!m.removedNodes || m.removedNodes.length === 0) continue;
                    for (const removed of m.removedNodes) {
                        if (this.detachedNodes.has(removed)) continue;
                        const mesAttr = removed && removed.getAttribute ? removed.getAttribute('mesid') : null;
                        if (mesAttr !== null) {
                            const mesId = parseInt(mesAttr, 10);
                            if (!isNaN(mesId) && this.messageNodes.get(mesId) === removed) {
                                this._unobserveMessageResize(removed);
                                this.messageNodes.delete(mesId);
                                const prev = this.heightCache.get(mesId);
                                if (prev !== undefined) {
                                    this.measuredHeightSum = Math.max(0, this.measuredHeightSum - Math.min(prev, MAX_ESTIMATE_SAMPLE_HEIGHT));
                                    this.measuredHeightCount = Math.max(0, this.measuredHeightCount - 1);
                                }
                                this.heightCache.delete(mesId);
                            }
                        }
                    }
                }
            }
            if (currentDomMes.length === 0 && (this.messageNodes.size > 0 || this.detachedNodes.size > 0)) {
                this.reset({ forceClear: true });
                if (this.onChatCleared) {
                    try { this.onChatCleared(); } catch (_) {}
                }
            }
        }

        // Only run layout measurement/reconciliation when actual `.mes` nodes changed or spacers detached.
        let relevantChange = !Array.isArray(mutations) || mutations.length === 0 || (this.spacerTop && !this._isSpacerAttached(this.spacerTop));
        if (!relevantChange && Array.isArray(mutations)) {
            const isRelevantNode = (n) => Boolean(
                n && (n.nodeType === 1 || (n.nodeType === undefined && typeof n.getAttribute === 'function')) && (
                    (n.classList && n.classList.contains('mes')) ||
                    (typeof n.getAttribute === 'function' && n.getAttribute('mesid') !== null)
                )
            );
            for (const m of mutations) {
                if (m.addedNodes) {
                    for (const n of m.addedNodes) {
                        if (isRelevantNode(n)) { relevantChange = true; break; }
                    }
                }
                if (relevantChange) break;
                if (m.removedNodes) {
                    for (const n of m.removedNodes) {
                        if (!this.detachedNodes.has(n) && isRelevantNode(n)) { relevantChange = true; break; }
                    }
                }
                if (relevantChange) break;
            }
        }

        if (!relevantChange) return;

        this.measureElements();
        if (this.isEnabled) {
            this.update();
        }
    }

    /**
     * Registers message elements for asynchronous `ResizeObserver` height tracking.
     * Falls back to one-shot `getBoundingClientRect` only when `ResizeObserver` is unavailable (e.g. Node unit tests).
     */
    measureElements() {
        if (!this.container) return;
        const nodes = this.container.querySelectorAll('.mes');
        nodes.forEach(node => {
            const rawMes = node && typeof node.getAttribute === 'function' ? node.getAttribute('mesid') : null;
            const mesId = rawMes !== null ? parseInt(rawMes, 10) : NaN;
            if (isNaN(mesId)) return;

            if (this.resizeObserver) {
                this._observeMessageResize(node);
            } else if (!this.heightCache.has(mesId) && typeof node.getBoundingClientRect === 'function') {
                this.syncMeasureCalls++;
                const rect = node.getBoundingClientRect();
                if (rect && rect.height > 0) {
                    this._recordMeasuredHeight(mesId, rect.height);
                }
            }
        });
    }

    /**
     * Synchronizes tracked message nodes against external removals / chat clears.
     */
    _syncTrackedNodes(allMesNodes) {
        if (this.spacerTop && !this._isSpacerAttached(this.spacerTop)) {
            if (allMesNodes.length === 0) {
                this.reset({ forceClear: true });
            } else {
                this._ensureSpacers();
            }
        } else {
            for (const [mesId, trackedNode] of this.messageNodes.entries()) {
                if (trackedNode.parentNode !== this.container && !this.detachedNodes.has(trackedNode)) {
                    this._unobserveMessageResize(trackedNode);
                    this.messageNodes.delete(mesId);
                    const prev = this.heightCache.get(mesId);
                    if (prev !== undefined) {
                        this.measuredHeightSum = Math.max(0, this.measuredHeightSum - Math.min(prev, MAX_ESTIMATE_SAMPLE_HEIGHT));
                        this.measuredHeightCount = Math.max(0, this.measuredHeightCount - 1);
                    }
                    this.heightCache.delete(mesId);
                }
            }
        }

        allMesNodes.forEach(node => {
            const mesId = parseInt(node.getAttribute('mesid'), 10);
            if (!isNaN(mesId)) {
                const prevNode = this.messageNodes.get(mesId);
                if (prevNode && prevNode !== node) {
                    this._unobserveMessageResize(prevNode);
                    this.detachedNodes.delete(prevNode);
                    const prev = this.heightCache.get(mesId);
                    if (prev !== undefined) {
                        this.measuredHeightSum = Math.max(0, this.measuredHeightSum - Math.min(prev, MAX_ESTIMATE_SAMPLE_HEIGHT));
                        this.measuredHeightCount = Math.max(0, this.measuredHeightCount - 1);
                    }
                    this.heightCache.delete(mesId);
                }
                this.messageNodes.set(mesId, node);
                this.detachedNodes.delete(node);
                if (typeof node.removeAttribute === 'function') {
                    node.removeAttribute('data-st-virtual-detached');
                }
                if (this.resizeObserver) {
                    this._observeMessageResize(node);
                } else if (!this.heightCache.has(mesId) && typeof node.getBoundingClientRect === 'function') {
                    this.syncMeasureCalls++;
                    const h = node.getBoundingClientRect().height;
                    if (h > 0) this._recordMeasuredHeight(mesId, h);
                }
            }
        });
    }

    /**
     * Recalculates visible message range and updates spacers and mounted nodes.
     */
    update() {
        if (!this.container || !this.isEnabled) return;

        const allMesNodes = Array.from(this.container.querySelectorAll('.mes'));
        if (this.spacerTop && !this._isSpacerAttached(this.spacerTop)) {
            if (allMesNodes.length === 0) {
                this.reset({ forceClear: true });
                return;
            }
            this._ensureSpacers();
        }

        if (allMesNodes.length <= this.maxVisibleItems && this.messageNodes.size === 0) {
            this._ensureSpacers();
            if (this.spacerTop) this.spacerTop.style.height = '0px';
            if (this.spacerBottom) this.spacerBottom.style.height = '0px';
            this.totalMessages = allMesNodes.length;
            if (allMesNodes.length > 0) {
                const ids = allMesNodes
                    .map((n) => parseInt(n.getAttribute && n.getAttribute('mesid'), 10))
                    .filter((id) => !isNaN(id))
                    .sort((a, b) => a - b);
                this.visibleRange = ids.length > 0
                    ? { start: ids[0], end: ids[ids.length - 1] }
                    : { start: 0, end: 0 };
            } else {
                this.visibleRange = { start: 0, end: 0 };
            }
            return;
        }

        this._ensureSpacers();
        this._syncTrackedNodes(allMesNodes);

        const sortedMesIds = Array.from(this.messageNodes.keys()).sort((a, b) => a - b);
        const totalCount = sortedMesIds.length;
        this.totalMessages = totalCount;

        if (totalCount === 0) {
            if (this.spacerTop) this.spacerTop.style.height = '0px';
            if (this.spacerBottom) this.spacerBottom.style.height = '0px';
            this.visibleRange = { start: 0, end: 0 };
            return;
        }

        const scrollTop = this.container.scrollTop || 0;
        const clientHeight = this.container.clientHeight || 800;
        if (scrollTop > 0) {
            this.pendingBottomAnchor = false;
            this.lastScrollTop = scrollTop;
        }

        const buffer = clientHeight * this.bufferRatio;
        const viewportTop = Math.max(0, scrollTop - buffer);
        const viewportBottom = scrollTop + clientHeight + buffer;

        let accumulatedHeight = 0;
        let startIndex = 0;
        let endIndex = totalCount - 1;
        let foundStart = false;

        const heights = new Array(totalCount);
        for (let i = 0; i < totalCount; i++) {
            const mesId = sortedMesIds[i];
            const h = this.heightCache.get(mesId) || this.dynamicEstimatedHeight;
            heights[i] = h;

            const itemTop = accumulatedHeight;
            const itemBottom = accumulatedHeight + h;
            accumulatedHeight += h;

            if (!foundStart && itemBottom >= viewportTop) {
                startIndex = i;
                foundStart = true;
            }

            if (itemTop <= viewportBottom) {
                endIndex = i;
            }
        }

        if (endIndex < startIndex) {
            endIndex = startIndex;
        }

        const effectiveScrollHeight = Math.max(this.container.scrollHeight || 0, accumulatedHeight);
        const bottomThreshold = Math.max(300, clientHeight * 0.5);
        const isNearBottom = scrollTop > 0 && (effectiveScrollHeight - scrollTop - clientHeight) < bottomThreshold;

        if (totalCount <= this.maxVisibleItems) {
            startIndex = 0;
            endIndex = totalCount - 1;
        } else if ((this.pendingBottomAnchor && scrollTop === 0) || isNearBottom) {
            endIndex = totalCount - 1;
            startIndex = Math.max(0, endIndex - this.maxVisibleItems + 1);
        } else {
            const windowSize = endIndex - startIndex + 1;
            if (windowSize > this.maxVisibleItems) {
                endIndex = Math.min(totalCount - 1, startIndex + this.maxVisibleItems - 1);
            } else if (windowSize < this.maxVisibleItems) {
                // Keep a balanced node buffer when super-tall messages (e.g. 6000px+ HUDs) span the viewport
                const missing = Math.min(this.maxVisibleItems, totalCount) - windowSize;
                const addBefore = startIndex === 0 ? 0 : Math.min(startIndex, Math.floor(missing / 2));
                startIndex -= addBefore;
                const remainingAfter = missing - addBefore;
                const addAfter = Math.min(totalCount - 1 - endIndex, remainingAfter);
                endIndex += addAfter;
                const leftover = remainingAfter - addAfter;
                if (leftover > 0 && startIndex > 0) {
                    startIndex = Math.max(0, startIndex - leftover);
                }
            }
        }

        const useContentVisibility = this.domVirtualMode === 'content-visibility';
        const deferDetachDuringLoad = this.deferDetachUntilChatReady && !useContentVisibility;
        let topSpacerHeight = 0;
        let bottomSpacerHeight = 0;
        if (!useContentVisibility && !deferDetachDuringLoad) {
            for (let i = 0; i < totalCount; i++) {
                const node = this.messageNodes.get(sortedMesIds[i]);
                if (!node) continue;
                const isVisible = (i >= startIndex && i <= endIndex);
                if (!isVisible && !this.containsActiveIframe(node)) {
                    if (i < startIndex) topSpacerHeight += heights[i] || this.dynamicEstimatedHeight;
                    else if (i > endIndex) bottomSpacerHeight += heights[i] || this.dynamicEstimatedHeight;
                }
            }
        }

        const nextTopCss = `${topSpacerHeight}px`;
        const nextBottomCss = `${bottomSpacerHeight}px`;
        if (this.spacerTop && this.spacerTop.style.height !== nextTopCss) {
            this.spacerTop.style.height = nextTopCss;
        }
        if (this.spacerBottom && this.spacerBottom.style.height !== nextBottomCss) {
            this.spacerBottom.style.height = nextBottomCss;
        }

        let protectedIframes = 0;

        this._runInternalMutation(() => {
            // Walk in reverse so visible nodes inserted dynamically maintain strict ascending mesid order.
            let nextMountedRef = this.spacerBottom;
            for (let i = totalCount - 1; i >= 0; i--) {
                const mesId = sortedMesIds[i];
                const node = this.messageNodes.get(mesId);
                if (!node) continue;

                const isVisible = (i >= startIndex && i <= endIndex);
                const isInDom = node.parentNode === this.container;

                if (isVisible || deferDetachDuringLoad) {
                    this._clearContentVisibility(node);
                    this.detachedSides.delete(node);
                    if (!isInDom) {
                        this.detachedNodes.delete(node);
                        if (typeof node.removeAttribute === 'function') {
                            node.removeAttribute('data-st-virtual-detached');
                        }
                        this.container.insertBefore(node, nextMountedRef);
                    }
                    if (!isVisible && this.containsActiveIframe(node)) {
                        protectedIframes++;
                    }
                    nextMountedRef = node;
                } else if (useContentVisibility) {
                    this.detachedSides.delete(node);
                    if (!isInDom) {
                        this.detachedNodes.delete(node);
                        if (typeof node.removeAttribute === 'function') {
                            node.removeAttribute('data-st-virtual-detached');
                        }
                        this.container.insertBefore(node, nextMountedRef);
                    }
                    if (this.containsActiveIframe(node)) {
                        protectedIframes++;
                        this._clearContentVisibility(node);
                    } else {
                        this._applyContentVisibility(node, mesId);
                    }
                    nextMountedRef = node;
                } else if (isInDom) {
                    if (this.containsActiveIframe(node)) {
                        // Never .remove() live <iframe> hosts — preserve JS browsing context until Pool handles them.
                        protectedIframes++;
                        this.detachedSides.delete(node);
                        nextMountedRef = node;
                    } else {
                        this.detachedNodes.add(node);
                        this.detachedSides.set(node, i < startIndex ? 'top' : 'bottom');
                        if (typeof node.setAttribute === 'function') {
                            node.setAttribute('data-st-virtual-detached', '1');
                        }
                        node.remove();
                    }
                }
            }
        });

        this.protectedIframeCount = protectedIframes;
        this.visibleRange = deferDetachDuringLoad
            ? { start: sortedMesIds[0], end: sortedMesIds[totalCount - 1] }
            : { start: sortedMesIds[startIndex], end: sortedMesIds[endIndex] };
    }

    /**
     * Completes initial bottom-scroll synchronization if `scrollChatToBottom` has not yet run
     * or if `scrollTop` remained `0` while `pendingBottomAnchor` is still active.
     *
     * @param {Object} [options={}]
     * @param {boolean} [options.autoScroll=true]
     */
    syncScrollToBottomIfPending({ autoScroll = true } = {}) {
        if (!autoScroll || !this.container || !this.pendingBottomAnchor) return;
        const doScroll = () => {
            if (!this.container || !this.pendingBottomAnchor) return;
            const sh = this.container.scrollHeight || 0;
            const ch = this.container.clientHeight || 0;
            if (sh > ch && (this.container.scrollTop || 0) === 0) {
                this.container.scrollTop = sh;
                this.pendingBottomAnchor = false;
                this.lastScrollTop = this.container.scrollTop || sh;
                this.update();
            }
        };
        if (typeof requestAnimationFrame === 'function') {
            requestAnimationFrame(doScroll);
        } else {
            doScroll();
        }
    }

    _applyContentVisibility(node, mesId) {
        if (!node || !node.style) return;
        const estHeight = Math.max(40, Math.round(this.heightCache.get(mesId) || this.dynamicEstimatedHeight || 120));
        const nextIntrinsic = `auto ${estHeight}px`;
        if (node.style.contentVisibility !== 'auto') {
            node.style.contentVisibility = 'auto';
        }
        if (node.style.containIntrinsicSize !== nextIntrinsic) {
            node.style.containIntrinsicSize = nextIntrinsic;
        }
        if (typeof node.setAttribute === 'function' && (!node.hasAttribute || !node.hasAttribute('data-st-virtual-cv'))) {
            node.setAttribute('data-st-virtual-cv', '1');
        }
    }

    _clearContentVisibility(node) {
        if (!node) return;
        const hadCv = typeof node.hasAttribute === 'function' && node.hasAttribute('data-st-virtual-cv');
        if (hadCv && node.style) {
            node.style.contentVisibility = '';
            node.style.containIntrinsicSize = '';
        }
        if (typeof node.removeAttribute === 'function') {
            node.removeAttribute('data-st-virtual-cv');
        }
    }

    setDomVirtualMode(mode) {
        const next = mode === 'content-visibility' ? 'content-visibility' : 'detach';
        if (this.domVirtualMode === next) return this.domVirtualMode;
        this.domVirtualMode = next;
        if (this.container) {
            if (next === 'content-visibility' && this.detachedNodes.size > 0) {
                this._restoreDetachedNodesToDom();
            } else if (next === 'detach') {
                this._runInternalMutation(() => {
                    for (const node of this.messageNodes.values()) {
                        this._clearContentVisibility(node);
                    }
                });
            }
            if (this.isEnabled) {
                this.update();
            }
        }
        return this.domVirtualMode;
    }

    _dispatchMesReattached(node, mesId) {
        const detail = { mesId, element: node };
        const evt = typeof CustomEvent === 'function'
            ? new CustomEvent('st-rust:mes-reattached', { detail, bubbles: true })
            : { type: 'st-rust:mes-reattached', detail, bubbles: true, target: node };

        let bubbledToContainer = false;
        let bubbledToDoc = false;
        const containerProbe = this.container && typeof this.container.addEventListener === 'function'
            ? () => { bubbledToContainer = true; }
            : null;
        const docProbe = typeof document !== 'undefined' && typeof document.addEventListener === 'function'
            ? () => { bubbledToDoc = true; }
            : null;

        if (containerProbe) {
            try { this.container.addEventListener('st-rust:mes-reattached', containerProbe); } catch (_) {}
        }
        if (docProbe) {
            try { document.addEventListener('st-rust:mes-reattached', docProbe); } catch (_) {}
        }
        try {
            if (typeof node.dispatchEvent === 'function') {
                try { node.dispatchEvent(evt); } catch (_) {}
            }
        } finally {
            if (containerProbe && typeof this.container.removeEventListener === 'function') {
                try { this.container.removeEventListener('st-rust:mes-reattached', containerProbe); } catch (_) {}
            }
            if (docProbe && typeof document.removeEventListener === 'function') {
                try { document.removeEventListener('st-rust:mes-reattached', docProbe); } catch (_) {}
            }
        }

        if (!bubbledToContainer && this.container && typeof this.container.dispatchEvent === 'function') {
            try {
                this.container.dispatchEvent(
                    typeof CustomEvent === 'function'
                        ? new CustomEvent('st-rust:mes-reattached', { detail, bubbles: false })
                        : { type: 'st-rust:mes-reattached', detail, bubbles: false, target: node }
                );
            } catch (_) {}
        }
        if (!bubbledToDoc && typeof document !== 'undefined' && typeof document.dispatchEvent === 'function') {
            try {
                document.dispatchEvent(
                    typeof CustomEvent === 'function'
                        ? new CustomEvent('st-rust:mes-reattached', { detail, bubbles: false })
                        : { type: 'st-rust:mes-reattached', detail, bubbles: false, target: node }
                );
            } catch (_) {}
        }
    }

    /**
     * Immediately re-attaches a detached `.mes` node for `mesId` in ascending `mesid` order
     * (e.g., if an external extension or scroll-to-message queries an old message),
     * updates accounting cleanly, and dispatches `CustomEvent('st-rust:mes-reattached', { detail: { mesId, element } })`.
     *
     * @param {number|string} mesId
     * @returns {Element|null}
     */
    ensureMessageMounted(mesId) {
        if (!this.container) return null;
        const id = parseInt(mesId, 10);
        if (Number.isNaN(id)) return null;

        let node = this.messageNodes.get(id) || null;
        if (!node && typeof this.container.querySelector === 'function') {
            node = this.container.querySelector(`.mes[mesid="${id}"]`);
        }
        if (!node) return null;

        const wasDetached = this.detachedNodes.has(node) || node.parentNode !== this.container;
        if (!wasDetached) {
            this._clearContentVisibility(node);
            return node;
        }

        this._ensureSpacers();
        const mountedMes = Array.from(this.container.querySelectorAll('.mes'));
        let refNode = this.spacerBottom && this.spacerBottom.parentNode === this.container
            ? this.spacerBottom
            : null;
        for (let i = 0; i < mountedMes.length; i++) {
            const m = mountedMes[i];
            const raw = m && typeof m.getAttribute === 'function' ? m.getAttribute('mesid') : null;
            const mId = raw !== null ? parseInt(raw, 10) : NaN;
            if (!Number.isNaN(mId) && mId > id) {
                refNode = m;
                break;
            }
        }

        const detachedSide = this.detachedSides.get(node) || null;
        this._runInternalMutation(() => {
            this.detachedNodes.delete(node);
            this.detachedSides.delete(node);
            if (typeof node.removeAttribute === 'function') {
                node.removeAttribute('data-st-virtual-detached');
            }
            this._clearContentVisibility(node);
            this.container.insertBefore(node, refNode);
        });

        if (this.resizeObserver) {
            this._observeMessageResize(node);
        }

        const estH = this.heightCache.get(id) || this.dynamicEstimatedHeight || 120;
        const isTopSide = detachedSide === 'top' || (!detachedSide && this.visibleRange && id < this.visibleRange.start);
        const isBottomSide = detachedSide === 'bottom' || (!detachedSide && this.visibleRange && id > this.visibleRange.end);
        if (isTopSide) {
            if (this.spacerTop && this.spacerTop.style) {
                const curTop = parseFloat(this.spacerTop.style.height) || 0;
                this.spacerTop.style.height = `${Math.max(0, Math.round(curTop - estH))}px`;
            }
            if (this.visibleRange && id < this.visibleRange.start) {
                this.visibleRange = { start: id, end: this.visibleRange.end };
            }
        } else if (isBottomSide) {
            if (this.spacerBottom && this.spacerBottom.style) {
                const curBottom = parseFloat(this.spacerBottom.style.height) || 0;
                this.spacerBottom.style.height = `${Math.max(0, Math.round(curBottom - estH))}px`;
            }
            if (this.visibleRange && id > this.visibleRange.end) {
                this.visibleRange = { start: this.visibleRange.start, end: id };
            }
        }
        this.totalMessages = Math.max(this.totalMessages, this.messageNodes.size);

        this._dispatchMesReattached(node, id);
        return node;
    }

    /**
     * Toggles virtualization mode. Restores all nodes into DOM in chronological order when disabled.
     *
     * @param {boolean} enabled - Whether virtualization is active
     */
    setEnabled(enabled) {
        this.isEnabled = enabled;
        if (!enabled) {
            if (this.container) {
                const sortedMesIds = Array.from(this.messageNodes.keys()).sort((a, b) => a - b);
                this._runInternalMutation(() => {
                    let nextMountedRef = this.spacerBottom;
                    for (let i = sortedMesIds.length - 1; i >= 0; i--) {
                        const node = this.messageNodes.get(sortedMesIds[i]);
                        if (!node) continue;
                        this._clearContentVisibility(node);
                        if (node.parentNode !== this.container) {
                            this.detachedNodes.delete(node);
                            this.detachedSides.delete(node);
                            if (typeof node.removeAttribute === 'function') {
                                node.removeAttribute('data-st-virtual-detached');
                            }
                            this.container.insertBefore(node, nextMountedRef);
                        }
                        nextMountedRef = node;
                    }
                });
            }
            if (this.spacerTop) this.spacerTop.style.height = '0px';
            if (this.spacerBottom) this.spacerBottom.style.height = '0px';
        } else {
            this.update();
        }
    }

    /**
     * Retrieves current scroller telemetry and metrics.
     *
     * @returns {Object} Scroller metrics
     */
    getStats() {
        const renderedCount = this.container
            ? this.container.querySelectorAll('.mes').length
            : 0;
        return {
            totalMessages: this.messageNodes.size > 0 ? this.messageNodes.size : this.totalMessages,
            renderedDomNodes: renderedCount,
            detachedCount: this.detachedNodes.size,
            domVirtualMode: this.domVirtualMode,
            visibleRange: this.visibleRange,
            protectedIframeCount: this.protectedIframeCount,
            isEnabled: this.isEnabled,
            resizeObserverActive: Boolean(this.resizeObserver),
            dynamicEstimatedHeight: this.dynamicEstimatedHeight,
            scrollAnchoringAdjustments: this.scrollAnchoringAdjustments,
            syncMeasureCalls: this.syncMeasureCalls,
        };
    }

    destroy() {
        this.finishChatLoad({ triggerUpdate: false });
        this.setEnabled(false);
        this.detachedSides.clear();
        if (this.resizeObserver) {
            try { this.resizeObserver.disconnect(); } catch (_) {}
            this.resizeObserver = null;
        }
        if (this.observer) {
            try { this.observer.disconnect(); } catch (_) {}
            this.observer = null;
        }
        if (this.unifiedUnsubscribe) {
            this.unifiedUnsubscribe();
            this.unifiedUnsubscribe = null;
        }
        if (this.container && this.scrollHandler && typeof this.container.removeEventListener === 'function') {
            this.container.removeEventListener('scroll', this.scrollHandler);
            this.scrollHandler = null;
        }
        if (this.container && this.interactionHandler && typeof this.container.removeEventListener === 'function') {
            this.container.removeEventListener('pointerdown', this.interactionHandler, { capture: true });
            this.container.removeEventListener('click', this.interactionHandler, { capture: true });
            this.interactionHandler = null;
        }
        this._lastInteractedMes = null;
        if (this.container && this.container.style && this.prevOverflowAnchor !== null) {
            this.container.style.overflowAnchor = this.prevOverflowAnchor;
            this.prevOverflowAnchor = null;
        }
    }
}

export { VirtualScroller };
