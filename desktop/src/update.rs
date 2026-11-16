// The self-updater. A background check ~10 s after the server first reports
// ready and then once a day, plus "Check for Updates...", both through
// `check_now`. An update is found, downloaded (signature verified against
// `plugins.updater.pubkey` in tauri.conf.json), installed and the app restarted
// by tauri-plugin-updater; this file decides where it looks and when the server
// stops.
//
// Where it looks. Purr's releases are served publicly from Cloudflare R2 at
// `https://releases.purr-labs.com`, while the source repository stays private.
// At each check the updater fetches `{base}/latest.json` with no credentials,
// and refuses any download URL outside `{base}/v...` on the same HTTPS origin.
// The release host is not trusted: every update archive must carry a valid
// minisign signature from the key baked into `tauri.conf.json`.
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
// loopback release server (see `Overrides`). They are ignored unless compiled
// with `--features e2e-overrides`, and none weakens signature verification: a
// package must still be signed by the key in tauri.conf.json.

use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::thread;
use std::time::{Duration, SystemTime};

use tauri::{AppHandle, Manager, Url};
use tauri_plugin_dialog::{DialogExt, MessageDialogButtons, MessageDialogKind};
use tauri_plugin_updater::{Update, UpdaterExt};

use crate::redact;
use crate::sidecar::{self, Server};

/// Public Cloudflare R2 custom domain hosting Purr releases.
// Must match RELEASES_BASE_URL in packages/constants
const DEFAULT_RELEASES_BASE: &str = "https://releases.purr-labs.com";

/// The manifest at `{base}/latest.json` that tells the updater what is current.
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

/// One request for the manifest.
const REQUEST_TIMEOUT: Duration = Duration::from_secs(30);

/// The package download as a whole.
const DOWNLOAD_TIMEOUT: Duration = Duration::from_secs(15 * 60);

const WINDOW_TITLE: &str = "purr";
const PUBKEY_PLACEHOLDER: &str = "PURR_UPDATER_PUBLIC_KEY_PLACEHOLDER";

