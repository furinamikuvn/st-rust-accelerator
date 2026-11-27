use base64::engine::general_purpose::{STANDARD as BASE64_STANDARD, STANDARD_NO_PAD as BASE64_NO_PAD};
use base64::Engine;
use flate2::read::ZlibDecoder;
use memmap2::Mmap;
#[cfg(not(test))]
use napi::bindgen_prelude::*;
#[cfg(not(test))]
use napi_derive::napi;
use once_cell::sync::Lazy;
use rayon::prelude::*;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::fs::{self, File};
use std::io::Read;
use std::path::Path;
use std::sync::RwLock;
use std::time::{Instant, SystemTime, UNIX_EPOCH};

const PNG_SIGNATURE: [u8; 8] = [137, 80, 78, 71, 13, 10, 26, 10];

#[derive(Clone)]
struct CachedParsedCard {
    name: String,
    chat: Option<String>,
    fav: Value,
    create_date: Option<String>,
    data_size: usize,
    tags: Value,
    data: Value,
}

#[derive(Clone)]
struct CachedPngEntry {
    mtime_ms: u64,
    file_size: u64,
    parsed: CachedParsedCard,
}

static PNG_SHALLOW_CACHE: Lazy<RwLock<HashMap<String, CachedPngEntry>>> =
    Lazy::new(|| RwLock::new(HashMap::new()));

#[derive(Serialize, Deserialize)]
#[cfg_attr(not(test), napi(object))]
pub struct PngSummary {
    pub file_size: i64,
    pub idat_bytes: i64,
    pub metadata_bytes: i64,
    pub other_bytes: i64,
    pub found_chara: bool,
    pub found_ccv3: bool,
    pub card_name: String,
    pub parse_duration_ms: f64,
}

#[derive(Serialize, Deserialize)]
#[cfg_attr(not(test), napi(object))]
pub struct ExtractedCardResult {
    pub success: bool,
    pub format: String, // "ccv3", "chara", "json"
    pub name: String,
    pub description: String,
    pub raw_json_data_bytes: i64,
    pub stripped_json_data: bool,
    pub data_json: String,
    pub duration_ms: f64,
}

#[derive(Serialize, Deserialize, Debug, Clone)]
#[cfg_attr(not(test), napi(object))]
pub struct ShallowBatchResult {
    pub json_payload: String,
    pub count: u32,
    pub cache_hits: u32,
    pub cache_misses: u32,
    pub skipped: u32,
    pub duration_ms: f64,
}

fn system_time_to_ms(t: SystemTime) -> u64 {
    t.duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

fn utc_ymdhms_from_epoch_secs(total_secs: i64) -> (i64, u64, u64, i64, i64, i64) {
    let days = total_secs.div_euclid(86400);
    let secs_of_day = total_secs.rem_euclid(86400);
    let hour = secs_of_day / 3600;
    let minute = (secs_of_day % 3600) / 60;
    let second = secs_of_day % 60;

    // Howard Hinnant civil-from-days algorithm
    let z = days + 719468;
    let era = if z >= 0 { z } else { z - 146096 } / 146097;
    let doe = (z - era * 146097) as u64;
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146096) / 365;
    let y = (yoe as i64) + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = y + if m <= 2 { 1 } else { 0 };
    (year, m, d, hour, minute, second)
}

fn format_iso8601_utc(epoch_ms: u64) -> String {
    let total_secs = (epoch_ms / 1000) as i64;
    let millis = epoch_ms % 1000;
    let (year, m, d, hour, minute, second) = utc_ymdhms_from_epoch_secs(total_secs);

    format!(
        "{:04}-{:02}-{:02}T{:02}:{:02}:{:02}.{:03}Z",
        year, m, d, hour, minute, second, millis
    )
}

#[cfg(windows)]
fn local_tm_from_epoch_secs(secs: i64) -> Option<(i32, i32, i32, i32, i32, i32)> {
    #[repr(C)]
    struct Tm {
        tm_sec: i32,
        tm_min: i32,
        tm_hour: i32,
        tm_mday: i32,
        tm_mon: i32,
        tm_year: i32,
        tm_wday: i32,
        tm_yday: i32,
        tm_isdst: i32,
    }
    extern "C" {
        fn _localtime64_s(tm: *mut Tm, time: *const i64) -> i32;
    }
    let mut tm = Tm {
        tm_sec: 0,
        tm_min: 0,
        tm_hour: 0,
        tm_mday: 0,
        tm_mon: 0,
        tm_year: 0,
        tm_wday: 0,
        tm_yday: 0,
        tm_isdst: 0,
    };
    let rc = unsafe { _localtime64_s(&mut tm as *mut Tm, &secs as *const i64) };
    if rc == 0 {
        Some((
            tm.tm_year + 1900,
            tm.tm_mon + 1,
            tm.tm_mday,
            tm.tm_hour,
            tm.tm_min,
            tm.tm_sec,
        ))
    } else {
        None
    }
}

#[cfg(unix)]
fn local_tm_from_epoch_secs(secs: i64) -> Option<(i32, i32, i32, i32, i32, i32)> {
    use std::ffi::{c_char, c_int, c_long};
    #[repr(C)]
    struct Tm {
        tm_sec: c_int,
        tm_min: c_int,
        tm_hour: c_int,
        tm_mday: c_int,
        tm_mon: c_int,
        tm_year: c_int,
        tm_wday: c_int,
        tm_yday: c_int,
        tm_isdst: c_int,
        tm_gmtoff: c_long,
        tm_zone: *const c_char,
    }
    extern "C" {
        fn localtime_r(timep: *const c_long, result: *mut Tm) -> *mut Tm;
    }
    let time_val = c_long::try_from(secs).ok()?;
    let mut tm = Tm {
        tm_sec: 0,
        tm_min: 0,
        tm_hour: 0,
        tm_mday: 0,
        tm_mon: 0,
        tm_year: 0,
        tm_wday: 0,
        tm_yday: 0,
        tm_isdst: 0,
        tm_gmtoff: 0,
        tm_zone: std::ptr::null(),
    };
    let ptr = unsafe { localtime_r(&time_val as *const c_long, &mut tm as *mut Tm) };
    if !ptr.is_null() {
        Some((
            tm.tm_year + 1900,
            tm.tm_mon + 1,
            tm.tm_mday,
            tm.tm_hour,
            tm.tm_min,
            tm.tm_sec,
        ))
    } else {
        None
    }
}

