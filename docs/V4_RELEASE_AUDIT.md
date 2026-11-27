# ST-RUST-ACCELERATOR v4.0.0 — GATE G0..G3 RELEASE AUDIT & BENCHMARK REPORT

- **Branch**: `v4-zero-tradeoff`
- **Target Version**: `4.0.0` (`manifest.json`, `index.js`, `style.css`, `server-plugin/package.json`)
- **Upstream Baselines**: V2 (`main` @ `6f3945d`), V3 (`v3-breakthrough` @ `4b312c5`)
- **Target Host**: SillyTavern Core v1.18.0 (`D:\ST\SillyTavern`) + `JS-Slash-Runner` — **Zero Core Modification Verified** (`git -C D:\ST\SillyTavern status --short` = empty)

---

## 1. Enterprise Gate Verification Summary (`G0 -> G3`)

| Gate | Phase(s) | Scope | Status | Key Verification Proof |
| :--- | :---: | :--- | :---: | :--- |
| **Gate G0** | `P16` | v4 Contract Freeze, Zero-ROM Default & Main-Thread WASM Removal | **PASS** | `docs/G0_V4_CONTRACT.md` & `DECISIONS.md` (`D29–D36`); default `storagePreference='memory'`, `codecPreference='lz4'`, `arenaMaxBytes <= 32 MiB`, `romBytesUsed = 0 B`, `0` Main-Thread WASM instances, `RehydrationGuard.characterCache <= 8 MiB`, `test_p16_g0_zero_rom.js` PASS. |
| **Gate G1-A** | `P17` | Rust WASM `simd128` Core, In-Memory LZ4 Ring Arena & HTML Rewriter | **PASS** | `wasm32-unknown-unknown` compiled with `+simd128` (`0xFD` opcodes, `pkg/`/`pkg-node/` `313.1 KiB`, `SharedArrayBuffer=false`); V2 dead code pruned; `in_ram_vault.rs` `<= 32 MiB` (`1,000` put/get/evict cycles `0 B` slab/linear leak); `simd_html_rewriter.rs` `100%` parity & **`14.58x`** speedup vs JS RegExp on `168.1 KiB` HUD (`test_p17_wasm_simd.js` PASS, `cargo test` `9/9`, `0` warnings). |
| **Gate G1-B** | `P20` | Seamless HUD Engine: SIMD `srcdoc` Rewriter & 4-Slot Invisible Auto-Wake | **PASS** | `REWRITE_SRCDOC` wired into `iframe-asset-hoister.js` with LRU hash cache; `iframe-pool-manager.js` upgraded to `maxActiveSlots=4` (`2..8`), `.st-rehydrate-pill` deleted (`0` badges), `COLD_SHADOW -> WAKING_STAGING -> SWAPPING_COMMIT -> LIVE_ACTIVE` + `abortAutoWake`; Chrome CDP (`benchmarks/p20_seamless_hud_cdp.mjs`, `25` Heavy HUDs x `50` cycles): `0` white flashes, `uiState 46/46 (100%)`, `autoWakesCompleted=125` (`maxRehydrateMs=40.2 ms`), `simdWorkerRewrites=25` / `simdCacheHits=25` / `jsFallbackRewrites=0`, `Documents 9->6`, `Frames 9->6`, `ROM=0 B`. |
| **Gate G2** | `P22` | Circuit Breaker Audit & `VirtualScroller` Outlier Fix | **PASS** | Live CDP Gate G3 caught `VirtualScroller` jumping to `[0..17, 38]` on 40-msg `【Mira】Vấn Đạo` when `mes 38` inflated `dynamicEstimatedHeight` (`4928 px`) and first-measure `_onResizeEntries` clamped `scrollTop` to `0`. Fixed with winsorized height sampling (`MAX_ESTIMATE_SAMPLE_HEIGHT = 800`) and `prevHeight !== undefined` anchoring guard; verified on `test_p19`, `test_p15`, `test_p22`, and live Chrome CDP (`visibleRange: { start: 22, end: 39 }`, `renderedDomNodes = 18`). |
| **Gate G3** | `P18–P22` | Dual-Gear Native, 120Hz Guard, Worldbook Pre-Filter, Single-Chat Heap & Live ST A/B | **PASS** | `cargo test --workspace` (`9/9`, `0` warnings) + `18/18` Node suites (`node --expose-gc`) PASS + `benchmarks/live_st_cdp.mjs` 3-pass Chrome CDP (`Baseline` vs `Gear 2` vs `Gear 1 Fallback`) PASS (`Boot -58.3%`, `Final PrivateMB -23.8%`, `Final JSHeap -53.1%`, `ROM = 0 B`, `0` relevant errors, `100%` SHA-256). |

