# PROGRESS — ST-RUST-ACCELERATOR (Nhánh `v4-zero-tradeoff`)

## Phase Hiện Tại: **P19 — Phục Hồi 120Hz FPS: `UnifiedChatObserver`, `ResizeObserver` Scroller & Iframe-Only `rAF`** *(⚪ Chờ lệnh Sensei)*

---

## Mốc Lịch Sử Đã Đóng Băng (Đối Chiếu A/B)

| Mốc Phiên Bản | Nhánh / Commit | Bằng Chứng Thực Nghiệm Đã Lưu Trữ |
| :--- | :---: | :--- |
| **V2 Baseline (`P0–P8`)** | `main` @ `6f3945d` | Xem [docs/V3_AUDIT_AND_BENCHMARKS.md](./docs/V3_AUDIT_AND_BENCHMARKS.md): `stress_bombardment_security.js` FAIL exit 1, `test_p3` ReferenceError fallback, `srcdoc` iframe mù 100%, rò xóa `json_data` khi Edit. |
| **V3 Baseline (`P9–P15.1`)** | `v3-breakthrough` @ `4b312c5` | Đạt 100% Zero Data-Loss SHA-256 & `16/16` Node suite PASS, nhưng còn đánh đổi: Boot Live ST chậm `+27.3%` (`13.45s -> 17.13s`), chiếm `80–180 MiB` ROM OPFS, `Final PrivateMB` sau nhiều chat chỉ còn `-2.4%`, 6 `MutationObserver` chồng chéo, `CanvasThrottler` bọc `window.rAF`, và nút `Ngủ đông` bắt click mồi. |

---

## Bảng Trạng Thái FSM Dự Án v4 (`P16..P22`)

