import { useCallback, useState, type ReactNode } from "react";
import type { AuthPayload } from "@purr/api-types";
import { css } from "styled-system/css";

import { Button, HStack, Stack, Text } from "@/ui";
import { post } from "../api.ts";
import { useAuth } from "../queries.ts";
import { useAuthMutation, useKeychainRetry } from "../queries/auth.ts";
import { authSignOutKey, runExclusive, useInflight } from "../lib/inflight.ts";
import { ButtonProgress } from "./Spinner.tsx";
import { SignInOptions } from "./SignInOptions.tsx";

const sectionClass = css({
  display: "flex",
  flexDirection: "column",
  gap: "4",
});

const sectionTitleClass = css({
  fontSize: "caption",
  fontWeight: "semibold",
  color: "text.muted",
});

const accountLinkClass = css({
  color: "accent",
  textDecoration: "none",
  fontSize: "caption",
  "&:hover": {
    textDecoration: "underline",
  },
});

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
    <section className={sectionClass} aria-label="GitHub account">
      <div role="heading" aria-level={3} className={sectionTitleClass}>
        GitHub account
      </div>

      {auth?.state === "signed-in" ? (
        <Stack gap="4">
          <Text as="div" size="caption" tone="muted">
            <Text as="strong" size="caption" weight="semibold" tone="muted">
              @{auth.login}
            </Text>{" "}
            via {sourceLabel}
          </Text>

          {auth.warning && (
            <>
              <Text as="div" size="caption" tone="muted" role="status">
                {auth.warning}
              </Text>
              {auth.keychainRetry && (
                <HStack gap="4">
                  <Button
                    aria-busy={keychainBusy || undefined}
                    onClick={() => void handleRetryKeychain()}
                  >
                    <ButtonProgress
                      busy={keychainBusy}
                      idleLabel="Try again"
                      busyLabel="Waiting for the keychain…"
                    />
                  </Button>
                </HStack>
              )}
              {keychainError && (
                <Text as="div" size="caption" tone="danger" role="alert">
                  {keychainError}
                </Text>
              )}
            </>
          )}

          {auth.credentialStorage === "file" && (
            <Text as="div" size="caption" tone="muted">
              Credential stored in a file (system keychain unavailable).
            </Text>
          )}

          {auth.source === "app" && (
            <Text as="div" size="caption" tone="muted">
              <a
                href="https://github.com/settings/applications"
                target="_blank"
                rel="noreferrer"
                className={accountLinkClass}
              >
                Revoke purr's app access on GitHub
              </a>
            </Text>
          )}

          <HStack gap="4">
            <Button aria-busy={signOutBusy || undefined} onClick={() => void handleSignOut()}>
              <ButtonProgress busy={signOutBusy} idleLabel="Sign out" busyLabel="Signing out…" />
            </Button>
            <Button variant="ghost" onClick={() => setShowChangeSource(!showChangeSource)}>
              {showChangeSource ? "Hide options" : "Change source"}
            </Button>
          </HStack>
          {signOutError && (
            <Text as="div" size="caption" tone="danger" role="alert">
              {signOutError}
            </Text>
          )}
          <Text as="div" size="caption" tone="muted">
            {auth.source === "gh"
              ? "Stops using your GitHub CLI login. The CLI stays signed in; purr won't use it again until you choose a source."
              : `Deletes the login purr stored for @${auth.login}. Your GitHub CLI login is untouched.`}
          </Text>
        </Stack>
      ) : (
        <Text as="div" size="caption" tone="muted">
          Not signed in to GitHub.
        </Text>
      )}

      {(showChangeSource || auth?.state !== "signed-in") && (
        <Stack gap="4" css={{ paddingTop: "4" }}>
          <SignInOptions variant="settings" onSuccess={handleSuccess} />
        </Stack>
      )}
    </section>
  );
};
