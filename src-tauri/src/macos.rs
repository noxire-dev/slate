//! What only a Mac needs: a menu bar, and quitting in a way that lets the page save first.

use objc2::{
    ffi::class_addMethod,
    runtime::{AnyClass, AnyObject, Imp, Sel},
    sel, MainThreadMarker,
};
use objc2_app_kit::NSApplication;
use std::sync::OnceLock;
use tauri::{
    menu::{Menu, MenuEvent, MenuItem, PredefinedMenuItem, Submenu},
    AppHandle, Manager,
};

const QUIT: &str = "quit";

/// Tauri's default menu, less two things. Its Close Window item takes Cmd+W, which is the page's to
/// close a tab with. Its Quit ends the process without asking the window, losing the last 400 ms.
/// The Edit items stay: without them WKWebView has no Cmd+C, Cmd+V or Cmd+Z.
pub fn menu(app: &AppHandle) -> tauri::Result<Menu<tauri::Wry>> {
    let line = || PredefinedMenuItem::separator(app);
    let slate = Submenu::with_items(
        app,
        "slate",
        true,
        &[
            &PredefinedMenuItem::about(app, None, None)?,
            &line()?,
            &PredefinedMenuItem::services(app, None)?,
            &line()?,
            &PredefinedMenuItem::hide(app, None)?,
            &PredefinedMenuItem::hide_others(app, None)?,
            &PredefinedMenuItem::show_all(app, None)?,
            &line()?,
            &MenuItem::with_id(app, QUIT, "Quit slate", true, Some("Cmd+Q"))?,
        ],
    )?;
    let edit = Submenu::with_items(
        app,
        "Edit",
        true,
        &[
            &PredefinedMenuItem::undo(app, None)?,
            &PredefinedMenuItem::redo(app, None)?,
            &line()?,
            &PredefinedMenuItem::cut(app, None)?,
            &PredefinedMenuItem::copy(app, None)?,
            &PredefinedMenuItem::paste(app, None)?,
            &PredefinedMenuItem::select_all(app, None)?,
        ],
    )?;
    let window = Submenu::with_items(
        app,
        "Window",
        true,
        &[
            &PredefinedMenuItem::minimize(app, None)?,
            &PredefinedMenuItem::maximize(app, None)?,
            &PredefinedMenuItem::fullscreen(app, None)?,
        ],
    )?;
    Menu::with_items(app, &[&slate, &edit, &window])
}

pub fn on_menu_event(app: &AppHandle, event: MenuEvent) {
    if event.id() == QUIT && !close_window(app) {
        app.exit(0);
    }
}

/// Asks the window to close, which runs the page's last save. False if there is no window.
fn close_window(app: &AppHandle) -> bool {
    app.get_webview_window("main").is_some_and(|window| window.close().is_ok())
}

static APP: OnceLock<AppHandle> = OnceLock::new();

const TERMINATE_CANCEL: usize = 0;
const TERMINATE_NOW: usize = 1;

/// `applicationShouldTerminate:`. Quit in the Dock, logging out and `osascript` all end up here.
// ponytail: always "cancel", then close and exit on our own. Logging out is therefore interrupted
// once if slate is open; NSTerminateLater would avoid that, but runs AppKit's modal loop meanwhile.
extern "C-unwind" fn should_terminate(_this: &AnyObject, _cmd: Sel, _sender: *mut AnyObject) -> usize {
    match APP.get() {
        Some(app) if close_window(app) => TERMINATE_CANCEL,
        _ => TERMINATE_NOW,
    }
}

/// tao's application delegate has no say in termination, so give it one.
pub fn quit_through_the_window(app: &AppHandle) {
    let _ = APP.set(app.clone());
    let Some(main_thread) = MainThreadMarker::new() else { return };
    let ns_app = NSApplication::sharedApplication(main_thread);
    let Some(delegate) = ns_app.delegate() else { return };
    let object: &AnyObject = (*delegate).as_ref();
    // SAFETY: the function has the signature AppKit calls this selector with: an NSUInteger enum
    // returned ("Q"), self, _cmd and one object taken. Adding a method to a live class is allowed,
    // and if tao ever defines this one itself, class_addMethod leaves tao's in place.
    unsafe {
        let method: Imp = std::mem::transmute(should_terminate as extern "C-unwind" fn(&AnyObject, Sel, *mut AnyObject) -> usize);
        class_addMethod(object.class() as *const AnyClass as *mut AnyClass, sel!(applicationShouldTerminate:), method, c"Q@:@".as_ptr());
    }
    // AppKit notes what a delegate can do when it is set.
    ns_app.setDelegate(None);
    ns_app.setDelegate(Some(&delegate));
}