| Phase | Tên Nghiệp Vụ | Cổng | Trạng Thái | Commit Hash | Chỉ Tiêu Nghiệm Thu Bắt Buộc |
| :--- | :--- | :---: | :---: | :---: | :--- |
| **P16** | **Khóa Hợp Đồng v4, Tắt Mặc Định ROM/OPFS & Tinh Gọn Main-Thread WASM** | `G0` | 🟢 Hoàn tất | `bac3e56` | Đóng băng `docs/G0_V4_CONTRACT.md`; `ROM OPFS/IDB = 0 B` mặc định (`storagePreference='memory'`, `lz4`, `32 MiB` Ring Arena); gỡ `initWasm()` khỏi `index.js` (`0` WASM Main Thread); hạ `characterCache` xuống `<= 8 MiB`; giữ 100% Fail-Closed SHA-256 (`test_p16` 6/6, `test_p9` 8/8, `test_p10` 5/5, `test_p11` 7/7, `test_p12` 5/5, `test_p13` 4/4, `test_p14` 6/6, `test_p15` 6/6, `test_p8` 6/6 PASS). |
| **P17** | **Rust WASM `simd128` Core, In-Memory LZ4 Ring Arena & HTML Rewriter** | `G1-A` | 🟢 Hoàn tất | `cdf9ab3` | Bật `+simd128` (`0xFD`, `pkg/pkg-node` = `313.1 KiB`, `SharedArrayBuffer=false`, `initLinear=1.13 MiB`); gỡ 3 module V2 (`aho_worldbook_scanner.rs`, `simd_tokenizer.rs`, `lz4_chat_vault.rs`) & lazy-isolate Zstd; cài `in_ram_vault.rs` (`<= 32 MiB`, `1,000` chu kỳ put/get/evict `0 B` rò slab/linear) & `simd_html_rewriter.rs` (`100%` parity, **`14.58x`** speedup vs JS RegExp trên `168.1 KiB` HUD); `cargo test` (6/6, 0 warnings) + 10/10 Node suites (`test_p17` + `test_p8..p16`) PASS. |
| **P18** | **Dual-Gear Auto-Detect & Read-Only Rust Native (`rayon` + `mmap`)** | `-` | 🟢 Hoàn tất | `P18` | Nâng cấp `st-server-addon` v4.0.0 (`scan_characters_shallow_batch` chuẩn `toShallow` `1:1` + `read_chat_tail_fast` 100% Read-Only, `0` ghi file); nối Dual-Gear Auto-Detect ở `index.js`; **Chrome CDP Live ST (72 PNGs)**: Boot Baseline `14756.2 ms` -> Gear 2 `5872.1 ms` (**`-60.2%`**), Boot JSHeapUsed `601.77 MB` -> `77.95 MB` (**`-87.0%`**), Boot PrivateMB `834.71 MB` -> `294.9 MB`, `ROM = 0 B`, `unshallowCharacter` + Edit/Save SHA-256 `100%`, Gear 1 fallback PASS (`88.26 MB` JSHeap, `0 B` ROM); `cargo test` (9/9, 0 warnings) + 11/11 Node suites PASS. |
| **P19** | **Phục Hồi 120Hz FPS: `UnifiedChatObserver`, `ResizeObserver` Scroller & Iframe-Only `rAF`** | `-` | ⚪ Chờ duyệt | `-` | Xóa `IframeLazyMounter`; hợp nhất 1 `UnifiedChatObserver` (bỏ qua text stream); gỡ bọc `window.rAF` trang chính khỏi `CanvasThrottler`; nâng cấp `VirtualScroller` dùng `ResizeObserver` + Scroll Anchoring; gỡ `ProxyVariableGuard` hot path; **Chrome CDP** verify `0` throttle `window.rAF` & scroll mượt không reflow. |
| **P20** | **Seamless HUD Engine: Rust SIMD `srcdoc` Rewriter & `Invisible Auto-Wake` Pool** | `G1-B` | ⚪ Chờ duyệt | `-` | Nối `simd_html_rewriter` vào `IframeAssetHoister`; nâng `IframePoolManager` lên `4` slots, xóa 100% nút `Ngủ đông`, cài Double-Buffered Auto-Wake (`150 ms` dwell / `pointerenter`, `0 ms` chớp trắng); **Chrome CDP** 25 HUDs `0` rò `Documents`/`Frames` sau 50 chu kỳ. |
| **P21** | **Worldbook Active Pre-Filter (`WORLDINFO_ENTRIES_LOADED`) & Single-Chat Heap** | `-` | ⚪ Chờ duyệt | `-` | Nối Aho-Corasick + bao đóng đệ quy vào `WORLDINFO_ENTRIES_LOADED`; đối chứng `1:1` trên `Genshin Impact.json` (`961`) & `Hoàng Thiên Hậu Thổ.json` (`1418`) đạt `100%` parity; dọn triệt để heap chat cũ khi `CHAT_CHANGED`; **Chrome CDP** chứng minh `Final PrivateMB` giảm sâu bền vững qua chuỗi nhiều chat. |
| **P22** | **Red-Team E2E Audit, Settings Drawer `v4.0.0` & Release Gate G3** | `G3` | ⚪ Chờ duyệt | `-` | Nâng cấp `manifest.json`/`README.md`/Drawer lên `v4.0.0` (hiển thị Gear 2/Gear 1 + `0.00 MB ROM` thật); chạy trọn bộ Node suite + `benchmarks/live_st_cdp.mjs` kiểm chứng `0 B` ROM, Boot, Frame-time P95, Multi-Chat RAM & SHA-256 100%; xuất `docs/V4_RELEASE_AUDIT.md`. |

---