#[cfg(not(any(windows, unix)))]
fn local_tm_from_epoch_secs(_secs: i64) -> Option<(i32, i32, i32, i32, i32, i32)> {
    None
}

fn format_humanized_datetime_local(epoch_ms: u64) -> String {
    let total_secs = (epoch_ms / 1000) as i64;
    let millis = epoch_ms % 1000;
    if let Some((year, month, day, hour, minute, second)) = local_tm_from_epoch_secs(total_secs) {
        format!(
            "{:04}-{:02}-{:02}@{:02}h{:02}m{:02}s{:03}ms",
            year, month, day, hour, minute, second, millis
        )
    } else {
        let (year, month, day, hour, minute, second) = utc_ymdhms_from_epoch_secs(total_secs);
        format!(
            "{:04}-{:02}-{:02}@{:02}h{:02}m{:02}s{:03}ms",
            year, month, day, hour, minute, second, millis
        )
    }
}

fn js_string_utf16_len(val: &Value) -> usize {
    match val {
        Value::Null => 4, // "null"
        Value::Bool(true) => 4,
        Value::Bool(false) => 5,
        Value::Number(n) => n.to_string().encode_utf16().count(),
        Value::String(s) => s.encode_utf16().count(),
        Value::Array(arr) => {
            if arr.is_empty() {
                0
            } else {
                let mut total = arr.len() - 1; // commas
                for item in arr {
                    total += match item {
                        Value::Null => 0, // String([null]) => ""
                        _ => js_string_utf16_len(item),
                    };
                }
                total
            }
        }
        Value::Object(_) => 15, // "[object Object]"
    }
}

fn calculate_data_size(data: &Value) -> usize {
    match data {
        Value::Object(map) => map.values().map(js_string_utf16_len).sum(),
        _ => 0,
    }
}

fn decode_png_card_json_bytes(file_path: &Path) -> std::result::Result<(String, Vec<u8>), String> {
    let file = File::open(file_path)
        .map_err(|e| format!("Cannot open PNG [{}]: {}", file_path.display(), e))?;
    let len = file.metadata().map(|m| m.len()).unwrap_or(0);
    if len < 8 {
        return Err("PNG file too small or empty".to_string());
    }

    let mmap = unsafe {
        Mmap::map(&file).map_err(|e| format!("Mmap error for [{}]: {}", file_path.display(), e))?
    };

    if mmap.len() < 8 || &mmap[0..8] != PNG_SIGNATURE {
        return Err("Invalid PNG signature".to_string());
    }

    let mut cursor = 8usize;
    let file_len = mmap.len();
    let mut target_format = String::new();
    let mut raw_bytes_slice: Option<&[u8]> = None;
    let mut decompressed_storage: Option<Vec<u8>> = None;

    while cursor + 8 <= file_len {
        let length = u32::from_be_bytes([
            mmap[cursor],
            mmap[cursor + 1],
            mmap[cursor + 2],
            mmap[cursor + 3],
        ]) as usize;

        let chunk_type = &mmap[cursor + 4..cursor + 8];
        cursor += 8;

        if cursor + length > file_len {
            break;
        }

        let chunk_data = &mmap[cursor..cursor + length];
        cursor += length;
        if cursor + 4 <= file_len {
            cursor += 4; // skip 4-byte CRC
        } else {
            break;
        }

        if chunk_type == b"IDAT" {
            continue;
        } else if chunk_type == b"tEXt" {
            if let Some(null_idx) = chunk_data.iter().position(|&b| b == 0) {
                let keyword = std::str::from_utf8(&chunk_data[..null_idx]).unwrap_or_default();
                if keyword.eq_ignore_ascii_case("ccv3") {
                    target_format = "ccv3".to_string();
                    raw_bytes_slice = Some(&chunk_data[null_idx + 1..]);
                    decompressed_storage = None;
                    break;
                } else if keyword.eq_ignore_ascii_case("chara") && raw_bytes_slice.is_none() && decompressed_storage.is_none() {
                    target_format = "chara".to_string();
                    raw_bytes_slice = Some(&chunk_data[null_idx + 1..]);
                }
            }
        } else if chunk_type == b"zTXt" {
            if let Some(null_idx) = chunk_data.iter().position(|&b| b == 0) {
                let keyword = std::str::from_utf8(&chunk_data[..null_idx]).unwrap_or_default();
                let is_ccv3 = keyword.eq_ignore_ascii_case("ccv3");
                let is_chara = keyword.eq_ignore_ascii_case("chara");
                if (is_ccv3 || (is_chara && raw_bytes_slice.is_none() && decompressed_storage.is_none()))
                    && chunk_data.len() > null_idx + 2
                {
                    let compressed = &chunk_data[null_idx + 2..];
                    let mut decoder = ZlibDecoder::new(compressed);
                    let mut decompressed = Vec::new();
                    if decoder.read_to_end(&mut decompressed).is_ok() {
                        target_format = if is_ccv3 { "ccv3" } else { "chara" }.to_string();
                        decompressed_storage = Some(decompressed);
                        raw_bytes_slice = None;
                        if is_ccv3 {
                            break;
                        }
                    }
                }
            }
        } else if chunk_type == b"IEND" {
            break;
        }
    }

    let payload_slice = if let Some(ref d) = decompressed_storage {
        d.as_slice()
    } else if let Some(s) = raw_bytes_slice {
        s
    } else {
        return Err("Missing chara/ccv3 PNG metadata chunk".to_string());
    };

    let decoded_bytes = match BASE64_STANDARD.decode(payload_slice) {
        Ok(bytes) => bytes,
        Err(_) => {
            let cleaned: Vec<u8> = payload_slice
                .iter()
                .copied()
                .filter(|&b| !b.is_ascii_whitespace())
                .collect();
            match BASE64_STANDARD.decode(&cleaned) {
                Ok(bytes) => bytes,
                Err(_) => BASE64_NO_PAD
                    .decode(cleaned.trim_ascii_end())
                    .map_err(|e| format!("Base64 decode error: {}", e))?,
            }
        }
    };

    Ok((target_format, decoded_bytes))
}

