//! Where the API key lives: the macOS login Keychain in the app, an in-memory fake in tests.
//! Calls block (Keychain may show an authorization prompt): callers run them on the blocking pool.

use super::types::{AiError, ApiKey, ErrorCode};

pub const KEYCHAIN_SERVICE: &str = "dev.shrike.app.ai";
pub const KEYCHAIN_ACCOUNT: &str = "anthropic";

pub trait KeyStore: Send + Sync {
    fn get(&self) -> Result<Option<ApiKey>, AiError>;
    fn set(&self, key: &ApiKey) -> Result<(), AiError>;
    /// Clearing a store that holds no key succeeds.
    fn clear(&self) -> Result<(), AiError>;
}

fn store_error(what: &str, e: impl std::fmt::Display) -> AiError {
    AiError::new(ErrorCode::KeyStore, format!("couldn't {what} the API key in the Keychain: {e}"))
}

const ERR_SEC_ITEM_NOT_FOUND: i32 = -25300;
const ERR_SEC_DUPLICATE_ITEM: i32 = -25299;

/// The two Keychain calls `set` is made of, as OSStatus results (a fake in tests).
pub(crate) trait RawItem {
    fn delete(&self) -> Result<(), i32>;
    /// Add only: fails with errSecDuplicateItem if an item exists (never updates one).
    fn add(&self, data: &[u8]) -> Result<(), i32>;
}

/// Store `data` as a fresh item: delete whatever is there, then add. Never updates an existing
/// item in place, which would keep its creator's access list (an item planted with "allow all
/// applications" would hand the key to any program). If an item reappears between the two calls,
/// try once more, then give up.
pub(crate) fn replace_item(raw: &dyn RawItem, data: &[u8]) -> Result<(), AiError> {
    for _ in 0..2 {
        match raw.delete() {
            Ok(()) | Err(ERR_SEC_ITEM_NOT_FOUND) => {}
            Err(code) => return Err(store_error("replace", format!("OSStatus {code}"))),
        }
        match raw.add(data) {
            Ok(()) => return Ok(()),
            Err(ERR_SEC_DUPLICATE_ITEM) => continue,
            Err(code) => return Err(store_error("save", format!("OSStatus {code}"))),
        }
    }
    Err(store_error("save", "another item keeps appearing under the same name"))
}

/// Generic password `service`/`account` in the login Keychain. Compile-checked only in tests
/// (they never touch the real Keychain); see the spec's manual test plan.
#[cfg(target_os = "macos")]
pub struct Keychain {
    service: &'static str,
    account: &'static str,
}

#[cfg(target_os = "macos")]
impl Keychain {
    pub fn anthropic() -> Self {
        Keychain { service: KEYCHAIN_SERVICE, account: KEYCHAIN_ACCOUNT }
    }
}

#[cfg(target_os = "macos")]
impl KeyStore for Keychain {
    fn get(&self) -> Result<Option<ApiKey>, AiError> {
        use security_framework::passwords::{generic_password, PasswordOptions};
        match generic_password(PasswordOptions::new_generic_password(self.service, self.account)) {
            Ok(bytes) => {
                let text = String::from_utf8(bytes).map_err(|_| store_error("read", "the stored key isn't text"))?;
                // A stored key that no longer parses is treated as absent; the user re-enters it.
                Ok(ApiKey::parse(&text).ok())
            }
            Err(e) if e.code() == ERR_SEC_ITEM_NOT_FOUND => Ok(None),
            Err(e) => Err(store_error("read", e)),
        }
    }

    fn set(&self, key: &ApiKey) -> Result<(), AiError> {
        replace_item(self, key.expose().as_bytes())
    }

    fn clear(&self) -> Result<(), AiError> {
        match security_framework::passwords::delete_generic_password(self.service, self.account) {
            Ok(()) => Ok(()),
            Err(e) if e.code() == ERR_SEC_ITEM_NOT_FOUND => Ok(()),
            Err(e) => Err(store_error("remove", e)),
        }
    }
}

#[cfg(target_os = "macos")]
impl RawItem for Keychain {
    fn delete(&self) -> Result<(), i32> {
        security_framework::passwords::delete_generic_password(self.service, self.account).map_err(|e| e.code())
    }

    fn add(&self, data: &[u8]) -> Result<(), i32> {
        use core_foundation::data::CFData;
        use security_framework::item::{ItemAddOptions, ItemAddValue, ItemClass};
        // SecItemAdd only, default (login) keychain, default access list: Shrike alone reads it
        // without a prompt.
        let mut opts = ItemAddOptions::new(ItemAddValue::Data { class: ItemClass::generic_password(), data: CFData::from_buffer(data) });
        opts.set_service(self.service).set_account_name(self.account);
        opts.add().map_err(|e| e.code())
    }
}

/// No Keychain off macOS: every call fails with `key_store`.
#[cfg(not(target_os = "macos"))]
pub struct Keychain;

