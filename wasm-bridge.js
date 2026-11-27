/**
 * WebAssembly Bridge & Fail-Safe Runtime Manager for ST-Rust-Accelerator.
 * Orchestrates instantiation and FFI bindings for the st-wasm-core WebAssembly binary,
 * providing LZ4 chat vault compression, Aho-Corasick worldbook scanning, and token trimming.
 */

function debugLog(message, ...args) {
    if (typeof window !== 'undefined' && window.__ST_RUST_DEBUG) {
        console.debug(`[ST-Rust] ${message}`, ...args);
    }
}

let wasmInstance = null;
let isReady = false;
let forceDisabled = false;
let initPromise = null;

/**
 * Resolves browser/Node WASM binary URL using import.meta.url (ESM standard).
 *
 * @param {Object} [options={}]
 * @returns {string} Resolved URL or path to st_wasm_core_bg.wasm
 */
function resolveWasmUrl(options = {}) {
    if (options.wasmUrl) {
        return options.wasmUrl;
    }
    return new URL('./pkg/st_wasm_core_bg.wasm', import.meta.url).href;
}

/**
 * Instantiates WASM in browser / DOM-like ESM environments without deprecated signature warnings.
 *
 * @param {string} wasmUrl
 * @returns {Promise<Object>}
 */
async function instantiateBrowserWasm(wasmUrl) {
    const wasmGlue = await import('./pkg/st_wasm_core.js');
    const isNodeProcess = typeof process !== 'undefined' && Boolean(process.versions && process.versions.node);

    if (isNodeProcess && wasmUrl.startsWith('file://')) {
        const [{ readFile }, { fileURLToPath }] = await Promise.all([
            import('node:fs/promises'),
            import('node:url')
        ]);
        const bytes = await readFile(fileURLToPath(wasmUrl));
        await wasmGlue.default({ module_or_path: bytes });
        return wasmGlue;
    }

    try {
        await wasmGlue.default({ module_or_path: wasmUrl });
    } catch (_) {
        const response = await fetch(wasmUrl);
        const bytes = await response.arrayBuffer();
        await wasmGlue.default({ module_or_path: bytes });
    }
    return wasmGlue;
}

/**
 * Instantiates WASM in Node.js via ESM-safe createRequire.
 *
 * @returns {Promise<Object>}
 */
async function instantiateNodeWasm() {
    const { createRequire } = await import('node:module');
    const nodeRequire = createRequire(import.meta.url);
    try {
        return nodeRequire('./pkg-node/st_wasm_core.js');
    } catch (_) {
        return nodeRequire('./pkg/st_wasm_core.js');
    }
}

/**
 * Initializes the Rust WebAssembly module across Browser and Node.js runtimes.
 * Deduplicates concurrent initialization calls.
 *
 * @param {Object} [options={}] - Initialization options
 * @param {string} [options.wasmUrl] - Explicit URL or path to st_wasm_core_bg.wasm
 * @returns {Promise<boolean>} Resolves true if WebAssembly instantiated successfully
 */
async function initWasm(options = {}) {
    if (isReady && wasmInstance) return true;
    if (initPromise) return initPromise;

    initPromise = (async () => {
        try {
            const isWorkerScope =
                typeof WorkerGlobalScope !== 'undefined' &&
                typeof self !== 'undefined' &&
                self instanceof WorkerGlobalScope;
            const isBrowserRuntime =
                isWorkerScope ||
                (typeof window !== 'undefined' && typeof window.document !== 'undefined');

            if (isBrowserRuntime) {
                const wasmUrl = resolveWasmUrl(options);
                wasmInstance = await instantiateBrowserWasm(wasmUrl);
                isReady = true;
                if (typeof window !== 'undefined') {
                    window.__ST_RUST_READY = true;
                }
                if (typeof globalThis !== 'undefined') {
                    globalThis.__ST_RUST_READY = true;
                }
                debugLog(`Rust WASM Core v${wasmInstance.get_wasm_core_version()} initialized successfully.`);
                return true;
            } else {
                wasmInstance = await instantiateNodeWasm();
                isReady = true;
                if (typeof globalThis !== 'undefined') {
                    globalThis.__ST_RUST_READY = true;
                }
                return true;
            }
        } catch (err) {
            console.warn('[ST-Rust] Failed to initialize Rust WASM Core (Fail-Safe active):', err);
            isReady = false;
            if (typeof window !== 'undefined') {
                window.__ST_RUST_READY = false;
            }
            return false;
        } finally {
            if (!isReady) {
                initPromise = null;
            }
        }
    })();

    return initPromise;
}

