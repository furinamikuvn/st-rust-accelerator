# PROGRESS — ST-RUST-ACCELERATOR (Nhánh `v4-zero-tradeoff`)

## Phase Hiện Tại: **P18 — Dual-Gear Auto-Detect & Read-Only Rust Native (`rayon` + `mmap`)** *(⚪ Chờ lệnh Sensei)*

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
| **P17** | **Rust WASM `simd128` Core, In-Memory LZ4 Ring Arena & HTML Rewriter** | `G1-A` | 🟢 Hoàn tất | `P17` | Bật `+simd128` (`0xFD`, `pkg/pkg-node` = `313.1 KiB`, `SharedArrayBuffer=false`, `initLinear=1.13 MiB`); gỡ 3 module V2 (`aho_worldbook_scanner.rs`, `simd_tokenizer.rs`, `lz4_chat_vault.rs`) & lazy-isolate Zstd; cài `in_ram_vault.rs` (`<= 32 MiB`, `1,000` chu kỳ put/get/evict `0 B` rò slab/linear) & `simd_html_rewriter.rs` (`100%` parity, **`14.58x`** speedup vs JS RegExp trên `168.1 KiB` HUD); `cargo test` (6/6, 0 warnings) + 10/10 Node suites (`test_p17` + `test_p8..p16`) PASS. |
| **P18** | **Dual-Gear Auto-Detect & Read-Only Rust Native (`rayon` + `mmap`)** | `-` | ⚪ Chờ duyệt | `-` | Nâng cấp `st-server-addon` (`characters-all-fast` chuẩn `toShallow` + `chat-tail-fast` Read-Only, `0` ghi đè file); nối Dual-Gear auto-detect ở `index.js`; **Chrome CDP Live ST**: Boot Gear 2 nhanh hơn Baseline (`Delta < 0%`), `Boot JSHeap -80%+`, Gear 1 fallback PASS. |
| **P19** | **Phục Hồi 120Hz FPS: `UnifiedChatObserver`, `ResizeObserver` Scroller & Iframe-Only `rAF`** | `-` | ⚪ Chờ duyệt | `-` | Xóa `IframeLazyMounter`; hợp nhất 1 `UnifiedChatObserver` (bỏ qua text stream); gỡ bọc `window.rAF` trang chính khỏi `CanvasThrottler`; nâng cấp `VirtualScroller` dùng `ResizeObserver` + Scroll Anchoring; gỡ `ProxyVariableGuard` hot path; **Chrome CDP** verify `0` throttle `window.rAF` & scroll mượt không reflow. |
| **P20** | **Seamless HUD Engine: Rust SIMD `srcdoc` Rewriter & `Invisible Auto-Wake` Pool** | `G1-B` | ⚪ Chờ duyệt | `-` | Nối `simd_html_rewriter` vào `IframeAssetHoister`; nâng `IframePoolManager` lên `4` slots, xóa 100% nút `Ngủ đông`, cài Double-Buffered Auto-Wake (`150 ms` dwell / `pointerenter`, `0 ms` chớp trắng); **Chrome CDP** 25 HUDs `0` rò `Documents`/`Frames` sau 50 chu kỳ. |
| **P21** | **Worldbook Active Pre-Filter (`WORLDINFO_ENTRIES_LOADED`) & Single-Chat Heap** | `-` | ⚪ Chờ duyệt | `-` | Nối Aho-Corasick + bao đóng đệ quy vào `WORLDINFO_ENTRIES_LOADED`; đối chứng `1:1` trên `Genshin Impact.json` (`961`) & `Hoàng Thiên Hậu Thổ.json` (`1418`) đạt `100%` parity; dọn triệt để heap chat cũ khi `CHAT_CHANGED`; **Chrome CDP** chứng minh `Final PrivateMB` giảm sâu bền vững qua chuỗi nhiều chat. |
| **P22** | **Red-Team E2E Audit, Settings Drawer `v4.0.0` & Release Gate G3** | `G3` | ⚪ Chờ duyệt | `-` | Nâng cấp `manifest.json`/`README.md`/Drawer lên `v4.0.0` (hiển thị Gear 2/Gear 1 + `0.00 MB ROM` thật); chạy trọn bộ Node suite + `benchmarks/live_st_cdp.mjs` kiểm chứng `0 B` ROM, Boot, Frame-time P95, Multi-Chat RAM & SHA-256 100%; xuất `docs/V4_RELEASE_AUDIT.md`. |

---

