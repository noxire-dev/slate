//! slate's own files: the tab sets, settings, workspaces, keys and vimrc.
//!
//! Everything here runs on one thread (see `run` in lib.rs), so writes land in the order the page
//! sent them and two of them never share a temporary file.

use crate::vault::{OpenError, Vault};
use std::{collections::HashSet, fs, io::ErrorKind, path::Path};

/// The tab sets hold unsaved text, which can be anything the user pasted. Those are encrypted;
/// settings, keys and vimrc stay plain so they can be edited by hand.
fn holds_tabs(name: &str) -> bool {
    name == "session" || name.starts_with("ws-")
}

pub struct StateFiles {
    vault: Box<dyn Vault>,
    /// Files that are there but couldn't be read. Nothing may be written over them.
    held: HashSet<String>,
    /// What was set aside since the page last asked, for it to put on screen.
    set_aside: Vec<String>,
}

impl StateFiles {
    pub fn new(vault: Box<dyn Vault>) -> Self {
        StateFiles { vault, held: HashSet::new(), set_aside: Vec::new() }
    }

    pub fn take_set_aside(&mut self) -> Vec<String> {
        std::mem::take(&mut self.set_aside)
    }

    /// The saved file, or None if there isn't one. A file that no longer parses is moved aside
    /// rather than overwritten. An error means the file is there and stays there, protected from
    /// writes, until a later read succeeds.
    pub fn read(&mut self, path: &Path, name: &str) -> Result<Option<String>, String> {
        let read = self.try_read(path, name);
        match read {
            Ok(_) => self.held.remove(name),
            Err(_) => self.held.insert(name.to_string()),
        };
        read
    }

    fn try_read(&mut self, path: &Path, name: &str) -> Result<Option<String>, String> {
        let bytes = match fs::read(path) {
            Ok(bytes) => bytes,
            Err(e) if e.kind() == ErrorKind::NotFound => {
                if holds_tabs(name) {
                    self.vault.ready()?; // a keyring that must be unlocked asks now, not at the first keystroke
                }
                return Ok(None);
            }
            Err(e) => return Err(format!("{name} couldn't be read: {e}")),
        };
        let (json, sealed) = match self.vault.open(&bytes) {
            Ok(opened) => opened,
            Err(OpenError::KeyUnavailable(why)) => return Err(why),
            Err(OpenError::Unreadable) => {
                self.move_aside(path, "couldn't be decrypted: saved under another account or computer, or damaged")?;
                return Ok(None);
            }
        };
        // vimrc is not JSON; keys is hand-edited, so a typo is reported by the page, not moved aside.
        if !matches!(name, "vimrc" | "keys") && serde_json::from_str::<serde::de::IgnoredAny>(&json).is_err() {
            self.move_aside(path, "was damaged")?;
            return Ok(None);
        }
        // Tabs saved before encryption get sealed the first time they are read.
        if holds_tabs(name) && !sealed {
            self.vault.ready()?;
            let _ = self.write_file(path, name, &json);
        }
        Ok(Some(json))
    }

    pub fn write(&mut self, path: &Path, name: &str, json: &str) -> Result<(), String> {
        if self.held.contains(name) {
            return Err(format!("{name} is on disk but couldn't be read, so slate won't write over it"));
        }
        self.write_file(path, name, json)
    }

    /// Write-then-rename, so a crash mid-write leaves the previous file intact.
    fn write_file(&mut self, path: &Path, name: &str, json: &str) -> Result<(), String> {
        let bytes = if holds_tabs(name) { self.vault.seal(json)? } else { json.as_bytes().to_vec() };
        let tmp = path.with_extension("json.tmp");
        fs::write(&tmp, bytes).map_err(|e| e.to_string())?;
        fs::rename(&tmp, path).map_err(|e| e.to_string())
    }

