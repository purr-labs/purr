// The self-updater. A background check ~10 s after the server first reports
// ready and then once a day, plus Help -> "Check for Updates...", both through
// `check_now`. An update is found, downloaded (signature verified against
// `plugins.updater.pubkey` in tauri.conf.json), installed and the app restarted
// by tauri-plugin-updater; this file decides where it looks, who it asks, and
// when the server stops.
//
// Where it looks. purr's releases live on GitHub, in a repository that may be
// private, so nothing is fetched from a fixed public URL. At each check the
// latest release is read from the GitHub API, its `latest.json` asset is found,
// and that asset's API URL (`{api}/releases/assets/<id>`) is the updater's
// endpoint; the manifest's own platform URLs must be API asset URLs too (the
// release workflow writes them so, and the shell refuses any download URL
// outside the release's asset API), and every request carries
// `Accept: application/octet-stream`, which the API answers with a redirect to
// the storage host. The token is the user's own, read from `gh auth token` at
// each check with the `gh` that the server resolved and reported (the one
// place `gh` is looked for is `src/desktopMain.ts`). It goes only to GitHub's
// API: reqwest strips `Authorization` when a redirect changes host, port or
// scheme, so it never reaches the storage host. It is not sent to the server,
// not logged (`redact.rs` removes it from every line), not shown. With no
// token, or with `gh` unable to give one, requests go out unauthenticated,
// which is all a public repository needs.
//
// Restarting. The download comes first, with the server still running and the
// window still usable (its title shows the progress). Only a verified download
// proceeds: the server is stopped the way a quit stops it (`sidecar::stop`:
// stdin EOF, SIGTERM, wait, which runs its `stopBackground` and closes its
// listener), then the package is installed, then the app restarts. Never is a
// package installed under a running server. If the install fails the server is
// started again and the window returns to it. On Windows the installer exits
// this process itself, after the server is already stopped.
//
// Test-only environment variables, for an end-to-end test against a fake
// release server (see `Overrides`). They are ignored unless set, and none
// weakens signature verification: a package must still be signed by the key
// in tauri.conf.json.

use std::io::Read;
use std::path::PathBuf;
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc;
use std::thread;
use std::time::{Duration, Instant, SystemTime};

use serde::Deserialize;
use tauri::{AppHandle, Manager, Url};
use tauri_plugin_dialog::{DialogExt, MessageDialogButtons, MessageDialogKind};
use tauri_plugin_updater::{Update, UpdaterExt};

use crate::redact;
use crate::sidecar::{self, GhCommand, Server};

/// The API root of the repository releases are published in.
// Must match PURR_REPO_SLUG in packages/constants
const DEFAULT_API_BASE: &str = "https://api.github.com/repos/faux-org/demo";

/// The release asset that tells the updater what is current and where it is.
const MANIFEST_ASSET: &str = "latest.json";

/// After the server first reports ready: long enough not to compete with the
/// first page's own requests.
const INITIAL_DELAY: Duration = Duration::from_secs(10);

/// Between background checks.
const CHECK_INTERVAL: Duration = Duration::from_secs(24 * 60 * 60);

/// How often the scheduler looks at the clock. The wall clock, not one long
/// sleep: a sleep is paused while a laptop is suspended, so a day-long one
/// would turn into days of use.
const SCHEDULER_TICK: Duration = Duration::from_secs(15 * 60);

/// One request to the releases API or for the manifest.
const REQUEST_TIMEOUT: Duration = Duration::from_secs(30);

/// The package download as a whole.
const DOWNLOAD_TIMEOUT: Duration = Duration::from_secs(15 * 60);

/// `gh auth token` reads a local file or the keychain; this is generous.
const TOKEN_TIMEOUT: Duration = Duration::from_secs(10);

const WINDOW_TITLE: &str = "purr";
const PUBKEY_PLACEHOLDER: &str = "PURR_UPDATER_PUBLIC_KEY_PLACEHOLDER";

