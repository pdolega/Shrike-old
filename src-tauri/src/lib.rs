mod files;
mod grants;
mod menu;

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;
use std::time::Instant;
use std::path::Path;
use tauri::{Emitter, Manager, RunEvent};

use grants::{GrantTable, Grants};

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
fn quit_app(app: tauri::AppHandle) {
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

/// Grant a CLI/Finder launch file (read + write) and return its document path: canonical, or the
/// raw path if it can't be resolved (missing folder) — then nothing is granted and open fails.
fn grant_launch(grants: &mut GrantTable, path: &str) -> String {
    grants.grant(Path::new(path)).map_or_else(|_| path.to_owned(), |p| p.to_string_lossy().into_owned())
}

pub fn run() {
    let started = Instant::now();
    let mut grants = GrantTable::default();
    let initial = std::env::args().skip(1).find(|a| !a.starts_with('-')).map(|a| grant_launch(&mut grants, &a));
    let app = tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .manage(InitialFile(Mutex::new(initial)))
        .manage(Grants(Mutex::new(grants)))
        .manage(Quitting(AtomicBool::new(false)))
        .manage(Started(started))
        .menu(menu::build)
        .on_menu_event(|app, event| {
            let _ = app.emit("menu", event.id().as_ref());
        })
        .invoke_handler(tauri::generate_handler![
            files::read_file,
            files::write_file,
            files::pick_open_path,
            files::pick_save_path,
            take_initial_file,
            quit_app,
            mark_ready
        ])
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
                let p = grant_launch(&mut app.state::<Grants>().0.lock().unwrap(), &path.to_string_lossy());
                *app.state::<InitialFile>().0.lock().unwrap() = Some(p.clone());
                let _ = app.emit("open-path", p);
            }
        }
        _ => {}
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    use grants::Op;

    #[test]
    fn relative_launch_path_becomes_absolute_and_granted() {
        let dir = std::env::temp_dir().join(format!("shrike-abs-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("a.md"), "x").unwrap();
        let cwd = std::env::current_dir().unwrap();
        std::env::set_current_dir(&dir).unwrap();
        let mut grants = GrantTable::default();
        let got = grant_launch(&mut grants, "a.md");
        std::env::set_current_dir(cwd).unwrap();
        let want = std::fs::canonicalize(dir.join("a.md")).unwrap();
        let checked = grants.check(&want, Op::Write);
        std::fs::remove_dir_all(&dir).unwrap();
        assert_eq!(got, want.to_string_lossy());
        assert!(Path::new(&got).is_absolute());
        assert_eq!(checked.unwrap(), want);
    }

    #[test]
    fn unresolvable_launch_path_is_kept_raw_and_not_granted() {
        let mut grants = GrantTable::default();
        assert_eq!(grant_launch(&mut grants, "no/such/file.md"), "no/such/file.md");
        assert!(grants.check(Path::new("no/such/file.md"), Op::Read).is_err());
    }
}