#[cfg(not(target_os = "macos"))]
impl Keychain {
    pub fn anthropic() -> Self {
        Keychain
    }
}

#[cfg(not(target_os = "macos"))]
impl KeyStore for Keychain {
    fn get(&self) -> Result<Option<ApiKey>, AiError> {
        Err(store_error("read", "no Keychain on this platform"))
    }
    fn set(&self, _: &ApiKey) -> Result<(), AiError> {
        Err(store_error("save", "no Keychain on this platform"))
    }
    fn clear(&self) -> Result<(), AiError> {
        Err(store_error("remove", "no Keychain on this platform"))
    }
}

/// In-memory store for tests; `fail` makes every call fail like a locked Keychain.
#[cfg(test)]
#[derive(Default)]
pub struct MemoryStore {
    pub key: std::sync::Mutex<Option<ApiKey>>,
    pub fail: std::sync::atomic::AtomicBool,
}

#[cfg(test)]
impl MemoryStore {
    /// Holding `key`, which must parse (a short test key would silently mean "no key").
    #[allow(clippy::expect_used)]
    pub fn with(key: &str) -> Self {
        let s = MemoryStore::default();
        *crate::sync::lock(&s.key) = Some(ApiKey::parse(key).expect("test key must parse"));
        s
    }

    fn check(&self) -> Result<(), AiError> {
        if self.fail.load(std::sync::atomic::Ordering::SeqCst) {
            return Err(store_error("read", "the Keychain is locked"));
        }
        Ok(())
    }
}

#[cfg(test)]
impl KeyStore for MemoryStore {
    fn get(&self) -> Result<Option<ApiKey>, AiError> {
        self.check()?;
        Ok(crate::sync::lock(&self.key).clone())
    }
    fn set(&self, key: &ApiKey) -> Result<(), AiError> {
        self.check()?;
        *crate::sync::lock(&self.key) = Some(key.clone());
        Ok(())
    }
    fn clear(&self) -> Result<(), AiError> {
        self.check()?;
        *crate::sync::lock(&self.key) = None;
        Ok(())
    }
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::indexing_slicing)]
mod tests {
    use super::*;
    use std::cell::RefCell;

    /// Scripted results per call, and the calls made.
    struct Fake {
        deletes: RefCell<Vec<Result<(), i32>>>,
        adds: RefCell<Vec<Result<(), i32>>>,
        calls: RefCell<Vec<String>>,
    }

    impl Fake {
        fn new(deletes: Vec<Result<(), i32>>, adds: Vec<Result<(), i32>>) -> Fake {
            Fake { deletes: RefCell::new(deletes), adds: RefCell::new(adds), calls: RefCell::default() }
        }
    }

    impl RawItem for Fake {
        fn delete(&self) -> Result<(), i32> {
            self.calls.borrow_mut().push("delete".into());
            self.deletes.borrow_mut().remove(0)
        }
        fn add(&self, data: &[u8]) -> Result<(), i32> {
            self.calls.borrow_mut().push(format!("add {}", String::from_utf8_lossy(data)));
            self.adds.borrow_mut().remove(0)
        }
    }

    #[test]
    fn set_deletes_then_adds_never_updates() {
        // An existing (possibly planted) item: deleted first, then a fresh add.
        let f = Fake::new(vec![Ok(())], vec![Ok(())]);
        replace_item(&f, b"k").unwrap();
        assert_eq!(*f.calls.borrow(), ["delete", "add k"]);
        // No item: same sequence.
        let f = Fake::new(vec![Err(ERR_SEC_ITEM_NOT_FOUND)], vec![Ok(())]);
        replace_item(&f, b"k").unwrap();
        assert_eq!(*f.calls.borrow(), ["delete", "add k"]);
    }

    #[test]
    fn an_item_reappearing_is_deleted_again_once_then_refused() {
        let f = Fake::new(vec![Ok(()), Ok(())], vec![Err(ERR_SEC_DUPLICATE_ITEM), Ok(())]);
        replace_item(&f, b"k").unwrap();
        assert_eq!(*f.calls.borrow(), ["delete", "add k", "delete", "add k"]);
        let f = Fake::new(vec![Ok(()), Ok(())], vec![Err(ERR_SEC_DUPLICATE_ITEM), Err(ERR_SEC_DUPLICATE_ITEM)]);
        assert_eq!(replace_item(&f, b"k").unwrap_err().code, ErrorCode::KeyStore);
    }

    #[test]
    fn a_failed_delete_never_adds() {
        let f = Fake::new(vec![Err(-25293)], vec![]);
        assert_eq!(replace_item(&f, b"k").unwrap_err().code, ErrorCode::KeyStore);
        assert_eq!(*f.calls.borrow(), ["delete"]);
        let f = Fake::new(vec![Ok(())], vec![Err(-25308)]);
        assert_eq!(replace_item(&f, b"k").unwrap_err().code, ErrorCode::KeyStore);
    }
}