/// Test-only: replaces `DEFAULT_API_BASE`. Must be https.
#[cfg_attr(not(feature = "e2e-overrides"), allow(dead_code))]
const API_BASE_ENV: &str = "PURR_UPDATE_API_BASE";
/// Test-only: a PEM file of extra root certificates to trust for the update
/// requests (the throwaway CA of a fake https release server).
const CA_FILE_ENV: &str = "PURR_UPDATE_CA_FILE";
/// Test-only: milliseconds after the server first reports ready at which to
/// run one manual-style check (dialogs and all). When set, the background
/// schedule is not started, so the test sees exactly one check.
#[cfg_attr(not(feature = "e2e-overrides"), allow(dead_code))]
const MANUAL_CHECK_MS_ENV: &str = "PURR_UPDATE_MANUAL_CHECK_MS";
/// Test-only: `1` answers "Restart to Update" without asking.
#[cfg_attr(not(feature = "e2e-overrides"), allow(dead_code))]
const AUTO_ACCEPT_ENV: &str = "PURR_UPDATE_AUTO_ACCEPT";

#[cfg_attr(not(feature = "e2e-overrides"), allow(dead_code))]
fn is_loopback_host(base: &str) -> bool {
    let Ok(url) = Url::parse(base) else {
        return false;
    };
    matches!(url.host_str(), Some("127.0.0.1" | "localhost" | "[::1]"))
}

/// The test-only settings above, read once.
#[derive(Debug, Default, PartialEq)]
struct Overrides {
    api_base: Option<String>,
    ca_file: Option<PathBuf>,
    manual_check_after: Option<Duration>,
    auto_accept: bool,
}

impl Overrides {
    fn from_env() -> Self {
        #[cfg(feature = "e2e-overrides")]
        {
            Self::from_lookup(|name| std::env::var(name).ok())
        }
        #[cfg(not(feature = "e2e-overrides"))]
        {
            Self::default()
        }
    }

    #[cfg_attr(not(feature = "e2e-overrides"), allow(dead_code))]
    fn from_lookup(get: impl Fn(&str) -> Option<String>) -> Self {
        let non_empty = |name| get(name).filter(|value| !value.trim().is_empty());
        Self {
            api_base: non_empty(API_BASE_ENV).and_then(|base| {
                let trimmed = base.trim().trim_end_matches('/');
                if is_loopback_host(trimmed) {
                    Some(trimmed.into())
                } else {
                    log::warn!("ignoring non-loopback {API_BASE_ENV}: {trimmed}");
                    None
                }
            }),
            ca_file: non_empty(CA_FILE_ENV).map(PathBuf::from),
            manual_check_after: non_empty(MANUAL_CHECK_MS_ENV)
                .and_then(|ms| ms.trim().parse().ok())
                .map(Duration::from_millis),
            auto_accept: non_empty(AUTO_ACCEPT_ENV).is_some_and(|value| value.trim() == "1"),
        }
    }

    fn api_base(&self) -> &str {
        self.api_base.as_deref().unwrap_or(DEFAULT_API_BASE)
    }
}

/// What the scheduler and a manual check share: one check or update at a time.
#[derive(Default)]
pub struct Updates {
    busy: AtomicBool,
    scheduler_started: AtomicBool,
}

/// Held while a check or update runs; dropping it lets the next one start.
struct Busy<'a>(&'a AtomicBool);

impl Drop for Busy<'_> {
    fn drop(&mut self) {
        self.0.store(false, Ordering::SeqCst);
    }
}

impl Updates {
    /// `None` when a check or update is already running.
    fn begin(&self) -> Option<Busy<'_>> {
        (!self.busy.swap(true, Ordering::SeqCst)).then(|| Busy(&self.busy))
    }

    /// True for the first call only.
    fn start_scheduler(&self) -> bool {
        !self.scheduler_started.swap(true, Ordering::SeqCst)
    }
}

/// Whether the background check is due: never run yet, or a full interval
/// ago. A clock that went backwards counts as due, not as "wait for it".
fn check_due(last: Option<SystemTime>, now: SystemTime) -> bool {
    last.is_none_or(|last| {
        now.duration_since(last)
            .map_or(true, |elapsed| elapsed >= CHECK_INTERVAL)
    })
}

#[derive(Deserialize)]
struct Release {
    assets: Vec<Asset>,
}

#[derive(Deserialize)]
struct Asset {
    id: u64,
    name: String,
}