    /// Moves an unreadable state file to `<name>.corrupt-<unix nanos>.json`, so a second one can't
    /// replace the first. If it can't be moved it is held, or the next save would destroy it.
    fn move_aside(&mut self, path: &Path, why: &str) -> Result<(), String> {
        let nanos = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0, |d| d.as_nanos());
        let aside = path.with_extension(format!("corrupt-{nanos}.json"));
        let name = |p: &Path| p.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
        fs::rename(path, &aside).map_err(|e| format!("{} {why}, and couldn't be moved aside ({e})", name(path)))?;
        self.set_aside.push(format!("{} {why}. It was kept as {} and slate started it fresh.", name(path), name(&aside)));
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::StateFiles;
    use crate::{
        keys::fake::{FakeStore, Mood},
        vault::Keyed,
    };
    use std::{fs, path::PathBuf};

    const TABS: &str = r#"{"tabs":[{"text":"the only copy"}]}"#;

    fn folder(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("slate-state-{name}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn files(dir: &std::path::Path, keyring: &FakeStore) -> StateFiles {
        StateFiles::new(Box::new(Keyed::new(dir, Box::new(keyring.clone()), None)))
    }

    #[test]
    fn tabs_behind_a_locked_keyring_stay_put_and_cannot_be_written_over() {
        let (dir, keyring) = (folder("locked"), FakeStore::default());
        let session = dir.join("session.json");
        files(&dir, &keyring).write(&session, "session", TABS).unwrap();
        let sealed = fs::read(&session).unwrap();

        keyring.set(Mood::Locked);
        let mut state = files(&dir, &keyring);
        assert!(state.read(&session, "session").is_err());
        assert!(state.write(&session, "session", "{}").is_err());
        keyring.set(Mood::Working); // unlocked behind our back: still not read, so still not writable
        assert!(state.write(&session, "session", "{}").is_err());
        assert_eq!(fs::read(&session).unwrap(), sealed);
        assert_eq!(fs::read_dir(&dir).unwrap().count(), 1); // nothing set aside
        assert!(state.take_set_aside().is_empty());

        assert_eq!(state.read(&session, "session").unwrap().as_deref(), Some(TABS)); // Retry
        state.write(&session, "session", r#"{"tabs":[]}"#).unwrap();
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn a_damaged_file_is_kept_under_another_name_and_reported_once() {
        let (dir, keyring) = (folder("aside"), FakeStore::default());
        let file = dir.join("ws-x-1.json");
        let mut state = files(&dir, &keyring);
        for (damage, why) in [(&b"slate-xchacha1\nkgarbage"[..], "couldn't be decrypted"), (b"{\"tabs\":", "was damaged"), (&[0xff, 0xfe], "couldn't be decrypted")] {
            fs::write(&file, damage).unwrap();
            assert_eq!(state.read(&file, "ws-x-1"), Ok(None));
            assert!(!file.exists());
            let notes = state.take_set_aside();
            assert!(notes.len() == 1 && notes[0].starts_with(&format!("ws-x-1.json {why}")) && notes[0].contains("It was kept as ws-x-1.corrupt-"), "{notes:?}");
        }
        assert_eq!(fs::read_dir(&dir).unwrap().count(), 3);
        assert!(state.take_set_aside().is_empty());
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn plain_tabs_are_sealed_on_first_read_and_settings_stay_plain() {
        let (dir, keyring) = (folder("plain"), FakeStore::default());
        let (session, settings) = (dir.join("session.json"), dir.join("settings.json"));
        fs::write(&session, TABS).unwrap();
        let mut state = files(&dir, &keyring);
        assert_eq!(state.read(&session, "session").unwrap().as_deref(), Some(TABS));
        assert!(fs::read(&session).unwrap().starts_with(b"slate-xchacha1\nk"));
        state.write(&settings, "settings", "{}").unwrap();
        assert_eq!(fs::read(&settings).unwrap(), b"{}");
        // A file that is there but can't be read is not "no file": here, a folder in its place.
        fs::create_dir(dir.join("ws-y-1.json")).unwrap();
        assert!(state.read(&dir.join("ws-y-1.json"), "ws-y-1").is_err());
        fs::remove_dir_all(dir).unwrap();
    }
}
