# PROGRESS — ST-RUST-ACCELERATOR (Nhánh `v4-zero-tradeoff`)

## Phase Hiện Tại: **P17 — Rust WASM `simd128` Core, In-Memory LZ4 Ring Arena & HTML Rewriter** *(⚪ Chờ lệnh Sensei)*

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
| **P16** | **Khóa Hợp Đồng v4, Tắt Mặc Định ROM/OPFS & Tinh Gọn Main-Thread WASM** | `G0` | 🟢 Hoàn tất | `P16` | Đóng băng `docs/G0_V4_CONTRACT.md`; `ROM OPFS/IDB = 0 B` mặc định (`storagePreference='memory'`, `lz4`, `32 MiB` Ring Arena); gỡ `initWasm()` khỏi `index.js` (`0` WASM Main Thread); hạ `characterCache` xuống `<= 8 MiB`; giữ 100% Fail-Closed SHA-256 (`test_p16` 6/6, `test_p9` 8/8, `test_p10` 5/5, `test_p11` 7/7, `test_p12` 5/5, `test_p13` 4/4, `test_p14` 6/6, `test_p15` 6/6, `test_p8` 6/6 PASS). |
| **P17** | **Rust WASM `simd128` Core, In-Memory LZ4 Ring Arena & HTML Rewriter** | `G1-A` | ⚪ Chờ duyệt | `-` | Bật `+simd128`, gỡ dead-code V2 (`aho_worldbook`, `simd_tokenizer`, `lz4_chat_vault`) & Zstd đường nóng; cài `in_ram_vault.rs` (`<= 32 MiB` phẳng) & `simd_html_rewriter.rs` (`>= 3x` nhanh hơn JS RegExp, 100% parity); `cargo test` + `test_p17_wasm_simd.js` PASS. |
| **P18** | **Dual-Gear Auto-Detect & Read-Only Rust Native (`rayon` + `mmap`)** | `-` | ⚪ Chờ duyệt | `-` | Nâng cấp `st-server-addon` (`characters-all-fast` chuẩn `toShallow` + `chat-tail-fast` Read-Only, `0` ghi đè file); nối Dual-Gear auto-detect ở `index.js`; **Chrome CDP Live ST**: Boot Gear 2 nhanh hơn Baseline (`Delta < 0%`), `Boot JSHeap -80%+`, Gear 1 fallback PASS. |
| **P19** | **Phục Hồi 120Hz FPS: `UnifiedChatObserver`, `ResizeObserver` Scroller & Iframe-Only `rAF`** | `-` | ⚪ Chờ duyệt | `-` | Xóa `IframeLazyMounter`; hợp nhất 1 `UnifiedChatObserver` (bỏ qua text stream); gỡ bọc `window.rAF` trang chính khỏi `CanvasThrottler`; nâng cấp `VirtualScroller` dùng `ResizeObserver` + Scroll Anchoring; gỡ `ProxyVariableGuard` hot path; **Chrome CDP** verify `0` throttle `window.rAF` & scroll mượt không reflow. |
| **P20** | **Seamless HUD Engine: Rust SIMD `srcdoc` Rewriter & `Invisible Auto-Wake` Pool** | `G1-B` | ⚪ Chờ duyệt | `-` | Nối `simd_html_rewriter` vào `IframeAssetHoister`; nâng `IframePoolManager` lên `4` slots, xóa 100% nút `Ngủ đông`, cài Double-Buffered Auto-Wake (`150 ms` dwell / `pointerenter`, `0 ms` chớp trắng); **Chrome CDP** 25 HUDs `0` rò `Documents`/`Frames` sau 50 chu kỳ. |
| **P21** | **Worldbook Active Pre-Filter (`WORLDINFO_ENTRIES_LOADED`) & Single-Chat Heap** | `-` | ⚪ Chờ duyệt | `-` | Nối Aho-Corasick + bao đóng đệ quy vào `WORLDINFO_ENTRIES_LOADED`; đối chứng `1:1` trên `Genshin Impact.json` (`961`) & `Hoàng Thiên Hậu Thổ.json` (`1418`) đạt `100%` parity; dọn triệt để heap chat cũ khi `CHAT_CHANGED`; **Chrome CDP** chứng minh `Final PrivateMB` giảm sâu bền vững qua chuỗi nhiều chat. |
| **P22** | **Red-Team E2E Audit, Settings Drawer `v4.0.0` & Release Gate G3** | `G3` | ⚪ Chờ duyệt | `-` | Nâng cấp `manifest.json`/`README.md`/Drawer lên `v4.0.0` (hiển thị Gear 2/Gear 1 + `0.00 MB ROM` thật); chạy trọn bộ Node suite + `benchmarks/live_st_cdp.mjs` kiểm chứng `0 B` ROM, Boot, Frame-time P95, Multi-Chat RAM & SHA-256 100%; xuất `docs/V4_RELEASE_AUDIT.md`. |

