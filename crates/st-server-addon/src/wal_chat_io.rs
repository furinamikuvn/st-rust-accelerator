use memchr::memchr_iter;
use memmap2::Mmap;
#[cfg(not(test))]
use napi::bindgen_prelude::*;
#[cfg(not(test))]
use napi_derive::napi;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::fs::File;
use std::io::{BufRead, BufReader};
use std::path::Path;
use std::time::Instant;

const DEFAULT_KEEP_LAST_MESSAGES: usize = 15;
const DEFAULT_MAX_LINE0_FIELD_BYTES: usize = 4 * 1024 * 1024;

#[derive(Serialize, Deserialize, Debug, Clone)]
#[cfg_attr(not(test), napi(object))]
pub struct ChatTailFastResult {
    pub json_payload: String,
    pub total_lines: u32,
    pub tail_start_index: u32,
    pub cold_message_count: u32,
    pub stripped_line0_keys: Vec<String>,
    pub duration_ms: f64,
}

fn trim_ascii_whitespace_and_bom(mut slice: &[u8]) -> &[u8] {
    if slice.starts_with(&[0xEF, 0xBB, 0xBF]) {
        slice = &slice[3..];
    }
    while let Some((&first, rest)) = slice.split_first() {
        if first.is_ascii_whitespace() {
            slice = rest;
        } else {
            break;
        }
    }
    while let Some((&last, rest)) = slice.split_last() {
        if last.is_ascii_whitespace() {
            slice = rest;
        } else {
            break;
        }
    }
    slice
}

/// Đọc toàn bộ các dòng của file chat `.jsonl` ở chế độ Read-Only.
pub fn read_chat_lines_impl(file_path: &str) -> std::result::Result<Vec<String>, String> {
    let path = Path::new(file_path);
    let file = File::open(path)
        .map_err(|e| format!("Không thể mở file chat [{}]: {}", file_path, e))?;

    let reader = BufReader::with_capacity(1024 * 1024, file);
    let mut lines = Vec::new();

    for line_result in reader.lines() {
        let line = line_result.map_err(|e| format!("Lỗi đọc dòng JSONL: {}", e))?;
        let trimmed = line.trim();
        if !trimmed.is_empty() {
            lines.push(trimmed.to_string());
        }
    }

    Ok(lines)
}

#[cfg(not(test))]
#[napi]
pub fn read_chat_lines(file_path: String) -> Result<Vec<String>> {
    read_chat_lines_impl(&file_path).map_err(Error::from_reason)
}