fn parse_tags_v1(raw: Option<&Value>) -> Value {
    match raw {
        Some(Value::Array(arr)) => Value::Array(arr.clone()),
        Some(Value::String(s)) => Value::Array(
            s.split(',')
                .map(|part| part.trim())
                .filter(|part| !part.is_empty())
                .map(|part| Value::String(part.to_string()))
                .collect(),
        ),
        _ => Value::Array(Vec::new()),
    }
}

fn extract_shallow_from_card_value(root: &Value) -> Option<CachedParsedCard> {
    let root_obj = root.as_object()?;
    let has_spec = root_obj.contains_key("spec") && !root_obj.get("spec").unwrap().is_null();

    if has_spec {
        let data_obj = root_obj.get("data").and_then(|v| v.as_object());
        if let Some(data_map) = data_obj {
            // Replicate readFromV2() mappings from D:\ST\SillyTavern\src\endpoints\characters.js:504-557
            let name_val = data_map
                .get("name")
                .filter(|v| !v.is_null())
                .or_else(|| root_obj.get("name").filter(|v| !v.is_null()));
            let name = match name_val {
                Some(Value::String(s)) => s.clone(),
                Some(v) if !v.is_null() => v.to_string(),
                _ => String::new(),
            };
            if name.is_empty() {
                return None;
            }

            let ext_map = data_map.get("extensions").and_then(|v| v.as_object());
            let fav = ext_map
                .and_then(|e| e.get("fav"))
                .cloned()
                .unwrap_or(Value::Bool(false));
            let tags = data_map
                .get("tags")
                .or_else(|| root_obj.get("tags"))
                .cloned()
                .unwrap_or_else(|| Value::Array(Vec::new()));
            let chat = root_obj.get("chat").and_then(|v| match v {
                Value::String(s) => Some(s.clone()),
                Value::Null => None,
                other => Some(other.to_string()),
            });
            let create_date = root_obj
                .get("create_date")
                .and_then(|v| v.as_str())
                .filter(|s| !s.is_empty())
                .map(|s| s.to_string());

            let data_size = calculate_data_size(root_obj.get("data").unwrap());

            let shallow_data = json!({
                "name": data_map.get("name").cloned().unwrap_or_else(|| Value::String(String::new())),
                "character_version": data_map.get("character_version").cloned().unwrap_or_else(|| Value::String(String::new())),
                "creator": data_map.get("creator").cloned().unwrap_or_else(|| Value::String(String::new())),
                "creator_notes": data_map.get("creator_notes").cloned().unwrap_or_else(|| Value::String(String::new())),
                "tags": data_map.get("tags").cloned().unwrap_or_else(|| Value::Array(Vec::new())),
                "extensions": {
                    "fav": ext_map.and_then(|e| e.get("fav")).cloned().unwrap_or(Value::Bool(false)),
                    "world": ext_map.and_then(|e| e.get("world")).cloned().unwrap_or_else(|| Value::String(String::new())),
                }
            });

            Some(CachedParsedCard {
                name,
                chat,
                fav,
                create_date,
                data_size,
                tags,
                data: shallow_data,
            })
        } else {
            // Spec present but data missing (readFromV2 line 505 fallback)
            let name = root_obj
                .get("name")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();
            if name.is_empty() {
                return None;
            }
            let chat = root_obj
                .get("chat")
                .and_then(|v| v.as_str())
                .map(|s| s.to_string());
            let create_date = root_obj
                .get("create_date")
                .and_then(|v| v.as_str())
                .filter(|s| !s.is_empty())
                .map(|s| s.to_string());
            let fav = root_obj.get("fav").cloned().unwrap_or(Value::Bool(false));
            let tags = root_obj
                .get("tags")
                .cloned()
                .unwrap_or_else(|| Value::Array(Vec::new()));
            let shallow_data = json!({
                "name": "",
                "character_version": "",
                "creator": "",
                "creator_notes": "",
                "tags": [],
                "extensions": {
                    "fav": false,
                    "world": "",
                }
            });
            Some(CachedParsedCard {
                name,
                chat,
                fav,
                create_date,
                data_size: 0,
                tags,
                data: shallow_data,
            })
        }
    } else {
        // V1 fallback matching convertToV2() / charaFormatData()
        let name = root_obj
            .get("name")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string();
        if name.is_empty() {
            return None;
        }
        let description = root_obj
            .get("description")
            .and_then(|v| v.as_str())
            .unwrap_or("");
        let personality = root_obj
            .get("personality")
            .and_then(|v| v.as_str())
            .unwrap_or("");
        let scenario = root_obj
            .get("scenario")
            .and_then(|v| v.as_str())
            .unwrap_or("");
        let first_mes = root_obj
            .get("first_mes")
            .and_then(|v| v.as_str())
            .unwrap_or("");
        let mes_example = root_obj
            .get("mes_example")
            .and_then(|v| v.as_str())
            .unwrap_or("");
        let creator_notes = root_obj
            .get("creatorcomment")
            .and_then(|v| v.as_str())
            .unwrap_or("");
        let creator = root_obj
            .get("creator")
            .and_then(|v| v.as_str())
            .unwrap_or("");
        let fav_bool = match root_obj.get("fav") {
            Some(Value::Bool(b)) => *b,
            Some(Value::String(s)) => s == "true",
            _ => false,
        };
        let tags = parse_tags_v1(root_obj.get("tags"));
        let chat = root_obj
            .get("chat")
            .and_then(|v| v.as_str())
            .map(|s| s.to_string());
        let create_date = root_obj
            .get("create_date")
            .and_then(|v| v.as_str())
            .filter(|s| !s.is_empty())
            .map(|s| s.to_string());

        let v2_data = json!({
            "name": name,
            "description": description,
            "personality": personality,
            "scenario": scenario,
            "first_mes": first_mes,
            "mes_example": mes_example,
            "creator_notes": creator_notes,
            "system_prompt": "",
            "post_history_instructions": "",
            "tags": tags,
            "creator": creator,
            "character_version": "",
            "alternate_greetings": [],
            "extensions": {}
        });
        let data_size = calculate_data_size(&v2_data);

        let shallow_data = json!({
            "name": name,
            "character_version": "",
            "creator": creator,
            "creator_notes": creator_notes,
            "tags": tags,
            "extensions": {
                "fav": fav_bool,
                "world": "",
            }
        });

        Some(CachedParsedCard {
            name,
            chat,
            fav: Value::Bool(fav_bool),
            create_date,
            data_size,
            tags,
            data: shallow_data,
        })
    }
}

