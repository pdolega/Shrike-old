use tauri::menu::{Menu, MenuItem, MenuItemBuilder, SubmenuBuilder};
use tauri::{AppHandle, Runtime};

fn item<R: Runtime>(app: &AppHandle<R>, id: &str, label: &str, accel: &str) -> tauri::Result<MenuItem<R>> {
    MenuItemBuilder::with_id(id, label).accelerator(accel).build(app)
}

pub fn build<R: Runtime>(app: &AppHandle<R>) -> tauri::Result<Menu<R>> {
    let app_menu = SubmenuBuilder::new(app, "Shrike")
        .about(None)
        .separator()
        .item(&MenuItemBuilder::with_id("ai_key", "AI API Key…").build(app)?)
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
        .separator()
        .item(&item(app, "alternatives", "Alternatives…", "CmdOrCtrl+Alt+A")?)
        .item(&item(app, "inline_assist", "Inline Assist…", "CmdOrCtrl+K")?)
        .separator()
        // ⇧⌘D, not ⌥⌘D: that is macOS's global Show/Hide Dock (dim spec).
        .item(&item(app, "dim", "Dim", "CmdOrCtrl+Shift+D")?)
        .build()?;
    let view = SubmenuBuilder::new(app, "View")
        .item(&item(app, "toggle_view", "Toggle Source View", "CmdOrCtrl+/")?)
        .build()?;
    Menu::with_items(app, &[&app_menu, &file, &edit, &view])
}

#[cfg(test)]
mod tests {
    /// Ids of the custom items in `build` (from the source: building the real menu needs the main
    /// thread): every `item(app, "<id>", …)` and `with_id("<id>", …)`.
    fn native_ids() -> Vec<String> {
        let src = include_str!("menu.rs");
        let src = &src[src.find("pub fn build").unwrap()..src.find("#[cfg(test)]").unwrap()];
        let mut ids = Vec::new();
        for pat in ["item(app, \"", "with_id(\""] {
            for (i, _) in src.match_indices(pat) {
                let rest = &src[i + pat.len()..];
                ids.push(rest[..rest.find('"').unwrap()].to_owned());
            }
        }
        ids.sort();
        ids
    }

    /// Keys of main.ts's `actions` table, which runs a "menu" event's id.
    fn frontend_actions() -> Vec<String> {
        let src = include_str!("../../src/main.ts");
        let start = src.find("const actions: Record<string").expect("actions table in main.ts");
        let body = &src[start..];
        let body = &body[body.find('{').unwrap() + 1..body.find("\n    };").unwrap()];
        let mut keys: Vec<String> = body
            .lines()
            .filter_map(|l| {
                let l = l.trim();
                let key = l.split([':', ',']).next()?.trim();
                (!key.is_empty() && key.chars().all(|c| c.is_ascii_alphanumeric() || c == '_')).then(|| key.to_owned())
            })
            .collect();
        keys.sort();
        keys
    }

    /// Round 4 (R4-06): the documented shortcuts keep their accelerators (README, alternatives and
    /// inline-assist specs).
    #[test]
    fn documented_accelerators() {
        let src = include_str!("menu.rs");
        let src = &src[src.find("pub fn build").unwrap()..src.find("#[cfg(test)]").unwrap()];
        for call in [
            r#"item(app, "alternatives", "Alternatives…", "CmdOrCtrl+Alt+A")"#,
            r#"item(app, "inline_assist", "Inline Assist…", "CmdOrCtrl+K")"#,
            r#"item(app, "dim", "Dim", "CmdOrCtrl+Shift+D")"#,
        ] {
            assert!(src.contains(call), "{call} not in menu::build");
        }
        assert_eq!(src.matches(r#""CmdOrCtrl+K""#).count(), 1, "⌘K bound once");
    }

    /// Codex R4-06: every menu item's id has a frontend action and every action a menu item, so a
    /// renamed id can't leave a menu item that silently does nothing.
    #[test]
    fn menu_ids_and_frontend_actions_match() {
        let native = native_ids();
        assert!(native.contains(&"ai_key".to_owned()), "{native:?}");
        assert_eq!(native, frontend_actions());
    }
}
