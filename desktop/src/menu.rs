// The native menu bar. On Linux and Windows a menu accelerator fires before
// the webview sees the key, so every accelerator here must be one the page
// leaves alone. The page (web/src) handles, with ⌘ on macOS and Ctrl
// elsewhere: K (PR finder), `,` (settings), F (find; also ⌃⌘F), G and ⇧G
// (next/previous match), ⇧O (changed symbols), Enter (review bar, submit), B
// and I (comment editor), ⌥⇧+arrows (sessions), Escape, F12 (definition peek)
// and many bare keys. W is reserved for the page too. Hence no Close item and
// no predefined full screen item (⌃⌘F) here, and nothing in `RESERVED` below
// may become an accelerator.

use std::path::Path;
use std::sync::Mutex;

use tauri::menu::{
    AboutMetadataBuilder, IsMenuItem, Menu, MenuEvent, MenuItem, MenuItemBuilder,
    PredefinedMenuItem, Submenu,
};
use tauri::{AppHandle, Manager, Runtime, WebviewWindow};
use tauri_plugin_opener::{open_path, OpenerExt};

/// A custom menu item: the id its event arrives under, its label, and its
/// accelerator. All accelerators live here.
struct Item {
    id: &'static str,
    label: &'static str,
    accelerator: Option<&'static str>,
}

const MACOS: bool = cfg!(target_os = "macos");

const QUIT: Item = Item {
    id: "quit",
    label: "Quit purr",
    accelerator: Some("CmdOrCtrl+Q"),
};
const RELOAD: Item = Item {
    id: "reload",
    label: "Reload",
    accelerator: Some("CmdOrCtrl+R"),
};
const ACTUAL_SIZE: Item = Item {
    id: "zoom-reset",
    label: "Actual Size",
    accelerator: Some("CmdOrCtrl+0"),
};
const ZOOM_IN: Item = Item {
    id: "zoom-in",
    label: "Zoom In",
    accelerator: Some("CmdOrCtrl+="),
};
const ZOOM_OUT: Item = Item {
    id: "zoom-out",
    label: "Zoom Out",
    accelerator: Some("CmdOrCtrl+-"),
};
// ⌃⌘F is the page's find on macOS; the green window button still toggles.
const FULL_SCREEN: Item = Item {
    id: "full-screen",
    label: "Toggle Full Screen",
    accelerator: if MACOS { None } else { Some("F11") },
};
const MINIMIZE: Item = Item {
    id: "minimize",
    label: "Minimize",
    accelerator: if MACOS { Some("CmdOrCtrl+M") } else { None },
};
const MAXIMIZE: Item = Item {
    id: "maximize",
    label: if MACOS { "Zoom" } else { "Maximize" },
    accelerator: None,
};
const SHOW_LOGS: Item = Item {
    id: "show-logs",
    label: "Show Logs",
    accelerator: None,
};

const CHECK_UPDATES: Item = Item {
    id: "check-updates",
    label: "Check for Updates\u{2026}",
    accelerator: None,
};
const LICENSE_AGREEMENT: Item = Item {
    id: "license-agreement",
    label: "License Agreement",
    accelerator: None,
};
const PRIVACY_NOTICE: Item = Item {
    id: "privacy-notice",
    label: "Privacy Notice",
    accelerator: None,
};
const THIRD_PARTY_NOTICES: Item = Item {
    id: "third-party-notices",
    label: "Third-Party Notices",
    accelerator: None,
};

#[cfg(test)]
const ALL: [&Item; 13] = [
    &QUIT,
    &RELOAD,
    &ACTUAL_SIZE,
    &ZOOM_IN,
    &ZOOM_OUT,
    &FULL_SCREEN,
    &MINIMIZE,
    &MAXIMIZE,
    &SHOW_LOGS,
    &CHECK_UPDATES,
    &LICENSE_AGREEMENT,
    &PRIVACY_NOTICE,
    &THIRD_PARTY_NOTICES,
];

