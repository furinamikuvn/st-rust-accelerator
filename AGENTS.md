# ST-RUST-ACCELERATOR v4 — Project Rules & Operational Invariants

## 0. Tài Liệu Bắt Buộc Đọc Khi Mở Phiên Mới
1. `PROGRESS.md` — Xác định phase hiện tại (`P16..P22`), bảng trạng thái FSM và đọc đủ 5 dòng handoff của phiên trước.
2. `DECISIONS.md` — Nắm toàn bộ lịch sử ADR (`D1..D36`), đặc biệt Phần III (`D29..D36`) của v4; tuyệt đối không lật lại quyết định đã đóng băng nếu không có số liệu Google Chrome CDP hoặc Node thực nghiệm bác bỏ trực tiếp.
3. `docs/V4_ZERO_TRADEOFF_SPEC.md` — Đặc tả kiến trúc v4 4 trụ cột, hợp đồng từng Phase `P16..P22` và chỉ tiêu nghiệm thu định lượng.
4. `docs/V3_AUDIT_AND_BENCHMARKS.md` & `docs/V3_RELEASE_AUDIT.md` — Số liệu thực nghiệm v2/v3 làm mốc baseline đối chứng A/B.
5. `docs/COMPAT_MATRIX.md` — Ma trận tương thích Dual-Gear & Penta-Shield không sửa Core SillyTavern.

## 1. Thứ Tự Nguồn Sự Thật (Hierarchy of Truth)
1. Mã nguồn thực tế của SillyTavern Core v1.18.0 (`D:\ST\SillyTavern`), `JS-Slash-Runner` (`public/scripts/extensions/third-party/JS-Slash-Runner`), và kết quả đo runtime trực tiếp trên Google Chrome CDP + SillyTavern Live Server (`benchmarks/live_st_cdp.mjs`).
2. `DECISIONS.md` và đặc tả đã duyệt trong `docs/V4_ZERO_TRADEOFF_SPEC.md`.
3. Suy luận từ AI / LLM (chỉ mang tính tư vấn; mọi API, hook, event, selector DOM hay endpoint HTTP bắt buộc grep xác minh trực tiếp trong mã nguồn trước khi viết code).

## 2. Kỷ Luật Nhánh, Phạm Vi & Ranh Giới An Toàn (Branch, Scope & Blast Radius)
- **Cô lập nhánh (`v4-zero-tradeoff`)**: Toàn bộ quá trình nâng cấp v4 **CHỈ được thực hiện trên nhánh `v4-zero-tradeoff`**. Tuyệt đối KHÔNG commit, merge hay force-push vào `main` (`6f3945d`) hoặc `v3-breakthrough` (`4b312c5`) cho tới khi hoàn tất Cổng G3 (`P22`) và có lệnh trực tiếp của Sensei.
- **Zero Core Modification**: Cấm sửa bất kỳ file nào của SillyTavern Core (`D:\ST\SillyTavern\public\script.js`, `public\scripts\*`, `src\*`) hay extension bên thứ ba (`JS-Slash-Runner`, `st-multiverse-hypervisor`, `world-backstage`). Chỉ đồng bộ sang `D:\ST\SillyTavern\public\scripts\extensions\third-party\st-rust-accelerator` và `D:\ST\SillyTavern\plugins\st-rust-accelerator` ở bước kiểm thử tích hợp có backup/restore kiểm soát.
- **Bất biến Zero-ROM Mặc Định (Zero Disk-Swap Invariant)**: Cấm dùng OPFS hoặc IndexedDB làm kho swap mặc định trên ổ C (`ROM Disk Used = 0 B`). Toàn bộ dữ liệu lạnh trong phiên giữ trong **Rust WASM In-Memory LZ4 Ring Arena** có trần cứng (`<= 32 MiB` trong Worker) hoặc đọc trực tiếp từ nguồn gốc trên server (`mmap` Read-Only / `/api/characters/get`).
- **Bất biến Hộp Số Kép (Dual-Gear Compatibility Invariant)**:
  - **Gear 2 (Turbo Rust Native + WASM SIMD)**: Tự động kích hoạt khi phát hiện `plugins/st-rust-accelerator` (`st_server_addon.node`) online. **Chỉ dùng Rust Native cho luồng ĐỌC Read-Only (`mmap` + `rayon`)**; mọi thao tác GHI (`edit`, `save`, `delete`, `rename`, `import`) bắt buộc đi qua endpoint chuẩn của SillyTavern Core để bảo toàn 100% cơ chế Backup & `checkIntegrity` (`config.yaml:92-96`).
  - **Gear 1 (1-Click GitHub Pure WASM SIMD)**: Tự động fallback êm 100% khi không có server plugin (ví dụ cài 1 link GitHub hoặc chạy trên Android Termux), chạy hoàn toàn không cần `SharedArrayBuffer` / header COOP-COEP.
