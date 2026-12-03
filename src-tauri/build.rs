use std::{env, fs, path::Path};

// TEMPORARY: the old save-file HMAC key, now verify-only (see `old_mac` in save_sign.rs). Saves are
// signed by the device's Secure Enclave key; this key only lets saves from v0.3.16 and earlier be
// checked before they are taken over. Remove it together with the "hmac" case in `check_save`.
// Release builds take it from PET_SAVE_KEY (64 hex chars; a CI secret — the repo is public, so it
// must never be committed). Without it, the public dev key is used, which protects nothing.
const DEV_KEY: &str = "6465736b746f702d7065742d6465762d6b65792d6e6f742d612d736563726574";

fn main() {
    println!("cargo:rerun-if-env-changed=PET_SAVE_KEY");
    let key_hex = match env::var("PET_SAVE_KEY") {
        Ok(k) if k.trim().len() == 64 => k.trim().to_string(),
        _ => {
            if env::var("PROFILE").as_deref() == Ok("release") {
                println!("cargo:warning=PET_SAVE_KEY not set: this release checks old saves against the public dev key");
            }
            DEV_KEY.to_string()
        }
    };
    let key: Vec<u8> = (0..32).map(|i| u8::from_str_radix(&key_hex[i * 2..i * 2 + 2], 16).expect("PET_SAVE_KEY must be hex")).collect();
    // Store it split in two XOR halves (mask changes every build), so the key never sits in the
    // binary as one contiguous blob. Speed bump only: a disassembler or debugger still finds it.
    let mut seed = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos() as u64 | 1;
    let mask: Vec<u8> = (0..32)
        .map(|_| {
            seed ^= seed << 13;
            seed ^= seed >> 7;
            seed ^= seed << 17;
            (seed >> 24) as u8
        })
        .collect();
    let a: Vec<u8> = key.iter().zip(&mask).map(|(k, m)| k ^ m).collect();
    let out = env::var("OUT_DIR").unwrap();
    fs::write(Path::new(&out).join("save_key_a.bin"), a).unwrap();
    fs::write(Path::new(&out).join("save_key_b.bin"), mask).unwrap();
    tauri_build::build()
}
