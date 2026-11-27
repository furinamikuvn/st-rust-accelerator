# ST-Rust-Accelerator v4.0.1 — Dual-Gear Zero-ROM Rust Hypervisor for SillyTavern

**ST-Rust-Accelerator v4.0.1** (`v4-zero-tradeoff`) is a **Zero-ROM, Zero-Core-Modification** acceleration and memory hypervisor for large SillyTavern workspaces (70+ PNG character cards, 45+ MB chats, multi-thousand-entry Worldbooks, and heavy `JS-Slash-Runner` Tailwind / Canvas HUDs).

It eliminates every trade-off from v3: **0 B OPFS/IndexedDB disk swap**, **-58.3% faster Boot** in Gear 2, **native unpatched `window.requestAnimationFrame`** for 120Hz UI smoothness, **invisible 4-slot double-buffered HUD auto-wake** (zero `Ngủ đông` pills), **live `WORLDINFO_ENTRIES_LOADED` active pre-filtering**, and **strict single-active-chat heap discipline** — with 100% lossless SHA-256 card/chat safety.

---

## 4-Pillar Zero-ROM Architecture

```
+-----------------------------------------------------------------------------------+
| Pillar 1: Dual-Gear Auto-Detect (Gear 2 Read-Only Native + Gear 1 WASM simd128)   |
|  - Gear 2 (Local Server Plugin): Read-Only Rust rayon+mmap shallow card scanner   |
|    (/characters-all-fast) & mmap tail reader (/chat-tail-fast); all writes/edits  |
|    go through SillyTavern Core Express routes to preserve Backup & checkIntegrity |
|  - Gear 1 (1-Click GitHub Fallback): 100% Pure Client Worker WASM simd128 stream  |
|    scrubber (no SharedArrayBuffer / COOP-COEP required, 0 Main-Thread WASM)       |
+-----------------------------------------------------------------------------------+
| Pillar 2: Zero-ROM In-Memory LZ4 Ring Arena (<= 32 MiB) & Fail-Closed SHA-256     |
|  - storageBackend = 'memory', codecPreference = 'lz4', ROM Disk Used = 0.00 MB    |
|  - Strict Single-Active-Chat Heap Discipline (evicts cold chat buffers on switch) |
|  - Fail-Closed RehydrationGuard + X-CSRF-Token + raw byte splice SHA-256 parity   |
+-----------------------------------------------------------------------------------+
| Pillar 3: 120Hz Main-Thread Frame Guard & Worldbook Active Pre-Filter             |
|  - Single UnifiedChatObserver on #chat (skips inline text-stream mutations)       |
|  - ResizeObserver VirtualScroller + Scroll Anchoring (0 sync reflows)             |
|  - Iframe-Only CanvasThrottler (parent window.requestAnimationFrame untouched)    |
|  - WORLDINFO_ENTRIES_LOADED Aho-Corasick + recursive closure pre-filter (1:1)     |
+-----------------------------------------------------------------------------------+
| Pillar 4: Seamless HUD Engine (Rust SIMD Rewriter + 4-Slot Invisible Auto-Wake)   |
|  - Worker SIMD srcdoc HTML rewriter (14.58x vs JS RegExp) + Shared CSSStyleSheet  |
|  - 4-Slot Pool + Double-Buffered Staging Auto-Wake (150ms dwell / hover, 0 flash) |
+-----------------------------------------------------------------------------------+
```

---

## Verified Chrome CDP Benchmarks (`D:\ST\SillyTavern` Live Server)

Measured directly on real `D:\ST\SillyTavern` (`server.js` v1.18.0, zero core modification) + headless Google Chrome CDP (`benchmarks/live_st_cdp.mjs`, `benchmarks/p19_120hz_cdp.mjs`, `benchmarks/p20_seamless_hud_cdp.mjs`):

