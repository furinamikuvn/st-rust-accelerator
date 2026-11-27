/**
 * TEST_P7_CANVAS.JS — SUITE KIỂM THỬ ĐỘC LẬP PHASE P7
 * Dự án: ST-RUST-ACCELERATOR
 * Kiểm thử Module: CanvasThrottler (Adaptive 0 / 30 / 60 FPS Smart Throttling)
 */

const assert = require('assert');
const path = require('path');
const fs = require('fs');

console.log(`=============================================================`);
console.log(`=== KHỞI ĐỘNG KIỂM THỬ PHASE P7: CANVAS MOTION THROTTLER ===`);
console.log(`=============================================================\n`);

let passedTests = 0;
let totalTests = 0;

function runTest(testName, fn) {
    totalTests++;
    process.stdout.write(`[TEST ${totalTests}] ${testName} ... `);
    try {
        fn();
        passedTests++;
        console.log(`\x1b[32mPASS\x1b[0m`);
    } catch (err) {
        console.log(`\x1b[31mFAIL\x1b[0m`);
        console.error(`       Chi tiết lỗi:`, err.message || err);
    }
}

// =========================================================================
// MÔ PHỎNG MÔI TRƯỜNG BROWSER RUNTIME & TIMERS
// =========================================================================

let mockTime = 1000.0;
function advanceTime(ms) {
    mockTime += ms;
}

// Mock native rAF
let nativeRafCallbacks = new Map();
let nativeRafIdCounter = 1;

function mockNativeRAF(cb) {
    const id = nativeRafIdCounter++;
    nativeRafCallbacks.set(id, cb);
    return id;
}

function mockNativeCAF(id) {
    nativeRafCallbacks.delete(id);
}

function triggerNextAnimationFrame() {
    const current = Array.from(nativeRafCallbacks.entries());
    nativeRafCallbacks.clear();
    for (const [id, cb] of current) {
        try {
            cb(mockTime);
        } catch (_) {}
    }
}

// Mock ClassList & Element
class MockClassList {
    constructor() { this.classes = new Set(); }
    add(c) { this.classes.add(c); }
    remove(c) { this.classes.delete(c); }
    contains(c) { return this.classes.has(c); }
}

class MockElement {
    constructor(tagName, id = '', className = '') {
        this.tagName = tagName.toUpperCase();
        this.id = id;
        this.className = className;
        this.classList = new MockClassList();
        this.nodeType = 1;
        this.attributes = new Map();
        this.childNodes = [];
        this.parentNode = null;
        this.listeners = new Map();
    }

    setAttribute(name, val) { this.attributes.set(name, String(val)); }
    getAttribute(name) { return this.attributes.get(name) || null; }
    hasAttribute(name) { return this.attributes.has(name); }
    getBoundingClientRect() { return { top: 0, bottom: 200, left: 0, right: 300, width: 300, height: 200 }; }

    appendChild(child) {
        child.parentNode = this;
        this.childNodes.push(child);
        return child;
    }

    removeChild(child) {
        const idx = this.childNodes.indexOf(child);
        if (idx !== -1) {
            this.childNodes.splice(idx, 1);
            child.parentNode = null;
        }
        return child;
    }

    addEventListener(event, handler) {
        if (!this.listeners.has(event)) {
            this.listeners.set(event, new Set());
        }
        this.listeners.get(event).add(handler);
    }

    removeEventListener(event, handler) {
        if (this.listeners.has(event)) {
            this.listeners.get(event).delete(handler);
        }
    }

    dispatchEvent(event) {
        const type = typeof event === 'string' ? event : event.type;
        const handlers = this.listeners.get(type);
        if (handlers) {
            for (const h of handlers) h({ type, target: this });
        }
    }

    querySelectorAll(selector) {
        const results = [];
        const traverse = (el) => {
            for (const child of el.childNodes) {
                if (child.tagName && child.tagName.toLowerCase() === selector.toLowerCase()) {
                    results.push(child);
                }
                traverse(child);
            }
        };
        traverse(this);
        return results;
    }
}

// Mock Observers
let activeIntersectionObserver = null;
class MockIntersectionObserver {
    constructor(callback) {
        this.callback = callback;
        activeIntersectionObserver = this;
        this.observedTargets = new Set();
    }
    observe(target) { this.observedTargets.add(target); }
    unobserve(target) { this.observedTargets.delete(target); }
    disconnect() { this.observedTargets.clear(); }
    trigger(target, isIntersecting, ratio = isIntersecting ? 1.0 : 0.0) {
        if (this.observedTargets.has(target)) {
            this.callback([{ target, isIntersecting, intersectionRatio: ratio }]);
        }
    }
}

let activeMutationObserver = null;
class MockMutationObserver {
    constructor(callback) {
        this.callback = callback;
        activeMutationObserver = this;
    }
    observe() {}
    disconnect() {}
    triggerAdd(parent, child) {
        parent.appendChild(child);
        this.callback([{ type: 'childList', addedNodes: [child], removedNodes: [] }]);
    }
    triggerRemove(parent, child) {
        parent.removeChild(child);
        this.callback([{ type: 'childList', addedNodes: [], removedNodes: [child] }]);
    }
}