fn check_https(api_base: &str) -> Result<(), String> {
    if !api_base.starts_with("https://") {
        return Err(format!("the update server {api_base} is not https"));
    }
    Ok(())
}

/// Allows only an https URL on the same host and port as `api_base`, with a path
/// starting with the API base's path followed by `/releases/assets/`.
fn asset_url_allowed(api_base: &str, url: &Url) -> Result<(), String> {
    if url.scheme() != "https" {
        return Err(format!("download URL is not https: {url}"));
    }
    let base = Url::parse(api_base)
        .map_err(|err| format!("the update server {api_base} is not a URL: {err}"))?;
    if url.host() != base.host() {
        return Err(format!(
            "download URL host does not match release API: {url}"
        ));
    }
    if url.port_or_known_default() != base.port_or_known_default() {
        return Err(format!(
            "download URL port does not match release API: {url}"
        ));
    }
    let base_path = base.path().trim_end_matches('/');
    let prefix = format!("{base_path}/releases/assets/");
    if !url.path().starts_with(&prefix) {
        return Err(format!(
            "download URL path does not start with {prefix}: {url}"
        ));
    }
    Ok(())
}

/// The updater's endpoint: the API URL of the latest release's manifest
/// asset. `api_base` must be https (the token is sent with the request).
fn manifest_endpoint(api_base: &str, release_json: &str) -> Result<Url, String> {
    check_https(api_base)?;
    let release: Release = serde_json::from_str(release_json)
        .map_err(|err| format!("the latest release could not be read: {err}"))?;
    let asset = release
        .assets
        .iter()
        .find(|asset| asset.name == MANIFEST_ASSET)
        .ok_or_else(|| format!("the latest release has no {MANIFEST_ASSET}"))?;
    Url::parse(&format!("{api_base}/releases/assets/{}", asset.id))
        .map_err(|err| format!("the update server {api_base} is not a URL: {err}"))
}

/// `Bearer <token>` for the `Authorization` header.
fn bearer(token: &str) -> String {
    format!("Bearer {token}")
}

fn available_message(version: &str) -> String {
    format!("purr {} is available.", version.trim_start_matches('v'))
}

const UP_TO_DATE_MESSAGE: &str = "You're up to date.";

/// The first line of an error, cut to a dialog-sized length.
fn short_error(error: &str) -> String {
    let line = error.lines().next().unwrap_or("").trim();
    if line.chars().count() > 300 {
        let cut: String = line.chars().take(300).collect();
        format!("{cut}...")
    } else {
        line.to_string()
    }
}

/// The window title while a package downloads. Cheap by design: a title, no
/// page of its own to build or keep in step with the server's window.
fn progress_title(downloaded: u64, total: Option<u64>) -> String {
    match total.filter(|total| *total > 0) {
        Some(total) => format!(
            "{WINDOW_TITLE} \u{2014} downloading update {}%",
            (downloaded.saturating_mul(100) / total).min(100)
        ),
        None => format!("{WINDOW_TITLE} \u{2014} downloading update"),
    }
}

/// Runs `command` for at most `timeout` and returns its trimmed stdout if it
/// exited successfully. Stdin is null, stderr discarded.
fn capture_stdout(mut command: Command, timeout: Duration) -> Option<String> {
    command
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        // CREATE_NO_WINDOW: a release build has no console, so a console child would open one.
        command.creation_flags(0x0800_0000);
    }
    let mut child = command.spawn().ok()?;
    let mut stdout = child.stdout.take()?;
    // Not joined: a grandchild that inherited the pipe would hold it open
    // past the child's own end (or its kill), and this must not wait for it.
    let (sender, output) = mpsc::channel();
    thread::spawn(move || {
        let mut out = String::new();
        let _ = stdout.by_ref().take(64 * 1024).read_to_string(&mut out);
        let _ = sender.send(out);
    });
    let deadline = Instant::now() + timeout;
    let status = loop {
        match child.try_wait() {
            Ok(Some(status)) => break Some(status),
            Ok(None) if Instant::now() < deadline => thread::sleep(Duration::from_millis(20)),
            _ => {
                let _ = child.kill();
                let _ = child.wait();
                break None;
            }
        }
    };
    if !status?.success() {
        return None;
    }
    let out = output.recv_timeout(Duration::from_secs(1)).ok()?;
    Some(out.trim().to_string())
}