/**
 * Sets whether WASM execution is forcefully disabled (e.g. for A/B testing).
 *
 * @param {boolean} enabled - Whether WASM should be enabled
 */
function setWasmEnabled(enabled) {
    forceDisabled = !enabled;
}

/**
 * Checks whether WASM core is ready and active.
 *
 * @returns {boolean} True if active and instantiated
 */
function isWasmReady() {
    if (forceDisabled) return false;
    return isReady && wasmInstance !== null;
}

function assertP10Ready() {
    if (!isWasmReady()) {
        throw new Error('WASM Streaming Engine v3 is not initialized; await initWasm() first');
    }
}

function getWasmCoreVersion() {
    assertP10Ready();
    return wasmInstance.get_wasm_core_version();
}

function getG0Constants() {
    assertP10Ready();
    return wasmInstance.get_g0_constants();
}

function getWasmMemory() {
    assertP10Ready();
    return wasmInstance.get_wasm_memory();
}

function getLinearMemoryBytes() {
    assertP10Ready();
    return wasmInstance.get_linear_memory_bytes();
}

function getArenaInfo() {
    assertP10Ready();
    return {
        memory: wasmInstance.get_wasm_memory(),
        inPtr: wasmInstance.wasm_in_ptr(),
        inCap: wasmInstance.wasm_in_cap(),
        outPtr: wasmInstance.wasm_out_ptr(),
        outCap: wasmInstance.wasm_out_cap(),
        blobPtr: wasmInstance.wasm_blob_ptr(),
        blobCap: wasmInstance.wasm_blob_cap(),
        maxLinearBytes: wasmInstance.wasm_max_linear_bytes(),
        linearBytes: wasmInstance.get_linear_memory_bytes(),
    };
}

/**
 * Creates a push-based zero-copy WASM Streaming Scrubber controller using fixed 1+1 MiB arena.
 */
function createStreamingScrubber(options = {}) {
    assertP10Ready();
    const {
        mode = 1,
        scrubFlags = 1 | 2,
        coldThresholdBytes = 65536,
        keepLastMessages = 15,
        expectedTotalMessages = 0,
        onOutChunk = null,
        onBlobChunk = null,
        onBlobComplete = null,
        collectOutput = !onOutChunk,
        collectBlobs = false,
    } = options;

    wasmInstance.stream_begin(mode, scrubFlags, coldThresholdBytes, keepLastMessages, expectedTotalMessages);

    const inPtr = wasmInstance.wasm_in_ptr();
    const inCap = wasmInstance.wasm_in_cap();
    const outPtr = wasmInstance.wasm_out_ptr();
    const blobPtr = wasmInstance.wasm_blob_ptr();
    const mem = wasmInstance.get_wasm_memory();

    const outParts = collectOutput ? [] : null;
    const completedBlobs = collectBlobs ? [] : null;
    const activeBlobParts = new Map();

    function drainStepOutputs(status) {
        const outLen = wasmInstance.stream_out_len();
        if (outLen > 0) {
            const outSlice = new Uint8Array(mem.buffer, outPtr, outLen).slice();
            if (onOutChunk) onOutChunk(outSlice);
            if (outParts) outParts.push(outSlice);
        }

        const blobLen = wasmInstance.stream_blob_len();
        if (status === 3 || blobLen > 0) {
            const meta = wasmInstance.stream_get_blob_meta();
            const blobSlice = blobLen > 0 ? new Uint8Array(mem.buffer, blobPtr, blobLen).slice() : new Uint8Array(0);
            if (onBlobChunk) onBlobChunk(blobSlice, meta);
            if (onBlobComplete || completedBlobs) {
                let list = activeBlobParts.get(meta.blobId);
                if (!list) {
                    list = [];
                    activeBlobParts.set(meta.blobId, list);
                }
                if (blobSlice.byteLength > 0) list.push(blobSlice);
                if (meta.isComplete) {
                    activeBlobParts.delete(meta.blobId);
                    const total = list.reduce((acc, c) => acc + c.byteLength, 0);
                    const full = new Uint8Array(total);
                    let pos = 0;
                    for (const part of list) {
                        full.set(part, pos);
                        pos += part.byteLength;
                    }
                    if (onBlobComplete) onBlobComplete(meta, full);
                    if (completedBlobs) completedBlobs.push({ meta, data: full });
                }
            }
        }
    }

    function feed(chunk) {
        const u8 = chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk);
        for (let off = 0; off < u8.byteLength; off += inCap) {
            const slice = u8.subarray(off, Math.min(off + inCap, u8.byteLength));
            new Uint8Array(mem.buffer, inPtr, slice.byteLength).set(slice);
            wasmInstance.stream_feed_begin(slice.byteLength);
            while (true) {
                const st = wasmInstance.stream_step();
                if (st === 255) {
                    throw new Error(wasmInstance.stream_last_error() || 'WASM stream_step failed');
                }
                drainStepOutputs(st);
                if (st === 0 || st === 2) break;
            }
        }
    }

    function finish() {
        while (true) {
            const st = wasmInstance.stream_finish();
            if (st === 255) {
                throw new Error(wasmInstance.stream_last_error() || 'WASM stream_finish failed');
            }
            drainStepOutputs(st);
            if (st === 2) break;
        }
        let outBytes = null;
        if (outParts) {
            const total = outParts.reduce((acc, c) => acc + c.byteLength, 0);
            outBytes = new Uint8Array(total);
            let pos = 0;
            for (const p of outParts) {
                outBytes.set(p, pos);
                pos += p.byteLength;
            }
        }
        return {
            outBytes,
            stats: wasmInstance.stream_get_stats(),
            blobs: completedBlobs,
            linearMemoryBytes: wasmInstance.get_linear_memory_bytes(),
        };
    }

    return { feed, finish };
}

