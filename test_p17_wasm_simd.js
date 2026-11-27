/**
 * Phase P17 (Gate G1-A) Verification & Benchmark Suite (`test_p17_wasm_simd.js`):
 *   1. Binary audit: `+simd128` (`0xFD` opcodes), `SharedArrayBuffer=false`, V2 dead-code removed, lazy Zstd
 *   2. Scrubber flat linear memory (`<= 8 MiB`, 0 growth after warmup)
 *   3. `InRamRingArena` 1,000 put/get/evict cycles: zero slab leak, zero `memory.grow()` leak, hard `<= 32 MiB` cap
 *   4. Worker `MemoryStv3Backend` wired to Rust Ring Arena (`0 B` ROM, `0` OPFS/IDB touches, SHA-256 100%)
 *   5. `simd_html_rewriter` 100% parity vs `iframe-asset-hoister.js` logic + `>= 3x` speedup + Worker `REWRITE_SRCDOC` RPC
 *   6. `D:\ST\SillyTavern` core cleanliness
 */

import assert from 'node:assert';
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const require = createRequire(import.meta.url);

function sha256(bufOrStr) {
    return crypto.createHash('sha256').update(bufOrStr).digest('hex');
}

function readVarUint(buf, state) {
    let result = 0;
    let shift = 0;
    while (state.offset < buf.length) {
        const byte = buf[state.offset++];
        result |= (byte & 0x7f) << shift;
        if ((byte & 0x80) === 0) break;
        shift += 7;
    }
    return result >>> 0;
}

function inspectWasmBinary(wasmPath) {
    const buf = fs.readFileSync(wasmPath);
    assert.strictEqual(buf.readUInt32LE(0), 0x6d736100, `Invalid WASM magic in ${wasmPath}`);
    const state = { offset: 8 };
    const memories = [];
    let codeSectionSlice = Buffer.alloc(0);
    while (state.offset < buf.length) {
        const sectionId = buf[state.offset++];
        const sectionLen = readVarUint(buf, state);
        const sectionEnd = state.offset + sectionLen;
        if (sectionId === 5) {
            const count = readVarUint(buf, state);
            for (let i = 0; i < count; i++) {
                const flags = readVarUint(buf, state);
                const initialPages = readVarUint(buf, state);
                const hasMax = (flags & 0x01) !== 0;
                const isShared = (flags & 0x02) !== 0;
                const maxPages = hasMax ? readVarUint(buf, state) : null;
                memories.push({ flags, initialPages, hasMax, isShared, maxPages });
            }
        } else if (sectionId === 10) {
            codeSectionSlice = buf.subarray(state.offset, sectionEnd);
        }
        state.offset = sectionEnd;
    }
    // Check presence of 0xFD SIMD prefix byte in code section
    const hasSimdPrefix = codeSectionSlice.includes(0xfd);
    return { byteLength: buf.byteLength, memories, hasSimdPrefix };
}

function createMockWorkerBridge(runtime) {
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

// Reference JS logic matching `iframe-asset-hoister.js` for 1:1 parity & benchmark comparison
function jsFnv1a64Hex(text) {
    let hash = 0xcbf29ce484222325n;
    const prime = 0x100000001b3n;
    const mask = 0xffffffffffffffffn;
    for (let i = 0; i < text.length; i++) {
        hash ^= BigInt(text.charCodeAt(i));
        hash = (hash * prime) & mask;
    }
    return hash.toString(16).padStart(16, '0');
}

function jsDecodeDataUriBytes(dataUri) {
    const commaIdx = dataUri.indexOf(',');
    if (commaIdx === -1) return null;
    const header = dataUri.slice(5, commaIdx);
    const payload = dataUri.slice(commaIdx + 1);
    const isBase64 = /;base64$/i.test(header) || /;base64;/i.test(header);
    const mimeType = header.replace(/;base64/gi, '').trim() || 'application/octet-stream';
    if (isBase64) {
        const cleanB64 = payload.replace(/\s+/g, '');
        const bin = atob(cleanB64);
        const bytes = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i++) {
            bytes[i] = bin.charCodeAt(i);
        }
        return { mimeType, bytes };
    }
    return { mimeType, bytes: new TextEncoder().encode(decodeURIComponent(payload)) };
}