/// The user's GitHub token, from `gh auth token --hostname github.com`; `None`
/// when `gh` is not known, fails, or has none. Registered for redaction before
/// anything else can see it.
fn read_token(gh: Option<&GhCommand>) -> Option<String> {
    let gh = gh?;
    let mut command = Command::new(&gh.path);
    command.args(["auth", "token", "--hostname", "github.com"]);
    if let Some(path) = &gh.env_path {
        command.env("PATH", path);
    }
    let token = capture_stdout(command, TOKEN_TIMEOUT).filter(|token| !token.is_empty());
    match &token {
        Some(token) => redact::register(token),
        None => log::info!("no GitHub token from gh; checking for updates unauthenticated"),
    }
    token
}

fn ensure_crypto_provider() {
    if rustls::crypto::CryptoProvider::get_default().is_none() {
        // Fails only if one was installed meanwhile, which is as good.
        let _ = rustls::crypto::ring::default_provider().install_default();
    }
}

fn extra_roots(overrides: &Overrides) -> Result<Vec<reqwest::Certificate>, String> {
    let Some(file) = &overrides.ca_file else {
        return Ok(Vec::new());
    };
    let pem = std::fs::read(file)
        .map_err(|err| format!("{CA_FILE_ENV} {} could not be read: {err}", file.display()))?;
    reqwest::Certificate::from_pem_bundle(&pem)
        .map_err(|err| format!("{CA_FILE_ENV} {} is not PEM: {err}", file.display()))
}

/// The latest release's manifest endpoint, asked of the GitHub API.
async fn latest_manifest_endpoint(
    overrides: &Overrides,
    token: Option<&str>,
) -> Result<Url, String> {
    let api_base = overrides.api_base();
    check_https(api_base)?;
    let mut client = reqwest::Client::builder()
        .user_agent(format!("purr-desktop/{}", env!("CARGO_PKG_VERSION")))
        .timeout(REQUEST_TIMEOUT);
    for root in extra_roots(overrides)? {
        client = client.add_root_certificate(root);
    }
    let client = client
        .build()
        .map_err(|err| format!("the update check could not start: {err}"))?;
    let mut request = client
        .get(format!("{api_base}/releases/latest"))
        .header("Accept", "application/vnd.github+json");
    if let Some(token) = token {
        request = request.header("Authorization", bearer(token));
    }
    let response = request
        .send()
        .await
        .map_err(|err| format!("GitHub could not be reached: {err}"))?;
    let status = response.status();
    if !status.is_success() {
        return Err(format!("GitHub answered {status} to the release lookup"));
    }
    let body = response
        .text()
        .await
        .map_err(|err| format!("the latest release could not be read: {err}"))?;
    manifest_endpoint(api_base, &body)
}

/// The newer release, if there is one.
async fn find_update(
    app: &AppHandle,
    overrides: &Overrides,
    token: Option<&str>,
) -> Result<Option<Update>, String> {
    ensure_crypto_provider();
    let endpoint = latest_manifest_endpoint(overrides, token).await?;
    let roots = extra_roots(overrides)?;
    let mut builder = app
        .updater_builder()
        .endpoints(vec![endpoint])
        .map_err(|err| err.to_string())?
        // The manifest and the package are both release assets: the API hands
        // out an asset's bytes for this Accept (the plugin would otherwise ask
        // for JSON, then for a stream, and the manifest is the former only).
        .header("Accept", "application/octet-stream")
        .map_err(|err| err.to_string())?
        .timeout(REQUEST_TIMEOUT)
        .configure_client(move |mut client| {
            for root in &roots {
                client = client.add_root_certificate(root.clone());
            }
            client
        });
    if let Some(token) = token {
        builder = builder
            .header("Authorization", bearer(token))
            .map_err(|err| err.to_string())?;
    }
    let updater = builder.build().map_err(|err| err.to_string())?;
    let mut update = updater.check().await.map_err(|err| err.to_string())?;
    if let Some(update) = update.as_mut() {
        asset_url_allowed(overrides.api_base(), &update.download_url)
            .map_err(|err| format!("the update manifest points outside the release ({err})"))?;
        // The check's timeout would otherwise cap the package download too.
        update.timeout = Some(DOWNLOAD_TIMEOUT);
    }
    Ok(update)
}