function scrubJsonBytes(inputBytes, options = {}) {
    const scrubber = createStreamingScrubber(options);
    const u8 = inputBytes instanceof Uint8Array ? inputBytes : new Uint8Array(inputBytes);
    const stepSize = Math.max(1, Math.min(options.chunkSize || wasmInstance.wasm_in_cap(), wasmInstance.wasm_in_cap()));
    for (let off = 0; off < u8.byteLength; off += stepSize) {
        scrubber.feed(u8.subarray(off, Math.min(off + stepSize, u8.byteLength)));
    }
    return scrubber.finish();
}

function zstdCompress(data, level = 3) {
    assertP10Ready();
    const u8 = data instanceof Uint8Array ? data : new Uint8Array(data);
    const inCap = wasmInstance.wasm_in_cap();
    if (u8.byteLength > inCap) {
        throw new RangeError(`zstdCompress slice (${u8.byteLength}) exceeds IN_BUF (${inCap})`);
    }
    const mem = wasmInstance.get_wasm_memory();
    const inPtr = wasmInstance.wasm_in_ptr();
    const outPtr = wasmInstance.wasm_out_ptr();
    new Uint8Array(mem.buffer, inPtr, u8.byteLength).set(u8);
    const outLen = wasmInstance.wasm_zstd_compress_in_buf(u8.byteLength, level);
    return new Uint8Array(mem.buffer, outPtr, outLen).slice();
}

function zstdDecompress(compressed) {
    assertP10Ready();
    const u8 = compressed instanceof Uint8Array ? compressed : new Uint8Array(compressed);
    const inCap = wasmInstance.wasm_in_cap();
    if (u8.byteLength > inCap) {
        throw new RangeError(`zstdDecompress slice (${u8.byteLength}) exceeds IN_BUF (${inCap})`);
    }
    const mem = wasmInstance.get_wasm_memory();
    const inPtr = wasmInstance.wasm_in_ptr();
    const outPtr = wasmInstance.wasm_out_ptr();
    new Uint8Array(mem.buffer, inPtr, u8.byteLength).set(u8);
    const outLen = wasmInstance.wasm_zstd_decompress_in_buf(u8.byteLength);
    return new Uint8Array(mem.buffer, outPtr, outLen).slice();
}

function stv3EncodeChunk(chunk, flags = 0, codecPref = 1, timestampMs = Date.now()) {
    assertP10Ready();
    const u8 = chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk);
    const inCap = wasmInstance.wasm_in_cap();
    if (u8.byteLength > inCap) {
        throw new RangeError(`stv3EncodeChunk input (${u8.byteLength}) exceeds IN_BUF (${inCap})`);
    }
    const mem = wasmInstance.get_wasm_memory();
    const inPtr = wasmInstance.wasm_in_ptr();
    const outPtr = wasmInstance.wasm_out_ptr();
    new Uint8Array(mem.buffer, inPtr, u8.byteLength).set(u8);
    const outLen = wasmInstance.stv3_encode_in_buf(u8.byteLength, flags, codecPref, timestampMs);
    return new Uint8Array(mem.buffer, outPtr, outLen).slice();
}

