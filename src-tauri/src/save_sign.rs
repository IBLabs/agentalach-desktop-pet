//! Signed saves. The save file is
//! `{"save": "<game json>", "alg": "p256", "pub": "<hex>", "sig": "<hex>"}`:
//! an ECDSA P-256 signature (DER) over the game JSON, made by a key that was generated inside this
//! Mac's Secure Enclave (Apple silicon, T2 Intel) and never leaves it. What we keep on disk is the
//! enclave's wrapped handle to that key, useless on any other Mac. There is no fallback: without a
//! Secure Enclave the key can't be opened and saves are neither loaded nor written.
//!
//! The trusted public key is never read from disk: it is derived from the device key each launch, and
//! the `pub` in the save file only serves to tell "signed by another device" apart from "edited".
//! See "Signed saves" in the README for what this does and does not protect against.

use hmac::{Hmac, Mac};
use p256::ecdsa::{signature::Verifier as _, Signature, VerifyingKey};
use sha2::Sha256;
use std::{fs, path::Path};

/// Signed bytes = this prefix + the game JSON, so the key can't be tricked into signing anything else.
const DOMAIN: &[u8] = b"desktop-pet save v2\n";

fn verify(public: &[u8], msg: &[u8], sig_der: &[u8]) -> bool {
    let (Ok(key), Ok(sig)) = (VerifyingKey::from_sec1_bytes(public), Signature::from_der(sig_der)) else {
        return false;
    };
    key.verify(msg, &sig).is_ok()
}

fn message(json: &str) -> Vec<u8> {
    [DOMAIN, json.as_bytes()].concat()
}

// ---- the old HMAC key: verify-only, TEMPORARY ---------------------------------------------------
// Saves up to v0.3.16 were `{"save", "sig": hex HMAC-SHA256}` under a key baked in at build time
// (build.rs, PET_SAVE_KEY). Nothing is signed with it any more; it stays only so those saves can be
// checked before they are taken over by the device key. Delete this block, the "hmac" case in
// `check_save`, the key embedding in build.rs and PET_SAVE_KEY in release.yml once players have updated.
const OLD_KEY_A: &[u8] = include_bytes!(concat!(env!("OUT_DIR"), "/save_key_a.bin"));
const OLD_KEY_B: &[u8] = include_bytes!(concat!(env!("OUT_DIR"), "/save_key_b.bin"));

fn old_mac(json: &str) -> Hmac<Sha256> {
    let key: Vec<u8> = OLD_KEY_A.iter().zip(OLD_KEY_B).map(|(a, b)| a ^ b).collect();
    let mut mac = Hmac::<Sha256>::new_from_slice(&key).expect("any key length works");
    mac.update(json.as_bytes());
    mac
}

// ---- the device key file: {"key": "<hex>", "sealed": bool} ---------------------------------------
// `key` is the enclave's wrapped handle. `sealed` flips to true once this install has written a
// save with the device key; from then on saves in the old HMAC format are no longer taken over.

pub struct DeviceKey {
    pub key: enclave::Key,
    pub sealed: bool,
}

fn read_key_file(path: &Path) -> Option<(Vec<u8>, bool)> {
    let v: serde_json::Value = serde_json::from_str(&fs::read_to_string(path).ok()?).ok()?;
    let key = hex::decode(v.get("key")?.as_str()?).ok()?;
    Some((key, v.get("sealed").and_then(|s| s.as_bool()).unwrap_or(false)))
}

fn write_key_file(path: &Path, key: &[u8], sealed: bool) -> Result<(), String> {
    let text = serde_json::json!({ "key": hex::encode(key), "sealed": sealed }).to_string();
    let tmp = path.with_extension("json.tmp");
    fs::write(&tmp, text).map_err(|e| e.to_string())?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = fs::set_permissions(&tmp, fs::Permissions::from_mode(0o600));
    }
    fs::rename(tmp, path).map_err(|e| e.to_string())
}

