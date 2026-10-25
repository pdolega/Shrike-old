use tauri::menu::{Menu, MenuItem, MenuItemBuilder, SubmenuBuilder};
use tauri::{AppHandle, Runtime};

fn item<R: Runtime>(app: &AppHandle<R>, id: &str, label: &str, accel: &str) -> tauri::Result<MenuItem<R>> {
    MenuItemBuilder::with_id(id, label).accelerator(accel).build(app)
}

pub fn build<R: Runtime>(app: &AppHandle<R>) -> tauri::Result<Menu<R>> {
    let app_menu = SubmenuBuilder::new(app, "Shrike")
        .about(None)
        .separator()
        .hide()
        .hide_others()
        .show_all()
        .separator()
        .item(&item(app, "quit", "Quit Shrike", "CmdOrCtrl+Q")?)
        .build()?;
    let file = SubmenuBuilder::new(app, "File")
        .item(&item(app, "new", "New", "CmdOrCtrl+N")?)
        .item(&item(app, "open", "Open…", "CmdOrCtrl+O")?)
        .separator()
        .item(&item(app, "save", "Save", "CmdOrCtrl+S")?)
        .item(&item(app, "save_as", "Save As…", "CmdOrCtrl+Shift+S")?)
        .separator()
        .item(&item(app, "close", "Close Window", "CmdOrCtrl+W")?)
        .build()?;
    // Predefined items: Cmd+Z reaches CodeMirror as a `historyUndo` beforeinput event, which its history handles.
    let edit = SubmenuBuilder::new(app, "Edit")
        .undo()
        .redo()
        .separator()
        .cut()
        .copy()
        .paste()
        .select_all()
        .separator()
        .item(&item(app, "next_agent_change", "Next Agent Change", "CmdOrCtrl+Alt+]")?)
        .item(&item(app, "prev_agent_change", "Previous Agent Change", "CmdOrCtrl+Alt+[")?)
        .build()?;
    let view = SubmenuBuilder::new(app, "View")
        .item(&item(app, "toggle_view", "Toggle Source View", "CmdOrCtrl+/")?)
        .build()?;
    Menu::with_items(app, &[&app_menu, &file, &edit, &view])
}
