//! Shrike benchmark: Tauri 2 host for ../web-editor. Protocol: ../../README.md ("App ↔ harness protocol").
use std::env;
use std::fs::{self, File, OpenOptions};
use std::io::{self, Write};
use std::sync::Mutex;
use std::thread::{self, JoinHandle};

use tauri::ipc::Response;
use tauri::{AppHandle, State};

const PLACEHOLDER: &str = "# Shrike\n\nNo `BENCH_DOC` given.\n";

#[derive(serde::Serialize)]
struct Init {
    autotype: u32,
    scroll: bool,
}

/// `BENCH_DOC`, read on a thread started before the webview so the read overlaps its startup.
struct Doc(Mutex<Option<DocReader>>);
type DocReader = JoinHandle<Result<Vec<u8>, String>>;

/// `BENCH_LOG` file (append, kept open; unbuffered, so in the kernel once written), or stderr.
struct Log(Mutex<Option<File>>);

#[tauri::command]
fn init() -> Init {
    Init {
        autotype: env::var("BENCH_AUTOTYPE")
            .ok()
            .and_then(|v| v.parse().ok())
            .unwrap_or(0),
        scroll: env::var("BENCH_SCROLL").is_ok_and(|v| v == "1"),
    }
}

/// The document as raw UTF-8 bytes (an ArrayBuffer in JS: no JSON escaping/parsing of 10 MB).
#[tauri::command]
fn doc(state: State<Doc>) -> Result<Response, String> {
    let reader = state.0.lock().unwrap().take().ok_or("doc already taken")?;
    reader
        .join()
        .map_err(|_| "doc reader panicked")?
        .map(Response::new)
}

/// Appends a batch of JSON lines; resolves once written. A failed write is fatal (exit 1), like
/// a failed open: with no log, the harness would otherwise wait for events that never come.
#[tauri::command]
fn log(state: State<Log>, mut lines: String) {
    lines.push('\n');
    let mut file = state.0.lock().unwrap();
    match file.as_mut() {
        Some(f) => f.write_all(lines.as_bytes()),
        None => io::stderr().lock().write_all(lines.as_bytes()),
    }
    .unwrap_or_else(|e| {
        eprintln!("BENCH_LOG write: {e}");
        std::process::exit(1)
    });
}

/// Called by the frontend after its final flush. Exits only with BENCH_EXIT_ON_DONE=1;
/// otherwise the harness kills the app.
#[tauri::command]
fn exit(app: AppHandle, code: i32) {
    if env::var("BENCH_EXIT_ON_DONE").is_ok_and(|v| v == "1") {
        app.exit(code);
    }
}

fn main() {
    let reader = thread::spawn(|| match env::var_os("BENCH_DOC") {
        Some(path) => fs::read(&path).map_err(|e| format!("BENCH_DOC {}: {e}", path.display())),
        None => Ok(PLACEHOLDER.into()),
    });
    let file = env::var_os("BENCH_LOG").map(|path| {
        OpenOptions::new()
            .create(true)
            .append(true)
            .open(&path)
            .unwrap_or_else(|e| {
                eprintln!("BENCH_LOG {}: {e}", path.display());
                std::process::exit(1)
            })
    });
    tauri::Builder::default()
        .manage(Doc(Mutex::new(Some(reader))))
        .manage(Log(Mutex::new(file)))
        .invoke_handler(tauri::generate_handler![init, doc, log, exit])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