/// Load this device's signing key from `path`, creating it in the Secure Enclave on first use.
/// A key file this Mac's enclave doesn't accept (it came from another Mac via Migration Assistant
/// or a restored backup, or was replaced) gives way to a fresh key. Fails without a Secure Enclave.
pub fn open(path: &Path) -> Result<DeviceKey, String> {
    let stored = read_key_file(path);
    // A replaced key keeps the old file's `sealed`: a save that moved here from another Mac was
    // signed by that Mac's key, so the HMAC takeover has nothing left to do.
    let sealed = stored.as_ref().is_some_and(|s| s.1);
    if let Some((blob, _)) = &stored {
        match enclave::Key::restore(blob) {
            Ok(key) => return Ok(DeviceKey { key, sealed }),
            Err(e) => eprintln!("[save] stored enclave key not usable on this Mac ({e}); making a new one"),
        }
    }
    let (key, blob) = enclave::Key::create().map_err(|e| format!("no Secure Enclave key: {e}"))?;
    write_key_file(path, &blob, sealed)?;
    Ok(DeviceKey { key, sealed })
}

/// Record that this install has signed a save with its device key.
pub fn seal(path: &Path) -> Result<(), String> {
    let (key, _) = read_key_file(path).ok_or("device key file is missing")?;
    write_key_file(path, &key, true)
}

// ---- the save file ---------------------------------------------------------------------------

/// What `load_save` found: `{status, json}`. status:
/// * "none": no save.
/// * "ok": signed by this device's key.
/// * "moved": correctly signed, but by a key that isn't this device's (the save came from another
///   Mac, or this Mac's key was lost). Not provably edited, not vouched for either.
/// * "hmac": the pre-device-key format with a valid HMAC, on an install that hasn't written a
///   device-signed save yet: taken over once.
/// * "unsigned": plain JSON from before any signing existed.
/// * "tampered": anything else (bad signature, unreadable, old format on a sealed install).
///
/// `json` is the game state whenever it could be read, even if tampered, so the game can keep
/// harmless parts (pet position…).
pub fn loaded(status: &str, json: Option<String>) -> serde_json::Value {
    serde_json::json!({ "status": status, "json": json })
}

fn envelope(json: &str, public: &[u8], sig: &[u8]) -> String {
    serde_json::json!({ "save": json, "alg": "p256", "pub": hex::encode(public), "sig": hex::encode(sig) }).to_string()
}

/// Sign game JSON into the save-file text.
pub fn sign_save(json: &str, key: &enclave::Key) -> Result<String, String> {
    Ok(envelope(json, &key.public, &key.sign(&message(json))?))
}

/// Check save-file text against this device's public key: `{status, json}` as described on `loaded`.
pub fn check_save(text: &str, device_public: &[u8], sealed: bool) -> serde_json::Value {
    let Ok(value) = serde_json::from_str::<serde_json::Value>(text) else {
        return loaded("tampered", None);
    };
    let field = |name: &str| value.get(name).and_then(|v| v.as_str());
    match (field("save"), field("sig")) {
        (Some(save), Some(sig)) => {
            let sig = hex::decode(sig).unwrap_or_default();
            let status = match value.get("alg") {
                Some(alg) if alg == "p256" => {
                    let public = field("pub").and_then(|p| hex::decode(p).ok()).unwrap_or_default();
                    if !verify(&public, &message(save), &sig) {
                        "tampered"
                    } else if public == device_public {
                        "ok"
                    } else {
                        "moved"
                    }
                }
                // No "alg": the old HMAC format (temporary, see `old_mac`). Taken over only while
                // this install hasn't sealed its device key, and only if the MAC checks out.
                None if !sealed && old_mac(save).verify_slice(&sig).is_ok() => "hmac",
                _ => "tampered",
            };
            loaded(status, Some(save.to_string()))
        }
        _ if value.get("saveVersion").is_some() => loaded("unsigned", Some(text.to_string())),
        _ => loaded("tampered", None),
    }
}

// ---- Secure Enclave ----------------------------------------------------------------------------
// The key is created non-permanent (it is not a keychain item) and we store the enclave's wrapped
// handle ourselves, the way CryptoKit's `SecureEnclave.P256.Signing.PrivateKey.dataRepresentation`
// works. A keychain-bound key (data protection keychain + access group) would also stop other
// processes from using it, but needs a real Apple team signature: ad-hoc signed, it fails with
// errSecMissingEntitlement (-34018).
#[cfg(target_os = "macos")]
pub mod enclave {
    use core_foundation::{
        base::{CFType, CFTypeRef, TCFType},
        boolean::CFBoolean,
        data::{CFData, CFDataRef},
        dictionary::{CFDictionary, CFDictionaryRef},
        error::{CFError, CFErrorRef},
        number::CFNumber,
        string::{CFString, CFStringRef},
    };
    use std::ptr;

