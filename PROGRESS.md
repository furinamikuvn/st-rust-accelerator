# PROGRESS — ST-RUST-ACCELERATOR (Nhánh `v4-zero-tradeoff`)

## Phase Hiện Tại: **P16 — Cổng G0: Khóa Hợp Đồng v4, Tắt Mặc Định ROM/OPFS & Tinh Gọn Main-Thread WASM** *(⚪ Sẵn sàng khởi chạy)*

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
| **P16** | **Khóa Hợp Đồng v4, Tắt Mặc Định ROM/OPFS & Tinh Gọn Main-Thread WASM** | `G0` | ⚪ Chờ chạy | `-` | Đóng băng `docs/G0_V4_CONTRACT.md`; `ROM OPFS/IDB = 0 B` mặc định; xóa `initWasm()` trùng trên Main Thread (`-7 MiB`); hạ `characterCache` xuống `<= 8 MiB`; giữ 100% Fail-Closed SHA-256 (`test_p9`, `test_p11`, `test_p15` PASS). |
| **P17** | **Rust WASM `simd128` Core, In-Memory LZ4 Ring Arena & HTML Rewriter** | `G1-A` | ⚪ Chờ duyệt | `-` | Bật `+simd128`, gỡ dead-code V2 (`aho_worldbook`, `simd_tokenizer`, `lz4_chat_vault`) & Zstd đường nóng; cài `in_ram_vault.rs` (`<= 32 MiB` phẳng) & `simd_html_rewriter.rs` (`>= 3x` nhanh hơn JS RegExp, 100% parity); `cargo test` + `test_p17_wasm_simd.js` PASS. |
| **P18** | **Dual-Gear Auto-Detect & Read-Only Rust Native (`rayon` + `mmap`)** | `-` | ⚪ Chờ duyệt | `-` | Nâng cấp `st-server-addon` (`characters-all-fast` chuẩn `toShallow` + `chat-tail-fast` Read-Only, `0` ghi đè file); nối Dual-Gear auto-detect ở `index.js`; **Chrome CDP Live ST**: Boot Gear 2 nhanh hơn Baseline (`Delta < 0%`), `Boot JSHeap -80%+`, Gear 1 fallback PASS. |
| **P19** | **Phục Hồi 120Hz FPS: `UnifiedChatObserver`, `ResizeObserver` Scroller & Iframe-Only `rAF`** | `-` | ⚪ Chờ duyệt | `-` | Xóa `IframeLazyMounter`; hợp nhất 1 `UnifiedChatObserver` (bỏ qua text stream); gỡ bọc `window.rAF` trang chính khỏi `CanvasThrottler`; nâng cấp `VirtualScroller` dùng `ResizeObserver` + Scroll Anchoring; gỡ `ProxyVariableGuard` hot path; **Chrome CDP** verify `0` throttle `window.rAF` & scroll mượt không reflow. |
| **P20** | **Seamless HUD Engine: Rust SIMD `srcdoc` Rewriter & `Invisible Auto-Wake` Pool** | `G1-B` | ⚪ Chờ duyệt | `-` | Nối `simd_html_rewriter` vào `IframeAssetHoister`; nâng `IframePoolManager` lên `4` slots, xóa 100% nút `Ngủ đông`, cài Double-Buffered Auto-Wake (`150 ms` dwell / `pointerenter`, `0 ms` chớp trắng); **Chrome CDP** 25 HUDs `0` rò `Documents`/`Frames` sau 50 chu kỳ. |
| **P21** | **Worldbook Active Pre-Filter (`WORLDINFO_ENTRIES_LOADED`) & Single-Chat Heap** | `-` | ⚪ Chờ duyệt | `-` | Nối Aho-Corasick + bao đóng đệ quy vào `WORLDINFO_ENTRIES_LOADED`; đối chứng `1:1` trên `Genshin Impact.json` (`961`) & `Hoàng Thiên Hậu Thổ.json` (`1418`) đạt `100%` parity; dọn triệt để heap chat cũ khi `CHAT_CHANGED`; **Chrome CDP** chứng minh `Final PrivateMB` giảm sâu bền vững qua chuỗi nhiều chat. |
| **P22** | **Red-Team E2E Audit, Settings Drawer `v4.0.0` & Release Gate G3** | `G3` | ⚪ Chờ duyệt | `-` | Nâng cấp `manifest.json`/`README.md`/Drawer lên `v4.0.0` (hiển thị Gear 2/Gear 1 + `0.00 MB ROM` thật); chạy trọn bộ Node suite + `benchmarks/live_st_cdp.mjs` kiểm chứng `0 B` ROM, Boot, Frame-time P95, Multi-Chat RAM & SHA-256 100%; xuất `docs/V4_RELEASE_AUDIT.md`. |