/// Đọc nhanh Line 0 (lọc siêu blob > max_line0_field_bytes) + K tin nhắn cuối của `.jsonl` bằng `mmap` (100% Read-Only).
pub fn read_chat_tail_fast_impl(
    file_path: &str,
    keep_last_messages: Option<u32>,
    max_line0_field_bytes: Option<u32>,
) -> std::result::Result<ChatTailFastResult, String> {
    let start_time = Instant::now();
    let keep_k = keep_last_messages
        .map(|v| v as usize)
        .unwrap_or(DEFAULT_KEEP_LAST_MESSAGES)
        .max(1);
    let max_field_bytes = max_line0_field_bytes
        .map(|v| v as usize)
        .unwrap_or(DEFAULT_MAX_LINE0_FIELD_BYTES)
        .max(1024);

    let path = Path::new(file_path);
    let file = File::open(path)
        .map_err(|e| format!("Cannot open chat file [{}]: {}", file_path, e))?;
    let file_len = file
        .metadata()
        .map_err(|e| format!("Cannot read chat metadata [{}]: {}", file_path, e))?
        .len();

    if file_len == 0 {
        let payload = json!({
            "mode": "chat-tail-fast",
            "totalLines": 0,
            "line0": Value::Null,
            "tailStartIndex": 0,
            "messages": [],
            "coldRefs": {
                "line0StrippedKeys": [],
                "coldMessageCount": 0
            }
        });
        return Ok(ChatTailFastResult {
            json_payload: serde_json::to_string(&payload)
                .map_err(|e| format!("Serialize error: {}", e))?,
            total_lines: 0,
            tail_start_index: 0,
            cold_message_count: 0,
            stripped_line0_keys: Vec::new(),
            duration_ms: start_time.elapsed().as_secs_f64() * 1000.0,
        });
    }

    let mmap = unsafe {
        Mmap::map(&file).map_err(|e| format!("Mmap error for [{}]: {}", file_path, e))?
    };

    let bytes = &mmap[..];
    let mut line_slices: Vec<&[u8]> = Vec::new();
    let mut start = 0usize;
    for nl_pos in memchr_iter(b'\n', bytes) {
        let line = trim_ascii_whitespace_and_bom(&bytes[start..nl_pos]);
        if !line.is_empty() {
            line_slices.push(line);
        }
        start = nl_pos + 1;
    }
    if start < bytes.len() {
        let line = trim_ascii_whitespace_and_bom(&bytes[start..]);
        if !line.is_empty() {
            line_slices.push(line);
        }
    }

    let total_lines = line_slices.len();
    if total_lines == 0 {
        let payload = json!({
            "mode": "chat-tail-fast",
            "totalLines": 0,
            "line0": Value::Null,
            "tailStartIndex": 0,
            "messages": [],
            "coldRefs": {
                "line0StrippedKeys": [],
                "coldMessageCount": 0
            }
        });
        return Ok(ChatTailFastResult {
            json_payload: serde_json::to_string(&payload)
                .map_err(|e| format!("Serialize error: {}", e))?,
            total_lines: 0,
            tail_start_index: 0,
            cold_message_count: 0,
            stripped_line0_keys: Vec::new(),
            duration_ms: start_time.elapsed().as_secs_f64() * 1000.0,
        });
    }

    let mut line0: Value = serde_json::from_slice(line_slices[0])
        .map_err(|e| format!("Invalid Line 0 JSON in [{}]: {}", file_path, e))?;

    let mut stripped_line0_keys: Vec<String> = Vec::new();
    if let Some(meta_obj) = line0.get_mut("chat_metadata").and_then(|v| v.as_object_mut()) {
        let keys: Vec<String> = meta_obj.keys().cloned().collect();
        for key in keys {
            if let Some(val) = meta_obj.get(&key) {
                let encoded_len = serde_json::to_vec(val).map(|b| b.len()).unwrap_or(0);
                if encoded_len > max_field_bytes {
                    meta_obj.remove(&key);
                    stripped_line0_keys.push(key);
                }
            }
        }
        stripped_line0_keys.sort();
    }

    let msg_count = total_lines.saturating_sub(1);
    let kept_count = keep_k.min(msg_count);
    let tail_start_index = total_lines - kept_count;
    let cold_message_count = tail_start_index.saturating_sub(1);

    let mut messages: Vec<Value> = Vec::with_capacity(kept_count);
    for slice in &line_slices[tail_start_index..total_lines] {
        let msg: Value = serde_json::from_slice(slice)
            .map_err(|e| format!("Invalid message JSON line in [{}]: {}", file_path, e))?;
        messages.push(msg);
    }

    let payload = json!({
        "mode": "chat-tail-fast",
        "totalLines": total_lines,
        "line0": line0,
        "tailStartIndex": tail_start_index,
        "messages": messages,
        "coldRefs": {
            "line0StrippedKeys": stripped_line0_keys,
            "coldMessageCount": cold_message_count,
        }
    });

    let json_payload = serde_json::to_string(&payload)
        .map_err(|e| format!("Failed to serialize chat-tail-fast payload: {}", e))?;
    let duration_ms = start_time.elapsed().as_secs_f64() * 1000.0;

    Ok(ChatTailFastResult {
        json_payload,
        total_lines: total_lines as u32,
        tail_start_index: tail_start_index as u32,
        cold_message_count: cold_message_count as u32,
        stripped_line0_keys,
        duration_ms,
    })
}

