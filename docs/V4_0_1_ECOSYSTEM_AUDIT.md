# ST-Rust-Accelerator `v4.0.1` — Live Ecosystem Compatibility & Data-Safety Hardening Audit

**Branch**: `v4-zero-tradeoff` (isolated from `main` @ `405976e` and `v3-breakthrough` @ `4b312c5`)  
**Release Version**: `4.0.1`  
**Audit Date**: `2026-11-27`  
**Scope**: Full remediation of `[P0-1]`, `[P0-2]`, `[P1-1]`, `[P1-2]`, `[P1-3]`, `[P2-1]`, `[P2-2]`, `[P2-3]`, and `[P2-4]` discovered during live SillyTavern multi-turn play with **MVU (`MagVarUpdate` / `generateRaw`)**, **LSR (`st-memory-enhancement`)**, **`ST-Prompt-template` (`EjsTemplate`)**, **`JS-Slash-Runner` (`TavernHelper`)**, **`LittleWhiteBox`**, **`ST-iPhonie`**, and **`st-multiverse-hypervisor`**.

---

## 1. Root Causes Resolved & Architectural Decisions (`D37–D40`)

| Severity | Finding | Root Cause | Remediation & ADR |
| :---: | :--- | :--- | :--- |
| **P0-1** | World Info 100% disabled from scan #2 onward + cross-worldbook UID collision | `world-info.js:getSortedEntries()` clones entry objects every scan; `compiledCache` stored turn-1 `entry` refs and `prefilterLoadedEntries` checked `!keptEntries.has(entry)`. Also `activatedMap` keyed by `item.uid` collided on `uid: 0,1,2...` across Global/Character/Chat/Persona lorebooks. | **D38** (`P24`): Removed `entry` refs from `compiledEntries`; switched both `scanMessages()` (`activatedMap`) and `prefilterLoadedEntries()` (`keptIndices`) to unique flat `item.index` (`0..N-1` in `globalLore, characterLore, chatLore, personaLore` order). |
| **P0-2** | Cold-ref type mutation & permanent variable loss bypassing Fail-Closed | `streaming_scrubber.rs` turned `msg.variables` (`Array`), `msg.swipes` (`string[]`), `msg.extra.reasoning` (`string`), `chat_metadata.variables`, and `chat_metadata.sheets` (`KeyTag::Other`) into `{ "__st_rust_vault_ref": ... }`. `JS-Slash-Runner` (`VI`/`GI`), `ST-Prompt-template` (`Hp`), `st-memory-enhancement`, and `reasoning.js` coerced/overwrote them into `[{}]` or `"[object Object]"`, erasing markers and bypassing `guardChatSaveInit`. | **D37** (`P23`): Narrowed `MODE_CHAT_LOAD` strictly to allowlisted off-heap megablobs (`chat_metadata.{multiverse_hypervisor, world_backstage, world_backstage_v1}` & `extra.{world_backstage, world_backstage_v1}`). Removed default `SCRUB_FLAG_CHAT_FORCE_VARS`; added `CHAT_COMPLETION_PROMPT_READY` & `GENERATION_AFTER_COMMANDS` pre-hydration; kept `wrappedGetVariables` + Fail-Closed `guardChatSaveInit` for legacy chats. |
| **P1-1** | `makeFirst(WORLDINFO_ENTRIES_LOADED)` race vs `ST-Prompt-template` & `generateRaw` context | Running prefilter `makeFirst` killed `@@preprocessing` / `@@if` entries before `ST-Prompt-template` ran; `generateRaw` / `CHAT_CHANGED` lacked standard `GENERATION_STARTED` context; `chatForWI` missed `is_system`, `include_names`, `swipe`, `extra.title`/`media[].title`. | **D38** (`P24`): Split into 2 listeners (`makeFirst` hydrate for `D23` + `makeLast` prefilter re-asserted at `APP_READY`). Added Safe Generation Gating (`GENERATION_STARTED` + `dryRun=true` check + `WORLDINFO_SCAN_DONE` `state.next===0` + TTL 30s), `WORLDINFO_FORCE_ACTIVATE`, prompt-only synthesis regex bypass, and `chatForWI` parity. |
| **P1-2** | Non-existent `ctx.worldInfoSettings`, stale macro keys & `parseDecorators` mismatch | `SillyTavern.getContext()` has no `worldInfoSettings`; `warmFromLoadedEvent` ignored `macroStamp`; `parseDecorators` lacked `fallbacked` (`@@if` -> `@@@activate`) and `extensions.scan_depth` vs `extensions.depth` fix. | **D38** (`P24`): Lazy-imported live `../../../world-info.js` exports, added dynamic `macroStamp` + full metadata/content fingerprint, matched `world-info.js:100,4540-4586` `KNOWN_DECORATORS` + `fallbacked`, and fixed `extensions.scan_depth`. |
| **P1-3** | Async boot race before `installEventSourceHooks()` | `initNetworkInterceptor()` scrubbed `/api/chats/get` synchronously while `installEventSourceHooks()` / `installExtensionReadHooks()` waited on `await vaultClient.start()`. | **D39** (`P25`): Registered `installExtensionReadHooks()` and `installEventSourceHooks()` synchronously before `await vaultClient.start()` with idempotency guards + `APP_READY` re-assertion. |
| **P2-1** | `VirtualScroller.remove()` during `CHAT_CHANGED` hiding `.mes` from 4 extensions | `makeFirst(CHAT_CHANGED)` and `MutationObserver` microtasks detached `.mes` nodes before `st-memory-enhancement`, `LittleWhiteBox`, `ST-iPhonie`, and `st-multiverse-hypervisor` ran. | **D39** (`P25`): Added `beginChatLoad()`/`finishChatLoad()` + moved `syncScrollerAfterChatEvent()` to `makeLast(CHAT_CHANGED)` + `rAF`; added `ensureMessageMounted(mesId)` (`detachedSides` + `st-rust:mes-reattached`) and optional `domVirtualMode: 'content-visibility'`. |
| **P2-2** | `UnifiedChatObserver` ignoring `<canvas>`/`<style>`/`div.dream-panel` inside existing `.mes` | `isInlineStreamOnly` only checked root tag; `collectRelevantFromSubtree` omitted edits inside existing `.mes`. | **D40** (`P25`): Checked all descendant tags in `isInlineStreamOnly`; added `batch.updatedMessages` wired to `CssCompositorGuard` & `CanvasThrottler` while keeping 500 inline stream tokens at `0` batches. |
| **P2-3** | Gear 2 V1 card `chat` name formatted in UTC instead of local time | `png_fast_extractor.rs` used `format_humanized_datetime_utc` instead of matching `src/util.js:humanizedDateTime()`. | **D40** (`P25`): Replaced with `format_humanized_datetime_local` using OS local time FFI (`_localtime64_s` / `localtime_r`, 0 new crates) while keeping `create_date` in UTC ISO-8601. |
| **P2-4** | Branch isolation verification | `HEAD` verified on `v4-zero-tradeoff` (isolated ahead of `main` @ `405976e`). | All `P23..P26` commits stay strictly on `v4-zero-tradeoff` until Sensei authorizes merge. |

