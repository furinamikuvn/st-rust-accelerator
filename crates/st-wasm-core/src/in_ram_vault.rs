//! Fixed-cap In-Memory LZ4 Ring Arena (`<= 32 MiB`) for Zero-ROM v4 Worker storage (`in_ram_vault.rs`).
//! Uses 4 KiB slab pages grouped into lazily allocated 256 KiB super-blocks, an O(1) doubly-linked
//! LRU eviction ring, and zero-allocation `lz4_flex::block::compress_into` / `decompress_into`.
//! Guarantees `allocated_slab_bytes <= cap_bytes <= 32 MiB`, `used_pages + free_pages == total_pages`,
//! and zero heap / `memory.grow()` leaks across thousands of put/evict cycles.

use crate::constants::{
    CODEC_LZ4, CODEC_RAW_UTF8, RING_ARENA_PAGE_BYTES, RING_ARENA_SUPERBLOCK_BYTES,
    WORKER_ARENA_MAX_BYTES,
};
use serde::Serialize;
use std::collections::HashMap;
use xxhash_rust::xxh64::xxh64;

const NONE: u32 = u32::MAX;

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RingArenaStats {
    pub cap_bytes: usize,
    pub used_bytes: usize,
    pub raw_bytes_total: u64,
    pub allocated_slab_bytes: usize,
    pub page_size: usize,
    pub total_pages: usize,
    pub used_pages: usize,
    pub free_pages: usize,
    pub entry_count: usize,
    pub put_count: u64,
    pub get_hits: u64,
    pub get_misses: u64,
    pub dedup_hits: u64,
    pub evictions: u64,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RingPutResult {
    pub stored: bool,
    pub dedup_hit: bool,
    pub codec: u8,
    pub raw_bytes: usize,
    pub stored_bytes: usize,
    pub evicted_hashes: Vec<String>,
}

#[derive(Clone)]
struct ArenaSlot {
    hash64: u64,
    content_xxh64: u64,
    codec: u8,
    raw_len: usize,
    comp_len: usize,
    first_page: u32,
    lru_prev: u32,
    lru_next: u32,
}

impl Default for ArenaSlot {
    fn default() -> Self {
        Self {
            hash64: 0,
            content_xxh64: 0,
            codec: CODEC_RAW_UTF8,
            raw_len: 0,
            comp_len: 0,
            first_page: NONE,
            lru_prev: NONE,
            lru_next: NONE,
        }
    }
}

pub struct InRamRingArena {
    cap_bytes: usize,
    max_pages: usize,
    pages_per_superblock: usize,
    superblocks: Vec<Box<[u8]>>,
    next_page: Vec<u32>,
    free_page_head: u32,
    total_pages: usize,
    used_pages: usize,

    slots: Vec<ArenaSlot>,
    free_slot_head: u32,
    index: HashMap<u64, u32>,
    lru_head: u32,
    lru_tail: u32,

    used_bytes: usize,
    raw_bytes_total: u64,
    put_count: u64,
    get_hits: u64,
    get_misses: u64,
    dedup_hits: u64,
    evictions: u64,
}

impl InRamRingArena {
    pub fn new(cap_bytes: usize) -> Self {
        let mut arena = Self {
            cap_bytes: WORKER_ARENA_MAX_BYTES,
            max_pages: WORKER_ARENA_MAX_BYTES / RING_ARENA_PAGE_BYTES,
            pages_per_superblock: RING_ARENA_SUPERBLOCK_BYTES / RING_ARENA_PAGE_BYTES,
            superblocks: Vec::new(),
            next_page: Vec::new(),
            free_page_head: NONE,
            total_pages: 0,
            used_pages: 0,
            slots: Vec::new(),
            free_slot_head: NONE,
            index: HashMap::new(),
            lru_head: NONE,
            lru_tail: NONE,
            used_bytes: 0,
            raw_bytes_total: 0,
            put_count: 0,
            get_hits: 0,
            get_misses: 0,
            dedup_hits: 0,
            evictions: 0,
        };
        arena.init(cap_bytes);
        arena
    }

    pub fn init(&mut self, requested_cap_bytes: usize) {
        let clamped = requested_cap_bytes
            .max(RING_ARENA_PAGE_BYTES)
            .min(WORKER_ARENA_MAX_BYTES);
        let max_pages = (clamped / RING_ARENA_PAGE_BYTES).max(1);
        let aligned_cap = max_pages * RING_ARENA_PAGE_BYTES;

        self.clear();
        self.superblocks.clear();
        self.next_page.clear();
        self.free_page_head = NONE;
        self.total_pages = 0;
        self.used_pages = 0;
        self.slots.clear();
        self.free_slot_head = NONE;
        self.index.clear();
        self.lru_head = NONE;
        self.lru_tail = NONE;

        self.cap_bytes = aligned_cap;
        self.max_pages = max_pages;
        self.pages_per_superblock = (RING_ARENA_SUPERBLOCK_BYTES / RING_ARENA_PAGE_BYTES).max(1);

        self.used_bytes = 0;
        self.raw_bytes_total = 0;
        self.put_count = 0;
        self.get_hits = 0;
        self.get_misses = 0;
        self.dedup_hits = 0;
        self.evictions = 0;
    }

    fn allocated_slab_bytes(&self) -> usize {
        self.total_pages * RING_ARENA_PAGE_BYTES
    }

    fn free_pages(&self) -> usize {
        self.total_pages.saturating_sub(self.used_pages)
    }

    fn grow_one_superblock(&mut self) -> bool {
        if self.total_pages >= self.max_pages {
            return false;
        }
        let add_pages = (self.max_pages - self.total_pages).min(self.pages_per_superblock);
        if add_pages == 0 {
            return false;
        }
        let block = vec![0u8; add_pages * RING_ARENA_PAGE_BYTES].into_boxed_slice();
        self.superblocks.push(block);

        let base_page = self.total_pages as u32;
        self.next_page.reserve(add_pages);
        for offset in 0..add_pages {
            let p = base_page + offset as u32;
            self.next_page.push(self.free_page_head);
            self.free_page_head = p;
        }
        self.total_pages += add_pages;
        true
    }

    fn alloc_pages(&mut self, count: usize) -> Result<u32, String> {
        if count == 0 {
            return Ok(NONE);
        }
        if count > self.max_pages {
            return Err(format!(
                "MEMORY_LIMIT_EXCEEDED: payload requires {} pages ({} B) > arena max {} pages",
                count,
                count * RING_ARENA_PAGE_BYTES,
                self.max_pages
            ));
        }
        while self.free_pages() < count {
            if !self.grow_one_superblock() {
                break;
            }
        }
        if self.free_pages() < count {
            return Err("MEMORY_LIMIT_EXCEEDED: insufficient free slab pages".to_string());
        }

        let mut head = NONE;
        let mut tail = NONE;
        for _ in 0..count {
            let p = self.free_page_head;
            if p == NONE {
                // Should never happen given free_pages() >= count check
                self.free_page_chain(head);
                return Err("Internal slab free-list corruption".to_string());
            }
            self.free_page_head = self.next_page[p as usize];
            self.next_page[p as usize] = NONE;
            self.used_pages += 1;
            if head == NONE {
                head = p;
                tail = p;
            } else {
                self.next_page[tail as usize] = p;
                tail = p;
            }
        }
        Ok(head)
    }

    fn free_page_chain(&mut self, mut head: u32) {
        while head != NONE {
            let next = self.next_page[head as usize];
            self.next_page[head as usize] = self.free_page_head;
            self.free_page_head = head;
            self.used_pages = self.used_pages.saturating_sub(1);
            head = next;
        }
    }

    fn alloc_slot(&mut self) -> u32 {
        if self.free_slot_head != NONE {
            let idx = self.free_slot_head;
            self.free_slot_head = self.slots[idx as usize].lru_next;
            self.slots[idx as usize] = ArenaSlot::default();
            return idx;
        }
        let idx = self.slots.len() as u32;
        self.slots.push(ArenaSlot::default());
        idx
    }

    fn recycle_slot(&mut self, idx: u32) {
        self.slots[idx as usize] = ArenaSlot::default();
        self.slots[idx as usize].lru_next = self.free_slot_head;
        self.free_slot_head = idx;
    }

    fn unlink_lru(&mut self, idx: u32) {
        let prev = self.slots[idx as usize].lru_prev;
        let next = self.slots[idx as usize].lru_next;
        if prev != NONE {
            self.slots[prev as usize].lru_next = next;
        } else if self.lru_head == idx {
            self.lru_head = next;
        }
        if next != NONE {
            self.slots[next as usize].lru_prev = prev;
        } else if self.lru_tail == idx {
            self.lru_tail = prev;
        }
        self.slots[idx as usize].lru_prev = NONE;
        self.slots[idx as usize].lru_next = NONE;
    }

    fn link_lru_head(&mut self, idx: u32) {
        let old_head = self.lru_head;
        self.slots[idx as usize].lru_prev = NONE;
        self.slots[idx as usize].lru_next = old_head;
        if old_head != NONE {
            self.slots[old_head as usize].lru_prev = idx;
        } else {
            self.lru_tail = idx;
        }
        self.lru_head = idx;
    }

    fn touch_lru(&mut self, idx: u32) {
        if self.lru_head == idx {
            return;
        }
        self.unlink_lru(idx);
        self.link_lru_head(idx);
    }

    fn write_to_pages(&mut self, first_page: u32, data: &[u8]) {
        let mut p = first_page;
        let mut offset = 0usize;
        let ps = RING_ARENA_PAGE_BYTES;
        let pps = self.pages_per_superblock;
        while p != NONE && offset < data.len() {
            let take = (data.len() - offset).min(ps);
            let sb_idx = (p as usize) / pps;
            let sb_off = ((p as usize) % pps) * ps;
            self.superblocks[sb_idx][sb_off..sb_off + take]
                .copy_from_slice(&data[offset..offset + take]);
            offset += take;
            p = self.next_page[p as usize];
        }
    }

    fn read_from_pages(&self, first_page: u32, total_len: usize, dst: &mut [u8]) {
        let mut p = first_page;
        let mut offset = 0usize;
        let ps = RING_ARENA_PAGE_BYTES;
        let pps = self.pages_per_superblock;
        while p != NONE && offset < total_len {
            let take = (total_len - offset).min(ps);
            let sb_idx = (p as usize) / pps;
            let sb_off = ((p as usize) % pps) * ps;
            dst[offset..offset + take]
                .copy_from_slice(&self.superblocks[sb_idx][sb_off..sb_off + take]);
            offset += take;
            p = self.next_page[p as usize];
        }
    }

    fn evict_slot(&mut self, idx: u32) -> (u64, usize) {
        let hash64 = self.slots[idx as usize].hash64;
        let comp_len = self.slots[idx as usize].comp_len;
        let raw_len = self.slots[idx as usize].raw_len;
        let first_page = self.slots[idx as usize].first_page;

        self.unlink_lru(idx);
        self.index.remove(&hash64);
        self.free_page_chain(first_page);
        self.used_bytes = self.used_bytes.saturating_sub(comp_len);
        self.raw_bytes_total = self.raw_bytes_total.saturating_sub(raw_len as u64);
        self.evictions += 1;
        self.recycle_slot(idx);
        (hash64, comp_len)
    }

    fn ensure_capacity_for(
        &mut self,
        needed_pages: usize,
        needed_bytes: usize,
    ) -> Result<Vec<String>, String> {
        if needed_bytes > self.cap_bytes || needed_pages > self.max_pages {
            return Err(format!(
                "MEMORY_LIMIT_EXCEEDED: entry {} bytes ({} pages) exceeds arena cap {} bytes",
                needed_bytes, needed_pages, self.cap_bytes
            ));
        }

        // Grow lazy super-blocks up to cap before evicting live items
        while self.free_pages() < needed_pages && self.total_pages < self.max_pages {
            if !self.grow_one_superblock() {
                break;
            }
        }

        let mut evicted_hashes = Vec::new();
        while (self.free_pages() < needed_pages || self.used_bytes + needed_bytes > self.cap_bytes)
            && self.lru_tail != NONE
        {
            let victim = self.lru_tail;
            let (ev_hash, _) = self.evict_slot(victim);
            evicted_hashes.push(format!("{:016x}", ev_hash));
        }

        if self.free_pages() < needed_pages || self.used_bytes + needed_bytes > self.cap_bytes {
            return Err("MEMORY_LIMIT_EXCEEDED: unable to reclaim space in Ring Arena".to_string());
        }

        Ok(evicted_hashes)
    }

    /// Compresses `raw` via zero-alloc LZ4 into `scratch_out` (falling back to `CODEC_RAW_UTF8`
    /// when incompressible) and stores the slab chain inside the `<= 32 MiB` Ring Arena.
    pub fn put_raw(
        &mut self,
        hash64: u64,
        _flags: u8,
        raw: &[u8],
        scratch_out: &mut [u8],
    ) -> Result<RingPutResult, String> {
        if let Some(&existing_idx) = self.index.get(&hash64) {
            self.touch_lru(existing_idx);
            self.dedup_hits += 1;
            let slot = &self.slots[existing_idx as usize];
            return Ok(RingPutResult {
                stored: true,
                dedup_hit: true,
                codec: slot.codec,
                raw_bytes: slot.raw_len,
                stored_bytes: slot.comp_len,
                evicted_hashes: Vec::new(),
            });
        }

        let content_xxh64 = xxh64(raw, 0);
        let mut heap_comp: Option<Vec<u8>> = None;
        let mut chosen_codec = CODEC_RAW_UTF8;
        let mut comp_len = raw.len();

        if raw.len() >= 32 {
            if raw.len() <= scratch_out.len() {
                if let Ok(n) = lz4_flex::block::compress_into(raw, scratch_out) {
                    if n < raw.len() {
                        chosen_codec = CODEC_LZ4;
                        comp_len = n;
                    }
                }
            } else {
                let comp = lz4_flex::block::compress(raw);
                if comp.len() < raw.len() {
                    chosen_codec = CODEC_LZ4;
                    comp_len = comp.len();
                    heap_comp = Some(comp);
                }
            }
        }

        let needed_pages = if comp_len == 0 {
            1
        } else {
            (comp_len + RING_ARENA_PAGE_BYTES - 1) / RING_ARENA_PAGE_BYTES
        };

        let evicted_hashes = self.ensure_capacity_for(needed_pages, comp_len)?;
        let first_page = self.alloc_pages(needed_pages)?;
        let payload: &[u8] = if chosen_codec == CODEC_RAW_UTF8 {
            raw
        } else if let Some(ref v) = heap_comp {
            v.as_slice()
        } else {
            &scratch_out[..comp_len]
        };

        self.write_to_pages(first_page, payload);

        let slot_idx = self.alloc_slot();
        self.slots[slot_idx as usize] = ArenaSlot {
            hash64,
            content_xxh64,
            codec: chosen_codec,
            raw_len: raw.len(),
            comp_len,
            first_page,
            lru_prev: NONE,
            lru_next: NONE,
        };
        self.link_lru_head(slot_idx);
        self.index.insert(hash64, slot_idx);
        self.used_bytes += comp_len;
        self.raw_bytes_total += raw.len() as u64;
        self.put_count += 1;

        Ok(RingPutResult {
            stored: true,
            dedup_hit: false,
            codec: chosen_codec,
            raw_bytes: raw.len(),
            stored_bytes: comp_len,
            evicted_hashes,
        })
    }

    /// Stores already-encoded bytes (e.g. `.stv3` frame container from `MemoryStv3Backend`) directly
    /// in the Ring Arena slabs without double-compressing.
    pub fn put_stored(
        &mut self,
        hash64: u64,
        _flags: u8,
        precompressed: &[u8],
    ) -> Result<RingPutResult, String> {
        if let Some(&existing_idx) = self.index.get(&hash64) {
            self.touch_lru(existing_idx);
            self.dedup_hits += 1;
            let slot = &self.slots[existing_idx as usize];
            return Ok(RingPutResult {
                stored: true,
                dedup_hit: true,
                codec: slot.codec,
                raw_bytes: slot.raw_len,
                stored_bytes: slot.comp_len,
                evicted_hashes: Vec::new(),
            });
        }

        let content_xxh64 = xxh64(precompressed, 0);
        let comp_len = precompressed.len();
        let needed_pages = if comp_len == 0 {
            1
        } else {
            (comp_len + RING_ARENA_PAGE_BYTES - 1) / RING_ARENA_PAGE_BYTES
        };

        let evicted_hashes = self.ensure_capacity_for(needed_pages, comp_len)?;
        let first_page = self.alloc_pages(needed_pages)?;
        self.write_to_pages(first_page, precompressed);

        let slot_idx = self.alloc_slot();
        self.slots[slot_idx as usize] = ArenaSlot {
            hash64,
            content_xxh64,
            codec: CODEC_RAW_UTF8,
            raw_len: comp_len,
            comp_len,
            first_page,
            lru_prev: NONE,
            lru_next: NONE,
        };
        self.link_lru_head(slot_idx);
        self.index.insert(hash64, slot_idx);
        self.used_bytes += comp_len;
        self.raw_bytes_total += comp_len as u64;
        self.put_count += 1;

        Ok(RingPutResult {
            stored: true,
            dedup_hit: false,
            codec: CODEC_RAW_UTF8,
            raw_bytes: comp_len,
            stored_bytes: comp_len,
            evicted_hashes,
        })
    }

    /// Zero-allocation retrieval for `<= out_buf.len()` entries: decompresses directly into `out_buf`
    /// using `tmp_comp` as scratch and verifies xxHash64 integrity.
    pub fn get_raw_into(
        &mut self,
        hash64: u64,
        tmp_comp: &mut [u8],
        out_buf: &mut [u8],
    ) -> Result<Option<usize>, String> {
        let slot_idx = match self.index.get(&hash64).copied() {
            Some(idx) => idx,
            None => {
                self.get_misses += 1;
                return Ok(None);
            }
        };

        self.touch_lru(slot_idx);
        self.get_hits += 1;

        let (codec, raw_len, comp_len, first_page, expected_xxh64) = {
            let s = &self.slots[slot_idx as usize];
            (s.codec, s.raw_len, s.comp_len, s.first_page, s.content_xxh64)
        };

        if raw_len > out_buf.len() {
            return Err(format!(
                "MEMORY_LIMIT_EXCEEDED: ring entry raw_len {} exceeds out_buf {}",
                raw_len,
                out_buf.len()
            ));
        }

        if codec == CODEC_RAW_UTF8 {
            self.read_from_pages(first_page, raw_len, out_buf);
        } else if codec == CODEC_LZ4 {
            if comp_len <= tmp_comp.len() {
                self.read_from_pages(first_page, comp_len, tmp_comp);
                let dec_len = lz4_flex::block::decompress_into(
                    &tmp_comp[..comp_len],
                    &mut out_buf[..raw_len],
                )
                .map_err(|e| format!("Ring Arena LZ4 decode error: {}", e))?;
                if dec_len != raw_len {
                    return Err(format!(
                        "Ring Arena LZ4 length mismatch: {} != {}",
                        dec_len, raw_len
                    ));
                }
            } else {
                let mut tmp = vec![0u8; comp_len];
                self.read_from_pages(first_page, comp_len, &mut tmp);
                let dec_len = lz4_flex::block::decompress_into(&tmp, &mut out_buf[..raw_len])
                    .map_err(|e| format!("Ring Arena LZ4 decode error: {}", e))?;
                if dec_len != raw_len {
                    return Err(format!(
                        "Ring Arena LZ4 length mismatch: {} != {}",
                        dec_len, raw_len
                    ));
                }
            }
        } else {
            return Err(format!("Unsupported Ring Arena codec {}", codec));
        }

        let actual = xxh64(&out_buf[..raw_len], 0);
        if actual != expected_xxh64 {
            return Err(format!(
                "CHECKSUM_MISMATCH: ring entry {:016x} corrupted (expected {:016x}, got {:016x})",
                hash64, expected_xxh64, actual
            ));
        }

        Ok(Some(raw_len))
    }

    pub fn get_raw_vec(&mut self, hash64: u64) -> Result<Option<Vec<u8>>, String> {
        let slot_idx = match self.index.get(&hash64).copied() {
            Some(idx) => idx,
            None => {
                self.get_misses += 1;
                return Ok(None);
            }
        };

        self.touch_lru(slot_idx);
        self.get_hits += 1;

        let (codec, raw_len, comp_len, first_page, expected_xxh64) = {
            let s = &self.slots[slot_idx as usize];
            (s.codec, s.raw_len, s.comp_len, s.first_page, s.content_xxh64)
        };

        let out = if codec == CODEC_RAW_UTF8 {
            let mut buf = vec![0u8; raw_len];
            self.read_from_pages(first_page, raw_len, &mut buf);
            buf
        } else if codec == CODEC_LZ4 {
            let mut comp = vec![0u8; comp_len];
            self.read_from_pages(first_page, comp_len, &mut comp);
            let dec = lz4_flex::block::decompress(&comp, raw_len)
                .map_err(|e| format!("Ring Arena LZ4 decode error: {}", e))?;
            if dec.len() != raw_len {
                return Err(format!(
                    "Ring Arena LZ4 length mismatch: {} != {}",
                    dec.len(),
                    raw_len
                ));
            }
            dec
        } else {
            return Err(format!("Unsupported Ring Arena codec {}", codec));
        };

        let actual = xxh64(&out, 0);
        if actual != expected_xxh64 {
            return Err(format!(
                "CHECKSUM_MISMATCH: ring entry {:016x} corrupted",
                hash64
            ));
        }
        Ok(Some(out))
    }

    pub fn get_stored_vec(&mut self, hash64: u64) -> Option<Vec<u8>> {
        let slot_idx = match self.index.get(&hash64).copied() {
            Some(idx) => idx,
            None => {
                self.get_misses += 1;
                return None;
            }
        };
        self.touch_lru(slot_idx);
        self.get_hits += 1;
        let (comp_len, first_page) = {
            let s = &self.slots[slot_idx as usize];
            (s.comp_len, s.first_page)
        };
        let mut buf = vec![0u8; comp_len];
        self.read_from_pages(first_page, comp_len, &mut buf);
        Some(buf)
    }

    pub fn evict_hash(&mut self, hash64: u64) -> u32 {
        if let Some(&slot_idx) = self.index.get(&hash64) {
            let (_, freed) = self.evict_slot(slot_idx);
            return freed as u32;
        }
        0
    }

    pub fn clear(&mut self) {
        let active_indices: Vec<u32> = self.index.values().copied().collect();
        for idx in active_indices {
            let first_page = self.slots[idx as usize].first_page;
            self.free_page_chain(first_page);
            self.recycle_slot(idx);
        }
        self.index.clear();
        self.lru_head = NONE;
        self.lru_tail = NONE;
        self.used_bytes = 0;
        self.raw_bytes_total = 0;
    }

    pub fn stats(&self) -> RingArenaStats {
        RingArenaStats {
            cap_bytes: self.cap_bytes,
            used_bytes: self.used_bytes,
            raw_bytes_total: self.raw_bytes_total,
            allocated_slab_bytes: self.allocated_slab_bytes(),
            page_size: RING_ARENA_PAGE_BYTES,
            total_pages: self.total_pages,
            used_pages: self.used_pages,
            free_pages: self.free_pages(),
            entry_count: self.index.len(),
            put_count: self.put_count,
            get_hits: self.get_hits,
            get_misses: self.get_misses,
            dedup_hits: self.dedup_hits,
            evictions: self.evictions,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_ring_arena_roundtrip_and_incompressible() {
        let mut arena = InRamRingArena::new(512 * 1024);
        let mut scratch = vec![0u8; 1024 * 1024];
        let mut tmp = vec![0u8; 1024 * 1024];
        let mut out = vec![0u8; 1024 * 1024];

        let json_payload = "{\"hp\":100,\"lore\":\"Mondstadt Archon Liyue Fontaine \"}".repeat(200);
        let h1 = xxh64(json_payload.as_bytes(), 0);
        let r1 = arena
            .put_raw(h1, 0, json_payload.as_bytes(), &mut scratch)
            .unwrap();
        assert!(r1.stored);
        assert!(!r1.dedup_hit);
        assert_eq!(r1.codec, CODEC_LZ4);
        assert!(r1.stored_bytes < r1.raw_bytes);

        let r1_dup = arena
            .put_raw(h1, 0, json_payload.as_bytes(), &mut scratch)
            .unwrap();
        assert!(r1_dup.dedup_hit);

        let got_len = arena.get_raw_into(h1, &mut tmp, &mut out).unwrap().unwrap();
        assert_eq!(&out[..got_len], json_payload.as_bytes());

        // Incompressible pseudo-random bytes -> falls back to CODEC_RAW_UTF8
        let mut rnd = vec![0u8; 8192];
        let mut x: u64 = 0x9e3779b97f4a7c15;
        for b in rnd.iter_mut() {
            x ^= x << 13;
            x ^= x >> 7;
            x ^= x << 17;
            *b = (x & 0xff) as u8;
        }
        let h2 = xxh64(&rnd, 0);
        let r2 = arena.put_raw(h2, 0, &rnd, &mut scratch).unwrap();
        assert_eq!(r2.codec, CODEC_RAW_UTF8);
        let got_rnd = arena.get_raw_vec(h2).unwrap().unwrap();
        assert_eq!(got_rnd, rnd);
    }

    #[test]
    fn test_ring_arena_1000_cycles_zero_slab_leak() {
        let cap = 256 * 1024;
        let mut arena = InRamRingArena::new(cap);
        let mut scratch = vec![0u8; 256 * 1024];
        let mut tmp = vec![0u8; 256 * 1024];
        let mut out = vec![0u8; 256 * 1024];

        let mut slab_after_warmup = 0usize;
        for i in 0..1000u64 {
            let mut buf = format!("{{\"idx\":{},\"pad\":\"{}\"}}", i, "A".repeat(4000)).into_bytes();
            // Mix in incompressible tail so each entry takes ~6-12 KiB
            let mut x = i.wrapping_mul(0x517cc1b727220a95).wrapping_add(1);
            for _ in 0..2048 {
                x ^= x << 13;
                x ^= x >> 7;
                x ^= x << 17;
                buf.push((x & 0xff) as u8);
            }
            let h = xxh64(&buf, 0);
            arena.put_raw(h, 0, &buf, &mut scratch).unwrap();

            let len = arena.get_raw_into(h, &mut tmp, &mut out).unwrap().unwrap();
            assert_eq!(&out[..len], &buf[..]);

            let st = arena.stats();
            assert!(st.used_bytes <= st.cap_bytes);
            assert!(st.allocated_slab_bytes <= st.cap_bytes);
            assert_eq!(st.used_pages + st.free_pages, st.total_pages);
            if i == 100 {
                slab_after_warmup = st.allocated_slab_bytes;
            }
            if i > 100 {
                assert_eq!(st.allocated_slab_bytes, slab_after_warmup);
            }
        }

        let st = arena.stats();
        assert!(st.evictions > 900, "expected > 900 evictions, got {}", st.evictions);

        // Explicit evict_hash & clear must return 100% of pages to free_pages
        arena.clear();
        let cleared = arena.stats();
        assert_eq!(cleared.used_pages, 0);
        assert_eq!(cleared.used_bytes, 0);
        assert_eq!(cleared.entry_count, 0);
        assert_eq!(cleared.free_pages, cleared.total_pages);
    }

    #[test]
    fn test_ring_arena_hard_cap_32mib_and_evict_hash() {
        let mut arena = InRamRingArena::new(64 * 1024 * 1024);
        assert_eq!(arena.stats().cap_bytes, WORKER_ARENA_MAX_BYTES);

        let payload = b"hello world ring arena".repeat(500);
        let h = xxh64(&payload, 0);
        arena.put_stored(h, 0, &payload).unwrap();
        assert!(arena.get_stored_vec(h).is_some());
        let freed = arena.evict_hash(h);
        assert_eq!(freed as usize, payload.len());
        assert!(arena.get_stored_vec(h).is_none());
        assert_eq!(arena.stats().used_pages, 0);
    }
}