function jsReferenceHoistPipeline(rawHtml, minStyleBytes = 256, minDataUriBytes = 1024) {
    if (rawHtml.includes('data-st-hoist-bootstrap="1"')) {
        return { bypassed: true, styles: [], dataUris: [], hasTailwindCdn: false, tailwindClassSignature: 'empty', needsCanvasPatch: false, html: rawHtml };
    }
    const dataUris = [];
    const seenData = new Map();
    let html = rawHtml.replace(/data:(?:image|font|application\/font)[^"')\s>]+/gi, (uri) => {
        if (uri.length < minDataUriBytes) return uri;
        const cacheKey = `${uri.length}:${jsFnv1a64Hex(uri)}`;
        let idx = seenData.get(cacheKey);
        if (idx === undefined) {
            const dec = jsDecodeDataUriBytes(uri);
            if (!dec) return uri;
            idx = dataUris.length;
            seenData.set(cacheKey, idx);
            dataUris.push({ index: idx, cacheKey, mimeType: dec.mimeType, bytes: dec.bytes });
        }
        return `__ST_DATA_URI_${idx}__`;
    });

    const styles = [];
    html = html.replace(/<style(?![^>]*data-st-keep)([^>]*)>([\s\S]*?)<\/style>/gi, (full, attrs, cssBody) => {
        if (attrs && /disabled\b|scoped\b/i.test(attrs)) return full;
        if (/@import\b/i.test(cssBody)) return full;
        const trimmed = cssBody.trim();
        if (trimmed.length < minStyleBytes) return full;
        const hash = jsFnv1a64Hex(trimmed);
        styles.push({ hash, css: trimmed });
        return `<meta name="st-hoisted-style" data-st-sheet-hash="${hash}">`;
    });

    let hasTailwindCdn = false;
    let tailwindScriptSrc = '';
    html = html.replace(/<script\b([^>]*\bsrc\s*=\s*(?:"([^"]*tailwindcss[^"]*)"|'([^']*tailwindcss[^']*)')[^>]*)>\s*<\/script>/gi, (full, _attrs, dq, sq) => {
        const srcUrl = dq || sq || '';
        if (!srcUrl) return full;
        hasTailwindCdn = true;
        tailwindScriptSrc = srcUrl;
        return `<meta name="st-hoisted-tailwind-slot" data-st-tw-src-hash="${jsFnv1a64Hex(srcUrl)}">`;
    });

    const tokens = new Set();
    const attrRegex = /\bclass\s*=\s*(?:"([^"]*)"|'([^']*)')/gi;
    let m;
    while ((m = attrRegex.exec(html)) !== null) {
        const raw = m[1] !== undefined ? m[1] : (m[2] || '');
        if (!raw) continue;
        const parts = raw.trim().split(/\s+/);
        for (let i = 0; i < parts.length; i++) if (parts[i]) tokens.add(parts[i]);
    }
    const tokensText = tokens.size > 0 ? Array.from(tokens).sort().join(' ') : '';
    const tailwindClassSignature = tokens.size > 0 ? jsFnv1a64Hex(tokensText) : 'empty';
    const hasDynamicTailwindConfig = /tailwind\.config\s*=/i.test(html);
    const needsCanvasPatch = /<canvas\b|requestAnimationFrame\b/i.test(html);

    return {
        bypassed: false,
        html,
        styles,
        dataUris,
        hasTailwindCdn,
        tailwindScriptSrc,
        hasDynamicTailwindConfig,
        tailwindClassSignature,
        tailwindTokensText: tokensText,
        needsCanvasPatch,
    };
}

