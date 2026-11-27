# V4 ZERO-TRADEOFF ARCHITECTURE & PHASE SPECIFICATION (`P16–P22`)

Bản đặc tả kỹ thuật cho nhánh **`v4-zero-tradeoff`**, giải quyết triệt để các điểm đánh đổi của v3 (`+27.3%` độ trễ Boot, `80–180 MiB` ghi đĩa OPFS trên ổ C, `Final PrivateMB` tụt về `-2.4%` khi đổi nhiều chat, bão 6 `MutationObserver` khi stream chữ, `CanvasThrottler` khóa nhầm `window.rAF` trang chính, và nút `Ngủ đông` bắt người chơi click mồi).

---

## 1. Kiến Trúc Tổng Thể 4 Trụ Cột v4.0

```mermaid
flowchart TB
    ST["SillyTavern UI & JS-Slash-Runner"] -->|"1. Top-level Sync fetch + Dual-Gear Probe"| GEAR{"Dual-Gear Auto-Detect"}
    GEAR -->|"Gear 2: Server Plugin Online"| NATIVE["Tru Cot 1A: st-server-addon v4 (Read-Only rayon + mmap)"]
    GEAR -->|"Gear 1: 1-Click GitHub Fallback"| WASM["Tru Cot 1B: Worker WASM v4 simd128 Scrubber"]
    NATIVE -->|"Shallow JSON ~1 MB (<1s Boot)"| ARENA["Tru Cot 2: In-Memory LZ4 Ring Arena (<= 32 MiB RAM, 0 B ROM)"]
    WASM -->|"Scrubbed Stream (0 B ROM)"| ARENA
    ARENA -->|"Single-Active-Chat Heap + Fail-Closed Save/Edit"| ST
    ST -->|"DOM & Iframe Lifecycle"| OBS["Tru Cot 3: UnifiedChatObserver + ResizeObserver Scroller + Worldbook Pre-Filter"]
    OBS -->|"Iframe-Only rAF + Non-Reflow Scroll"| HUD["Tru Cot 4: SIMD HTML Rewriter + 4-Slot Pool + Double-Buffered Auto-Wake"]
```

### Bốn Bất Biến Cốt Lõi Của Kiến Trúc v4
1. **Zero-ROM Mặc Định (`0 B` Disk-Swap trên trình duyệt):** Tắt hoàn toàn việc dùng OPFS/IndexedDB làm kho swap dữ liệu thẻ/chat mặc định. Dữ liệu gốc luôn nằm an toàn trong `.png` / `.jsonl` của SillyTavern; bản nén nóng trong phiên nằm gọn trong **Worker In-Memory LZ4 Ring Arena (`<= 32 MiB`)**.
2. **Hộp Số Kép Tự Động (`Dual-Gear Auto-Detect`):**
   - **Gear 2 (Turbo Rust Native + WASM SIMD):** Tự động kích hoạt khi phát hiện `plugins/st-rust-accelerator` (`st_server_addon.node`) đang chạy. Chỉ đọc Read-Only (`mmap` + `rayon`) để tăng tốc `/api/characters/all` & mở chat; mọi thao tác ghi/sửa/xóa đi qua API chuẩn của SillyTavern Core để giữ nguyên vẹn cơ chế Backup & `checkIntegrity`.
   - **Gear 1 (1-Click GitHub Pure WASM SIMD):** Hoạt động độc lập 100% phía trình duyệt không cần `SharedArrayBuffer` khi cài chỉ bằng GitHub URL hoặc chạy trên thiết bị khác.
3. **120Hz Main-Thread Frame Guard:** Khai tử `IframeLazyMounter` (0 iframe quản lý nhưng quét `document.body` mỗi token), cấm `CanvasThrottler` chạm `window.requestAnimationFrame` của UI chính, hợp nhất observer thành 1 `UnifiedChatObserver`, dùng `ResizeObserver` + Scroll Anchoring cho `VirtualScroller`, và gỡ `ProxyVariableGuard` đệ quy trên hot path.
4. **Seamless HUD & Worldbook Thực Chiến:** Xóa nút `⚡ Ngủ đông · Click để bật HUD`; giữ sống 4 HUD gần nhất và tự động hoán đổi kép không chớp trắng cho các HUD xa khi dừng cuộn `150 ms` hoặc `pointerenter`. Nối bộ lọc Aho-Corasick có bao đóng đệ quy vào `WORLDINFO_ENTRIES_LOADED` đạt parity `1:1`.