    const ACCESS_CONTROL_PRIVATE_KEY_USAGE: usize = 1 << 30; // kSecAccessControlPrivateKeyUsage

    #[link(name = "Security", kind = "framework")]
    extern "C" {
        static kSecAttrKeyType: CFStringRef;
        static kSecAttrKeyTypeECSECPrimeRandom: CFStringRef;
        static kSecAttrKeySizeInBits: CFStringRef;
        static kSecAttrKeyClass: CFStringRef;
        static kSecAttrKeyClassPrivate: CFStringRef;
        static kSecAttrTokenID: CFStringRef;
        static kSecAttrTokenIDSecureEnclave: CFStringRef;
        static kSecPrivateKeyAttrs: CFStringRef;
        static kSecAttrIsPermanent: CFStringRef;
        static kSecAttrAccessControl: CFStringRef;
        static kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly: CFStringRef;
        static kSecKeyAlgorithmECDSASignatureMessageX962SHA256: CFStringRef;

        fn SecAccessControlCreateWithFlags(allocator: CFTypeRef, protection: CFTypeRef, flags: usize, error: *mut CFErrorRef) -> CFTypeRef;
        fn SecKeyCreateRandomKey(parameters: CFDictionaryRef, error: *mut CFErrorRef) -> CFTypeRef;
        fn SecKeyCreateWithData(data: CFDataRef, attributes: CFDictionaryRef, error: *mut CFErrorRef) -> CFTypeRef;
        fn SecKeyCopyAttributes(key: CFTypeRef) -> CFDictionaryRef;
        fn SecKeyCopyPublicKey(key: CFTypeRef) -> CFTypeRef;
        fn SecKeyCopyExternalRepresentation(key: CFTypeRef, error: *mut CFErrorRef) -> CFDataRef;
        fn SecKeyCreateSignature(key: CFTypeRef, algorithm: CFStringRef, data: CFDataRef, error: *mut CFErrorRef) -> CFDataRef;
    }

    /// The attribute holding the enclave's wrapped key handle (kSecAttrTokenOID; not exported by name).
    const TOKEN_OID: &str = "toid";

    /// A private key living in the Secure Enclave. `key` is only a reference to it.
    pub struct Key {
        key: CFType,
        /// SEC1 uncompressed (65 bytes).
        pub public: Vec<u8>,
    }
    // SecKeyRef is immutable and documented thread-safe.
    unsafe impl Send for Key {}
    unsafe impl Sync for Key {}

    unsafe fn s(r: CFStringRef) -> CFString {
        CFString::wrap_under_get_rule(r)
    }

    /// Turn a (possibly null) result + error out-param into a Result.
    unsafe fn taken(result: CFTypeRef, error: CFErrorRef) -> Result<CFType, String> {
        if !result.is_null() {
            return Ok(CFType::wrap_under_create_rule(result));
        }
        if error.is_null() {
            return Err("unknown error".into());
        }
        let e = CFError::wrap_under_create_rule(error);
        Err(format!("{} ({})", e.description(), e.code()))
    }