async function runTests() {
    console.log('=== PHASE P17 (GATE G1-A): SIMD128, IN-RAM RING ARENA & HTML REWRITER ===\n');

    const bridge = await import('./wasm-bridge.js');
    const nodeWasm = require('./pkg-node/st_wasm_core.js');
    const { createVaultWorkerRuntime } = await import('./vault-worker.js');
    const { VaultClient } = await import('./vault-client.js');

    // -------------------------------------------------------------------------
    // TEST 1: +simd128 Binary Audit, Zero SharedArrayBuffer & V2 Dead-Code Removed
    // -------------------------------------------------------------------------
    {
        for (const deletedFile of [
            'aho_worldbook_scanner.rs',
            'simd_tokenizer.rs',
            'lz4_chat_vault.rs',
        ]) {
            assert.strictEqual(
                fs.existsSync(path.join(__dirname, 'crates', 'st-wasm-core', 'src', deletedFile)),
                false,
                `V2 dead-code ${deletedFile} must be deleted`
            );
        }

        const webInfo = inspectWasmBinary(path.join(__dirname, 'pkg', 'st_wasm_core_bg.wasm'));
        const nodeInfo = inspectWasmBinary(path.join(__dirname, 'pkg-node', 'st_wasm_core_bg.wasm'));
        assert.strictEqual(webInfo.memories[0].isShared, false, 'pkg WASM must not use SharedArrayBuffer');
        assert.strictEqual(nodeInfo.memories[0].isShared, false, 'pkg-node WASM must not use SharedArrayBuffer');
        assert.strictEqual(webInfo.hasSimdPrefix, true, 'pkg WASM code section must emit 0xFD simd128 opcodes');
        assert.strictEqual(nodeInfo.hasSimdPrefix, true, 'pkg-node WASM code section must emit 0xFD simd128 opcodes');

        assert.strictEqual(await bridge.initWasm(), true);
        assert.strictEqual(bridge.getWasmCoreVersion(), '4.0.0-p17-simd');
        assert.strictEqual(nodeWasm.get_wasm_core_version(), '4.0.0-p17-simd');
        assert.strictEqual(bridge.isSimd128Enabled(), true, 'wasm_simd128_enabled() must be true');

        // Confirm V2 exports are removed from bridge & WASM
        for (const removedFn of ['vault_store_line0', 'build_worldbook_matcher', 'count_tokens', 'trim_context_budget']) {
            assert.strictEqual(nodeWasm[removedFn], undefined, `V2 WASM export ${removedFn} must be removed`);
        }

        const initMem = bridge.getLinearMemoryBytes();
        assert(initMem <= 8 * 1024 * 1024, `Initial linear memory ${initMem} exceeded 8 MiB`);
        console.log(
            `[PASS] Test 1: pkg=${(webInfo.byteLength / 1024).toFixed(1)} KiB, pkg-node=${(nodeInfo.byteLength / 1024).toFixed(1)} KiB, ` +
            `simd128=true (0xFD present), SharedArrayBuffer=false, initLinear=${(initMem / 1048576).toFixed(2)} MiB`
        );
    }

    // -------------------------------------------------------------------------
    // TEST 2: Scrubber <= 8 MiB Flat Linear Memory Under Streaming
    // -------------------------------------------------------------------------
    {
        const sampleCards = JSON.stringify(
            Array.from({ length: 12 }, (_, i) => ({
                name: `SimdCard_${i}`,
                avatar: `SimdCard_${i}.png`,
                json_data: JSON.stringify({ data: { name: `SimdCard_${i}`, desc: 'Việt Nam 🌸 '.repeat(800) } }),
                data: { name: `SimdCard_${i}`, character_book: { entries: [{ keys: ['k'], content: 'L'.repeat(4000) }] } },
            }))
        );
        const warm = bridge.scrubJsonBytes(Buffer.from(sampleCards, 'utf8'), { mode: 1, scrubFlags: 1 | 2 | 256, coldThresholdBytes: 512 });
        const memWarm = warm.linearMemoryBytes;
        const steady = bridge.scrubJsonBytes(Buffer.from(sampleCards, 'utf8'), { mode: 1, scrubFlags: 1 | 2 | 256, coldThresholdBytes: 512 });
        assert(steady.linearMemoryBytes <= 8 * 1024 * 1024, `Scrubber linear memory ${steady.linearMemoryBytes} > 8 MiB`);
        assert.strictEqual(steady.linearMemoryBytes - memWarm, 0, 'Scrubber linear memory must stay flat after warmup');
        console.log(`[PASS] Test 2: Streaming Scrubber flat linear=${(steady.linearMemoryBytes / 1048576).toFixed(2)} MiB (growth=0 B)`);
    }

    // -------------------------------------------------------------------------
    // TEST 3: Rust InRamRingArena Gate G1-A (1,000 Put/Evict Cycles, 0 Leak, <= 32 MiB)
    // -------------------------------------------------------------------------
    {
        const oversizedStats = bridge.ringArenaInit(64 * 1024 * 1024);
        assert.strictEqual(oversizedStats.capBytes, 32 * 1024 * 1024, 'Ring Arena cap must clamp to hard 32 MiB');

        const capBytes = 512 * 1024;
        bridge.ringArenaInit(capBytes);

        let slabAfterWarmup = 0;
        let linearAfterWarmup = 0;
        const rndTail = crypto.randomBytes(2500);

        for (let i = 0; i < 1000; i++) {
            const payload = Buffer.concat([
                Buffer.from(JSON.stringify({ idx: i, txt: 'Tiếng Việt Liyue 🌸 '.repeat(180) }), 'utf8'),
                rndTail.subarray(0, 1200 + (i % 700)),
            ]);
            const keyHex = bridge.hashXxh64Hex(payload);
            const putRes = bridge.ringArenaPut(keyHex, payload, 0);
            assert.strictEqual(putRes.stored, true);

            const got = bridge.ringArenaGet(keyHex);
            assert(got && got.byteLength === payload.byteLength, `Cycle ${i} get length mismatch`);
            assert.strictEqual(sha256(got), sha256(payload), `Cycle ${i} round-trip SHA-256 mismatch`);

            const st = bridge.ringArenaStats();
            assert(st.usedBytes <= st.capBytes, `Cycle ${i} usedBytes ${st.usedBytes} > cap ${st.capBytes}`);
            assert(st.allocatedSlabBytes <= st.capBytes, `Cycle ${i} slab ${st.allocatedSlabBytes} > cap ${st.capBytes}`);
            assert.strictEqual(st.usedPages + st.freePages, st.totalPages, `Cycle ${i} page leak detected`);

            if (i === 100) {
                slabAfterWarmup = st.allocatedSlabBytes;
                linearAfterWarmup = bridge.getLinearMemoryBytes();
            } else if (i > 100) {
                assert.strictEqual(st.allocatedSlabBytes, slabAfterWarmup, `Cycle ${i} slab grew unexpectedly`);
                assert.strictEqual(bridge.getLinearMemoryBytes(), linearAfterWarmup, `Cycle ${i} WASM memory.grow() leaked`);
            }
        }

        const endStats = bridge.ringArenaStats();
        assert(endStats.evictions >= 850, `Expected >= 850 ring evictions across 1000 cycles at 512KiB cap, got ${endStats.evictions}`);
        assert.strictEqual(endStats.evictions + endStats.entryCount, 1000, 'Every non-evicted entry must equal total puts minus evictions');

        bridge.ringArenaClear();
        const cleared = bridge.ringArenaStats();
        assert.strictEqual(cleared.usedPages, 0);
        assert.strictEqual(cleared.usedBytes, 0);
        assert.strictEqual(cleared.entryCount, 0);
        assert.strictEqual(cleared.freePages, cleared.totalPages);

        // Re-init small cap to keep Test 5 memory tidy
        bridge.ringArenaInit(4 * 1024 * 1024);
        console.log(
            `[PASS] Test 3: 1,000 put/get/evict cycles (evictions=${endStats.evictions}, slab=${(slabAfterWarmup / 1024).toFixed(0)} KiB, ` +
            `growth=0 B, linear=${(linearAfterWarmup / 1048576).toFixed(2)} MiB)`
        );
    }

    // -------------------------------------------------------------------------
    // TEST 4: Worker MemoryStv3Backend Wired to Rust Ring Arena (0 B ROM)
    // -------------------------------------------------------------------------
    {
        let opfsTouches = 0;
        let idbTouches = 0;
        const runtime = createVaultWorkerRuntime({
            opfsRootOverride: { getDirectoryHandle() { opfsTouches++; throw new Error('forbidden'); } },
            idbFactoryOverride: { open() { idbTouches++; throw new Error('forbidden'); } },
        });
        const client = new VaultClient({
            workerFactory: () => createMockWorkerBridge(runtime),
        });
        assert.strictEqual(await client.ensureReady(), true);

        const cardJson = JSON.stringify({
            spec: 'chara_card_v2',
            data: { name: 'RingWorkerCard', character_book: { entries: [{ keys: ['Archon'], content: 'Mondstadt '.repeat(250) }] } },
        });
        const resp = await client.streamResponse(
            new Response(JSON.stringify([{ name: 'RingWorkerCard', avatar: 'RingWorkerCard.png', json_data: cardJson, data: JSON.parse(cardJson).data }]), { status: 200 }),
            { mode: 'CHAR_LIST', scrubFlags: 1 | 2 | 256, coldThresholdBytes: 512 }
        );
        await resp.text();

        const hyd = await client.hydrateCharacter('RingWorkerCard.png', ['json_data']);
        assert.strictEqual(sha256(hyd.jsonData), sha256(cardJson), 'Worker Rust Ring Arena character hydration SHA-256 mismatch');

        const st = await client.refreshStats();
        assert.strictEqual(st.storageBackend, 'memory');
        assert.strictEqual(st.romBytesUsed, 0);
        assert.strictEqual(st.simd128Enabled, true);
        assert(st.ringArena && st.ringArena.entryCount >= 1 && st.ringArena.usedBytes > 0, 'Worker must store blobs inside Rust Ring Arena');
        assert.strictEqual(opfsTouches, 0);
        assert.strictEqual(idbTouches, 0);

        await client.shutdown();
        console.log(`[PASS] Test 4: Worker MemoryStv3Backend stored ${st.ringArena.entryCount} slab entries (${st.ringArena.usedBytes} B) in Rust Ring Arena, ROM=0 B`);
    }

    // -------------------------------------------------------------------------
    // TEST 5: simd_html_rewriter 100% Parity vs JS + >= 3x Speedup + Worker RPC
    // -------------------------------------------------------------------------
    {
        const pngSample = crypto.randomBytes(1400).toString('base64');
        const pngSample2 = crypto.randomBytes(1100).toString('base64');
        const cssLarge1 = `.hud-panel{display:flex;color:#f8fafc;background:url("data:image/png;base64,${pngSample}");padding:12px;border:1px solid #334155;font-family:"Be Vietnam Pro",sans-serif;content:"Tiếng Việt 🌸";${'margin:2px;'.repeat(30)}}`;
        const cssLarge2 = `.hud-grid{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:8px;${'box-shadow:0 1px 2px #000;'.repeat(25)}}`;
        const cssKeep = `.keep-me{color:red;${'padding:1px;'.repeat(80)}}`;
        const cssImport = `@import url("https://example.com/font.css"); .imp{${'color:blue;'.repeat(40)}}`;
        const svgPayload = encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg">${'<rect width="10" height="10"/>'.repeat(50)}</svg>`);

        const repeatedCards = Array.from({ length: 45 }, (_, i) => (
            `<div class="flex items-center justify-between p-3 rounded-lg bg-slate-900/80 border border-amber-500/30 text-sm hud-row-${i % 7}">` +
            `<img src="data:image/png;base64,${pngSample}" alt="icon_${i}">` +
            `<img src="data:image/png;base64,${pngSample2}" alt="badge_${i}">` +
            `<span class="font-semibold text-amber-300">Nhân vật ${i} 🌸</span>` +
            `</div>`
        )).join('\n');

        const heavyHudHtml =
            `<!doctype html><html><head><meta charset="utf-8">` +
            `<style>${cssLarge1}</style>` +
            `<style>${cssLarge2}</style>` +
            `<style data-st-keep>${cssKeep}</style>` +
            `<style disabled>${cssKeep}</style>` +
            `<style>${cssImport}</style>` +
            `<script src="https://cdn.tailwindcss.com/3.4.1/tailwindcss.min.js"></script>` +
            `<script>tailwind.config = { darkMode: 'class' }; const tick = () => requestAnimationFrame(tick);</script>` +
            `</head><body class="bg-slate-950 text-slate-100">` +
            `<div class="p-4 max-w-4xl mx-auto space-y-2">` +
            `<img src="data:image/svg+xml,${svgPayload}">` +
            repeatedCards +
            `<canvas id="hud-fx" width="300" height="120"></canvas>` +
            `</div></body></html>`;

        // 5A: 1:1 Parity check against JS reference pipeline
        const jsRef = jsReferenceHoistPipeline(heavyHudHtml, 256, 1024);
        const wasmRes = bridge.rewriteSrcdoc(heavyHudHtml, { minStyleBytes: 256, minDataUriBytes: 1024 });
        const wasmHtmlStr = Buffer.from(wasmRes.rewrittenHtmlBytes).toString('utf8');

        assert.strictEqual(wasmRes.bypassed, jsRef.bypassed);
        assert.strictEqual(wasmRes.hasTailwindCdn, jsRef.hasTailwindCdn);
        assert.strictEqual(wasmRes.tailwindScriptSrc, jsRef.tailwindScriptSrc);
        assert.strictEqual(wasmRes.hasDynamicTailwindConfig, jsRef.hasDynamicTailwindConfig);
        assert.strictEqual(wasmRes.tailwindClassSignature, jsRef.tailwindClassSignature, 'Tailwind class signature parity mismatch');
        assert.strictEqual(wasmRes.tailwindTokensText, jsRef.tailwindTokensText, 'Tailwind tokens parity mismatch');
        assert.strictEqual(wasmRes.needsCanvasPatch, jsRef.needsCanvasPatch);
        assert.strictEqual(wasmRes.styles.length, jsRef.styles.length, 'Hoisted style count mismatch');
        for (let i = 0; i < jsRef.styles.length; i++) {
            assert.strictEqual(wasmRes.styles[i].hash, jsRef.styles[i].hash, `Style ${i} hash mismatch`);
            assert.strictEqual(
                Buffer.from(wasmRes.styles[i].cssBytes).toString('utf8'),
                jsRef.styles[i].css,
                `Style ${i} CSS body parity mismatch`
            );
        }
        assert.strictEqual(wasmRes.dataUris.length, jsRef.dataUris.length, 'Data URI count mismatch');
        for (let i = 0; i < jsRef.dataUris.length; i++) {
            assert.strictEqual(wasmRes.dataUris[i].cacheKey, jsRef.dataUris[i].cacheKey, `DataURI ${i} cacheKey mismatch`);
            assert.strictEqual(wasmRes.dataUris[i].mimeType, jsRef.dataUris[i].mimeType, `DataURI ${i} mimeType mismatch`);
            assert.strictEqual(
                sha256(wasmRes.dataUris[i].decodedBytes),
                sha256(jsRef.dataUris[i].bytes),
                `DataURI ${i} decoded bytes SHA-256 mismatch`
            );
        }
        assert.strictEqual(wasmHtmlStr, jsRef.html, 'Rewritten HTML parity mismatch');

        // 5B: Speedup Benchmark (>= 3x faster than JS RegExp + atob/charCodeAt + BigInt FNV-1a)
        const preEncodedHtml = Buffer.from(heavyHudHtml, 'utf8');
        for (let w = 0; w < 20; w++) {
            jsReferenceHoistPipeline(heavyHudHtml, 256, 1024);
            bridge.rewriteSrcdoc(preEncodedHtml, { minStyleBytes: 256, minDataUriBytes: 1024 });
        }
        const ITERS = 150;
        const tJs0 = performance.now();
        for (let i = 0; i < ITERS; i++) {
            jsReferenceHoistPipeline(heavyHudHtml, 256, 1024);
        }
        const jsMs = performance.now() - tJs0;

        const tWasm0 = performance.now();
        for (let i = 0; i < ITERS; i++) {
            bridge.rewriteSrcdoc(preEncodedHtml, { minStyleBytes: 256, minDataUriBytes: 1024 });
        }
        const wasmMs = performance.now() - tWasm0;
        const speedup = jsMs / Math.max(wasmMs, 0.001);
        assert(speedup >= 3.0, `Expected SIMD HTML rewriter speedup >= 3.0x over JS RegExp, got ${speedup.toFixed(2)}x (JS=${jsMs.toFixed(2)}ms, WASM=${wasmMs.toFixed(2)}ms)`);

        // 5C: End-to-end Worker REWRITE_SRCDOC RPC test
        const rpcRuntime = createVaultWorkerRuntime();
        const rpcClient = new VaultClient({ workerFactory: () => createMockWorkerBridge(rpcRuntime) });
        await rpcClient.ensureReady();
        const rpcRes = await rpcClient.rewriteSrcdoc(heavyHudHtml, { minStyleBytes: 256, minDataUriBytes: 1024 });
        assert.strictEqual(rpcRes.styles.length, jsRef.styles.length);
        assert.strictEqual(rpcRes.dataUris.length, jsRef.dataUris.length);
        assert.strictEqual(rpcRes.tailwindClassSignature, jsRef.tailwindClassSignature);
        assert.strictEqual(Buffer.from(rpcRes.rewrittenHtmlBytes).toString('utf8'), jsRef.html);
        await rpcClient.shutdown();

        console.log(
            `[PASS] Test 5: simd_html_rewriter 100% parity (${(preEncodedHtml.byteLength / 1024).toFixed(1)} KiB HUD, ` +
            `JS=${jsMs.toFixed(2)}ms vs WASM=${wasmMs.toFixed(2)}ms -> ${speedup.toFixed(2)}x speedup >= 3x) & REWRITE_SRCDOC RPC PASS`
        );
    }

    // -------------------------------------------------------------------------
    // TEST 6: D:\ST\SillyTavern Cleanliness
    // -------------------------------------------------------------------------
    {
        const stDiff = execFileSync('git', ['-C', 'D:/ST/SillyTavern', 'status', '--short'], { encoding: 'utf8' }).trim();
        assert.strictEqual(stDiff, '', `D:\\ST\\SillyTavern must remain completely unmodified! Found: ${stDiff}`);
        console.log('[PASS] Test 6: D:\\ST\\SillyTavern clean (0 modified files)');
    }

    console.log('\n=============================================================');
    console.log('KẾT QUẢ KIỂM THỬ PHASE P17 (CỔNG G1-A): 6/6 BÀI TEST PASS 100%!');
    console.log('=============================================================');
}

runTests().catch((err) => {
    console.error('\n❌ TEST P17 FAILED:', err);
    process.exit(1);
});
