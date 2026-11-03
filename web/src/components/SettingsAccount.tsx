import { useCallback, useState, type ReactNode } from "react";
import type { AuthPayload } from "@purr/api-types";
import { post } from "../api.ts";
import { useAuth } from "../queries.ts";
import { useAuthMutation, useKeychainRetry } from "../queries/auth.ts";
import { authSignOutKey, runExclusive, useInflight } from "../lib/inflight.ts";
import { ButtonProgress } from "./Spinner.tsx";
import { SignInOptions } from "./SignInOptions.tsx";
import styles from "./SettingsModal.module.css";

export const SettingsAccount = (): ReactNode => {
  const signOut = useAuthMutation(
    () => post<AuthPayload>("/api/auth/sign-out"),
    (_previous, data) => data,
  );
  const [showChangeSource, setShowChangeSource] = useState(false);
  const handleSuccess = useCallback(() => {
    setShowChangeSource(false);
  }, []);
  const {
    retry: handleRetryKeychain,
    busy: keychainBusy,
    error: keychainError,
  } = useKeychainRetry({ onSuccess: handleSuccess });
  const authQueryResult = useAuth();
  const auth = authQueryResult.data;

  const [signOutError, setSignOutError] = useState<string | null>(null);
  const signOutBusy = useInflight(authSignOutKey);

  const handleSignOut = async (): Promise<void> => {
    setSignOutError(null);
    try {
      await runExclusive(authSignOutKey, async () => {
        await signOut.mutateAsync();
      });
    } catch (err) {
      setSignOutError(err instanceof Error ? err.message : "Failed to sign out");
    }
  };

  const sourceLabel =
    auth?.source === "gh"
      ? "GitHub CLI"
      : auth?.source === "app"
        ? "GitHub app"
        : auth?.source === "token"
          ? "personal access token"
          : "unknown source";

  return (
    <section className={styles["settings-section"]} aria-label="GitHub account">
      <h3>GitHub account</h3>

      {auth?.state === "signed-in" ? (
        <div className={styles["account-signed-in"]}>
          <p className={styles["settings-hint"]}>
            <strong>@{auth.login}</strong> via {sourceLabel}
          </p>

          {auth.warning && (
            <>
              <p className={styles["settings-hint"]} role="status">
                {auth.warning}
              </p>
              {auth.keychainRetry && (
                <div className={styles["account-actions"]}>
                  <button
                    type="button"
                    className="btn"
                    aria-busy={keychainBusy || undefined}
                    onClick={() => void handleRetryKeychain()}
                  >
                    <ButtonProgress
                      busy={keychainBusy}
                      idleLabel="Try again"
                      busyLabel="Waiting for the keychain…"
                    />
                  </button>
                </div>
              )}
              {keychainError && (
                <p className={styles["settings-error"]} role="alert">
                  {keychainError}
                </p>
              )}
            </>
          )}

          {auth.credentialStorage === "file" && (
            <p className={styles["settings-hint"]}>
              Credential stored in a file (system keychain unavailable).
            </p>
          )}

          {auth.source === "app" && (
            <p className={styles["settings-hint"]}>
              <a
                href="https://github.com/settings/applications"
                target="_blank"
                rel="noreferrer"
                className={styles["settings-link"]}
              >
                Revoke purr's app access on GitHub
              </a>
            </p>
          )}

          <div className={styles["account-actions"]}>
            <button
              type="button"
              className="btn"
              aria-busy={signOutBusy || undefined}
              onClick={() => void handleSignOut()}
            >
              <ButtonProgress busy={signOutBusy} idleLabel="Sign out" busyLabel="Signing out…" />
            </button>
            <button
              type="button"
              className="btn btn-ghost"
              onClick={() => setShowChangeSource(!showChangeSource)}
            >
              {showChangeSource ? "Hide options" : "Change source"}
            </button>
          </div>
          {signOutError && (
            <p className={styles["settings-error"]} role="alert">
              {signOutError}
            </p>
          )}
          <p className={styles["settings-hint"]}>
            {auth.source === "gh"
              ? "Stops using your GitHub CLI login. The CLI stays signed in; purr won't use it again until you choose a source."
              : `Deletes the login purr stored for @${auth.login}. Your GitHub CLI login is untouched.`}
          </p>
        </div>
      ) : (
        <p className={styles["settings-hint"]}>Not signed in to GitHub.</p>
      )}

      {(showChangeSource || auth?.state !== "signed-in") && (
        <div className={styles["account-options-wrapper"]}>
          <SignInOptions variant="settings" onSuccess={handleSuccess} />
        </div>
      )}
    </section>
  );
};
