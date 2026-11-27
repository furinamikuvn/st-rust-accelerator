# GATE G0 v4 INTERFACE CONTRACT (`P16` FROZEN SPECIFICATION FOR `P17–P22`)

- **Trạng thái**: 🔒 **ĐÓNG BĂNG TẠI CỔNG G0 (PHASE P16)**
- **Phiên bản giao thức**: `G0_V4_PROTOCOL_VERSION = 2` (tương thích ngược các tên trường RPC cốt lõi của v3)
- **Phạm vi áp dụng**: Toàn bộ giao tiếp giữa Main Thread (`index.js`, `rehydration-guard.js`, `unified-chat-observer.js`, `dom-virtual-scroller.js`, `iframe-asset-hoister.js`, `iframe-pool-manager.js`), Dedicated Web Worker (`vault-worker.js`), Crate Rust WASM `simd128` (`crates/st-wasm-core`), và Server Plugin Read-Only tùy chọn (`server-plugin/index.js` + `crates/st-server-addon`).
- **Đối chiếu quyết định**: Tuân thủ tuyệt đối `DECISIONS.md` (`D29–D36`), `docs/V4_ZERO_TRADEOFF_SPEC.md`, và `docs/COMPAT_MATRIX.md`.

---

## 1. Bất Biến Kiến Trúc & Hằng Số Giao Thức (`G0 v4 Constants`)

```javascript
export const G0_V4_PROTOCOL_VERSION = 2;

// Trụ cột Zero-ROM & In-Memory LZ4 Ring Arena
export const ZERO_ROM_DEFAULT_STORAGE = 'memory';
export const DEFAULT_CODEC_PREFERENCE = 'lz4';
export const WORKER_ARENA_MAX_BYTES = 32 * 1024 * 1024;    // Hard cap <= 32 MiB trong Worker
export const ROM_BYTES_USED_DEFAULT = 0;                   // 0 B ghi xuống OPFS/IndexedDB mặc định

// Giới hạn WASM Linear Memory & Arena tĩnh (P17 +simd128)
export const WASM_IN_BUF_BYTES = 1024 * 1024;              // 1 MiB static input buffer
export const WASM_OUT_BUF_BYTES = 1024 * 1024;             // 1 MiB static output buffer
export const WASM_BLOB_BUF_BYTES = 512 * 1024;             // 512 KiB framing slice
export const WASM_MAX_LINEAR_BYTES = 8 * 1024 * 1024;      // Hard cap <= 8 MiB cho Scrubber/Rewriter

// Giới hạn Main-Thread V8 Heap Cache
export const REHYDRATION_MAX_CACHE_BYTES = 8 * 1024 * 1024; // <= 8 MiB cho RehydrationGuard.characterCache

// Codec IDs trong .stv3 / Ring Arena framing
export const CODEC_RAW_UTF8 = 0;
export const CODEC_ZSTD = 1; // Legacy / opt-in compatibility only
export const CODEC_LZ4 = 2;  // Mặc định v4 (> 2 GB/s decompression)

// Bộ Sentinel bảo toàn dữ liệu Fail-Closed
export const STRIPPED_SENTINEL = '__ST_RUST_STRIPPED__';
export const STRIPPED_FLAG_KEY = '__st_rust_stripped';
export const VAULT_REF_KEY = '__st_rust_vault_ref';
```