---

## Việc Cần Làm Ở Phase Hiện Tại (`P16` — Cổng `G0`)
- [ ] Soạn và đóng băng `docs/G0_V4_CONTRACT.md` (Worker LZ4 Ring Arena ABI `<= 32 MiB`, Read-Only Server Plugin endpoints `/characters-all-fast` & `/chat-tail-fast`, `UnifiedChatObserver` event contract, `DoubleBufferedAutoWake` state transitions).
- [ ] Cập nhật `vault-client.js`, `vault-worker.js`, `index.js` chuyển chế độ mặc định sang `storagePreference = 'memory'` + In-Memory LZ4 Ring Arena (`0 B` OPFS/IDB ROM mặc định).
- [ ] Loại bỏ lời gọi `initWasm()` trùng lặp trên Main Thread tại `index.js`, chuyển `protectActiveChatTail` sang không phụ thuộc bản WASM thứ hai trên Main Thread.
- [ ] Thu gọn trần `RehydrationGuard.characterCache` từ `64 MiB` xuống `<= 8 MiB` và giữ nguyên 100% bảo vệ Fail-Closed cho `/api/characters/edit`, `#character_json_data`, `/api/chats/save`.
- [ ] Chạy kiểm chứng toàn bộ bộ test nền (`test_p9_safety_and_g0.js`, `test_p11_worker_vault.js`, `test_p15_redteam_e2e.js`) xác nhận PASS 100% và `0 B` ghi đĩa OPFS/IDB mặc định.

---

## Nhật Ký Handoff Giữa Các Phiên (5 Dòng Tiêu Chuẩn)
- **Phiên gần nhất hoàn tất**: Khởi tạo Project Scaffold v4 (`skill_project_scaffold` — Tier 3 Full Harness) trên nhánh mới `v4-zero-tradeoff`.
- **Đã làm xong**: Kiểm tra sạch trạng thái git và `D:\ST\SillyTavern`, tách nhánh `v4-zero-tradeoff` từ `v3-breakthrough` (`4b312c5`), thiết lập đầy đủ `AGENTS.md`, `PROGRESS.md`, `DECISIONS.md` (`D29–D36`), `docs/V4_ZERO_TRADEOFF_SPEC.md` (`P16..P22`), và `docs/COMPAT_MATRIX.md` (Penta-Shield + Dual-Gear).
- **File bị biến đổi**: `AGENTS.md`, `PROGRESS.md`, `DECISIONS.md`, `docs/V4_ZERO_TRADEOFF_SPEC.md`, `docs/COMPAT_MATRIX.md`.
- **Việc phiên tới cần làm ngay**: Khởi chạy Phase `P16` (Cổng G0) theo đúng checklist ở trên: khóa `docs/G0_V4_CONTRACT.md`, tắt mặc định OPFS/IDB (`0 B` ROM), bỏ bản WASM thứ hai trên Main Thread và hạ `characterCache` xuống `<= 8 MiB`.
- **Cảnh báo rủi ro**: Tuyệt đối không đụng file trong `D:\ST\SillyTavern` core; giữ nguyên `main` (`6f3945d`) và `v3-breakthrough` (`4b312c5`); mọi chỉnh sửa tiếp theo chỉ được phép thực hiện trên nhánh `v4-zero-tradeoff`.
