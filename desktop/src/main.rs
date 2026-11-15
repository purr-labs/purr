// The desktop shell: a native window over purr's server. Everything purr does
// lives in that server (`src/desktopMain.ts`); this file builds the window and
// points it at the server, `sidecar.rs` runs the server and shows its fatal
// errors, and everything either prints goes to a rotated log file (a Finder or
// Explorer launch has no console to lose it in).

#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod menu;
mod redact;
mod sidecar;
mod update;
#[cfg(windows)]
mod windows_job;

use tauri::webview::{NewWindowResponse, PageLoadEvent};
use tauri::window::Color;
#[cfg(target_os = "macos")]
use tauri::WindowEvent;
use tauri::{Manager, RunEvent, Theme, Url, WebviewWindow, WebviewWindowBuilder};
use tauri_plugin_log::{RotationStrategy, Target, TargetKind, TimezoneStrategy};
use tauri_plugin_opener::OpenerExt;

use sidecar::Server;
use update::Updates;

/// The log is `purr.log`; at this size it rotates and the oldest of the
/// kept files is dropped, so the server's chatter stays under ~25 MB in total
/// yet one file still spans a long session.
const LOG_FILE_SIZE: u128 = 5 * 1024 * 1024;
const LOG_FILES_KEPT: usize = 4;

/// One log line, in tauri-plugin-log's own layout. Every message passes
/// through `redact::redact` here, the single place both the file and stdout
/// targets are written from, so a secret registered anywhere never reaches
/// either.
fn log_line(timestamp: &str, level: log::Level, target: &str, message: &str) -> String {
    format!("{timestamp}[{level}][{target}] {}", redact::redact(message))
}

/// The formatter the log plugin is configured with: stamps the record and
/// writes `log_line`.
fn format_record(out: fern::FormatCallback, message: &std::fmt::Arguments, record: &log::Record) {
    let format =
        time::macros::format_description!("[[[year]-[month]-[day]][[[hour]:[minute]:[second]]");
    let timestamp = TimezoneStrategy::UseLocal
        .get_now()
        .format(&format)
        .unwrap_or_default();
    out.finish(format_args!(
        "{}",
        log_line(
            &timestamp,
            record.level(),
            record.target(),
            &message.to_string()
        )
    ));
}

fn log_plugin<R: tauri::Runtime>() -> tauri::plugin::TauriPlugin<R> {
    use log::LevelFilter::{Info, Warn};
    tauri_plugin_log::Builder::new()
        .targets([
            Target::new(TargetKind::LogDir {
                file_name: Some("purr".into()),
            }),
            // `tauri dev` and a terminal launch still see everything.
            Target::new(TargetKind::Stdout),
        ])
        .max_file_size(LOG_FILE_SIZE)
        .rotation_strategy(RotationStrategy::KeepSome(LOG_FILES_KEPT))
        .timezone_strategy(TimezoneStrategy::UseLocal)
        // After the timezone strategy, which would replace it: same layout as
        // the plugin's, with the redaction.
        .format(format_record)
        // The window toolkit's own crates are chatty below Warn; the shell and
        // the server's output (target `server`) are what the log is for.
        .level(Warn)
        .level_for(env!("CARGO_CRATE_NAME"), Info)
        .level_for("server", Info)
        .build()
}

/// Restores the `main` window's size, position and maximized state as it is
/// created and saves them when the app exits, however it exits. Visibility,
/// decorations and full screen are not kept: a restored hidden or
/// decoration-less window would be a trap.
fn window_state_plugin<R: tauri::Runtime>() -> tauri::plugin::TauriPlugin<R> {
    use tauri_plugin_window_state::StateFlags;
    tauri_plugin_window_state::Builder::new()
        .with_state_flags(StateFlags::SIZE | StateFlags::POSITION | StateFlags::MAXIMIZED)
        .build()
}

/// What to do with a navigation or a new-window request.
#[derive(Debug, PartialEq)]
enum Navigation {
    /// Stay in the window.
    Allow,
    /// Hand the URL to the OS (default browser, mail app); the window stays put.
    OpenExternally,
    /// Do nothing at all.
    Deny,
}

/// An explicit allowlist. In the window: the splash page, `about:blank`, and the
/// server's own origin `http://127.0.0.1:<port>` (once there is a port). Web and
/// `mailto:` links go to the OS. Everything else (`file:`, `javascript:`, `data:`,
/// custom schemes, ...) is denied.
///
/// While the server restarts the port is 0 and the old page is still showing: a
/// navigation to a loopback address then can only be the OLD server's origin
/// (or a lookalike), which must neither load nor leak to the browser, where it
/// would hit whatever now listens on that port. It is denied.
fn navigation(url: &Url, port: u16) -> Navigation {
    if is_splash(url) || url.as_str() == "about:blank" {
        return Navigation::Allow;
    }
    match url.scheme() {
        "http" | "https" => {
            // Any loopback address, not just the one the server binds: the
            // URL parser lowercases host names and brackets IPv6 literals.
            let loopback = url.host_str().is_some_and(|host| {
                host == "localhost"
                    || host
                        .trim_start_matches('[')
                        .trim_end_matches(']')
                        .parse::<std::net::IpAddr>()
                        .is_ok_and(|ip| ip.to_canonical().is_loopback())
            });
            if port != 0
                && url.scheme() == "http"
                && url.host_str() == Some("127.0.0.1")
                && url.port() == Some(port)
            {
                Navigation::Allow
            } else if port == 0 && loopback {
                Navigation::Deny
            } else {
                Navigation::OpenExternally
            }
        }
        "mailto" => Navigation::OpenExternally,
        _ => Navigation::Deny,
    }
}