### Năm Bất Biến Bắt Buộc
1. **Zero-ROM Mặc Định (`romBytesUsed === 0`)**: Khi `storagePreference` không được chỉ định hoặc bằng `'memory'`, `vault-worker.js` **TUYỆT ĐỐI KHÔNG** gọi `navigator.storage.getDirectory()`, `FileSystemSyncAccessHandle`, hay `indexedDB.open()`. Mọi mode `'opfs'`, `'idb'`, `'auto'` chỉ là tùy chọn tương thích thủ công (opt-in).
2. **Single WASM Instance Invariant**: Chỉ Dedicated Worker (`vault-worker.js`) được phép nạp `st_wasm_core_bg.wasm`. Main Thread (`index.js`) **CẤM** gọi `initWasm()`, tiết kiệm `~7 MiB` Linear Memory trên luồng UI chính.
3. **Zero `SharedArrayBuffer`**: Mọi trao đổi bộ nhớ Main Thread $\leftrightarrow$ Worker chỉ dùng `ArrayBuffer` chuẩn kèm `Transferable` (`postMessage(msg, [buf])`) để chạy 100% không cần HTTP header COOP/COEP.
4. **Zero Core Modification**: Cấm sửa mã nguồn gốc `D:\ST\SillyTavern`. Toàn bộ thao tác ghi/sửa/xóa đi qua API chuẩn của SillyTavern để bảo toàn `backups.chat.checkIntegrity`.
5. **Fail-Closed SHA-256 Invariant**: Mọi `__st_rust_*` và `STRIPPED_SENTINEL` phải được khôi phục nguyên bản hoặc chặn abort giao dịch trước khi chạm `/api/characters/edit` hoặc `/api/chats/save`.

---

## 2. Hợp Đồng Worker In-Memory LZ4 Ring Arena RPC & Rust ABI (`P16–P17`)

### 2.1. Phong bì thông điệp (`RPC Envelope`)

```ts
export type StorageBackendMode = 'memory' | 'opfs-sync' | 'idb';
export type StoragePreference = 'memory' | 'auto' | 'opfs' | 'idb';
export type CodecPreference = 'lz4' | 'zstd';

export type WorkerRpcErrorCode =
  | 'ERR_WASM_INIT'
  | 'ERR_NOT_INITIALIZED'
  | 'ERR_INVALID_STREAM'
  | 'ERR_INVALID_PAYLOAD'
  | 'ERR_CHECKSUM_MISMATCH'
  | 'ERR_MEMORY_LIMIT_EXCEEDED'
  | 'ERR_RPC_TIMEOUT'
  | 'ERR_WORKER_CRASH'
  | 'ERR_UNKNOWN_RPC';

export interface WorkerRpcRequest<T = unknown> {
  id: number;
  type: WorkerRpcType;
  payload: T;
}

export interface WorkerRpcResponse<T = unknown> {
  id: number;
  ok: boolean;
  type: string; // `${type}_RESULT` | `${type}_ERROR`
  payload?: T;
  error?: {
    code: WorkerRpcErrorCode | string;
    message: string;
  };
}
```

### 2.2. Bảng Lệnh RPC Chính Thức (`Main Thread <-> vault-worker.js`)

