//! Unsaved tabs at rest, locked to this user.
//!
//! A copy of the file (a backup sweep, a synced folder, another account, a pulled disk) is
//! unreadable. Malware running as the same user is not stopped: slate itself has to read the file.
//!
//! Windows seals with DPAPI, which keeps the key itself. A big tab set gets a random key, and only
//! that key goes through DPAPI. macOS and Linux seal with a random key of
//! slate's own (`Keyed`), kept in the Keychain or the Secret Service.

#[cfg(any(not(windows), test))]
pub use keyed::Keyed;

/// Why a sealed file didn't open.
#[derive(Debug, PartialEq)]
pub enum OpenError {
    /// The file is probably fine; its key can't be had right now. It must stay where it is.
    #[cfg_attr(windows, allow(dead_code))] // DPAPI only says yes or no
    KeyUnavailable(String),
    /// Damaged, or sealed under another account or on another computer.
    Unreadable,
}

/// What seals the tab sets. Passed in, so the tests never touch a real keychain.
pub trait Vault: Send {
    /// Makes sure `seal` will have a key, creating one the first time. An error is worth a retry.
    fn ready(&mut self) -> Result<(), String>;
    fn seal(&mut self, text: &str) -> Result<Vec<u8>, String>;
    /// The text, and whether it was sealed. A file from before encryption is plain JSON and is read as is.
    fn open(&mut self, bytes: &[u8]) -> Result<(String, bool), OpenError>;
}

/// This machine's vault, for state files in `dir`.
pub fn platform(dir: &std::path::Path) -> Box<dyn Vault> {
    #[cfg(windows)]
    {
        let _ = dir;
        Box::new(dpapi::Dpapi)
    }
    #[cfg(target_os = "macos")]
    {
        Box::new(Keyed::new(dir, Box::new(crate::keys::Keychain), None))
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        Box::new(Keyed::new(dir, Box::new(crate::keys::SecretService), Some(Box::new(crate::keys::KeyFile::new(dir)))))
    }
}

#[cfg(windows)]
mod dpapi {
    use super::{OpenError, Vault};
    use chacha20poly1305::{
        aead::{Aead, Generate, KeyInit},
        Key, XChaCha20Poly1305, XNonce,
    };
    use std::ptr::{null, null_mut};
    use windows_sys::Win32::Foundation::LocalFree;
    use windows_sys::Win32::Security::Cryptography::{
        CryptProtectData, CryptUnprotectData, CRYPTPROTECT_UI_FORBIDDEN, CRYPT_INTEGER_BLOB,
    };

    const MAGIC: &[u8] = b"slate-dpapi1\n";
    /// On disk: this, the length of the locked key (u32, little-endian), the locked key, the
    /// 24-byte nonce, the text. The key is new for every write.
    const MAGIC_BIG: &[u8] = b"slate-dpapi2\n";
    /// DPAPI needs some 300 ms for 6 MB, at launch and after every typing pause. Below this size it
    /// takes a few, and the file stays one that slate 0.1.0 can read.
    const BIG: usize = 256 * 1024;
    /// Ties the blob to slate, so another app's DPAPI call can't open it by accident.
    const ENTROPY: &[u8] = b"dev.mirako.slate";

    pub struct Dpapi;

    impl Vault for Dpapi {
        fn ready(&mut self) -> Result<(), String> {
            Ok(())
        }

        fn seal(&mut self, text: &str) -> Result<Vec<u8>, String> {
            if text.len() > BIG {
                return seal_big(text);
            }
            let mut out = MAGIC.to_vec();
            out.extend(protect(text.as_bytes())?);
            Ok(out)
        }

        fn open(&mut self, bytes: &[u8]) -> Result<(String, bool), OpenError> {
            if let Some(rest) = bytes.strip_prefix(MAGIC_BIG) {
                let text = open_big(rest).and_then(|plain| String::from_utf8(plain).ok()).ok_or(OpenError::Unreadable)?;
                return Ok((text, true));
            }
            let (plain, sealed) = match bytes.strip_prefix(MAGIC) {
                Some(blob) => (unprotect(blob).map_err(|_| OpenError::Unreadable)?, true),
                None => (bytes.to_vec(), false),
            };
            String::from_utf8(plain).map(|text| (text, sealed)).map_err(|_| OpenError::Unreadable)
        }
    }

