//! Where the key that seals the tab sets is kept on macOS and Linux. Windows has DPAPI instead.

use chacha20poly1305::aead::Generate;

#[derive(Clone, Copy, PartialEq)]
pub struct Key(pub [u8; 32]);

impl Key {
    pub fn generate() -> Self {
        Key(chacha20poly1305::Key::generate().into())
    }
    /// Hex, because KDE Wallet only keeps text.
    #[cfg(unix)]
    fn to_hex(self) -> String {
        self.0.iter().map(|byte| format!("{byte:02x}")).collect()
    }
    #[cfg(any(unix, test))]
    fn from_hex(hex: &[u8]) -> Result<Self, KeyError> {
        let damaged = || KeyError::Unavailable("slate's key is damaged".into());
        let hex = std::str::from_utf8(hex).map_err(|_| damaged())?.trim();
        if hex.len() != 64 || !hex.bytes().all(|b| b.is_ascii_hexdigit()) {
            return Err(damaged());
        }
        let mut key = [0; 32];
        for (i, byte) in key.iter_mut().enumerate() {
            *byte = u8::from_str_radix(&hex[i * 2..i * 2 + 2], 16).map_err(|_| damaged())?;
        }
        Ok(Key(key))
    }
}

#[derive(Debug)]
pub enum KeyError {
    /// This machine has no such place to keep a key.
    Absent(String),
    /// It exists, but did not answer: locked, a dismissed prompt, a failure.
    Unavailable(String),
}

impl KeyError {
    pub fn into_reason(self) -> String {
        match self {
            KeyError::Absent(why) | KeyError::Unavailable(why) => why,
        }
    }
}

pub trait KeyStore: Send {
    /// None means the place answered, and holds no key.
    fn load(&self) -> Result<Option<Key>, KeyError>;
    /// Only called after `load` said None.
    fn create(&self, key: &Key) -> Result<(), KeyError>;
}

#[cfg(unix)]
const SERVICE: &str = "dev.mirako.slate";
#[cfg(unix)]
const ACCOUNT: &str = "tabs";

/// The login keychain.
#[cfg(target_os = "macos")]
pub struct Keychain;

#[cfg(target_os = "macos")]
impl KeyStore for Keychain {
    fn load(&self) -> Result<Option<Key>, KeyError> {
        use security_framework::passwords::{generic_password, PasswordOptions};
        const NOT_FOUND: i32 = -25300; // errSecItemNotFound
        match generic_password(PasswordOptions::new_generic_password(SERVICE, ACCOUNT)) {
            Ok(hex) => Key::from_hex(&hex).map(Some),
            Err(e) if e.code() == NOT_FOUND => Ok(None),
            Err(e) => Err(KeyError::Unavailable(format!("the keychain didn't give slate its key ({e})"))),
        }
    }

    fn create(&self, key: &Key) -> Result<(), KeyError> {
        security_framework::passwords::set_generic_password(SERVICE, ACCOUNT, key.to_hex().as_bytes())
            .map_err(|e| KeyError::Unavailable(format!("the keychain didn't take slate's key ({e})")))
    }
}

/// GNOME Keyring, KDE Wallet, KeePassXC: whatever answers as the Secret Service.
#[cfg(all(unix, not(target_os = "macos")))]
pub struct SecretService;

#[cfg(all(unix, not(target_os = "macos")))]
mod secret_service_store {
    use super::{Key, KeyError, KeyStore, SecretService, ACCOUNT, SERVICE};
    use secret_service::{blocking, EncryptionType, Error};
    use std::collections::HashMap;

    fn attributes() -> HashMap<&'static str, &'static str> {
        HashMap::from([("service", SERVICE), ("username", ACCOUNT)])
    }

    fn unavailable(e: Error) -> KeyError {
        KeyError::Unavailable(match e {
            Error::Locked | Error::Prompt => "the keyring is locked".into(),
            e => format!("the keyring didn't answer ({e})"),
        })
    }