function stv3DecodeChunk(blob) {
    assertP10Ready();
    const u8 = blob instanceof Uint8Array ? blob : new Uint8Array(blob);
    const inCap = wasmInstance.wasm_in_cap();
    if (u8.byteLength > inCap) {
        throw new RangeError(`stv3DecodeChunk blob (${u8.byteLength}) exceeds IN_BUF (${inCap})`);
    }
    const mem = wasmInstance.get_wasm_memory();
    const inPtr = wasmInstance.wasm_in_ptr();
    const outPtr = wasmInstance.wasm_out_ptr();
    new Uint8Array(mem.buffer, inPtr, u8.byteLength).set(u8);
    const outLen = wasmInstance.stv3_decode_in_buf(u8.byteLength);
    return new Uint8Array(mem.buffer, outPtr, outLen).slice();
}

function stv3InspectHeader(blob) {
    assertP10Ready();
    const u8 = blob instanceof Uint8Array ? blob : new Uint8Array(blob);
    const headerSlice = u8.byteLength > 32 ? u8.subarray(0, 32) : u8;
    return wasmInstance.stv3_inspect_header(headerSlice);
}

const _p10TextEncoder = typeof TextEncoder !== 'undefined' ? new TextEncoder() : null;
function toUtf8Bytes(data) {
    if (data instanceof Uint8Array) return data;
    if (typeof data === 'string') return _p10TextEncoder ? _p10TextEncoder.encode(data) : new Uint8Array(0);
    if (ArrayBuffer.isView(data)) return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
    return new Uint8Array(data);
}

function hashXxh64Hex(data) {
    assertP10Ready();
    const u8 = toUtf8Bytes(data);
    if (u8.byteLength <= 16384) {
        return wasmInstance.hash_xxh64_hex(u8);
    }
    const hasher = createStreamingHasher();
    hasher.update(u8);
    return hasher.digestXxh64Hex();
}

function hashBlake3Hex(data) {
    assertP10Ready();
    const u8 = toUtf8Bytes(data);
    if (u8.byteLength <= 16384) {
        return wasmInstance.hash_blake3_hex(u8);
    }
    const hasher = createStreamingHasher();
    hasher.update(u8);
    return hasher.digestBlake3Hex();
}

function createStreamingHasher() {
    assertP10Ready();
    wasmInstance.hash_stream_begin();
    const mem = wasmInstance.get_wasm_memory();
    const inPtr = wasmInstance.wasm_in_ptr();
    const inCap = wasmInstance.wasm_in_cap();
    return {
        update(chunk) {
            const u8 = toUtf8Bytes(chunk);
            for (let off = 0; off < u8.byteLength; off += inCap) {
                const slice = u8.subarray(off, Math.min(off + inCap, u8.byteLength));
                new Uint8Array(mem.buffer, inPtr, slice.byteLength).set(slice);
                wasmInstance.hash_stream_update_in_buf(slice.byteLength);
            }
        },
        digestXxh64Hex() {
            return wasmInstance.hash_stream_end_xxh64_hex();
        },
        digestBlake3Hex() {
            return wasmInstance.hash_stream_end_blake3_hex();
        },
    };
}

function isSimd128Enabled() {
    assertP10Ready();
    return Boolean(wasmInstance.wasm_simd128_enabled());
}

function ringArenaInit(capBytes = 32 * 1024 * 1024) {
    assertP10Ready();
    return wasmInstance.ring_arena_init(capBytes >>> 0);
}

function ringArenaPut(hash64Hex, data, flags = 0) {
    assertP10Ready();
    const u8 = toUtf8Bytes(data);
    const inCap = wasmInstance.wasm_in_cap();
    if (u8.byteLength <= inCap) {
        const mem = wasmInstance.get_wasm_memory();
        const inPtr = wasmInstance.wasm_in_ptr();
        new Uint8Array(mem.buffer, inPtr, u8.byteLength).set(u8);
        return wasmInstance.ring_arena_put_in_buf(String(hash64Hex), flags & 0xff, u8.byteLength);
    }
    return wasmInstance.ring_arena_put(String(hash64Hex), flags & 0xff, u8);
}

function ringArenaGet(hash64Hex) {
    assertP10Ready();
    const len = wasmInstance.ring_arena_get_to_out_buf(String(hash64Hex));
    if (len >= 0) {
        const mem = wasmInstance.get_wasm_memory();
        const outPtr = wasmInstance.wasm_out_ptr();
        return new Uint8Array(mem.buffer, outPtr, len).slice();
    }
    const res = wasmInstance.ring_arena_get(String(hash64Hex));
    if (res === undefined || res === null) return null;
    return res instanceof Uint8Array ? res : new Uint8Array(res);
}

function ringArenaPutStored(hash64Hex, data, flags = 0) {
    assertP10Ready();
    const u8 = toUtf8Bytes(data);
    return wasmInstance.ring_arena_put_stored(String(hash64Hex), flags & 0xff, u8);
}