    impl Key {
        /// Generate a new key inside the enclave: (key, wrapped handle to store).
        pub fn create() -> Result<(Key, Vec<u8>), String> {
            unsafe {
                let mut error: CFErrorRef = ptr::null_mut();
                let access = taken(
                    SecAccessControlCreateWithFlags(
                        ptr::null(),
                        kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly as CFTypeRef,
                        ACCESS_CONTROL_PRIVATE_KEY_USAGE,
                        &mut error,
                    ),
                    error,
                )?;
                let private = CFDictionary::from_CFType_pairs(&[
                    (s(kSecAttrIsPermanent), CFBoolean::false_value().as_CFType()),
                    (s(kSecAttrAccessControl), access),
                ]);
                let params = CFDictionary::from_CFType_pairs(&[
                    (s(kSecAttrKeyType), s(kSecAttrKeyTypeECSECPrimeRandom).as_CFType()),
                    (s(kSecAttrKeySizeInBits), CFNumber::from(256i32).as_CFType()),
                    (s(kSecAttrTokenID), s(kSecAttrTokenIDSecureEnclave).as_CFType()),
                    (s(kSecPrivateKeyAttrs), private.as_CFType()),
                ]);
                let mut error: CFErrorRef = ptr::null_mut();
                let key = taken(SecKeyCreateRandomKey(params.as_concrete_TypeRef(), &mut error), error)?;

                let attrs_ref = SecKeyCopyAttributes(key.as_CFTypeRef());
                if attrs_ref.is_null() {
                    return Err("enclave key has no attributes".into());
                }
                let attrs: CFDictionary<CFString, CFType> = CFDictionary::wrap_under_create_rule(attrs_ref);
                let blob = attrs
                    .find(CFString::new(TOKEN_OID))
                    .and_then(|v| v.downcast::<CFData>())
                    .map(|d| d.bytes().to_vec())
                    .ok_or("enclave key has no wrapped handle")?;
                Ok((Key::checked(key)?, blob))
            }
        }

        /// Bring back a key from its wrapped handle. Fails if this Mac's enclave didn't make it.
        pub fn restore(blob: &[u8]) -> Result<Key, String> {
            unsafe {
                let attrs = CFDictionary::from_CFType_pairs(&[
                    (s(kSecAttrKeyType), s(kSecAttrKeyTypeECSECPrimeRandom).as_CFType()),
                    (s(kSecAttrKeyClass), s(kSecAttrKeyClassPrivate).as_CFType()),
                    (s(kSecAttrTokenID), s(kSecAttrTokenIDSecureEnclave).as_CFType()),
                    (CFString::new(TOKEN_OID), CFData::from_buffer(blob).as_CFType()),
                ]);
                let mut error: CFErrorRef = ptr::null_mut();
                let empty = CFData::from_buffer(&[]);
                let key = taken(SecKeyCreateWithData(empty.as_concrete_TypeRef(), attrs.as_concrete_TypeRef(), &mut error), error)?;
                Key::checked(key)
            }
        }

        /// Read the public key, then prove the enclave really holds the private half by signing
        /// with it. A handle from another Mac (or a made-up one) still "restores" and even reports
        /// a public key; it only fails once asked to sign.
        unsafe fn checked(key: CFType) -> Result<Key, String> {
            let public_key = SecKeyCopyPublicKey(key.as_CFTypeRef());
            if public_key.is_null() {
                return Err("enclave key has no public key".into());
            }
            let public_key = CFType::wrap_under_create_rule(public_key);
            let mut error: CFErrorRef = ptr::null_mut();
            let data = taken(SecKeyCopyExternalRepresentation(public_key.as_CFTypeRef(), &mut error) as CFTypeRef, error)?;
            let public = data.downcast::<CFData>().ok_or("public key is not data")?.bytes().to_vec();
            let key = Key { key, public };
            let probe = b"desktop-pet key self-test";
            if !super::verify(&key.public, probe, &key.sign(probe)?) {
                return Err("enclave signature does not match its public key".into());
            }
            Ok(key)
        }

        /// DER ECDSA signature over SHA-256 of `msg`, computed by the enclave.
        pub fn sign(&self, msg: &[u8]) -> Result<Vec<u8>, String> {
            unsafe {
                let mut error: CFErrorRef = ptr::null_mut();
                let data = CFData::from_buffer(msg);
                let sig = SecKeyCreateSignature(
                    self.key.as_CFTypeRef(),
                    kSecKeyAlgorithmECDSASignatureMessageX962SHA256,
                    data.as_concrete_TypeRef(),
                    &mut error,
                );
                let sig = taken(sig as CFTypeRef, error)?;
                Ok(sig.downcast::<CFData>().ok_or("signature is not data")?.bytes().to_vec())
            }
        }
    }
}

/// Other platforms have no Secure Enclave: the crate still builds, but no key can be opened.
#[cfg(not(target_os = "macos"))]
pub mod enclave {
    const NONE: &str = "no Secure Enclave on this platform";

