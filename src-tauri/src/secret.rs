//! Endpoint-bound AI Advisor API Key storage.
//!
//! - Windows: DPAPI (`CryptProtectData` / `CryptUnprotectData`), stored as
//!   `dpapi:v1:<base64>` in SQLite.
//! - macOS: Login Keychain generic-password item keyed by service
//!   `com.hearthlens.tracker.ai-advisor` + a random account id. SQLite only ever
//!   stores the opaque reference `keychain:v1:<account_id>` — never plaintext
//!   and never reversible ciphertext.
//!
//! `seal` / `bound` / `stored` keep identical semantics on both platforms.

use crate::models::AppSettings;

pub const DPAPI_PREFIX: &str = "dpapi:v1:";
#[cfg_attr(not(any(target_os = "macos", test)), allow(dead_code))]
pub const KEYCHAIN_PREFIX: &str = "keychain:v1:";
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
pub const KEYCHAIN_SERVICE: &str = "com.hearthlens.tracker.ai-advisor";

/// Pure classification of the persisted `aiAdvisorApiKey` value.
#[cfg_attr(not(any(target_os = "macos", test)), allow(dead_code))]
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum StoredSecretKind {
    Empty,
    /// macOS Keychain reference `keychain:v1:<account_id>`.
    KeychainRef(String),
    /// Windows DPAPI blob `dpapi:v1:<base64>`.
    DpapiRef,
    /// Legacy plaintext key (must be migrated into secure storage).
    LegacyPlaintext,
    /// A reference prefix with a malformed/unsafe account id.
    MalformedReference,
}

/// Validate and extract the account id from a `keychain:v1:<id>` reference.
/// Only a tight ASCII whitelist is accepted so a corrupted DB value can never
/// be interpolated into another Keychain query or path-like API.
#[cfg_attr(not(any(target_os = "macos", test)), allow(dead_code))]
pub fn parse_keychain_reference(value: &str) -> Option<&str> {
    let account = value.strip_prefix(KEYCHAIN_PREFIX)?;
    if account.is_empty() || account.len() > 128 {
        return None;
    }
    if account
        .chars()
        .all(|ch| ch.is_ascii_alphanumeric() || matches!(ch, '-' | '_'))
    {
        Some(account)
    } else {
        None
    }
}

#[cfg_attr(not(any(target_os = "macos", test)), allow(dead_code))]
pub fn classify_stored_secret(value: &str) -> StoredSecretKind {
    if value.is_empty() {
        return StoredSecretKind::Empty;
    }
    if value.starts_with(KEYCHAIN_PREFIX) {
        return match parse_keychain_reference(value) {
            Some(account) => StoredSecretKind::KeychainRef(account.to_string()),
            None => StoredSecretKind::MalformedReference,
        };
    }
    if value.starts_with(DPAPI_PREFIX) {
        return StoredSecretKind::DpapiRef;
    }
    StoredSecretKind::LegacyPlaintext
}

/// Plan which Keychain references must be deleted for a settings transition.
///
/// - `commit_succeeded == true`: the new reference is durable, so delete the
///   replaced old reference (covers overwrite and clear-to-empty).
/// - `commit_succeeded == false`: the transition failed/rolled back before the
///   DB commit, so delete the freshly created new reference and keep the old
///   one untouched.
///
/// Only well-formed `keychain:v1:<account>` references are returned; Windows
/// DPAPI blobs, plaintext, empty strings and unchanged values are ignored.
pub fn cleanup_refs_for_transition(
    old_value: &str,
    new_value: &str,
    commit_succeeded: bool,
) -> Vec<String> {
    let candidate = if commit_succeeded {
        old_value
    } else {
        new_value
    };
    let mut refs = Vec::new();
    if old_value != new_value && parse_keychain_reference(candidate).is_some() {
        refs.push(candidate.to_string());
    }
    refs
}