/// Whether `url` is the app's own splash page (`tauri://localhost` or, on
/// Windows, `http://tauri.localhost`), as opposed to the server or a blank page.
fn is_splash(url: &Url) -> bool {
    match url.scheme() {
        "tauri" => url.host_str() == Some("localhost"),
        "http" | "https" => url.host_str() == Some("tauri.localhost"),
        _ => false,
    }
}

/// Writes every panic to the log. Release builds are stripped, and an app
/// opened from Finder has no stderr anyone sees, so without this a panic names
/// no cause. The message and its source location (which crate, which line) are
/// enough to find it; the default hook still runs for a terminal launch.
fn log_panics() {
    let default_hook = std::panic::take_hook();
    std::panic::set_hook(Box::new(move |info| {
        let thread = std::thread::current();
        let name = thread.name().unwrap_or("unnamed");
        log::error!("panic on thread '{name}': {info}");
        log::logger().flush();
        default_hook(info);
    }));
}

/// Builds the narrow runtime capability that grants `data-tauri-drag-region`
/// on the server's loopback origin the two window commands it needs (drag on
/// mousedown, zoom on double-click) and nothing else, scoped to that exact port.
fn window_drag_capability(port: u16) -> tauri::ipc::CapabilityBuilder {
    tauri::ipc::CapabilityBuilder::new(format!("window-drag-{port}"))
        .local(false)
        .remote(format!("http://127.0.0.1:{port}/*"))
        .window("main")
        .permission("core:window:allow-start-dragging")
        .permission("core:window:allow-internal-toggle-maximize")
}

/// On macOS, registers `window_drag_capability(port)` so the overlaid toolbar
/// can drag and zoom the window.
pub(crate) fn allow_window_drag_for_port(app: &tauri::AppHandle, port: u16) {
    #[cfg(target_os = "macos")]
    if let Err(err) = app.add_capability(window_drag_capability(port)) {
        log::warn!("could not add window drag capability: {err}");
    }
    #[cfg(not(target_os = "macos"))]
    let _ = (app, port, window_drag_capability);
}

/// Resolves Purr's state directory using the same precedence as `src/hostStorage.ts#stateDir`:
/// `PURR_STATE_DIR` (if non-empty and not `"undefined"`), else `$XDG_STATE_HOME/purr`,
/// else `~/.local/state/purr`.
fn state_dir_from(
    get_env: impl Fn(&str) -> Option<String>,
    home: Option<std::path::PathBuf>,
) -> Option<std::path::PathBuf> {
    if let Some(dir) = get_env("PURR_STATE_DIR").filter(|d| !d.is_empty() && d != "undefined") {
        return Some(std::path::PathBuf::from(dir));
    }
    if let Some(xdg) = get_env("XDG_STATE_HOME").filter(|d| !d.is_empty()) {
        return Some(std::path::PathBuf::from(xdg).join("purr"));
    }
    home.map(|h| h.join(".local").join("state").join("purr"))
}

/// Parsed initial appearance preferences from `ui-state.json` (`global.theme`,
/// `global.lightTheme`, `global.darkTheme`), read once before building the window
/// so frame 0 and `WKWebView` / `WebView2` / `WebKitGTK` paint the exact canvas
/// color with zero white flash.
#[derive(Debug, Default, PartialEq, Eq)]
struct InitialAppearance {
    pinned: Option<Theme>,
    light_family: Option<String>,
    dark_family: Option<String>,
}

fn parse_initial_appearance(json: &str) -> InitialAppearance {
    let Ok(parsed) = serde_json::from_str::<serde_json::Value>(json) else {
        return InitialAppearance::default();
    };
    let Some(global) = parsed.get("global") else {
        return InitialAppearance::default();
    };
    let pinned = match global.get("theme").and_then(|v| v.as_str()) {
        Some("light") => Some(Theme::Light),
        Some("dark") => Some(Theme::Dark),
        _ => None,
    };
    let light_family = global
        .get("lightTheme")
        .and_then(|v| v.as_str())
        .filter(|s| !s.is_empty())
        .map(String::from);
    let dark_family = global
        .get("darkTheme")
        .and_then(|v| v.as_str())
        .filter(|s| !s.is_empty())
        .map(String::from);
    InitialAppearance {
        pinned,
        light_family,
        dark_family,
    }
}

/// Reads `global.theme` and theme-family picks from `ui-state.json` before the
/// window is created so the native frame, webview background, and splash page
/// match Purr's theme from the very first frame.
fn initial_appearance() -> InitialAppearance {
    let Some(dir) = state_dir_from(|name| std::env::var(name).ok(), dirs::home_dir()) else {
        return InitialAppearance::default();
    };
    let ui_file = dir.join("ui").join("ui-state.json");
    let legacy_file = dir.join("ui-state.json");
    let path = if ui_file.exists() {
        ui_file
    } else {
        legacy_file
    };
    let Ok(contents) = std::fs::read_to_string(path) else {
        return InitialAppearance::default();
    };
    parse_initial_appearance(&contents)
}