## Việc Cần Làm Ở Phase `P17` (Cổng `G1-A`) — Đã Nghiệm Thu
- [x] Tạo `.cargo/config.toml` bật `target-feature=+simd128`, gỡ 3 module V2 dead-code (`aho_worldbook_scanner.rs`, `simd_tokenizer.rs`, `lz4_chat_vault.rs`) + crate `aho-corasick` thừa, và lazy-isolate Zstd khỏi đường nóng (`initLinear` giảm từ `4.94 MiB` xuống `1.13 MiB`, WASM `470 KiB` xuống `313.1 KiB`).
- [x] Xây dựng [in_ram_vault.rs](file:///d:/st-rust-accelerator/crates/st-wasm-core/src/in_ram_vault.rs) (`InRamRingArena` slab 4 KiB + superblock 256 KiB lazy, `<= 32 MiB`, `0 B` leak qua 1.000 chu kỳ put/evict) và nối vào `MemoryStv3Backend` của `vault-worker.js` (`ROM = 0 B`).
- [x] Xây dựng [simd_html_rewriter.rs](file:///d:/st-rust-accelerator/crates/st-wasm-core/src/simd_html_rewriter.rs) + nối RPC `REWRITE_SRCDOC` trong `vault-worker.js` / `vault-client.js` / `wasm-bridge.js` (`100%` parity với `iframe-asset-hoister.js`, tốc độ nhanh hơn `14.58x` trên HUD `168.1 KiB`).
- [x] Biên dịch đồng bộ `pkg/` (`--target web`) & `pkg-node/` (`--target nodejs`) với `SharedArrayBuffer = false` và `0` cảnh báo biên dịch.
- [x] Nghiệm thu `cargo test -p st-wasm-core` (6/6) + `test_p17_wasm_simd.js` (6/6) + toàn bộ 9 suite hồi quy `test_p8..p16` (`node --expose-gc`) PASS 100%, `D:\ST\SillyTavern` sạch nguyên vẹn.

---

## Nhật Ký Handoff Giữa Các Phiên (5 Dòng Tiêu Chuẩn)
- **Phiên gần nhất hoàn tất**: Phase `P17` (Cổng `G1-A`) trên nhánh `v4-zero-tradeoff`.
- **Đã làm xong**: Bật `+simd128` (`0xFD`), gỡ sạch 3 module V2 + lazy-isolate Zstd (`313.1 KiB` WASM, `1.13 MiB` initLinear), cài `in_ram_vault.rs` (`<= 32 MiB` Ring Arena, `0 B` leak sau 1.000 chu kỳ) nối vào `MemoryStv3Backend`, cài `simd_html_rewriter.rs` + RPC `REWRITE_SRCDOC` (`14.58x` speedup vs JS RegExp, 100% parity), build đồng bộ `pkg/` + `pkg-node/`, PASS `cargo test` (6/6) + 10/10 Node suites (`test_p17`, `test_p16`, `test_p8..p15`).
- **File bị biến đổi**: `.cargo/config.toml`, `crates/st-wasm-core/Cargo.toml`, `crates/st-wasm-core/src/{lib,arena,constants,stv3_codec,in_ram_vault,simd_html_rewriter}.rs` (xóa 3 file V2), `pkg/*`, `pkg-node/*`, `wasm-bridge.js`, `vault-worker.js`, `vault-client.js`, `test_p10_wasm_streaming.js`, `test_p11_worker_vault.js`, `test_p17_wasm_simd.js`, `PROGRESS.md`.
- **Việc phiên tới cần làm ngay**: Sau khi nhận lệnh Sensei, mở Phase `P18` (`Dual-Gear Auto-Detect & Read-Only Rust Native`): nâng cấp `crates/st-server-addon` (`scan_characters_shallow_batch` chuẩn `toShallow` + `read_chat_tail_fast` Read-Only `mmap` + `rayon`), đăng ký `POST /characters-all-fast` & `/chat-tail-fast` ở `server-plugin/index.js`, nối Dual-Gear auto-detect ở `index.js`, đồng bộ plugin và đo Chrome CDP Live ST đối chứng Gear 2 vs Baseline & Gear 1 fallback.
- **Cảnh báo rủi ro**: Giữ `MemoryStv3Backend` làm mặc định `0 B` ROM (`test_p11` đã truyền `storagePreference: 'auto'` tường minh cho các bài test OPFS/IDB); tại `P18` tuyệt đối chỉ dùng Rust Native cho luồng ĐỌC Read-Only (`0` ghi file từ N-API), không sửa `D:\ST\SillyTavern` core.