- **Bất biến Bảo Toàn FPS & UX (Zero-Jank & Invisible HUD Invariant)**:
  - Tuyệt đối cấm bọc hoặc chặn `window.requestAnimationFrame` của giao diện chính SillyTavern.
  - Cấm hiển thị nút/nhãn `Ngủ đông` làm xấu HUD hoặc bắt người chơi click mồi; mọi quá trình thức tỉnh `<iframe>` phải tự động theo viewport/hover kèm hoán đổi kép (Double-Buffered Swap) không chớp trắng.
- **Bất biến Chống Mất Dữ Liệu (Zero Data-Loss SHA-256 Invariant)**:
  - Giữ trọn Fail-Closed Edit & Chat Save Guards (`POST /api/characters/edit`, `#character_json_data`, `/api/characters/merge-attributes`, `POST /api/chats/save`, `POST /api/chats/group/save`).
  - Định dạng `.png` và `.jsonl` trên đĩa của SillyTavern phải luôn giữ nguyên vẹn 100% byte-for-byte, tương thích ngược hoàn toàn khi tắt extension.
- **Bảo mật & Tiêu chuẩn mã nguồn**: Tuyệt đối không lưu API Key, Password hay Secret Token vào mã nguồn, chat metadata hoặc git history. Không `// TODO`, không placeholder, không dead-code, không `console.error` giả fallback che giấu lỗi.
- **Kỷ luật Phase & Commit**: Mỗi phiên CHỈ thực hiện đúng **1 phase** đang mở trong `PROGRESS.md`. Không viết trước code của phase sau. Kết thúc mỗi phase bằng đúng 1 commit chuẩn mực trên nhánh `v4-zero-tradeoff`: `git commit -m "P<n>: <tóm tắt nghiệp vụ>"`.

## 3. Giao Thức Tiếp Sức Đa Mô Hình (Tier 3 Full Enterprise Relay — 4 Cổng)
Dự án v4 thuộc **Tier 3 (Mega / Hypervisor)** vì phối hợp đồng bộ Rust Native N-API (`rayon` + `mmap`), Rust WASM `simd128` Linear Arena, Main-Thread Unified Observer, `ResizeObserver` VirtualScroller, Worldbook Aho-Corasick Pre-Filter và Double-Buffered `<iframe>` Sub-Realm Pool:
- **Cổng G0 (`P16`)**: Khóa hợp đồng Dual-Gear API, Zero-ROM Worker LZ4 Arena ABI, Unified Observer interface và Double-Buffered HUD state machine tại `docs/G0_V4_CONTRACT.md`.
- **Cổng G1 (`P17` & `P20`)**: Kiểm toán an toàn bộ nhớ tuyến tính Rust WASM `simd128` (`memory.buffer.byteLength` phẳng, không rò slab LZ4) tại `P17` và vòng đời Double-Buffered `<iframe>` Sub-Realm không rò `Documents`/`Frames` tại `P20`.
- **Cổng G2 (Circuit Breaker / Cứu hộ Khẩn cấp)**: Dừng ngay nếu một phép đo Google Chrome CDP hoặc bài test thất bại 2 lần liên tiếp cùng một nguyên nhân gốc; tổng hợp dump/log ngắn gọn để đổi chiến lược, cấm thử sai mù quáng. Khi chạy CDP trên Windows luôn dùng `killProcessTree` từ `benchmarks/cdp-cleanup.mjs` chống rò `%TEMP%`.
- **Cổng G3 (`P22`)**: Red-Team Audit A/B toàn diện trên Live SillyTavern + Google Chrome CDP thật (kiểm chứng `0 B` ROM, tốc độ Boot vượt ST gốc ở Gear 2 và không chậm hơn ở Gear 1, FPS/Frame-time P95 khi stream & cuộn, `Final PrivateMB` bền vững qua nhiều chat, SHA-256 dữ liệu gốc 100%).

## 4. Định Nghĩa Xong Của Một Phase (Definition of Done - DoD)
- Toàn bộ unit test + integration test của phase đạt **PASS 100%** trên runtime thực tế, không phát sinh regression ở bộ test các phase trước.
- Các phase đụng tới RAM / FPS / DOM / Server Boot (`P18`, `P19`, `P20`, `P21`, `P22`) **BẮT BUỘC có số liệu đo trên Google Chrome CDP thật** (cấm dùng JSDOM hoặc mock tự viết để kết luận tiết kiệm RAM/FPS/Boot).
- Cập nhật bảng trạng thái + bằng chứng số liệu thực nghiệm vào `PROGRESS.md`, cập nhật `DECISIONS.md` nếu có ADR mới, viết đủ 5 dòng handoff cho phiên kế tiếp.
- **Dừng lại báo cáo Sensei**, tuyệt đối không tự ý chuyển sang phase kế tiếp.
