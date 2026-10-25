#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    // The MCP stdio shim (#9): no Tauri/WebKit init. Exactly `shrike --mcp`: that is the shape the
    // app recognises as the shim (identity.rs); anything else must not serve as one.
    if std::env::args().nth(1).as_deref() == Some("--mcp") {
        if std::env::args().count() != 2 {
            eprintln!("usage: shrike --mcp");
            std::process::exit(2);
        }
        std::process::exit(shrike_lib::mcp::shim::run_stdio());
    }
    shrike_lib::run()
}