---

## 2. Hợp Đồng Chi Tiết Từng Phase (`P16..P22`)

### Phase `P16` — Cổng G0: Khóa Hợp Đồng v4, Tắt Mặc Định ROM/OPFS & Tinh Gọn Main-Thread WASM *(Cổng G0)*
- **Mục tiêu:** Đóng băng hợp đồng giao tiếp v4, cắt ngay `0 B` ghi đĩa OPFS/IDB mặc định và giải phóng ~7 MiB WASM trùng lặp + 56 MiB cache thô dư thừa trên Main Thread mà giữ nguyên 100% độ an toàn dữ liệu.
- **Công việc bắt buộc:**
  1. Lập tài liệu hợp đồng `docs/G0_V4_CONTRACT.md` khóa chuẩn RPC Worker In-Memory LZ4 Ring Arena, endpoint Read-Only của `server-plugin` (`POST /characters-all-fast`, `POST /chat-tail-fast`), hợp đồng `UnifiedChatObserver`, và state machine `DoubleBufferedAutoWake`.
  2. Cấu hình `VaultClient` / `vault-worker.js` mặc định dùng `storagePreference = 'memory'` với In-Memory LZ4 Ring Arena trần cứng `32 MiB` (không khởi tạo/ghi OPFS hoặc IndexedDB trừ khi người dùng chủ động bật tùy chọn tương thích), bảo đảm `ROM Disk Used = 0 B`.
  3. Gỡ lệnh `initWasm()` trùng lặp trên Main Thread tại `index.js` (chỉ giữ 1 WASM runtime duy nhất trong Dedicated Worker; hàm hash nhẹ phía Main Thread dùng FNV-1a/xxHash JS thuần hoặc bỏ phụ thuộc `wasm-bridge.js` trên Main Thread).
  4. Hạ trần `RehydrationGuard.characterCache` từ `64 MiB` xuống `<= 8 MiB` với cơ chế thu hồi tức thì qua `/api/characters/get` và Worker Arena, giữ nguyên 100% Fail-Closed Edit & Chat Save Guards.
- **Tiêu chí nghiệm thu:** `ROM OPFS/IDB = 0 B`, chỉ còn 1 instance WASM duy nhất khi chạy trong Worker, toàn bộ test an toàn `test_p9_safety_and_g0.js` + `test_p11_worker_vault.js` + `test_p15_redteam_e2e.js` PASS 100%.

### Phase `P17` — Rust WASM `simd128` Core, In-Memory LZ4 Ring Arena & Single-Pass HTML Rewriter *(Cổng G1-A)*
- **Mục tiêu:** Biến `crates/st-wasm-core` thành lõi Rust SIMD thực chiến cho cả stream JSON lẫn xử lý `srcdoc` HUD, loại bỏ dead-code V2 và Zstd nặng CPU trên đường nóng.
- **Công việc bắt buộc:**
  1. Bật cờ biên dịch `target-feature=+simd128` trong `.cargo/config.toml` cho `wasm32-unknown-unknown` (kiểm tra tương thích trên Chrome/Node hiện đại) và tối ưu `Cargo.toml` (`opt-level = 3`, LTO).
  2. Gỡ bỏ hoàn toàn các module V2 chết khỏi crate (`aho_worldbook_scanner.rs`, `simd_tokenizer.rs`, `lz4_chat_vault.rs`) và bỏ nén Zstd khỏi đường nóng, tập trung vào `lz4_flex` tốc độ cao (`> 2 GB/s` giải nén).
  3. Xây dựng `in_ram_vault.rs`: bộ quản lý Ring Arena nén LZ4 cố định trần (`<= 32 MiB`) trong không gian nhớ Worker với bảng băm `xxh64`, hỗ trợ LRU thu hồi slab tuần hoàn không rò `memory.grow()`.
  4. Xây dựng `simd_html_rewriter.rs`: bộ quét 1 lượt bằng SIMD (`memchr`/byte-scan) tách `<style>`, thẻ Tailwind Play CDN, và tìm/giải mã `data:` Base64 URI trong `srcdoc` nhanh gấp nhiều lần RegExp JS + vòng lặp `atob`/`charCodeAt`.
  5. Biên dịch lại `pkg/` (`--target web`) và `pkg-node/` (`--target nodejs`) kèm unit test Rust (`cargo test`) + Node (`test_p17_wasm_simd.js`).
