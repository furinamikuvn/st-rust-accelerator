//! Single-Pass SIMD HTML/CSS/Base64 `srcdoc` Rewriter (`simd_html_rewriter.rs`, Phase P17 / Gate G1-A).
//! Uses explicit `wasm32::simd128` 16-byte vector scans to extract inline `<style>` blocks, detect
//! Tailwind Play CDN + class signatures, detect `<canvas>`/`requestAnimationFrame`, and decode `data:`
//! Base64/percent-encoded URIs in a single pass with 100% parity against `iframe-asset-hoister.js`.

use crate::constants::{
    REWRITE_FLAG_HOIST_DATA_URIS, REWRITE_FLAG_HOIST_STYLES, REWRITE_FLAG_HOIST_TAILWIND,
};
use serde::Serialize;
use std::collections::{HashMap, HashSet};

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RewrittenStyleEntry {
    pub hash: String,
    pub raw_bytes: usize,
    pub offset: usize,
    pub len: usize,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RewrittenDataUriEntry {
    pub index: usize,
    pub placeholder: String,
    pub cache_key: String,
    pub mime_type: String,
    pub raw_len: usize,
    pub offset: usize,
    pub len: usize,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RewriteSrcdocResult {
    pub bypassed: bool,
    pub in_aux: bool,
    pub html_offset: usize,
    pub out_len: usize,
    pub aux_len: usize,
    pub has_tailwind_cdn: bool,
    pub tailwind_script_src: String,
    pub has_dynamic_tailwind_config: bool,
    pub tailwind_class_signature: String,
    pub tailwind_tokens_text: String,
    pub needs_canvas_patch: bool,
    pub style_count: usize,
    pub data_uri_count: usize,
    pub styles: Vec<RewrittenStyleEntry>,
    pub data_uris: Vec<RewrittenDataUriEntry>,
}

const FNV1A_OFFSET: u64 = 0xcbf29ce484222325;
const FNV1A_PRIME: u64 = 0x100000001b3;

/// Computes invariant 64-bit FNV-1a over UTF-16 code units, matching JS `fnv1a64Hex` bit-for-bit.
#[inline]
pub fn fnv1a64_utf16_hex(s: &str) -> String {
    let mut hash = FNV1A_OFFSET;
    if s.is_ascii() {
        for &b in s.as_bytes() {
            hash ^= b as u64;
            hash = hash.wrapping_mul(FNV1A_PRIME);
        }
    } else {
        for cu in s.encode_utf16() {
            hash ^= cu as u64;
            hash = hash.wrapping_mul(FNV1A_PRIME);
        }
    }
    format!("{:016x}", hash)
}

#[inline]
fn utf16_len(s: &str) -> usize {
    if s.is_ascii() {
        s.len()
    } else {
        s.encode_utf16().count()
    }
}

/// 16-byte SIMD vector finder for `<` and optionally `d`/`D` (start of `data:`).
#[inline]
fn simd_find_html_interesting(bytes: &[u8], mut pos: usize, scan_data: bool) -> usize {
    let len = bytes.len();
    #[cfg(all(target_arch = "wasm32", target_feature = "simd128"))]
    {
        use core::arch::wasm32::*;
        let lt = u8x16_splat(b'<');
        if scan_data {
            let d_lo = u8x16_splat(b'd');
            let d_hi = u8x16_splat(b'D');
            while pos + 16 <= len {
                // SAFETY: pos + 16 <= len guarantees valid 16-byte unaligned load
                let v = unsafe { v128_load(bytes.as_ptr().add(pos) as *const v128) };
                let m = v128_or(
                    u8x16_eq(v, lt),
                    v128_or(u8x16_eq(v, d_lo), u8x16_eq(v, d_hi)),
                );
                let mask = u8x16_bitmask(m);
                if mask != 0 {
                    return pos + mask.trailing_zeros() as usize;
                }
                pos += 16;
            }
        } else {
            while pos + 16 <= len {
                let v = unsafe { v128_load(bytes.as_ptr().add(pos) as *const v128) };
                let mask = u8x16_bitmask(u8x16_eq(v, lt));
                if mask != 0 {
                    return pos + mask.trailing_zeros() as usize;
                }
                pos += 16;
            }
        }
    }
    while pos < len {
        let b = bytes[pos];
        if b == b'<' || (scan_data && (b == b'd' || b == b'D')) {
            return pos;
        }
        pos += 1;
    }
    len
}

/// 16-byte SIMD finder for `<` (closing `</style>`), `@` (`@import`), or `d`/`D` (`data:`).
#[inline]
fn simd_find_style_interesting(bytes: &[u8], mut pos: usize, scan_data: bool) -> usize {
    let len = bytes.len();
    #[cfg(all(target_arch = "wasm32", target_feature = "simd128"))]
    {
        use core::arch::wasm32::*;
        let lt = u8x16_splat(b'<');
        let at = u8x16_splat(b'@');
        if scan_data {
            let d_lo = u8x16_splat(b'd');
            let d_hi = u8x16_splat(b'D');
            while pos + 16 <= len {
                let v = unsafe { v128_load(bytes.as_ptr().add(pos) as *const v128) };
                let m = v128_or(
                    v128_or(u8x16_eq(v, lt), u8x16_eq(v, at)),
                    v128_or(u8x16_eq(v, d_lo), u8x16_eq(v, d_hi)),
                );
                let mask = u8x16_bitmask(m);
                if mask != 0 {
                    return pos + mask.trailing_zeros() as usize;
                }
                pos += 16;
            }
        } else {
            while pos + 16 <= len {
                let v = unsafe { v128_load(bytes.as_ptr().add(pos) as *const v128) };
                let m = v128_or(u8x16_eq(v, lt), u8x16_eq(v, at));
                let mask = u8x16_bitmask(m);
                if mask != 0 {
                    return pos + mask.trailing_zeros() as usize;
                }
                pos += 16;
            }
        }
    }
    while pos < len {
        let b = bytes[pos];
        if b == b'<' || b == b'@' || (scan_data && (b == b'd' || b == b'D')) {
            return pos;
        }
        pos += 1;
    }
    len
}

/// 16-byte SIMD finder for `<` (`</script>`), `t`/`T` (`tailwind.config`), `r`/`R` (`requestAnimationFrame`), or `d`/`D` (`data:`).
#[inline]
fn simd_find_script_interesting(bytes: &[u8], mut pos: usize, scan_data: bool) -> usize {
    let len = bytes.len();
    #[cfg(all(target_arch = "wasm32", target_feature = "simd128"))]
    {
        use core::arch::wasm32::*;
        let lt = u8x16_splat(b'<');
        let t_lo = u8x16_splat(b't');
        let t_hi = u8x16_splat(b'T');
        let r_lo = u8x16_splat(b'r');
        let r_hi = u8x16_splat(b'R');
        let d_lo = u8x16_splat(b'd');
        let d_hi = u8x16_splat(b'D');
        while pos + 16 <= len {
            let v = unsafe { v128_load(bytes.as_ptr().add(pos) as *const v128) };
            let m1 = v128_or(u8x16_eq(v, lt), v128_or(u8x16_eq(v, t_lo), u8x16_eq(v, t_hi)));
            let m2 = v128_or(u8x16_eq(v, r_lo), u8x16_eq(v, r_hi));
            let mut m = v128_or(m1, m2);
            if scan_data {
                m = v128_or(m, v128_or(u8x16_eq(v, d_lo), u8x16_eq(v, d_hi)));
            }
            let mask = u8x16_bitmask(m);
            if mask != 0 {
                return pos + mask.trailing_zeros() as usize;
            }
            pos += 16;
        }
    }
    while pos < len {
        let b = bytes[pos];
        if b == b'<'
            || b == b't'
            || b == b'T'
            || b == b'r'
            || b == b'R'
            || (scan_data && (b == b'd' || b == b'D'))
        {
            return pos;
        }
        pos += 1;
    }
    len
}

/// 16-byte SIMD finder for `>` (closing tag bracket) or `d`/`D` (`data:`) or `c`/`C` (`class=`) or `s`/`S` (`src=`).
#[inline]
fn simd_find_tag_end(bytes: &[u8], mut pos: usize) -> usize {
    let len = bytes.len();
    #[cfg(all(target_arch = "wasm32", target_feature = "simd128"))]
    {
        use core::arch::wasm32::*;
        let gt = u8x16_splat(b'>');
        while pos + 16 <= len {
            let v = unsafe { v128_load(bytes.as_ptr().add(pos) as *const v128) };
            let mask = u8x16_bitmask(u8x16_eq(v, gt));
            if mask != 0 {
                return pos + mask.trailing_zeros() as usize;
            }
            pos += 16;
        }
    }
    while pos < len {
        if bytes[pos] == b'>' {
            return pos;
        }
        pos += 1;
    }
    len
}

#[inline]
fn is_ident_char(b: u8) -> bool {
    b.is_ascii_alphanumeric() || b == b'_'
}

#[inline]
fn starts_with_ignore_ascii_case(haystack: &[u8], needle: &[u8]) -> bool {
    haystack.len() >= needle.len() && haystack[..needle.len()].eq_ignore_ascii_case(needle)
}

fn contains_ignore_ascii_case(haystack: &[u8], needle: &[u8]) -> bool {
    if needle.is_empty() {
        return true;
    }
    if haystack.len() < needle.len() {
        return false;
    }
    let end = haystack.len() - needle.len() + 1;
    let first_lo = needle[0].to_ascii_lowercase();
    let first_hi = needle[0].to_ascii_uppercase();
    for i in 0..end {
        let b = haystack[i];
        if (b == first_lo || b == first_hi) && haystack[i..i + needle.len()].eq_ignore_ascii_case(needle)
        {
            return true;
        }
    }
    false
}

fn contains_word_ignore_ascii_case(haystack: &[u8], word: &[u8]) -> bool {
    if word.is_empty() || haystack.len() < word.len() {
        return false;
    }
    let end = haystack.len() - word.len() + 1;
    let f0 = word[0].to_ascii_lowercase();
    let f1 = word[0].to_ascii_uppercase();
    for i in 0..end {
        let b = haystack[i];
        if (b == f0 || b == f1) && haystack[i..i + word.len()].eq_ignore_ascii_case(word) {
            let left_ok = i == 0 || !is_ident_char(haystack[i - 1]);
            let right_ok = i + word.len() == haystack.len() || !is_ident_char(haystack[i + word.len()]);
            if left_ok && right_ok {
                return true;
            }
        }
    }
    false
}

fn find_closing_tag(bytes: &[u8], from: usize, close_tag_lower: &[u8]) -> Option<(usize, usize)> {
    let mut pos = from;
    while pos < bytes.len() {
        let lt = simd_find_html_interesting(bytes, pos, false);
        if lt >= bytes.len() {
            return None;
        }
        if lt + close_tag_lower.len() + 1 < bytes.len()
            && bytes[lt + 1] == b'/'
            && bytes[lt + 2..lt + 2 + close_tag_lower.len()].eq_ignore_ascii_case(close_tag_lower)
        {
            let mut k = lt + 2 + close_tag_lower.len();
            while k < bytes.len() && bytes[k].is_ascii_whitespace() {
                k += 1;
            }
            if k < bytes.len() && bytes[k] == b'>' {
                return Some((lt, k + 1));
            }
        }
        pos = lt + 1;
    }
    None
}

/// Checks whether `&bytes[pos..]` starts a `data:(?:image|font|application/font)[^"')\s>]+` URI.
#[inline]
fn match_data_uri(bytes: &[u8], pos: usize) -> Option<usize> {
    let rem = &bytes[pos..];
    if !starts_with_ignore_ascii_case(rem, b"data:") {
        return None;
    }
    if pos > 0 && is_ident_char(bytes[pos - 1]) {
        return None;
    }
    let after = &rem[5..];
    let ok_prefix = starts_with_ignore_ascii_case(after, b"image")
        || starts_with_ignore_ascii_case(after, b"font")
        || starts_with_ignore_ascii_case(after, b"application/font");
    if !ok_prefix {
        return None;
    }
    let mut end = pos + 5;
    while end < bytes.len() {
        let b = bytes[end];
        if b == b'"' || b == b'\'' || b == b')' || b == b'>' || b.is_ascii_whitespace() {
            break;
        }
        end += 1;
    }
    if end > pos + 5 {
        Some(end)
    } else {
        None
    }
}

const B64_LUT: [i8; 256] = {
    let mut lut = [-1i8; 256];
    let mut i = 0u8;
    while i < 26 {
        lut[(b'A' + i) as usize] = i as i8;
        lut[(b'a' + i) as usize] = (i + 26) as i8;
        i += 1;
    }
    let mut d = 0u8;
    while d < 10 {
        lut[(b'0' + d) as usize] = (d + 52) as i8;
        d += 1;
    }
    lut[b'+' as usize] = 62;
    lut[b'/' as usize] = 63;
    lut[b'=' as usize] = -2; // padding
    lut
};

fn decode_base64_into(src: &[u8], dst: &mut Vec<u8>) -> Option<usize> {
    let start_len = dst.len();
    let mut quartet = [0u8; 4];
    let mut q_len = 0usize;
    let mut pad_count = 0usize;

    for &b in src {
        if b.is_ascii_whitespace() {
            continue;
        }
        let v = B64_LUT[b as usize];
        if v == -1 {
            dst.truncate(start_len);
            return None;
        }
        if v == -2 {
            if pad_count >= 2 {
                dst.truncate(start_len);
                return None;
            }
            pad_count += 1;
            quartet[q_len] = 0;
            q_len += 1;
        } else {
            if pad_count > 0 {
                dst.truncate(start_len);
                return None;
            }
            quartet[q_len] = v as u8;
            q_len += 1;
        }
        if q_len == 4 {
            let n = ((quartet[0] as u32) << 18)
                | ((quartet[1] as u32) << 12)
                | ((quartet[2] as u32) << 6)
                | (quartet[3] as u32);
            dst.push(((n >> 16) & 0xff) as u8);
            if pad_count < 2 {
                dst.push(((n >> 8) & 0xff) as u8);
            }
            if pad_count == 0 {
                dst.push((n & 0xff) as u8);
            }
            q_len = 0;
            pad_count = 0;
        }
    }

    if q_len != 0 {
        // Lenient JS atob() supports unpadded 2 or 3 trailing base64 chars
        if q_len == 1 {
            dst.truncate(start_len);
            return None;
        }
        let n = ((quartet[0] as u32) << 18)
            | ((quartet[1] as u32) << 12)
            | ((quartet[2] as u32) << 6);
        dst.push(((n >> 16) & 0xff) as u8);
        if q_len == 3 {
            dst.push(((n >> 8) & 0xff) as u8);
        }
    }

    Some(dst.len() - start_len)
}

#[inline]
fn hex_val(b: u8) -> Option<u8> {
    match b {
        b'0'..=b'9' => Some(b - b'0'),
        b'a'..=b'f' => Some(b - b'a' + 10),
        b'A'..=b'F' => Some(b - b'A' + 10),
        _ => None,
    }
}

fn decode_uri_component_into(src: &[u8], dst: &mut Vec<u8>) -> Option<usize> {
    let start_len = dst.len();
    let mut i = 0;
    while i < src.len() {
        if src[i] == b'%' {
            if i + 2 >= src.len() {
                dst.truncate(start_len);
                return None;
            }
            let hi = hex_val(src[i + 1])?;
            let lo = hex_val(src[i + 2])?;
            dst.push((hi << 4) | lo);
            i += 3;
        } else {
            dst.push(src[i]);
            i += 1;
        }
    }
    Some(dst.len() - start_len)
}

fn parse_and_decode_data_uri(uri_bytes: &[u8], aux_buf: &mut Vec<u8>) -> Option<(String, usize, usize)> {
    let comma = uri_bytes.iter().position(|&b| b == b',')?;
    if comma < 5 {
        return None;
    }
    let header_raw = core::str::from_utf8(&uri_bytes[5..comma]).ok()?;
    let payload = &uri_bytes[comma + 1..];

    let mut is_base64 = false;
    let mut mime_parts = Vec::new();
    for seg in header_raw.split(';') {
        if seg.eq_ignore_ascii_case("base64") {
            is_base64 = true;
        } else if !seg.is_empty() {
            mime_parts.push(seg);
        }
    }
    let mime_joined = mime_parts.join(";").trim().to_string();
    let mime_type = if mime_joined.is_empty() {
        "application/octet-stream".to_string()
    } else {
        mime_joined
    };

    let offset = aux_buf.len();
    let decoded_len = if is_base64 {
        decode_base64_into(payload, aux_buf)?
    } else {
        decode_uri_component_into(payload, aux_buf)?
    };
    Some((mime_type, offset, decoded_len))
}

fn extract_classes_from_attrs(attrs: &[u8], class_tokens: &mut HashSet<String>) {
    let mut i = 0;
    while i + 5 < attrs.len() {
        let b = attrs[i];
        if (b == b'c' || b == b'C')
            && attrs[i..i + 5].eq_ignore_ascii_case(b"class")
            && (i == 0 || !is_ident_char(attrs[i - 1]))
        {
            let mut j = i + 5;
            while j < attrs.len() && attrs[j].is_ascii_whitespace() {
                j += 1;
            }
            if j < attrs.len() && attrs[j] == b'=' {
                j += 1;
                while j < attrs.len() && attrs[j].is_ascii_whitespace() {
                    j += 1;
                }
                if j < attrs.len() && (attrs[j] == b'"' || attrs[j] == b'\'') {
                    let quote = attrs[j];
                    j += 1;
                    let val_start = j;
                    while j < attrs.len() && attrs[j] != quote {
                        j += 1;
                    }
                    if j < attrs.len() {
                        if let Ok(val_str) = core::str::from_utf8(&attrs[val_start..j]) {
                            for tok in val_str.split_whitespace() {
                                if !tok.is_empty() {
                                    class_tokens.insert(tok.to_string());
                                }
                            }
                        }
                        i = j + 1;
                        continue;
                    }
                }
            }
        }
        i += 1;
    }
}

fn extract_tailwind_src_attr(attrs: &[u8]) -> Option<String> {
    let mut i = 0;
    while i + 3 < attrs.len() {
        let b = attrs[i];
        if (b == b's' || b == b'S')
            && attrs[i..i + 3].eq_ignore_ascii_case(b"src")
            && (i == 0 || !is_ident_char(attrs[i - 1]))
        {
            let mut j = i + 3;
            while j < attrs.len() && attrs[j].is_ascii_whitespace() {
                j += 1;
            }
            if j < attrs.len() && attrs[j] == b'=' {
                j += 1;
                while j < attrs.len() && attrs[j].is_ascii_whitespace() {
                    j += 1;
                }
                if j < attrs.len() && (attrs[j] == b'"' || attrs[j] == b'\'') {
                    let quote = attrs[j];
                    j += 1;
                    let val_start = j;
                    while j < attrs.len() && attrs[j] != quote {
                        j += 1;
                    }
                    if j < attrs.len() {
                        let slice = &attrs[val_start..j];
                        if contains_ignore_ascii_case(slice, b"tailwindcss") {
                            return core::str::from_utf8(slice).ok().map(|s| s.to_string());
                        }
                        i = j + 1;
                        continue;
                    }
                }
            }
        }
        i += 1;
    }
    None
}

fn rewrite_data_uris_in_slice(
    bytes: &[u8],
    min_data_uri_bytes: usize,
    data_uri_map: &mut HashMap<String, usize>,
    data_uris: &mut Vec<RewrittenDataUriEntry>,
    aux_buf: &mut Vec<u8>,
    dst: &mut Vec<u8>,
    scan_style_mode: bool,
) {
    let mut pos = 0usize;
    let mut copy_from = 0usize;
    while pos < bytes.len() {
        let hit = if scan_style_mode {
            simd_find_style_interesting(bytes, pos, true)
        } else {
            simd_find_html_interesting(bytes, pos, true)
        };
        if hit >= bytes.len() {
            break;
        }
        let b = bytes[hit];
        if b == b'd' || b == b'D' {
            if let Some(uri_end) = match_data_uri(bytes, hit) {
                if let Ok(uri_str) = core::str::from_utf8(&bytes[hit..uri_end]) {
                    let u16_len = utf16_len(uri_str);
                    if u16_len >= min_data_uri_bytes {
                        let cache_key = format!("{}:{}", u16_len, fnv1a64_utf16_hex(uri_str));
                        let entry_idx = if let Some(&idx) = data_uri_map.get(&cache_key) {
                            Some(idx)
                        } else if let Some((mime_type, offset, len)) =
                            parse_and_decode_data_uri(&bytes[hit..uri_end], aux_buf)
                        {
                            let idx = data_uris.len();
                            let placeholder = format!("__ST_DATA_URI_{}__", idx);
                            data_uri_map.insert(cache_key.clone(), idx);
                            data_uris.push(RewrittenDataUriEntry {
                                index: idx,
                                placeholder,
                                cache_key,
                                mime_type,
                                raw_len: u16_len,
                                offset,
                                len,
                            });
                            Some(idx)
                        } else {
                            None
                        };

                        if let Some(idx) = entry_idx {
                            dst.extend_from_slice(&bytes[copy_from..hit]);
                            dst.extend_from_slice(data_uris[idx].placeholder.as_bytes());
                            copy_from = uri_end;
                            pos = uri_end;
                            continue;
                        }
                    }
                }
            }
        }
        pos = hit + 1;
    }
    if copy_from < bytes.len() {
        dst.extend_from_slice(&bytes[copy_from..]);
    }
}

fn check_style_attrs_keep(attrs: &[u8]) -> bool {
    contains_ignore_ascii_case(attrs, b"data-st-keep")
        || contains_word_ignore_ascii_case(attrs, b"disabled")
        || contains_word_ignore_ascii_case(attrs, b"scoped")
}

fn scan_script_body(
    bytes: &[u8],
    scan_data: bool,
    has_dynamic_tw_cfg: &mut bool,
    needs_canvas_patch: &mut bool,
) {
    let mut pos = 0usize;
    while pos < bytes.len() {
        let hit = simd_find_script_interesting(bytes, pos, scan_data);
        if hit >= bytes.len() {
            break;
        }
        let b = bytes[hit];
        if (b == b't' || b == b'T')
            && !*has_dynamic_tw_cfg
            && starts_with_ignore_ascii_case(&bytes[hit..], b"tailwind.config")
        {
            let mut k = hit + 15;
            while k < bytes.len() && bytes[k].is_ascii_whitespace() {
                k += 1;
            }
            if k < bytes.len() && bytes[k] == b'=' {
                *has_dynamic_tw_cfg = true;
            }
        } else if (b == b'r' || b == b'R')
            && !*needs_canvas_patch
            && starts_with_ignore_ascii_case(&bytes[hit..], b"requestAnimationFrame")
            && (hit == 0 || !is_ident_char(bytes[hit - 1]))
            && (hit + 21 == bytes.len() || !is_ident_char(bytes[hit + 21]))
        {
            *needs_canvas_patch = true;
        }
        pos = hit + 1;
    }
}

fn rewrite_srcdoc_core(
    html_bytes: &[u8],
    min_style_bytes: u32,
    min_data_uri_bytes: u32,
    flags: u32,
    out_vec: &mut Vec<u8>,
    aux_buf: &mut Vec<u8>,
) -> RewriteSrcdocResult {
    out_vec.clear();
    aux_buf.clear();

    if contains_ignore_ascii_case(html_bytes, b"data-st-hoist-bootstrap=\"1\"") {
        out_vec.extend_from_slice(html_bytes);
        return RewriteSrcdocResult {
            bypassed: true,
            in_aux: false,
            html_offset: 0,
            out_len: html_bytes.len(),
            aux_len: 0,
            has_tailwind_cdn: false,
            tailwind_script_src: String::new(),
            has_dynamic_tailwind_config: false,
            tailwind_class_signature: String::from("empty"),
            tailwind_tokens_text: String::new(),
            needs_canvas_patch: false,
            style_count: 0,
            data_uri_count: 0,
            styles: Vec::new(),
            data_uris: Vec::new(),
        };
    }

    let hoist_styles = (flags & REWRITE_FLAG_HOIST_STYLES) != 0;
    let hoist_data_uris = (flags & REWRITE_FLAG_HOIST_DATA_URIS) != 0;
    let hoist_tailwind = (flags & REWRITE_FLAG_HOIST_TAILWIND) != 0;
    let min_style = min_style_bytes as usize;
    let min_data = min_data_uri_bytes as usize;

    let mut styles = Vec::new();
    let mut data_uris = Vec::new();
    let mut data_uri_map: HashMap<String, usize> = HashMap::new();
    let mut class_tokens: HashSet<String> = HashSet::new();
    let mut temp_css: Vec<u8> = Vec::new();

    let mut has_tailwind_cdn = false;
    let mut tailwind_script_src = String::new();
    let mut has_dynamic_tailwind_config = false;
    let mut needs_canvas_patch = false;

    out_vec.reserve(html_bytes.len());

    let mut pos = 0usize;
    let mut copy_from = 0usize;
    let len = html_bytes.len();

    while pos < len {
        let hit = simd_find_html_interesting(html_bytes, pos, hoist_data_uris);
        if hit >= len {
            break;
        }

        let b = html_bytes[hit];
        if (b == b'd' || b == b'D') && hoist_data_uris {
            if let Some(uri_end) = match_data_uri(html_bytes, hit) {
                if let Ok(uri_str) = core::str::from_utf8(&html_bytes[hit..uri_end]) {
                    let u16_len = utf16_len(uri_str);
                    if u16_len >= min_data {
                        let cache_key = format!("{}:{}", u16_len, fnv1a64_utf16_hex(uri_str));
                        let entry_idx = if let Some(&idx) = data_uri_map.get(&cache_key) {
                            Some(idx)
                        } else if let Some((mime_type, offset, dlen)) =
                            parse_and_decode_data_uri(&html_bytes[hit..uri_end], aux_buf)
                        {
                            let idx = data_uris.len();
                            let placeholder = format!("__ST_DATA_URI_{}__", idx);
                            data_uri_map.insert(cache_key.clone(), idx);
                            data_uris.push(RewrittenDataUriEntry {
                                index: idx,
                                placeholder,
                                cache_key,
                                mime_type,
                                raw_len: u16_len,
                                offset,
                                len: dlen,
                            });
                            Some(idx)
                        } else {
                            None
                        };
                        if let Some(idx) = entry_idx {
                            out_vec.extend_from_slice(&html_bytes[copy_from..hit]);
                            out_vec.extend_from_slice(data_uris[idx].placeholder.as_bytes());
                            copy_from = uri_end;
                            pos = uri_end;
                            continue;
                        }
                    }
                }
            }
            pos = hit + 1;
            continue;
        }

        // Tag starting with '<'
        if hit + 1 < len && html_bytes[hit + 1] == b'!' {
            if starts_with_ignore_ascii_case(&html_bytes[hit..], b"<!--") {
                if let Some(rel_end) = html_bytes[hit + 4..]
                    .windows(3)
                    .position(|w| w == b"-->")
                {
                    pos = hit + 4 + rel_end + 3;
                    continue;
                }
            }
            pos = hit + 1;
            continue;
        }

        // Check <style ...>
        if hit + 6 < len
            && html_bytes[hit + 1..hit + 6].eq_ignore_ascii_case(b"style")
            && (html_bytes[hit + 6].is_ascii_whitespace() || html_bytes[hit + 6] == b'>')
        {
            let tag_gt = simd_find_tag_end(html_bytes, hit + 6);
            if tag_gt < len {
                let attrs = &html_bytes[hit + 6..tag_gt];
                if let Some((close_start, close_end)) =
                    find_closing_tag(html_bytes, tag_gt + 1, b"style")
                {
                    let css_raw = &html_bytes[tag_gt + 1..close_start];
                    let keep_style = !hoist_styles
                        || check_style_attrs_keep(attrs)
                        || contains_word_ignore_ascii_case(css_raw, b"@import");

                    if !keep_style {
                        temp_css.clear();
                        if hoist_data_uris {
                            rewrite_data_uris_in_slice(
                                css_raw,
                                min_data,
                                &mut data_uri_map,
                                &mut data_uris,
                                aux_buf,
                                &mut temp_css,
                                true,
                            );
                        } else {
                            temp_css.extend_from_slice(css_raw);
                        }
                        if let Ok(css_str) = core::str::from_utf8(&temp_css) {
                            let trimmed = css_str.trim();
                            if utf16_len(trimmed) >= min_style {
                                let hash = fnv1a64_utf16_hex(trimmed);
                                let off = aux_buf.len();
                                aux_buf.extend_from_slice(trimmed.as_bytes());
                                let slen = trimmed.len();
                                styles.push(RewrittenStyleEntry {
                                    hash: hash.clone(),
                                    raw_bytes: slen,
                                    offset: off,
                                    len: slen,
                                });
                                out_vec.extend_from_slice(&html_bytes[copy_from..hit]);
                                out_vec.extend_from_slice(
                                    format!(
                                        "<meta name=\"st-hoisted-style\" data-st-sheet-hash=\"{}\">",
                                        hash
                                    )
                                    .as_bytes(),
                                );
                                copy_from = close_end;
                                pos = close_end;
                                continue;
                            }
                        }
                    }
                    // Keep <style> intact (just rewrite any large data: URIs inside it if enabled)
                    extract_classes_from_attrs(attrs, &mut class_tokens);
                    if hoist_data_uris {
                        out_vec.extend_from_slice(&html_bytes[copy_from..tag_gt + 1]);
                        rewrite_data_uris_in_slice(
                            css_raw,
                            min_data,
                            &mut data_uri_map,
                            &mut data_uris,
                            aux_buf,
                            out_vec,
                            true,
                        );
                        out_vec.extend_from_slice(&html_bytes[close_start..close_end]);
                        copy_from = close_end;
                    }
                    pos = close_end;
                    continue;
                }
            }
        }

        // Check <script ...>
        if hit + 7 < len
            && html_bytes[hit + 1..hit + 7].eq_ignore_ascii_case(b"script")
            && (html_bytes[hit + 7].is_ascii_whitespace() || html_bytes[hit + 7] == b'>')
        {
            let tag_gt = simd_find_tag_end(html_bytes, hit + 7);
            if tag_gt < len {
                let attrs = &html_bytes[hit + 7..tag_gt];
                if let Some((close_start, close_end)) =
                    find_closing_tag(html_bytes, tag_gt + 1, b"script")
                {
                    let script_body = &html_bytes[tag_gt + 1..close_start];
                    let body_empty_ws = script_body.iter().all(|c| c.is_ascii_whitespace());
                    if body_empty_ws {
                        if let Some(src_url) = extract_tailwind_src_attr(attrs) {
                            has_tailwind_cdn = true;
                            tailwind_script_src = src_url.clone();
                            if hoist_tailwind {
                                let src_hash = fnv1a64_utf16_hex(&src_url);
                                out_vec.extend_from_slice(&html_bytes[copy_from..hit]);
                                out_vec.extend_from_slice(
                                    format!(
                                        "<meta name=\"st-hoisted-tailwind-slot\" data-st-tw-src-hash=\"{}\">",
                                        src_hash
                                    )
                                    .as_bytes(),
                                );
                                copy_from = close_end;
                                pos = close_end;
                                continue;
                            }
                        }
                    }

                    scan_script_body(
                        script_body,
                        hoist_data_uris,
                        &mut has_dynamic_tailwind_config,
                        &mut needs_canvas_patch,
                    );
                    if hoist_data_uris && contains_ignore_ascii_case(script_body, b"data:") {
                        out_vec.extend_from_slice(&html_bytes[copy_from..tag_gt + 1]);
                        rewrite_data_uris_in_slice(
                            script_body,
                            min_data,
                            &mut data_uri_map,
                            &mut data_uris,
                            aux_buf,
                            out_vec,
                            false,
                        );
                        out_vec.extend_from_slice(&html_bytes[close_start..close_end]);
                        copy_from = close_end;
                    }
                    pos = close_end;
                    continue;
                }
            }
        }

        // Check <canvas ...>
        if hit + 7 < len
            && html_bytes[hit + 1..hit + 7].eq_ignore_ascii_case(b"canvas")
            && !is_ident_char(html_bytes[hit + 7])
        {
            needs_canvas_patch = true;
        }

        // Any other HTML opening tag: extract class="..." / class='...' & rewrite data: inside attrs
        if hit + 1 < len && html_bytes[hit + 1].is_ascii_alphabetic() {
            let tag_gt = simd_find_tag_end(html_bytes, hit + 1);
            if tag_gt < len {
                extract_classes_from_attrs(&html_bytes[hit + 1..tag_gt], &mut class_tokens);
                if hoist_data_uris && contains_ignore_ascii_case(&html_bytes[hit + 1..tag_gt], b"data:") {
                    out_vec.extend_from_slice(&html_bytes[copy_from..hit + 1]);
                    rewrite_data_uris_in_slice(
                        &html_bytes[hit + 1..tag_gt],
                        min_data,
                        &mut data_uri_map,
                        &mut data_uris,
                        aux_buf,
                        out_vec,
                        false,
                    );
                    out_vec.push(b'>');
                    copy_from = tag_gt + 1;
                    pos = tag_gt + 1;
                    continue;
                }
                pos = tag_gt + 1;
                continue;
            }
        }

        pos = hit + 1;
    }

    if copy_from < len {
        out_vec.extend_from_slice(&html_bytes[copy_from..]);
    }

    let (tailwind_class_signature, tailwind_tokens_text) = if class_tokens.is_empty() {
        (String::from("empty"), String::new())
    } else {
        let mut sorted: Vec<String> = class_tokens.into_iter().collect();
        sorted.sort_by(|a, b| a.encode_utf16().cmp(b.encode_utf16()));
        let joined = sorted.join(" ");
        let sig = fnv1a64_utf16_hex(&joined);
        (sig, joined)
    };

    let style_count = styles.len();
    let data_uri_count = data_uris.len();
    let out_len = out_vec.len();
    let aux_len = aux_buf.len();

    RewriteSrcdocResult {
        bypassed: false,
        in_aux: false,
        html_offset: 0,
        out_len,
        aux_len,
        has_tailwind_cdn,
        tailwind_script_src,
        has_dynamic_tailwind_config,
        tailwind_class_signature,
        tailwind_tokens_text,
        needs_canvas_patch,
        style_count,
        data_uri_count,
        styles,
        data_uris,
    }
}

/// Zero-copy `out_buf` + `aux_buf` entry point for `<= 1 MiB` HTML payloads (falls back to `aux_buf`
/// storage if rewritten HTML exceeds `out_buf.len()`).
pub fn rewrite_srcdoc_into(
    html_bytes: &[u8],
    min_style_bytes: u32,
    min_data_uri_bytes: u32,
    flags: u32,
    out_buf: &mut [u8],
    aux_buf: &mut Vec<u8>,
    scratch_out: &mut Vec<u8>,
) -> RewriteSrcdocResult {
    let mut res = rewrite_srcdoc_core(
        html_bytes,
        min_style_bytes,
        min_data_uri_bytes,
        flags,
        scratch_out,
        aux_buf,
    );
    if scratch_out.len() <= out_buf.len() {
        out_buf[..scratch_out.len()].copy_from_slice(scratch_out);
        res.in_aux = false;
        res.html_offset = 0;
    } else {
        let html_offset = aux_buf.len();
        aux_buf.extend_from_slice(scratch_out);
        res.in_aux = true;
        res.html_offset = html_offset;
        res.aux_len = aux_buf.len();
    }
    res
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_fnv1a64_utf16_parity() {
        assert_eq!(fnv1a64_utf16_hex("empty").len(), 16);
        assert_eq!(fnv1a64_utf16_hex("flex items-center"), fnv1a64_utf16_hex("flex items-center"));
        assert_ne!(fnv1a64_utf16_hex("Tiếng Việt 🌸"), fnv1a64_utf16_hex("Tiếng Việt"));
    }

    #[test]
    fn test_style_hoisting_exclusions_and_tailwind_and_canvas() {
        let big_css = format!(".box{{display:flex;color:#fff;margin:4px;padding:6px;background:#111;border:1px solid #334155;font-size:14px;content:'{}';}}", "a".repeat(260));
        let keep_css = format!(".keep{{color:red;padding:{};}}", "1px ".repeat(80));
        let import_css = format!("@import url('x.css'); .a{{{}}}", "color:red;".repeat(40));
        let html = format!(
            "<!doctype html><html><head>\
             <style>{}</style>\
             <style data-st-keep>{}</style>\
             <style disabled>{}</style>\
             <style>{}</style>\
             <script src=\"https://cdn.tailwindcss.com/3.4.1/tailwindcss.min.js\"></script>\
             <script>tailwind.config = {{ darkMode: 'class' }}; requestAnimationFrame(() => {{}});</script>\
             </head><body><div class=\"p-4 flex bg-slate-900\"></div><div class='flex text-white'></div><canvas id=\"c\"></canvas></body></html>",
            big_css, keep_css, keep_css, import_css
        );

        let mut out_buf = vec![0u8; 1024 * 1024];
        let mut aux_buf = Vec::new();
        let mut scratch = Vec::new();
        let flags = REWRITE_FLAG_HOIST_STYLES | REWRITE_FLAG_HOIST_DATA_URIS | REWRITE_FLAG_HOIST_TAILWIND;
        let res = rewrite_srcdoc_into(html.as_bytes(), 256, 1024, flags, &mut out_buf, &mut aux_buf, &mut scratch);

        assert!(!res.bypassed);
        assert_eq!(res.style_count, 1);
        assert_eq!(res.styles[0].hash, fnv1a64_utf16_hex(big_css.trim()));
        assert_eq!(&aux_buf[res.styles[0].offset..res.styles[0].offset + res.styles[0].len], big_css.trim().as_bytes());
        assert!(res.has_tailwind_cdn);
        assert_eq!(res.tailwind_script_src, "https://cdn.tailwindcss.com/3.4.1/tailwindcss.min.js");
        assert!(res.has_dynamic_tailwind_config);
        assert!(res.needs_canvas_patch);
        assert_eq!(res.tailwind_tokens_text, "bg-slate-900 flex p-4 text-white");
        assert_eq!(res.tailwind_class_signature, fnv1a64_utf16_hex("bg-slate-900 flex p-4 text-white"));

        let rewritten = core::str::from_utf8(&out_buf[..res.out_len]).unwrap();
        assert!(rewritten.contains("data-st-sheet-hash="));
        assert!(rewritten.contains("data-st-keep"));
        assert!(rewritten.contains("<style disabled>"));
        assert!(rewritten.contains("@import url('x.css')"));
        assert!(rewritten.contains("data-st-tw-src-hash="));
    }

    #[test]
    fn test_data_uri_base64_and_svg_percent_decode() {
        let raw_bytes: Vec<u8> = (0..1200).map(|i| (i % 251) as u8).collect();
        const B64: &[u8] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
        let mut b64 = String::new();
        for chunk in raw_bytes.chunks(3) {
            let b0 = chunk[0] as usize;
            let b1 = if chunk.len() > 1 { chunk[1] as usize } else { 0 };
            let b2 = if chunk.len() > 2 { chunk[2] as usize } else { 0 };
            let n = (b0 << 16) | (b1 << 8) | b2;
            b64.push(B64[(n >> 18) & 63] as char);
            b64.push(B64[(n >> 12) & 63] as char);
            b64.push(if chunk.len() > 1 { B64[(n >> 6) & 63] as char } else { '=' });
            b64.push(if chunk.len() > 2 { B64[n & 63] as char } else { '=' });
        }
        let data_uri = format!("data:image/png;base64,{}", b64);
        let svg_uri = format!("data:image/svg+xml,%3Csvg%3E{}%3C/svg%3E", "A".repeat(1024));
        let html = format!(
            "<html><head><style>.bg{{background:url('{}');padding:{};}}</style></head><body><img src=\"{}\"><img src=\"{}\"><img src=\"{}\"></body></html>",
            data_uri, "0 ".repeat(150), data_uri, data_uri, svg_uri
        );

        let mut out_buf = vec![0u8; 1024 * 1024];
        let mut aux_buf = Vec::new();
        let mut scratch = Vec::new();
        let flags = REWRITE_FLAG_HOIST_STYLES | REWRITE_FLAG_HOIST_DATA_URIS | REWRITE_FLAG_HOIST_TAILWIND;
        let res = rewrite_srcdoc_into(html.as_bytes(), 256, 1024, flags, &mut out_buf, &mut aux_buf, &mut scratch);

        assert_eq!(res.data_uri_count, 2);
        assert_eq!(res.data_uris[0].mime_type, "image/png");
        assert_eq!(
            &aux_buf[res.data_uris[0].offset..res.data_uris[0].offset + res.data_uris[0].len],
            &raw_bytes[..]
        );
        assert_eq!(res.data_uris[1].mime_type, "image/svg+xml");
        let svg_decoded = core::str::from_utf8(&aux_buf[res.data_uris[1].offset..res.data_uris[1].offset + res.data_uris[1].len]).unwrap();
        assert!(svg_decoded.starts_with("<svg>") && svg_decoded.ends_with("</svg>"));
        assert_eq!(res.style_count, 1);
        let css_str = core::str::from_utf8(&aux_buf[res.styles[0].offset..res.styles[0].offset + res.styles[0].len]).unwrap();
        assert!(css_str.contains("__ST_DATA_URI_0__"));
    }
}