fn set_title(app: &AppHandle, title: &str) {
    // On macOS `hiddenTitle: true` hides the title bar text, so updating it on
    // every download chunk would only churn AppKit's titlebar/traffic-light layout.
    #[cfg(not(target_os = "macos"))]
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.set_title(title);
    }
    #[cfg(target_os = "macos")]
    let _ = (app, title);
}

/// Downloads (verifying the signature), stops the server, installs, restarts.
/// Returns only on failure, with the server running again.
fn download_and_install(app: &AppHandle, update: &Update) -> Result<(), String> {
    let version = update.version.clone();
    log::info!("downloading update {version}");
    let mut downloaded = 0u64;
    let mut shown = String::new();
    let result = tauri::async_runtime::block_on(update.download(
        |chunk, total| {
            downloaded += chunk as u64;
            let title = progress_title(downloaded, total);
            if title != shown {
                set_title(app, &title);
                shown = title;
            }
        },
        || log::info!("update {version} downloaded; verifying its signature"),
    ));
    set_title(app, WINDOW_TITLE);
    let bytes = result.map_err(|err| err.to_string())?;
    log::info!("update {version} verified; stopping the server to install it");
    sidecar::stop(&app.state::<Server>());
    if let Err(err) = update.install(&bytes) {
        log::error!("update {version} could not be installed: {err}");
        sidecar::resume(app);
        return Err(err.to_string());
    }
    log::info!("update {version} installed; restarting");
    // From this thread: raises the exit events (the single-instance socket is
    // released), then starts the new version.
    app.restart();
}

fn show_message(app: &AppHandle, message: &str, kind: MessageDialogKind) {
    app.dialog()
        .message(redact::redact(message))
        .title("purr")
        .kind(kind)
        .blocking_show();
}

/// Linux updates replace the AppImage; a .deb or .rpm install has none.
/// `Env::appimage` exists only on Linux, so the gate is compile-time.
#[cfg(target_os = "linux")]
fn self_updatable(app: &AppHandle) -> bool {
    app.env().appimage.is_some()
}

#[cfg(not(target_os = "linux"))]
fn self_updatable(_app: &AppHandle) -> bool {
    true
}

/// One check, and the update it finds: asks, then downloads and installs.
/// Blocks, so never on the main thread. `manual`: the user asked for it, so
/// "up to date" and errors are shown; a background check says nothing then.
fn run_check(app: &AppHandle, manual: bool) {
    let updates = app.state::<Updates>();
    let Some(_busy) = updates.begin() else {
        log::info!("update check skipped: one is already running");
        if manual {
            show_message(
                app,
                "purr is already checking for updates.",
                MessageDialogKind::Info,
            );
        }
        return;
    };
    if !self_updatable(app) {
        log::info!("update check skipped: not running from an AppImage");
        if manual {
            show_message(
                app,
                "Updates are only available for the AppImage install of purr.",
                MessageDialogKind::Info,
            );
        }
        return;
    }
    let overrides = Overrides::from_env();
    log::info!("checking for updates");
    let token = read_token(app.state::<Server>().gh().as_ref());
    match tauri::async_runtime::block_on(find_update(app, &overrides, token.as_deref())) {
        Ok(Some(update)) => {
            log::info!("update {} is available", update.version);
            let accepted = overrides.auto_accept
                || app
                    .dialog()
                    .message(available_message(&update.version))
                    .title("purr")
                    .kind(MessageDialogKind::Info)
                    .buttons(MessageDialogButtons::OkCancelCustom(
                        "Restart to Update".into(),
                        "Later".into(),
                    ))
                    .blocking_show();
            if !accepted {
                log::info!("update {} postponed", update.version);
                return;
            }
            if let Err(err) = download_and_install(app, &update) {
                log::error!("update {} failed: {err}", update.version);
                show_message(
                    app,
                    &format!(
                        "purr could not install the update:\n\n{}",
                        short_error(&err)
                    ),
                    MessageDialogKind::Error,
                );
            }
        }
        Ok(None) => {
            log::info!("purr is up to date");
            if manual {
                show_message(app, UP_TO_DATE_MESSAGE, MessageDialogKind::Info);
            }
        }
        Err(err) => {
            log::warn!("update check failed: {err}");
            if manual {
                show_message(
                    app,
                    &format!("purr could not check for updates:\n\n{}", short_error(&err)),
                    MessageDialogKind::Error,
                );
            }
        }
    }
}