    fn seal_big(text: &str) -> Result<Vec<u8>, String> {
        let failed = |e| format!("could not encrypt: {e}");
        let key = Key::try_generate().map_err(|e| failed(e.to_string()))?;
        let nonce = XNonce::try_generate().map_err(|e| failed(e.to_string()))?;
        let locked = protect(&key)?;
        let sealed = XChaCha20Poly1305::new(&key).encrypt(&nonce, text.as_bytes()).map_err(|e| failed(e.to_string()))?;
        Ok([MAGIC_BIG, &(locked.len() as u32).to_le_bytes(), &locked, &nonce, &sealed].concat())
    }

    fn open_big(rest: &[u8]) -> Option<Vec<u8>> {
        let (length, rest) = rest.split_first_chunk::<4>()?;
        let (locked, rest) = rest.split_at_checked(u32::from_le_bytes(*length) as usize)?;
        let (nonce, sealed) = rest.split_first_chunk::<24>()?;
        let key: [u8; 32] = unprotect(locked).ok()?.try_into().ok()?;
        XChaCha20Poly1305::new(&key.into()).decrypt(&XNonce::from(*nonce), sealed).ok()
    }

    fn blob(bytes: &[u8]) -> CRYPT_INTEGER_BLOB {
        CRYPT_INTEGER_BLOB { cbData: bytes.len() as u32, pbData: bytes.as_ptr() as *mut u8 }
    }

    fn take(out: CRYPT_INTEGER_BLOB) -> Vec<u8> {
        // SAFETY: DPAPI allocated cbData bytes at pbData with LocalAlloc; copy them, then free.
        unsafe {
            let bytes = std::slice::from_raw_parts(out.pbData, out.cbData as usize).to_vec();
            LocalFree(out.pbData as _);
            bytes
        }
    }

    fn protect(plain: &[u8]) -> Result<Vec<u8>, String> {
        let mut out = CRYPT_INTEGER_BLOB { cbData: 0, pbData: null_mut() };
        // SAFETY: the input blobs borrow live slices for the duration of the call.
        let ok = unsafe { CryptProtectData(&blob(plain), null(), &blob(ENTROPY), null(), null(), CRYPTPROTECT_UI_FORBIDDEN, &mut out) };
        if ok == 0 {
            return Err(format!("could not encrypt: {}", std::io::Error::last_os_error()));
        }
        Ok(take(out))
    }

    fn unprotect(sealed: &[u8]) -> Result<Vec<u8>, String> {
        let mut out = CRYPT_INTEGER_BLOB { cbData: 0, pbData: null_mut() };
        // SAFETY: as above.
        let ok = unsafe { CryptUnprotectData(&blob(sealed), null_mut(), &blob(ENTROPY), null(), null(), CRYPTPROTECT_UI_FORBIDDEN, &mut out) };
        if ok == 0 {
            return Err(format!("could not decrypt: {}", std::io::Error::last_os_error()));
        }
        Ok(take(out))
    }
}

/// Seals with a random key of slate's own: XChaCha20-Poly1305, a fresh nonce for every write.
///
/// On disk: `slate-xchacha1\n`, one byte naming where the key lives, the 24-byte nonce, the text.
#[cfg(any(not(windows), test))]
mod keyed {
    use super::{OpenError, Vault};
    use crate::keys::{Key, KeyError, KeyStore};
    use chacha20poly1305::{
        aead::{Aead, Generate, KeyInit, Payload},
        XChaCha20Poly1305, XNonce,
    };
    use std::{fs, io::Read, path::PathBuf};

    const MAGIC: &[u8] = b"slate-xchacha1\n";
    const NONCE: usize = 24;

    #[derive(Clone, Copy, PartialEq)]
    enum Source {
        /// The Keychain, or the Secret Service.
        Keyring,
        /// A file beside the tab sets, on a Linux with no Secret Service.
        File,
    }

