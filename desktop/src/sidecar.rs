// The server sidecar's lifecycle: spawn, watch, restart, stop.
//
// The server is the official Bun binary (`externalBin`, placed next to this
// executable) running the bundled `server/desktopMain.mjs` resource. Named
// `purr-helper`, the usual "<app> Helper" name for an app's background
// process, because macOS shows it by that name (in the keychain's access
// prompt, for one). Not `bun`: on Linux the .deb installs it as
// `/usr/bin/<name>`, where `bun` would clash with a system-wide Bun. It talks
// to this process over its stdio, one `purr-desktop {json}` line per message
// on stdout; every other stdout line, and all of stderr, is the server's own
// log and goes to the log file. Its stdin is a pipe nobody writes to: when
// this process exits, however it exits, the OS closes the pipe and the server
// shuts down on the EOF, so it is never orphaned. On Windows a Job Object
// backs that up: the OS kills the server, and the git processes it spawned, if
// this process dies without the EOF reaching it in time.
//
// A server that exits on its own mid-session is reaped and reported in a dialog
// that offers to start it again in the same window, or to quit.
//
// `std::process` rather than tauri-plugin-shell's `Command::sidecar`: the
// plugin's `kill()` sends SIGKILL, and the server needs SIGTERM and its grace
// period to stop its background `git fetch` children before it exits.

use std::collections::VecDeque;
use std::ffi::OsString;
use std::io::{BufRead, BufReader, Read};
use std::path::Path;
use std::process::{Child, ChildStderr, ChildStdout, Command, Stdio};
use std::sync::atomic::{AtomicBool, AtomicU16, Ordering};
use std::sync::{Mutex, OnceLock};
use std::thread;
use std::time::{Duration, Instant};

use serde::Deserialize;
use tauri::{AppHandle, Manager, Theme, Url};
use tauri_plugin_dialog::{DialogExt, MessageDialogButtons, MessageDialogKind};

/// The prefix of a message line; matches `DESKTOP_MESSAGE_PREFIX` in `src/desktopEnv.ts`.
const MESSAGE_PREFIX: &str = "purr-desktop ";

/// The server's own grace period is 2 s; this leaves it room to use all of it.
const STOP_TIMEOUT: Duration = Duration::from_secs(4);

/// How many of the server's last stderr lines are kept to explain a crash.
const STDERR_TAIL_LINES: usize = 20;

/// The most bytes of the server's stderr kept to explain a crash; older lines go first.
const STDERR_TAIL_BYTES: usize = 64 * 1024;

/// The longest line read from the server; the rest of a longer one is dropped.
const MAX_LINE_BYTES: usize = 1024 * 1024;

/// Environment variables that make Bun load code or configuration the bundle
/// did not ship. `BUN_OPTIONS` is parsed like extra command-line arguments, so
/// `--preload=x` in it bypasses `--no-env-file` and `--config=`;
/// `BUN_INSPECT_PRELOAD` runs a script before the entry point; `BUN_INSPECT` and
/// `BUN_INSPECT_CONNECT_TO` open or join a debugger session.
const REMOVED_ENV: [&str; 4] = [
    "BUN_OPTIONS",
    "BUN_INSPECT_PRELOAD",
    "BUN_INSPECT",
    "BUN_INSPECT_CONNECT_TO",
];

/// How long, after the server's stdout closes, to wait for its stderr to drain.
const STDERR_DRAIN_TIMEOUT: Duration = Duration::from_secs(1);

/// How long, after the server's stdout closes, to wait for it to exit before killing it.
const REAP_TIMEOUT: Duration = Duration::from_secs(2);

#[derive(Clone, Copy, Debug, Deserialize, PartialEq)]
#[serde(rename_all = "lowercase")]
enum ThemePref {
    Light,
    Dark,
    System,
}

impl ThemePref {
    fn window_theme(self) -> Option<Theme> {
        match self {
            Self::Light => Some(Theme::Light),
            Self::Dark => Some(Theme::Dark),
            Self::System => None,
        }
    }
}