/// Runs a check on its own thread (a dialog blocks), as the menu item asks.
pub fn check_now(app: &AppHandle) {
    let app = app.clone();
    thread::spawn(move || run_check(&app, true));
}

fn updater_pubkey(app: &AppHandle) -> Option<&str> {
    app.config()
        .plugins
        .0
        .get("updater")
        .and_then(|v| v.get("pubkey"))
        .and_then(|v| v.as_str())
}

/// Starts the schedule the first time the server reports ready; a restart of
/// the server does not start a second one.
pub fn on_server_ready(app: &AppHandle) {
    if !app.state::<Updates>().start_scheduler() {
        return;
    }
    if cfg!(debug_assertions) {
        log::info!("update scheduler disabled in debug build");
        return;
    }
    if updater_pubkey(app) == Some(PUBKEY_PLACEHOLDER) {
        log::info!("update scheduler disabled: updater public key is a placeholder");
        return;
    }
    let app = app.clone();
    let overrides = Overrides::from_env();
    if let Some(delay) = overrides.manual_check_after {
        thread::spawn(move || {
            thread::sleep(delay);
            run_check(&app, true);
        });
        return;
    }
    thread::spawn(move || {
        thread::sleep(INITIAL_DELAY);
        let mut last = None;
        loop {
            let now = SystemTime::now();
            if check_due(last, now) {
                last = Some(now);
                run_check(&app, false);
            }
            thread::sleep(SCHEDULER_TICK);
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    const RELEASE: &str = r#"{
        "tag_name": "v0.3.0",
        "assets": [
            {"id": 11, "name": "purr_0.3.0_amd64.deb", "size": 1},
            {"id": 4242, "name": "latest.json", "size": 1}
        ]
    }"#;

    #[test]
    fn the_endpoint_is_the_manifest_assets_api_url() {
        assert_eq!(
            manifest_endpoint("https://api.github.com/repos/faux-org/demo", RELEASE)
                .unwrap()
                .as_str(),
            "https://api.github.com/repos/faux-org/demo/releases/assets/4242"
        );
    }

    #[test]
    fn a_release_without_a_manifest_is_an_error_that_says_so() {
        let release = r#"{"assets":[{"id":1,"name":"purr.deb"}]}"#;
        assert_eq!(
            manifest_endpoint("https://x.test/r", release).unwrap_err(),
            "the latest release has no latest.json"
        );
        assert!(manifest_endpoint("https://x.test/r", r#"{"assets":[]}"#).is_err());
    }

    #[test]
    fn an_unreadable_release_is_an_error() {
        for json in [
            "",
            "[]",
            "{}",
            r#"{"assets":[{"id":"x","name":"latest.json"}]}"#,
        ] {
            assert!(
                manifest_endpoint("https://x.test/r", json).is_err(),
                "{json}"
            );
        }
    }

    #[test]
    fn a_non_https_update_server_is_refused_before_any_token_is_sent() {
        for base in ["http://127.0.0.1:8080/r", "ftp://x.test", "x.test/r", ""] {
            assert!(check_https(base).is_err(), "{base}");
        }
        assert!(check_https("https://api.github.com/repos/faux-org/demo").is_ok());
    }

    #[test]
    fn asset_urls_must_be_https_on_the_same_host_and_port_under_assets_api() {
        let base = "https://api.github.com/repos/faux-org/demo";
        let allowed =
            Url::parse("https://api.github.com/repos/faux-org/demo/releases/assets/123").unwrap();
        assert!(asset_url_allowed(base, &allowed).is_ok());

        let wrong_host = Url::parse("https://objects.githubusercontent.com/x").unwrap();
        assert!(asset_url_allowed(base, &wrong_host).is_err());

        let not_https =
            Url::parse("http://api.github.com/repos/faux-org/demo/releases/assets/1").unwrap();
        assert!(asset_url_allowed(base, &not_https).is_err());

        let other_repo =
            Url::parse("https://api.github.com/repos/other/repo/releases/assets/1").unwrap();
        assert!(asset_url_allowed(base, &other_repo).is_err());

        let wrong_port =
            Url::parse("https://api.github.com:444/repos/faux-org/demo/releases/assets/1").unwrap();
        assert!(asset_url_allowed(base, &wrong_port).is_err());

        let local_base = "https://127.0.0.1:48441";
        let local_allowed = Url::parse("https://127.0.0.1:48441/releases/assets/102").unwrap();
        assert!(asset_url_allowed(local_base, &local_allowed).is_ok());

        let local_wrong_port = Url::parse("https://127.0.0.1:48442/blob/102").unwrap();
        assert!(asset_url_allowed(local_base, &local_wrong_port).is_err());
    }

    #[test]
    fn overridden_api_base_is_accepted_only_for_loopback_hosts() {
        assert!(is_loopback_host("https://127.0.0.1:8080/r"));
        assert!(is_loopback_host("https://localhost:8080/r"));
        assert!(is_loopback_host("https://[::1]:8080/r"));
        assert!(!is_loopback_host(
            "https://api.github.com/repos/faux-org/demo"
        ));
        assert!(!is_loopback_host("https://example.com/r"));
        assert!(!is_loopback_host("not-a-url"));

        for host in ["127.0.0.1:9", "localhost:9", "[::1]:9"] {
            let o = Overrides::from_lookup(|name| {
                (name == API_BASE_ENV).then(|| format!("https://{host}/r"))
            });
            assert_eq!(o.api_base(), format!("https://{host}/r"));
        }

        let o = Overrides::from_lookup(|name| {
            (name == API_BASE_ENV).then(|| "https://api.github.com/repos/other/repo".into())
        });
        assert_eq!(o.api_base(), DEFAULT_API_BASE);
        assert_eq!(o.api_base, None);
    }

    #[test]
    fn from_env_respects_feature_flag() {
        std::env::set_var(AUTO_ACCEPT_ENV, "1");
        let o = Overrides::from_env();
        if cfg!(feature = "e2e-overrides") {
            assert!(o.auto_accept);
        } else {
            assert_eq!(o, Overrides::default());
            assert!(!o.auto_accept);
        }
        std::env::remove_var(AUTO_ACCEPT_ENV);
    }

    #[test]
    fn the_authorization_value_is_a_bearer_token() {
        assert_eq!(bearer("abc"), "Bearer abc");
    }

    #[test]
    fn the_overrides_are_read_from_the_environment_and_default_to_nothing() {
        assert_eq!(Overrides::from_lookup(|_| None), Overrides::default());
        assert_eq!(
            Overrides::default().api_base(),
            "https://api.github.com/repos/faux-org/demo"
        );
        let overrides = Overrides::from_lookup(|name| {
            match name {
                API_BASE_ENV => Some(" https://127.0.0.1:9/r/ "),
                CA_FILE_ENV => Some("/tmp/ca.pem"),
                MANUAL_CHECK_MS_ENV => Some("1500"),
                AUTO_ACCEPT_ENV => Some("1"),
                _ => None,
            }
            .map(String::from)
        });
        assert_eq!(overrides.api_base(), "https://127.0.0.1:9/r");
        assert_eq!(overrides.ca_file, Some(PathBuf::from("/tmp/ca.pem")));
        assert_eq!(
            overrides.manual_check_after,
            Some(Duration::from_millis(1500))
        );
        assert!(overrides.auto_accept);
        let blank = Overrides::from_lookup(|_| Some("  ".into()));
        assert_eq!(blank, Overrides::default());
        let junk = Overrides::from_lookup(|name| {
            (name == MANUAL_CHECK_MS_ENV || name == AUTO_ACCEPT_ENV).then(|| "soon".into())
        });
        assert_eq!(junk, Overrides::default());
    }

    #[test]
    fn only_one_check_runs_at_a_time_and_the_next_may_start_after() {
        let updates = Updates::default();
        let first = updates.begin();
        assert!(first.is_some());
        assert!(updates.begin().is_none(), "a second check must not stack");
        drop(first);
        assert!(updates.begin().is_some());
    }

    #[test]
    fn the_scheduler_starts_once() {
        let updates = Updates::default();
        assert!(updates.start_scheduler());
        assert!(!updates.start_scheduler());
    }

    #[test]
    fn the_background_check_is_due_at_first_and_then_once_a_day() {
        let t0 = SystemTime::UNIX_EPOCH + Duration::from_secs(1_000_000_000);
        assert!(check_due(None, t0));
        assert!(!check_due(Some(t0), t0));
        assert!(!check_due(
            Some(t0),
            t0 + CHECK_INTERVAL - Duration::from_secs(1)
        ));
        assert!(check_due(Some(t0), t0 + CHECK_INTERVAL));
        // The clock went back: do not wait for it to catch up.
        assert!(check_due(Some(t0), t0 - Duration::from_secs(60)));
    }

    #[test]
    fn the_dialog_texts() {
        assert_eq!(available_message("1.2.3"), "purr 1.2.3 is available.");
        assert_eq!(available_message("v1.2.3"), "purr 1.2.3 is available.");
        assert_eq!(UP_TO_DATE_MESSAGE, "You're up to date.");
    }

    #[test]
    fn an_error_shown_in_a_dialog_is_one_short_line() {
        assert_eq!(short_error("first\nsecond"), "first");
        let long = "x".repeat(1000);
        assert_eq!(short_error(&long).chars().count(), 303);
        assert_eq!(short_error(""), "");
    }

    #[test]
    fn the_progress_title_shows_a_percentage_when_the_size_is_known() {
        assert_eq!(
            progress_title(42, Some(100)),
            "purr \u{2014} downloading update 42%"
        );
        assert_eq!(
            progress_title(500, Some(100)),
            "purr \u{2014} downloading update 100%"
        );
        assert_eq!(progress_title(5, None), "purr \u{2014} downloading update");
        assert_eq!(
            progress_title(5, Some(0)),
            "purr \u{2014} downloading update"
        );
    }

    #[cfg(unix)]
    fn shell(script: &str) -> Command {
        let mut command = Command::new("sh");
        command.args(["-c", script]);
        command
    }

    #[cfg(unix)]
    #[test]
    fn captured_stdout_is_trimmed_and_needs_a_successful_exit() {
        let ok = capture_stdout(shell("echo '  tok  '"), Duration::from_secs(5));
        assert_eq!(ok.as_deref(), Some("tok"));
        assert_eq!(
            capture_stdout(shell("echo tok; exit 1"), Duration::from_secs(5)),
            None
        );
        assert_eq!(
            capture_stdout(Command::new("/nonexistent/gh"), Duration::from_secs(5)),
            None
        );
    }

    #[cfg(unix)]
    #[test]
    fn a_command_that_outlives_its_timeout_is_killed() {
        let started = Instant::now();
        assert_eq!(
            capture_stdout(shell("sleep 30"), Duration::from_millis(200)),
            None
        );
        assert!(started.elapsed() < Duration::from_secs(10));
    }

    #[cfg(unix)]
    #[test]
    fn the_token_is_read_with_gh_auth_token_under_the_given_path_and_is_registered() {
        let dir = std::env::temp_dir().join(format!("purr-gh-test-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let gh = dir.join("gh");
        // Prints its arguments, so the test sees what was run, and PATH.
        std::fs::write(&gh, "#!/bin/sh\necho \"gho_$*_$PATH\"\n").unwrap();
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&gh, std::fs::Permissions::from_mode(0o755)).unwrap();
        let command = GhCommand {
            path: gh.to_string_lossy().into_owned(),
            env_path: Some("/custom/bin".into()),
        };
        let token = read_token(Some(&command)).unwrap();
        assert_eq!(token, "gho_auth token --hostname github.com_/custom/bin");
        assert_eq!(
            redact::redact(&format!("Bearer {token}")),
            "Bearer [redacted]"
        );
        std::fs::remove_dir_all(&dir).unwrap();
        assert_eq!(read_token(None), None);
    }
}
