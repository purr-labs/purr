// "Keep this credential source?" (spec §13). A legacy gh-based install
// starts with its identity unconfirmed: reads work, but the server refuses
// every write with 409 `account-unconfirmed` until the user keeps the source
// or chooses another. Two surfaces ask the same question:
//
// - the banner under the toolbar, for as long as the live `auth` query says
//   unconfirmed. A confirmation from another window hides it here when this
//   window's `auth` query next refetches (a live query refetches when the
//   window regains focus). No dismiss and nothing persisted, because the
//   answer lives on the server;
// - the dialog, opened by `api()` when a write is refused (see
//   `awaitIdentityConfirmation` in store.ts), which then retries that write.
//   A PR write asks about that PR's tab identity, by login, when another
//   identity than the active one serves it; the banner stays about the
//   active identity of the server the view on screen is of.
import { memo, useEffect, useId, useRef, useState, type ReactNode } from "react";
import type { AuthPayload, PrActingPayload, PrLocated } from "@purr/api-types";

import { Button, Flex, Sheet, SheetHead, Stack, Text } from "@/ui";
import { post, setUnconfirmedWriteHandler } from "../api.ts";
import { defaultRevisionOf, subscribeAccountRevision } from "../lib/hostRevisions.ts";
import { failureToast } from "../actions.ts";
import {
  authPath,
  useAuth,
  useAuthMutation,
  useScreenAuth,
  useScreenNeedsNoAccount,
} from "../queries/auth.ts";
import { actingKey } from "../queries/acting.ts";
import { queryClient } from "../queryClient.ts";
import {
  awaitIdentityConfirmation,
  type ConfirmIdentity,
  openExclusiveModal,
  type PendingConfirmation,
  settleIdentityConfirmation,
  useUi,
} from "../store.ts";
import { SOURCE_NAME } from "../lib/identitySource.ts";
import {
  identityBannerActionsClass,
  identityBannerClass,
  identitySheetClass,
  identitySheetHeadClass,
  identitySheetTitleClass,
} from "./identityNoticeStyles.ts";
import { ButtonProgress } from "./Spinner.tsx";

/**
 * Names the identity asked about (the active one unless a PR tab's other
 * identity is named) and the source it is signed in through.
 */
const sourceLine = (auth: AuthPayload, identity: ConfirmIdentity | null = null): string => {
  const asked =
    identity === null
      ? auth.identities.find((entry) => entry.status === "active")
      : auth.identities.find((entry) => entry.identityKey === identity.identityKey);
  const source = asked?.source ?? (identity === null ? auth.source : null);
  const via = source === null ? "" : `, signed in via ${SOURCE_NAME[source]}`;
  const login = identity === null ? (auth.login ?? "") : identity.login;
  return `purr is using @${login} for ${auth.host}${via}.`;
};

/**
 * Keep: confirms the source of `identity` (the active identity when null) on the server `auth` is
 * of. `POST …/auth/confirm` is a write of the server's own: it carries its default account's
 * revision, never a PR's.
 */
const useKeepSource = (auth: AuthPayload | undefined, identity: ConfirmIdentity | null = null) => {
  const host = auth?.host;
  const identities = auth?.identities ?? [];
  const identityKey =
    identity?.identityKey ?? identities.find((entry) => entry.status === "active")?.identityKey;
  const keep = useAuthMutation(host, () =>
    post<AuthPayload>(authPath(host, "confirm"), { identityKey }),
  );
  return { canKeep: identityKey !== undefined && !keep.isPending, keep };
};

/**
 * Whom a write refused for an unconfirmed source asks about: the PR's tab
 * identity when another identity than the default serves the PR (its acting
 * revision is not `host`'s default's), else the active identity (null), so one
 * identity asks exactly as before tabs had identities.
 */
const confirmIdentityOf = (pr: PrLocated | null, host: string | null): ConfirmIdentity | null => {
  if (pr === null) return null;
  const acting = queryClient.getQueryData<PrActingPayload>(actingKey(pr));
  if (!acting || acting.identityKey === null || acting.login === null) return null;
  if (host !== null && acting.revision === defaultRevisionOf(host)) return null;
  return { identityKey: acting.identityKey, login: acting.login };
};

const askAboutPr = (pr: PrLocated | null, host: string | null): Promise<boolean> =>
  awaitIdentityConfirmation(confirmIdentityOf(pr, host), host);

const chooseAnother = (): void => openExclusiveModal("settings");

/**
 * Memoized, with no props: it renders from its own queries only, and the app
 * root above it re-renders on every PR navigation. Each re-render handed its
 * Keep write's observer fresh options, which TanStack announces to every
 * mutation-cache listener: work run on every navigation for as long as the
 * banner shows, and heap the app kept for it.
 */
