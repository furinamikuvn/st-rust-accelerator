//! ST-Rust-Accelerator WebAssembly Core (`4.0.0-p17-simd`)
//! Fixed-memory Streaming JSON Scrubber, In-Memory LZ4 Ring Arena (`<= 32 MiB`),
//! and Single-Pass `simd128` HTML/CSS/Base64 Rewriter.

pub mod arena;
pub mod constants;
pub mod in_ram_vault;
pub mod simd_html_rewriter;
pub mod streaming_scrubber;
pub mod stv3_codec;

use wasm_bindgen::prelude::*;

#[wasm_bindgen]
pub fn get_wasm_core_version() -> String {
    constants::WASM_CORE_VERSION.to_string()
}