/// Delete a single macOS Keychain item referenced by `keychain:v1:<account>`.
/// Windows uses DPAPI blobs (no separate item) so this is a no-op there.
pub fn cleanup_reference(raw: &str) {
    #[cfg(target_os = "macos")]
    {
        if let Some(account) = parse_keychain_reference(raw) {
            if let Err(err) = macos_keychain::delete(account) {
                // Never log the reference/account value itself.
                crate::app_log::warn("secret", &format!("清理 macOS 钥匙串项失败：{err}"));
            }
        }
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = raw;
    }
}

/// Apply the planned cleanup for a settings transition.
pub fn apply_transition_cleanup(old_value: &str, new_value: &str, commit_succeeded: bool) {
    for reference in cleanup_refs_for_transition(old_value, new_value, commit_succeeded) {
        cleanup_reference(&reference);
    }
}

#[cfg(windows)]
fn transform(input: &[u8], encrypt: bool) -> Result<Vec<u8>, String> {
    use std::{ffi::c_void, ptr::null_mut};
    #[repr(C)]
    struct Blob {
        len: u32,
        data: *mut u8,
    }
    type Ptr = *mut c_void;
    #[link(name = "crypt32")]
    extern "system" {
        fn CryptProtectData(
            src: &Blob,
            description: Ptr,
            entropy: Ptr,
            reserved: Ptr,
            prompt: Ptr,
            flags: u32,
            out: &mut Blob,
        ) -> i32;
        fn CryptUnprotectData(
            src: &Blob,
            description: Ptr,
            entropy: Ptr,
            reserved: Ptr,
            prompt: Ptr,
            flags: u32,
            out: &mut Blob,
        ) -> i32;
    }
    #[link(name = "kernel32")]
    extern "system" {
        fn LocalFree(p: Ptr) -> Ptr;
    }
    let source = Blob {
        len: input.len().try_into().map_err(|_| "Key 过长")?,
        data: input.as_ptr().cast_mut(),
    };
    let mut result = Blob {
        len: 0,
        data: null_mut(),
    };
    // DPAPI reads source synchronously and owns the output until LocalFree.
    unsafe {
        let call = if encrypt {
            CryptProtectData
        } else {
            CryptUnprotectData
        };
        if call(
            &source,
            null_mut(),
            null_mut(),
            null_mut(),
            null_mut(),
            1,
            &mut result,
        ) == 0
            || result.data.is_null()
        {
            return Err("Windows 无法保护或读取 API Key，请重新设置".into());
        }
        let data = std::slice::from_raw_parts(result.data, result.len as usize).to_vec();
        LocalFree(result.data.cast());
        Ok(data)
    }
}

/// macOS Keychain FFI. All owned CoreFoundation objects are released on every
/// path; values returned by `SecItemCopyMatching` are released after copying.
#[cfg(target_os = "macos")]
mod macos_keychain {
    use super::KEYCHAIN_SERVICE;
    use std::ffi::{c_char, c_void, CString};
    use std::ptr;

    type CFTypeRef = *const c_void;
    type CFStringRef = *const c_void;
    type CFDictionaryRef = *const c_void;
    type CFDataRef = *const c_void;
    type OSStatus = i32;

    const K_CF_STRING_ENCODING_UTF8: u32 = 0x0800_0100;
    const ERR_SEC_SUCCESS: i32 = 0;
    const ERR_SEC_ITEM_NOT_FOUND: i32 = -25300;