| Command Type | Request Payload | Response Payload | Transferables |
| :--- | :--- | :--- | :--- |
| `INIT_WASM` | `{ wasmUrl: string, storagePreference?: StoragePreference, codecPreference?: CodecPreference, arenaMaxBytes?: number, opfsMaxCompressedBytes?: number }` | `{ coreVersion: string, storageBackend: StorageBackendMode, zeroRomMode: boolean, romBytesUsed: number, arenaMaxBytes: number, opfsMaxCompressedBytes: number, memoryFallbackCapped: boolean, codecPreference: CodecPreference, linearMemoryBytes: number, hasSharedArrayBuffer: false, opfsSupported: boolean }` | None |
| `STREAM_BEGIN` | `{ streamId: string, mode: 'CHAR_LIST' \| 'CHAT_LOAD', scrubFlags?: number, coldThresholdBytes?: number, keepLastMessages?: number, expectedTotalMessages?: number, chatKey?: string, avatar?: string, isFullGallery?: boolean, dedupCharSubtrees?: boolean, hydrateLine0Keys?: string[], hydrateLine0MaxBytes?: number, hydrateTailAllRefs?: boolean }` | `{ streamId: string, started: true }` | None |
| `STREAM_CHUNK` | `{ streamId: string, chunk: ArrayBuffer, chunkIndex: number }` | `{ streamId: string, scrubbedChunk: ArrayBuffer, blobCount: number, deltaStrippedBytes: number }` | `chunk` (in), `scrubbedChunk` (out) |
| `STREAM_END` | `{ streamId: string }` | `{ streamId: string, tailChunk: ArrayBuffer, stats: WorkerStreamEndStats }` | `tailChunk` (out) |
| `HYDRATE_CHARACTER` | `{ avatar: string, includeFields?: string[] }` | `{ avatar: string, found: boolean, jsonData: string \| null, fields: Record<string, unknown> }` | None |
| `HYDRATE_CHAT_FOR_SAVE` | `{ chatPayload: ArrayBuffer \| string, chatKey?: string }` | `{ chatPayload: ArrayBuffer, hydratedCount: number, missingRefs: string[], cacheHits: number, hasUnresolvedSentinel: boolean, rawSpliced: boolean }` | `chatPayload` (in/out) |
| `HYDRATE_LINE0` | `{ chatKey: string }` | `{ chatKey: string, found: boolean, line0Data: ArrayBuffer }` | `line0Data` (out) |
| `HYDRATE_MESSAGES` | `{ chatKey?: string, refs: string[] }` | `{ entries: Array<{ ref: string, data: ArrayBuffer }> }` | `entries[*].data` (out) |
| `EVICT_CHAT` | `{ chatKey: string }` | `{ evicted: boolean, freedBytes: number, compactedFiles: number }` | None |
| `INVALIDATE_CHARACTER` | `{ avatar?: string, avatars?: string[], clearAll?: boolean }` | `{ invalidated: number }` | None |
| `SET_CODEC` | `{ codecPreference: CodecPreference }` | `{ codecPreference: CodecPreference, codecId: number }` | None |
| `COMPACT_PACK` | `{ force?: boolean }` | `{ compactedFiles: number, reclaimedBytes: number }` | None |
| `REWRITE_SRCDOC` *(P17/P20)* | `{ htmlBytes: ArrayBuffer, minStyleBytes?: number, minDataUriBytes?: number }` | `{ rewrittenHtmlBytes: ArrayBuffer, styles: Array<{ hash: string, cssBytes: ArrayBuffer }>, hasTailwindCdn: boolean, dataUriCount: number }` | `htmlBytes` (in), `rewrittenHtmlBytes` + `cssBytes` (out) |
| `GET_STATS` | `{}` | `{ initialized: boolean, storageBackend: StorageBackendMode, zeroRomMode: boolean, romBytesUsed: number, arenaMaxBytes: number, codecPreference: CodecPreference, opfsMaxCompressedBytes: number, memoryFallbackCapped: boolean, fastBootLz4Pending: number, opfsSupported: boolean, hasSharedArrayBuffer: false, linearMemoryBytes: number, blobsStored: number, charEntries: number, chatEntries: number, uniqueVarBlobs: number, dedupHits: number, dedupSavedBytes: number, totalRawBytes: number, totalCompressedBytes: number, compressionRatio: number, lruEvictions: number, packCompactions: number, manifestSkippedSaves: number }` | None |
| `SHUTDOWN` | `{}` | `{ ok: true }` | None |

### 2.3. Quy Tắc Thu Hồi Vòng (Ring Arena Eviction `<= 32 MiB`)
1. Khi `storageBackend === 'memory'`, trần cứng `arenaMaxBytes = Math.min(requestedCap || 32 MiB, 32 MiB)` và `romBytesUsed === 0` bất biến.
2. Khi `totalCompressedBytes > arenaMaxBytes`:
   - **Ưu tiên 1**: Thu hồi các chat cũ không phải `protectedChatKey` theo LRU (`manifest.lru.chats`).
   - **Ưu tiên 2**: Thu hồi các character không phải `protectedCharSet` theo LRU (`manifest.lru.chars`).
   - **Ưu tiên 3 (Ring-Wrap trong khi stream `CHAR_LIST`)**: Nếu vẫn vượt trần trong chế độ `memory`, thu hồi vòng các character cũ nhất (trừ card đang stream hiện tại `keepAvatar`), giải phóng ngay slab nén tương ứng. Việc thu hồi character khỏi Ring Arena luôn an toàn 100% vì `RehydrationGuard` tự động khôi phục từ `/api/characters/get` khi cần Edit/Unshallow.
   - **Bảo vệ Chat Đang Mở**: Các blob thuộc `protectedChatKey` (chat đang active) được giữ lại ưu tiên tối đa để `POST /api/chats/save` luôn có đủ dữ liệu đạt `100%` SHA-256.