fn calculate_chat_size_sync(char_dir: &Path) -> (u64, u64) {
    let entries = match fs::read_dir(char_dir) {
        Ok(rd) => rd,
        Err(_) => return (0, 0),
    };
    let mut chat_size: u64 = 0;
    let mut date_last_chat: u64 = 0;
    for entry in entries.flatten() {
        if let Ok(meta) = entry.metadata() {
            chat_size += meta.len();
            if let Ok(modified) = meta.modified() {
                let ms = system_time_to_ms(modified);
                if ms > date_last_chat {
                    date_last_chat = ms;
                }
            }
        }
    }
    (chat_size, date_last_chat)
}

pub fn clear_character_stat_cache_impl() -> u32 {
    if let Ok(mut guard) = PNG_SHALLOW_CACHE.write() {
        let len = guard.len() as u32;
        guard.clear();
        len
    } else {
        0
    }
}

#[cfg(not(test))]
#[napi]
pub fn clear_character_stat_cache() -> u32 {
    clear_character_stat_cache_impl()
}

struct PerFileScanResult {
    path_key: String,
    shallow_value: Option<Value>,
    new_cache_entry: Option<CachedPngEntry>,
    cache_hit: bool,
    skipped: bool,
}

pub fn scan_characters_shallow_batch_impl(
    characters_dir: &str,
    chats_dir: &str,
) -> std::result::Result<ShallowBatchResult, String> {
    let start_time = Instant::now();
    let chars_path = Path::new(characters_dir);
    let chats_path = Path::new(chats_dir);

    let read_dir = fs::read_dir(chars_path)
        .map_err(|e| format!("Cannot read characters dir [{}]: {}", characters_dir, e))?;

    let mut png_filenames: Vec<String> = read_dir
        .flatten()
        .filter_map(|entry| {
            let name = entry.file_name().to_string_lossy().into_owned();
            if name.ends_with(".png") {
                Some(name)
            } else {
                None
            }
        })
        .collect();
    png_filenames.sort();

    let active_keys: HashSet<String> = png_filenames
        .iter()
        .map(|name| chars_path.join(name).to_string_lossy().into_owned())
        .collect();

    // Snapshot matching entries quickly under read lock
    let cached_snapshot: HashMap<String, CachedPngEntry> = {
        let guard = PNG_SHALLOW_CACHE
            .read()
            .map_err(|_| "PNG_SHALLOW_CACHE RwLock poisoned".to_string())?;
        png_filenames
            .iter()
            .filter_map(|name| {
                let key = chars_path.join(name).to_string_lossy().into_owned();
                guard.get(&key).cloned().map(|entry| (key, entry))
            })
            .collect()
    };

    let per_file_results: Vec<PerFileScanResult> = png_filenames
        .par_iter()
        .map(|filename| {
            let file_path = chars_path.join(filename);
            let path_key = file_path.to_string_lossy().into_owned();

            let meta = match fs::metadata(&file_path) {
                Ok(m) => m,
                Err(_) => {
                    return PerFileScanResult {
                        path_key,
                        shallow_value: None,
                        new_cache_entry: None,
                        cache_hit: false,
                        skipped: true,
                    };
                }
            };
            let file_size = meta.len();
            let mtime_ms = meta.modified().map(system_time_to_ms).unwrap_or(0);
            let ctime_ms = meta
                .created()
                .or_else(|_| meta.modified())
                .map(system_time_to_ms)
                .unwrap_or(mtime_ms);

            let mut cache_hit = false;
            let mut new_cache_entry: Option<CachedPngEntry> = None;

            let parsed = if let Some(cached) = cached_snapshot.get(&path_key) {
                if cached.mtime_ms == mtime_ms && cached.file_size == file_size {
                    cache_hit = true;
                    cached.parsed.clone()
                } else {
                    match decode_png_card_json_bytes(&file_path)
                        .and_then(|(_, bytes)| {
                            serde_json::from_slice::<Value>(&bytes)
                                .map_err(|e| format!("Invalid JSON: {}", e))
                        })
                        .ok()
                        .and_then(|v| extract_shallow_from_card_value(&v))
                    {
                        Some(p) => {
                            new_cache_entry = Some(CachedPngEntry {
                                mtime_ms,
                                file_size,
                                parsed: p.clone(),
                            });
                            p
                        }
                        None => {
                            return PerFileScanResult {
                                path_key,
                                shallow_value: None,
                                new_cache_entry: None,
                                cache_hit: false,
                                skipped: true,
                            };
                        }
                    }
                }
            } else {
                match decode_png_card_json_bytes(&file_path)
                    .and_then(|(_, bytes)| {
                        serde_json::from_slice::<Value>(&bytes)
                            .map_err(|e| format!("Invalid JSON: {}", e))
                    })
                    .ok()
                    .and_then(|v| extract_shallow_from_card_value(&v))
                {
                    Some(p) => {
                        new_cache_entry = Some(CachedPngEntry {
                            mtime_ms,
                            file_size,
                            parsed: p.clone(),
                        });
                        p
                    }
                    None => {
                        return PerFileScanResult {
                            path_key,
                            shallow_value: None,
                            new_cache_entry: None,
                            cache_hit: false,
                            skipped: true,
                        };
                    }
                }
            };

            let char_folder_name = filename.replacen(".png", "", 1);
            let char_chats_dir = chats_path.join(char_folder_name);
            let (chat_size, date_last_chat) = calculate_chat_size_sync(&char_chats_dir);

            let create_date = parsed
                .create_date
                .clone()
                .unwrap_or_else(|| format_iso8601_utc(ctime_ms));
            let chat = parsed
                .chat
                .clone()
                .unwrap_or_else(|| format!("{} - {}", parsed.name, format_humanized_datetime_local(ctime_ms)));

            let shallow_obj = json!({
                "shallow": true,
                "name": parsed.name,
                "avatar": filename,
                "chat": chat,
                "fav": parsed.fav,
                "date_added": ctime_ms,
                "create_date": create_date,
                "date_last_chat": date_last_chat,
                "chat_size": chat_size,
                "data_size": parsed.data_size,
                "tags": parsed.tags,
                "data": parsed.data,
            });

            PerFileScanResult {
                path_key,
                shallow_value: Some(shallow_obj),
                new_cache_entry,
                cache_hit,
                skipped: false,
            }
        })
        .collect();

    // Update cache once sequentially without contention
    if let Ok(mut guard) = PNG_SHALLOW_CACHE.write() {
        guard.retain(|k, _| active_keys.contains(k));
        for res in &per_file_results {
            if let Some(ref entry) = res.new_cache_entry {
                guard.insert(res.path_key.clone(), entry.clone());
            }
        }
    }

    let mut shallow_list: Vec<Value> = Vec::with_capacity(per_file_results.len());
    let mut cache_hits: u32 = 0;
    let mut cache_misses: u32 = 0;
    let mut skipped: u32 = 0;

    for res in per_file_results {
        if res.skipped {
            skipped += 1;
            continue;
        }
        if res.cache_hit {
            cache_hits += 1;
        } else {
            cache_misses += 1;
        }
        if let Some(val) = res.shallow_value {
            shallow_list.push(val);
        }
    }

    let count = shallow_list.len() as u32;
    let json_payload = serde_json::to_string(&shallow_list)
        .map_err(|e| format!("Failed to serialize shallow list: {}", e))?;
    let duration_ms = start_time.elapsed().as_secs_f64() * 1000.0;

    Ok(ShallowBatchResult {
        json_payload,
        count,
        cache_hits,
        cache_misses,
        skipped,
        duration_ms,
    })
}