    #[link(name = "CoreFoundation", kind = "framework")]
    extern "C" {
        static kCFTypeDictionaryKeyCallBacks: u8;
        static kCFTypeDictionaryValueCallBacks: u8;
        fn CFRelease(cf: CFTypeRef);
        fn CFStringCreateWithCString(
            alloc: *const c_void,
            c_str: *const c_char,
            encoding: u32,
        ) -> CFStringRef;
        fn CFDataCreate(alloc: *const c_void, bytes: *const u8, length: isize) -> CFDataRef;
        fn CFDataGetLength(data: CFDataRef) -> isize;
        fn CFDataGetBytePtr(data: CFDataRef) -> *const u8;
        fn CFDictionaryCreate(
            alloc: *const c_void,
            keys: *const *const c_void,
            values: *const *const c_void,
            num_values: isize,
            key_callbacks: *const c_void,
            value_callbacks: *const c_void,
        ) -> CFDictionaryRef;
    }

    #[link(name = "Security", kind = "framework")]
    extern "C" {
        static kSecClass: CFStringRef;
        static kSecClassGenericPassword: CFStringRef;
        static kSecAttrService: CFStringRef;
        static kSecAttrAccount: CFStringRef;
        static kSecValueData: CFStringRef;
        static kSecReturnData: CFStringRef;
        static kSecMatchLimit: CFStringRef;
        static kSecMatchLimitOne: CFStringRef;
        static kCFBooleanTrue: CFTypeRef;
        fn SecItemAdd(attributes: CFDictionaryRef, result: *mut CFTypeRef) -> OSStatus;
        fn SecItemCopyMatching(query: CFDictionaryRef, result: *mut CFTypeRef) -> OSStatus;
        fn SecItemUpdate(query: CFDictionaryRef, attributes: CFDictionaryRef) -> OSStatus;
        fn SecItemDelete(query: CFDictionaryRef) -> OSStatus;
    }

    struct CfString(CFStringRef);

    impl CfString {
        fn new(value: &str) -> Result<Self, String> {
            let cstr = CString::new(value).map_err(|_| "钥匙串字段包含非法空字符")?;
            let raw = unsafe {
                CFStringCreateWithCString(ptr::null(), cstr.as_ptr(), K_CF_STRING_ENCODING_UTF8)
            };
            if raw.is_null() {
                Err("无法创建钥匙串查询字段".to_string())
            } else {
                Ok(Self(raw))
            }
        }

        fn as_ptr(&self) -> CFStringRef {
            self.0
        }
    }

    impl Drop for CfString {
        fn drop(&mut self) {
            if !self.0.is_null() {
                unsafe { CFRelease(self.0 as CFTypeRef) };
            }
        }
    }

    struct CfData(CFDataRef);

    impl CfData {
        fn new(bytes: &[u8]) -> Result<Self, String> {
            let len: isize = bytes
                .len()
                .try_into()
                .map_err(|_| "Key 过长，无法写入 macOS 钥匙串")?;
            let raw = unsafe { CFDataCreate(ptr::null(), bytes.as_ptr(), len) };
            if raw.is_null() {
                Err("无法创建钥匙串数据".to_string())
            } else {
                Ok(Self(raw))
            }
        }

        fn as_ptr(&self) -> CFDataRef {
            self.0
        }
    }

    impl Drop for CfData {
        fn drop(&mut self) {
            if !self.0.is_null() {
                unsafe { CFRelease(self.0 as CFTypeRef) };
            }
        }
    }

    struct CfDict(CFDictionaryRef);

    impl CfDict {
        fn new(entries: &[(CFTypeRef, CFTypeRef)]) -> Result<Self, String> {
            let keys: Vec<*const c_void> = entries.iter().map(|(k, _)| *k).collect();
            let values: Vec<*const c_void> = entries.iter().map(|(_, v)| *v).collect();
            let raw = unsafe {
                CFDictionaryCreate(
                    ptr::null(),
                    keys.as_ptr(),
                    values.as_ptr(),
                    entries.len() as isize,
                    (&kCFTypeDictionaryKeyCallBacks as *const u8).cast::<c_void>(),
                    (&kCFTypeDictionaryValueCallBacks as *const u8).cast::<c_void>(),
                )
            };
            if raw.is_null() {
                Err("无法创建钥匙串查询字典".to_string())
            } else {
                Ok(Self(raw))
            }
        }