---

## 2. Three-Way Comparison: `Baseline` vs `v3.0.0` vs `v4.0.0`

| Dimension | SillyTavern Baseline | v3.0.0 (`v3-breakthrough` @ `4b312c5`) | v4.0.0 (`v4-zero-tradeoff`) |
| :--- | :--- | :--- | :--- |
| **Storage / ROM Swap** | `0 B` | `80–180 MiB` OPFS `.stv3` on disk (`C:`) | **`0 B` (`storagePreference='memory'`, In-Memory LZ4 Ring Arena `<= 32 MiB`)** |
| **Boot Strategy** | Full `/api/characters/all` JSON parse | Client cold OPFS Zstd ingest (`+27.3%` slower Boot: `13.45s -> 17.13s`) | **Dual-Gear Auto-Detect**: **Gear 2** Read-Only Rust `rayon`+`mmap` (`7,647.1 ms` vs `18,326.8 ms`, **`-58.3%`**); **Gear 1** Pure WASM `simd128` (`22,024.0 ms`, `0 B` ROM) |
| **Boot Memory (`72` PNGs)** | `843.14 MB` Private / `601.58 MB` JSHeap | `339.88 MB` Private / `78.63 MB` JSHeap (`-56.9%` / `-86.0%`) | **Gear 2**: `294.50 MB` Private (**`-65.1%`**) / `76.40 MB` JSHeap (**`-87.3%`**); **Gear 1**: `84.61 MB` JSHeap (**`-85.9%`**) |
| **WASM Footprint** | None | Dual WASM (Main Thread + Worker) | **Single Worker WASM `simd128`** (`0` Main-Thread WASM; `4.44 MiB` Gear 2 / `48.13 MiB` Gear 1 incl. `<= 32 MiB` Arena; `SharedArrayBuffer=false`) |
| **Multi-Chat RAM** *(Genshin $\to$ Mushoku $\to$ Mira)* | `1624.35 MB` Private / `728.96 MB` JSHeap | `-2.4%` `Final PrivateMB` (`P15.1`) | **`1237.05 MB` Private (`-23.8%`, `-387.3 MB`) / `341.55 MB` JSHeap (`-53.1%`, `-387.4 MB`)**; `chatEntries = 1` (`singleChatEvictions = 4`) |
| **120Hz Main-Thread Guard** | Native `rAF` | 6 overlapping `MutationObserver`s, `CanvasThrottler` wrapped `window.rAF`, sync `getBoundingClientRect` | **`1` `UnifiedChatObserver`** (`445` text-stream mutations skipped live; `0.50 ms` per 500 tokens), **`ResizeObserver`** (`syncMeasureCalls = 0`, `frameP95 = 18 ms`), **`window.rAF` `[native code]`** (`parentWindowRafPatched = false`) |
| **HUD Virtualization UX** | `26` live iframes | `maxActiveSlots=2` + visible `Ngủ đông` click pill | **4-Slot Invisible Double-Buffered Auto-Wake** (`0` `.st-rehydrate-pill`, `0` white flashes, `14.58x` SIMD `srcdoc` rewriter) |
| **Worldbook Engine** | Core `checkWorldInfo` full scan | Standalone Pre-warm API only | **`makeFirst(WORLDINFO_ENTRIES_LOADED)` Active Pre-Filter**: `100%` `1:1` parity (`94.4%` Genshin / `86.4%` HTH skipped; `5,798` entries skipped in live CDP) |
| **Data Integrity & Core** | Core routes | 100% SHA-256 Fail-Closed | **100% SHA-256 Fail-Closed** (`unshallowCharacter` + Core Express writes preserve `backups.chat.checkIntegrity`), `D:\ST\SillyTavern` core git status clean |