---

## 2. Verification Matrix (Rust + Node + Isolated Real SillyTavern Chrome CDP)

### 2.1 Rust Workspace & Build Verification
- `cargo test --workspace`: **12/12 PASSED, 0 warnings** (`st-server-addon` `4/4`, `st-wasm-core` `8/8`).
- WASM SIMD release (`+simd128`): `pkg/st_wasm_core_bg.wasm` (`320,211 B`) & `pkg-node/st_wasm_core_bg.wasm` (`320,211 B`).
- Server N-API release (`st_server_addon.node`): `621,056 B` (`server-plugin/st_server_addon.node` & `st_server_addon.node`, matching SHA-256).

### 2.2 Node Regression & Zero-Mock Ecosystem Compatibility Suites (`--expose-gc`)
- **19/19 Suites PASSED (`TOTAL FAILED: 0 / 19`)**, including:
  - `test_p23_ecosystem_compat_v401.js`: **4/4 Scenarios PASS** (6-turn cloned Worldbook + overlapping `uid: 0/1/2` + `0%` missing; `ST-Prompt-template` / `WORLDINFO_FORCE_ACTIVATE` / dynamic macros / `dryRun` & `generateRaw` bypasses; 36-message real WASM SIMD + Worker E2E with `chat[0]` >= 25 KiB `[InitVar]`, `swipes`, `reasoning`, `sheets`, off-heap `multiverse_hypervisor` + `world_backstage_v1` at `0 B` ROM, and 100% SHA-256 save integrity; sync boot hooks, deep subtree `updatedMessages`, 4-ext `CHAT_CHANGED` DOM queries, `ensureMessageMounted`, and V1 local-time parity).
  - `test_p6`..`test_p22` + `benchmarks/stress_bombardment_security.js`: **18/18 PASS**.