/// Detects the current OS color scheme before any `WebviewWindow` exists.
/// Calling `builder.background_color(...)` unconditionally is required on macOS
/// because `wry` only disables `WKWebView`'s opaque `#ffffff` `drawsBackground`
/// when `attributes.background_color.is_some()`.
fn system_theme() -> Theme {
    #[cfg(target_os = "macos")]
    {
        use objc2::MainThreadMarker;
        use objc2_app_kit::{NSAppearanceNameAqua, NSAppearanceNameDarkAqua, NSApplication};
        use objc2_foundation::NSArray;

        if let Some(mtm) = MainThreadMarker::new() {
            let app = NSApplication::sharedApplication(mtm);
            let appearance = app.effectiveAppearance();
            let names =
                unsafe { NSArray::from_slice(&[NSAppearanceNameAqua, NSAppearanceNameDarkAqua]) };
            if let Some(best) = appearance.bestMatchFromAppearancesWithNames(&names) {
                if unsafe { &*best == NSAppearanceNameDarkAqua } {
                    return Theme::Dark;
                }
            }
        }
        Theme::Light
    }

    #[cfg(windows)]
    unsafe {
        use windows_sys::Win32::System::Registry::{
            RegGetValueW, HKEY_CURRENT_USER, RRF_RT_REG_DWORD,
        };
        let subkey: Vec<u16> =
            "Software\\Microsoft\\Windows\\CurrentVersion\\Themes\\Personalize\0"
                .encode_utf16()
                .collect();
        let value: Vec<u16> = "AppsUseLightTheme\0".encode_utf16().collect();
        let mut data: u32 = 1;
        let mut size = std::mem::size_of::<u32>() as u32;
        let status = RegGetValueW(
            HKEY_CURRENT_USER,
            subkey.as_ptr(),
            value.as_ptr(),
            RRF_RT_REG_DWORD,
            std::ptr::null_mut(),
            std::ptr::addr_of_mut!(data).cast(),
            &mut size,
        );
        if status == 0 && data == 0 {
            Theme::Dark
        } else {
            Theme::Light
        }
    }

    #[cfg(target_os = "linux")]
    {
        use gtk::prelude::GtkSettingsExt;
        if let Some(settings) = gtk::Settings::default() {
            if settings.is_gtk_application_prefer_dark_theme() {
                return Theme::Dark;
            }
            if let Some(name) = settings.gtk_theme_name() {
                if name.to_ascii_lowercase().contains("dark") {
                    return Theme::Dark;
                }
            }
        }
        Theme::Light
    }

    #[cfg(not(any(target_os = "macos", windows, target_os = "linux")))]
    {
        Theme::Light
    }
}

/// Canvas `--bg` color for `theme` and optional `family` id (matching `tokens.css`
/// and `families.css`), defaulting to Purr Light (`#fbfcfe`) / Purr Dark (`#131720`).
pub(crate) fn canvas_color_for(theme: Theme, family: Option<&str>) -> Color {
    match theme {
        Theme::Dark => match family {
            Some("github-dark") => Color(13, 17, 23, 255),
            Some("ink") => Color(28, 27, 26, 255),
            Some("nord") => Color(46, 52, 64, 255),
            Some("rose-pine") => Color(25, 23, 36, 255),
            Some("mocha") => Color(30, 30, 46, 255),
            Some("tokyo-night") => Color(26, 27, 38, 255),
            Some("gruvbox") => Color(40, 40, 40, 255),
            Some("one-dark") => Color(40, 44, 52, 255),
            _ => Color(19, 23, 32, 255), // purr-dark (#131720)
        },
        _ => match family {
            Some("github-light") => Color(255, 255, 255, 255),
            Some("paper") => Color(255, 252, 240, 255),
            Some("frost") => Color(236, 239, 244, 255),
            Some("dawn") => Color(250, 244, 237, 255),
            Some("latte") => Color(239, 241, 245, 255),
            _ => Color(251, 252, 254, 255), // purr-light (#fbfcfe)
        },
    }
}

fn active_canvas_color(theme: Theme) -> Color {
    let appearance = initial_appearance();
    let family = match theme {
        Theme::Dark => appearance.dark_family.as_deref(),
        _ => appearance.light_family.as_deref(),
    };
    canvas_color_for(theme, family)
}