// The chords the page handles; see the header.
#[cfg(test)]
const RESERVED: [&str; 18] = [
    "CmdOrCtrl+K",
    "CmdOrCtrl+Shift+P",
    "CmdOrCtrl+,",
    "CmdOrCtrl+\\",
    "CmdOrCtrl+F",
    "CmdOrCtrl+G",
    "CmdOrCtrl+Shift+G",
    "CmdOrCtrl+O",
    "CmdOrCtrl+Shift+O",
    "CmdOrCtrl+Enter",
    "CmdOrCtrl+B",
    "CmdOrCtrl+I",
    "CmdOrCtrl+W",
    "Ctrl+Cmd+F",
    "F3",
    "Shift+F3",
    "F12",
    "Shift+F12",
];

const ZOOM_MIN: f64 = 0.5;
const ZOOM_MAX: f64 = 3.0;
const ZOOM_STEP: f64 = 1.1;

#[derive(Clone, Copy)]
enum Zoom {
    In,
    Out,
    Reset,
}

/// The page zoom after one step, clamped. Rounded so that In then Out
/// returns to exactly the same factor instead of drifting.
fn step_zoom(current: f64, step: Zoom) -> f64 {
    let next = match step {
        Zoom::In => current * ZOOM_STEP,
        Zoom::Out => current / ZOOM_STEP,
        Zoom::Reset => 1.0,
    };
    ((next * 1000.0).round() / 1000.0).clamp(ZOOM_MIN, ZOOM_MAX)
}

/// The window's current zoom factor, which the webview does not report back.
struct ZoomFactor(Mutex<f64>);

fn custom<R: Runtime>(app: &AppHandle<R>, item: &Item) -> tauri::Result<MenuItem<R>> {
    let mut builder = MenuItemBuilder::with_id(item.id, item.label);
    if let Some(accelerator) = item.accelerator {
        builder = builder.accelerator(accelerator);
    }
    builder.build(app)
}

/// A fresh separator each time: a menu item can have only one place.
fn separator<R: Runtime>(app: &AppHandle<R>) -> tauri::Result<PredefinedMenuItem<R>> {
    PredefinedMenuItem::separator(app)
}

fn submenu<R: Runtime>(
    app: &AppHandle<R>,
    title: &str,
    items: &[&dyn IsMenuItem<R>],
) -> tauri::Result<Submenu<R>> {
    Submenu::with_items(app, title, true, items)
}

fn about<R: Runtime>(app: &AppHandle<R>) -> tauri::Result<PredefinedMenuItem<R>> {
    let info = app.package_info();
    let config = app.config();
    let metadata = AboutMetadataBuilder::new()
        .name(Some(info.name.clone()))
        .version(Some(info.version.to_string()))
        .copyright(config.bundle.copyright.clone())
        // `website` is shown on Windows and Linux only; muda ignores it on macOS.
        .website(config.bundle.homepage.clone())
        .build();
    PredefinedMenuItem::about(app, Some("About purr"), Some(metadata))
}