### 2.3 Isolated Real SillyTavern v1.18.0 + Google Chrome CDP (`benchmarks/v401_isolated_cdp.mjs`)
- **Isolation Guarantee**: Ran against temporary `os.tmpdir()` `dataRoot` & `config-*.yaml` on ports `8195..8197` (`JS-Slash-Runner`, `ST-Prompt-template`, and `st-memory-enhancement` enabled; 9 PNG cards including 8 real deck PNGs + `__v401_fixture_char.png` + 36-message MVU/LSR/EJS/Reasoning/Backstage/MVH chat). `D:\ST\SillyTavern` (`git status --short`) remained **100% clean** and port `8000` was untouched.

| Metric | Baseline (ST v1.18.0) | Gear 2 (`v4.0.1` Native + WASM) | Gear 1 (`v4.0.1` Pure WASM) |
| :--- | :---: | :---: | :---: |
| **Boot Time** | `15454.5 ms` | **`6086.9 ms` (`-60.6%`)** | **`9070.0 ms` (`-41.3%`)** |
| **Boot `JSHeapUsed`** | `96.49 MB` | **`38.15 MB` (`-60.5%`)** | **`38.23 MB` (`-60.4%`)** |
| **Boot `PrivateMB`** | `235.49 MB` | **`195.37 MB` (`-17.0%`)** | `245.12 MB` |
| **Post-36-Msg Chat `JSHeapUsed`** | `104.41 MB` | **`41.44 MB` (`-60.3%`)** | **`41.58 MB` (`-60.2%`)** |
| **Post-36-Msg Chat `PrivateMB` (D37 Delta)** | `257.36 MB` | `259.89 MB` (`+2.53 MB` / `+1.0%`) | `254.72 MB` (`-2.64 MB` / `-1.0%`) |
| **ROM Disk Used (OPFS / IDB)** | N/A | **`0 B`** | **`0 B`** |
| **36-Msg `variables` / `swipes` / `sheets` / `reasoning` Intact** | `100%` | **`100%` Native + `TavernHelper` `turn=1`** | **`100%` Native + `TavernHelper` `turn=1`** |
| **`4.5 MiB` `multiverse_hypervisor` Vaulted Off-Heap** | N/A | **`true`** | **`true`** |
| **Worldbook 5-Turn Cloned + Colliding `uid: 0/1/2` + `dryRun`/`generateRaw` Bypass** | N/A | **`100%` (`5/5` turns)** | **`100%` (`5/5` turns)** |
| **Real `/api/chats/save` SHA-256 Integrity** | N/A | **`100%` (`0` data loss)** | **`100%` (`0` data loss)** |
| **Relevant Console Errors / Page Exceptions** | `0 / 0` | **`0 / 0`** | **`0 / 0`** |

---

## 3. Sync Status Note for Sensei
- During `v4.0.1` development & verification, **no files inside `D:\ST\SillyTavern` (`public\scripts\extensions\third-party\st-rust-accelerator` or `plugins\st-rust-accelerator`) were overwritten**, protecting the live SillyTavern process on port `8000` and locked `.node` DLLs.
- Once Sensei stops port `8000` (or is ready to deploy), sync the `v4.0.1` client files + `pkg/` to `D:\ST\SillyTavern\public\scripts\extensions\third-party\st-rust-accelerator` and `server-plugin/*` (including the rebuilt `st_server_addon.node` for D40 Local-Time parity) to `D:\ST\SillyTavern\plugins\st-rust-accelerator`.