/// Applies `theme` (`Some(Light | Dark)` when pinned, `None` when `"system"`)
/// to the native window and webview across macOS, Windows, and Linux.
pub(crate) fn apply_window_theme(window: &WebviewWindow, theme: Option<Theme>) {
    let win = window.clone();
    let _ = window.run_on_main_thread(move || {
        #[cfg(target_os = "linux")]
        if theme.is_none() {
            // In tao 0.37 `window.set_theme(None)` calls `set_gtk_application_prefer_dark_theme(false)`,
            // which forces Light mode on a Dark Linux desktop and flips WebKitGTK's
            // `prefers-color-scheme` to light. Resetting the GTK property restores the OS setting.
            use gtk::prelude::GtkSettingsExt;
            if let Some(settings) = gtk::Settings::default() {
                settings.reset_property("gtk-application-prefer-dark-theme");
            }
            let _ = win.set_background_color(Some(active_canvas_color(system_theme())));
            return;
        }

        if let Err(err) = win.set_theme(theme) {
            log::warn!("window could not set theme: {err}");
        }
        let effective = theme
            .or_else(|| win.theme().ok())
            .unwrap_or_else(system_theme);
        let _ = win.set_background_color(Some(active_canvas_color(effective)));

        #[cfg(windows)]
        if theme.is_none() {
            // Queued after `set_theme(None)` has dispatched `ThemeChanged` on the main thread,
            // so WebView2's `PreferredColorScheme` returns cleanly to `AUTO`.
            let _ = win.with_webview(|webview| unsafe {
                use webview2_com::Microsoft::Web::WebView2::Win32::{
                    ICoreWebView2Controller, ICoreWebView2_13,
                    COREWEBVIEW2_PREFERRED_COLOR_SCHEME_AUTO,
                };
                use windows_core::Interface;
                let controller: ICoreWebView2Controller = webview.controller();
                if let Ok(core) = controller.CoreWebView2() {
                    if let Ok(core13) = core.cast::<ICoreWebView2_13>() {
                        if let Ok(profile) = core13.Profile() {
                            let _ = profile
                                .SetPreferredColorScheme(COREWEBVIEW2_PREFERRED_COLOR_SCHEME_AUTO);
                        }
                    }
                }
            });
        }
    });
}

/// Centers the macOS traffic-light buttons synchronously inside Purr's 52px
/// (`NSWindowToolbarStyleUnified`) toolbar (`x = 20pt`, `y_center = 26pt`).
///
/// Called directly from synchronous `NSNotificationCenter` observers during
/// AppKit's layout pass (`NSViewFrameDidChangeNotification` on `NSTitlebarContainerView`
/// and `NSWindowDidResizeNotification`) with a re-entrancy guard, so AppKit
/// never composites an intermediate frame with default `(7, 7)` traffic-light positions.
#[cfg(target_os = "macos")]
unsafe fn layout_macos_traffic_lights_now(ns_window: &objc2_app_kit::NSWindow) {
    use objc2_app_kit::{NSWindowButton, NSWindowStyleMask};
    use objc2_foundation::NSPoint;
    use std::cell::Cell;

    const TOOLBAR_HEIGHT: f64 = 52.0;
    // 14pt `NSWindowButton` carries a 1pt inset around the 12pt traffic-light circle,
    // so `origin.x = 19` places the red light's visual edge at `x = 20pt` (`y = 20pt`
    // from top and bottom inside `52pt` — exact 3-edge concentricity).
    const MARGIN_X: f64 = 19.0;

    thread_local! {
        static IN_LAYOUT: Cell<bool> = const { Cell::new(false) };
    }
    if IN_LAYOUT.with(|flag| flag.replace(true)) {
        return;
    }
    struct ResetGuard;
    impl Drop for ResetGuard {
        fn drop(&mut self) {
            IN_LAYOUT.with(|flag| flag.set(false));
        }
    }
    let _guard = ResetGuard;

    if ns_window
        .styleMask()
        .contains(NSWindowStyleMask::FullScreen)
    {
        return;
    }

    let Some(close) = ns_window.standardWindowButton(NSWindowButton::CloseButton) else {
        return;
    };
    let Some(miniaturize) = ns_window.standardWindowButton(NSWindowButton::MiniaturizeButton)
    else {
        return;
    };
    let zoom = ns_window.standardWindowButton(NSWindowButton::ZoomButton);

    let Some(titlebar_view) = close.superview() else {
        return;
    };
    let Some(container) = titlebar_view.superview() else {
        return;
    };

    let close_rect = close.frame();
    let mini_rect = miniaturize.frame();
    let space_between = if (mini_rect.origin.x - close_rect.origin.x) > 0.0 {
        mini_rect.origin.x - close_rect.origin.x
    } else {
        20.0
    };

    let target_container_y = ns_window.frame().size.height - TOOLBAR_HEIGHT;
    let mut container_rect = container.frame();
    if (container_rect.size.height - TOOLBAR_HEIGHT).abs() > 0.01
        || (container_rect.origin.y - target_container_y).abs() > 0.01
    {
        container_rect.size.height = TOOLBAR_HEIGHT;
        container_rect.origin.y = target_container_y;
        container.setFrame(container_rect);
    }

    let btn_y = (TOOLBAR_HEIGHT - close_rect.size.height) / 2.0;
    let set_origin_if_needed = |btn: &objc2_app_kit::NSButton, target_x: f64| {
        let origin = btn.frame().origin;
        if (origin.x - target_x).abs() > 0.01 || (origin.y - btn_y).abs() > 0.01 {
            btn.setFrameOrigin(NSPoint::new(target_x, btn_y));
        }
    };
    set_origin_if_needed(&close, MARGIN_X);
    set_origin_if_needed(&miniaturize, MARGIN_X + space_between);
    if let Some(zoom) = zoom {
        set_origin_if_needed(&zoom, MARGIN_X + 2.0 * space_between);
    }
}