#[derive(Debug, Deserialize, PartialEq)]
#[serde(tag = "kind", rename_all = "lowercase")]
enum ServerMessage {
    /// Listening on `127.0.0.1:<port>`.
    Ready { port: u16 },
    /// Could not start; `message` is the dialog text. The server exits 1 next.
    Fatal { message: String },
    /// Where the server found `gh`, sent once after `ready`: the absolute path,
    /// and the PATH it runs with where that differs from the app's own (a
    /// Finder launch has a bare one). The updater runs `gh auth token` itself;
    /// the shell never looks for `gh`, and never sends a token to the server.
    Gh {
        path: String,
        #[serde(default, rename = "envPath")]
        env_path: Option<String>,
    },
    /// The user's theme choice (`light`, `dark`, or `system`), sent on start
    /// when pinned and whenever `PUT /api/ui-state/global` updates `theme`.
    Theme { theme: ThemePref },
}

/// The `gh` the server resolved; see `ServerMessage::Gh`.
#[derive(Clone, Debug, PartialEq)]
pub struct GhCommand {
    pub path: String,
    pub env_path: Option<String>,
}

/// One line of the server's stdout.
#[derive(Debug, PartialEq)]
enum StdoutLine<'a> {
    Message(ServerMessage),
    /// Anything without the message prefix: the server's own log.
    Log(&'a str),
    /// A prefixed line that is not a known message; `json` is what followed the prefix.
    Unreadable {
        error: String,
        json: &'a str,
    },
}

fn classify_stdout_line(line: &str) -> StdoutLine<'_> {
    let Some(json) = line.strip_prefix(MESSAGE_PREFIX) else {
        return StdoutLine::Log(line);
    };
    match serde_json::from_str(json) {
        Ok(message) => StdoutLine::Message(message),
        Err(err) => StdoutLine::Unreadable {
            error: err.to_string(),
            json,
        },
    }
}

/// The last lines pushed, oldest first: at most `capacity` lines and
/// `max_bytes` bytes in all (a single longer line is cut to fit).
struct LineTail {
    lines: VecDeque<String>,
    capacity: usize,
    bytes: usize,
    max_bytes: usize,
}

impl LineTail {
    fn new(capacity: usize, max_bytes: usize) -> Self {
        Self {
            lines: VecDeque::with_capacity(capacity),
            capacity,
            bytes: 0,
            max_bytes,
        }
    }

    fn push(&mut self, mut line: String) {
        if self.capacity == 0 {
            return;
        }
        if line.len() > self.max_bytes {
            let mut end = self.max_bytes;
            while !line.is_char_boundary(end) {
                end -= 1;
            }
            line.truncate(end);
        }
        self.bytes += line.len();
        self.lines.push_back(line);
        while self.lines.len() > self.capacity || self.bytes > self.max_bytes {
            let Some(oldest) = self.lines.pop_front() else {
                break;
            };
            self.bytes -= oldest.len();
        }
    }

    fn lines(&self) -> Vec<String> {
        self.lines.iter().cloned().collect()
    }

    fn clear(&mut self) {
        self.lines.clear();
        self.bytes = 0;
    }
}

pub struct Server {
    child: Mutex<Option<Child>>,
    /// Held, never written: dropping it is the EOF that stops the server.
    stdin: Mutex<Option<std::process::ChildStdin>>,
    /// 0 until the server reports ready.
    port: AtomicU16,
    /// Set once the app is quitting, so the server's exit is not reported as a crash.
    stopping: AtomicBool,
    stderr_tail: Mutex<LineTail>,
    /// The window's first page, which a restart shows again until the new server is ready.
    splash: OnceLock<Url>,
    /// The server's `gh`, once it has said where it is; kept across restarts.
    gh: Mutex<Option<GhCommand>>,
}

impl Default for Server {
    fn default() -> Self {
        Self {
            child: Mutex::default(),
            stdin: Mutex::default(),
            port: AtomicU16::new(0),
            stopping: AtomicBool::new(false),
            stderr_tail: Mutex::new(LineTail::new(STDERR_TAIL_LINES, STDERR_TAIL_BYTES)),
            splash: OnceLock::new(),
            gh: Mutex::new(None),
        }
    }
}

impl Server {
    /// The server's port, or 0 before it reports ready.
    pub fn port(&self) -> u16 {
        self.port.load(Ordering::SeqCst)
    }

    /// The `gh` the server reported, if it has.
    pub fn gh(&self) -> Option<GhCommand> {
        self.gh.lock().unwrap().clone()
    }

    /// Remembers the window's splash page; only the first call counts.
    pub fn set_splash(&self, url: Url) {
        let _ = self.splash.set(url);
    }