/// Test-only: replaces `DEFAULT_RELEASES_BASE`. Must be https on loopback.
#[cfg_attr(not(feature = "e2e-overrides"), allow(dead_code))]
const BASE_ENV: &str = "PURR_UPDATE_BASE";
/// Legacy test-only alias for `PURR_UPDATE_BASE`.
#[cfg_attr(not(feature = "e2e-overrides"), allow(dead_code))]
const LEGACY_API_BASE_ENV: &str = "PURR_UPDATE_API_BASE";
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
    base: Option<String>,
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
        let raw_base = non_empty(BASE_ENV).or_else(|| non_empty(LEGACY_API_BASE_ENV));
        Self {
            base: raw_base.and_then(|base| {
                let trimmed = base.trim().trim_end_matches('/');
                if is_loopback_host(trimmed) {
                    Some(trimmed.into())
                } else {
                    log::warn!("ignoring non-loopback {BASE_ENV}: {trimmed}");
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

    fn base(&self) -> &str {
        self.base.as_deref().unwrap_or(DEFAULT_RELEASES_BASE)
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

fn check_https(base: &str) -> Result<(), String> {
    if !base.starts_with("https://") {
        return Err(format!("the update server {base} is not https"));
    }
    Ok(())
}

/// Allows only an https URL without userinfo, query, fragment, or percent-encoding
/// on the same host and port as `base`, with exact path `{base_path}/v<ver>/purr-<asset>`.
fn asset_url_allowed(base: &str, url: &Url) -> Result<(), String> {
    if url.scheme() != "https" {
        return Err(format!("download URL is not https: {url}"));
    }
    if !url.username().is_empty() || url.password().is_some() {
        return Err(format!("download URL must not contain credentials: {url}"));
    }
    if url.query().is_some() || url.fragment().is_some() {
        return Err(format!(
            "download URL must not contain query or fragment: {url}"
        ));
    }
    let parsed_base =
        Url::parse(base).map_err(|err| format!("the update server {base} is not a URL: {err}"))?;
    if url.host() != parsed_base.host() {
        return Err(format!(
            "download URL host does not match release host: {url}"
        ));
    }
    if url.port_or_known_default() != parsed_base.port_or_known_default() {
        return Err(format!(
            "download URL port does not match release host: {url}"
        ));
    }
    if url.path().contains('%') || url.path().contains('\\') {
        return Err(format!(
            "download URL path contains encoded or backslash characters: {url}"
        ));
    }
    let base_path = parsed_base.path().trim_end_matches('/');
    let Some(rest) = url.path().strip_prefix(&format!("{base_path}/")) else {
        return Err(format!(
            "download URL path is outside {base_path}/: {url}"
        ));
    };
    let mut parts = rest.split('/');
    let (Some(tag), Some(file), None) = (parts.next(), parts.next(), parts.next()) else {
        return Err(format!(
            "download URL path must be {base_path}/v<version>/<asset>: {url}"
        ));
    };
    if !tag.starts_with('v') || tag.len() < 2 || tag == "." || tag == ".." {
        return Err(format!("download URL version segment is invalid: {url}"));
    }
    if !file.starts_with("purr-") || file.contains("..") {
        return Err(format!("download URL asset name is invalid: {url}"));
    }
    Ok(())
}

/// The updater's static manifest endpoint: `{base}/latest.json`.
fn manifest_endpoint(base: &str) -> Result<Url, String> {
    check_https(base)?;
    let trimmed = base.trim_end_matches('/');
    let url = Url::parse(&format!("{trimmed}/{MANIFEST_ASSET}"))
        .map_err(|err| format!("the update server {base} is not a URL: {err}"))?;
    if !url.username().is_empty() || url.password().is_some() {
        return Err(format!(
            "the update server {base} must not contain credentials"
        ));
    }
    if url.query().is_some() || url.fragment().is_some() {
        return Err(format!(
            "the update server {base} must not contain query or fragment"
        ));
    }
    Ok(url)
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

/// The newer release, if there is one.
async fn find_update(app: &AppHandle, overrides: &Overrides) -> Result<Option<Update>, String> {
    ensure_crypto_provider();
    let endpoint = manifest_endpoint(overrides.base())?;
    let roots = extra_roots(overrides)?;
    let updater = app
        .updater_builder()
        .endpoints(vec![endpoint])
        .map_err(|err| err.to_string())?
        .timeout(REQUEST_TIMEOUT)
        .configure_client(move |mut client| {
            for root in &roots {
                client = client.add_root_certificate(root.clone());
            }
            client
        })
        .build()
        .map_err(|err| err.to_string())?;
    let mut update = updater.check().await.map_err(|err| err.to_string())?;
    if let Some(update) = update.as_mut() {
        asset_url_allowed(overrides.base(), &update.download_url)
            .map_err(|err| format!("the update manifest points outside the release host ({err})"))?;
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
    match tauri::async_runtime::block_on(find_update(app, &overrides)) {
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

    #[test]
    fn the_endpoint_is_latest_json_on_the_release_host() {
        assert_eq!(
            manifest_endpoint("https://releases.purr-labs.com")
                .unwrap()
                .as_str(),
            "https://releases.purr-labs.com/latest.json"
        );
        assert_eq!(
            manifest_endpoint("https://127.0.0.1:8443/r/")
                .unwrap()
                .as_str(),
            "https://127.0.0.1:8443/r/latest.json"
        );
    }

    #[test]
    fn a_non_https_or_credentialed_update_server_is_refused() {
        for base in [
            "http://127.0.0.1:8080/r",
            "ftp://x.test",
            "x.test/r",
            "",
            "https://user:pass@releases.purr-labs.com",
        ] {
            assert!(manifest_endpoint(base).is_err(), "{base}");
        }
        assert!(check_https("https://releases.purr-labs.com").is_ok());
    }

    #[test]
    fn asset_urls_must_be_https_on_the_same_host_and_port_under_a_version_prefix() {
        let base = "https://releases.purr-labs.com";
        let allowed = Url::parse(
            "https://releases.purr-labs.com/v0.3.0/purr-0.3.0-darwin-arm64.app.tar.gz",
        )
        .unwrap();
        assert!(asset_url_allowed(base, &allowed).is_ok());

        let wrong_host = Url::parse("https://evil.example/v0.3.0/purr.AppImage").unwrap();
        assert!(asset_url_allowed(base, &wrong_host).is_err());

        let not_https =
            Url::parse("http://releases.purr-labs.com/v0.3.0/purr.AppImage").unwrap();
        assert!(asset_url_allowed(base, &not_https).is_err());

        let outside_version_prefix =
            Url::parse("https://releases.purr-labs.com/other/purr.AppImage").unwrap();
        assert!(asset_url_allowed(base, &outside_version_prefix).is_err());

        let dot_traversal =
            Url::parse("https://releases.purr-labs.com/v0.3.0/../other").unwrap();
        // `Url::parse` normalises `..`, which takes it out of `/v`, and literal encoded/raw segments fail too.
        assert!(asset_url_allowed(base, &dot_traversal).is_err());

        let with_userinfo =
            Url::parse("https://tok@releases.purr-labs.com/v0.3.0/purr-0.3.0.AppImage").unwrap();
        assert!(asset_url_allowed(base, &with_userinfo).is_err());

        let with_query =
            Url::parse("https://releases.purr-labs.com/v0.3.0/purr-0.3.0.AppImage?sig=1").unwrap();
        assert!(asset_url_allowed(base, &with_query).is_err());

        let with_encoded_slash =
            Url::parse("https://releases.purr-labs.com/v0.3.0/%2e%2e%2fevil").unwrap();
        assert!(asset_url_allowed(base, &with_encoded_slash).is_err());

        let wrong_asset_prefix =
            Url::parse("https://releases.purr-labs.com/v0.3.0/install.sh").unwrap();
        assert!(asset_url_allowed(base, &wrong_asset_prefix).is_err());

        let extra_nesting =
            Url::parse("https://releases.purr-labs.com/v0.3.0/sub/purr-0.3.0.AppImage").unwrap();
        assert!(asset_url_allowed(base, &extra_nesting).is_err());

        let wrong_port =
            Url::parse("https://releases.purr-labs.com:444/v0.3.0/purr.AppImage").unwrap();
        assert!(asset_url_allowed(base, &wrong_port).is_err());

        let local_base = "https://127.0.0.1:48441/r";
        let local_allowed =
            Url::parse("https://127.0.0.1:48441/r/v0.3.0/purr-0.3.0-linux-x64.AppImage").unwrap();
        assert!(asset_url_allowed(local_base, &local_allowed).is_ok());

        let local_wrong_port =
            Url::parse("https://127.0.0.1:48442/r/v0.3.0/purr-0.3.0-linux-x64.AppImage").unwrap();
        assert!(asset_url_allowed(local_base, &local_wrong_port).is_err());
    }

    #[test]
    fn overridden_base_is_accepted_only_for_loopback_hosts() {
        assert!(is_loopback_host("https://127.0.0.1:8080/r"));
        assert!(is_loopback_host("https://localhost:8080/r"));
        assert!(is_loopback_host("https://[::1]:8080/r"));
        assert!(!is_loopback_host("https://releases.purr-labs.com"));
        assert!(!is_loopback_host("https://example.com/r"));
        assert!(!is_loopback_host("not-a-url"));

        for host in ["127.0.0.1:9", "localhost:9", "[::1]:9"] {
            let o = Overrides::from_lookup(|name| {
                (name == BASE_ENV).then(|| format!("https://{host}/r"))
            });
            assert_eq!(o.base(), format!("https://{host}/r"));
        }

        let legacy = Overrides::from_lookup(|name| {
            (name == LEGACY_API_BASE_ENV).then(|| "https://127.0.0.1:9/legacy/".into())
        });
        assert_eq!(legacy.base(), "https://127.0.0.1:9/legacy");

        let o = Overrides::from_lookup(|name| {
            (name == BASE_ENV).then(|| "https://evil.example/r".into())
        });
        assert_eq!(o.base(), DEFAULT_RELEASES_BASE);
        assert_eq!(o.base, None);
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
    fn the_overrides_are_read_from_the_environment_and_default_to_nothing() {
        assert_eq!(Overrides::from_lookup(|_| None), Overrides::default());
        assert_eq!(Overrides::default().base(), "https://releases.purr-labs.com");
        let overrides = Overrides::from_lookup(|name| {
            match name {
                BASE_ENV => Some(" https://127.0.0.1:9/r/ "),
                CA_FILE_ENV => Some("/tmp/ca.pem"),
                MANUAL_CHECK_MS_ENV => Some("1500"),
                AUTO_ACCEPT_ENV => Some("1"),
                _ => None,
            }
            .map(String::from)
        });
        assert_eq!(overrides.base(), "https://127.0.0.1:9/r");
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
}
