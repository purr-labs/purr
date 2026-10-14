// Secrets never reach the log. A process-wide registry holds every secret
// string the shell has handled (today: the GitHub token the updater reads from
// `gh auth token`); the log's formatter (`main.rs`, `log_line`) runs every
// message through `redact` before it is written to the file or to stdout. The
// code that reads a secret registers it at once; the redaction does not depend
// on every log call site remembering to leave it out.

use std::sync::{Mutex, OnceLock};

/// What replaces a secret in a message.
const REPLACEMENT: &str = "[redacted]";

/// Strings shorter than this are not registered: a one- or two-character
/// "secret" would shred every message that happens to contain it, and no token
/// is that short.
const MIN_SECRET_LEN: usize = 6;

fn registry() -> &'static Mutex<Vec<String>> {
    static REGISTRY: OnceLock<Mutex<Vec<String>>> = OnceLock::new();
    REGISTRY.get_or_init(Mutex::default)
}

/// Adds `secret` to the registry, so that `redact` removes it from now on.
/// Surrounding whitespace is not part of the secret.
pub fn register(secret: &str) {
    let secret = secret.trim();
    if secret.len() < MIN_SECRET_LEN {
        return;
    }
    let mut secrets = registry().lock().unwrap_or_else(|e| e.into_inner());
    if !secrets.iter().any(|known| known == secret) {
        secrets.push(secret.to_string());
    }
}

/// `text` with every registered secret replaced.
pub fn redact(text: &str) -> String {
    let secrets = registry().lock().unwrap_or_else(|e| e.into_inner());
    redact_with(&secrets, text)
}

/// `text` with every one of `secrets` replaced. Longer secrets go first, so a
/// secret that contains another one is removed whole, not left in pieces.
fn redact_with(secrets: &[String], text: &str) -> String {
    let mut ordered: Vec<&String> = secrets.iter().filter(|s| !s.is_empty()).collect();
    ordered.sort_by_key(|s| std::cmp::Reverse(s.len()));
    let mut out = text.to_string();
    for secret in ordered {
        out = out.replace(secret.as_str(), REPLACEMENT);
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn secrets(list: &[&str]) -> Vec<String> {
        list.iter().map(|s| s.to_string()).collect()
    }

    #[test]
    fn every_occurrence_of_every_secret_is_replaced() {
        let known = secrets(&["gho_abc123XYZ", "hunter2hunter2"]);
        assert_eq!(
            redact_with(
                &known,
                "Bearer gho_abc123XYZ failed; gho_abc123XYZ and hunter2hunter2"
            ),
            "Bearer [redacted] failed; [redacted] and [redacted]"
        );
    }

    #[test]
    fn text_without_a_secret_is_unchanged() {
        assert_eq!(
            redact_with(&secrets(&["gho_abc123XYZ"]), "checking for updates"),
            "checking for updates"
        );
        assert_eq!(redact_with(&[], "anything"), "anything");
    }

    #[test]
    fn an_empty_secret_never_matches() {
        assert_eq!(redact_with(&secrets(&[""]), "keep me"), "keep me");
    }

    #[test]
    fn a_secret_containing_another_is_removed_whole() {
        let known = secrets(&["token-abc", "token-abcdef"]);
        assert_eq!(redact_with(&known, "got token-abcdef"), "got [redacted]");
    }

    #[test]
    fn the_registry_redacts_what_was_registered_and_ignores_trivial_strings() {
        register("  gho_registry_test_secret\n");
        register("ab");
        let line = redact("auth gho_registry_test_secret ab");
        assert_eq!(line, "auth [redacted] ab");
    }
}