/// Installs synchronous AppKit observers on `NSWindow` and `NSTitlebarContainerView`
/// so traffic-light positions hold rock-steady on every live-resize frame and
/// fullscreen exit without any asynchronous GCD / event-loop frame lag.
#[cfg(target_os = "macos")]
fn install_macos_traffic_light_observers(window: &WebviewWindow) {
    use block2::RcBlock;
    use objc2::runtime::AnyObject;
    use objc2_app_kit::{
        NSViewFrameDidChangeNotification, NSWindow, NSWindowButton,
        NSWindowDidBecomeKeyNotification, NSWindowDidExitFullScreenNotification,
        NSWindowDidResignKeyNotification, NSWindowDidResizeNotification,
        NSWindowWillExitFullScreenNotification,
    };
    use objc2_foundation::{NSNotification, NSNotificationCenter};
    use std::ptr::NonNull;

    let Ok(ptr) = window.ns_window() else {
        return;
    };
    if ptr.is_null() {
        return;
    }
    unsafe {
        let ns_window: &NSWindow = &*ptr.cast::<NSWindow>();
        layout_macos_traffic_lights_now(ns_window);

        let center = NSNotificationCenter::defaultCenter();
        let win_addr = ptr as usize;

        if let Some(close) = ns_window.standardWindowButton(NSWindowButton::CloseButton) {
            if let Some(titlebar_view) = close.superview() {
                if let Some(container) = titlebar_view.superview() {
                    container.setPostsFrameChangedNotifications(true);
                    let container_obj: &AnyObject = container.as_ref();
                    let block = RcBlock::new(move |_note: NonNull<NSNotification>| {
                        let w: &NSWindow = &*(win_addr as *const NSWindow);
                        layout_macos_traffic_lights_now(w);
                    });
                    std::mem::forget(center.addObserverForName_object_queue_usingBlock(
                        Some(NSViewFrameDidChangeNotification),
                        Some(container_obj),
                        None,
                        &block,
                    ));

                    // Hide the titlebar container right as fullscreen exits (matching
                    // Electron's `NotifyWindowWillLeaveFullScreen`) so buttons don't
                    // jump during the Space transition animation, then restore on exit.
                    let win_obj: &AnyObject = ns_window.as_ref();
                    let will_exit_block = RcBlock::new(move |_note: NonNull<NSNotification>| {
                        let w: &NSWindow = &*(win_addr as *const NSWindow);
                        if let Some(c) = w.standardWindowButton(NSWindowButton::CloseButton) {
                            if let Some(tb) = c.superview() {
                                if let Some(cont) = tb.superview() {
                                    cont.setHidden(true);
                                }
                            }
                        }
                    });
                    std::mem::forget(center.addObserverForName_object_queue_usingBlock(
                        Some(NSWindowWillExitFullScreenNotification),
                        Some(win_obj),
                        None,
                        &will_exit_block,
                    ));

                    let did_exit_block = RcBlock::new(move |_note: NonNull<NSNotification>| {
                        let w: &NSWindow = &*(win_addr as *const NSWindow);
                        if let Some(c) = w.standardWindowButton(NSWindowButton::CloseButton) {
                            if let Some(tb) = c.superview() {
                                if let Some(cont) = tb.superview() {
                                    cont.setHidden(false);
                                }
                            }
                        }
                        layout_macos_traffic_lights_now(w);
                    });
                    std::mem::forget(center.addObserverForName_object_queue_usingBlock(
                        Some(NSWindowDidExitFullScreenNotification),
                        Some(win_obj),
                        None,
                        &did_exit_block,
                    ));
                }
            }
        }

        let win_obj: &AnyObject = ns_window.as_ref();
        for name in [
            NSWindowDidResizeNotification,
            NSWindowDidBecomeKeyNotification,
            NSWindowDidResignKeyNotification,
        ] {
            let block = RcBlock::new(move |_note: NonNull<NSNotification>| {
                let w: &NSWindow = &*(win_addr as *const NSWindow);
                layout_macos_traffic_lights_now(w);
            });
            std::mem::forget(center.addObserverForName_object_queue_usingBlock(
                Some(name),
                Some(win_obj),
                None,
                &block,
            ));
        }
    }
}

/// Syncs `NSWindow`'s native fullscreen and focus state onto `<html>` attributes
/// on macOS, and ensures traffic-light centering is up to date.
fn sync_macos_window_chrome(window: &WebviewWindow) {
    #[cfg(target_os = "macos")]
    {
        let win = window.clone();
        let _ = window.run_on_main_thread(move || unsafe {
            if let Ok(ptr) = win.ns_window() {
                if !ptr.is_null() {
                    layout_macos_traffic_lights_now(&*ptr.cast::<objc2_app_kit::NSWindow>());
                }
            }
        });
        let fullscreen = window.is_fullscreen().unwrap_or(false);
        let focused = window.is_focused().unwrap_or(true);
        let script = format!(
            "document.documentElement.toggleAttribute('data-fullscreen', {fullscreen});\
             document.documentElement.toggleAttribute('data-window-inactive', {});",
            !focused
        );
        let _ = window.eval(script);
    }
    #[cfg(not(target_os = "macos"))]
    let _ = window;
}