    /// The server's last stderr lines, oldest first.
    fn stderr_tail(&self) -> Vec<String> {
        self.stderr_tail.lock().unwrap().lines()
    }
}

/// Starts the server and the threads that read its output. A server that cannot
/// start is reported in a dialog, after which the app quits.
pub fn start(app: &AppHandle) {
    match spawn(app) {
        Ok(mut child) => {
            #[cfg(windows)]
            crate::windows_job::assign(&child);
            let stdout = child.stdout.take().expect("piped stdout");
            let stderr = child.stderr.take().expect("piped stderr");
            let server = app.state::<Server>();
            *server.stdin.lock().unwrap() = child.stdin.take();
            *server.child.lock().unwrap() = Some(child);
            log::info!("server started");
            let handle = app.clone();
            thread::spawn(move || {
                let stderr = thread::spawn({
                    let handle = handle.clone();
                    move || log_stderr(&handle, stderr)
                });
                watch(&handle, stdout, &stderr);
            });
        }
        Err(err) => {
            log::error!("server could not start: {err}");
            let message = format!("purr could not start its server:\n\n{err}");
            let handle = app.clone();
            thread::spawn(move || fail(&handle, &message));
        }
    }
}

fn spawn(app: &AppHandle) -> Result<Child, String> {
    let exe = std::env::current_exe().map_err(|err| err.to_string())?;
    let runtime = exe
        .parent()
        .ok_or("the app's executable has no directory")?
        .join(if cfg!(windows) {
            "purr-helper.exe"
        } else {
            "purr-helper"
        });
    let server_dir = app
        .path()
        .resource_dir()
        .map_err(|err| err.to_string())?
        .join("server");
    let mut command = server_command(&runtime, &server_dir);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        // CREATE_NO_WINDOW: a release build has no console, so a console child would open one.
        command.creation_flags(0x0800_0000);
    }
    command
        .spawn()
        .map_err(|err| format!("{}: {err}", runtime.display()))
}

/// The server's command line and environment. Bun reads `./bunfig.toml` (its
/// `preload` scripts included) and `./.env` from the current directory, and a
/// terminal launch can sit in any repo. So: no .env, the bundle's own empty
/// bunfig, the bundle's directory as the cwd (never the launch directory), and
/// none of the environment variables that inject code or configuration.
fn server_command(runtime: &Path, server_dir: &Path) -> Command {
    // `--config=<path>` needs the `=`: `--config <path>` is silently ignored by
    // Bun (it then loads the cwd's bunfig.toml as if no config were given).
    let mut config = OsString::from("--config=");
    config.push(server_dir.join("bunfig.toml"));
    let mut command = Command::new(runtime);
    command
        .current_dir(server_dir)
        .arg("--no-env-file")
        .arg(config)
        .arg("--use-system-ca")
        .arg(server_dir.join("desktopMain.mjs"))
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    for name in REMOVED_ENV {
        command.env_remove(name);
    }
    command
}

/// Shows `message` in a native dialog, then quits. Blocks: never call it on the main thread.
fn fail(app: &AppHandle, message: &str) {
    app.dialog()
        .message(message)
        .title("purr")
        .kind(MessageDialogKind::Error)
        .blocking_show();
    app.exit(1);
}

/// Lines of `reader`, lossily decoded and without their terminator, until it
/// closes. A line that is not UTF-8 must not end the reading: a server whose
/// pipe nobody drains blocks on its next write.
fn lossy_lines(reader: impl Read) -> impl Iterator<Item = String> {
    capped_lines(reader, MAX_LINE_BYTES)
}

/// `lossy_lines` keeping at most `max` bytes of each line: the rest of a longer
/// line is read and dropped, so the next line starts where it should.
fn capped_lines(reader: impl Read, max: usize) -> impl Iterator<Item = String> {
    let mut reader = BufReader::new(reader);
    std::iter::from_fn(move || {
        let mut line = Vec::new();
        let mut read_any = false;
        loop {
            // A read cut short by a signal is retried, as `read_until` does:
            // ending here would read as the server having stopped.
            let chunk = match reader.fill_buf() {
                Ok(chunk) => chunk,
                Err(e) if e.kind() == std::io::ErrorKind::Interrupted => continue,
                Err(_) => return None,
            };
            if chunk.is_empty() {
                break;
            }
            read_any = true;
            let end = chunk.iter().position(|&b| b == b'\n');
            let upto = end.unwrap_or(chunk.len());
            let room = max.saturating_sub(line.len());
            line.extend_from_slice(&chunk[..upto.min(room)]);
            let used = end.map_or(chunk.len(), |at| at + 1);
            reader.consume(used);
            if end.is_some() {
                break;
            }
        }
        if !read_any {
            return None;
        }
        while matches!(line.last(), Some(b'\r')) {
            line.pop();
        }
        Some(String::from_utf8_lossy(&line).into_owned())
    })
}