        fn as_ptr(&self) -> CFDictionaryRef {
            self.0
        }
    }

    impl Drop for CfDict {
        fn drop(&mut self) {
            if !self.0.is_null() {
                unsafe { CFRelease(self.0 as CFTypeRef) };
            }
        }
    }

    unsafe fn base_query(service: &CfString, account: &CfString) -> Vec<(CFTypeRef, CFTypeRef)> {
        // `kSec*` statics hold CFStringRef values directly. Pass the pointer
        // value itself (NOT &static) because the dictionary callbacks treat
        // each value as a CFType to retain/hash; passing the address of the
        // global variable would crash in CFRetain/CFHash.
        vec![
            (kSecClass, kSecClassGenericPassword),
            (kSecAttrService, service.as_ptr()),
            (kSecAttrAccount, account.as_ptr()),
        ]
    }

    /// Insert or update the generic-password item for `account`.
    pub fn store(account: &str, payload: &[u8]) -> Result<(), String> {
        unsafe {
            let service = CfString::new(KEYCHAIN_SERVICE)?;
            let account_cf = CfString::new(account)?;
            let data = CfData::new(payload)?;

            let mut query_entries = base_query(&service, &account_cf);
            let query = CfDict::new(&query_entries)?;
            let update = CfDict::new(&[(kSecValueData, data.as_ptr())])?;
            let mut status = SecItemUpdate(query.as_ptr(), update.as_ptr());
            if status == ERR_SEC_ITEM_NOT_FOUND {
                query_entries.push((kSecValueData, data.as_ptr()));
                let add = CfDict::new(&query_entries)?;
                status = SecItemAdd(add.as_ptr(), ptr::null_mut());
            }
            if status != ERR_SEC_SUCCESS {
                return Err(format!(
                    "macOS 钥匙串写入失败（OSStatus {status}），请检查钥匙串访问权限后重试"
                ));
            }
            Ok(())
        }
    }

    /// Load raw payload bytes for `account`. `Ok(None)` when not found.
    pub fn load(account: &str) -> Result<Option<Vec<u8>>, String> {
        unsafe {
            let service = CfString::new(KEYCHAIN_SERVICE)?;
            let account_cf = CfString::new(account)?;
            let mut entries = base_query(&service, &account_cf);
            entries.push((kSecReturnData, kCFBooleanTrue));
            entries.push((kSecMatchLimit, kSecMatchLimitOne));
            let query = CfDict::new(&entries)?;
            let mut result: CFTypeRef = ptr::null();
            let status = SecItemCopyMatching(query.as_ptr(), &mut result);
            if status == ERR_SEC_ITEM_NOT_FOUND {
                return Ok(None);
            }
            if status != ERR_SEC_SUCCESS || result.is_null() {
                return Err(format!(
                    "macOS 钥匙串读取失败（OSStatus {status}），请重新设置 API Key"
                ));
            }
            // SecItemCopyMatching follows the Create Rule: result is owned by us.
            let data = result as CFDataRef;
            let len = CFDataGetLength(data);
            let bytes = if len > 0 {
                let ptr = CFDataGetBytePtr(data);
                if ptr.is_null() {
                    Vec::new()
                } else {
                    std::slice::from_raw_parts(ptr, len as usize).to_vec()
                }
            } else {
                Vec::new()
            };
            CFRelease(result);
            Ok(Some(bytes))
        }
    }

    /// Remove an item (used by maintenance/tests; never exposed to the UI).
    #[allow(dead_code)]
    pub fn delete(account: &str) -> Result<(), String> {
        unsafe {
            let service = CfString::new(KEYCHAIN_SERVICE)?;
            let account_cf = CfString::new(account)?;
            let query = CfDict::new(&base_query(&service, &account_cf))?;
            let status = SecItemDelete(query.as_ptr());
            if status == ERR_SEC_SUCCESS || status == ERR_SEC_ITEM_NOT_FOUND {
                Ok(())
            } else {
                Err(format!("macOS 钥匙串删除失败（OSStatus {status}）"))
            }
        }
    }
}

