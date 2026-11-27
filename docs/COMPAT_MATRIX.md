# MA TRẬN TƯƠNG THÍCH NGƯỢC & KIẾN TRÚC PENTA-SHIELD (`v4.0`)

**Mục tiêu tối thượng:** Bảo đảm tiện ích `ST-RUST-ACCELERATOR` v4.0 đạt **Zero-ROM (0 B disk-swap mặc định)**, **Zero Core Modification**, **100% bảo toàn Backup/Integrity của SillyTavern**, và tự động chạy êm trên mọi môi trường từ máy PC cấu hình cao (`Gear 2`) tới cài đặt 1-link GitHub thuần trình duyệt (`Gear 1`).

---

## 1. MÔ HÌNH PHÒNG THỦ 5 LỚP (THE PENTA-SHIELD PATTERN)

```mermaid
flowchart LR
    S1["Shield 1: Git-Isolated Namespace"] --> S2["Shield 2: Dual-Gear Auto-Detect"]
    S2 --> S3["Shield 3: Read-Only Native + Core Write Path"]
    S3 --> S4["Shield 4: Zero-ROM In-Memory LZ4 Arena"]
    S4 --> S5["Shield 5: Fail-Closed SHA-256 Invariant"]
```

- **Shield 1 — Git-Isolated Namespace:** Toàn bộ mã nguồn extension nằm trong `public/scripts/extensions/third-party/st-rust-accelerator` và plugin server tùy chọn nằm trong `plugins/st-rust-accelerator` (đều thuộc `.gitignore` của SillyTavern Core). Lệnh `git pull` cập nhật SillyTavern không bao giờ đụng hay gây conflict.
- **Shield 2 — Dual-Gear Auto-Detect:** Tự động dò `/api/plugins/st-rust-accelerator/status` khi khởi động. Có Server Plugin -> chạy **Gear 2 (Turbo Rust Native + WASM SIMD)**. Không có Server Plugin -> tự lùi về **Gear 1 (100% Client WASM SIMD, no `SharedArrayBuffer`)**.
- **Shield 3 — Read-Only Native + Core Write Path:** `st_server_addon.node` ở Gear 2 **CHỈ thực hiện đọc Read-Only (`mmap` + `rayon`)** để tăng tốc liệt kê thẻ `shallow` và đọc đuôi chat; toàn bộ thao tác ghi/sửa/xóa (`POST /api/characters/edit`, `POST /api/chats/save`, `delete`, `rename`, `import`) vẫn đi qua Express route chuẩn của SillyTavern để bảo toàn 100% cơ chế `backups.chat.checkIntegrity` (`config.yaml:92-96`).
- **Shield 4 — Zero-ROM In-Memory LZ4 Arena:** Tắt hoàn toàn OPFS/IndexedDB disk-swap mặc định (`0 byte` rác trên ổ C). Dữ liệu lạnh trong phiên nằm trong vùng nhớ vòng nén LZ4 của Worker (`<= 32 MiB`); gỡ extension ra không để lại bất kỳ dữ liệu đệm dư thừa nào trên trình duyệt.
- **Shield 5 — Fail-Closed SHA-256 & Format Invariant:** Định dạng `.png` và `.jsonl` trên đĩa luôn là chuẩn nguyên bản 100% của SillyTavern. Mọi thao tác Edit Card hoặc Save Chat đều đi qua `RehydrationGuard` Fail-Closed chống ghi đè placeholder.

---

## 2. ĐỐI CHIẾU HÀNH VI DUAL-GEAR (`GEAR 2` vs `GEAR 1`)

