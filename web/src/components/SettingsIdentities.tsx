import { useContext, useState, type ReactNode } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { type AuthPayload, type IdentityPayload } from "@purr/api-types";
import { css, cva } from "styled-system/css";

import {
  Badge,
  Button,
  HStack,
  ListRow,
  PopoverPopup,
  PopoverPortal,
  PopoverPositioner,
  PopoverRoot,
  PopoverTrigger,
  Spacer,
  Stack,
  Text,
} from "@/ui";
import { HostReadScope } from "../lib/readScope.tsx";
import { post } from "../api.ts";
import { useAuth } from "../queries.ts";
import { authPath, useAuthMutation, useKeychainRetry } from "../queries/auth.ts";
import { AccountsContext, useSettingsHost } from "../queries/hosts.ts";
import { rereadActing } from "../queries/acting.ts";
import { browsePrefix } from "../queries/keys.ts";
import { authIdentityKey, runExclusive, useInflight } from "../lib/inflight.ts";
import { SOURCE_NAME } from "../lib/identitySource.ts";
import { getMultiIdentityLazy, IdentityUiBoundary } from "./multiIdentityLazy.tsx";
import { ButtonProgress } from "./Spinner.tsx";
import { SignInOptions } from "./SignInOptions.tsx";

const identityDotRecipe = cva({
  base: {
    display: "inline-block",
    flex: "none",
    width: "[8px]",
    height: "[8px]",
    borderRadius: "full",
  },
  variants: {
    tone: {
      blue: { background: "tabGroup.blue" },
      purple: { background: "tabGroup.purple" },
      teal: { background: "tabGroup.teal" },
      amber: { background: "tabGroup.amber" },
      coral: { background: "tabGroup.coral" },
      pink: { background: "tabGroup.pink" },
    },
  },
});

const popoverLayerClass = css({
  zIndex: "popoverLayer",
});

const customizePopupClass = css({
  width: "[260px]",
  padding: "4",
});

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

/** A server's stored account, `host` being the server its section is about. */
interface IdentityOnHost {
  host: string | undefined;
  identity: IdentityPayload;
}

/**
 * The identity's SAML orgs it has not authorized, with Authorize and Check
 * again. The server sends `needsAuthorising` only with two or more identities,
 * so with one the multi-identity chunk is never loaded here.
 */
const NeedsAuthorising = ({ host, identity }: IdentityOnHost): ReactNode => {
  if ((identity.needsAuthorising?.length ?? 0) === 0) return null;
  const lazyUi = getMultiIdentityLazy();
  return (
    <IdentityUiBoundary lazyId={lazyUi.id}>
      <lazyUi.IdentityReachActions host={host} identity={identity} />
    </IdentityUiBoundary>
  );
};

/**
 * The Customize button and its popover. The label/colour editor is in the multi-identity chunk,
 * loaded when the popover first opens: a launch never loads it.
 */
const CustomizeIdentityPopover = ({
  host,
  identity,
  onError,
}: IdentityOnHost & { onError: (msg: string) => void }): ReactNode => {
  const [open, setOpen] = useState(false);
  // Each opening mounts a fresh editor (drafts from the saved values); it stays through the
  // closing animation.
  const [opening, setOpening] = useState(0);
  const lazyUi = getMultiIdentityLazy();
  const close = (): void => setOpen(false);
  const handleOpenChange = (next: boolean): void => {
    if (next) setOpening((n) => n + 1);
    setOpen(next);
  };

  return (
    <PopoverRoot open={open} onOpenChange={handleOpenChange}>
      <PopoverTrigger
        render={
          <Button variant="ghost" size="sm" aria-label={`Customize @${identity.login}`}>
            Customize
          </Button>
        }
      />
      <PopoverPortal>
        <PopoverPositioner side="bottom" align="end" sideOffset={6} className={popoverLayerClass}>
          <PopoverPopup tone="pop" className={customizePopupClass} data-identity-customize="">
            {opening > 0 && (
              <IdentityUiBoundary lazyId={lazyUi.id} onLoadError={close}>
                <lazyUi.IdentityCustomizeForm
                  key={opening}
                  host={host}
                  identity={identity}
                  onClose={close}
                  onError={onError}
                />
              </IdentityUiBoundary>
            )}
          </PopoverPopup>
        </PopoverPositioner>
      </PopoverPortal>
    </PopoverRoot>
  );
};

