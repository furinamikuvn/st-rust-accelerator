/**
 * Unified Chat Mutation Observer (`unified-chat-observer.js`).
 * Replaces overlapping per-module MutationObservers on `#chat`/`document.body`
 * with a SINGLE observer and an Early Text-Stream Filter that discards
 * token-by-token text / inline-markdown mutations before downstream subscribers run.
 *
 * Contract: docs/G0_V4_CONTRACT.md §4.1 (P19 / D33).
 */

const INLINE_STREAM_TAGS = new Set([
    'P', 'SPAN', 'STRONG', 'EM', 'B', 'I', 'U', 'S',
    'CODE', 'BR', 'LI', 'SMALL', 'MARK', 'SUB', 'SUP', 'Q', 'ABBR'
]);

function isMessageNode(node) {
    if (!node) return false;
    if (node.nodeType !== 1 && !(node.nodeType === undefined && typeof node.getAttribute === 'function')) {
        return false;
    }
    if (node.classList && typeof node.classList.contains === 'function' && node.classList.contains('mes')) {
        return true;
    }
    if (typeof node.getAttribute === 'function' && node.getAttribute('mesid') !== null) {
        return true;
    }
    return false;
}

function isIframeNode(node) {
    return Boolean(node && (node.tagName === 'IFRAME' || node.nodeName === 'IFRAME'));
}

function isStagingWakeIframe(node) {
    return Boolean(node && typeof node.getAttribute === 'function' && node.getAttribute('data-st-staging-wake') === '1');
}

function getChildrenList(node) {
    if (!node) return null;
    if (node.children && typeof node.children.length === 'number') return node.children;
    if (node.childNodes && typeof node.childNodes.length === 'number') return node.childNodes;
    return null;
}

/**
 * Checks whether a mutated node represents pure text or inline markdown streaming
 * with no `.mes` message boundaries and no `<iframe>` nodes in its subtree.
 * Uses iterative traversal without calling `querySelectorAll` to keep hot-path overhead near zero.
 *
 * @param {Node} node
 * @returns {boolean}
 */
function isInlineStreamOnly(node) {
    if (!node) return true;
    if (node.nodeType === 3 || node.nodeType === 8) return true;
    if (node.nodeType !== 1 && !(node.nodeType === undefined && typeof node.getAttribute === 'function')) {
        return true;
    }
    if (isMessageNode(node) || isIframeNode(node)) return false;

    const tag = typeof node.tagName === 'string' ? node.tagName.toUpperCase() : '';
    if (!INLINE_STREAM_TAGS.has(tag)) {
        return false;
    }

    const kids = getChildrenList(node);
    if (!kids || kids.length === 0) return true;

    const stack = [];
    for (let i = 0; i < kids.length; i++) {
        stack.push(kids[i]);
    }
    while (stack.length > 0) {
        const cur = stack.pop();
        if (!cur || cur.nodeType === 3 || cur.nodeType === 8) continue;
        if (isMessageNode(cur) || isIframeNode(cur)) return false;
        const curKids = getChildrenList(cur);
        if (curKids && curKids.length > 0) {
            for (let j = 0; j < curKids.length; j++) {
                stack.push(curKids[j]);
            }
        }
    }
    return true;
}

function collectRelevantFromSubtree(rootNode, messagesSet, iframesSet) {
    if (!rootNode) return;
    if (rootNode.nodeType === 3 || rootNode.nodeType === 8) return;

    const stack = [rootNode];
    while (stack.length > 0) {
        const cur = stack.pop();
        if (!cur || cur.nodeType === 3 || cur.nodeType === 8) continue;

        if (isMessageNode(cur)) {
            messagesSet.add(cur);
        }
        if (isIframeNode(cur)) {
            if (!isStagingWakeIframe(cur)) {
                iframesSet.add(cur);
            }
            // Iframe children live in their own document; no need to descend further.
            continue;
        }

        const kids = getChildrenList(cur);
        if (kids && kids.length > 0) {
            for (let i = 0; i < kids.length; i++) {
                stack.push(kids[i]);
            }
        }
    }
}

function resolveContainer(target) {
    if (!target) return null;
    if (typeof target === 'string') {
        if (typeof document !== 'undefined' && typeof document.querySelector === 'function') {
            return document.querySelector(target);
        }
        return null;
    }
    return target;
}

class UnifiedChatObserver {
    /**
     * @param {Object} [options={}]
     * @param {string} [options.chatSelector='#chat']
     */
    constructor(options = {}) {
        this.options = {
            chatSelector: '#chat',
            ...options,
        };
        this.chatContainer = null;
        this.observer = null;
        this.active = false;
        this.internalDepth = 0;
        this.subscribers = new Map();

        this.dispatchedBatches = 0;
        this.skippedTextStreamMutations = 0;
        this.callbackTotalMs = 0;
    }

    /**
     * Starts observing `#chat` with a single `{ childList: true, subtree: true, characterData: false, attributes: false }` observer.
     *
     * @param {HTMLElement|string} [chatContainer]
     * @returns {boolean}
     */
    start(chatContainer) {
        const target = resolveContainer(chatContainer || this.options.chatSelector);
        if (!target) return false;

        if (this.active && this.chatContainer === target && this.observer) {
            return true;
        }

        if (this.observer) {
            try { this.observer.disconnect(); } catch (_) {}
            this.observer = null;
        }

        this.chatContainer = target;
        if (typeof MutationObserver === 'undefined') {
            this.active = false;
            return false;
        }

        this.observer = new MutationObserver((mutations) => this.processMutations(mutations));
        this.observer.observe(target, {
            childList: true,
            subtree: true,
            characterData: false,
            attributes: false,
        });
        this.active = true;
        return true;
    }