### 2.4. Hợp Đồng Rust WASM `simd128` ABI (Đóng Băng Cho P17)
- **Target**: `wasm32-unknown-unknown` với `.cargo/config.toml` bật `rustflags = ["-C", "target-feature=+simd128"]`.
- **Module giữ lại & nâng cấp**: `arena.rs`, `constants.rs`, `streaming_scrubber.rs` (`<= 8 MiB` Linear Memory).
- **Module mới ở P17**:
  - `in_ram_vault.rs`: `ring_arena_init(cap_bytes)`, `ring_arena_put(hash64, raw_ptr, raw_len)`, `ring_arena_get(hash64)`, `ring_arena_evict_hash(hash64)`, `ring_arena_stats()`.
  - `simd_html_rewriter.rs`: Single-pass SIMD scanner trích xuất `<style>`, phát hiện Tailwind Play CDN, và chuẩn hóa/tách `data:` Base64 URI từ `srcdoc` HUD.
- **Module V2 dead-code gỡ bỏ ở P17**: `aho_worldbook_scanner.rs`, `simd_tokenizer.rs`, `lz4_chat_vault.rs`.

---

## 3. Hợp Đồng Dual-Gear Auto-Detect & Read-Only Native Endpoints (`st-server-addon` v4, `P18`)

### 3.1. Bất Biến Read-Only & Bảo Mật
- `st_server_addon.node` ở **Gear 2** chỉ thực hiện thao tác **ĐỌC Read-Only (`mmap` + `rayon`)**.
- **Cấm tuyệt đối** ghi/sửa/xóa file `.png` hay `.jsonl` từ plugin server; mọi thao tác ghi đi qua route chuẩn của SillyTavern (`/api/characters/edit`, `/api/chats/save`, `/api/characters/delete`, `/api/chats/delete`) để bảo toàn `backups.chat.checkIntegrity` (`config.yaml:92-96`).
- Mọi đường dẫn đầu vào phải qua `assertSafePath` (CWE-22) + `isPathUnderParent(req.user.directories.*, resolvedPath)` dựa trên thư mục người dùng hợp lệ của request SillyTavern.

### 3.2. Đặc Tả Các Endpoint Chính Thức

#### A. `GET /api/plugins/st-rust-accelerator/status`
- **Response `200 OK`**:
```json
{
  "status": "ok",
  "protocolVersion": 2,
  "gear": 2,
  "rust_ready": true,
  "version": "4.0.0",
  "uptime": 123.45,
  "readOnlyFastEndpoints": true,
  "capabilities": {
    "charactersAllFast": true,
    "chatTailFast": true
  }
}
```
- **Quy tắc Fallback Gear 1**: Client thăm dò nhẹ `status` với timeout `<= 800 ms`. Nếu gặp non-200, timeout, hoặc `rust_ready !== true` $\rightarrow$ tự động chạy **Gear 1** (Pure Client WASM SIMD Scrubber, `0 B` ROM), không chặn luồng khởi động quá `800 ms`.

#### B. `POST /api/plugins/st-rust-accelerator/characters-all-fast`
- **Mục đích**: Thay thế luồng đọc toàn bộ `characters/*.png` của `/api/characters/all` ở Gear 2 bằng Rust `rayon` + `mmap` bỏ qua `IDAT`, trả về danh sách `shallow: true` khớp 100% schema `toShallow` của SillyTavern (`D:\ST\SillyTavern\src\endpoints\characters.js:370-395`) để `unshallowCharacter` (`public/script.js:7548`) tự động nạp chi tiết qua `/api/characters/get` khi người dùng mở/sửa card.
- **Request Body**: `{}` (server đọc trực tiếp từ `req.user.directories.characters` và `req.user.directories.chats`).
- **Response `200 OK`**: `Array<ShallowCharacter>` trong đó mỗi phần tử tuân thủ đúng trường:
```json
{
  "shallow": true,
  "name": "string",
  "avatar": "file.png",
  "chat": "string",
  "fav": false,
  "date_added": 0,
  "create_date": "ISO-8601",
  "date_last_chat": 0,
  "chat_size": 0,
  "data_size": 0,
  "tags": [],
  "data": {
    "name": "string",
    "character_version": "string",
    "creator": "string",
    "creator_notes": "string",
    "tags": [],
    "extensions": {
      "fav": false,
      "world": "string"
    }
  }
}
```