    /// No session bus, nobody on it who keeps secrets, or a keyring that is installed but can't start.
    /// One that is running and fails is not absent.
    fn connecting(e: Error) -> KeyError {
        use zbus::Error as Bus;
        let nobody = match &e {
            Error::Unavailable => true,
            Error::Zbus(Bus::MethodError(name, ..)) => nobody_there(name),
            Error::Zbus(Bus::FDO(e)) => nobody_there(&zbus::DBusError::name(&**e)),
            Error::ZbusFdo(e) => nobody_there(&zbus::DBusError::name(e)),
            Error::Zbus(Bus::InputOutput(_)) => true, // the bus address leads nowhere
            _ => false,
        };
        if nobody {
            KeyError::Absent("no keyring (Secret Service) is running".into())
        } else {
            unavailable(e)
        }
    }

    fn nobody_there(error: &str) -> bool {
        let error = error.strip_prefix("org.freedesktop.DBus.Error.").unwrap_or("");
        matches!(error, "ServiceUnknown" | "NameHasNoOwner") || error.starts_with("Spawn.")
    }

    /// On a thread of its own: zbus blocks on its own executor, which must not nest in tokio's.
    fn with<T: Send>(work: impl FnOnce(&blocking::SecretService) -> Result<T, KeyError> + Send) -> Result<T, KeyError> {
        std::thread::scope(|scope| {
            scope
                .spawn(|| work(&blocking::SecretService::connect(EncryptionType::Dh).map_err(connecting)?))
                .join()
                .unwrap_or_else(|_| Err(KeyError::Unavailable("the keyring call failed".into())))
        })
    }

    impl KeyStore for SecretService {
        fn load(&self) -> Result<Option<Key>, KeyError> {
            with(|service| {
                let found = service.search_items(attributes()).map_err(unavailable)?;
                let Some(item) = found.unlocked.first().or(found.locked.first()) else {
                    // Some services leave locked collections out of a search. "Not found" only counts
                    // once the place the key would be in is open.
                    let home = match service.get_default_collection() {
                        Ok(home) => home,
                        Err(Error::NoResult) => return Ok(None),
                        Err(e) => return Err(unavailable(e)),
                    };
                    if !home.is_locked().map_err(unavailable)? {
                        return Ok(None);
                    }
                    home.unlock().map_err(unavailable)?;
                    home.ensure_unlocked().map_err(unavailable)?;
                    return home.search_items(attributes()).map_err(unavailable)?.first().map(read).transpose();
                };
                read(item).map(Some)
            })
        }

        fn create(&self, key: &Key) -> Result<(), KeyError> {
            with(|service| {
                let home = service.get_default_collection().map_err(|e| match e {
                    Error::NoResult => KeyError::Absent("the keyring has no default collection".into()),
                    e => unavailable(e),
                })?;
                home.create_item("slate: key for unsaved tabs", attributes(), key.to_hex().as_bytes(), false, "text/plain")
                    .map_err(unavailable)?;
                Ok(())
            })
        }
    }

    fn read(item: &blocking::Item) -> Result<Key, KeyError> {
        if item.is_locked().map_err(unavailable)? {
            item.unlock().map_err(unavailable)?;
        }
        Key::from_hex(&item.get_secret().map_err(unavailable)?)
    }
}

/// A key beside the tab sets, readable by this user only. Weaker than a keyring: a copy of the
/// whole folder takes the key along.
#[cfg(unix)]
#[cfg_attr(target_os = "macos", allow(dead_code))]
pub struct KeyFile(std::path::PathBuf);

#[cfg(unix)]
#[cfg_attr(target_os = "macos", allow(dead_code))]
impl KeyFile {
    pub fn new(dir: &std::path::Path) -> Self {
        KeyFile(dir.join("tabs.key"))
    }
}

#[cfg(unix)]
impl KeyStore for KeyFile {
    fn load(&self) -> Result<Option<Key>, KeyError> {
        match std::fs::read(&self.0) {
            Ok(hex) => Key::from_hex(&hex).map(Some),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
            Err(e) => Err(KeyError::Unavailable(format!("{} could not be read: {e}", self.0.display()))),
        }
    }

