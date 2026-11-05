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

use tauri::webview::NewWindowResponse;
use tauri::{Manager, RunEvent, Url, WebviewUrl, WebviewWindowBuilder};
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

/// Writes every panic to the log before the process goes down. Release
/// builds abort on panic and are stripped, and an app opened from Finder has
/// no stderr anyone sees, so without this a crash report names no cause.
/// The message and its source location (which crate, which line) are enough
/// to find it; the default hook still runs for a terminal launch.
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
            // below, and the app defines no capabilities (there is no
            // `desktop/capabilities/` and `gen/schemas/capabilities.json` is
            // `{}`), so no page can call into Tauri's IPC.
            // Closing the last window quits on every OS, macOS included
            // (deliberate: nothing here prevents the exit).
            WebviewWindowBuilder::new(app, "main", WebviewUrl::App("index.html".into()))
                .title("purr")
                // The first launch's size; after that the saved state wins.
                .inner_size(1440.0, 900.0)
                // The first page to load is the splash; a restart returns to it.
                .on_page_load(move |window, payload| {
                    if is_splash(payload.url()) {
                        window.state::<Server>().set_splash(payload.url().clone());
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
}