const IdentityRow = ({ host, identity }: IdentityOnHost): ReactNode => {
  const activate = useAuthMutation(host, () =>
    post<AuthPayload>(authPath(host, "identities/activate"), { identityKey: identity.identityKey }),
  );
  const client = useQueryClient();
  const remove = useAuthMutation(host, () =>
    post<AuthPayload>(authPath(host, "identities/remove"), { identityKey: identity.identityKey }),
  );
  const activateKey = authIdentityKey("activate", identity.identityKey);
  const removeKey = authIdentityKey("remove", identity.identityKey);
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

  const displayLabel = identity.label ?? null;

  return (
    <Stack gap="2">
      <ListRow as="div" hoverTone="sunken">
        <Stack gap="1">
          <HStack gap="2">
            {identity.color !== undefined && (
              <span
                aria-hidden="true"
                data-identity-dot={identity.color}
                className={identityDotRecipe({ tone: identity.color })}
              />
            )}
            {displayLabel !== null ? (
              <>
                <Text as="strong" size="body" weight="semibold">
                  {displayLabel}
                </Text>
                <Text as="span" size="caption" tone="muted">
                  (@{identity.login})
                </Text>
              </>
            ) : (
              <Text as="strong" size="body" weight="semibold">
                @{identity.login}
              </Text>
            )}
          </HStack>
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
        <CustomizeIdentityPopover
          host={host}
          identity={identity}
          onError={(msg) => setError(msg)}
        />
        <Button
          variant="ghost"
          aria-label={`Disconnect @${identity.login}`}
          aria-busy={removeBusy || undefined}
          onClick={() =>
            void run(
              removeKey,
              // Tabs the removed identity served are re-routed on the server:
              // idle ones learn it now, not at their next write. The PR lists
              // ask again too: the removed identity's rows leave them.
              () =>
                remove
                  .mutateAsync()
                  .then(() =>
                    Promise.all([
                      rereadActing(),
                      client.invalidateQueries({ queryKey: browsePrefix }),
                    ]),
                  ),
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
      <NeedsAuthorising host={host} identity={identity} />
      {error && (
        <Text as="div" size="caption" tone="danger" role="alert">
          {error}
        </Text>
      )}
      {identity.status === "needs-sign-in" && <SignInOptions host={host} variant="settings" />}
    </Stack>
  );
};

/** The accounts of `host`, which is named where there are several servers. */
const HostIdentities = ({ host }: { host: string | undefined }): ReactNode => {
  const several = (useContext(AccountsContext)?.hosts.length ?? 0) > 1;
  const named = several ? host : undefined;
  const title = named === undefined ? "GitHub identities" : `GitHub identities on ${named}`;
  const [adding, setAdding] = useState(false);
  const {
    retry: handleRetryKeychain,
    busy: keychainBusy,
    error: keychainError,
  } = useKeychainRetry(host, { onSuccess: () => setAdding(false) });
  const auth = useAuth(host).data;
  const identities = auth?.identities ?? [];

  return (
    <HostReadScope host={host}>
      <section className={sectionClass} aria-label={title}>
        <div role="heading" aria-level={3} className={sectionTitleClass}>
          {title}
        </div>

        {identities.length === 0 && (
          <Text as="div" size="caption" tone="muted">
            Not signed in to {named ?? "GitHub"}.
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
          <IdentityRow key={identity.identityKey} host={host} identity={identity} />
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
            <SignInOptions host={host} variant="settings" onSuccess={() => setAdding(false)} />
          </Stack>
        )}
      </section>
    </HostReadScope>
  );
};

/** Whatever is open or typed in the section is for its server, so another server starts afresh. */
export const SettingsIdentities = (): ReactNode => {
  const host = useSettingsHost();
  return <HostIdentities key={host} host={host} />;
};