#[cfg(not(any(windows, target_os = "macos")))]
fn transform(_: &[u8], _: bool) -> Result<Vec<u8>, String> {
    Err("当前系统不支持 Windows DPAPI 转换".into())
}

/// Seal `(endpoint, key)` for the current platform. On macOS every call
/// creates an isolated random UUID Keychain account so independent databases /
/// retries never share or overwrite each other's items.
fn encrypt_payload(url: &str, key: &str) -> Result<String, String> {
    let bytes = serde_json::to_vec(&(url, key.trim())).map_err(|_| "Key 编码失败")?;
    #[cfg(windows)]
    {
        use base64::Engine as _;
        Ok(format!(
            "{DPAPI_PREFIX}{}",
            base64::engine::general_purpose::STANDARD.encode(transform(&bytes, true)?)
        ))
    }
    #[cfg(target_os = "macos")]
    {
        let account = format!("key-{}", uuid::Uuid::new_v4());
        macos_keychain::store(&account, &bytes)?;
        // The database only ever sees this opaque reference, never the secret.
        Ok(format!("{KEYCHAIN_PREFIX}{account}"))
    }
    #[cfg(not(any(windows, target_os = "macos")))]
    {
        let _ = bytes;
        Err("当前系统暂不支持安全存储 API Key".into())
    }
}

pub fn seal(url: &str, key: &str) -> Result<String, String> {
    if key.trim().is_empty() {
        return Ok(String::new());
    }
    let url = crate::ai_advisor::validate_ai_base_url(url)?;
    encrypt_payload(&url, key)
}

pub fn bound(settings: &AppSettings, url: &str) -> Result<String, String> {
    let value = &settings.ai_advisor_api_key;
    if value.is_empty() {
        return Ok(String::new());
    }
    let expected = crate::ai_advisor::validate_ai_base_url(url)?;
    #[cfg(windows)]
    {
        use base64::Engine as _;
        let err = "API Key 无效，请重新设置";
        let bytes = base64::engine::general_purpose::STANDARD
            .decode(value.strip_prefix(DPAPI_PREFIX).ok_or(err)?)
            .map_err(|_| err)?;
        let (endpoint, key): (String, String) =
            serde_json::from_slice(&transform(&bytes, false)?).map_err(|_| err)?;
        Ok(if endpoint == expected { key } else { String::new() })
    }
    #[cfg(target_os = "macos")]
    {
        if let StoredSecretKind::KeychainRef(account) = classify_stored_secret(value) {
            let bytes = macos_keychain::load(&account)?.ok_or_else(|| {
                "未在 macOS 钥匙串中找到 API Key，请重新设置".to_string()
            })?;
            let (endpoint, key): (String, String) = serde_json::from_slice(&bytes)
                .map_err(|_| "API Key 无效，请重新设置".to_string())?;
            Ok(if endpoint == expected { key } else { String::new() })
        } else {
            Err("API Key 无效，请重新设置".to_string())
        }
    }
    #[cfg(not(any(windows, target_os = "macos")))]
    {
        let _ = expected;
        let _ = value;
        Err("当前系统暂不支持安全读取 API Key".into())
    }
}