---

## Việc Cần Làm Ở Phase `P16` (Cổng `G0`) — Đã Nghiệm Thu
- [x] Soạn và đóng băng [docs/G0_V4_CONTRACT.md](./docs/G0_V4_CONTRACT.md) (Worker LZ4 Ring Arena ABI `<= 32 MiB`, Read-Only Server Plugin endpoints `/characters-all-fast` chuẩn `toShallow` & `/chat-tail-fast`, `UnifiedChatObserver` event contract, `DoubleBufferedAutoWake` state transitions).
- [x] Cập nhật `vault-client.js`, `vault-worker.js`, `index.js` chuyển chế độ mặc định sang `storagePreference = 'memory'` + `codecPreference = 'lz4'` + In-Memory LZ4 Ring Arena (`<= 32 MiB`, `0 B` OPFS/IDB ROM mặc định, giữ opt-in compatibility).
- [x] Loại bỏ lời gọi `initWasm()` trùng lặp trên Main Thread tại `index.js`, chuyển `protectActiveChatTail` sang `fastHash64Hex` thuần JS không phụ thuộc bản WASM thứ hai trên Main Thread.
- [x] Thu gọn trần `RehydrationGuard.characterCache` từ `64 MiB` xuống `<= 8 MiB` (kể cả qua `applyMergeAttributes`) và giữ nguyên 100% bảo vệ Fail-Closed SHA-256 cho `/api/characters/edit`, `#character_json_data`, `/api/chats/save`.
- [x] Viết `test_p16_g0_zero_rom.js` (6/6 PASS) và chạy kiểm chứng hồi quy toàn bộ Node suite (`test_p9`..`test_p15`, `test_p8`) đạt PASS 100%, `D:\ST\SillyTavern` sạch nguyên vẹn.

---

## Nhật Ký Handoff Giữa Các Phiên (5 Dòng Tiêu Chuẩn)
- **Phiên gần nhất hoàn tất**: Phase `P16` (Cổng `G0`) trên nhánh `v4-zero-tradeoff`.
- **Đã làm xong**: Đóng băng `docs/G0_V4_CONTRACT.md`; chuyển mặc định `VaultClient`/`vault-worker.js`/`index.js` sang `Zero-ROM` (`storagePreference = 'memory'`, `lz4`, Ring Arena `<= 32 MiB`, `0` OPFS/IDB touches); gỡ hoàn toàn `initWasm()` khỏi `index.js` (1 WASM instance duy nhất trong Worker); hạ `RehydrationGuard.characterCache` xuống `<= 8 MiB`; PASS 100% `test_p16_g0_zero_rom.js` (6/6) cùng toàn bộ hồi quy `test_p8..test_p15` (`node --expose-gc`).
- **File bị biến đổi**: `docs/G0_V4_CONTRACT.md`, `vault-client.js`, `vault-worker.js`, `index.js`, `rehydration-guard.js`, `test_p16_g0_zero_rom.js`, `test_p11_worker_vault.js`, `test_p15_redteam_e2e.js`, `PROGRESS.md`.
- **Việc phiên tới cần làm ngay**: Sau khi nhận lệnh Sensei, mở Phase `P17` (Cổng `G1-A`): bật `target-feature=+simd128` trong `crates/st-wasm-core`, gỡ dead-code V2 (`aho_worldbook_scanner.rs`, `simd_tokenizer.rs`, `lz4_chat_vault.rs`) & Zstd hot-path, cài `in_ram_vault.rs` + `simd_html_rewriter.rs`, build `pkg/` & `pkg-node/` và nghiệm thu `cargo test` + `test_p17_wasm_simd.js`.
- **Cảnh báo rủi ro**: Luôn giữ `storagePreference='memory'` là mặc định Zero-ROM; mọi test legacy cần OPFS/IDB phải truyền `storagePreference` tường minh; không chỉnh sửa `D:\ST\SillyTavern`, `main`, hay `v3-breakthrough`.