fn log_stderr(app: &AppHandle, stderr: ChildStderr) {
    for line in lossy_lines(stderr) {
        log::info!(target: "server::stderr", "{line}");
        app.state::<Server>().stderr_tail.lock().unwrap().push(line);
    }
}

fn watch(app: &AppHandle, stdout: ChildStdout, stderr: &thread::JoinHandle<()>) {
    for line in lossy_lines(stdout) {
        match classify_stdout_line(&line) {
            StdoutLine::Log(text) => log::info!(target: "server", "{text}"),
            StdoutLine::Message(ServerMessage::Ready { port }) => {
                log::info!("server ready on port {port}");
                app.state::<Server>().port.store(port, Ordering::SeqCst);
                crate::allow_window_drag_for_port(app, port);
                crate::update::on_server_ready(app);
                let url = Url::parse(&format!("http://127.0.0.1:{port}/")).expect("valid URL");
                if let Some(window) = app.get_webview_window("main") {
                    if let Err(err) = window.navigate(url) {
                        log::error!("window could not open the server: {err}");
                        // On its own thread: `fail` blocks on a dialog, and the
                        // server's stdout must keep draining meanwhile.
                        let handle = app.clone();
                        let message = format!("purr could not open its window:\n\n{err}");
                        thread::spawn(move || fail(&handle, &message));
                    }
                }
            }
            StdoutLine::Message(ServerMessage::Theme { theme }) => {
                if let Some(window) = app.get_webview_window("main") {
                    crate::apply_window_theme(&window, theme.window_theme());
                }
            }
            StdoutLine::Message(ServerMessage::Gh { path, env_path }) => {
                log::info!("server reported gh at {path}");
                *app.state::<Server>().gh.lock().unwrap() = Some(GhCommand { path, env_path });
            }
            StdoutLine::Message(ServerMessage::Fatal { message }) => {
                app.state::<Server>().stopping.store(true, Ordering::SeqCst);
                log::error!("server reported a fatal error: {message}");
                return fail(app, &message);
            }
            StdoutLine::Unreadable { error, json } => {
                log::warn!("unreadable server message ({error}): {json}");
            }
        }
    }
    let server = app.state::<Server>();
    if server.stopping.load(Ordering::SeqCst) {
        return;
    }
    // The tail only holds the server's last words once stderr has drained.
    let deadline = Instant::now() + STDERR_DRAIN_TIMEOUT;
    while !stderr.is_finished() && Instant::now() < deadline {
        thread::sleep(Duration::from_millis(10));
    }
    let status = reap(&server);
    let tail = server.stderr_tail();
    let ready = server.port() != 0;
    // Its stderr lines are in the log already, just above this one.
    log::error!("server stopped unexpectedly ({status})");
    let message = crash_message(ready, &status, &tail);
    if !ready {
        return fail(app, &message);
    }
    let restart = app
        .dialog()
        .message(&message)
        .title("purr")
        .kind(MessageDialogKind::Error)
        .buttons(MessageDialogButtons::OkCancelCustom(
            "Restart".into(),
            "Quit".into(),
        ))
        .blocking_show();
    // A quit during the dialog has already stopped everything: nothing to restart.
    if server.stopping.load(Ordering::SeqCst) {
        return;
    }
    if restart {
        restart_server(app);
    } else {
        server.stopping.store(true, Ordering::SeqCst);
        app.exit(0);
    }
}

/// Starts the server again after `stop` stopped it without the app quitting
/// (an update that could not be installed): the splash page shows until it is ready.
pub fn resume(app: &AppHandle) {
    app.state::<Server>()
        .stopping
        .store(false, Ordering::SeqCst);
    restart_server(app);
}