fn main() {
    log_panics();
    let app = tauri::Builder::default()
        // One app per state dir, so one server: a second launch would start a
        // second server on the same state. It exits at once; this process
        // shows its window instead. Registered first, as the plugin requires.
        // On Linux it finds the first instance over the D-Bus session bus.
        .plugin(tauri_plugin_single_instance::init(|app, _argv, _cwd| {
            if let Some(window) = app.get_webview_window("main") {
                let _ = window.unminimize();
                let _ = window.show();
                let _ = window.set_focus();
            }
        }))
        .plugin(log_plugin())
        .plugin(tauri_plugin_dialog::init())
        // Registered with no capability: the shell calls the updater from Rust
        // (`update.rs`) and no page can reach it.
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_opener::init())
        .plugin(window_state_plugin())
        .manage(Server::default())
        .manage(Updates::default())
        .setup(|app| {
            let handle = app.handle().clone();
            let on_navigation = handle.clone();
            let on_new_window = handle.clone();
            // `"csp": null` in tauri.conf.json is deliberate and safe: Tauri's
            // CSP only guards the bundled pages, and this window shows only the
            // bundled splash (static, nothing that takes input) and purr's own
            // server, which sets its own Content-Security-Policy on the pages it
            // serves (`appCsp` in `src/server.ts`). Navigation is allowlisted
            // below, and the app defines no static capabilities (`desktop/capabilities/`
            // is absent and `gen/schemas/capabilities.json` is `{}`): on macOS
            // only the two `data-tauri-drag-region` commands are granted for the
            // server's exact loopback port (`allow_window_drag_for_port`).
            // Closing the last window quits on every OS, macOS included
            // (deliberate: nothing here prevents the exit).
            let window_config = app
                .config()
                .app
                .windows
                .first()
                .expect("main window config in tauri.conf.json");
            let appearance = initial_appearance();
            let effective_theme = appearance.pinned.unwrap_or_else(system_theme);
            let family = match effective_theme {
                Theme::Dark => appearance.dark_family.as_deref(),
                _ => appearance.light_family.as_deref(),
            };
            // Always pass `background_color` on the builder: in `wry`, `WKWebView`'s
            // opaque `#ffffff` `drawsBackground` is ONLY disabled when
            // `attributes.background_color.is_some()`. Without it, `WKWebView` flashes
            // bright white before `splash/index.html` paints even in OS Dark mode.
            // Also keep the window hidden until the initial page finishes loading so
            // the window never appears blank before WebKit's first paint.
            let mut builder = WebviewWindowBuilder::from_config(app, window_config)?
                .visible(false)
                .background_color(canvas_color_for(effective_theme, family));
            if let Some(pinned) = appearance.pinned {
                builder = builder.theme(Some(pinned));
            }
            #[cfg(target_os = "macos")]
            {
                use tauri::ipc::CapabilityBuilder;
                app.add_capability(
                    CapabilityBuilder::new("window-drag-splash")
                        .window("main")
                        .permission("core:window:allow-start-dragging")
                        .permission("core:window:allow-internal-toggle-maximize"),
                )?;
            }
            let shown_once = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
            let shown_for_load = shown_once.clone();
            let window = builder
                // The first page to load is the splash; a restart returns to it.
                .on_page_load(move |window, payload| {
                    if is_splash(payload.url()) {
                        window.state::<Server>().set_splash(payload.url().clone());
                    }
                    if payload.event() == PageLoadEvent::Finished {
                        sync_macos_window_chrome(&window);
                        if !shown_for_load.swap(true, std::sync::atomic::Ordering::SeqCst) {
                            let _ = window.show();
                            let _ = window.set_focus();
                        }
                    }
                })
                .on_navigation(move |url| {
                    let port = on_navigation.state::<Server>().port();
                    match navigation(url, port) {
                        Navigation::Allow => true,
                        Navigation::OpenExternally => {
                            let _ = on_navigation.opener().open_url(url.as_str(), None::<&str>);
                            false
                        }
                        Navigation::Deny => false,
                    }
                })
                // `target="_blank"` links: the default browser, never a second
                // webview, and nothing the policy denies (a link to the server's
                // own page opens in the browser, as it always has).
                .on_new_window(move |url, _features| {
                    let port = on_new_window.state::<Server>().port();
                    if navigation(&url, port) != Navigation::Deny {
                        let _ = on_new_window.opener().open_url(url.as_str(), None::<&str>);
                    }
                    NewWindowResponse::Deny
                })
                .build()?;

            #[cfg(target_os = "macos")]
            {
                install_macos_traffic_light_observers(&window);
                let win_for_events = window.clone();
                window.on_window_event(move |event| {
                    if matches!(
                        event,
                        WindowEvent::Resized(_)
                            | WindowEvent::Focused(_)
                            | WindowEvent::ThemeChanged(_)
                    ) {
                        sync_macos_window_chrome(&win_for_events);
                    }
                });
            }
            #[cfg(not(target_os = "macos"))]
            let _ = window;

            // Safety fallback: if a webview backend ever drops the splash `PageLoadEvent::Finished`,
            // still reveal the window promptly rather than leaving it hidden.
            let win_fallback = app.get_webview_window("main");
            std::thread::spawn(move || {
                std::thread::sleep(std::time::Duration::from_millis(350));
                if !shown_once.swap(true, std::sync::atomic::Ordering::SeqCst) {
                    if let Some(window) = win_fallback {
                        let _ = window.show();
                    }
                }
            });

            menu::install(&handle)?;
            sidecar::start(&handle);
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("purr could not build its window");

    app.run(|app, event| {
        if let RunEvent::Exit = event {
            sidecar::stop(&app.state::<Server>());
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    use Navigation::{Allow, Deny, OpenExternally};

    fn nav(url: &str, port: u16) -> Navigation {
        navigation(&Url::parse(url).unwrap(), port)
    }

    #[test]
    fn the_log_line_keeps_the_plugins_layout() {
        assert_eq!(
            log_line("[2026-10-14][12:00:00]", log::Level::Info, "purr", "hello"),
            "[2026-10-14][12:00:00][INFO][purr] hello"
        );
    }

    #[test]
    fn the_log_line_redacts_registered_secrets() {
        redact::register("gho_log_line_test_secret");
        assert_eq!(
            log_line(
                "",
                log::Level::Warn,
                "purr",
                "Bearer gho_log_line_test_secret"
            ),
            "[WARN][purr] Bearer [redacted]"
        );
    }

    /// Writes into a buffer the test can read back.
    #[derive(Clone, Default)]
    struct Sink(std::sync::Arc<std::sync::Mutex<Vec<u8>>>);

    impl std::io::Write for Sink {
        fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
            self.0.lock().unwrap().extend_from_slice(buf);
            Ok(buf.len())
        }
        fn flush(&mut self) -> std::io::Result<()> {
            Ok(())
        }
    }

    #[test]
    fn the_formatter_the_log_plugin_uses_redacts_registered_secrets() {
        redact::register("gho_formatter_test_secret");
        let sink = Sink::default();
        let (_, logger) = fern::Dispatch::new()
            .format(format_record)
            .chain(Box::new(sink.clone()) as Box<dyn std::io::Write + Send>)
            .into_log();
        logger.log(
            &log::Record::builder()
                .level(log::Level::Info)
                .target("purr")
                .args(format_args!(
                    "Authorization: Bearer gho_formatter_test_secret"
                ))
                .build(),
        );
        let written = String::from_utf8(sink.0.lock().unwrap().clone()).unwrap();
        assert!(
            written.ends_with("[INFO][purr] Authorization: Bearer [redacted]\n"),
            "{written}"
        );
        assert!(!written.contains("gho_formatter_test_secret"));
    }

    #[test]
    fn a_panic_is_logged_with_its_message_and_location() {
        let sink = Sink::default();
        let (level, logger) = fern::Dispatch::new()
            .format(format_record)
            .chain(Box::new(sink.clone()) as Box<dyn std::io::Write + Send>)
            .into_log();
        log::set_max_level(level);
        log::set_boxed_logger(logger).expect("the only test that installs a logger");
        log_panics();
        let caught = std::thread::Builder::new()
            .name("panicking-worker".into())
            .spawn(|| panic!("worker gave up"))
            .unwrap()
            .join();
        let _ = std::panic::take_hook();
        assert!(caught.is_err());
        let written = String::from_utf8(sink.0.lock().unwrap().clone()).unwrap();
        assert!(
            written.contains("[ERROR][purr] panic on thread 'panicking-worker'"),
            "{written}"
        );
        assert!(written.contains("worker gave up"), "{written}");
        assert!(written.contains("src/main.rs:"), "{written}");
    }

    #[test]
    fn the_splash_page_and_a_blank_page_stay() {
        for port in [0, 4321] {
            assert_eq!(nav("http://tauri.localhost/index.html", port), Allow);
            assert_eq!(nav("tauri://localhost/index.html", port), Allow);
            assert_eq!(nav("about:blank", port), Allow);
        }
    }

    #[test]
    fn only_the_splash_page_is_the_splash() {
        assert!(is_splash(
            &Url::parse("tauri://localhost/index.html").unwrap()
        ));
        assert!(is_splash(&Url::parse("http://tauri.localhost/").unwrap()));
        assert!(!is_splash(&Url::parse("http://127.0.0.1:4321/").unwrap()));
        assert!(!is_splash(&Url::parse("about:blank").unwrap()));
    }

    #[test]
    fn the_servers_own_origin_stays() {
        assert_eq!(nav("http://127.0.0.1:4321/pull/1", 4321), Allow);
        assert_eq!(nav("http://127.0.0.1:4321/", 4321), Allow);
    }

    #[test]
    fn other_loopback_origins_go_to_the_browser_while_a_server_runs() {
        assert_eq!(nav("http://127.0.0.1:9999/", 4321), OpenExternally);
        assert_eq!(nav("http://localhost:4321/", 4321), OpenExternally);
        assert_eq!(nav("https://127.0.0.1:4321/", 4321), OpenExternally);
    }

    #[test]
    fn during_a_restart_no_loopback_navigation_loads_or_leaks() {
        for url in [
            "http://127.0.0.1:4321/",
            "http://127.0.0.1:9999/x",
            "http://localhost:4321/",
            "http://[::1]:4321/",
            "http://127.0.0.1:0/",
            "http://127.0.0.2:4321/",
            "http://LOCALHOST:4321/",
            "http://[::ffff:127.0.0.1]:4321/",
        ] {
            assert_eq!(nav(url, 0), Deny, "{url}");
        }
        // Other web pages still open in the browser.
        assert_eq!(nav("https://github.com/faux-org/demo", 0), OpenExternally);
    }

    #[test]
    fn web_and_mail_links_go_to_the_os() {
        assert_eq!(nav("https://github.com/faux-org/demo", 4321), OpenExternally);
        assert_eq!(nav("http://example.com/", 4321), OpenExternally);
        assert_eq!(nav("mailto:someone@example.com", 4321), OpenExternally);
    }

    #[test]
    fn everything_else_is_denied() {
        for url in [
            "file:///etc/passwd",
            "javascript:alert(1)",
            "data:text/html,hi",
            "blob:http://127.0.0.1:4321/abc",
            "ftp://example.com/",
            "tauri://evil/",
            "ipc://localhost/cmd",
            "about:srcdoc",
        ] {
            assert_eq!(nav(url, 4321), Deny, "{url}");
        }
    }

    #[test]
    fn window_drag_capability_is_scoped_to_the_exact_server_port_and_two_commands() {
        use tauri::ipc::RuntimeCapability;
        use tauri::utils::acl::{capability::CapabilityFile, RemoteUrlPattern};

        let CapabilityFile::Capability(cap) = window_drag_capability(4321).build() else {
            panic!("expected single capability");
        };
        assert!(!cap.local);
        assert_eq!(cap.windows, ["main"]);
        let urls = &cap.remote.expect("remote scope").urls;
        assert_eq!(urls, &["http://127.0.0.1:4321/*"]);

        let pattern: RemoteUrlPattern = urls[0].parse().expect("valid URLPattern");
        assert!(pattern.test(&Url::parse("http://127.0.0.1:4321/").unwrap()));
        assert!(pattern.test(&Url::parse("http://127.0.0.1:4321/pull/7?x=1").unwrap()));
        assert!(!pattern.test(&Url::parse("http://127.0.0.1:9999/").unwrap()));
        assert!(!pattern.test(&Url::parse("http://localhost:4321/").unwrap()));
        assert!(!pattern.test(&Url::parse("https://127.0.0.1:4321/").unwrap()));
    }

    #[test]
    fn state_dir_matches_host_storage_precedence() {
        use std::path::PathBuf;

        assert_eq!(
            state_dir_from(
                |k| (k == "PURR_STATE_DIR").then(|| "/custom/state".into()),
                Some(PathBuf::from("/home/cat"))
            ),
            Some(PathBuf::from("/custom/state"))
        );
        assert_eq!(
            state_dir_from(
                |k| match k {
                    "PURR_STATE_DIR" => Some("undefined".into()),
                    "XDG_STATE_HOME" => Some("/xdg/state".into()),
                    _ => None,
                },
                Some(PathBuf::from("/home/cat"))
            ),
            Some(PathBuf::from("/xdg/state/purr"))
        );
        assert_eq!(
            state_dir_from(|_| None, Some(PathBuf::from("/home/cat"))),
            Some(PathBuf::from("/home/cat/.local/state/purr"))
        );
        assert_eq!(state_dir_from(|_| None, None), None);
    }

    #[test]
    fn parse_initial_appearance_reads_pinned_theme_and_family_ids() {
        assert_eq!(
            parse_initial_appearance(
                r#"{"global":{"theme":"dark","darkTheme":"nord","lightTheme":"paper"}}"#
            ),
            InitialAppearance {
                pinned: Some(Theme::Dark),
                light_family: Some("paper".into()),
                dark_family: Some("nord".into()),
            }
        );
        assert_eq!(
            parse_initial_appearance(r#"{"global":{"theme":"light"}}"#),
            InitialAppearance {
                pinned: Some(Theme::Light),
                light_family: None,
                dark_family: None,
            }
        );
        assert_eq!(
            parse_initial_appearance(r#"{"global":{"theme":"system","darkTheme":"mocha"}}"#),
            InitialAppearance {
                pinned: None,
                light_family: None,
                dark_family: Some("mocha".into()),
            }
        );
        assert_eq!(
            parse_initial_appearance(r#"{"global":{}}"#),
            InitialAppearance::default()
        );
        assert_eq!(
            parse_initial_appearance("not json"),
            InitialAppearance::default()
        );
    }

    #[test]
    fn canvas_color_for_matches_default_and_family_canvases() {
        assert_eq!(canvas_color_for(Theme::Dark, None), Color(19, 23, 32, 255));
        assert_eq!(
            canvas_color_for(Theme::Dark, Some("nord")),
            Color(46, 52, 64, 255)
        );
        assert_eq!(
            canvas_color_for(Theme::Light, None),
            Color(251, 252, 254, 255)
        );
        assert_eq!(
            canvas_color_for(Theme::Light, Some("paper")),
            Color(255, 252, 240, 255)
        );
    }

    #[test]
    fn release_and_dist_profiles_allow_unwinding_for_objc_exception_catch() {
        let mut current = None;
        for raw_line in include_str!("../Cargo.toml").lines() {
            let line = raw_line.split('#').next().unwrap_or("").trim();
            if line.starts_with('[') && line.ends_with(']') {
                current = Some(line);
                continue;
            }
            if matches!(current, Some("[profile.release]" | "[profile.dist]")) {
                if let Some((key, value)) = line.split_once('=') {
                    if key.trim() == "panic" {
                        assert_ne!(
                            value.trim().trim_matches('"'),
                            "abort",
                            "{} must not set panic = \"abort\": wry's WKURLSchemeTask \
                             responder catches NSExceptions via objc2::exception::catch across \
                             extern \"C-unwind\", which aborts in panic_cannot_unwind under panic=abort",
                            current.unwrap()
                        );
                    }
                }
            }
        }
    }
}
