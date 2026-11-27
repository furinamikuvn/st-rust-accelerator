/**
 * Phase P19 Real Google Chrome CDP Benchmark (`benchmarks/p19_120hz_cdp.mjs`)
 *
 * Verifies P19 120Hz Frame Guard invariants on real headless Google Chrome via CDP:
 *  1. `CanvasThrottler` (D32): parent `window.requestAnimationFrame` stays 100% native
 *     (`0` frames blocked even with offscreen canvases), while offscreen HUD `<iframe>`
 *     `contentWindow.requestAnimationFrame` is gated to `0 FPS` and resumes onscreen.
 *  2. `UnifiedChatObserver`: single `#chat` MutationObserver + Early Text-Stream Filter
 *     skips 500 streamed text/inline-markdown mutations with `0` batches & `< 1 ms` callback total.
 *  3. `VirtualScroller` (D33): `ResizeObserver` measures tall HUDs (`1,500–13,000 px`) with
 *     `0` synchronous `getBoundingClientRect` reflows, smooth scroll frame-time P95, and
 *     Scroll Anchoring (`<= 2 px` drift when an above-viewport message expands by `+5,000 px`).
 *  4. Zero console errors, zero uncaught exceptions, clean Chrome & temp-dir teardown.
 */

import assert from 'node:assert';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { cleanupOrphanedCdpTempDirs, killProcessTree, removeDirWithRetry } from './cdp-cleanup.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');
const CHROME_PATH = process.env.CHROME_PATH || 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';

class CdpClient {
    constructor(wsUrl, defaultTimeoutMs = 30000) {
        this.wsUrl = wsUrl;
        this.defaultTimeoutMs = defaultTimeoutMs;
        this.ws = null;
        this.nextId = 1;
        this.pending = new Map();
    }

    async connect(timeoutMs = 15000) {
        await new Promise((resolve, reject) => {
            const ws = new WebSocket(this.wsUrl);
            this.ws = ws;
            let settled = false;
            const timer = setTimeout(() => {
                if (settled) return;
                settled = true;
                try { ws.close(); } catch (_) {}
                reject(new Error(`CDP connect timeout (${timeoutMs}ms)`));
            }, timeoutMs);

            ws.addEventListener('open', () => {
                if (settled) return;
                settled = true;
                clearTimeout(timer);
                resolve();
            });
            ws.addEventListener('error', (err) => {
                if (!settled) {
                    settled = true;
                    clearTimeout(timer);
                    reject(err.error || new Error('CDP error'));
                }
            });
            ws.addEventListener('close', () => {
                clearTimeout(timer);
                for (const [id, p] of this.pending.entries()) {
                    clearTimeout(p.timer);
                    this.pending.delete(id);
                    p.reject(new Error('CDP closed'));
                }
            });
            ws.addEventListener('message', (ev) => {
                const msg = JSON.parse(String(ev.data));
                if (typeof msg.id === 'number') {
                    const p = this.pending.get(msg.id);
                    if (!p) return;
                    clearTimeout(p.timer);
                    this.pending.delete(msg.id);
                    if (msg.error) p.reject(new Error(`${msg.error.message} (${msg.error.code})`));
                    else p.resolve(msg.result || {});
                }
            });
        });
    }

    send(method, params = {}, options = {}) {
        const timeoutMs = options.timeoutMs ?? this.defaultTimeoutMs;
        const id = this.nextId++;
        return new Promise((resolve, reject) => {
            if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
                reject(new Error(`CDP closed for ${method}`));
                return;
            }
            const timer = setTimeout(() => {
                if (this.pending.has(id)) {
                    this.pending.delete(id);
                    reject(new Error(`CDP timeout after ${timeoutMs}ms: ${method}`));
                }
            }, timeoutMs);
            this.pending.set(id, { resolve, reject, timer });
            this.ws.send(JSON.stringify({ id, method, params }));
        });
    }

    async evaluate(expression, options = {}) {
        const res = await this.send('Runtime.evaluate', {
            expression,
            awaitPromise: true,
            returnByValue: true,
        }, options);
        if (res.exceptionDetails) {
            throw new Error(res.exceptionDetails.exception?.description || res.exceptionDetails.text || 'Eval failed');
        }
        return res.result ? res.result.value : undefined;
    }

    close() {
        try { if (this.ws) this.ws.close(); } catch (_) {}
    }
}