// Thiết lập Global Objects
global.performance = {
    now: () => mockTime
};

global.window = {
    requestAnimationFrame: mockNativeRAF,
    cancelAnimationFrame: mockNativeCAF
};

global.document = {
    createElement: (tag) => new MockElement(tag),
    querySelector: (sel) => {
        if (sel === '#chat') return global.mockChat;
        return null;
    },
    body: new MockElement('body')
};

global.IntersectionObserver = MockIntersectionObserver;
global.MutationObserver = MockMutationObserver;

global.mockChat = new MockElement('div', 'chat');

// Nạp module từ root (Unified ESM Root)
const { CanvasThrottler } = require('./canvas-throttler.js');

let throttler = null;

// =========================================================================
// TEST SUITE: 8 BÀI KIỂM THỬ ĐỘC LẬP THEO CHUẨN KỸ NGHỆ (D32 Iframe-Only rAF)
// =========================================================================

function createMockHudIframe(id = 'TH-message--1--0') {
    const iframe = new MockElement('iframe', id);
    iframe.setAttribute('srcdoc', '<html><body></body></html>');
    const iHead = new MockElement('head');
    const iBody = new MockElement('body');
    const iHtml = new MockElement('html');
    iHtml.appendChild(iHead);
    iHtml.appendChild(iBody);

    const iWin = {
        requestAnimationFrame: mockNativeRAF,
        cancelAnimationFrame: mockNativeCAF,
        document: null,
    };
    const iDoc = {
        URL: 'about:srcdoc',
        defaultView: iWin,
        documentElement: iHtml,
        head: iHead,
        body: iBody,
        createElement: (tag) => new MockElement(tag),
        querySelectorAll: (sel) => iHtml.querySelectorAll(sel),
        addEventListener: (evt, h) => iBody.addEventListener(evt, h),
        removeEventListener: (evt, h) => iBody.removeEventListener(evt, h),
    };
    iWin.document = iDoc;
    iframe.contentWindow = iWin;
    iframe.contentDocument = iDoc;
    return iframe;
}

let testIframe = null;

runTest('Khởi tạo CanvasThrottler & Giữ Nguyên 100% Native window.requestAnimationFrame (D32)', () => {
    throttler = new CanvasThrottler({ chatSelector: '#chat', debug: false });
    throttler.init();

    assert.strictEqual(window.requestAnimationFrame, mockNativeRAF, 'Parent window.requestAnimationFrame TUYỆT ĐỐI không được bị bọc');
    assert.strictEqual(window.cancelAnimationFrame, mockNativeCAF, 'Parent window.cancelAnimationFrame TUYỆT ĐỐI không được bị bọc');
    assert.strictEqual(throttler.originalRAF, null, 'originalRAF trên parent phải null');
    assert.strictEqual(throttler.getStats().parentWindowRafPatched, false);
});

runTest('Tự động phát hiện HUD iframe & đăng ký <canvas> bên trong (Tensura++ 9 canvas)', () => {
    const msgElement = new MockElement('div', 'msg-1', 'mes');
    testIframe = createMockHudIframe('TH-message--1--0');
    const canvas1 = new MockElement('canvas', 'radar-canvas');
    testIframe.contentDocument.body.appendChild(canvas1);
    msgElement.appendChild(testIframe);

    activeMutationObserver.triggerAdd(global.mockChat, msgElement);

    console.log(`\n       - Guarded iframes: ${throttler.iframeStates.size}, Total canvases: ${throttler.canvasRegistry.size}`);
    assert.strictEqual(throttler.iframeStates.size, 1, 'HUD iframe phải được theo dõi');
    assert.strictEqual(throttler.canvasRegistry.size, 1, 'Thẻ canvas bên trong iframe phải được đăng ký');
    assert(throttler.canvasRegistry.has(canvas1), 'Thẻ canvas1 phải nằm trong registry');
    assert.notStrictEqual(testIframe.contentWindow.requestAnimationFrame, mockNativeRAF, 'iframe.contentWindow.requestAnimationFrame phải được điều tốc');
    assert.strictEqual(window.requestAnimationFrame, mockNativeRAF, 'Parent window.requestAnimationFrame vẫn phải là native');
});

runTest('Điều tốc 0 FPS cho iframe offscreen nhưng giữ Parent window.rAF chạy tự do (120Hz Guard)', () => {
    activeIntersectionObserver.trigger(testIframe, false, 0.0);

    let iframeCallbackExecuted = false;
    testIframe.contentWindow.requestAnimationFrame(() => {
        iframeCallbackExecuted = true;
    });

    let parentCallbackExecuted = false;
    window.requestAnimationFrame(() => {
        parentCallbackExecuted = true;
    });

    console.log(`\n       - Current Mode: "${throttler.getCurrentGlobalMode()}"`);
    console.log(`       - Frames saved: ${throttler.totalFramesSaved}`);

    triggerNextAnimationFrame();

    assert.strictEqual(throttler.getCurrentGlobalMode(), 'OFFSCREEN', 'Chế độ phải là OFFSCREEN');
    assert.strictEqual(iframeCallbackExecuted, false, 'Callback vẽ trong iframe offscreen phải bị hoãn ở 0 FPS');
    assert.strictEqual(parentCallbackExecuted, true, 'Callback trên trang chính (window.rAF) KHÔNG ĐƯỢC bị hoãn');
    assert(throttler.totalFramesSaved > 0, 'Số frame tiết kiệm phải tăng lên');
});