| Metric | Baseline (Extension Disabled) | v3.0.0 (`v3-breakthrough`) | **v4.0.0 (`v4-zero-tradeoff`)** | Delta vs Baseline |
| :--- | :---: | :---: | :---: | :---: |
| **ROM Disk Swap (OPFS / IDB)** | `0 B` | `80–180 MiB` | **`0 B` (`0.00 MB`)** | **Zero-ROM** |
| **Live ST Boot Time (Gear 2)** | `18,326.8 ms` | `+27.3%` (`17.13s` vs `13.45s`) | **`7,647.1 ms`** (`360.0 ms` Rust scan) | **`-58.3%`** |
| **Live ST Boot Time (Gear 1 Fallback)** | `18,326.8 ms` | `+27.3%` | `22,024.0 ms` (`0 B` ROM) | `+20.2%` |
| **Boot `Renderer PrivateMB` (Gear 2)** | `843.14 MB` | `-56.9%` | **`294.50 MB`** | **`-65.1%`** |
| **Boot `JSHeapUsed` (Gear 2 / Gear 1)** | `601.58 MB` | `-86.0%` | **`76.40 MB` / `84.61 MB`** | **`-87.3%` / `-85.9%`** |
| **Genshin Open `PrivateMB` / `JSHeap`** | `1211.18` / `641.40 MB` | `-22.7%` / `-55.2%` | **`758.46` / `204.08 MB`** | **`-37.4%` / `-68.2%`** |
| **Multi-Chat Final `PrivateMB`** *(Genshin $\to$ Mushoku $\to$ Mira)* | `1624.35 MB` | `-2.4%` (`P15.1` multi-chat) | **`1237.05 MB`** (`chatEntries = 1`) | **`-23.8%`** (`-387.3 MB`) |
| **Multi-Chat Final `JSHeapUsed`** | `728.96 MB` | `-29.4%` | **`341.55 MB`** | **`-53.1%`** (`-387.4 MB`) |
| **Main-Thread `window.rAF` & Frame P95** | `[native code]` | Patched on `window` | **`[native code]`**, `frameP95 = 18 ms`, `0` sync reflows | **120Hz Guarded** |
| **Text-Stream Mutation Filter (`500` tokens)** | Unfiltered observers | 6 overlapping observers | **1 `#chat` observer** (`0.50 ms`, `445` skipped live) | **Zero Jank** |
| **HUD Pool (`25` Heavy HUDs x `50` cycles)** | `26` Docs/Frames | `2` slots + `Ngủ đông` pill | **4-Slot Invisible Auto-Wake** (`0` flash, `0` pill, `Docs 9->6`) | **Seamless** |
| **Worldbook Pre-Filter (`WORLDINFO_ENTRIES_LOADED`)** | Full ST scan | Pre-warm API only | **100% `1:1` parity** (`94.4%` Genshin / `86.4%` HTH skipped; `5,798` live) | **Zero Core Mod** |
| **Card Edit & Chat Save Integrity** | Native | 100% SHA-256 | **100% SHA-256** (`unshallowCharacter` + Fail-Closed) | **Zero Data Loss** |

---

## Installation (Dual-Gear)

### Gear 1 — 1-Click GitHub Install (Pure Client WASM `simd128`, 0 B ROM)
Works immediately on desktop, Android Termux/Kiwi, and remote LAN without `SharedArrayBuffer` or custom server plugins:
1. Open SillyTavern $\rightarrow$ **Extensions** $\rightarrow$ **Install extension**.
2. Enter:
   ```
   https://github.com/furinamikuvn/st-rust-accelerator
   ```
3. Select branch **`v4-zero-tradeoff`** (or `main` once merged) and click **Install**, then reload SillyTavern.

### Gear 2 (Optional Local Turbo) — Read-Only Rust Native Server Plugin
For local PCs with large PNG decks (70+ cards), enabling the optional Read-Only server plugin cuts Boot Time by **-58.3%**:
1. Enable `enableServerPlugins: true` in SillyTavern `config.yaml`.
2. Copy `server-plugin/index.js`, `server-plugin/package.json`, and `st_server_addon.node` into `SillyTavern/plugins/st-rust-accelerator/`.
3. Restart SillyTavern. Open **Extensions $\rightarrow$ 🚀 ST Rust Accelerator v4.0.1** to confirm `🟢 Gear 2: Turbo Rust Native (Read-Only) + WASM SIMD`.

---

## Settings Drawer v4.0.1 & Live Telemetry

- **Runtime Badge**: Automatically shows `🟢 Gear 2: Turbo Rust Native (Read-Only) + WASM SIMD` when the optional plugin responds, or `🟢 Gear 1: Pure WASM SIMD (Zero-ROM)`.
- **Zero-ROM & Arena**: Reports `ROM Disk Used: 0.00 MB (0 B)` and live `In-Memory LZ4 Ring Arena` (`<= 32 MiB` cap, `LZ4` default / `Zstd` opt-in).
- **WASM `simd128`**: Runs strictly inside the Dedicated Worker (`0 Main-Thread WASM`).
- **Worldbook Active Pre-Filter & Token Cache**: Live count of `Pre-Filter` runs, skipped entries, and coalesced tokenizer calls.
- **SIMD Hoister & 4-Slot Invisible Auto-Wake Pool**: Live CSS/Tailwind deduplication, Worker SIMD rewrites, active/shadow slots (`2..8`), `autoWakes`, and `0 badge`.
- **UnifiedChatObserver & Iframe-Only CanvasThrottler**: Live skipped text-stream mutations and `Iframe-Only rAF` throttling state.

---

## Running Tests & Chrome CDP Verification

```powershell
# Run Rust workspace unit tests (0 warnings)
cargo test --workspace

# Run full Node test suite (P6..P22 + Security Bombardment)
node --expose-gc test_p22_g3_release_audit.js
node --expose-gc benchmarks/stress_bombardment_security.js

# Run real SillyTavern + Google Chrome CDP Gate G3 A/B audit (Baseline vs Gear 2 vs Gear 1)
node benchmarks/live_st_cdp.mjs
```
