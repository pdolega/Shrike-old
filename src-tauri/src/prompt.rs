//! The external-change prompt (#10): Cancel / Reload / Overwrite, failing closed.
//!
//! Shown through rfd directly rather than the dialog plugin's `message`: the plugin turns every
//! dialog end that isn't the first or second button (rfd's `Cancel`) into the *third* button's
//! label, so with Cancel kept first (the default) Overwrite or Reload would be what an unexpected
//! end means. rfd reports a button's label only for that exact button, so here only an explicit
//! Overwrite or Reload click acts; anything else is Cancel.

use std::future::Future;
use std::pin::Pin;

use raw_window_handle::{HasDisplayHandle, HasWindowHandle};
use rfd::{AsyncMessageDialog, MessageButtons, MessageDialogResult, MessageLevel};
use serde::Serialize;
use tauri::{AppHandle, Manager, Runtime, Window};

use crate::files::Conflict;

const CANCEL: &str = "Cancel";
const RELOAD: &str = "Reload";
const OVERWRITE: &str = "Overwrite";

#[derive(Serialize, Debug, PartialEq, Eq, Clone, Copy)]
#[serde(rename_all = "lowercase")]
pub enum ExternalChoice {
    Overwrite,
    Reload,
    Cancel,
}

/// NSAlert's first button is the default (Return) and, titled "Cancel", also takes Escape.
fn buttons() -> MessageButtons {
    MessageButtons::YesNoCancelCustom(CANCEL.into(), RELOAD.into(), OVERWRITE.into())
}

/// Only an explicit Reload or Overwrite click acts.
fn choice(result: &MessageDialogResult) -> ExternalChoice {
    match result {
        MessageDialogResult::Custom(label) if label == OVERWRITE => ExternalChoice::Overwrite,
        MessageDialogResult::Custom(label) if label == RELOAD => ExternalChoice::Reload,
        _ => ExternalChoice::Cancel,
    }
}

fn text(name: &str, change: Conflict) -> (String, &'static str) {
    let what = match change {
        Conflict::Changed => "was changed by another application",
        Conflict::Deleted => "was deleted or moved",
    };
    (
        format!("“{name}” {what} since you opened or last saved it."),
        "Overwrite replaces it with your version. Reload discards your changes and opens the file as it is now.",
    )
}

/// A window a sheet can attach to.
pub trait Parent: HasWindowHandle + HasDisplayHandle {}
impl<T: HasWindowHandle + HasDisplayHandle> Parent for T {}

pub type Shown = Pin<Box<dyn Future<Output = MessageDialogResult> + Send>>;

/// The native-dialog boundary: shows a warning with `title`, `detail` and `buttons` on `parent` and
/// reports how it ended. Production: [`Sheet`]; tests swap in a fake (no GUI).
pub trait Dialog: Send + Sync {
    fn show(&self, parent: &dyn Parent, title: String, detail: &str, buttons: MessageButtons) -> Shown;
}

/// rfd sheet on the parent window.
pub struct Sheet;

impl Dialog for Sheet {
    fn show(&self, parent: &dyn Parent, title: String, detail: &str, buttons: MessageButtons) -> Shown {
        let dialog = AsyncMessageDialog::new()
            .set_level(MessageLevel::Warning)
            .set_title(title)
            .set_description(detail)
            .set_buttons(buttons)
            .set_parent(parent);
        Box::pin(dialog.show())
    }
}

/// Managed state: the [`Dialog`] the prompt commands use.
pub struct Dialogs(pub Box<dyn Dialog>);