runTest('Điều tốc 30 FPS khi HUD iframe hiển thị nhàn rỗi (Ambient Idle Mode ~33ms)', () => {
    activeIntersectionObserver.trigger(testIframe, true, 1.0);
    triggerNextAnimationFrame();

    console.log(`\n       - Current Mode: "${throttler.getCurrentGlobalMode()}"`);
    assert.strictEqual(throttler.getCurrentGlobalMode(), 'IDLE', 'Chế độ nhàn rỗi phải là IDLE (30 FPS)');

    let executionCount = 0;
    for (let f = 0; f < 5; f++) {
        advanceTime(16);
        testIframe.contentWindow.requestAnimationFrame(() => {
            executionCount++;
        });
        triggerNextAnimationFrame();
    }

    console.log(`       - Số lần thực thi thực tế trên 5 lượt 16ms: ${executionCount} lượt`);
    assert(executionCount < 5, '30 FPS mode phải bỏ qua/hoãn các khung hình đến sớm hơn 32ms');
    assert(executionCount >= 2, 'Vẫn phải bảo đảm nhịp vẽ 30 FPS đều đặn');
});

runTest('Tự động bung hết tốc lực 60/120Hz FPS khi có tương tác chuột vào HUD iframe (mouseenter)', () => {
    testIframe.dispatchEvent('mouseenter');

    console.log(`\n       - Current Mode after mouseenter: "${throttler.getCurrentGlobalMode()}"`);
    assert.strictEqual(throttler.getCurrentGlobalMode(), 'ACTIVE', 'Phải kích hoạt chế độ ACTIVE ngay lập tức');

    let activeRuns = 0;
    for (let f = 0; f < 3; f++) {
        advanceTime(16);
        testIframe.contentWindow.requestAnimationFrame(() => {
            activeRuns++;
        });
        triggerNextAnimationFrame();
    }

    console.log(`       - Số frame thực thi liên tiếp ở full FPS: ${activeRuns}/3`);
    assert.strictEqual(activeRuns, 3, 'Chế độ ACTIVE phải chạy đầy đủ 100% khung hình mà không bị drop');
});

runTest('Tự động hạ từ ACTIVE về 30 FPS sau thời gian chờ (timeout 3.000ms)', () => {
    advanceTime(3500);

    console.log(`\n       - Current Mode after 3.5s idle: "${throttler.getCurrentGlobalMode()}"`);
    assert.strictEqual(throttler.getCurrentGlobalMode(), 'IDLE', 'Hết 3 giây không tương tác phải tự động hạ về IDLE 30 FPS');
});

runTest('Hoạt động chuẩn xác của iframe.contentWindow.cancelAnimationFrame (Hủy callback thành công)', () => {
    let canceledRan = false;
    const cancelId = testIframe.contentWindow.requestAnimationFrame(() => {
        canceledRan = true;
    });

    testIframe.contentWindow.cancelAnimationFrame(cancelId);
    triggerNextAnimationFrame();

    console.log(`\n       - Canceled callback executed: ${canceledRan}`);
    assert.strictEqual(canceledRan, false, 'Callback đã bị cancel không được phép thực thi');
});

runTest('Cơ chế Bật/Tắt động (setEnabled) và hoàn nguyên iframe.contentWindow.rAF khi destroy()', () => {
    const statsBefore = throttler.getStats();
    console.log(`\n       - Stats trước khi destroy:`, statsBefore);
    assert(statsBefore.totalCanvases >= 1);

    throttler.setEnabled(false);
    assert.strictEqual(throttler.isEnabled, false);

    throttler.destroy();
    assert.strictEqual(window.requestAnimationFrame, mockNativeRAF, 'Parent window.requestAnimationFrame luôn giữ nguyên 100% native');
    assert.strictEqual(testIframe.contentWindow.requestAnimationFrame, mockNativeRAF, 'iframe.contentWindow.requestAnimationFrame phải được hoàn nguyên 100%');
    assert.strictEqual(throttler.canvasRegistry.size, 0, 'Registry phải được dọn sạch');
});

console.log(`\n=============================================================`);
console.log(`TỔNG KẾT KIỂM THỬ PHASE P7: ${passedTests}/${totalTests} BÀI TEST ĐẠT CHUẨN 100%!`);
console.log(`=============================================================`);

if (passedTests === totalTests) {
    console.log(`\x1b[32m[DONE] GIAI ĐOẠN P7 (CANVAS MOTION THROTTLER) HOÀN TẤT THÀNH CÔNG RỰC RỠ!\x1b[0m\n`);
    process.exit(0);
} else {
    console.log(`\x1b[31m[FAILED] Có bài test không đạt yêu cầu!\x1b[0m\n`);
    process.exit(1);
}