    impl Source {
        fn byte(self) -> u8 {
            match self {
                Source::Keyring => b'k',
                Source::File => b'f',
            }
        }
        fn from_byte(byte: u8) -> Option<Self> {
            [Source::Keyring, Source::File].into_iter().find(|source| source.byte() == byte)
        }
    }

    pub struct Keyed {
        dir: PathBuf,
        keyring: Box<dyn KeyStore>,
        file: Option<Box<dyn KeyStore>>,
        /// Keys already fetched: a write follows every typing pause, and a keychain may prompt.
        keyring_key: Option<Key>,
        file_key: Option<Key>,
        /// Which of the two seals. Settled once, by `ready`.
        sealing: Option<Source>,
    }

    impl Keyed {
        /// `file` is where the key goes if the keyring does not exist on this machine.
        pub fn new(dir: &std::path::Path, keyring: Box<dyn KeyStore>, file: Option<Box<dyn KeyStore>>) -> Self {
            Keyed { dir: dir.to_path_buf(), keyring, file, keyring_key: None, file_key: None, sealing: None }
        }

        /// The key from `source`, or None if that place answered and has none.
        fn key(&mut self, source: Source) -> Result<Option<Key>, KeyError> {
            let (cached, store) = match source {
                Source::Keyring => (&mut self.keyring_key, Some(&self.keyring)),
                Source::File => (&mut self.file_key, self.file.as_ref()),
            };
            if cached.is_none() {
                *cached = store.map(|store| store.load()).transpose()?.flatten();
            }
            Ok(*cached)
        }

        /// Makes a key and reads it back before anything is sealed with it.
        fn create(&mut self, source: Source) -> Result<(), KeyError> {
            let key = Key::generate();
            let store = match source {
                Source::Keyring => Some(&self.keyring),
                Source::File => self.file.as_ref(),
            };
            store.ok_or_else(|| KeyError::Absent("there is nowhere to keep a key".into()))?.create(&key)?;
            if self.key(source)? != Some(key) {
                (self.keyring_key, self.file_key) = (None, None);
                return Err(KeyError::Unavailable("the new key could not be read back".into()));
            }
            Ok(())
        }

        /// The files in the folder sealed with a key from `source`. An unreadable one is an error:
        /// it might need the key we are about to decide does not matter.
        fn sealed_with(&self, source: Source) -> Result<Vec<String>, String> {
            let mut names = Vec::new();
            for entry in fs::read_dir(&self.dir).map_err(|e| e.to_string())? {
                let entry = entry.map_err(|e| e.to_string())?;
                let name = entry.file_name().to_string_lossy().into_owned();
                if !name.contains(".json") || entry.path().is_dir() {
                    continue;
                }
                let mut head = Vec::new();
                match fs::File::open(entry.path()).and_then(|file| file.take(MAGIC.len() as u64 + 1).read_to_end(&mut head)) {
                    Ok(_) => {}
                    Err(e) if e.kind() == std::io::ErrorKind::NotFound => continue,
                    Err(e) => return Err(format!("{name} could not be read: {e}")),
                }
                if head.strip_prefix(MAGIC) == Some(&[source.byte()]) {
                    names.push(name);
                }
            }
            names.sort();
            Ok(names)
        }
    }

    fn missing(names: &[String], dir: &std::path::Path) -> String {
        format!(
            "the key that opens {} is missing. If it is gone for good, move those files out of {} and start slate again",
            names.join(", "),
            dir.display()
        )
    }

    impl Vault for Keyed {
        /// A key is only ever created when no file in the folder needs one that already existed.
        fn ready(&mut self) -> Result<(), String> {
            if self.sealing.is_some() {
                return Ok(());
            }
            for source in [Source::Keyring, Source::File] {
                let names = self.sealed_with(source)?;
                if !names.is_empty() {
                    self.key(source).map_err(KeyError::into_reason)?.ok_or_else(|| missing(&names, &self.dir))?;
                    self.sealing = Some(source);
                    return Ok(());
                }
            }
            // Nothing sealed yet. Once a key file exists it stays in use, so a keyring that comes and
            // goes can't scatter the tab sets over two keys.
            if self.key(Source::File).map_err(KeyError::into_reason)?.is_some() {
                self.sealing = Some(Source::File);
                return Ok(());
            }
            let keyring = match self.key(Source::Keyring) {
                Ok(Some(_)) => Ok(()),
                Ok(None) => self.create(Source::Keyring),
                Err(e) => Err(e),
            };
            self.sealing = Some(match keyring {
                Ok(()) => Source::Keyring,
                Err(KeyError::Absent(_)) if self.file.is_some() => {
                    self.create(Source::File).map_err(KeyError::into_reason)?;
                    Source::File
                }
                Err(e) => return Err(e.into_reason()),
            });
            Ok(())
        }

