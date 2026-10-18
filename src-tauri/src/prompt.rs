//! The external-change prompt (#10): Cancel / Reload / Overwrite, failing closed.
//!
//! Shown through rfd directly rather than the dialog plugin's `message`: the plugin turns every
//! dialog end that isn't the first or second button (rfd's `Cancel`) into the *third* button's
//! label, so with Cancel kept first (the default) Overwrite or Reload would be what an unexpected
//! end means. rfd reports a button's label only for that exact button, so here only an explicit
//! Overwrite or Reload click acts; anything else is Cancel.

use rfd::{AsyncMessageDialog, MessageButtons, MessageDialogResult, MessageLevel};
use serde::Serialize;
use tauri::{Runtime, Window};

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

/// A sheet on `window`; resolves to the user's choice.
#[tauri::command]
pub async fn ask_external_change<R: Runtime>(window: Window<R>, name: String, change: Conflict) -> ExternalChoice {
    let (title, detail) = text(&name, change);
    let result = AsyncMessageDialog::new()
        .set_level(MessageLevel::Warning)
        .set_title(title)
        .set_description(detail)
        .set_buttons(buttons())
        .set_parent(&window)
        .show()
        .await;
    choice(&result)
}

#[cfg(test)]
mod tests {
    use super::*;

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