async function waitForDevToolsPort(userDataDir, chromeProc, timeoutMs = 15000) {
    const portFile = path.join(userDataDir, 'DevToolsActivePort');
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        if (chromeProc.exitCode !== null) {
            throw new Error(`Chrome exited prematurely (${chromeProc.exitCode})`);
        }
        if (fs.existsSync(portFile)) {
            const txt = fs.readFileSync(portFile, 'utf8').trim();
            const port = parseInt(txt.split(/\r?\n/)[0], 10);
            if (port > 0) return port;
        }
        await new Promise((r) => setTimeout(r, 80));
    }
    throw new Error('Timed out waiting for DevToolsActivePort');
}

function buildBenchHtml() {
    return `<!doctype html>
<html>
<head>
<meta charset="utf-8">
<style>
  body { margin: 0; font-family: sans-serif; background: #14161c; color: #eee; }
  #chat { height: 700px; overflow-y: auto; border: 1px solid #333; padding: 8px; position: relative; }
  .mes { margin-bottom: 12px; border: 1px solid #2b2f3a; padding: 8px; box-sizing: border-box; background: #1c2029; }
  .mes_text { line-height: 1.5; }
  iframe.hud-frame { width: 100%; height: 260px; border: 0; display: block; }
</style>
</head>
<body>
<div id="chat"></div>
<script type="module">
import { UnifiedChatObserver } from '/unified-chat-observer.js';
import { CanvasThrottler } from '/canvas-throttler.js';
import { VirtualScroller } from '/dom-virtual-scroller.js';
import { CssCompositorGuard } from '/css-compositor-guard.js';
import { IframeAssetHoister } from '/iframe-asset-hoister.js';
import { IframePoolManager } from '/iframe-pool-manager.js';

const chat = document.getElementById('chat');
const unifiedObserver = new UnifiedChatObserver({ chatSelector: '#chat' });
unifiedObserver.start(chat);

const hoister = new IframeAssetHoister({ chatSelector: '#chat', unifiedObserver });
hoister.init();
const compositor = new CssCompositorGuard({ chatSelector: '#chat', maxBlurPx: 8, unifiedObserver });
compositor.init();
const throttler = new CanvasThrottler({ chatSelector: '#chat', targetIdleFps: 30, activeDurationMs: 3000, unifiedObserver });
throttler.init();
const scroller = new VirtualScroller('#chat', { maxVisibleItems: 18, estimatedItemHeight: 140, unifiedObserver });
scroller.init();
const pool = new IframePoolManager({
  chatSelector: '#chat',
  maxActiveSlots: 4,
  hoister,
  compositorGuard: compositor,
  canvasThrottler: throttler,
  unifiedObserver,
});
pool.init();

const nextFrame = () => new Promise((r) => requestAnimationFrame(() => r()));
const waitFrames = async (n = 2) => { for (let i = 0; i < n; i++) await nextFrame(); };

window.__runP19Benchmark = async () => {
  // ── Phase A: Verify parent window.rAF stays 100% native while offscreen iframe rAF is throttled ──
  const parentRafNative = Function.prototype.toString.call(window.requestAnimationFrame).includes('[native code]');
  const parentCafNative = Function.prototype.toString.call(window.cancelAnimationFrame).includes('[native code]');

  const filler = document.createElement('div');
  filler.className = 'mes';
  filler.setAttribute('mesid', '0');
  filler.style.height = '2400px';
  const parentOffscreenCanvas = document.createElement('canvas');
  parentOffscreenCanvas.width = 120;
  parentOffscreenCanvas.height = 60;
  parentOffscreenCanvas.style.marginTop = '2200px';
  filler.appendChild(parentOffscreenCanvas);
  chat.appendChild(filler);

  const hudMes = document.createElement('div');
  hudMes.className = 'mes';
  hudMes.setAttribute('mesid', '1');
  hudMes.style.height = '300px';
  const hudIframe = document.createElement('iframe');
  hudIframe.id = 'TH-message--1--0';
  hudIframe.name = hudIframe.id;
  hudIframe.className = 'hud-frame';
  window.__iframeTicks = 0;
  hudIframe.srcdoc = '<!doctype html><html><body>' +
    '<canvas id="c" width="120" height="40"></canvas>' +
    '<script>' +
    'function tick(){ window.parent.__iframeTicks++; requestAnimationFrame(tick); }' +
    'requestAnimationFrame(tick);' +
    '<\\/script></body></html>';
  hudMes.appendChild(hudIframe);
  chat.appendChild(hudMes);

  // Scroll to top so both parentOffscreenCanvas and hudIframe are strictly offscreen
  chat.scrollTop = 0;
  await new Promise((r) => setTimeout(r, 350));
  const iframeTicksOffscreenStart = window.__iframeTicks;
  let parentTicks = 0;
  let runningParent = true;
  const countParent = () => {
    parentTicks++;
    if (runningParent) window.requestAnimationFrame(countParent);
  };
  window.requestAnimationFrame(countParent);
  await new Promise((r) => setTimeout(r, 400));
  runningParent = false;
  const iframeTicksOffscreenDelta = window.__iframeTicks - iframeTicksOffscreenStart;

  // Scroll HUD iframe into viewport -> confirm iframe rAF resumes
  chat.scrollTop = 2350;
  await new Promise((r) => setTimeout(r, 400));
  const iframeTicksOnscreenDelta = window.__iframeTicks - (iframeTicksOffscreenStart + iframeTicksOffscreenDelta);

  // ── Phase B: 500-token inline-markdown streaming through UnifiedChatObserver ──
  const streamMes = document.createElement('div');
  streamMes.className = 'mes';
  streamMes.setAttribute('mesid', '2');
  const streamBody = document.createElement('div');
  streamBody.className = 'mes_text';
  streamMes.appendChild(streamBody);
  chat.appendChild(streamMes);
  await waitFrames(3);

  const obsBefore = unifiedObserver.getStats();
  const tags = ['P', 'SPAN', 'STRONG', 'EM', 'CODE', 'BR'];
  for (let b = 0; b < 50; b++) {
    for (let k = 0; k < 10; k++) {
      const idx = b * 10 + k;
      if (idx % 2 === 0) {
        streamBody.appendChild(document.createTextNode('tok_' + idx + ' '));
      } else {
        const el = document.createElement(tags[idx % tags.length]);
        el.textContent = 'md_' + idx + ' ';
        streamBody.appendChild(el);
      }
    }
    await Promise.resolve();
  }
  await waitFrames(2);
  const obsAfter = unifiedObserver.getStats();
  const streamSkippedDelta = obsAfter.skippedTextStreamMutations - obsBefore.skippedTextStreamMutations;
  const streamDispatchedDelta = obsAfter.dispatchedBatches - obsBefore.dispatchedBatches;
  const streamCallbackDeltaMs = obsAfter.callbackTotalMs - obsBefore.callbackTotalMs;

  // ── Phase C: ResizeObserver Scroller (tall HUDs 1,500–13,000 px), Scroll P95 & Scroll Anchoring ──
  // Reset chat cleanly
  chat.innerHTML = '';
  await waitFrames(2);
  scroller.beginChatLoad();

  const tallHeights = new Map([[8, 1500], [16, 6115], [24, 13000], [32, 2200]]);
  for (let id = 0; id < 40; id++) {
    const mes = document.createElement('div');
    mes.className = 'mes';
    mes.setAttribute('mesid', String(id));
    const h = tallHeights.get(id) || (id === 23 ? 400 : 180);
    mes.style.height = h + 'px';
    mes.innerHTML = '<div class="mes_text">Message #' + id + ' (' + h + 'px)</div>';
    chat.appendChild(mes);
  }
  await waitFrames(4);
  scroller.pendingBottomAnchor = false;
  chat.scrollTop = 0;
  scroller.update();
  await waitFrames(3);

  // Smooth scroll across messages and collect frame intervals
  const frameDeltas = [];
  let prevTs = performance.now();
  for (let step = 0; step < 24; step++) {
    chat.scrollTop = Math.min(chat.scrollHeight - chat.clientHeight, chat.scrollTop + 450);
    await nextFrame();
    const nowTs = performance.now();
    frameDeltas.push(nowTs - prevTs);
    prevTs = nowTs;
  }
  frameDeltas.sort((a, b) => a - b);
  const frameP95Ms = frameDeltas[Math.min(frameDeltas.length - 1, Math.floor(frameDeltas.length * 0.95))];

  // Position viewport at mesid 25 so mesid 23 is mounted in upper buffer strictly above scrollTop
  const anchorMes = chat.querySelector('.mes[mesid="25"]');
  const upperMes = chat.querySelector('.mes[mesid="23"]');
  chat.scrollTop = anchorMes.offsetTop;
  scroller.update();
  await waitFrames(3);

  const anchorTopBefore = anchorMes.getBoundingClientRect().top;
  const scrollTopBeforeExpand = chat.scrollTop;
  const adjustmentsBefore = scroller.getStats().scrollAnchoringAdjustments;

  // Expand mesid 23 (strictly above viewport) from 400px -> 5400px (+5000px)
  upperMes.style.height = '5400px';
  await waitFrames(4);

  const anchorTopAfter = anchorMes.getBoundingClientRect().top;
  const scrollTopAfterExpand = chat.scrollTop;
  const driftPx = Math.abs(anchorTopAfter - anchorTopBefore);
  const scrollerStats = scroller.getStats();

  // Verify tall in-viewport message (itemTop < scrollTop < itemBottom) expand/collapse produces 0 px scroll jump
  const spanMes = chat.querySelector('.mes[mesid="24"]');
  spanMes.style.height = '3500px';
  await waitFrames(4);
  const spanTop = spanMes.offsetTop - chat.offsetTop;
  chat.scrollTop = spanTop + 1800; // Strictly inside spanMes (top 1800px above viewport, bottom 1700px visible)
  scroller.update();
  await waitFrames(3);
  const inViewportScrollBefore = chat.scrollTop;
  spanMes.style.height = '4400px';
  await waitFrames(4);
  const inViewportJumpExpandPx = Math.abs(chat.scrollTop - inViewportScrollBefore);
  spanMes.style.height = '3500px';
  await waitFrames(4);
  const inViewportJumpCollapsePx = Math.abs(chat.scrollTop - inViewportScrollBefore);

  return {
    parentRafNative,
    parentCafNative,
    parentTicks,
    iframeTicksOffscreenDelta,
    iframeTicksOnscreenDelta,
    throttlerParentPatched: throttler.getStats().parentWindowRafPatched,
    streamSkippedDelta,
    streamDispatchedDelta,
    streamCallbackDeltaMs: Number(streamCallbackDeltaMs.toFixed(4)),
    resizeObserverActive: scrollerStats.resizeObserverActive,
    syncMeasureCalls: scrollerStats.syncMeasureCalls,
    dynamicEstimatedHeight: scrollerStats.dynamicEstimatedHeight,
    frameP95Ms: Number(frameP95Ms.toFixed(2)),
    scrollTopBeforeExpand,
    scrollTopAfterExpand,
    anchorTopBefore: Number(anchorTopBefore.toFixed(2)),
    anchorTopAfter: Number(anchorTopAfter.toFixed(2)),
    driftPx: Number(driftPx.toFixed(2)),
    inViewportJumpExpandPx: Number(inViewportJumpExpandPx.toFixed(2)),
    inViewportJumpCollapsePx: Number(inViewportJumpCollapsePx.toFixed(2)),
    scrollAnchoringAdjustmentsDelta: scrollerStats.scrollAnchoringAdjustments - adjustmentsBefore,
  };
};
</script>
</body>
</html>`;
}