/// Starts a new server in the same window: the splash page shows until it is ready.
fn restart_server(app: &AppHandle) {
    log::info!("restarting server");
    let server = app.state::<Server>();
    server.port.store(0, Ordering::SeqCst);
    server.stderr_tail.lock().unwrap().clear();
    if let (Some(splash), Some(window)) = (server.splash.get(), app.get_webview_window("main")) {
        if let Err(err) = window.navigate(splash.clone()) {
            log::warn!("window could not return to the splash page: {err}");
        }
    }
    // Restarting the server resets the window's theme override to `None` before
    // the new server sends any pinned `Theme` message.
    if let Some(window) = app.get_webview_window("main") {
        crate::apply_window_theme(&window, None);
    }
    start(app);
}

/// Takes the exited server out of the state and returns how it ended. Stdout
/// closing means it has exited, but a server that closed it and lingers is killed
/// rather than waited on forever.
fn reap(server: &Server) -> String {
    drop(server.stdin.lock().unwrap().take());
    let Some(mut child) = server.child.lock().unwrap().take() else {
        return "an unknown status".into();
    };
    let deadline = Instant::now() + REAP_TIMEOUT;
    loop {
        match child.try_wait() {
            Ok(Some(status)) => return status.to_string(),
            Ok(None) if Instant::now() < deadline => thread::sleep(Duration::from_millis(10)),
            Ok(None) => break,
            Err(err) => return format!("an unknown status ({err})"),
        }
    }
    log::warn!("server closed its output but kept running; killing it");
    let _ = child.kill();
    match child.wait() {
        Ok(status) => status.to_string(),
        Err(err) => format!("an unknown status ({err})"),
    }
}

/// The dialog text for a server that stopped by itself. `status` is how it ended.
fn crash_message(ready: bool, status: &str, tail: &[String]) -> String {
    let when = if ready { "" } else { " while starting" };
    let mut message =
        format!("purr's server stopped unexpectedly{when}.\n\nIt ended with {status}.");
    if !tail.is_empty() {
        message.push_str("\n\nIts last output:\n");
        message.push_str(&tail.join("\n"));
    }
    message
}