- **Tiêu chí Cổng G1-A:** WASM Linear Memory của Scrubber giữ phẳng `<= 8 MiB` và Arena cap cứng `<= 32 MiB` không leak qua 1.000 lượt put/evict; `simd_html_rewriter` đạt parity `100%` với `iframe-asset-hoister.js` và nhanh hơn `>= 3x`.

### Phase `P18` — Dual-Gear Auto-Detect & Read-Only Rust Native (`rayon` + `mmap`)
- **Mục tiêu:** Kích hoạt sức mạnh thật của `st-server-addon` cho máy local (như máy Sensei) để kéo Boot Time từ `+27.3%` xuống **nhanh hơn cả SillyTavern gốc (`< 1–2s`)** với `0%` rủi ro hỏng Backup/Integrity.
- **Công việc bắt buộc:**
  1. Nâng cấp `crates/st-server-addon` (`Cargo.toml` thêm `rayon` nếu chưa có, tối ưu `png_fast_extractor.rs` với `memmap2` + stat cache theo `(mtimeMs, size)` trong RAM server) bổ sung hàm `scan_characters_shallow_batch` đọc song song đa nhân toàn bộ thư mục `characters/*.png`, bỏ qua `IDAT` và xuất đúng schema `toShallow` của SillyTavern (`src/endpoints/characters.js:370`).
  2. Bổ sung vào `crates/st-server-addon` hàm Read-Only `read_chat_tail_fast` phân tách nhanh `Line 0` (lọc siêu blob) + `K` tin nhắn cuối từ `.jsonl` bằng `mmap` mà tuyệt đối không sửa/ghi đè bất kỳ byte nào lên `.jsonl`/`.png`.
  3. Mở rộng `server-plugin/index.js`: đăng ký `POST /characters-all-fast` và `POST /chat-tail-fast` (kèm `assertSafePath` CWE-22 và đọc cấu hình thư mục người dùng hợp lệ của ST, không lộ ra ngoài localhost).
  4. Nâng cấp `index.js` (Client): ngay tại top-level `wrappedFetch`, dò nhẹ trạng thái Gear 2 (`/api/plugins/st-rust-accelerator/status`); khi online thì định tuyến `/api/characters/all` sang `/api/plugins/st-rust-accelerator/characters-all-fast` (trả về danh sách `shallow: true`, ST tự gọi `/api/characters/get` khi cần mở/sửa qua `unshallowCharacter`); khi offline thì tự chạy Gear 1 WASM SIMD Scrubber (`0 B` ROM). Đồng thời đồng bộ binary `.node` mới sang `D:\ST\SillyTavern\plugins\st-rust-accelerator`.
- **Tiêu chí nghiệm thu (Chrome CDP + Live ST bắt buộc):** Boot `69–75 PNGs` ở Gear 2 nhanh hơn Baseline tắt extension (`Boot Delta < 0%`), `Boot JSHeapUsed` giảm `>= 80%`, `unshallowCharacter` + Edit Card + Save Chat SHA-256 khớp `100%`, chế độ fallback Gear 1 vẫn PASS 100% khi tắt server plugin.