/// Installs the menu bar and its event handler. The menu differs by OS only
/// in which items it holds: macOS has the app menu and an Edit menu, the
/// rest a File menu with Quit and About under Help.
pub fn install(app: &AppHandle) -> tauri::Result<()> {
    app.manage(ZoomFactor(Mutex::new(1.0)));

    let quit = custom(app, &QUIT)?;
    let about = about(app)?;
    let minimize = custom(app, &MINIMIZE)?;
    let maximize = custom(app, &MAXIMIZE)?;
    let show_logs = custom(app, &SHOW_LOGS)?;
    let check_updates = custom(app, &CHECK_UPDATES)?;
    let license_agreement = custom(app, &LICENSE_AGREEMENT)?;
    let privacy_notice = custom(app, &PRIVACY_NOTICE)?;
    let third_party_notices = custom(app, &THIRD_PARTY_NOTICES)?;
    let view = submenu(
        app,
        "View",
        &[
            &custom(app, &RELOAD)?,
            &separator(app)?,
            &custom(app, &ACTUAL_SIZE)?,
            &custom(app, &ZOOM_IN)?,
            &custom(app, &ZOOM_OUT)?,
            &separator(app)?,
            &custom(app, &FULL_SCREEN)?,
        ],
    )?;

    let menu = if MACOS {
        let app_menu = submenu(
            app,
            "purr",
            &[
                &about,
                &check_updates,
                &separator(app)?,
                &PredefinedMenuItem::services(app, None)?,
                &separator(app)?,
                &PredefinedMenuItem::hide(app, None)?,
                &PredefinedMenuItem::hide_others(app, None)?,
                &PredefinedMenuItem::show_all(app, None)?,
                &separator(app)?,
                &quit,
            ],
        )?;
        // WKWebView takes ⌘C, ⌘V and ⌘Z only through the Edit menu.
        let edit = submenu(
            app,
            "Edit",
            &[
                &PredefinedMenuItem::undo(app, None)?,
                &PredefinedMenuItem::redo(app, None)?,
                &separator(app)?,
                &PredefinedMenuItem::cut(app, None)?,
                &PredefinedMenuItem::copy(app, None)?,
                &PredefinedMenuItem::paste(app, None)?,
                &PredefinedMenuItem::select_all(app, None)?,
            ],
        )?;
        let window = submenu(
            app,
            "Window",
            &[
                &minimize,
                &maximize,
                &separator(app)?,
                &PredefinedMenuItem::bring_all_to_front(app, None)?,
            ],
        )?;
        let help = submenu(
            app,
            "Help",
            &[
                &show_logs,
                &separator(app)?,
                &license_agreement,
                &privacy_notice,
                &third_party_notices,
            ],
        )?;
        Menu::with_items(app, &[&app_menu, &edit, &view, &window, &help])?
    } else {
        // No Edit menu here: on GTK muda's cut, copy, paste and select-all
        // only synthesize keystrokes through libxdo and undo and redo are
        // unsupported, while WebKitGTK and WebView2 handle Ctrl+C, V, X, A
        // and Z themselves, which an accelerator would intercept first.
        let file = submenu(app, "File", &[&quit])?;
        let window = submenu(app, "Window", &[&minimize, &maximize])?;
        let help = submenu(
            app,
            "Help",
            &[
                &show_logs,
                &check_updates,
                &separator(app)?,
                &license_agreement,
                &privacy_notice,
                &third_party_notices,
                &separator(app)?,
                &about,
            ],
        )?;
        Menu::with_items(app, &[&file, &view, &window, &help])?
    };
    app.set_menu(menu)?;
    app.on_menu_event(on_event);
    Ok(())
}

fn on_event(app: &AppHandle, event: MenuEvent) {
    let id = event.id().as_ref();
    if id == QUIT.id {
        // Raises ExitRequested then Exit, where the server is stopped, the
        // same way closing the last window does.
        app.exit(0);
    } else if id == SHOW_LOGS.id {
        show_logs(app);
    } else if id == CHECK_UPDATES.id {
        crate::update::check_now(app);
    } else if let Some(name) = legal_file(id) {
        open_legal(app, name);
    } else if let Some(window) = app.get_webview_window("main") {
        if let Err(error) = on_window_item(app, &window, id) {
            log::warn!("menu item {id} failed: {error}");
        }
    }
}

fn legal_file(id: &str) -> Option<&'static str> {
    if id == LICENSE_AGREEMENT.id {
        Some("EULA.md")
    } else if id == PRIVACY_NOTICE.id {
        Some("PRIVACY.md")
    } else if id == THIRD_PARTY_NOTICES.id {
        Some("THIRD_PARTY_NOTICES.md")
    } else {
        None
    }
}

fn legal_url(port: u16, name: &str) -> Option<String> {
    (port != 0).then(|| format!("http://127.0.0.1:{port}/legal/{name}"))
}