#[cfg(not(test))]
#[napi]
pub fn read_chat_tail_fast(
    file_path: String,
    keep_last_messages: Option<u32>,
    max_line0_field_bytes: Option<u32>,
) -> Result<ChatTailFastResult> {
    read_chat_tail_fast_impl(&file_path, keep_last_messages, max_line0_field_bytes)
        .map_err(Error::from_reason)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use std::io::Write;
    use std::sync::atomic::{AtomicU64, Ordering};

    static CHAT_TEST_COUNTER: AtomicU64 = AtomicU64::new(0);

    #[test]
    fn test_read_chat_tail_fast_empty_and_large_line0_strip() {
        let id = CHAT_TEST_COUNTER.fetch_add(1, Ordering::SeqCst);
        let root = std::env::temp_dir().join(format!("st_p18_chat_test_{}_{}", std::process::id(), id));
        fs::create_dir_all(&root).unwrap();

        let empty_path = root.join("empty.jsonl");
        fs::write(&empty_path, b"").unwrap();
        let empty_res = read_chat_tail_fast_impl(empty_path.to_str().unwrap(), Some(15), None).unwrap();
        assert_eq!(empty_res.total_lines, 0);
        let empty_json: Value = serde_json::from_str(&empty_res.json_payload).unwrap();
        assert_eq!(empty_json["mode"], json!("chat-tail-fast"));
        assert_eq!(empty_json["messages"], json!([]));

        // 120 lines total: line 0 + 119 messages, with oversized multiverse_hypervisor
        let chat_path = root.join("heavy.jsonl");
        let big_mvh = "M".repeat(8192);
        let line0 = json!({
            "user_name": "Sensei",
            "character_name": "Tawa",
            "chat_metadata": {
                "integrity": "slug-1",
                "multiverse_hypervisor": { "blob": big_mvh }
            }
        });
        {
            let mut f = File::create(&chat_path).unwrap();
            writeln!(f, "{}", serde_json::to_string(&line0).unwrap()).unwrap();
            for i in 1..120 {
                let msg = json!({ "name": "Tawa", "mes": format!("msg {}", i) });
                writeln!(f, "{}", serde_json::to_string(&msg).unwrap()).unwrap();
            }
            f.flush().unwrap();
        }
        let orig_bytes = fs::read(&chat_path).unwrap();

        let res = read_chat_tail_fast_impl(chat_path.to_str().unwrap(), Some(15), Some(4096)).unwrap();
        assert_eq!(res.total_lines, 120);
        assert_eq!(res.tail_start_index, 105);
        assert_eq!(res.cold_message_count, 104);
        assert_eq!(res.stripped_line0_keys, vec!["multiverse_hypervisor".to_string()]);

        let parsed: Value = serde_json::from_str(&res.json_payload).unwrap();
        assert_eq!(parsed["mode"], json!("chat-tail-fast"));
        assert_eq!(parsed["line0"]["chat_metadata"]["integrity"], json!("slug-1"));
        assert!(parsed["line0"]["chat_metadata"].get("multiverse_hypervisor").is_none());
        assert_eq!(parsed["messages"].as_array().unwrap().len(), 15);
        assert_eq!(parsed["messages"][0]["mes"], json!("msg 105"));
        assert_eq!(parsed["messages"][14]["mes"], json!("msg 119"));
        assert_eq!(parsed["coldRefs"]["coldMessageCount"], json!(104));

        // Verify Read-Only invariant: file content untouched and no .meta.json created
        assert_eq!(fs::read(&chat_path).unwrap(), orig_bytes);
        assert!(!root.join("heavy.meta.json").exists());

        let _ = fs::remove_dir_all(&root);
    }
}
