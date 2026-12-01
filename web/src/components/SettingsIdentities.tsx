import { useState, type ReactNode } from "react";
import type { AuthPayload, IdentityPayload } from "@purr/api-types";
import { css } from "styled-system/css";

import { Badge, Button, HStack, ListRow, Spacer, Stack, Text } from "@/ui";
import { post } from "../api.ts";
import { useAuth } from "../queries.ts";
import { useAuthMutation, useKeychainRetry } from "../queries/auth.ts";
import { rereadActing } from "../queries/acting.ts";
import { authIdentityKey, runExclusive, useInflight } from "../lib/inflight.ts";
import { SOURCE_NAME } from "../lib/identitySource.ts";
import { getMultiIdentityLazy, IdentityUiBoundary } from "./multiIdentityLazy.tsx";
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

const linkClass = css({
  color: "accent",
  textDecoration: "none",
  fontSize: "caption",
  "&:hover": {
    textDecoration: "underline",
  },
});

const identityCopy = (identity: IdentityPayload): ReactNode => {
  const login = `@${identity.login}`;
  switch (identity.source) {
    case "gh":
      return `purr uses GitHub CLI's sign-in for ${login}. Disconnecting stops purr using it; GitHub CLI stays signed in.`;
    case "app":
      return (
        <>
          purr's own sign-in for {login}. Disconnecting deletes it from your keychain.{" "}
          <a
            href="https://github.com/settings/applications"
            target="_blank"
            rel="noreferrer"
            className={linkClass}
          >
            Revoke purr's app access on GitHub
          </a>
        </>
      );
    case "token":
    default:
      return `A personal access token you pasted for ${login}. Disconnecting deletes it from your keychain.`;
  }
};

/**
 * The identity's SAML orgs it has not authorized, with Authorize and Check
 * again. The server sends `needsAuthorising` only with two or more identities,
 * so with one the multi-identity chunk is never loaded here.
 */
const NeedsAuthorising = ({ identity }: { identity: IdentityPayload }): ReactNode => {
  if ((identity.needsAuthorising?.length ?? 0) === 0) return null;
  const lazyUi = getMultiIdentityLazy();
  return (
    <IdentityUiBoundary lazyId={lazyUi.id}>
      <lazyUi.IdentityReachActions identity={identity} />
    </IdentityUiBoundary>
  );
};

const IdentityRow = ({ identity }: { identity: IdentityPayload }): ReactNode => {
  const activate = useAuthMutation(
    () => post<AuthPayload>("/api/auth/identities/activate", { userId: identity.userId }),
    (_previous, data) => data,
  );
  const remove = useAuthMutation(
    () => post<AuthPayload>("/api/auth/identities/remove", { userId: identity.userId }),
    (_previous, data) => data,
  );
  const activateKey = authIdentityKey("activate", identity.userId);
  const removeKey = authIdentityKey("remove", identity.userId);
  const activateBusy = useInflight(activateKey);
  const removeBusy = useInflight(removeKey);
  const [error, setError] = useState<string | null>(null);

  const run = async (key: string, mutate: () => Promise<unknown>, fallback: string) => {
    setError(null);
    try {
      await runExclusive(key, async () => {
        await mutate();
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : fallback);
    }
  };

  return (
    <Stack gap="2">
      <ListRow as="div" hoverTone="sunken">
        <Stack gap="1">
          <Text as="strong" size="body" weight="semibold">
            @{identity.login}
          </Text>
          <Text as="span" size="caption" tone="muted">
            via {SOURCE_NAME[identity.source]}
          </Text>
        </Stack>
        <Spacer />
        {(identity.needsAuthorising?.length ?? 0) > 0 && (
          <Badge tone="warning">Needs authorization</Badge>
        )}
        {identity.status === "active" ? (
          <Badge tone="accent">Active</Badge>
        ) : identity.status === "needs-sign-in" ? (
          <Badge tone="warning">Needs sign-in</Badge>
        ) : (
          <Button
            aria-label={`Use @${identity.login}`}
            aria-busy={activateBusy || undefined}
            onClick={() =>
              void run(activateKey, () => activate.mutateAsync(), "Failed to switch identity")
            }
          >
            <ButtonProgress busy={activateBusy} idleLabel="Use" busyLabel="Switching…" />
          </Button>
        )}
        <Button
          variant="ghost"
          aria-label={`Disconnect @${identity.login}`}
          aria-busy={removeBusy || undefined}
          onClick={() =>
            void run(
              removeKey,
              // Tabs the removed identity served are re-routed on the server:
              // idle ones learn it now, not at their next write.
              () => remove.mutateAsync().then(rereadActing),
              "Failed to disconnect",
            )
          }
        >
          <ButtonProgress busy={removeBusy} idleLabel="Disconnect" busyLabel="Disconnecting…" />
        </Button>
      </ListRow>
      <Text as="div" size="caption" tone="muted">
        {identityCopy(identity)}
      </Text>
      <NeedsAuthorising identity={identity} />
      {error && (
        <Text as="div" size="caption" tone="danger" role="alert">
          {error}
        </Text>
      )}
      {identity.status === "needs-sign-in" && <SignInOptions variant="settings" />}
    </Stack>
  );
};

export const SettingsIdentities = (): ReactNode => {
  const [adding, setAdding] = useState(false);
  const {
    retry: handleRetryKeychain,
    busy: keychainBusy,
    error: keychainError,
  } = useKeychainRetry({ onSuccess: () => setAdding(false) });
  const auth = useAuth().data;
  const identities = auth?.identities ?? [];

  return (
    <section className={sectionClass} aria-label="GitHub identities">
      <div role="heading" aria-level={3} className={sectionTitleClass}>
        GitHub identities
      </div>

      {identities.length === 0 && (
        <Text as="div" size="caption" tone="muted">
          Not signed in to GitHub.
        </Text>
      )}

      {auth?.warning && (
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

      {auth?.credentialStorage === "file" && (
        <Text as="div" size="caption" tone="muted">
          Credential stored in a file (system keychain unavailable).
        </Text>
      )}

      {identities.map((identity) => (
        <IdentityRow key={identity.userId} identity={identity} />
      ))}

      {identities.length > 0 && (
        <HStack gap="4">
          <Button variant="ghost" onClick={() => setAdding(!adding)}>
            {adding ? "Hide options" : "Add identity"}
          </Button>
        </HStack>
      )}
      {(adding || identities.length === 0) && (
        <Stack gap="4">
          <Text as="div" size="caption" tone="muted">
            The identity you add becomes the active one.
          </Text>
          <SignInOptions variant="settings" onSuccess={() => setAdding(false)} />
        </Stack>
      )}
    </section>
  );
};
