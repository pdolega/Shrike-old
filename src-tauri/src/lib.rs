mod files;
mod grants;
mod menu;

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;
use std::time::Instant;
use tauri::ipc::Invoke;
use tauri::{Emitter, Manager, RunEvent, Runtime};

use grants::Grants;

/// File passed on the command line or via Finder before the frontend was ready.
struct InitialFile(Mutex<Option<String>>);
/// Set once the frontend has approved quitting, so ExitRequested lets it through.
struct Quitting(AtomicBool);
struct Started(Instant);

#[tauri::command]
fn take_initial_file(state: tauri::State<InitialFile>) -> Option<String> {
    state.0.lock().unwrap().take()
}

#[tauri::command]
fn quit_app<R: Runtime>(app: tauri::AppHandle<R>) {
    app.state::<Quitting>().0.store(true, Ordering::SeqCst);
    app.exit(0);
}

/// Prints launch-to-editable time when SHRIKE_TIMING is set (one call at boot; never on keystrokes).
#[tauri::command]
fn mark_ready(state: tauri::State<Started>) {
    if std::env::var_os("SHRIKE_TIMING").is_some() {
        eprintln!("shrike: ready in {} ms", state.0.elapsed().as_millis());
    }
}

/// The app's command table; also used by the IPC tests, so they exercise the real registration.
pub(crate) fn handlers<R: Runtime>() -> impl Fn(Invoke<R>) -> bool + Send + Sync + 'static {
    tauri::generate_handler![
        files::read_file,
        files::write_file,
        files::pick_open_path,
        files::pick_save_path,
        take_initial_file,
        quit_app,
        mark_ready
    ]
}

pub fn run() {
    let started = Instant::now();
    let grants = Grants::default();
    let initial = std::env::args().skip(1).find(|a| !a.starts_with('-')).map(|a| grants.grant_launch(&a));
    let app = tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .manage(InitialFile(Mutex::new(initial)))
        .manage(grants)
        .manage(Quitting(AtomicBool::new(false)))
        .manage(Started(started))
        .menu(menu::build)
        .on_menu_event(|app, event| {
            let _ = app.emit("menu", event.id().as_ref());
        })
        .invoke_handler(handlers())
        .build(tauri::generate_context!())
        .expect("error while building Shrike");

    app.run(|app, event| match event {
        // Exit request with code None while the window is open: route through the frontend's
        // unsaved-changes guard, which calls quit_app when it's safe. (Dock → Quit does NOT reach
        // here on tao 0.37 — no applicationShouldTerminate: — see README Known limitations.)
        RunEvent::ExitRequested { code: None, api, .. }
            if !app.state::<Quitting>().0.load(Ordering::SeqCst) && !app.webview_windows().is_empty() =>
        {
            api.prevent_exit();
            let _ = app.emit("menu", "quit");
        }
        #[cfg(target_os = "macos")]
        RunEvent::Opened { urls } => {
            if let Some(path) = urls.iter().find_map(|u| u.to_file_path().ok()) {
                let p = app.state::<Grants>().grant_launch(&path.to_string_lossy());
                *app.state::<InitialFile>().0.lock().unwrap() = Some(p.clone());
                let _ = app.emit("open-path", p);
            }
        }
        _ => {}
    });
}