    /// Whole or not at all, and on the disk before anything is sealed with it.
    fn create(&self, key: &Key) -> Result<(), KeyError> {
        use std::{fs, io::Write, os::unix::fs::OpenOptionsExt};
        let tmp = self.0.with_extension("key.tmp");
        let _ = fs::remove_file(&tmp); // left by a crash; it may have other permissions
        let write = || -> std::io::Result<()> {
            let mut file = fs::OpenOptions::new().write(true).create_new(true).mode(0o600).open(&tmp)?;
            file.write_all(key.to_hex().as_bytes())?;
            file.sync_all()?;
            fs::hard_link(&tmp, &self.0)?; // unlike rename, refuses to replace a key
            fs::remove_file(&tmp)?;
            fs::File::open(self.0.parent().unwrap_or(&self.0))?.sync_all()
        };
        write().map_err(|e| KeyError::Unavailable(format!("{} could not be written: {e}", self.0.display())))
    }
}

#[cfg(test)]
pub mod fake {
    use super::{Key, KeyError, KeyStore};
    use std::sync::{Arc, Mutex};

    #[derive(Clone, Copy, Debug, Default, PartialEq)]
    pub enum Mood {
        #[default]
        Working,
        Locked,
        Absent,
        /// Answers, but the key is gone.
        Empty,
    }

    #[derive(Default)]
    struct State {
        mood: Mood,
        key: Option<Key>,
        loads: usize,
        creates: usize,
    }

    /// Clones share one state, so a test can keep a hand on the store it gave away.
    #[derive(Clone, Default)]
    pub struct FakeStore(Arc<Mutex<State>>);

    impl FakeStore {
        pub fn set(&self, mood: Mood) {
            self.0.lock().unwrap().mood = mood;
        }
        pub fn loads(&self) -> usize {
            self.0.lock().unwrap().loads
        }
        pub fn creates(&self) -> usize {
            self.0.lock().unwrap().creates
        }
    }

    impl KeyStore for FakeStore {
        fn load(&self) -> Result<Option<Key>, KeyError> {
            let mut state = self.0.lock().unwrap();
            state.loads += 1;
            match state.mood {
                Mood::Working => Ok(state.key),
                Mood::Locked => Err(KeyError::Unavailable("locked".into())),
                Mood::Absent => Err(KeyError::Absent("absent".into())),
                Mood::Empty => Ok(None),
            }
        }
        fn create(&self, key: &Key) -> Result<(), KeyError> {
            let mut state = self.0.lock().unwrap();
            state.creates += 1;
            state.key = Some(*key);
            Ok(())
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_key_that_is_not_64_hex_digits_is_refused() {
        assert!(Key::from_hex("ab".repeat(32).as_bytes()).is_ok_and(|key| key.0 == [0xab; 32]));
        for bad in ["", "ab", &"zz".repeat(32), &"é".repeat(32)] {
            assert!(Key::from_hex(bad.as_bytes()).is_err(), "{bad}");
        }
    }

    #[cfg(unix)]
    #[test]
    fn a_key_file_is_private_and_never_replaced() {
        use std::os::unix::fs::PermissionsExt;
        let dir = std::env::temp_dir().join(format!("slate-key-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let store = KeyFile::new(&dir);
        assert!(store.load().unwrap().is_none());
        let key = Key::generate();
        store.create(&key).unwrap();
        assert!(store.load().unwrap() == Some(key));
        assert_eq!(std::fs::metadata(dir.join("tabs.key")).unwrap().permissions().mode() & 0o777, 0o600);
        assert!(store.create(&Key::generate()).is_err());
        assert!(store.load().unwrap() == Some(key));
        std::fs::write(dir.join("tabs.key"), "short").unwrap();
        assert!(store.load().is_err()); // damaged is not absent
        std::fs::remove_dir_all(&dir).unwrap();
    }
}