#[cfg(not(test))]
#[napi]
pub fn scan_characters_shallow_batch(
    characters_dir: String,
    chats_dir: String,
) -> Result<ShallowBatchResult> {
    scan_characters_shallow_batch_impl(&characters_dir, &chats_dir).map_err(Error::from_reason)
}

pub fn extract_character_card_impl(
    file_path: &str,
    strip_json_data: Option<bool>,
) -> std::result::Result<ExtractedCardResult, String> {
    let start_time = Instant::now();
    let should_strip = strip_json_data.unwrap_or(true);
    let path = Path::new(file_path);

    let file = File::open(path)
        .map_err(|e| format!("Không thể mở file PNG [{}]: {}", file_path, e))?;

    let mmap = unsafe {
        Mmap::map(&file).map_err(|e| format!("Lỗi memory map file PNG: {}", e))?
    };

    if mmap.len() < 8 || &mmap[0..8] != PNG_SIGNATURE {
        return Err("File không phải định dạng PNG hợp lệ (sai signature)".to_string());
    }

    let mut cursor = 8usize;
    let file_len = mmap.len();
    let mut target_format = String::new();
    let mut raw_bytes_slice: Option<&[u8]> = None;
    let mut decompressed_storage: Option<Vec<u8>> = None;

    while cursor + 8 <= file_len {
        let length = u32::from_be_bytes([
            mmap[cursor],
            mmap[cursor + 1],
            mmap[cursor + 2],
            mmap[cursor + 3],
        ]) as usize;

        let chunk_type = &mmap[cursor + 4..cursor + 8];
        cursor += 8;

        if cursor + length > file_len {
            break;
        }

        let chunk_data = &mmap[cursor..cursor + length];
        cursor += length;
        if cursor + 4 <= file_len {
            cursor += 4;
        } else {
            break;
        }

        if chunk_type == b"IDAT" {
            continue;
        } else if chunk_type == b"tEXt" {
            if let Some(null_idx) = chunk_data.iter().position(|&b| b == 0) {
                let keyword = std::str::from_utf8(&chunk_data[..null_idx]).unwrap_or_default();
                if keyword.eq_ignore_ascii_case("ccv3") {
                    target_format = "ccv3".to_string();
                    raw_bytes_slice = Some(&chunk_data[null_idx + 1..]);
                    decompressed_storage = None;
                    break;
                } else if keyword.eq_ignore_ascii_case("chara") && raw_bytes_slice.is_none() && decompressed_storage.is_none() {
                    target_format = "chara".to_string();
                    raw_bytes_slice = Some(&chunk_data[null_idx + 1..]);
                }
            }
        } else if chunk_type == b"zTXt" {
            if let Some(null_idx) = chunk_data.iter().position(|&b| b == 0) {
                let keyword = std::str::from_utf8(&chunk_data[..null_idx]).unwrap_or_default();
                let is_ccv3 = keyword.eq_ignore_ascii_case("ccv3");
                let is_chara = keyword.eq_ignore_ascii_case("chara");
                if (is_ccv3 || (is_chara && raw_bytes_slice.is_none() && decompressed_storage.is_none()))
                    && chunk_data.len() > null_idx + 2
                {
                    let compressed = &chunk_data[null_idx + 2..];
                    let mut decoder = ZlibDecoder::new(compressed);
                    let mut decompressed = Vec::new();
                    if decoder.read_to_end(&mut decompressed).is_ok() {
                        target_format = if is_ccv3 { "ccv3" } else { "chara" }.to_string();
                        decompressed_storage = Some(decompressed);
                        raw_bytes_slice = None;
                        if is_ccv3 {
                            break;
                        }
                    }
                }
            }
        } else if chunk_type == b"IEND" {
            break;
        }
    }

    let payload_slice = if let Some(ref d) = decompressed_storage {
        d.as_slice()
    } else if let Some(s) = raw_bytes_slice {
        s
    } else {
        return Err("Không tìm thấy metadata thẻ nhân vật (chara/ccv3) trong PNG".to_string());
    };

    let raw_payload_len = payload_slice.len() as i64;

    let decoded_bytes = match BASE64_STANDARD.decode(payload_slice) {
        Ok(bytes) => bytes,
        Err(_) => {
            let cleaned: Vec<u8> = payload_slice
                .iter()
                .copied()
                .filter(|&b| !b.is_ascii_whitespace())
                .collect();
            BASE64_STANDARD
                .decode(&cleaned)
                .map_err(|e| format!("Lỗi giải mã Base64: {}", e))?
        }
    };

    let data_json = String::from_utf8(decoded_bytes)
        .map_err(|e| format!("Dữ liệu giải mã không phải chuỗi UTF-8 hợp lệ: {}", e))?;

    let (card_name, card_desc) = extract_name_and_desc_fast(&data_json);
    let duration = start_time.elapsed().as_secs_f64() * 1000.0;

    Ok(ExtractedCardResult {
        success: true,
        format: target_format,
        name: card_name,
        description: card_desc,
        raw_json_data_bytes: raw_payload_len,
        stripped_json_data: should_strip,
        data_json,
        duration_ms: duration,
    })
}