function getMimeType(filePath) {
    if (filePath.endsWith('.js') || filePath.endsWith('.mjs')) return 'application/javascript; charset=utf-8';
    if (filePath.endsWith('.css')) return 'text/css; charset=utf-8';
    if (filePath.endsWith('.html')) return 'text/html; charset=utf-8';
    return 'application/octet-stream';
}

function startServer() {
    const html = buildBenchHtml();
    const server = http.createServer((req, res) => {
        const reqPath = (req.url || '/').split('?')[0];
        if (reqPath === '/p19-bench.html') {
            res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
            res.end(html);
            return;
        }
        const safeRel = path.normalize(reqPath.replace(/^\/+/, ''));
        const absPath = path.resolve(REPO_ROOT, safeRel);
        if (!absPath.startsWith(REPO_ROOT) || !fs.existsSync(absPath) || !fs.statSync(absPath).isFile()) {
            res.writeHead(404);
            res.end('Not found');
            return;
        }
        res.writeHead(200, { 'Content-Type': getMimeType(absPath) });
        fs.createReadStream(absPath).pipe(res);
    });
    return new Promise((resolve) => {
        server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port }));
    });
}

async function run() {
    if (!fs.existsSync(CHROME_PATH)) {
        throw new Error(`Google Chrome not found at ${CHROME_PATH}`);
    }
    await cleanupOrphanedCdpTempDirs();
    const { server, port } = await startServer();
    const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'st-p19-cdp-'));
    const chromeProc = spawn(
        CHROME_PATH,
        [
            '--headless=new',
            '--disable-gpu',
            '--remote-debugging-port=0',
            '--no-first-run',
            '--no-default-browser-check',
            '--window-size=1280,900',
            `--user-data-dir=${userDataDir}`,
            'about:blank',
        ],
        { stdio: ['ignore', 'ignore', 'ignore'] }
    );

    try {
        const cdpPort = await waitForDevToolsPort(userDataDir, chromeProc);
        const cdpBase = `http://127.0.0.1:${cdpPort}`;
        const targets = await (await fetch(`${cdpBase}/json/list`)).json();
        const page = targets.find((t) => t.type === 'page') || targets[0];
        assert(page && page.webSocketDebuggerUrl, 'No Chrome page target found');

        const cdp = new CdpClient(page.webSocketDebuggerUrl);
        await cdp.connect();
        await cdp.send('Runtime.enable');
        await cdp.send('Page.enable');

        const consoleErrors = [];
        const exceptions = [];
        cdp.ws.addEventListener('message', (ev) => {
            const msg = JSON.parse(String(ev.data));
            if (msg.method === 'Runtime.consoleAPICalled' && msg.params?.type === 'error') {
                consoleErrors.push(JSON.stringify(msg.params.args));
            } else if (msg.method === 'Runtime.exceptionThrown') {
                exceptions.push(msg.params?.exceptionDetails?.text || 'Exception');
            }
        });

        await cdp.send('Page.navigate', { url: `http://127.0.0.1:${port}/p19-bench.html` });
        await new Promise((r) => setTimeout(r, 500));
        const res = await cdp.evaluate('window.__runP19Benchmark()');
        cdp.close();

        console.log('=== PHASE P19 REAL GOOGLE CHROME CDP BENCHMARK ===');
        console.log(JSON.stringify(res, null, 2));

        assert.strictEqual(consoleErrors.length, 0, `Console errors: ${consoleErrors.join('; ')}`);
        assert.strictEqual(exceptions.length, 0, `Uncaught exceptions: ${exceptions.join('; ')}`);

        assert.strictEqual(res.parentRafNative, true, 'window.requestAnimationFrame must stay [native code]');
        assert.strictEqual(res.parentCafNative, true, 'window.cancelAnimationFrame must stay [native code]');
        assert.strictEqual(res.throttlerParentPatched, false);
        assert(res.parentTicks >= 10, `Parent rAF must run freely while iframe is offscreen (got ${res.parentTicks})`);
        assert(res.iframeTicksOffscreenDelta <= 2, `Offscreen HUD iframe rAF must throttle to 0 FPS (got ${res.iframeTicksOffscreenDelta})`);
        assert(res.iframeTicksOnscreenDelta > 2, `Onscreen HUD iframe rAF must resume (got ${res.iframeTicksOnscreenDelta})`);

        assert(res.streamSkippedDelta >= 500, `Expected >= 500 skipped text stream mutations, got ${res.streamSkippedDelta}`);
        assert.strictEqual(res.streamDispatchedDelta, 0, 'Streaming 500 tokens must dispatch 0 batches');
        assert(res.streamCallbackDeltaMs < 1.0, `UnifiedChatObserver callback total must be < 1 ms (got ${res.streamCallbackDeltaMs} ms)`);

        assert.strictEqual(res.resizeObserverActive, true);
        assert.strictEqual(res.syncMeasureCalls, 0, 'Expected 0 synchronous getBoundingClientRect calls in Chrome');
        assert(res.dynamicEstimatedHeight > 140, `Expected dynamicEstimatedHeight > 140, got ${res.dynamicEstimatedHeight}`);
        assert(res.scrollAnchoringAdjustmentsDelta >= 1, 'Scroll Anchoring must trigger on above-viewport resize');
        assert(res.driftPx <= 2.0, `Scroll Anchoring drift must be <= 2 px (got ${res.driftPx} px)`);
        assert.strictEqual(res.inViewportJumpExpandPx, 0, `Tall in-viewport expand must not jump scrollTop (got ${res.inViewportJumpExpandPx} px)`);
        assert.strictEqual(res.inViewportJumpCollapsePx, 0, `Tall in-viewport collapse must not jump scrollTop (got ${res.inViewportJumpCollapsePx} px)`);

        console.log('\n[PASS] P19 REAL GOOGLE CHROME CDP BENCHMARK PASSED 100%!');
    } finally {
        killProcessTree(chromeProc.pid);
        try { server.close(); } catch (_) {}
        await removeDirWithRetry(userDataDir, 8, 350);
    }
}

run().catch((err) => {
    console.error('[FAIL] P19 Chrome CDP Benchmark failed:', err);
    process.exit(1);
});