#### C. `POST /api/plugins/st-rust-accelerator/chat-tail-fast`
- **Mục đích**: Đọc nhanh `Line 0` (lọc siêu blob `> maxLine0FieldBytes`) + `K` tin nhắn cuối của `.jsonl` bằng `mmap` ở chế độ Read-Only.
- **Request Body**:
```json
{
  "avatar_url": "Character.png",
  "file_name": "chat_name_without_ext",
  "keepLastMessages": 15,
  "maxLine0FieldBytes": 4194304
}
```
- **Response `200 OK`**:
```json
{
  "mode": "chat-tail-fast",
  "totalLines": 120,
  "line0": { "user_name": "...", "character_name": "...", "chat_metadata": {} },
  "tailStartIndex": 105,
  "messages": [],
  "coldRefs": { "line0StrippedKeys": ["multiverse_hypervisor"], "coldMessageCount": 104 }
}
```
- **Fallback an toàn**: Nếu server trả `404`/`503` hoặc chat đang có format bất thường $\rightarrow$ tự động lùi về `/api/chats/get` gốc qua Worker WASM Scrubber.

---

## 4. Hợp Đồng `UnifiedChatObserver` & 120Hz Main-Thread Frame Guard (`P19`)

### 4.1. `UnifiedChatObserver` (`unified-chat-observer.js`)
- Thay thế toàn bộ 5–6 `MutationObserver` chồng chéo trên `#chat`/`document.body` (bao gồm việc **khai tử hoàn toàn `iframe-lazy-mounter.js`**).
- **Cấu hình observer duy nhất trên `#chat`**:
  `{ childList: true, subtree: true, characterData: false, attributes: false }`.
- **Bộ lọc sớm Stream Chữ (Early Text-Stream Filter)**:
  - Bỏ qua ngay mọi mutation chỉ có `addedNodes` / `removedNodes` là `Text` (`nodeType === 3`) hoặc các phần tử inline markdown thuần (`P`, `SPAN`, `STRONG`, `EM`, `CODE`, `BR`, `LI`) không chứa `.mes` và không chứa `IFRAME`.
  - Chỉ phát sự kiện tới subscriber khi phát hiện:
    1. `.mes` được thêm hoặc xóa trực tiếp khỏi `#chat` (`addedMessages`, `removedMessages`), hoặc
    2. `<iframe>` (hoặc subtree chứa `<iframe>`) được gắn/gỡ (`addedIframes`, `removedIframes`), hoặc
    3. `#chat` bị `clearChat()` xóa trắng (`chatCleared: true`).

```ts
export interface UnifiedChatMutationBatch {
  chatCleared: boolean;
  addedMessages: HTMLElement[];
  removedMessages: HTMLElement[];
  addedIframes: HTMLIFrameElement[];
  removedIframes: HTMLIFrameElement[];
  skippedTextStreamMutations: number;
}

export interface UnifiedChatObserverAPI {
  start(chatContainer: HTMLElement): void;
  stop(): void;
  subscribe(
    subscriberId: string,
    onBatch: (batch: UnifiedChatMutationBatch) => void
  ): () => void;
  getStats(): {
    active: boolean;
    subscriberCount: number;
    dispatchedBatches: number;
    skippedTextStreamMutations: number;
    callbackTotalMs: number;
  };
}
```

### 4.2. Ràng Buộc Bảo Toàn 120Hz Frame Guard
1. **`CanvasThrottler` Invariant**: Cấm tuyệt đối ghi đè hoặc bọc `window.requestAnimationFrame` / `window.cancelAnimationFrame` của trang chính SillyTavern. Chỉ điều tiết `iframe.contentWindow.requestAnimationFrame` bên trong từng HUD `<iframe>` theo trạng thái hiển thị của iframe đó.
2. **`VirtualScroller` Non-Reflow Invariant**: Thay thế vòng đo đồng bộ `getBoundingClientRect().height` trong `measureElements()` bằng `ResizeObserver` bất đồng bộ kết hợp Scroll Anchoring (`scrollTop` delta compensation).
3. **Zero `ProxyVariableGuard` Hot Path**: Không bọc `chat[i].variables` bằng `Proxy` đệ quy trên luồng đọc thông thường (`1x` tốc độ đọc V8 gốc).