| Thành phần | Gear 2: Turbo Rust Native + WASM SIMD *(Máy Local có Server Plugin)* | Gear 1: Pure Client WASM SIMD *(1-Click GitHub / Mobile Termux / Remote)* |
| :--- | :--- | :--- |
| **Cách kích hoạt** | Tự động bật khi `plugins/st-rust-accelerator` phản hồi `rust_ready: true`. | Tự động fallback êm 100% nếu plugin chưa cài hoặc bị tắt (`enableServerPlugins: false`). |
| **Luồng `/api/characters/all` lúc Boot** | Định tuyến sang `POST /api/plugins/st-rust-accelerator/characters-all-fast` (Rust `rayon` + `mmap` đọc song song đa nhân bỏ qua `IDAT`, trả danh sách `shallow: true` ~`1 MB`). | Giữ nguyên `/api/characters/all` và stream qua Worker Rust WASM `simd128` Scrubber cắt bỏ trường nặng ngay trên luồng mạng. |
| **Mở / Sửa Card bất kỳ** | SillyTavern core tự gọi `unshallowCharacter` (`script.js:7548`) -> `/api/characters/get` đọc card đơn từ đĩa (`~5–15 ms`); `RehydrationGuard` bảo toàn 100% khi Edit. | Nạp trực tiếp từ In-Memory LZ4 Ring Arena (`<= 32 MiB`, `< 2 ms`) hoặc fallback `/api/characters/get` khi cache đã xoay vòng. |
| **Mở Chat & Chuyển Chat** | Dùng `chat-tail-fast` Read-Only hoặc stream qua Worker LZ4 Ring Arena + thu hồi sạch chat cũ (`D36`). | Stream qua Worker WASM `simd128` vào LZ4 Ring Arena + thu hồi sạch chat cũ (`D36`). |
| **Lưu Chat / Sửa Card** | 100% qua Express API gốc của SillyTavern (`Fail-Closed RehydrationGuard`) -> Giữ nguyên Backup & `checkIntegrity`. | 100% qua Express API gốc của SillyTavern (`Fail-Closed RehydrationGuard`). |
| **Dung lượng ROM phụ (OPFS/IDB)** | **`0 B`** | **`0 B`** |
| **Tối ưu FPS, HUD & Worldbook** | Giống nhau 100%: `UnifiedChatObserver`, `ResizeObserver` Scroller, Iframe-Only `CanvasThrottler`, SIMD HTML Rewriter, `4-Slot` Invisible Auto-Wake Pool, Worldbook Active Pre-Filter. | Giống nhau 100% (chạy hoàn toàn phía trình duyệt, không đòi `SharedArrayBuffer`). |

---

## 3. MA TRẬN TƯƠNG THÍCH PHIÊN BẢN SILLYTAVERN & EXTENSION BÊN THỨ 3

| Môi trường / Thành phần | Tình trạng Tương thích | Cơ chế An toàn v4.0 |
| :--- | :---: | :--- |
| **SillyTavern Core v1.18.0 (`D:\ST\SillyTavern`)** | 🟢 Đã kiểm chứng mã nguồn | Bám sát schema `toShallow` (`src/endpoints/characters.js:370`), `unshallowCharacter` (`public/script.js:7548`), `WORLDINFO_ENTRIES_LOADED` (`public/scripts/world-info.js:4492`). |
| **SillyTavern v1.19+ / v2.0 (`git pull`)** | 🟢 Tự động tương thích | Zero Core Modification; nếu ST đổi API hoặc thêm field mới trong chat/card, Scrubber & LZ4 Arena bảo toàn cấu trúc JSON gốc không phụ thuộc schema cứng. |
| **`JS-Slash-Runner` (`TH-message--*` `srcdoc`)** | 🟢 Tương thích sâu | Giữ `4` HUD gần nhất luôn sống; bảo toàn trạng thái form/scroll và dùng Double-Buffered Auto-Wake tự động dựng lại HUD lịch sử khi người dùng dừng cuộn hoặc rê chuột tới. |
| **`st-multiverse-hypervisor` & `world-backstage`** | 🟢 Tương thích đầy đủ | Bảo vệ sibling tab ẩn `.mv-hud-viewport`; giữ ấm metadata trong giới hạn phiên đơn và giải nén tức thì on-demand qua `TavernHelper` read hooks & `GENERATION_STARTED`. |
| **Android (Termux / Kiwi) / Remote LAN** | 🟢 Tự động fallback Gear 1 | Không phụ thuộc binary `.node` Windows x64 và không cần `SharedArrayBuffer` / COOP-COEP headers. |