    pub struct Key {
        pub public: Vec<u8>,
    }

    impl Key {
        pub fn create() -> Result<(Key, Vec<u8>), String> {
            Err(NONE.into())
        }
        pub fn restore(_blob: &[u8]) -> Result<Key, String> {
            Err(NONE.into())
        }
        pub fn sign(&self, _msg: &[u8]) -> Result<Vec<u8>, String> {
            Err(NONE.into())
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use p256::ecdsa::{signature::Signer as _, SigningKey};
    use std::path::PathBuf;

    const JSON: &str = r#"{"saveVersion":10,"currency":12}"#;
    const OLD_JSON: &str = r#"{"saveVersion":9,"currency":340}"#;

    // ---- file checking: plain P-256 keys stand in for a device key, so these run anywhere ----------

    fn test_key() -> (SigningKey, Vec<u8>) {
        let key = SigningKey::random(&mut rand_core::OsRng);
        let public = key.verifying_key().to_encoded_point(false).as_bytes().to_vec();
        (key, public)
    }

    fn signed_by(key: &SigningKey, json: &str) -> String {
        let sig: Signature = key.sign(&message(json));
        envelope(json, key.verifying_key().to_encoded_point(false).as_bytes(), sig.to_der().as_bytes())
    }

    /// What v0.3.16 wrote: {"save", "sig": hex HMAC-SHA256}.
    fn old_format(json: &str) -> String {
        serde_json::json!({ "save": json, "sig": hex::encode(old_mac(json).finalize().into_bytes()) }).to_string()
    }

    #[test]
    fn signed_save_round_trips() {
        let (key, public) = test_key();
        let r = check_save(&signed_by(&key, JSON), &public, true);
        assert_eq!(r["status"], "ok");
        assert_eq!(r["json"], JSON);
    }

    #[test]
    fn edited_save_is_caught() {
        let (key, public) = test_key();
        let r = check_save(&signed_by(&key, JSON).replace("12", "999999"), &public, true);
        assert_eq!(r["status"], "tampered");
        assert!(r["json"].as_str().unwrap().contains("999999")); // still readable, to keep harmless parts
    }

    #[test]
    fn signature_or_key_swaps_are_caught() {
        let (key, public) = test_key();
        let good: serde_json::Value = serde_json::from_str(&signed_by(&key, JSON)).unwrap();
        let mut v = good.clone();
        v["sig"] = "00".into();
        assert_eq!(check_save(&v.to_string(), &public, false)["status"], "tampered");
        v = good.clone();
        v["pub"] = "04".into();
        assert_eq!(check_save(&v.to_string(), &public, false)["status"], "tampered");
        v = good.clone();
        v["alg"] = "none".into();
        assert_eq!(check_save(&v.to_string(), &public, false)["status"], "tampered");
        // Dropping "alg" to pass a new save off as an old HMAC one: the signature is no valid MAC.
        v = good;
        v.as_object_mut().unwrap().remove("alg");
        assert_eq!(check_save(&v.to_string(), &public, false)["status"], "tampered");
    }

    #[test]
    fn save_from_another_device_is_moved_not_tampered() {
        let (_, here) = test_key();
        let (there, _) = test_key();
        let file = signed_by(&there, JSON);
        assert_eq!(check_save(&file, &here, true)["status"], "moved");
        assert_eq!(check_save(&file, &here, true)["json"], JSON);
        // …but an edited one is still tampered, whoever signed it.
        assert_eq!(check_save(&file.replace("12", "999999"), &here, true)["status"], "tampered");
    }

    #[test]
    fn old_hmac_save_migrates_once() {
        let (_, public) = test_key();
        let old = old_format(OLD_JSON);
        let r = check_save(&old, &public, false);
        assert_eq!(r["status"], "hmac");
        assert_eq!(r["json"], OLD_JSON);
        // Once the install has written a device-signed save (sealed), the old format is refused.
        assert_eq!(check_save(&old, &public, true)["status"], "tampered");
    }

    #[test]
    fn old_hmac_save_is_still_verified() {
        let (_, public) = test_key();
        // Edited after signing, or signed with something made up: not taken over.
        assert_eq!(check_save(&old_format(OLD_JSON).replace("340", "999999"), &public, false)["status"], "tampered");
        let junk = serde_json::json!({ "save": OLD_JSON, "sig": "5f".repeat(32) }).to_string();
        assert_eq!(check_save(&junk, &public, false)["status"], "tampered");
    }

    #[test]
    fn plain_and_garbage_files() {
        let (_, public) = test_key();
        assert_eq!(check_save(r#"{"saveVersion":4,"currency":3}"#, &public, true)["status"], "unsigned"); // legacy v1–v4
        assert_eq!(check_save("not json", &public, true)["status"], "tampered");
        assert_eq!(check_save(r#"{"save":"{}","sig":"zz"}"#, &public, false)["status"], "tampered");
        assert_eq!(check_save(r#"{"save":"{}"}"#, &public, false)["status"], "tampered");
    }

    // ---- real hardware: these talk to this Mac's Secure Enclave, nothing is mocked ----------------

    /// A fresh key-file path in its own temp dir.
    fn key_path(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("pet-save-test-{}-{name}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        dir.join("save-key.json")
    }

    /// A new device key, or None (with a note) where there is no Secure Enclave: VMs, CI runners.
    fn hardware(name: &str) -> Option<(PathBuf, DeviceKey)> {
        let path = key_path(name);
        match open(&path) {
            Ok(key) => Some((path, key)),
            Err(e) => {
                eprintln!("SKIPPED {name}: {e}");
                assert!(!path.exists(), "no key, so no key file");
                None
            }
        }
    }

    fn check(file: &str, key: &DeviceKey) -> serde_json::Value {
        check_save(file, &key.key.public, key.sealed)
    }

    #[test]
    fn enclave_round_trip_and_tamper() {
        let Some((path, key)) = hardware("enclave-round-trip") else { return };
        let file = sign_save(JSON, &key.key).unwrap();
        assert_eq!(check(&file, &key)["status"], "ok");
        assert_eq!(check(&file.replace("12", "999999"), &key)["status"], "tampered");

        // After a restart the stored handle gives the same enclave key back.
        let again = open(&path).unwrap();
        assert_eq!(again.key.public, key.key.public);
        assert_eq!(check(&file, &again)["status"], "ok");
        // The key file holds the enclave's wrapped handle (hundreds of bytes), not a 32-byte private key.
        assert!(read_key_file(&path).unwrap().0.len() > 64);
    }

    #[test]
    fn enclave_key_seals_and_takes_over_an_old_save() {
        let Some((path, key)) = hardware("enclave-seal") else { return };
        assert!(!key.sealed);
        assert_eq!(check(&old_format(OLD_JSON), &key)["status"], "hmac");
        seal(&path).unwrap();
        let again = open(&path).unwrap();
        assert!(again.sealed);
        assert_eq!(again.key.public, key.key.public);
        assert_eq!(check(&old_format(OLD_JSON), &again)["status"], "tampered");
    }

    #[test]
    fn enclave_handle_from_elsewhere_is_replaced() {
        let Some((path, key)) = hardware("enclave-foreign") else { return };
        let file = sign_save(JSON, &key.key).unwrap();
        // Corrupt the handle: what a key file copied from another Mac looks like to this enclave.
        let (mut blob, _) = read_key_file(&path).unwrap();
        let mid = blob.len() / 2;
        blob[mid] ^= 0xff;
        write_key_file(&path, &blob, true).unwrap();

        let fresh = open(&path).unwrap();
        assert_ne!(fresh.key.public, key.key.public);
        assert!(fresh.sealed, "a replaced key stays sealed");
        assert_eq!(check(&file, &fresh)["status"], "moved");
        assert_eq!(check(&sign_save(JSON, &fresh.key).unwrap(), &fresh)["status"], "ok");
    }

    #[test]
    fn a_planted_software_key_is_never_this_device() {
        let Some((path, _)) = hardware("enclave-planted") else { return };
        // Someone swaps in a private key they control and signs a save with it.
        let (theirs, _) = test_key();
        write_key_file(&path, &theirs.to_bytes(), true).unwrap();
        let key = open(&path).unwrap();
        assert_eq!(check(&signed_by(&theirs, JSON), &key)["status"], "moved", "never ok");
    }
}
