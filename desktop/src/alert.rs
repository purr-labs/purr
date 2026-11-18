// Native alerts with a heading, a detail line and purr's own icon.
//
// Why not tauri-plugin-dialog alone: on macOS, `rfd` shows a dialog without a
// parent window through `CFUserNotificationDisplayAlert` with no icon, so it
// had the system's generic speech-bubble "!" instead of purr's icon, and it
// offers no way to set one. So on macOS this builds an NSAlert itself and sets
// the icon from bytes embedded in the binary, which cannot go missing at run
// time. It also puts the message in the bold heading, where `rfd` put only the
// title ("purr").
//
// Elsewhere the dialog plugin is fine: the heading and detail become its
// message, and the platform shows its usual info or error icon.

use tauri::AppHandle;

use crate::redact;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Kind {
    Info,
    Error,
}

/// The icon a macOS alert shows. Ignored elsewhere.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Icon {
    /// purr's app icon.
    App,
    /// The tentacle on a lever (design/update-icon/gen-update-icon.mjs).
    Update,
}

pub struct Alert<'a> {
    pub heading: &'a str,
    /// Below the heading; may be empty.
    pub detail: &'a str,
    pub kind: Kind,
    pub icon: Icon,
    /// At most two; the first is the default. Empty means a single "OK".
    pub buttons: &'a [&'a str],
}

/// Shows `alert` and waits for it: the index of the button pressed. Call it off
/// the main thread, where it blocks until the alert is answered; on macOS the
/// alert itself then runs from the main operation queue (see `platform::show`).
pub fn show(app: &AppHandle, alert: &Alert) -> usize {
    let heading = redact::redact(alert.heading);
    let detail = redact::redact(alert.detail);
    let buttons: Vec<String> = if alert.buttons.is_empty() {
        vec!["OK".into()]
    } else {
        alert.buttons.iter().map(|b| (*b).to_owned()).collect()
    };
    platform::show(app, heading, detail, alert.kind, alert.icon, buttons)
}

#[cfg(target_os = "macos")]
mod platform {
    use std::sync::{mpsc, Mutex};

    use block2::RcBlock;
    use objc2::rc::Retained;
    use objc2::{AnyThread, MainThreadMarker};
    use objc2_app_kit::{NSAlert, NSAlertFirstButtonReturn, NSAlertStyle, NSImage};
    use objc2_foundation::{NSData, NSOperationQueue, NSString};
    use tauri::AppHandle;

    use super::{Icon, Kind};

    const APP_ICON: &[u8] = include_bytes!("../icons/purr.icns");
    const UPDATE_ICON: &[u8] = include_bytes!("../icons/update.png");

    /// The modal alert runs from the main operation queue, not from
    /// `AppHandle::run_on_main_thread`: tao runs those tasks inside its event
    /// handler while holding the handler's lock, and AppKit calls that tao
    /// handles directly (a Dock click's reopen, a redraw) would then wait on
    /// that lock for as long as the alert stays open. The main queue runs
    /// outside tao's handler, as `rfd`'s own dialogs do.
    pub fn show(
        _app: &AppHandle,
        heading: String,
        detail: String,
        kind: Kind,
        icon: Icon,
        buttons: Vec<String>,
    ) -> usize {
        let cancel = buttons.len() - 1;
        if let Some(mtm) = MainThreadMarker::new() {
            log::warn!("an alert was shown from the main thread");
            return run(mtm, &heading, &detail, kind, icon, &buttons);
        }
        let (tx, rx) = mpsc::channel();
        // A block may be called more than once in principle; the alert runs once.
        let job = Mutex::new(Some(move |mtm: MainThreadMarker| {
            let _ = tx.send(run(mtm, &heading, &detail, kind, icon, &buttons));
        }));
        let block = RcBlock::new(move || {
            let Some(mtm) = MainThreadMarker::new() else {
                return;
            };
            if let Some(job) = job.lock().ok().and_then(|mut job| job.take()) {
                job(mtm);
            }
        });
        // SAFETY: the main queue runs the block on the main thread; it owns
        // everything it uses.
        unsafe { NSOperationQueue::mainQueue().addOperationWithBlock(&block) };
        // The queue holds its own copy: dropping ours leaves the queue's copy
        // as the sender's only owner, so a discarded operation disconnects
        // the channel instead of leaving this thread waiting.
        drop(block);
        // The alert never ran (the operation was discarded): nobody answered it.
        rx.recv().unwrap_or(cancel)
    }

    fn run(
        mtm: MainThreadMarker,
        heading: &str,
        detail: &str,
        kind: Kind,
        icon: Icon,
        buttons: &[String],
    ) -> usize {
        let alert = NSAlert::new(mtm);
        alert.setAlertStyle(match kind {
            Kind::Info => NSAlertStyle::Informational,
            Kind::Error => NSAlertStyle::Critical,
        });
        alert.setMessageText(&NSString::from_str(heading));
        alert.setInformativeText(&NSString::from_str(detail));
        for (index, title) in buttons.iter().enumerate() {
            let button = alert.addButtonWithTitle(&NSString::from_str(title));
            // AppKit binds Escape only to a button titled "Cancel": the second
            // button is the cancel choice here ("Later", "Quit"), so bind it.
            if index == 1 {
                button.setKeyEquivalent(&NSString::from_str("\u{1b}"));
            }
        }
        if let Some(image) = image(icon) {
            // SAFETY: a valid NSImage, set on the main thread before the alert runs.
            unsafe { alert.setIcon(Some(&image)) };
        }
        let pressed = alert.runModal() - NSAlertFirstButtonReturn;
        usize::try_from(pressed)
            .ok()
            .filter(|i| *i < buttons.len())
            .unwrap_or(buttons.len() - 1)
    }

    fn image(icon: Icon) -> Option<Retained<NSImage>> {
        let bytes = match icon {
            Icon::App => APP_ICON,
            Icon::Update => UPDATE_ICON,
        };
        NSImage::initWithData(NSImage::alloc(), &NSData::with_bytes(bytes))
    }
}

#[cfg(not(target_os = "macos"))]
mod platform {
    use tauri::AppHandle;
    use tauri_plugin_dialog::{DialogExt, MessageDialogButtons, MessageDialogKind};

    use super::{Icon, Kind};

    pub fn show(
        app: &AppHandle,
        heading: String,
        detail: String,
        kind: Kind,
        _icon: Icon,
        buttons: Vec<String>,
    ) -> usize {
        let message = if detail.is_empty() {
            heading
        } else {
            format!("{heading}\n\n{detail}")
        };
        let mut buttons = buttons.into_iter();
        let first = buttons.next().unwrap_or_else(|| "OK".into());
        let dialog_buttons = match buttons.next() {
            Some(second) => MessageDialogButtons::OkCancelCustom(first, second),
            None => MessageDialogButtons::OkCustom(first),
        };
        let accepted = app
            .dialog()
            .message(message)
            .title("purr")
            .kind(match kind {
                Kind::Info => MessageDialogKind::Info,
                Kind::Error => MessageDialogKind::Error,
            })
            .buttons(dialog_buttons)
            .blocking_show();
        if accepted {
            0
        } else {
            1
        }
    }
}
