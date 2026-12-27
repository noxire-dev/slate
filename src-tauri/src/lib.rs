mod grants;
#[cfg(any(not(windows), test))]
mod keys;
#[cfg(target_os = "macos")]
mod macos;
mod state;
mod vault;

use std::{fs, path::PathBuf, sync::Mutex};
use tauri::{AppHandle, Emitter, Manager};
use tauri_plugin_dialog::{DialogExt, MessageDialogButtons, MessageDialogKind};

/// slate's own files. See state.rs.
struct StateStore(Mutex<state::StateFiles>);

/// The files the user has let slate touch. See grants.rs for why.
struct GrantStore(Mutex<grants::Grants>);

fn grants_file(app: &AppHandle) -> Option<PathBuf> {
    app.path().app_local_data_dir().ok().map(|dir| dir.join("grants.json"))
}

/// Records that the user pointed at this file, and remembers it across restarts.
fn grant(app: &AppHandle, path: &str) {
    let store = app.state::<GrantStore>();
    let mut grants = store.0.lock().unwrap();
    let folder = std::path::Path::new(path).parent().map(|p| p.to_string_lossy().into_owned()).unwrap_or_default();
    grants.grant(path, workspace_for(&folder, &[]).as_deref());
    if let (Some(file), Ok(json)) = (grants_file(app), serde_json::to_string(&*grants)) {
        let _ = fs::write(file, json);
    }
}

/// Loads the grant list. The first time, there isn't one: every file already open in a saved tab
/// set was opened by the user under the old rules, so those are carried in once.
fn load_grants(app: &AppHandle) -> grants::Grants {
    let Some(file) = grants_file(app) else { return Default::default() };
    if let Some(saved) = fs::read_to_string(&file).ok().and_then(|json| serde_json::from_str(&json).ok()) {
        return saved;
    }
    let mut seeded = grants::Grants::default();
    let sets = file.parent().and_then(|dir| fs::read_dir(dir).ok()).into_iter().flatten().flatten();
    for set in sets.filter(|e| e.file_name().to_string_lossy().ends_with(".json")) {
        let json = fs::read_to_string(set.path()).ok().and_then(|text| serde_json::from_str::<serde_json::Value>(&text).ok());
        for tab in json.as_ref().and_then(|j| j["tabs"].as_array()).into_iter().flatten() {
            if let Some(path) = tab["path"].as_str() {
                let folder = std::path::Path::new(path).parent().map(|p| p.to_string_lossy().into_owned()).unwrap_or_default();
                seeded.grant(path, workspace_for(&folder, &[]).as_deref());
            }
        }
    }
    // Kept now, not at the next grant: the tab sets are about to be encrypted, and can't be read here again.
    if let Ok(json) = serde_json::to_string(&seeded) {
        let _ = fs::write(file, json);
    }
    seeded
}

/// Passes if the user already granted this path; otherwise asks them, in a native dialog the page
/// cannot answer for them, and remembers a yes.
fn allow(app: &AppHandle, path: &str, write: bool) -> Result<(), String> {
    let granted = {
        let store = app.state::<GrantStore>();
        let grants = store.0.lock().unwrap();
        if write { grants.may_write(path) } else { grants.may_read(path) }
    };
    if granted {
        return Ok(());
    }
    let verb = if write { "save to" } else { "open" };
    if grants::key(path).is_none() {
        return Err(format!("Couldn't {verb} {path}: it isn't a full path."));
    }
    let mut ask = app
        .dialog()
        .message(format!("Let slate {verb} this file?\n\n{path}\n\nslate only touches files you opened, dropped on it, or allowed here."))
        .title("slate")
        .kind(MessageDialogKind::Warning)
        .buttons(MessageDialogButtons::OkCancelCustom("Allow".into(), "Don't allow".into()));
    if let Some(window) = app.get_webview_window("main") {
        ask = ask.parent(&window);
    }
    if !ask.blocking_show() {
        return Err(format!("slate wasn't allowed to {verb} {}.", file_name(path)));
    }
    grant(app, path);
    Ok(())
}

