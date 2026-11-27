/**
 * Phase P20 Real Google Chrome CDP Audit (`benchmarks/p20_seamless_hud_cdp.mjs`, Gate G1-B)
 *
 * Verifies P20 Seamless HUD Engine invariants on real headless Google Chrome via CDP:
 *  1. Real Worker `VaultClient` (`storagePreference: 'memory'`, `0 B` ROM) + Rust WASM `simd128`
 *     `REWRITE_SRCDOC` connected to `IframeAssetHoister` (`simdWorkerRewrites > 0`, `simdCacheHits > 0`).
 *  2. Mount 25 Heavy HUDs (inline `<style>`, Base64 `data:` URI, `<canvas>`, `uiState` inputs/details/scroll).
 *  3. Run 50 cycles alternating scroll-and-dwell (`150 ms`) and `pointerenter` auto-wake:
 *     - `0` `.st-rehydrate-pill` elements in Light DOM or any ShadowRoot.
 *     - `maxLiveIframes <= 4` across all 50 cycles.
 *     - `0` white-flash frames on Double-Buffered Swap (staging iframe stays same DOM node, revealed atomically as Shadow host disappears).
 *     - `100%` `uiState` preserved across cycles.
 *     - `0` Blink `Documents`/`Frames` leak after 50 cycles (measured via CDP `Performance.getMetrics` + GC).
 *     - `0` console errors, `0` uncaught exceptions, clean Chrome & temp-dir teardown.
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
    constructor(wsUrl, defaultTimeoutMs = 45000) {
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

    async getMetricMap() {
        const res = await this.send('Performance.getMetrics');
        const map = {};
        for (const m of res.metrics || []) {
            map[m.name] = m.value;
        }
        return map;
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
    // 1x1 valid PNG + 1.5KB comment padding inside SVG data URI for heavy URI test
    const validPngB64 = 'iVBORw0KGgoAAAANSUhEUgAAAAQAAAAECAYAAACp8Z5+AAAAIUlEQVQIW2NkYGD4z8DAwMgABYwgFqwAJIARxEYRQC0OAAkQAgXh1c2VAAAAAElFTkSuQmCC';
    const bigSvgB64 = Buffer.from(
        `<svg xmlns="http://www.w3.org/2000/svg" width="32" height="16"><rect width="32" height="16" fill="#38bdf8"/><!-- ${'x'.repeat(1400)} --></svg>`
    ).toString('base64');

    return `<!doctype html>
<html>
<head>
<meta charset="utf-8">
<style>
  body { margin: 0; font-family: sans-serif; background: #14161c; color: #eee; }
  #chat { height: 760px; overflow-y: auto; border: 1px solid #333; padding: 10px; position: relative; }
  .mes { margin-bottom: 16px; border: 1px solid #2b2f3a; padding: 8px; box-sizing: border-box; background: #1c2029; position: relative; }
  iframe.hud-frame { width: 100%; height: 220px; border: 0; display: block; }
</style>
</head>
<body>
<div id="chat"></div>
<script type="module">
import { VaultClient } from '/vault-client.js';
import { UnifiedChatObserver } from '/unified-chat-observer.js';
import { IframeAssetHoister } from '/iframe-asset-hoister.js';
import { CssCompositorGuard } from '/css-compositor-guard.js';
import { CanvasThrottler } from '/canvas-throttler.js';
import { IframePoolManager } from '/iframe-pool-manager.js';

const chat = document.getElementById('chat');
const nextFrame = () => new Promise((r) => requestAnimationFrame(() => r()));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const vaultClient = new VaultClient({
  workerUrl: '/vault-worker.js',
  wasmUrl: '/pkg/st_wasm_core_bg.wasm',
  storagePreference: 'memory',
  codecPreference: 'lz4',
});

const unifiedObserver = new UnifiedChatObserver({ chatSelector: '#chat' });
unifiedObserver.start(chat);

const hoister = new IframeAssetHoister({
  chatSelector: '#chat',
  minStyleBytes: 256,
  minDataUriBytes: 1024,
  unifiedObserver,
  vaultClient,
});
hoister.init();

const compositor = new CssCompositorGuard({ chatSelector: '#chat', maxBlurPx: 8, unifiedObserver });
compositor.init();

const throttler = new CanvasThrottler({ chatSelector: '#chat', targetIdleFps: 30, activeDurationMs: 3000, unifiedObserver });
throttler.init();

const pool = new IframePoolManager({
  chatSelector: '#chat',
  maxActiveSlots: 4,
  dwellMs: 150,
  swapTimeoutMs: 1500,
  pinnedCooldownMs: 0,
  hoister,
  compositorGuard: compositor,
  canvasThrottler: throttler,
  unifiedObserver,
});
pool.init();

function buildHeavyHudHtml(idx) {
  const css = ('.card-' + idx + '{display:flex;align-items:center;gap:10px;padding:12px;border-radius:10px;background:#0f172a;color:#e2e8f0;border:1px solid #334155;} ').repeat(10);
  return '<!doctype html><html><head><style>' + css + '</style></head><body style="margin:0;background:#0f172a;color:#e2e8f0;">' +
    '<div class="card-' + idx + '">' +
    '<img src="data:image/png;base64,${validPngB64}" width="16" height="16">' +
    '<img src="data:image/svg+xml;base64,${bigSvgB64}" width="32" height="16">' +
    '<canvas id="cv" width="90" height="32"></canvas>' +
    '<input id="hud-input" type="text" value="init-' + idx + '">' +
    '<input id="hud-check" type="checkbox">' +
    '<details id="hud-det"><summary>HUD #' + idx + '</summary><div>Detail</div></details>' +
    '<div id="hud-box" style="height:40px;overflow:auto;"><div style="height:240px;">Scroll #' + idx + '</div></div>' +
    '</div>' +
    '<script>var c=document.getElementById("cv");if(c&&c.getContext){var x=c.getContext("2d");x.fillStyle="#38bdf8";x.fillRect(0,0,60,24);}<\\/script>' +
    '</body></html>';
}

function countAllHibernationPills() {
  let count = document.querySelectorAll('.st-rehydrate-pill').length;
  for (const host of document.querySelectorAll('.st-shadow-snapshot-host')) {
    if (host.shadowRoot) {
      count += host.shadowRoot.querySelectorAll('.st-rehydrate-pill').length;
    }
  }
  return count;
}

window.__p20Setup = async () => {
  await vaultClient.ensureReady();

  // Pre-warm via Worker Rust SIMD REWRITE_SRCDOC before mounting 25 Heavy HUDs
  const hudHtmlList = [];
  for (let i = 0; i < 25; i++) {
    const html = buildHeavyHudHtml(i);
    hudHtmlList.push(html);
    await hoister.prepareSrcdocAsync(html);
  }

  // Temporarily disable pool auto-eviction while all 25 iframes mount & receive initial uiState
  pool.setEnabled(false);

  const loadPromises = [];
  for (let i = 0; i < 25; i++) {
    const mes = document.createElement('div');
    mes.className = 'mes';
    mes.setAttribute('mesid', String(i));
    const fr = document.createElement('iframe');
    fr.id = 'TH-message--' + i + '-0';
    fr.name = fr.id;
    fr.className = 'hud-frame';
    loadPromises.push(new Promise((resolve) => {
      fr.addEventListener('load', () => resolve(fr), { once: true });
    }));
    fr.srcdoc = hudHtmlList[i];
    mes.appendChild(fr);
    chat.appendChild(mes);
  }

  await Promise.all(loadPromises);
  await nextFrame();

  // Set deterministic uiState on ALL 25 live HUDs before pool settles
  for (let i = 0; i < 25; i++) {
    const fr = document.getElementById('TH-message--' + i + '-0');
    if (fr && fr.contentDocument && fr.contentDocument.body) {
      const inp = fr.contentDocument.body.querySelector('#hud-input');
      const chk = fr.contentDocument.body.querySelector('#hud-check');
      const det = fr.contentDocument.body.querySelector('#hud-det');
      const box = fr.contentDocument.body.querySelector('#hud-box');
      if (inp) inp.value = 'state-' + i;
      if (chk) chk.checked = (i % 2 === 0);
      if (det) det.open = (i % 3 === 0);
      if (box) box.scrollTop = 45 + i;
    }
  }

  // Scroll to bottom and re-enable Pool so top 21 HUDs hibernate cleanly with captured uiState
  chat.scrollTop = chat.scrollHeight;
  await sleep(100);
  pool.setEnabled(true);
  await sleep(200);
  pool.reconcilePool();
  await sleep(100);
  await nextFrame();

  return {
    vaultReady: vaultClient.isReady(),
    romBytesUsed: vaultClient.getStats().romBytesUsed,
    liveAfterSettle: document.querySelectorAll('#chat iframe').length,
    snapshotsAfterSettle: pool.getStats().hibernatedSnapshots,
    pillsAfterSettle: countAllHibernationPills(),
  };
};

window.__p20RunCycles = async () => {
  let maxLiveSeen = 0;
  let pillCountMax = 0;
  let whiteFlashCount = 0;
  let uiStateChecks = 0;
  let uiStatePassed = 0;
  let dwellWakes = 0;
  let pointerWakes = 0;

  for (let cycle = 0; cycle < 50; cycle++) {
    const targetIdx = (cycle * 3) % 21; // Targets across hibernated range 0..20
    const mes = chat.querySelector('.mes[mesid="' + targetIdx + '"]');
    if (!mes) continue;

    // Scroll target into viewport
    chat.scrollTop = Math.max(0, mes.offsetTop - 40);
    await sleep(60);

    const targetId = 'TH-message--' + targetIdx + '-0';
    const host = mes.querySelector('.st-shadow-snapshot-host[data-st-iframe-id="' + targetId + '"]');

    if (host) {
      if (cycle % 2 === 0) {
        // Dwell trigger: wait >= 150ms for scroll settle + dwell auto-wake
        await sleep(240);
        dwellWakes++;
      } else {
        // Instant pointerenter trigger
        host.dispatchEvent(new PointerEvent('pointerenter', { bubbles: false }));
        pointerWakes++;
      }

      // Wait for staging -> swap commit (poll up to 1200ms)
      const deadline = performance.now() + 1200;
      let wokeIframe = null;
      while (performance.now() < deadline) {
        await nextFrame();
        const curHost = mes.querySelector('.st-shadow-snapshot-host[data-st-iframe-id="' + targetId + '"]');
        const curLive = mes.querySelector('iframe[id="' + targetId + '"]:not([data-st-staging-wake="1"])');
        if (!curHost && !curLive) {
          whiteFlashCount++;
        }
        if (curLive && !curHost) {
          wokeIframe = curLive;
          break;
        }
      }

      if (wokeIframe && wokeIframe.contentDocument && wokeIframe.contentDocument.body) {
        uiStateChecks++;
        const inp = wokeIframe.contentDocument.body.querySelector('#hud-input');
        const chk = wokeIframe.contentDocument.body.querySelector('#hud-check');
        const det = wokeIframe.contentDocument.body.querySelector('#hud-det');
        const box = wokeIframe.contentDocument.body.querySelector('#hud-box');
        const ok =
          inp && inp.value === 'state-' + targetIdx &&
          chk && chk.checked === (targetIdx % 2 === 0) &&
          det && det.open === (targetIdx % 3 === 0) &&
          box && box.scrollTop >= 40;
        if (ok) uiStatePassed++;
        else {
          if (!window.__uiFailLogs) window.__uiFailLogs = [];
          window.__uiFailLogs.push({
            cycle,
            targetIdx,
            inp: inp ? inp.value : null,
            chk: chk ? chk.checked : null,
            det: det ? det.open : null,
            scrollTop: box ? box.scrollTop : null,
          });
        }
      }
    }

    const liveNow = document.querySelectorAll('#chat iframe:not([data-st-staging-wake="1"])').length;
    if (liveNow > maxLiveSeen) maxLiveSeen = liveNow;
    const pillsNow = countAllHibernationPills();
    if (pillsNow > pillCountMax) pillCountMax = pillsNow;
  }

  // Return scroll to bottom and settle
  chat.scrollTop = chat.scrollHeight;
  await sleep(300);
  pool.reconcilePool();
  await sleep(150);
  await nextFrame();

  return {
    maxLiveSeen,
    finalLiveIframes: document.querySelectorAll('#chat iframe').length,
    finalSnapshots: pool.getStats().hibernatedSnapshots,
    pillCountMax,
    whiteFlashCount,
    uiStateChecks,
    uiStatePassed,
    uiFailLogs: window.__uiFailLogs || [],
    dwellWakes,
    pointerWakes,
    poolStats: pool.getStats(),
    hoisterStats: hoister.getStats(),
    romBytesUsed: vaultClient.getStats().romBytesUsed,
  };
};
</script>
</body>
</html>`;
}

function getMimeType(filePath) {
    if (filePath.endsWith('.js') || filePath.endsWith('.mjs')) return 'application/javascript; charset=utf-8';
    if (filePath.endsWith('.wasm')) return 'application/wasm';
    if (filePath.endsWith('.css')) return 'text/css; charset=utf-8';
    if (filePath.endsWith('.html')) return 'text/html; charset=utf-8';
    return 'application/octet-stream';
}

function startServer() {
    const html = buildBenchHtml();
    const server = http.createServer((req, res) => {
        const reqPath = (req.url || '/').split('?')[0];
        if (reqPath === '/p20-bench.html') {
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
    const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'st-p20-cdp-'));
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
        await cdp.send('Performance.enable');
        await cdp.send('HeapProfiler.enable');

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

        await cdp.send('Page.navigate', { url: `http://127.0.0.1:${port}/p20-bench.html` });
        await new Promise((r) => setTimeout(r, 600));

        const setupRes = await cdp.evaluate('window.__p20Setup()');
        await cdp.send('HeapProfiler.collectGarbage');
        await new Promise((r) => setTimeout(r, 250));
        const metricsBefore = await cdp.getMetricMap();

        const cycleRes = await cdp.evaluate('window.__p20RunCycles()');
        await cdp.send('HeapProfiler.collectGarbage');
        await new Promise((r) => setTimeout(r, 300));
        const metricsAfter = await cdp.getMetricMap();

        cdp.close();

        const docsDelta = (metricsAfter.Documents || 0) - (metricsBefore.Documents || 0);
        const framesDelta = (metricsAfter.Frames || 0) - (metricsBefore.Frames || 0);

        const summary = {
            setup: setupRes,
            cycles: cycleRes,
            blinkMetrics: {
                documentsBefore: metricsBefore.Documents,
                documentsAfter: metricsAfter.Documents,
                documentsDelta: docsDelta,
                framesBefore: metricsBefore.Frames,
                framesAfter: metricsAfter.Frames,
                framesDelta,
            },
        };

        console.log('=== PHASE P20 REAL GOOGLE CHROME CDP GATE G1-B AUDIT ===');
        console.log(JSON.stringify(summary, null, 2));

        assert.strictEqual(consoleErrors.length, 0, `Console errors: ${consoleErrors.join('; ')}`);
        assert.strictEqual(exceptions.length, 0, `Uncaught exceptions: ${exceptions.join('; ')}`);

        assert.strictEqual(setupRes.vaultReady, true, 'Worker VaultClient must initialize');
        assert.strictEqual(setupRes.romBytesUsed, 0, 'ROM bytes used must remain 0 B');
        assert.strictEqual(setupRes.pillsAfterSettle, 0, '0 .st-rehydrate-pill allowed after settle');
        assert.strictEqual(setupRes.liveAfterSettle, 4, 'Pool must settle at 4 live iframes');

        assert.strictEqual(cycleRes.pillCountMax, 0, '0 .st-rehydrate-pill allowed across 50 cycles');
        assert(cycleRes.maxLiveSeen <= 4, `maxLiveSeen must be <= 4, got ${cycleRes.maxLiveSeen}`);
        assert.strictEqual(cycleRes.whiteFlashCount, 0, `0 white-flash frames allowed, got ${cycleRes.whiteFlashCount}`);
        assert(cycleRes.uiStateChecks >= 25, `Expected >= 25 uiState roundtrip checks, got ${cycleRes.uiStateChecks}`);
        assert.strictEqual(cycleRes.uiStatePassed, cycleRes.uiStateChecks, `uiState parity must be 100% (${cycleRes.uiStatePassed}/${cycleRes.uiStateChecks})`);
        assert(cycleRes.hoisterStats.simdWorkerRewrites >= 1, 'Expected >= 1 Worker SIMD REWRITE_SRCDOC call');
        assert(cycleRes.hoisterStats.simdCacheHits >= 1, 'Expected >= 1 SIMD cache hit during auto-wake');
        assert.strictEqual(cycleRes.romBytesUsed, 0, 'ROM must remain 0 B');

        assert(docsDelta <= 0, `Blink Documents leak detected after 50 cycles + GC: delta=${docsDelta} (${metricsBefore.Documents} -> ${metricsAfter.Documents})`);
        assert(framesDelta <= 0, `Blink Frames leak detected after 50 cycles + GC: delta=${framesDelta} (${metricsBefore.Frames} -> ${metricsAfter.Frames})`);

        console.log('\n[PASS] P20 GATE G1-B GOOGLE CHROME CDP AUDIT PASSED 100%!');
    } finally {
        killProcessTree(chromeProc.pid);
        try { server.close(); } catch (_) {}
        await removeDirWithRetry(userDataDir, 8, 350);
    }
}

run().catch((err) => {
    console.error('[FAIL] P20 Chrome CDP Audit failed:', err);
    process.exit(1);
});