/// A sheet on `window`; resolves to the user's choice.
#[tauri::command]
pub async fn ask_external_change<R: Runtime>(
    app: AppHandle<R>,
    window: Window<R>,
    name: String,
    change: Conflict,
) -> ExternalChoice {
    let (title, detail) = text(&name, change);
    let shown = app.state::<Dialogs>().0.show(&window, title, detail, buttons());
    choice(&shown.await)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::{Arc, Mutex};

    /// (title, button labels) of a dialog shown.
    type Seen = (String, Vec<String>);

    /// Ends every dialog with `result`; records what was shown.
    struct Fake {
        result: MessageDialogResult,
        shown: Arc<Mutex<Vec<Seen>>>,
    }

    impl Dialog for Fake {
        fn show(&self, _: &dyn Parent, title: String, _: &str, buttons: MessageButtons) -> Shown {
            let labels = match buttons {
                MessageButtons::YesNoCancelCustom(a, b, c) => vec![a, b, c],
                other => vec![format!("{other:?}")],
            };
            self.shown.lock().unwrap().push((title, labels));
            let result = self.result.clone();
            Box::pin(async move { result })
        }
    }

    /// The real command through the app's IPC handler, with the dialog ending in `result`.
    fn ask(result: MessageDialogResult) -> (serde_json::Value, Vec<Seen>) {
        let shown = Arc::new(Mutex::new(Vec::new()));
        let fake = Fake { result, shown: shown.clone() };
        let builder = tauri::test::mock_builder().manage(Dialogs(Box::new(fake)));
        let body = serde_json::json!({ "name": "a.md", "change": "changed" });
        let answer = crate::ipc_test::invoke(builder, "ask_external_change", body).unwrap();
        let shown = shown.lock().unwrap().clone();
        (answer, shown)
    }

    #[test]
    fn command_acts_only_on_an_explicit_overwrite_or_reload_click() {
        assert_eq!(ask(MessageDialogResult::Custom("Overwrite".into())).0, "overwrite");
        assert_eq!(ask(MessageDialogResult::Custom("Reload".into())).0, "reload");
        assert_eq!(ask(MessageDialogResult::Custom("Cancel".into())).0, "cancel");
        // Not a button: rfd's Cancel for any other end of the dialog.
        assert_eq!(ask(MessageDialogResult::Cancel).0, "cancel");
        assert_eq!(ask(MessageDialogResult::Ok).0, "cancel");
    }

    #[test]
    fn command_shows_cancel_first_and_names_the_file() {
        let (_, shown) = ask(MessageDialogResult::Cancel);
        let want = ("“a.md” was changed by another application since you opened or last saved it.".to_owned(), vec!["Cancel".to_owned(), "Reload".into(), "Overwrite".into()]);
        assert_eq!(shown, [want]);
    }

    #[test]
    fn only_an_explicit_overwrite_or_reload_click_acts() {
        assert_eq!(choice(&MessageDialogResult::Custom(OVERWRITE.into())), ExternalChoice::Overwrite);
        assert_eq!(choice(&MessageDialogResult::Custom(RELOAD.into())), ExternalChoice::Reload);
        for other in [
            MessageDialogResult::Custom(CANCEL.into()),
            MessageDialogResult::Custom("overwrite".into()),
            MessageDialogResult::Custom(String::new()),
            MessageDialogResult::Cancel, // any end that isn't one of the three buttons
            MessageDialogResult::Ok,
            MessageDialogResult::Yes,
            MessageDialogResult::No,
        ] {
            assert_eq!(choice(&other), ExternalChoice::Cancel, "{other:?}");
        }
    }

    #[test]
    fn cancel_is_the_first_button() {
        let MessageButtons::YesNoCancelCustom(first, second, third) = buttons() else { panic!("three custom buttons") };
        assert_eq!([first.as_str(), second.as_str(), third.as_str()], ["Cancel", "Reload", "Overwrite"]);
    }

    #[test]
    fn text_names_the_file_and_the_change() {
        assert_eq!(text("a.md", Conflict::Changed).0, "“a.md” was changed by another application since you opened or last saved it.");
        assert!(text("a.md", Conflict::Deleted).0.starts_with("“a.md” was deleted or moved"));
    }

    #[test]
    fn choice_serializes_as_the_frontend_strings() {
        let json = serde_json::to_value([ExternalChoice::Overwrite, ExternalChoice::Reload, ExternalChoice::Cancel]).unwrap();
        assert_eq!(json, serde_json::json!(["overwrite", "reload", "cancel"]));
    }
}