### Phase `P19` — Phục Hồi 120Hz FPS: `UnifiedChatObserver`, `ResizeObserver` Scroller, Iframe-Only `CanvasThrottler` & Bỏ `ProxyVariableGuard`
- **Mục tiêu:** Loại bỏ hoàn toàn hiện tượng khựng khung hình khi AI stream chữ, khi cuộn nhanh qua lịch sử HUD cao, và khi đọc biến trong chat dài.
- **Công việc bắt buộc:**
  1. Khai tử `iframe-lazy-mounter.js` (xóa hook, xóa khởi tạo tại `index.js`, loại khỏi vòng đời runtime).
  2. Xây dựng `unified-chat-observer.js`: thay thế 5–6 `MutationObserver` rời rạc bằng **1 bộ quan sát duy nhất** trên `#chat`, bỏ qua `characterData` / text-node streaming của AI (chỉ phản ứng khi thêm/xóa `.mes` hoặc `<iframe>`/HUD node).
  3. Nâng cấp `canvas-throttler.js`: gỡ bỏ hoàn toàn việc bọc `window.requestAnimationFrame` và `window.cancelAnimationFrame` của trang chính SillyTavern; chỉ điều tiết `iframe.contentWindow.requestAnimationFrame` trong từng HUD `<iframe>` theo trạng thái viewport/tương tác của riêng iframe đó.
  4. Nâng cấp `dom-virtual-scroller.js`: thay thế `measureElements()` (`getBoundingClientRect` kép đồng bộ) bằng `ResizeObserver` bất đồng bộ, tích hợp Scroll Anchoring (`scrollTop` delta compensation) chống giật/nhảy thanh cuộn khi tin nhắn HUD cao `1.500–13.247 px` thay đổi kích thước, giữ nguyên sửa lỗi đuôi chat (`beginChatLoad` / `Bottom-Anchor`).
  5. Gỡ bỏ `ProxyVariableGuard` khỏi hot path đọc biến (`protectActiveChatTail` / `/api/chats/get`), giữ lại `ProxyVariableGuard` chỉ như stub tương thích hoặc gỡ an toàn sao cho tốc độ đọc `chat[i].variables` đạt `1x` native V8 (`0` Proxy wrapper overhead).
- **Tiêu chí nghiệm thu (Chrome CDP bắt buộc):** 0 lần gọi `window.rAF` trang chính bị throttle khi `<canvas>` khuất màn hình; `MutationObserver` callback time khi stream 500 token < `1 ms/s`; `VirtualScroller` scroll FPS P95 mượt ổn định không layout thrashing.

### Phase `P20` — Seamless HUD Engine: Rust SIMD `srcdoc` Rewriter & `Invisible Double-Buffered Auto-Wake` Pool *(Cổng G1-B)*
- **Mục tiêu:** Biến hệ thống HUD ảo hóa thành trải nghiệm vô hình hoàn toàn với người chơi: không nút `Ngủ đông`, không chớp trắng, không mất click đầu, và xử lý `srcdoc` siêu tốc bằng Rust SIMD.
- **Công việc bắt buộc:**
  1. Nối `iframe-asset-hoister.js` với `simd_html_rewriter` từ Worker/WASM (hoặc fast-path đồng bộ không block frame) để thay thế chuỗi RegExp nặng + vòng lặp `atob`/`charCodeAt` JS bằng bộ xử lý Rust SIMD.
  2. Nâng cấp `iframe-pool-manager.js`:
     - Đặt mặc định `maxActiveSlots = 4` (clamp `2..8`), giữ 4 HUD gần nhất luôn sống nguyên vẹn state JS.
     - **Xóa bỏ hoàn toàn** nút/huy hiệu `.st-rehydrate-pill` (`⚡ Ngủ đông · Click để bật HUD`).
     - Cài đặt **Invisible Double-Buffered Auto-Wake**: khi người chơi dừng cuộn nhìn vào một Shadow DOM snapshot quá `150 ms` (dwell timer) hoặc đưa con trỏ/chạm vào (`pointerenter` / `touchstart`), âm thầm dựng `<iframe>` mới ở lớp ẩn (`opacity: 0; pointer-events: none; position: absolute; inset: 0`), đợi `load` + `requestAnimationFrame` vẽ xong frame đầu tiên rồi mới hoán đổi hiển thị lên trên và tháo Shadow shell cũ (không chớp trắng, không nuốt cú click/tương tác trên nút của HUD).
- **Tiêu chí Cổng G1-B (Chrome CDP bắt buộc):** Trên `25` HUD thật (`Teyvat3` + `HTH` + `tailwindcss`): `0` huy hiệu "Ngủ đông" trong DOM, `liveIframes <= 4`, auto-wake khi cuộn/hover thành công `100%` với `0` frame chớp trắng, `0` rò rỉ `Documents`/`Frames` sau 50 chu kỳ cuộn & hover wake.