## Việc Cần Làm Ở Phase `P18` — Đã Nghiệm Thu
- [x] Nâng cấp `crates/st-server-addon` (`v4.0.0`, `build.rs` auto-link `libnode` trên Windows GNU, gỡ sạch 4 hàm ghi WAL để đạt 100% Read-Only) bổ sung [png_fast_extractor.rs](file:///d:/st-rust-accelerator/crates/st-server-addon/src/png_fast_extractor.rs) (`scan_characters_shallow_batch` dùng `rayon` + `memmap2` + RAM stat cache, khớp `1:1` schema `toShallow` trên cả 72 PNG thật) và [wal_chat_io.rs](file:///d:/st-rust-accelerator/crates/st-server-addon/src/wal_chat_io.rs) (`read_chat_tail_fast` Read-Only qua `mmap` + `memchr`).
- [x] Nâng cấp [server-plugin/index.js](file:///d:/st-rust-accelerator/server-plugin/index.js) & [server-plugin/package.json](file:///d:/st-rust-accelerator/server-plugin/package.json) (`GET /status` `protocolVersion=2`, `POST /characters-all-fast`, `POST /chat-tail-fast` với `assertSafePath` + `isPathUnderParent` CWE-22), đồng bộ `st_server_addon.node` v4.0.0 vào cả root và `server-plugin/`.
- [x] Nối Dual-Gear Auto-Detect trong [index.js](file:///d:/st-rust-accelerator/index.js) (`probeDualGearStatus` `<= 800 ms`, chuyển tiếp `X-CSRF-Token`/headers sang `/characters-all-fast`, tự fallback êm 100% về Gear 1 Worker WASM `simd128` `0 B` ROM khi server plugin vắng mặt/timeout/500).
- [x] Viết [test_p18_dual_gear_native.js](file:///d:/st-rust-accelerator/test_p18_dual_gear_native.js) + nghiệm thu `cargo test --workspace` (9/9, `0` warnings) + `11/11` Node test suites (`test_p18` + `test_p8..p17`, `--expose-gc`) PASS 100%.
- [x] Đồng bộ kiểm soát sang `D:\ST\SillyTavern` và chạy [benchmarks/p18_live_gear2_cdp.mjs](file:///d:/st-rust-accelerator/benchmarks/p18_live_gear2_cdp.mjs) trên Google Chrome CDP + Live SillyTavern: Boot `-60.2%` (`14756.2 ms -> 5872.1 ms`), JSHeapUsed `-87.0%` (`601.77 MB -> 77.95 MB`), `ROM = 0 B`, `unshallowCharacter` + Edit Card + Save Chat SHA-256 `100%`, Gear 1 fallback PASS, `D:\ST\SillyTavern` core sạch 100%.

---

## Nhật Ký Handoff Giữa Các Phiên (5 Dòng Tiêu Chuẩn)
- **Phiên gần nhất hoàn tất**: Phase `P18` (`Dual-Gear Auto-Detect & Read-Only Rust Native`) trên nhánh `v4-zero-tradeoff`.
- **Đã làm xong**: Nâng cấp `crates/st-server-addon` v4.0.0 100% Read-Only (`rayon` + `memmap2` `scan_characters_shallow_batch` khớp 1:1 `toShallow` trên 72 PNGs + `read_chat_tail_fast` lọc Line 0), nâng cấp `server-plugin/index.js` (`GET /status` v4 + `POST /characters-all-fast` + `POST /chat-tail-fast` + CWE-22), nối Dual-Gear Auto-Detect ở `index.js`, PASS `cargo test --workspace` (9/9, 0 warnings), 11/11 Node suites (`test_p18`, `test_p8..p17`), và Google Chrome CDP Live ST (Boot `-60.2%`, JSHeap `-87.0%`, `ROM = 0 B`, Edit/Save SHA-256 100%, Gear 1 fallback PASS).
- **File bị biến đổi**: `Cargo.lock`, `crates/st-server-addon/{Cargo.toml,build.rs}`, `crates/st-server-addon/src/{lib,png_fast_extractor,wal_chat_io}.rs`, `st_server_addon.node`, `server-plugin/{index.js,package.json,st_server_addon.node}`, `index.js`, `test_p18_dual_gear_native.js`, `benchmarks/p18_live_gear2_cdp.mjs`, `PROGRESS.md`.
- **Việc phiên tới cần làm ngay**: Sau khi nhận lệnh Sensei, mở Phase `P19` (`Phục Hồi 120Hz FPS: UnifiedChatObserver, ResizeObserver Scroller & Iframe-Only rAF`): khai tử `iframe-lazy-mounter.js`, xây dựng `unified-chat-observer.js` (1 observer trên `#chat` bỏ qua text stream), giới hạn `canvas-throttler.js` chỉ bọc `iframe.contentWindow.rAF` (cấm chạm `window.rAF`), nâng cấp `dom-virtual-scroller.js` dùng `ResizeObserver` + Scroll Anchoring, gỡ `ProxyVariableGuard` khỏi hot path đọc biến và kiểm chứng bằng Chrome CDP.
- **Cảnh báo rủi ro**: Giữ `D:\ST\SillyTavern` core sạch 100%; ở `P19` không bọc lại `window.requestAnimationFrame` trang chính và nhớ đồng bộ kiểm chứng mọi test hồi quy `test_p8..p18` (lưu ý `test_p8`/`test_p14`/`test_p15` nếu có kiểm tra stub `IframeLazyMounter` hoặc `ProxyVariableGuard` thì giữ ranh giới tương thích theo hợp đồng `P19`).