/// slate keeps two files of its own: the open tabs, and the settings. They live in the LOCAL app
/// data folder: unsaved text can hold pasted secrets, and the roaming one syncs across machines on
/// domain profiles. Files from before this moved are carried over once.
fn state_path(app: &AppHandle, name: &str) -> Result<PathBuf, String> {
    // The tab sets (home is "session", each workspace is "ws-…"), the workspace index, the settings.
    let workspace = name.strip_prefix("ws-").is_some_and(|rest| !rest.is_empty() && rest.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-'));
    if !workspace && !matches!(name, "session" | "settings" | "workspaces" | "vimrc" | "keys") {
        return Err(format!("unknown state file: {name}"));
    }
    let dir = app.path().app_local_data_dir().map_err(|e| e.to_string())?;
    create_private_dir(&dir).map_err(|e| e.to_string())?;
    let path = dir.join(if name == "vimrc" { "vimrc".to_string() } else { format!("{name}.json") });
    if !path.exists() {
        if let Ok(roaming) = app.path().app_data_dir() {
            let old = roaming.join(format!("{name}.json"));
            if old.exists() && fs::copy(&old, &path).is_ok() {
                let _ = fs::remove_file(&old);
            }
        }
    }
    Ok(path)
}

/// For this user only. Windows profiles already are.
fn create_private_dir(dir: &std::path::Path) -> std::io::Result<()> {
    let mut builder = fs::DirBuilder::new();
    #[cfg(unix)]
    std::os::unix::fs::DirBuilderExt::mode(&mut builder, 0o700);
    builder.recursive(true).create(dir)
}

/// Returns the saved file, or None if there isn't one. A file that is there but can't be read (a
/// locked keyring, mostly) is not "none": the user is asked to retry or quit, and it is left alone.
///
/// Raw bytes, because as a JSON string megabytes of notes are escaped here and parsed again there.
/// No bytes at all means there is no file: the smallest state file is "{}", and an empty vimrc is no vimrc.
#[tauri::command]
fn load_state(app: AppHandle, name: String) -> Result<tauri::ipc::Response, String> {
    Ok(tauri::ipc::Response::new(read_state(app, name)?.unwrap_or_default().into_bytes()))
}

fn read_state(app: AppHandle, name: String) -> Result<Option<String>, String> {
    let path = state_path(&app, &name)?;
    loop {
        let read = app.state::<StateStore>().0.lock().unwrap().read(&path, &name);
        let Err(why) = read else { return read };
        let mut ask = app
            .dialog()
            .message(format!("slate can't open its saved tabs or settings: {why}.\n\nNothing was lost or changed. Put that right, then retry."))
            .title("slate")
            .kind(MessageDialogKind::Error)
            .buttons(MessageDialogButtons::OkCancelCustom("Retry".into(), "Quit".into()));
        let window = app.get_webview_window("main");
        // The window may still be hidden, and a dialog attached to a hidden window is hidden too.
        if let Some(window) = window.as_ref().filter(|w| w.is_visible().unwrap_or(false)) {
            ask = ask.parent(window);
        }
        if ask.blocking_show() {
            continue;
        }
        // Through the window, so what is open in another tab set is written first.
        if window.is_none_or(|w| w.close().is_err()) {
            app.exit(0);
        }
        return Err(why);
    }
}

#[tauri::command]
fn take_set_aside(app: AppHandle) -> Vec<String> {
    app.state::<StateStore>().0.lock().unwrap().take_set_aside()
}

/// Opens one of slate's own files in whatever the system opens it with.
#[tauri::command]
fn open_state(app: AppHandle, name: String) -> Result<(), String> {
    use tauri_plugin_opener::OpenerExt;
    let path = state_path(&app, &name)?;
    app.opener().open_path(path.to_string_lossy(), None::<&str>).map_err(|e| e.to_string())
}

/// The text is the request's raw body and its name a header, for the same reason as above.
#[tauri::command]
fn save_state(app: AppHandle, request: tauri::ipc::Request) -> Result<(), String> {
    let name = request.headers().get("name").and_then(|name| name.to_str().ok()).ok_or("save_state: no name")?;
    let bytes = match request.body() {
        tauri::ipc::InvokeBody::Raw(bytes) => std::borrow::Cow::Borrowed(bytes),
        // Where the webview blocks Tauri's fast channel, the slow one turns bytes into a list of numbers.
        tauri::ipc::InvokeBody::Json(list) => std::borrow::Cow::Owned(serde_json::from_value(list.clone()).map_err(|e| e.to_string())?),
    };
    let text = std::str::from_utf8(&bytes).map_err(|e| e.to_string())?;
    let path = state_path(&app, name)?;
    app.state::<StateStore>().0.lock().unwrap().write(&path, name, text)
}

#[derive(serde::Serialize)]
struct TextFile {
    text: String,
    encoding: &'static str,
}

fn utf16(bytes: &[u8], little_endian: bool) -> Option<String> {
    let units: Vec<u16> = bytes
        .chunks_exact(2)
        .map(|pair| if little_endian { u16::from_le_bytes([pair[0], pair[1]]) } else { u16::from_be_bytes([pair[0], pair[1]]) })
        .collect();
    String::from_utf16(&units).ok()
}

// ponytail: UTF-8 and BOM-marked UTF-16 only. Windows PowerShell 5.1 and .reg exports write
// UTF-16, so that is the case strangers hit. ANSI code pages need a detector and a picker;
// add encoding_rs when someone opens one.
fn decode(bytes: &[u8]) -> Option<(String, &'static str)> {
    match bytes {
        [0xEF, 0xBB, 0xBF, rest @ ..] => String::from_utf8(rest.to_vec()).ok().map(|s| (s, "utf-8-bom")),
        [0xFF, 0xFE, rest @ ..] => utf16(rest, true).map(|s| (s, "utf-16le")),
        [0xFE, 0xFF, rest @ ..] => utf16(rest, false).map(|s| (s, "utf-16be")),
        _ => String::from_utf8(bytes.to_vec()).ok().map(|s| (s, "utf-8")),
    }
}

fn encode(text: &str, encoding: &str) -> Vec<u8> {
    match encoding {
        "utf-8-bom" => [&[0xEF, 0xBB, 0xBF], text.as_bytes()].concat(),
        "utf-16le" => [0xFF, 0xFE].into_iter().chain(text.encode_utf16().flat_map(u16::to_le_bytes)).collect(),
        "utf-16be" => [0xFE, 0xFF].into_iter().chain(text.encode_utf16().flat_map(u16::to_be_bytes)).collect(),
        _ => text.as_bytes().to_vec(),
    }
}

fn file_name(path: &str) -> &str {
    path.rsplit(std::path::is_separator).next().unwrap_or(path)
}

// (async) keeps these off the main thread, so `allow` can block on its dialog.
#[tauri::command(async)]
fn read_file(app: AppHandle, path: String) -> Result<TextFile, String> {
    allow(&app, &path, false)?;
    let bytes = fs::read(&path).map_err(|e| format!("Couldn't open {}: {e}", file_name(&path)))?;
    let (text, encoding) = decode(&bytes)
        .ok_or_else(|| format!("Couldn't open {}: it isn't UTF-8 or UTF-16 text.", file_name(&path)))?;
    Ok(TextFile { text, encoding })
}

#[tauri::command(async)]
fn write_file(app: AppHandle, path: String, text: String, encoding: String) -> Result<(), String> {
    allow(&app, &path, true)?;
    fs::write(&path, encode(&text, &encoding)).map_err(|e| format!("Couldn't save {}: {e}", file_name(&path)))
}

/// Cheap to ask every second: changes whenever the file is rewritten. None if it is gone.
#[tauri::command(async)]
fn file_stamp(app: AppHandle, path: String) -> Option<String> {
    // None means the file is gone, and the page keeps the tab's text as the only copy. A file
    // slate may not read, or can't stat, is not gone: it gets a stamp that never changes.
    if !app.state::<GrantStore>().0.lock().unwrap().may_read(&path) {
        return Some("not granted".into()); // polled every second: never worth a prompt
    }
    let meta = match fs::metadata(&path) {
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return None,
        Err(_) => return Some("unreadable".into()),
        Ok(meta) => meta,
    };
    let modified = meta.modified().ok()?.duration_since(std::time::UNIX_EPOCH).ok()?;
    Some(format!("{}:{}", modified.as_millis(), meta.len()))
}

#[derive(serde::Serialize)]
struct FontFamily {
    name: String,
    mono: bool,
}

/// Every font family installed on the machine, by the same names the webview resolves in CSS.
#[tauri::command(async)]
fn list_fonts() -> Vec<FontFamily> {
    let mut fonts = installed_fonts();
    fonts.retain(|font| !font.name.starts_with('.')); // macOS keeps its private faces under a dot
    fonts.sort_by_cached_key(|font| (font.name.to_lowercase(), !font.mono));
    fonts.dedup_by(|a, b| a.name == b.name);
    fonts
}

#[cfg(windows)]
fn installed_fonts() -> Vec<FontFamily> {
    use dwrote::{FontCollection, FontStretch, FontStyle, FontWeight};
    FontCollection::system()
        .families_iter()
        .filter_map(|family| {
            let name = family.family_name().ok()?;
            let mono = family
                .first_matching_font(FontWeight::Regular, FontStretch::Normal, FontStyle::Normal)
                .ok()
                .and_then(|font| font.is_monospace())
                .unwrap_or(false);
            Some(FontFamily { name, mono })
        })
        .collect()
}

#[cfg(not(windows))]
fn installed_fonts() -> Vec<FontFamily> {
    let mut db = fontdb::Database::new();
    db.load_system_fonts();
    // The first family name is the English one where there are several.
    db.faces().filter_map(|face| Some(FontFamily { name: face.families.first()?.0.clone(), mono: face.monospaced })).collect()
}

/// The command line is slate's whole API for agents and scripts. `slate -h` prints this.
const HELP: &str = "slate, a notepad that keeps every tab

Usage:
  slate [files]               open them and come to the front
  slate add [files]           queue them without taking focus; the tabs show as unread

Options:
  -r, --read                  open rendered
  -s, --scratch               copy the text into a note slate keeps, not tied to the file
  -w, --workspace             use this project's own tab set: the git repository you are in,
                              else the one the first file lives in, else this folder
  -h, --help                  show this
  -V, --version               show the version

Without -w, files open in whichever tab set is on screen.
";

/// What a launch asked for.
#[derive(Clone, Default, Debug, PartialEq, serde::Serialize)]
struct Launch {
    files: Vec<String>,
    read: bool,
    scratch: bool,
    background: bool,
    /** The project folder whose tab set to use; None means whichever set is on screen. */
    #[serde(skip_serializing_if = "Option::is_none")]
    workspace: Option<String>,
}

/// Workspaces are keyed by folder: the git repository slate was run from, or failing that the
/// one the first file lives in. An agent running `slate add PLAN.md` inside a repo needs no setup.
fn workspace_for(cwd: &str, files: &[String]) -> Option<String> {
    let beside_file = files.first().and_then(|f| std::path::Path::new(f).parent().map(PathBuf::from));
    [Some(PathBuf::from(cwd)), beside_file].into_iter().flatten().find_map(|start| {
        start.ancestors().find(|dir| dir.join(".git").exists()).map(|dir| dir.to_string_lossy().into_owned())
    })
}

/// What the command line asked for, or the text to print and exit with (help, version, a bad flag).
fn parse_launch(args: &[String], cwd: &str) -> Result<Launch, (i32, String)> {
    let mut launch = Launch::default();
    let mut workspace = false;
    for (i, arg) in args.iter().enumerate().skip(1) {
        match arg.as_str() {
            "add" if i == 1 => launch.background = true,
            "-r" | "--read" => launch.read = true,
            "-s" | "--scratch" => launch.scratch = true,
            "-w" | "--workspace" => workspace = true,
            "-h" | "--help" => return Err((0, HELP.into())),
            "/?" if cfg!(windows) => return Err((0, HELP.into())),
            // What Finder used to add on a first launch; it means nothing to slate.
            psn if cfg!(target_os = "macos") && psn.starts_with("-psn_") => {}
            "-V" | "--version" => return Err((0, format!("slate {}
", env!("CARGO_PKG_VERSION")))),
            flag if flag.starts_with('-') => return Err((2, format!("slate: unknown option {flag}

{HELP}"))),
            file => launch.files.push(PathBuf::from(cwd).join(file).to_string_lossy().into_owned()),
        }
    }
    if workspace {
        launch.workspace = Some(workspace_for(cwd, &launch.files).unwrap_or_else(|| {
            let folder = cwd.trim_end_matches(std::path::is_separator);
            if folder.is_empty() { cwd } else { folder }.to_string()
        }));
    }
    Ok(launch)
}

/// The release exe is a GUI app with no console of its own, so borrow the one it was run from.
fn print_and_exit((code, text): (i32, String)) -> ! {
    #[cfg(windows)]
    unsafe {
        windows_sys::Win32::System::Console::AttachConsole(windows_sys::Win32::System::Console::ATTACH_PARENT_PROCESS);
    }
    use std::io::Write;
    let _ = if code == 0 { std::io::stdout().write_all(text.as_bytes()) } else { std::io::stderr().write_all(text.as_bytes()) };
    std::process::exit(code)
}

/// Lossy, since std::env::args panics on a file name that isn't UTF-8, which Unix allows.
fn args() -> Vec<String> {
    std::env::args_os().map(|arg| arg.to_string_lossy().into_owned()).collect()
}

fn this_launch() -> Launch {
    parse_launch(&args(), &std::env::current_dir().unwrap_or_default().to_string_lossy()).unwrap_or_default()
}

/// Files handed over by a second launch or by Finder. Until the page has said it is listening, they
/// are kept here too, because an event sent to a page that is still loading is lost.
#[derive(Default)]
struct Arrivals {
    listening: bool,
    waiting: Vec<Launch>,
}

impl Arrivals {
    fn add(&mut self, launch: &Launch) {
        if !self.listening {
            self.waiting.push(launch.clone());
        }
    }

    /// A Mac starts slate without arguments and then says which file was double-clicked, so a plain
    /// start takes on the first files that arrived to be looked at.
    fn first(&mut self, own: Launch) -> Launch {
        match self.waiting.iter().position(|next| !next.background) {
            Some(at) if own == Launch::default() => self.waiting.remove(at),
            _ => own,
        }
    }

    fn take(&mut self) -> Vec<Launch> {
        self.listening = true;
        std::mem::take(&mut self.waiting)
    }
}

type ArrivalQueue = Mutex<Arrivals>;

/// Files someone wants open in the slate that is already running.
fn arrive(app: &AppHandle, launch: Launch) {
    // Finder can call before setup has loaded the grant list; setup grants those itself.
    if app.try_state::<GrantStore>().is_some() {
        for file in &launch.files {
            grant(app, file);
        }
    }
    app.state::<ArrivalQueue>().lock().unwrap().add(&launch);
    let _ = app.emit("open-files", &launch);
    if let Some(window) = app.get_webview_window("main") {
        if launch.background {
            // `slate add` must not pull you out of what you're doing. Flash the taskbar instead.
            let _ = window.request_user_attention(Some(tauri::UserAttentionType::Informational));
        } else {
            let _ = window.unminimize();
            let _ = window.set_focus();
        }
    }
}

#[tauri::command]
fn launch(app: AppHandle) -> Launch {
    let own = this_launch();
    for file in &own.files {
        grant(&app, file); // named on the command line, by the user or their agent
    }
    app.state::<ArrivalQueue>().lock().unwrap().first(own)
}

/// What arrived while the page was loading. The page asks once, after it started listening for
/// "open-files"; from then on arrivals only come as that event.
#[tauri::command]
fn take_arrivals(app: AppHandle) -> Vec<Launch> {
    app.state::<ArrivalQueue>().lock().unwrap().take()
}

/// The open and save dialogs run here, not in the page, so that what the user picks is a grant.
#[tauri::command(async)]
fn pick_open(app: AppHandle) -> Vec<String> {
    let mut dialog = app.dialog().file();
    if let Some(window) = app.get_webview_window("main") {
        dialog = dialog.set_parent(&window);
    }
    let picked = dialog.blocking_pick_files().unwrap_or_default();
    let paths: Vec<String> = picked.into_iter().filter_map(|f| f.into_path().ok()).map(|p| p.to_string_lossy().into_owned()).collect();
    for path in &paths {
        grant(&app, path);
    }
    paths
}

#[tauri::command(async)]
fn pick_save(app: AppHandle, suggested: String) -> Option<String> {
    let suggestion = std::path::Path::new(&suggested);
    let mut dialog = app.dialog().file().set_file_name(suggestion.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default());
    if let Some(folder) = suggestion.parent().filter(|p| p.is_dir()) {
        dialog = dialog.set_directory(folder);
    }
    if let Some(window) = app.get_webview_window("main") {
        dialog = dialog.set_parent(&window);
    }
    let path = dialog.blocking_save_file()?.into_path().ok()?.to_string_lossy().into_owned();
    grant(&app, &path);
    Some(path)
}


/// The user's PATH with this exe's folder present or absent. Entries are compared the way
/// Windows does, ignoring case and a trailing separator; everything else is kept as written.
#[cfg(any(windows, test))]
fn user_path_with(path: &str, dir: &str, present: bool) -> String {
    let norm = |s: &str| s.trim_end_matches(['\\', '/']).to_lowercase();
    let mut entries: Vec<&str> = path.split(';').filter(|e| !e.is_empty() && norm(e) != norm(dir)).collect();
    if present {
        entries.push(dir);
    }
    entries.join(";")
}

/// `slate --path-add` / `slate --path-remove`, run by the installer and uninstaller.
#[cfg(windows)]
fn edit_user_path(present: bool) -> Result<(), String> {
    use winreg::{enums::*, RegKey, RegValue};
    let dir = std::env::current_exe()
        .ok()
        .and_then(|exe| exe.parent().map(|d| d.to_string_lossy().into_owned()))
        .ok_or("no exe dir")?;
    let key = RegKey::predef(HKEY_CURRENT_USER)
        .open_subkey_with_flags("Environment", KEY_READ | KEY_WRITE)
        .map_err(|e| e.to_string())?;
    let current: String = key.get_value("Path").unwrap_or_default();
    let next = user_path_with(&current, &dir, present);
    let bytes: Vec<u8> = next.encode_utf16().chain(std::iter::once(0)).flat_map(u16::to_le_bytes).collect();
    key.set_raw_value("Path", &RegValue { vtype: REG_EXPAND_SZ, bytes: bytes.into() }).map_err(|e| e.to_string())
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    // Installer plumbing: edit PATH and leave, before any window or single-instance handoff.
    #[cfg(windows)]
    if let Some(flag) = std::env::args().nth(1).filter(|a| a == "--path-add" || a == "--path-remove") {
        if let Err(e) = edit_user_path(flag == "--path-add") {
            eprintln!("{e}");
            std::process::exit(1);
        }
        std::process::exit(0);
    }
    // Help, version and bad flags answer here, before a second launch could hand them to the first.
    if let Err(answer) = parse_launch(&args(), "") {
        print_and_exit(answer);
    }
    let context = tauri::generate_context!();
    let commands = commands();
    let (state_thread, state_calls) = std::sync::mpsc::channel();
    std::thread::spawn(move || {
        for invoke in state_calls {
            commands(invoke);
        }
    });
    let builder = tauri::Builder::default();
    #[cfg(target_os = "macos")]
    let builder = builder.menu(macos::menu).on_menu_event(macos::on_menu_event);
    builder
        .manage(ArrivalQueue::default())
        // One process owns session.json. A second launch hands its files to the first and exits.
        .plugin(tauri_plugin_single_instance::init(|app, args, cwd| {
            let Ok(launch) = parse_launch(&args, &cwd) else { return };
            arrive(app, launch);
        }))
        // The window starts hidden and the page shows it once it has something to show, so there
        // is no white flash, and `slate add` with nothing running can file its tabs and leave
        // without ever appearing. If the page never gets that far, don't strand a hidden process.
        .on_window_event(|window, event| {
            // Dropping a file on the window is the user pointing at it.
            if let tauri::WindowEvent::DragDrop(tauri::DragDropEvent::Drop { paths, .. }) = event {
                for path in paths {
                    grant(window.app_handle(), &path.to_string_lossy());
                }
            }
        })
        .setup(|app| {
            #[cfg(target_os = "macos")]
            macos::quit_through_the_window(app.handle());
            let dir = app.path().app_local_data_dir()?;
            create_private_dir(&dir)?; // the grants below are written there, maybe before the page asks for anything
            app.manage(StateStore(Mutex::new(state::StateFiles::new(vault::platform(&dir)))));
            app.manage(GrantStore(Mutex::new(load_grants(app.handle()))));
            let early: Vec<String> = app.state::<ArrivalQueue>().lock().unwrap().waiting.iter().flat_map(|l| l.files.clone()).collect();
            for file in &early {
                grant(app.handle(), file);
            }
            let handle = app.handle().clone();
            std::thread::spawn(move || {
                let background = this_launch().background;
                std::thread::sleep(std::time::Duration::from_secs(if background { 20 } else { 4 }));
                match handle.get_webview_window("main") {
                    Some(window) if !background && !window.is_visible().unwrap_or(true) => {
                        let _ = window.show();
                    }
                    Some(window) if background && !window.is_visible().unwrap_or(true) => handle.exit(0),
                    _ => {}
                }
            });
            Ok(())
        })
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_clipboard_manager::init())
        .invoke_handler(move |invoke| {
            // State files get a thread of their own: disk, encryption and a keyring prompt would stall
            // the window, and on a pool two saves of one file could land in the wrong order.
            if matches!(invoke.message.command(), "load_state" | "save_state" | "take_set_aside") {
                return state_thread.send(invoke).is_ok();
            }
            commands(invoke)
        })
        .build(context)
        .expect("error while building tauri application")
        .run(|_app, _event| {
            #[cfg(target_os = "macos")]
            if let tauri::RunEvent::Opened { urls } = _event {
                let files: Vec<String> =
                    urls.iter().filter_map(|url| url.to_file_path().ok()).map(|path| path.to_string_lossy().into_owned()).collect();
                if !files.is_empty() {
                    arrive(_app, Launch { files, ..Default::default() });
                }
            }
        });
}

type Commands = fn(tauri::ipc::Invoke) -> bool;

fn commands() -> Commands {
    tauri::generate_handler![
        load_state,
        save_state,
        open_state,
        take_set_aside,
        read_file,
        write_file,
        file_stamp,
        list_fonts,
        launch,
        take_arrivals,
        pick_open,
        pick_save
    ]
}

#[cfg(test)]
mod tests {
    use super::{decode, encode, parse_launch, Arrivals, Launch};

    #[test]
    fn files_that_arrive_while_the_page_loads_are_kept_for_it_once() {
        let open = |file: &str| Launch { files: vec![file.into()], ..Default::default() };
        let queued = Launch { background: true, ..open("queued.md") };
        let mut arrivals = Arrivals::default();
        arrivals.add(&queued);
        arrivals.add(&open("clicked.md"));
        // Double-clicked with slate closed. `slate add` must not turn this start into one that quits.
        assert_eq!(arrivals.first(Launch::default()), open("clicked.md"));
        assert_eq!(arrivals.first(Launch::default()), Launch::default());
        arrivals.add(&open("late.md"));
        assert_eq!(arrivals.first(open("named.md")), open("named.md")); // the command line wins
        assert_eq!(arrivals.take(), [queued, open("late.md")]);
        arrivals.add(&open("live.md")); // the page hears these as events
        assert!(arrivals.take().is_empty());
    }

    #[test]
    fn a_launch_belongs_to_the_git_repository_it_was_run_from() {
        let root = std::env::temp_dir().join(format!("slate-ws-test-{}", std::process::id()));
        let nested = root.join("repo").join("docs").join("plans");
        std::fs::create_dir_all(&nested).unwrap();
        std::fs::create_dir_all(root.join("repo").join(".git")).unwrap();
        let repo = root.join("repo").to_string_lossy().into_owned();
        let outside = root.to_string_lossy().into_owned();
        let plan = nested.join("PLAN.md").to_string_lossy().into_owned();
        assert_eq!(super::workspace_for(&nested.to_string_lossy(), &[]), Some(repo.clone())); // run from inside
        assert_eq!(super::workspace_for(&outside, &[plan]), Some(repo)); // run elsewhere, file inside
        assert_eq!(super::workspace_for(&outside, &[]), None); // no repo anywhere: home
        std::fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn the_install_folder_goes_on_and_off_the_user_path_without_touching_the_rest() {
        let dir = "C:\\Users\\me\\AppData\\Local\\slate";
        let long: String = (0..60).map(|i| format!("C:\\tools\\number-{i}")).collect::<Vec<_>>().join(";");
        assert!(long.len() > 1024); // longer than NSIS can hold, which is why this lives here
        let with = super::user_path_with(&long, dir, true);
        assert_eq!(with, format!("{long};{dir}"));
        assert_eq!(super::user_path_with(&with, dir, true), with); // reinstall: no duplicate
        assert_eq!(super::user_path_with(&format!("{dir}\\;{long}"), dir, false), long); // case/slash-insensitive removal
        assert_eq!(super::user_path_with("", dir, true), dir);
        assert_eq!(super::user_path_with(dir, dir, false), "");
    }

    #[test]
    fn utf16_files_open_and_go_back_as_they_came() {
        // what Windows PowerShell 5.1 writes for: "hi" > out.txt
        let powershell = [0xFF, 0xFE, b'h', 0, b'i', 0, b'\r', 0, b'\n', 0];
        let (text, encoding) = decode(&powershell).unwrap();
        assert_eq!((text.as_str(), encoding), ("hi\r\n", "utf-16le"));
        assert_eq!(encode(&text, encoding), powershell);
        assert_eq!(decode(&[0xEF, 0xBB, 0xBF, b'a']).unwrap(), ("a".to_string(), "utf-8-bom"));
        assert_eq!(decode(b"plain").unwrap().1, "utf-8");
        assert!(decode(&[0xC3, 0x28]).is_none()); // neither: refuse rather than open garbled
    }

    #[cfg(windows)]
    #[test]
    fn list_fonts_reads_the_real_families_and_knows_which_are_monospace() {
        let fonts = super::list_fonts();
        assert!(fonts.iter().any(|f| f.name == "Consolas" && f.mono));
        assert!(fonts.iter().any(|f| f.name == "Segoe UI" && !f.mono));
        let nerd: Vec<_> = fonts.iter().filter(|f| f.name.contains("NF") || f.name.contains("Nerd")).map(|f| &f.name).collect();
        println!("{} families, {} monospace, nerd fonts: {:?}", fonts.len(), fonts.iter().filter(|f| f.mono).count(), nerd);
    }

    #[cfg(not(windows))]
    #[test]
    fn list_fonts_finds_the_installed_families() {
        let fonts = super::list_fonts();
        println!("{} families, {} monospace", fonts.len(), fonts.iter().filter(|f| f.mono).count());
        assert!(fonts.iter().any(|f| f.mono) && fonts.iter().any(|f| !f.mono));
        assert!(fonts.windows(2).all(|pair| pair[0].name != pair[1].name));
    }

    #[test]
    fn the_command_line_is_parsed_into_a_launch() {
        // Written with Windows paths; elsewhere the same rules hold with / for C:\ and \.
        let native = |path: &str| if cfg!(windows) { path.to_string() } else { path.replace("C:", "").replace('\\', "/") };
        let parse = |args: &[&str]| parse_launch(&args.iter().map(|a| native(a)).collect::<Vec<_>>(), &native(r"C:\work"));
        let launch = |args: &[&str]| parse(args).unwrap();
        let plain = launch(&["slate.exe", "notes.txt", r"C:\abs\todo.md"]);
        assert_eq!(plain.files, [native(r"C:\work\notes.txt"), native(r"C:\abs\todo.md")]);
        assert!(!plain.background && !plain.read && !plain.scratch && plain.workspace.is_none());
        assert_eq!(
            launch(&["slate.exe", "add", "--read", "PLAN.md"]),
            Launch { files: vec![native(r"C:\work\PLAN.md")], read: true, scratch: false, background: true, workspace: None }
        );
        // -w with no repository anywhere makes the folder slate was run from the workspace
        assert_eq!(launch(&["slate.exe", "-w", "PLAN.md"]).workspace, Some(native(r"C:\work")));
        assert_eq!(parse(&["slate.exe", "-h"]).unwrap_err().0, 0);
        assert_eq!(parse(&["slate.exe", "--nope", "x.md"]).unwrap_err().0, 2);
        // a help flag on Windows, the path of a file elsewhere
        assert_eq!(parse(&["slate", "/?"]).is_err(), cfg!(windows));
        #[cfg(unix)]
        assert_eq!(parse_launch(&["slate".into(), "-w".into()], "/").unwrap().workspace.as_deref(), Some("/"));
        // "add" is only a verb in first position; anywhere else it is a file called add
        assert_eq!(launch(&["slate.exe", "x.md", "add"]).files.len(), 2);
    }
}
