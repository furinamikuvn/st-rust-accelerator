extern crate napi_build;

use std::env;
use std::path::PathBuf;

fn main() {
    let target_os = env::var("CARGO_CFG_TARGET_OS").unwrap_or_default();
    let target_env = env::var("CARGO_CFG_TARGET_ENV").unwrap_or_default();

    if target_os == "windows" && target_env == "gnu" {
        if let Ok(manifest_dir) = env::var("CARGO_MANIFEST_DIR") {
            let libnode_dir = PathBuf::from(manifest_dir)
                .join("..")
                .join("..")
                .join("libnode");
            if libnode_dir.exists() {
                println!("cargo:rustc-link-search=native={}", libnode_dir.display());
            }
        }
    }

    napi_build::setup();
}