const ConfirmBannerInner = ({ auth }: { auth: AuthPayload }): ReactNode => {
  const { canKeep, keep } = useKeepSource(auth);
  return (
    <div role="status" className={identityBannerClass}>
      <Text as="span" size="caption">
        {sourceLine(auth)}
      </Text>
      <div className={identityBannerActionsClass}>
        <Button
          size="sm"
          disabled={!canKeep}
          onClick={() => {
            keep
              .mutateAsync()
              .catch((error: unknown) => failureToast("Couldn't keep this account", error));
          }}
        >
          <ButtonProgress busy={keep.isPending} idleLabel="Keep" busyLabel="Keeping…" />
        </Button>
        <Button variant="ghost" size="sm" onClick={chooseAnother}>
          Choose another
        </Button>
      </div>
    </div>
  );
};

export const IdentityConfirmBanner = memo(function IdentityConfirmBanner(): ReactNode {
  const auth = useScreenAuth();
  // A change that needs no account is read through none: the account's source is not its
  // question. A tab still opening keeps the banner: its own load brings the ref that says.
  const needsNoAccount = useScreenNeedsNoAccount();
  // Only an explicit `false` asks: a payload without the field (an older server) has
  // nothing to confirm. Read as `unknown`, since the type says the field is always there.
  const confirmed: unknown = auth?.confirmed;
  if (auth?.state !== "signed-in" || confirmed !== false || needsNoAccount) return null;
  return <ConfirmBannerInner auth={auth} />;
});

/** Mounted only while a write waits, so each refusal starts with a clean error line. */
const ConfirmSheet = ({ pending }: { pending: PendingConfirmation }): ReactNode => {
  const { identity, host } = pending;
  const auth = useAuth(host ?? undefined).data;
  const { canKeep, keep } = useKeepSource(auth, identity);
  const [error, setError] = useState<string | null>(null);
  const titleId = useId();
  const keepRef = useRef<HTMLButtonElement>(null);

  const onKeep = async (): Promise<void> => {
    setError(null);
    try {
      await keep.mutateAsync();
      settleIdentityConfirmation(true, pending);
    } catch (caught: unknown) {
      // The write stays pending: the user can try again, choose another, or close.
      setError(caught instanceof Error ? caught.message : "Couldn't keep this account");
    }
  };

  return (
    <Sheet
      open
      onOpenChange={(open) => {
        if (!open) settleIdentityConfirmation(false, pending);
      }}
      backdrop
      trap="manual"
      variant="settings"
      aria-labelledby={titleId}
      aria-modal="true"
      initialFocus={keepRef}
      className={identitySheetClass}
    >
      <SheetHead
        title={
          <div id={titleId} role="heading" aria-level={2} className={identitySheetTitleClass}>
            Confirm your GitHub account
          </div>
        }
        onClose={() => settleIdentityConfirmation(false, pending)}
        className={identitySheetHeadClass}
      />
      <Stack gap="6" css={{ paddingInline: "6" }}>
        <Stack gap="4">
          <Text as="div">{auth ? sourceLine(auth, identity) : null}</Text>
          {error !== null && (
            <Text as="div" size="caption" tone="danger" role="alert">
              {error}
            </Text>
          )}
        </Stack>
        <Flex align="center" justify="flex-end" wrap="wrap" css={{ gap: "4" }}>
          <Button
            onClick={() => {
              settleIdentityConfirmation(false, pending);
              chooseAnother();
            }}
          >
            Choose another
          </Button>
          <Button ref={keepRef} variant="primary" disabled={!canKeep} onClick={() => void onKeep()}>
            <ButtonProgress busy={keep.isPending} idleLabel="Keep" busyLabel="Keeping…" />
          </Button>
        </Flex>
      </Stack>
    </Sheet>
  );
};

export const IdentityConfirmDialog = (): ReactNode => {
  const pending = useUi((state) => state.pendingConfirmation);
  // While mounted, this dialog is what answers a write refused for an
  // unconfirmed source. A pending answer belongs to the account that was
  // refused: its server's default account changing closes a question about that
  // account and discards its writes (AGENTS.md §6.1); a PR tab's other
  // identity is not the default account, and its write is discarded anyway if
  // its PR's revision moves (`retryAfterConfirmation`). Unmounting leaves
  // nothing to ask.
  useEffect(() => {
    const unregister = setUnconfirmedWriteHandler(askAboutPr);
    const unsubscribe = subscribeAccountRevision((moved) => {
      const current = useUi.getState().pendingConfirmation;
      if (current?.identity === null && (current.host === null || moved.includes(current.host))) {
        settleIdentityConfirmation(false, current);
      }
    });
    return () => {
      unregister();
      unsubscribe();
      settleIdentityConfirmation(false);
    };
  }, []);
  return pending ? (
    <ConfirmSheet
      key={pending.identity?.identityKey ?? `default account of ${pending.host ?? ""}`}
      pending={pending}
    />
  ) : null;
};
