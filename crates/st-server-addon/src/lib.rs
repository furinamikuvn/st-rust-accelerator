pub mod png_fast_extractor;
pub mod wal_chat_io;

#[cfg(not(test))]
use napi_derive::napi;

#[cfg(not(test))]
#[napi]
pub fn get_addon_version() -> String {
    "4.0.0".to_string()
}

pub fn addon_version() -> &'static str {
    "4.0.0"
}