pub fn stored(settings: &AppSettings) -> Result<String, String> {
    let key = &settings.ai_advisor_api_key;
    if key.is_empty() {
        return Ok(key.clone());
    }
    #[cfg(windows)]
    {
        if key.starts_with(DPAPI_PREFIX) {
            Ok(key.clone())
        } else {
            // Legacy users could save a key before entering an address. Encrypt it
            // unbound so it cannot be forwarded to the next configured provider.
            let url = crate::ai_advisor::validate_ai_base_url(&settings.ai_advisor_base_url)
                .unwrap_or_default();
            encrypt_payload(&url, key)
        }
    }
    #[cfg(target_os = "macos")]
    {
        match classify_stored_secret(key) {
            // Already an opaque reference (never rewrite it).
            StoredSecretKind::KeychainRef(_) => Ok(key.clone()),
            // Foreign Windows DPAPI blob: keep as-is so bound() reports a clear
            // "re-enter API Key" error instead of trying to re-encrypt ciphertext.
            StoredSecretKind::DpapiRef => Ok(key.clone()),
            StoredSecretKind::LegacyPlaintext => {
                // Migrate legacy plaintext into the Keychain; only the reference
                // is returned for SQLite persistence.
                let url = crate::ai_advisor::validate_ai_base_url(&settings.ai_advisor_base_url)
                    .unwrap_or_default();
                encrypt_payload(&url, key)
            }
            StoredSecretKind::MalformedReference => {
                Err("API Key 引用无效，请重新设置 API Key".into())
            }
            StoredSecretKind::Empty => Ok(String::new()),
        }
    }
    #[cfg(not(any(windows, target_os = "macos")))]
    {
        if key.starts_with(DPAPI_PREFIX) || key.starts_with(KEYCHAIN_PREFIX) {
            Ok(key.clone())
        } else {
            Err("当前系统暂不支持安全存储 API Key".into())
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn keychain_reference_requires_opaque_whitelisted_account() {
        assert_eq!(
            parse_keychain_reference("keychain:v1:key-1234-abcd"),
            Some("key-1234-abcd")
        );
        for bad in [
            "keychain:v1:",
            "keychain:v1:../etc/passwd",
            "keychain:v1:account with space",
            "keychain:v1:acct?x=1",
            "keychain:v1:acct\n",
            "keychain:v2:abc",
            "dpapi:v1:abc",
            "plain-token",
            "",
        ] {
            assert_eq!(parse_keychain_reference(bad), None, "must reject {bad:?}");
        }
        assert_eq!(
            parse_keychain_reference(&format!("keychain:v1:{}", "a".repeat(129))),
            None
        );
    }

    #[test]
    fn stored_secret_classification_never_treats_secret_as_reference() {
        assert_eq!(classify_stored_secret(""), StoredSecretKind::Empty);
        assert_eq!(
            classify_stored_secret("keychain:v1:key-abc"),
            StoredSecretKind::KeychainRef("key-abc".into())
        );
        assert_eq!(
            classify_stored_secret("keychain:v1:bad/id"),
            StoredSecretKind::MalformedReference
        );
        assert_eq!(
            classify_stored_secret("dpapi:v1:AAAA"),
            StoredSecretKind::DpapiRef
        );
        assert_eq!(
            classify_stored_secret("sk-plaintext-secret"),
            StoredSecretKind::LegacyPlaintext
        );
        // A reference never embeds the raw secret value.
        let reference = format!("{KEYCHAIN_PREFIX}key-123");
        assert!(!reference.contains("sk-plaintext"));
    }

    #[test]
    fn secret_transition_cleanup_plan_handles_replace_failure_and_clear() {
        let old = "keychain:v1:old-account";
        let new = "keychain:v1:new-account";
        // Successful overwrite: delete the replaced old reference only.
        assert_eq!(cleanup_refs_for_transition(old, new, true), vec![old.to_string()]);
        // Failed/rolled-back overwrite: delete the freshly created new reference, keep old.
        assert_eq!(cleanup_refs_for_transition(old, new, false), vec![new.to_string()]);
        // Successful clear (seal(url, "")): delete the old reference.
        assert_eq!(cleanup_refs_for_transition(old, "", true), vec![old.to_string()]);
        // Failed clear creates nothing -> no deletion; old remains valid.
        assert!(cleanup_refs_for_transition(old, "", false).is_empty());
        // Failed replacement of a legacy plaintext only deletes the new keychain item.
        assert_eq!(
            cleanup_refs_for_transition("sk-legacy-plaintext", new, false),
            vec![new.to_string()]
        );
        // Successful migration of plaintext deletes nothing (no old keychain item).
        assert!(cleanup_refs_for_transition("sk-legacy-plaintext", new, true).is_empty());
        // Unchanged reference or DPAPI/plaintext values are never scheduled for Keychain deletion.
        assert!(cleanup_refs_for_transition(old, old, true).is_empty());
        assert!(cleanup_refs_for_transition("dpapi:v1:AAAA", "dpapi:v1:BBBB", true).is_empty());
        assert!(cleanup_refs_for_transition(old, "keychain:v1:bad/id", false).is_empty());
    }

    #[test]
    fn empty_seal_clears_key_on_every_platform() {
        assert_eq!(seal("https://api.example.com/v1", "").unwrap(), "");
        assert_eq!(seal("https://api.example.com/v1", "   ").unwrap(), "");
    }

    #[test]
    fn seal_rejects_invalid_endpoint_before_touching_keychain_or_dpapi() {
        assert!(seal("http://insecure.example.com/v1", "sk-test").is_err());
        assert!(seal("", "sk-test").is_err());
    }
    #[cfg(target_os = "macos")]
    #[test]
    fn macos_keychain_roundtrip_endpoint_binding_and_cleanup() {
        use crate::models::AppSettings;

        struct KeychainCleanupGuard {
            refs: Vec<String>,
        }
        impl KeychainCleanupGuard {
            fn track(&mut self, reference: &str) {
                if parse_keychain_reference(reference).is_some() {
                    self.refs.push(reference.to_string());
                }
            }
        }
        impl Drop for KeychainCleanupGuard {
            fn drop(&mut self) {
                for reference in &self.refs {
                    cleanup_reference(reference);
                }
            }
        }

        let mut cleanup = KeychainCleanupGuard { refs: Vec::new() };

        // Isolated UUID account: store -> overwrite(update) -> load -> delete -> load None.
        let account = format!("test-{}", uuid::Uuid::new_v4());
        let isolated_ref = format!("keychain:v1:{account}");
        cleanup.track(&isolated_ref);
        macos_keychain::store(&account, b"payload-v1").unwrap();
        assert_eq!(
            macos_keychain::load(&account).unwrap(),
            Some(b"payload-v1".to_vec())
        );
        macos_keychain::store(&account, b"payload-v2").unwrap();
        assert_eq!(
            macos_keychain::load(&account).unwrap(),
            Some(b"payload-v2".to_vec())
        );
        macos_keychain::delete(&account).unwrap();
        assert_eq!(macos_keychain::load(&account).unwrap(), None);

        // End-to-end seal/bound/stored with real Keychain item + endpoint binding.
        let url = "https://example.com/v1";
        let reference = seal(url, "sk-keychain-test-key").unwrap();
        assert!(reference.starts_with(KEYCHAIN_PREFIX));
        assert!(!reference.contains("sk-keychain-test-key"));
        cleanup.track(&reference);
        let mut settings = AppSettings::default();
        settings.ai_advisor_base_url = url.to_string();
        settings.ai_advisor_api_key = reference.clone();
        assert_eq!(bound(&settings, url).unwrap(), "sk-keychain-test-key");
        // Different endpoint must refuse the key (returns empty, never forwards it).
        assert_eq!(bound(&settings, "https://other.example.com/v1").unwrap(), "");
        // Already-sealed reference is preserved verbatim by stored().
        assert_eq!(stored(&settings).unwrap(), reference);

        // Clear reference deletes the item; subsequent bound fails clearly.
        cleanup_reference(&reference);
        let err = bound(&settings, url).unwrap_err();
        assert!(err.contains("钥匙串"), "unexpected error: {err}");
    }

}