function ringArenaGetStored(hash64Hex) {
    assertP10Ready();
    const res = wasmInstance.ring_arena_get_stored(String(hash64Hex));
    if (res === undefined || res === null) return null;
    return res instanceof Uint8Array ? res : new Uint8Array(res);
}

function ringArenaEvictHash(hash64Hex) {
    assertP10Ready();
    return wasmInstance.ring_arena_evict_hash(String(hash64Hex));
}

function ringArenaClear() {
    assertP10Ready();
    wasmInstance.ring_arena_clear();
}

function ringArenaStats() {
    assertP10Ready();
    return wasmInstance.ring_arena_stats();
}

function rewriteSrcdoc(htmlInput, options = {}) {
    assertP10Ready();
    const u8 = toUtf8Bytes(htmlInput);
    const minStyleBytes = Number(options.minStyleBytes ?? 256) >>> 0;
    const minDataUriBytes = Number(options.minDataUriBytes ?? 1024) >>> 0;
    const hoistStyles = options.hoistStyles !== false ? 1 : 0;
    const hoistDataUris = options.hoistDataUris !== false ? 2 : 0;
    const hoistTailwind = options.hoistTailwind !== false ? 4 : 0;
    const flags = options.flags !== undefined ? (Number(options.flags) >>> 0) : (hoistStyles | hoistDataUris | hoistTailwind);

    const inCap = wasmInstance.wasm_in_cap();
    let meta;
    if (u8.byteLength <= inCap) {
        const memBefore = wasmInstance.get_wasm_memory();
        const inPtr = wasmInstance.wasm_in_ptr();
        new Uint8Array(memBefore.buffer, inPtr, u8.byteLength).set(u8);
        meta = wasmInstance.rewrite_srcdoc_in_buf(u8.byteLength, minStyleBytes, minDataUriBytes, flags);
    } else {
        meta = wasmInstance.rewrite_srcdoc_bytes(u8, minStyleBytes, minDataUriBytes, flags);
    }

    // Re-read WebAssembly.Memory buffer AFTER WASM call in case aux/scratch grew linear memory
    const memAfter = wasmInstance.get_wasm_memory();
    const buf = memAfter.buffer;
    const auxPtr = meta.auxLen > 0 ? wasmInstance.wasm_rewriter_aux_ptr() : 0;
    const outPtr = wasmInstance.wasm_out_ptr();

    const rewrittenHtmlBytes = meta.inAux
        ? new Uint8Array(buf, auxPtr + meta.htmlOffset, meta.outLen).slice()
        : new Uint8Array(buf, outPtr, meta.outLen).slice();

    const styles = (meta.styles || []).map((s) => ({
        hash: s.hash,
        rawBytes: s.rawBytes,
        cssBytes: new Uint8Array(buf, auxPtr + s.offset, s.len).slice(),
    }));

    const dataUris = (meta.dataUris || []).map((d) => ({
        index: d.index,
        placeholder: d.placeholder,
        cacheKey: d.cacheKey,
        mimeType: d.mimeType,
        rawLen: d.rawLen,
        decodedBytes: new Uint8Array(buf, auxPtr + d.offset, d.len).slice(),
    }));

    return {
        bypassed: Boolean(meta.bypassed),
        rewrittenHtmlBytes,
        hasTailwindCdn: Boolean(meta.hasTailwindCdn),
        tailwindScriptSrc: meta.tailwindScriptSrc || '',
        hasDynamicTailwindConfig: Boolean(meta.hasDynamicTailwindConfig),
        tailwindClassSignature: meta.tailwindClassSignature || 'empty',
        tailwindTokensText: meta.tailwindTokensText || '',
        needsCanvasPatch: Boolean(meta.needsCanvasPatch),
        styleCount: meta.styleCount || 0,
        dataUriCount: meta.dataUriCount || 0,
        styles,
        dataUris,
    };
}

export {
    initWasm,
    isWasmReady,
    setWasmEnabled,
    getWasmCoreVersion,
    getG0Constants,
    getWasmMemory,
    getLinearMemoryBytes,
    getArenaInfo,
    createStreamingScrubber,
    scrubJsonBytes,
    zstdCompress,
    zstdDecompress,
    stv3EncodeChunk,
    stv3DecodeChunk,
    stv3InspectHeader,
    hashXxh64Hex,
    hashBlake3Hex,
    createStreamingHasher,
    isSimd128Enabled,
    ringArenaInit,
    ringArenaPut,
    ringArenaGet,
    ringArenaPutStored,
    ringArenaGetStored,
    ringArenaEvictHash,
    ringArenaClear,
    ringArenaStats,
    rewriteSrcdoc,
};
