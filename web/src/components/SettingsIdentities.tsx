import { useState, type ReactNode } from "react";
import { useQueryClient } from "@tanstack/react-query";
import {
  IDENTITY_TONES,
  MAX_IDENTITY_LABEL_LENGTH,
  type AuthPayload,
  type IdentityPayload,
  type IdentityTone,
} from "@purr/api-types";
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
  TextInput,
} from "@/ui";
import { post } from "../api.ts";
import { useAuth } from "../queries.ts";
import { useAuthMutation, useKeychainRetry } from "../queries/auth.ts";
import { rereadActing } from "../queries/acting.ts";
import { browsePrefix } from "../queries/keys.ts";
import { authIdentityKey, runExclusive, useInflight } from "../lib/inflight.ts";
import { SOURCE_NAME } from "../lib/identitySource.ts";
import { getMultiIdentityLazy, IdentityUiBoundary } from "./multiIdentityLazy.tsx";
import { ButtonProgress } from "./Spinner.tsx";
import { SignInOptions } from "./SignInOptions.tsx";

const TONE_LABELS: Record<IdentityTone, string> = {
  purple: "Purple",
  teal: "Teal",
  pink: "Pink",
  amber: "Amber",
  coral: "Coral",
  blue: "Blue",
};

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

const swatchRecipe = cva({
  base: {
    width: "[20px]",
    height: "[20px]",
    borderRadius: "full",
    border: "[2px solid transparent]",
    cursor: "pointer",
    padding: "0",
    flex: "none",
    transition: "[transform 120ms ease, box-shadow 120ms ease]",
    "&:hover": {
      transform: "scale(1.1)",
    },
    "&:focus-visible": {
      outline: "[2px solid {colors.accent}]",
      outlineOffset: "1",
    },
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
    selected: {
      true: {
        boxShadow: "[0 0 0 2px {colors.bg.sunken}, 0 0 0 3.5px {colors.text}]",
      },
      false: {},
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

const CustomizeIdentityPopover = ({
  identity,
  onError,
}: {
  identity: IdentityPayload;
  onError: (msg: string) => void;
}): ReactNode => {
  const [open, setOpen] = useState(false);
  const [labelDraft, setLabelDraft] = useState(identity.label ?? "");
  const [colorDraft, setColorDraft] = useState<IdentityTone>(identity.color ?? "purple");
  const [busy, setBusy] = useState(false);

  const saveProfile = useAuthMutation(
    () =>
      post<AuthPayload>("/api/auth/identities/profile", {
        userId: identity.userId,
        label: labelDraft.trim() || null,
        color: colorDraft,
      }),
    (_previous, data) => data,
  );

  const handleOpenChange = (next: boolean): void => {
    if (next) {
      setLabelDraft(identity.label ?? "");
      setColorDraft(identity.color ?? "purple");
    }
    setOpen(next);
  };

  const handleSave = async (): Promise<void> => {
    if (busy) return;
    setBusy(true);
    try {
      await saveProfile.mutateAsync();
      await rereadActing();
      setOpen(false);
    } catch (err) {
      onError(err instanceof Error ? err.message : "Failed to save identity customization");
    } finally {
      setBusy(false);
    }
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
            <Stack gap="4">
              <Stack gap="1">
                <Text as="span" size="caption" weight="medium" tone="muted">
                  Label
                </Text>
                <TextInput
                  size="sm"
                  aria-label="Identity label"
                  placeholder="e.g. Work, Personal"
                  maxLength={MAX_IDENTITY_LABEL_LENGTH}
                  value={labelDraft}
                  onChange={(e) => setLabelDraft(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") {
                      e.preventDefault();
                      void handleSave();
                    }
                  }}
                />
              </Stack>
              <Stack gap="2">
                <Text as="span" size="caption" weight="medium" tone="muted">
                  Color
                </Text>
                <HStack gap="3" role="radiogroup" aria-label="Identity color">
                  {IDENTITY_TONES.map((tone) => (
                    <button
                      key={tone}
                      type="button"
                      role="radio"
                      aria-checked={colorDraft === tone}
                      aria-label={TONE_LABELS[tone]}
                      data-identity-swatch={tone}
                      className={swatchRecipe({ tone, selected: colorDraft === tone })}
                      onClick={() => setColorDraft(tone)}
                    />
                  ))}
                </HStack>
              </Stack>
              <HStack gap="2">
                <Spacer />
                <Button variant="ghost" size="sm" onClick={() => setOpen(false)} disabled={busy}>
                  Cancel
                </Button>
                <Button
                  variant="primary"
                  size="sm"
                  aria-busy={busy || undefined}
                  disabled={busy}
                  onClick={() => void handleSave()}
                >
                  <ButtonProgress busy={busy} idleLabel="Save" busyLabel="Saving…" />
                </Button>
              </HStack>
            </Stack>
          </PopoverPopup>
        </PopoverPositioner>
      </PopoverPortal>
    </PopoverRoot>
  );
};

const IdentityRow = ({ identity }: { identity: IdentityPayload }): ReactNode => {
  const activate = useAuthMutation(
    () => post<AuthPayload>("/api/auth/identities/activate", { userId: identity.userId }),
    (_previous, data) => data,
  );
  const client = useQueryClient();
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
        <CustomizeIdentityPopover identity={identity} onError={(msg) => setError(msg)} />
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