    /**
     * Stops the underlying MutationObserver.
     */
    stop() {
        if (this.observer) {
            try { this.observer.disconnect(); } catch (_) {}
            this.observer = null;
        }
        this.active = false;
    }

    /**
     * Subscribes a module callback to receive filtered `UnifiedChatMutationBatch` events.
     *
     * @param {string} subscriberId
     * @param {(batch: Object) => void} onBatch
     * @returns {() => void}
     */
    subscribe(subscriberId, onBatch) {
        if (!subscriberId || typeof onBatch !== 'function') {
            return () => {};
        }
        this.subscribers.set(String(subscriberId), onBatch);
        return () => {
            this.subscribers.delete(String(subscriberId));
        };
    }

    /**
     * Executes internal DOM mutations (e.g. VirtualScroller spacer/detach updates)
     * while discarding synchronous MutationObserver records so subscribers are not re-triggered.
     *
     * @template T
     * @param {() => T} fn
     * @returns {T}
     */
    suppressInternal(fn) {
        this.internalDepth++;
        try {
            return fn();
        } finally {
            this.internalDepth = Math.max(0, this.internalDepth - 1);
            if (this.internalDepth === 0 && this.observer && typeof this.observer.takeRecords === 'function') {
                this.observer.takeRecords();
            }
        }
    }

    /**
     * Applies Early Text-Stream Filter and dispatches relevant structural batches to subscribers.
     *
     * @param {MutationRecord[]} [mutations=[]]
     * @returns {Object|null}
     */
    processMutations(mutations = []) {
        if (this.internalDepth > 0) return null;
        if (!Array.isArray(mutations) || mutations.length === 0) return null;

        const t0 = typeof performance !== 'undefined' && typeof performance.now === 'function'
            ? performance.now()
            : Date.now();

        const addedMessages = new Set();
        const removedMessages = new Set();
        const addedIframes = new Set();
        const removedIframes = new Set();

        let chatCleared = false;
        let batchSkipped = 0;

        for (let i = 0; i < mutations.length; i++) {
            const m = mutations[i];
            if (!m || m.type !== 'childList') continue;

            const added = m.addedNodes;
            const removed = m.removedNodes;

            let allInlineStream = true;
            if (added && added.length > 0) {
                for (let j = 0; j < added.length; j++) {
                    if (!isInlineStreamOnly(added[j])) {
                        allInlineStream = false;
                        break;
                    }
                }
            }
            if (allInlineStream && removed && removed.length > 0) {
                for (let j = 0; j < removed.length; j++) {
                    if (!isInlineStreamOnly(removed[j])) {
                        allInlineStream = false;
                        break;
                    }
                }
            }

            if (allInlineStream) {
                this.skippedTextStreamMutations++;
                batchSkipped++;
                continue;
            }

            if (
                !chatCleared &&
                this.chatContainer &&
                m.target === this.chatContainer &&
                removed &&
                removed.length > 0 &&
                typeof this.chatContainer.querySelectorAll === 'function'
            ) {
                if (this.chatContainer.querySelectorAll('.mes').length === 0) {
                    chatCleared = true;
                }
            }

            if (added && added.length > 0) {
                for (let j = 0; j < added.length; j++) {
                    collectRelevantFromSubtree(added[j], addedMessages, addedIframes);
                }
            }
            if (removed && removed.length > 0) {
                for (let j = 0; j < removed.length; j++) {
                    collectRelevantFromSubtree(removed[j], removedMessages, removedIframes);
                }
            }
        }

        const hasRelevantChanges =
            chatCleared ||
            addedMessages.size > 0 ||
            removedMessages.size > 0 ||
            addedIframes.size > 0 ||
            removedIframes.size > 0;

        if (!hasRelevantChanges) {
            const t1 = typeof performance !== 'undefined' && typeof performance.now === 'function'
                ? performance.now()
                : Date.now();
            this.callbackTotalMs += Math.max(0, t1 - t0);
            return null;
        }

        const batch = {
            chatCleared,
            addedMessages: Array.from(addedMessages),
            removedMessages: Array.from(removedMessages),
            addedIframes: Array.from(addedIframes),
            removedIframes: Array.from(removedIframes),
            skippedTextStreamMutations: batchSkipped,
        };

        this.dispatchedBatches++;
        for (const onBatch of this.subscribers.values()) {
            try {
                onBatch(batch);
            } catch (err) {
                console.error('[ST-Rust-Observer] Subscriber callback error:', err);
            }
        }

        const t1 = typeof performance !== 'undefined' && typeof performance.now === 'function'
            ? performance.now()
            : Date.now();
        this.callbackTotalMs += Math.max(0, t1 - t0);
        return batch;
    }

    /**
     * @returns {{ active: boolean, subscriberCount: number, dispatchedBatches: number, skippedTextStreamMutations: number, callbackTotalMs: number }}
     */
    getStats() {
        return {
            active: this.active,
            subscriberCount: this.subscribers.size,
            dispatchedBatches: this.dispatchedBatches,
            skippedTextStreamMutations: this.skippedTextStreamMutations,
            callbackTotalMs: this.callbackTotalMs,
        };
    }

    destroy() {
        this.stop();
        this.subscribers.clear();
        this.chatContainer = null;
    }
}

export { UnifiedChatObserver, INLINE_STREAM_TAGS };

if (typeof module !== 'undefined' && module.exports) {
    module.exports = { UnifiedChatObserver, INLINE_STREAM_TAGS };
}