/// EOF on stdin plus SIGTERM, then the grace period, then SIGKILL. The EOF is
/// the request Windows understands (it has no SIGTERM); both run the server's
/// one idempotent shutdown.
pub fn stop(server: &Server) {
    server.stopping.store(true, Ordering::SeqCst);
    drop(server.stdin.lock().unwrap().take());
    let Some(mut child) = server.child.lock().unwrap().take() else {
        return;
    };
    log::info!("stopping server");
    #[cfg(unix)]
    unsafe {
        libc::kill(child.id() as libc::pid_t, libc::SIGTERM);
    }
    let deadline = Instant::now() + STOP_TIMEOUT;
    while Instant::now() < deadline {
        match child.try_wait() {
            Ok(None) => thread::sleep(Duration::from_millis(25)),
            _ => return,
        }
    }
    log::warn!("server ignored the stop request; killing it");
    let _ = child.kill();
    let _ = child.wait();
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::ffi::OsStr;

    #[test]
    fn tail_keeps_only_the_last_lines() {
        let mut tail = LineTail::new(3, 1024);
        assert!(tail.lines().is_empty());
        for n in 1..=5 {
            tail.push(format!("line {n}"));
        }
        assert_eq!(tail.lines(), ["line 3", "line 4", "line 5"]);
    }

    #[test]
    fn tail_below_capacity_keeps_everything_in_order() {
        let mut tail = LineTail::new(3, 1024);
        tail.push("a".into());
        tail.push("b".into());
        assert_eq!(tail.lines(), ["a", "b"]);
    }

    #[test]
    fn tail_of_capacity_zero_keeps_nothing() {
        let mut tail = LineTail::new(0, 1024);
        tail.push("a".into());
        assert!(tail.lines().is_empty());
    }

    #[test]
    fn tail_never_exceeds_its_byte_cap() {
        let mut tail = LineTail::new(100, 10);
        for line in [
            "aaaa",
            "bbbb",
            "cccc",
            "dd",
            &"x".repeat(50),
            "é".repeat(8).as_str(),
        ] {
            tail.push(line.to_string());
            assert!(tail.lines().iter().map(String::len).sum::<usize>() <= 10);
        }
        assert_eq!(
            tail.lines(),
            ["ééééé"],
            "an over-long line is cut on a char boundary"
        );
        tail.push("ab".into());
        tail.push("cd".into());
        assert_eq!(tail.lines(), ["ab", "cd"]);
        tail.push("ef".into());
        assert_eq!(tail.lines(), ["ab", "cd", "ef"]);
        tail.clear();
        tail.push("12345678".into());
        tail.push("9".into());
        assert_eq!(tail.lines(), ["12345678", "9"]);
    }

    /// Hands out `chunks` one read at a time, failing each read before them
    /// with `Interrupted` once, as a pipe read cut short by a signal does.
    struct Interrupting {
        chunks: VecDeque<&'static [u8]>,
        interrupt: bool,
    }

    impl Read for Interrupting {
        fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
            self.interrupt = !self.interrupt;
            if self.interrupt {
                return Err(std::io::ErrorKind::Interrupted.into());
            }
            let Some(chunk) = self.chunks.pop_front() else {
                return Ok(0);
            };
            buf[..chunk.len()].copy_from_slice(chunk);
            Ok(chunk.len())
        }
    }

    #[test]
    fn an_interrupted_read_does_not_end_the_lines() {
        let reader = Interrupting {
            chunks: VecDeque::from([&b"ready\nmo"[..], &b"re\n"[..]]),
            interrupt: false,
        };
        assert_eq!(
            capped_lines(reader, 64).collect::<Vec<_>>(),
            ["ready", "more"]
        );
    }

    #[test]
    fn crash_message_names_the_status_and_the_last_output() {
        let tail = ["boom".to_string(), "at x".to_string()];
        assert_eq!(
            crash_message(true, "exit status: 1", &tail),
            "purr's server stopped unexpectedly.\n\nIt ended with exit status: 1.\n\nIts last output:\nboom\nat x"
        );
    }

    #[test]
    fn crash_message_without_output_has_no_output_section() {
        assert_eq!(
            crash_message(false, "signal: 9 (SIGKILL)", &[]),
            "purr's server stopped unexpectedly while starting.\n\nIt ended with signal: 9 (SIGKILL)."
        );
    }

    #[test]
    fn a_line_without_the_prefix_is_log_output() {
        assert_eq!(
            classify_stdout_line("listening soon"),
            StdoutLine::Log("listening soon")
        );
        // The prefix must be the whole word: no JSON is looked for in other lines.
        assert_eq!(
            classify_stdout_line("purr-desktopX {\"kind\":\"ready\",\"port\":1}"),
            StdoutLine::Log("purr-desktopX {\"kind\":\"ready\",\"port\":1}")
        );
    }

    #[test]
    fn a_prefixed_line_is_a_message() {
        assert_eq!(
            classify_stdout_line("purr-desktop {\"kind\":\"ready\",\"port\":4321}"),
            StdoutLine::Message(ServerMessage::Ready { port: 4321 })
        );
        assert_eq!(
            classify_stdout_line(
                "purr-desktop {\"kind\":\"fatal\",\"message\":\"could not bind port\"}"
            ),
            StdoutLine::Message(ServerMessage::Fatal {
                message: "could not bind port".into()
            })
        );
    }

    #[test]
    fn the_gh_message_carries_the_path_and_optionally_the_env_path() {
        assert_eq!(
            classify_stdout_line(
                r#"purr-desktop {"kind":"gh","path":"/opt/homebrew/bin/gh","envPath":"/opt/homebrew/bin:/usr/bin"}"#
            ),
            StdoutLine::Message(ServerMessage::Gh {
                path: "/opt/homebrew/bin/gh".into(),
                env_path: Some("/opt/homebrew/bin:/usr/bin".into())
            })
        );
        assert_eq!(
            classify_stdout_line(r#"purr-desktop {"kind":"gh","path":"C:\\gh.exe"}"#),
            StdoutLine::Message(ServerMessage::Gh {
                path: "C:\\gh.exe".into(),
                env_path: None
            })
        );
    }

    #[test]
    fn a_gh_message_without_a_path_is_unreadable() {
        assert!(matches!(
            classify_stdout_line(r#"purr-desktop {"kind":"gh"}"#),
            StdoutLine::Unreadable { .. }
        ));
    }

    #[test]
    fn the_theme_message_maps_light_dark_and_system_to_the_window_theme() {
        assert_eq!(
            classify_stdout_line(r#"purr-desktop {"kind":"theme","theme":"light"}"#),
            StdoutLine::Message(ServerMessage::Theme {
                theme: ThemePref::Light
            })
        );
        assert_eq!(
            classify_stdout_line(r#"purr-desktop {"kind":"theme","theme":"dark"}"#),
            StdoutLine::Message(ServerMessage::Theme {
                theme: ThemePref::Dark
            })
        );
        assert_eq!(
            classify_stdout_line(r#"purr-desktop {"kind":"theme","theme":"system"}"#),
            StdoutLine::Message(ServerMessage::Theme {
                theme: ThemePref::System
            })
        );
        assert_eq!(ThemePref::Light.window_theme(), Some(Theme::Light));
        assert_eq!(ThemePref::Dark.window_theme(), Some(Theme::Dark));
        assert_eq!(ThemePref::System.window_theme(), None);
        assert!(matches!(
            classify_stdout_line(r#"purr-desktop {"kind":"theme","theme":"neon"}"#),
            StdoutLine::Unreadable { .. }
        ));
    }

    #[test]
    fn a_prefixed_line_that_is_not_a_message_is_unreadable() {
        for json in ["{\"kind\":\"other\"}", "not json", "{\"kind\":\"ready\"}"] {
            let line = format!("{MESSAGE_PREFIX}{json}");
            assert!(
                matches!(
                    classify_stdout_line(&line),
                    StdoutLine::Unreadable { json: found, .. } if found == json
                ),
                "{json}"
            );
        }
    }

    #[test]
    fn lines_survive_invalid_utf8_and_crlf() {
        let bytes: &[u8] = b"one\r\ntwo \xff\xfe\n\nlast without newline";
        let lines: Vec<String> = lossy_lines(bytes).collect();
        assert_eq!(
            lines,
            ["one", "two \u{fffd}\u{fffd}", "", "last without newline"]
        );
    }

    #[test]
    fn an_over_long_line_is_truncated_and_the_next_one_is_intact() {
        let mut bytes = vec![b'a'; 100];
        bytes.extend_from_slice(b"\nnext\n");
        bytes.extend_from_slice(&[b'z'; 40]);
        let lines: Vec<String> = capped_lines(&bytes[..], 10).collect();
        assert_eq!(lines, ["aaaaaaaaaa", "next", "zzzzzzzzzz"]);
    }

    #[test]
    fn a_line_longer_than_the_buffer_and_the_cap_is_still_one_line() {
        // Longer than BufReader's 8 KiB buffer, so the discard spans fills.
        let mut bytes = vec![b'a'; 50_000];
        bytes.extend_from_slice(b"\nok");
        let lines: Vec<String> = capped_lines(&bytes[..], 1000).collect();
        assert_eq!(lines.len(), 2);
        assert_eq!(lines[0].len(), 1000);
        assert_eq!(lines[1], "ok");
    }

    #[test]
    fn the_server_is_spawned_without_the_environment_that_injects_code() {
        let command = server_command(Path::new("/app/purr-helper"), Path::new("/app/server"));
        let envs: Vec<_> = command.get_envs().collect();
        for name in [
            "BUN_OPTIONS",
            "BUN_INSPECT_PRELOAD",
            "BUN_INSPECT",
            "BUN_INSPECT_CONNECT_TO",
        ] {
            assert!(
                envs.contains(&(OsStr::new(name), None)),
                "{name} must be removed"
            );
        }
        let args: Vec<_> = command.get_args().collect();
        assert_eq!(
            args,
            [
                "--no-env-file",
                "--config=/app/server/bunfig.toml",
                "--use-system-ca",
                "/app/server/desktopMain.mjs"
            ]
        );
        assert_eq!(command.get_current_dir(), Some(Path::new("/app/server")));
    }

    #[test]
    fn the_server_command_includes_use_system_ca_before_script() {
        let command = server_command(Path::new("/app/purr-helper"), Path::new("/app/server"));
        let args: Vec<_> = command.get_args().map(|a| a.to_str().unwrap()).collect();
        let ca_pos = args.iter().position(|&a| a == "--use-system-ca");
        let script_pos = args
            .iter()
            .position(|&a| a == "/app/server/desktopMain.mjs");
        assert!(ca_pos.is_some(), "--use-system-ca must be in argv");
        assert!(script_pos.is_some(), "desktopMain.mjs must be in argv");
        assert_eq!(
            ca_pos.unwrap() + 1,
            script_pos.unwrap(),
            "--use-system-ca must be immediately before desktopMain.mjs"
        );
    }
}