        fn seal(&mut self, text: &str) -> Result<Vec<u8>, String> {
            self.ready()?;
            let source = self.sealing.ok_or("no key")?;
            let key = self.key(source).map_err(KeyError::into_reason)?.ok_or("no key")?;
            let nonce = XNonce::try_generate().map_err(|e| format!("could not encrypt: {e}"))?;
            let mut out = [MAGIC, &[source.byte()]].concat();
            let sealed = XChaCha20Poly1305::new(&key.0.into())
                .encrypt(&nonce, Payload { msg: text.as_bytes(), aad: &out })
                .map_err(|_| "could not encrypt")?;
            out.extend_from_slice(&nonce);
            out.extend(sealed);
            Ok(out)
        }

        fn open(&mut self, bytes: &[u8]) -> Result<(String, bool), OpenError> {
            let text = |plain: Vec<u8>| String::from_utf8(plain).map_err(|_| OpenError::Unreadable);
            let Some(rest) = bytes.strip_prefix(MAGIC) else {
                return Ok((text(bytes.to_vec())?, false));
            };
            if rest.len() < 1 + NONCE {
                return Err(OpenError::Unreadable);
            }
            let source = Source::from_byte(rest[0]).ok_or(OpenError::Unreadable)?;
            let nonce = XNonce::try_from(&rest[1..1 + NONCE]).map_err(|_| OpenError::Unreadable)?;
            let key = self
                .key(source)
                .map_err(|e| OpenError::KeyUnavailable(e.into_reason()))?
                .ok_or_else(|| OpenError::KeyUnavailable(missing(&self.sealed_with(source).unwrap_or_default(), &self.dir)))?;
            let plain = XChaCha20Poly1305::new(&key.0.into())
                .decrypt(&nonce, Payload { msg: &rest[1 + NONCE..], aad: &bytes[..MAGIC.len() + 1] })
                .map_err(|_| OpenError::Unreadable)?;
            Ok((text(plain)?, true))
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::keys::fake::{FakeStore, Mood};

    const TEXT: &str = r#"{"tabs":[{"text":"hunter2"}]}"#;

    #[cfg(windows)]
    #[test]
    fn dpapi_text_round_trips_and_does_not_show_on_disk() {
        let mut vault = platform(std::path::Path::new("."));
        let sealed = vault.seal(TEXT).unwrap();
        assert!(sealed.starts_with(b"slate-dpapi1\n"));
        assert!(!sealed.windows(7).any(|w| w == b"hunter2"));
        assert_eq!(vault.open(&sealed).unwrap(), (TEXT.to_string(), true));
        assert_eq!(vault.open(TEXT.as_bytes()).unwrap(), (TEXT.to_string(), false));
        assert_eq!(vault.open(b"slate-dpapi1\ngarbage"), Err(OpenError::Unreadable));
    }

    #[cfg(windows)]
    #[test]
    fn a_big_tab_set_round_trips_and_any_damage_is_noticed() {
        let mut vault = platform(std::path::Path::new("."));
        let text = format!("{{\"tabs\":\"{}\"}}", "hunter2 é ".repeat(60_000));
        let sealed = vault.seal(&text).unwrap();
        assert!(sealed.starts_with(b"slate-dpapi2\n"));
        assert!(!sealed.windows(7).any(|w| w == b"hunter2"));
        assert!(vault.open(&sealed) == Ok((text.clone(), true)));
        assert_ne!(sealed, vault.seal(&text).unwrap());
        for at in [13, 40, sealed.len() / 2, sealed.len() - 1] {
            let mut bent = sealed.clone();
            bent[at] ^= 1;
            assert!(vault.open(&bent) == Err(OpenError::Unreadable), "byte {at}");
        }
        for cut in [13, 15, 60, 300, sealed.len() - 1] {
            assert!(vault.open(&sealed[..cut]) == Err(OpenError::Unreadable), "cut at {cut}");
        }
    }

    fn folder(name: &str) -> std::path::PathBuf {
        let dir = std::env::temp_dir().join(format!("slate-vault-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn keyed_text_round_trips_with_a_fresh_nonce_and_refuses_tampering() {
        let keyring = FakeStore::default();
        let dir = folder("round");
        let mut vault = Keyed::new(&dir, Box::new(keyring.clone()), None);
        let (one, two) = (vault.seal(TEXT).unwrap(), vault.seal(TEXT).unwrap());
        assert!(one.starts_with(b"slate-xchacha1\nk"));
        assert!(!one.windows(7).any(|w| w == b"hunter2"));
        assert_ne!(one, two);
        assert_eq!(keyring.loads(), 2); // asked once, read back once, then cached
        assert_eq!(vault.open(&one).unwrap(), (TEXT.to_string(), true));
        assert_eq!(vault.open(TEXT.as_bytes()).unwrap(), (TEXT.to_string(), false));
        for at in [15, 16, 60] {
            let mut bent = one.clone();
            bent[at] ^= 1;
            assert_eq!(vault.open(&bent), Err(OpenError::Unreadable), "byte {at}");
        }
        assert_eq!(vault.open(&one[..20]), Err(OpenError::Unreadable));
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn a_locked_keyring_is_not_a_damaged_file_and_never_gets_a_second_key() {
        let keyring = FakeStore::default();
        let dir = folder("locked");
        let sealed = Keyed::new(&dir, Box::new(keyring.clone()), None).seal(TEXT).unwrap();
        std::fs::write(dir.join("session.json"), &sealed).unwrap();

        // Next start: locked, then gone altogether, then answering but without the key.
        let file = FakeStore::default();
        let mut vault = Keyed::new(&dir, Box::new(keyring.clone()), Some(Box::new(file.clone())));
        for mood in [Mood::Locked, Mood::Absent, Mood::Empty] {
            keyring.set(mood);
            assert!(matches!(vault.open(&sealed), Err(OpenError::KeyUnavailable(_))), "{mood:?}");
            assert!(vault.seal("{}").is_err(), "{mood:?}");
        }
        assert_eq!((keyring.creates(), file.creates()), (1, 0));

        keyring.set(Mood::Working);
        assert_eq!(vault.open(&sealed).unwrap().0, TEXT);
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn with_no_keyring_the_key_file_is_used_and_kept_in_use() {
        let (keyring, file) = (FakeStore::default(), FakeStore::default());
        let dir = folder("file");
        let vault = || Keyed::new(&dir, Box::new(keyring.clone()), Some(Box::new(file.clone())));
        // Locked is not absent: the person can still unlock it.
        keyring.set(Mood::Locked);
        assert!(vault().ready().is_err());
        assert_eq!(file.creates(), 0);

        keyring.set(Mood::Absent);
        let sealed = vault().seal(TEXT).unwrap();
        assert!(sealed.starts_with(b"slate-xchacha1\nf"));
        std::fs::write(dir.join("session.json"), &sealed).unwrap();

        // A keyring turning up later doesn't split the tab sets over two keys.
        keyring.set(Mood::Working);
        assert!(vault().seal(TEXT).unwrap().starts_with(b"slate-xchacha1\nf"));
        assert_eq!(vault().open(&sealed).unwrap().0, TEXT);
        assert_eq!(keyring.creates(), 0);

        // Without its key file, the sealed file is held, not replaced.
        file.set(Mood::Empty);
        assert!(matches!(vault().open(&sealed), Err(OpenError::KeyUnavailable(_))));
        assert!(vault().seal(TEXT).is_err());
        assert_eq!((keyring.creates(), file.creates()), (0, 1));
        std::fs::remove_dir_all(dir).unwrap();
    }
}