### Phase `P21` — Worldbook Aho-Corasick Active Pre-Filter & `Strict Single-Active-Chat Heap Discipline`
- **Mục tiêu:** Đưa tốc độ quét Worldbook `0.5–1.5 ms` vào đời thực SillyTavern (không còn là API đứng ngoài) và giữ RAM ổn định dù người chơi đổi qua hàng loạt chat nặng trong cùng một phiên.
- **Công việc bắt buộc:**
  1. Nâng cấp `worldbook-fast-scanner.js` & `index.js`: tại hook `makeFirst(WORLDINFO_ENTRIES_LOADED)` (`world-info.js:4492`), trích xuất text buffer theo depth hiện hành, chạy Aho-Corasick Unicode + **tính bao đóng đệ quy (Recursive Closure)** trên các entry thường, tự động bảo toàn 100% mọi entry có `constant === true`, `vectorized === true`, `timedEffects` (sticky/cooldown/delay), `probability < 100`, hoặc nằm trong chuỗi kích hoạt đệ quy; đặt `disable = true` trên bản sao shallow của các entry chắc chắn không thể kích hoạt để `checkWorldInfo` bỏ qua ngay ở `world-info.js:4689` (giữ 100% Zero Core Modification).
  2. Triển khai `Strict Single-Active-Chat Heap Discipline`: ngay khi `CHAT_CHANGED` sang chat khác, thu hồi sạch `warmReadCache`, `hotBlobCache` trong Worker Arena của chat cũ, dọn `snapshots` và giải phóng tham chiếu `chat[]` cũ để V8 GC thu hồi ngay lập tức thay vì tích tụ qua nhiều chat.
- **Tiêu chí nghiệm thu:** Đối chiếu `1:1` kết quả kích hoạt `checkWorldInfo` trên `Genshin Impact.json` (`961` entries) và `Hoàng Thiên Hậu Thổ.json` (`1418` entries) khớp **100% (`0` false negative, `0` false positive)**; trên Chrome CDP mở nối tiếp 3 chat nặng (`Genshin`, `Mushoku`, `Mira Vấn Đạo`), `Final PrivateMB` giữ mức giảm bền vững (vượt xa mốc `-2.4%` của v3 `P15.1`).

### Phase `P22` — Red-Team Audit, Settings Drawer `v4.0.0` & Release Gate G3 *(Cổng G3)*
- **Mục tiêu:** Kiểm toán toàn diện đối chứng A/B giữa SillyTavern Nguyên Bản vs `v4.0.0` (Gear 2 & Gear 1) trên dữ liệu thật của Sensei trước khi xin lệnh merge.
- **Công việc bắt buộc:**
  1. Cập nhật `manifest.json` (`4.0.0`), `style.css` và Settings Drawer trong `index.js`: hiển thị rõ chế độ đang chạy (`🟢 Gear 2: Turbo Rust Native (Read-Only) + WASM SIMD` hoặc `🟢 Gear 1: Pure WASM SIMD (0 B ROM)`), dung lượng `ROM Used: 0.00 MB`, RAM In-Memory LZ4 Arena, Worldbook Pre-Filter skipped entries, Auto-Wake HUD pool stats, và nút `Kiểm Tra Runtime`.
  2. Cập nhật `README.md` (hướng dẫn cài 1-click GitHub + hướng dẫn tùy chọn kích hoạt Server Plugin tăng tốc Boot cho máy local).
  3. Chạy trọn bộ Node test suite (`node --expose-gc`) và `benchmarks/live_st_cdp.mjs` mở rộng thêm phép đo **Boot Time Gear 2 vs Baseline**, **Frame-Time P95 khi stream/scroll**, **ROM OPFS/IDB `= 0 B`**, **Multi-Chat Final PrivateMB**, **Invisible HUD Auto-Wake**, và **SHA-256 round-trip** trên `D:\ST\SillyTavern`.
  4. Xuất báo cáo nghiệm thu `docs/V4_RELEASE_AUDIT.md`, dừng lại chờ lệnh Sensei quyết định merge.