/// Bóc tách thẻ nhân vật trực tiếp từ file PNG với zero-copy byte scanner (Read-Only).
#[cfg(not(test))]
#[napi]
pub fn extract_character_card(
    file_path: String,
    strip_json_data: Option<bool>,
) -> Result<ExtractedCardResult> {
    extract_character_card_impl(&file_path, strip_json_data).map_err(Error::from_reason)
}

pub fn summarize_png_chunks_impl(file_path: &str) -> std::result::Result<PngSummary, String> {
    let start_time = Instant::now();
    let path = Path::new(file_path);

    let file = File::open(path)
        .map_err(|e| format!("Không thể mở file PNG [{}]: {}", file_path, e))?;

    let mmap = unsafe {
        Mmap::map(&file).map_err(|e| format!("Lỗi memory map: {}", e))?
    };

    if mmap.len() < 8 || &mmap[0..8] != PNG_SIGNATURE {
        return Err("File không phải định dạng PNG hợp lệ".to_string());
    }

    let mut cursor = 8usize;
    let file_len = mmap.len();
    let mut idat_bytes: i64 = 0;
    let mut metadata_bytes: i64 = 0;
    let mut other_bytes: i64 = 0;
    let mut found_chara = false;
    let mut found_ccv3 = false;
    let mut candidate_slice: Option<&[u8]> = None;

    while cursor + 8 <= file_len {
        let length = u32::from_be_bytes([
            mmap[cursor],
            mmap[cursor + 1],
            mmap[cursor + 2],
            mmap[cursor + 3],
        ]) as usize;

        let chunk_type = &mmap[cursor + 4..cursor + 8];
        cursor += 8;

        if cursor + length > file_len {
            break;
        }

        let chunk_data = &mmap[cursor..cursor + length];
        if cursor + length + 4 <= file_len {
            cursor += length + 4;
        } else {
            break;
        }

        if chunk_type == b"IDAT" {
            idat_bytes += length as i64;
        } else if chunk_type == b"tEXt" || chunk_type == b"zTXt" || chunk_type == b"iTXt" {
            metadata_bytes += length as i64;
            if let Some(null_idx) = chunk_data.iter().position(|&b| b == 0) {
                let keyword = std::str::from_utf8(&chunk_data[..null_idx]).unwrap_or_default();
                if keyword.eq_ignore_ascii_case("chara") {
                    found_chara = true;
                    if candidate_slice.is_none() {
                        candidate_slice = Some(&chunk_data[null_idx + 1..]);
                    }
                } else if keyword.eq_ignore_ascii_case("ccv3") {
                    found_ccv3 = true;
                    candidate_slice = Some(&chunk_data[null_idx + 1..]);
                }
            }
        } else {
            other_bytes += length as i64;
        }

        if chunk_type == b"IEND" {
            break;
        }
    }

    let mut card_name = String::new();
    if let Some(slice) = candidate_slice {
        let head_len = slice.len().min(4096);
        let head_slice = &slice[..head_len];
        let aligned_len = (head_len / 4) * 4;
        if aligned_len > 0 {
            if let Ok(decoded) = BASE64_STANDARD.decode(&head_slice[..aligned_len]) {
                if let Ok(text) = std::str::from_utf8(&decoded) {
                    let (name, _) = extract_name_and_desc_fast(text);
                    card_name = name;
                }
            }
        }
    }

    let duration_ms = start_time.elapsed().as_secs_f64() * 1000.0;

    Ok(PngSummary {
        file_size: file_len as i64,
        idat_bytes,
        metadata_bytes,
        other_bytes,
        found_chara,
        found_ccv3,
        card_name,
        parse_duration_ms: duration_ms,
    })
}

/// Thống kê nhanh các chunk nhị phân của file PNG (IDAT vs Metadata, Read-Only).
#[cfg(not(test))]
#[napi]
pub fn summarize_png_chunks(file_path: String) -> Result<PngSummary> {
    summarize_png_chunks_impl(&file_path).map_err(Error::from_reason)
}

fn extract_name_and_desc_fast(json_str: &str) -> (String, String) {
    let mut name = String::new();
    let mut desc = String::new();

    if let Some(pos) = json_str.find("\"name\"") {
        let after = &json_str[pos + 6..];
        if let Some(colon) = after.find(':') {
            let val_part = after[colon + 1..].trim_start();
            if val_part.starts_with('"') {
                if let Some(end_quote) = find_closing_quote(&val_part[1..]) {
                    name = unescape_json_str(&val_part[1..1 + end_quote]);
                }
            }
        }
    }

    if let Some(pos) = json_str.find("\"description\"") {
        let after = &json_str[pos + 13..];
        if let Some(colon) = after.find(':') {
            let val_part = after[colon + 1..].trim_start();
            if val_part.starts_with('"') {
                if let Some(end_quote) = find_closing_quote(&val_part[1..]) {
                    let full_desc = unescape_json_str(&val_part[1..1 + end_quote]);
                    desc = full_desc.chars().take(200).collect();
                }
            }
        }
    }

    (name, desc)
}