---

## 3. Live SillyTavern + Google Chrome CDP Gate G3 Output (`benchmarks/live_st_cdp.mjs`)

- **Host**: `D:\ST\SillyTavern\server.js` v1.18.0 (`72` PNG cards on disk, active `Genshin Impact · Teyvat.png` `47.85 MiB`, `Mushoku Tensei 1.0.1丨AvarsiSkull Dịch.png`, `【Mira】Vấn Đạo.png` `40` msgs, MVH fixture, all third-party extensions active).
- **Pass 1 (`baseline`) vs Pass 2 (`gear2`) vs Pass 3 (`gear1-fallback`)**:
  - `Boot time (Gear 2)`: `18326.8 ms -> 7647.1 ms` (**`-58.3%`**), `gear2FastHits = 1`, `gear2ScanMs = 360.03 ms`
  - `Boot time (Gear 1)`: `18326.8 ms -> 22024.0 ms` (`+20.2%`)
  - `Boot PrivateMB (Gear 2)`: `843.14 MB -> 294.50 MB` (**`-65.1%`**)
  - `Boot JSHeapUsed (Gear 2 / Gear 1)`: `601.58 MB -> 76.40 MB` (**`-87.3%`**) / `84.61 MB` (**`-85.9%`**)
  - `Genshin Open`: `PrivateMB 1211.18 -> 758.46 MB` (**`-37.4%`**), `JSHeap 641.40 -> 204.08 MB` (**`-68.2%`**)
  - `Final Multi-Chat`: `PrivateMB 1624.35 -> 1237.05 MB` (**`-23.8%`**), `JSHeapUsed 728.96 -> 341.55 MB` (**`-53.1%`**)
  - `ROM Used (Gear 2 / Gear 1)`: `0 B / 0 B` (`storageBackend = 'memory'`, `codecPreference = 'lz4'`)
  - `Mira Vấn Đạo (40 msgs)`: `baselineDomCount = 40` -> `optimizedDomCount = 18`, `visibleRange = { start: 22, end: 39 }`, `hasTailIds = true`, `hasAnyIframe = true`, `syncMeasureCalls = 0`, `scrollAnchoringAdjustments = 10`
  - `Hybrid Chat & Card Edit SHA-256`: `100%` match (`world_backstage_v1`, `variables`, `multiverse_hypervisor`, `.mv-hud-viewport` sibling tabs, pointerdown pre-hydration, `lz4 <-> zstd` toggle)
  - `Runtime Hygiene`: `0` relevant console errors, `0` relevant page exceptions in both Gear 2 and Gear 1; `0` leaked `%TEMP%` directories; `100%` SHA-256 restore verified on all backed-up user files.

---

## 4. Merge Readiness

- All 4 Enterprise Gates (**G0, G1-A, G1-B, G2, G3**) and Phases **P16–P22** are **PASS 100%** on branch `v4-zero-tradeoff`.
- Synced production files are deployed to `D:\ST\SillyTavern\public\scripts\extensions\third-party\st-rust-accelerator` and `D:\ST\SillyTavern\plugins\st-rust-accelerator` with `git -C D:\ST\SillyTavern status --short` completely clean.
- Branch `v4-zero-tradeoff` remains isolated awaiting Sensei's explicit instruction before merging into `main` or `v3-breakthrough`.