fn open_legal(app: &AppHandle, name: &str) {
    let port = app.state::<crate::sidecar::Server>().port();
    let Some(url) = legal_url(port, name) else {
        log::warn!("could not open legal link: server is still starting");
        // purr's own alert, on its own thread: menu events arrive on the main
        // thread, where the alert would block the event loop.
        let app = app.clone();
        std::thread::spawn(move || {
            crate::alert::show(
                &app,
                &crate::alert::Alert {
                    heading: "purr is still starting",
                    detail: "Try again in a moment.",
                    kind: crate::alert::Kind::Info,
                    icon: crate::alert::Icon::App,
                    buttons: &[],
                },
            );
        });
        return;
    };
    if let Err(error) = app.opener().open_url(&url, None::<&str>) {
        log::warn!("could not open legal link {url}: {error}");
    }
}

fn on_window_item<R: Runtime>(
    app: &AppHandle<R>,
    window: &WebviewWindow<R>,
    id: &str,
) -> tauri::Result<()> {
    let zoom = |step| -> tauri::Result<()> {
        let state = app.state::<ZoomFactor>();
        let mut factor = state.0.lock().unwrap();
        *factor = step_zoom(*factor, step);
        window.set_zoom(*factor)
    };
    match id {
        _ if id == RELOAD.id => window.reload(),
        _ if id == ACTUAL_SIZE.id => zoom(Zoom::Reset),
        _ if id == ZOOM_IN.id => zoom(Zoom::In),
        _ if id == ZOOM_OUT.id => zoom(Zoom::Out),
        _ if id == FULL_SCREEN.id => window.set_fullscreen(!window.is_fullscreen()?),
        _ if id == MINIMIZE.id => window.minimize(),
        _ if id == MAXIMIZE.id => {
            if window.is_maximized()? {
                window.unmaximize()
            } else {
                window.maximize()
            }
        }
        _ => Ok(()),
    }
}

/// Reveals the log folder in the OS file manager.
fn show_logs<R: Runtime>(app: &AppHandle<R>) {
    let result = app
        .path()
        .app_log_dir()
        .map_err(|e| e.to_string())
        .and_then(|dir| open_dir(&dir));
    if let Err(error) = result {
        log::warn!("could not show the logs: {error}");
    }
}

fn open_dir(dir: &Path) -> Result<(), String> {
    std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    open_path(dir, None::<&str>).map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn normalized(chord: &str) -> String {
        chord.to_lowercase().replace(' ', "")
    }

    #[test]
    fn no_accelerator_takes_a_key_the_page_handles() {
        for item in ALL {
            let Some(accelerator) = item.accelerator else {
                continue;
            };
            for reserved in RESERVED {
                assert_ne!(
                    normalized(accelerator),
                    normalized(reserved),
                    "{} would steal {reserved}",
                    item.label
                );
            }
        }
    }

    #[test]
    fn ids_are_unique() {
        for (i, a) in ALL.iter().enumerate() {
            assert!(ALL[i + 1..].iter().all(|b| a.id != b.id), "{}", a.id);
        }
    }

    #[test]
    fn zoom_steps_and_clamps() {
        assert_eq!(step_zoom(1.0, Zoom::In), 1.1);
        assert_eq!(step_zoom(step_zoom(1.0, Zoom::In), Zoom::Out), 1.0);
        assert_eq!(step_zoom(2.9, Zoom::In), ZOOM_MAX);
        assert_eq!(step_zoom(0.51, Zoom::Out), ZOOM_MIN);
        assert_eq!(step_zoom(2.0, Zoom::Reset), 1.0);
    }

    #[test]
    fn legal_menu_items_map_to_expected_server_urls() {
        assert_eq!(legal_file(LICENSE_AGREEMENT.id), Some("EULA.md"));
        assert_eq!(legal_file(PRIVACY_NOTICE.id), Some("PRIVACY.md"));
        assert_eq!(
            legal_file(THIRD_PARTY_NOTICES.id),
            Some("THIRD_PARTY_NOTICES.md")
        );
        assert_eq!(legal_file(QUIT.id), None);
        assert_eq!(legal_url(0, "EULA.md"), None);
        assert_eq!(
            legal_url(4321, "PRIVACY.md").as_deref(),
            Some("http://127.0.0.1:4321/legal/PRIVACY.md")
        );
    }
}