fn find_closing_quote(s: &str) -> Option<usize> {
    let bytes = s.as_bytes();
    let mut escaped = false;
    for (i, &b) in bytes.iter().enumerate() {
        if escaped {
            escaped = false;
        } else if b == b'\\' {
            escaped = true;
        } else if b == b'"' {
            return Some(i);
        }
    }
    None
}

fn unescape_json_str(s: &str) -> String {
    let mut res = String::with_capacity(s.len());
    let mut chars = s.chars();
    while let Some(c) = chars.next() {
        if c == '\\' {
            if let Some(next_c) = chars.next() {
                match next_c {
                    '"' => res.push('"'),
                    '\\' => res.push('\\'),
                    '/' => res.push('/'),
                    'n' => res.push('\n'),
                    'r' => res.push('\r'),
                    't' => res.push('\t'),
                    'u' => {
                        let hex: String = chars.by_ref().take(4).collect();
                        if let Ok(code) = u32::from_str_radix(&hex, 16) {
                            if let Some(ch) = char::from_u32(code) {
                                res.push(ch);
                                continue;
                            }
                        }
                        res.push_str("\\u");
                        res.push_str(&hex);
                    }
                    other => {
                        res.push('\\');
                        res.push(other);
                    }
                }
            } else {
                res.push('\\');
            }
        } else {
            res.push(c);
        }
    }
    res
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;
    use std::sync::atomic::{AtomicU64, Ordering};
    use std::sync::Mutex;

    static TEST_COUNTER: AtomicU64 = AtomicU64::new(0);
    static TEST_CACHE_LOCK: Mutex<()> = Mutex::new(());

    fn make_png_with_chunks(chunks: &[(&[u8; 4], &[u8])]) -> Vec<u8> {
        let mut out = Vec::new();
        out.extend_from_slice(&PNG_SIGNATURE);
        for (ctype, data) in chunks {
            out.extend_from_slice(&(data.len() as u32).to_be_bytes());
            out.extend_from_slice(*ctype);
            out.extend_from_slice(data);
            out.extend_from_slice(&[0u8; 4]); // dummy CRC (not checked by fast scanner)
        }
        out.extend_from_slice(&0u32.to_be_bytes());
        out.extend_from_slice(b"IEND");
        out.extend_from_slice(&[0u8; 4]);
        out
    }

    fn make_text_chunk(keyword: &str, json_obj: &Value) -> Vec<u8> {
        let b64 = BASE64_STANDARD.encode(serde_json::to_vec(json_obj).unwrap());
        let mut chunk = Vec::with_capacity(keyword.len() + 1 + b64.len());
        chunk.extend_from_slice(keyword.as_bytes());
        chunk.push(0);
        chunk.extend_from_slice(b64.as_bytes());
        chunk
    }

    #[test]
    fn test_calculate_data_size_utf16_and_object_parity() {
        let v = json!({
            "name": "Tawa 🌸", // UTF-16 len = 5 + 2 = 7
            "tags": ["a", "bc"], // "a,bc" -> 4
            "extensions": { "fav": true }, // "[object Object]" -> 15
            "empty": [] // "" -> 0
        });
        assert_eq!(calculate_data_size(&v), 7 + 4 + 15);
    }

    #[test]
    fn test_scan_characters_shallow_batch_ccv3_v1_corrupt_and_cache_invalidation() {
        let _cache_guard = TEST_CACHE_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let _ = clear_character_stat_cache_impl();
        let id = TEST_COUNTER.fetch_add(1, Ordering::SeqCst);
        let root = std::env::temp_dir().join(format!("st_p18_png_test_{}_{}", std::process::id(), id));
        let chars_dir = root.join("characters");
        let chats_dir = root.join("chats");
        fs::create_dir_all(chats_dir.join("CardV3")).unwrap();
        fs::create_dir_all(&chars_dir).unwrap();

        // 1. V3 card with both chara and ccv3 (ccv3 must win) + big IDAT skipped
        let chara_v2 = json!({
            "spec": "chara_card_v2",
            "data": { "name": "OldName", "tags": ["old"], "extensions": { "fav": false } }
        });
        let ccv3 = json!({
            "spec": "chara_card_v3",
            "spec_version": "3.0",
            "chat": "CardV3 - CustomChat",
            "create_date": "2026-11-20T00:00:00.000Z",
            "data": {
                "name": "CardV3",
                "character_version": "3.1",
                "creator": "Sensei",
                "creator_notes": "Notes V3",
                "tags": ["rpg", "hud"],
                "extensions": { "fav": true, "world": "Teyvat" }
            }
        });
        let png_v3 = make_png_with_chunks(&[
            (b"IHDR", &[0u8; 13]),
            (b"IDAT", &[0xAAu8; 4096]),
            (b"tEXt", &make_text_chunk("chara", &chara_v2)),
            (b"tEXt", &make_text_chunk("ccv3", &ccv3)),
        ]);
        fs::write(chars_dir.join("CardV3.png"), &png_v3).unwrap();
        fs::write(chats_dir.join("CardV3").join("chat1.jsonl"), b"{\"a\":1}\n{\"b\":2}\n").unwrap();

        // 2. V1 legacy card
        let v1_card = json!({
            "name": "LegacyV1",
            "description": "Hero",
            "creatorcomment": "Legacy note",
            "creator": "OldAuthor",
            "fav": "true",
            "tags": "alpha, beta",
            "chat": "LegacyChat"
        });
        let png_v1 = make_png_with_chunks(&[
            (b"IHDR", &[0u8; 13]),
            (b"tEXt", &make_text_chunk("chara", &v1_card)),
        ]);
        fs::write(chars_dir.join("LegacyV1.png"), &png_v1).unwrap();

        // 3. Corrupt PNG (must be skipped safely)
        fs::write(chars_dir.join("Corrupt.png"), b"not a png").unwrap();

        let res1 = scan_characters_shallow_batch_impl(
            chars_dir.to_str().unwrap(),
            chats_dir.to_str().unwrap(),
        )
        .unwrap();
        assert_eq!(res1.count, 2);
        assert_eq!(res1.skipped, 1);
        assert_eq!(res1.cache_misses, 2);
        assert_eq!(res1.cache_hits, 0);

        let arr: Vec<Value> = serde_json::from_str(&res1.json_payload).unwrap();
        assert_eq!(arr[0]["shallow"], json!(true));
        assert_eq!(arr[0]["name"], json!("CardV3"));
        assert_eq!(arr[0]["avatar"], json!("CardV3.png"));
        assert_eq!(arr[0]["chat"], json!("CardV3 - CustomChat"));
        assert_eq!(arr[0]["fav"], json!(true));
        assert_eq!(arr[0]["create_date"], json!("2026-11-20T00:00:00.000Z"));
        assert_eq!(arr[0]["chat_size"], json!(16));
        assert!(arr[0]["date_last_chat"].as_u64().unwrap() > 0);
        assert_eq!(arr[0]["data"]["extensions"]["world"], json!("Teyvat"));
        assert_eq!(arr[0]["data"]["creator"], json!("Sensei"));
        assert_eq!(arr[1]["name"], json!("LegacyV1"));
        assert_eq!(arr[1]["fav"], json!(true));
        assert_eq!(arr[1]["tags"], json!(["alpha", "beta"]));

        // Second scan must hit stat cache 2/2
        let res2 = scan_characters_shallow_batch_impl(
            chars_dir.to_str().unwrap(),
            chats_dir.to_str().unwrap(),
        )
        .unwrap();
        assert_eq!(res2.cache_hits, 2);
        assert_eq!(res2.cache_misses, 0);

        // Modify LegacyV1.png (size + mtime change) -> must invalidate & re-read 1 file
        let v1_updated = json!({
            "name": "LegacyV1Updated",
            "description": "Hero Updated",
            "tags": "gamma"
        });
        let png_v1_updated = make_png_with_chunks(&[
            (b"IHDR", &[0u8; 13]),
            (b"tEXt", &make_text_chunk("chara", &v1_updated)),
        ]);
        let mut f = File::create(chars_dir.join("LegacyV1.png")).unwrap();
        f.write_all(&png_v1_updated).unwrap();
        f.flush().unwrap();

        let res3 = scan_characters_shallow_batch_impl(
            chars_dir.to_str().unwrap(),
            chats_dir.to_str().unwrap(),
        )
        .unwrap();
        assert_eq!(res3.cache_hits, 1);
        assert_eq!(res3.cache_misses, 1);
        let arr3: Vec<Value> = serde_json::from_str(&res3.json_payload).unwrap();
        assert_eq!(arr3[1]["name"], json!("LegacyV1Updated"));

        let _ = clear_character_stat_cache_impl();
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn test_format_humanized_datetime_local_format_and_v1_fallback() {
        let sample_ms: u64 = 1_764_250_245_789; // 2025-11-27T13:30:45.789Z
        let formatted = format_humanized_datetime_local(sample_ms);
        assert_eq!(formatted.len(), 25, "Expected YYYY-MM-DD@HHhMMmSSsMSms (25 chars), got {}", formatted);
        assert_eq!(&formatted[4..5], "-");
        assert_eq!(&formatted[7..8], "-");
        assert_eq!(&formatted[10..11], "@");
        assert_eq!(&formatted[13..14], "h");
        assert_eq!(&formatted[16..17], "m");
        assert_eq!(&formatted[19..20], "s");
        assert_eq!(&formatted[23..25], "ms");
        assert_eq!(&formatted[20..23], "789");

        // Verify local_tm_from_epoch_secs returns valid local calendar fields when supported
        if let Some((y, m, d, hh, mm, ss)) = local_tm_from_epoch_secs((sample_ms / 1000) as i64) {
            let expected = format!(
                "{:04}-{:02}-{:02}@{:02}h{:02}m{:02}s789ms",
                y, m, d, hh, mm, ss
            );
            assert_eq!(formatted, expected);
            assert!((1..=12).contains(&m));
            assert!((1..=31).contains(&d));
            assert!((0..=23).contains(&hh));
            assert!((0..=59).contains(&mm));
            assert!((0..=59).contains(&ss));
        }

        // Fallback safety on out-of-range timestamp (must never panic)
        let overflow_fmt = format_humanized_datetime_local(u64::MAX);
        assert!(overflow_fmt.contains('@') && overflow_fmt.ends_with("ms"));

        // Verify V1 card without chat/create_date uses local humanized datetime for chat and UTC ISO8601 for create_date
        let _cache_guard = TEST_CACHE_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let _ = clear_character_stat_cache_impl();
        let id = TEST_COUNTER.fetch_add(1, Ordering::SeqCst);
        let root = std::env::temp_dir().join(format!("st_p25_local_time_{}_{}", std::process::id(), id));
        let chars_dir = root.join("characters");
        let chats_dir = root.join("chats");
        fs::create_dir_all(&chars_dir).unwrap();
        fs::create_dir_all(&chats_dir).unwrap();

        let v1_no_dates = json!({
            "name": "LocalV1",
            "description": "No chat or create_date"
        });
        let png = make_png_with_chunks(&[
            (b"IHDR", &[0u8; 13]),
            (b"tEXt", &make_text_chunk("chara", &v1_no_dates)),
        ]);
        fs::write(chars_dir.join("LocalV1.png"), &png).unwrap();

        let res = scan_characters_shallow_batch_impl(
            chars_dir.to_str().unwrap(),
            chats_dir.to_str().unwrap(),
        )
        .unwrap();
        let arr: Vec<Value> = serde_json::from_str(&res.json_payload).unwrap();
        assert_eq!(arr.len(), 1);
        let ctime_ms = arr[0]["date_added"].as_u64().unwrap();
        assert_eq!(
            arr[0]["chat"].as_str().unwrap(),
            format!("LocalV1 - {}", format_humanized_datetime_local(ctime_ms))
        );
        assert_eq!(
            arr[0]["create_date"].as_str().unwrap(),
            format_iso8601_utc(ctime_ms)
        );

        let _ = clear_character_stat_cache_impl();
        let _ = fs::remove_dir_all(&root);
    }
}