---

## 5. State Machine `DoubleBufferedAutoWake` Cho HUD Pool (`P20`)

### 5.1. Cấu Hình & Xóa Bỏ Huy Hiệu `Ngủ đông`

```ts
export interface DoubleBufferedPoolConfig {
  maxActiveSlots: number;     // Mặc định: 4 (clamp 2..8)
  dwellMs: number;            // Mặc định: 150 ms khi người chơi dừng cuộn
  wakeTriggers: Array<'viewport-dwell' | 'pointerenter' | 'touchstart' | 'focusin'>;
  showHibernationBadge: false; // Tuyệt đối cấm render .st-rehydrate-pill
  swapTimeoutMs: number;      // Trần an toàn chờ iframe frame đầu tiên (VD: 1500 ms)
}
```

### 5.2. Biểu Đồ Chuyển Trạng Thái (`stateDiagram-v2`)

```mermaid
stateDiagram-v2
    [*] --> LIVE_ACTIVE: "Mount iframe in Pool (slots <= maxActiveSlots)"
    LIVE_ACTIVE --> DEHYDRATING: "Slot evicted by distance-LRU"
    DEHYDRATING --> COLD_SHADOW: "Capture static HTML/CSS/Canvas + uiState, release iframe about:blank"
    COLD_SHADOW --> WAKING_STAGING: "viewport-dwell >= 150ms OR pointerenter/touchstart/focusin"
    WAKING_STAGING --> SWAPPING_COMMIT: "Hidden iframe load + first rAF complete"
    WAKING_STAGING --> COLD_SHADOW: "Viewport left / abort before frame ready (teardown hidden iframe)"
    SWAPPING_COMMIT --> LIVE_ACTIVE: "Reveal new iframe (opacity 1) & remove Shadow host (0 ms flash)"
```

### 5.3. Hợp Đồng Chuyển Pha Không Chớp Trắng (`0 ms` White Flash & `0` Leak)
1. **Dựng Ngầm (Staging)**: Tạo `<iframe>` mới gắn vào container ở trạng thái `opacity: 0; pointer-events: none; position: absolute; inset: 0;` nằm đè chính xác lên Shadow DOM snapshot đang hiển thị nguyên vẹn bên dưới.
2. **Cam Kết Hoán Đổi (Double-Buffered Swap)**: Chờ `iframe` mới kích hoạt `load` + 1 chu kỳ `requestAnimationFrame` + phục hồi `uiState`, sau đó mới chuyển `opacity: 1; pointer-events: auto;` và gỡ Shadow DOM host cũ trong cùng frame.
3. **Hủy An Toàn (Abort Cleanup)**: Nếu người dùng cuộn vọt qua hoặc chat đổi trước khi staging hoàn tất, hủy timer dwell/staging, gán `src = 'about:blank'` và gỡ bỏ staging `<iframe>` ngay để đảm bảo `0` rò rỉ `Documents`/`Frames`.

---

## 6. Hợp Đồng Chuyển Tiếp Worldbook & Single-Chat Heap (`P21`)

1. **Hook `WORLDINFO_ENTRIES_LOADED`**: Đăng ký `makeFirst` tương ứng `world-info.js:4492` trên bản sao mảng `{ globalLore, characterLore, chatLore, personaLore }` dùng một lần cho lượt quét.
2. **Bảo Toàn Ngữ Nghĩa 1:1**: Chỉ đặt `entry.disable = true` trên bản sao của các entry chắc chắn không thể kích hoạt sau khi tính bao đóng đệ quy Aho-Corasick; giữ nguyên 100% mọi entry có `constant === true`, `vectorized === true`, `timedEffects` (sticky/cooldown/delay), hoặc `probability < 100`.
3. **Single-Active-Chat Heap Discipline**: Khi `CHAT_CHANGED` sang `chatKey` mới, thu hồi ngay `warmReadCache`, `hotBlobCache`, snapshots và giải phóng tham chiếu `chat[]` cũ khỏi Worker/Main Thread.
