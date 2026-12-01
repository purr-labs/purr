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
import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import type { AuthPayload } from "@purr/api-types";
import { css } from "styled-system/css";

import { Button, Flex, Sheet, SheetHead, Stack, Text } from "@/ui";
import { post, setUnconfirmedWriteHandler, subscribeAccountRevision } from "../api.ts";
import { failureToast } from "../actions.ts";
import { useAuth } from "../queries.ts";
import { useAuthMutation } from "../queries/auth.ts";
import {
  awaitIdentityConfirmation,
  openExclusiveModal,
  settleIdentityConfirmation,
  useUi,
} from "../store.ts";
import { SOURCE_NAME } from "../lib/identitySource.ts";
import { ButtonProgress } from "./Spinner.tsx";

const bannerClass = css({
  display: "flex",
  alignItems: "center",
  justifyContent: "space-between",
  flexWrap: "wrap",
  gap: "4",
  paddingBlock: "4",
  paddingInline: "4.5",
  background: "[color-mix(in srgb, {colors.accent} 9%, {colors.bg.sunken})]",
  borderBottomWidth: "1px",
  borderBottomStyle: "solid",
  borderBottomColor: "hairline",
  fontSize: "caption",
  lineHeight: "[1.4]",
  color: "text",
  flex: "none",
});

const actionsGroupClass = css({
  display: "flex",
  alignItems: "center",
  gap: "2",
  flex: "none",
});

const sheetClass = css({
  "&[data-surface='sheet']": {
    paddingInline: "0",
  },
});

const sheetHeadClass = css({
  "[data-surface='sheet'] > &": {
    paddingInline: "6",
  },
});

const dialogTitleClass = css({
  fontSize: "body",
  fontWeight: "semibold",
});

/** Names the active identity and the source it is signed in through. */
const sourceLine = (auth: AuthPayload): string => {
  const source =
    auth.identities.find((identity) => identity.status === "active")?.source ?? auth.source;
  const via = source === null ? "" : `, signed in via ${SOURCE_NAME[source]}`;
  return `purr is using @${auth.login ?? ""} for ${auth.host}${via}.`;
};

/** The auth payload, and Keep: confirms the active identity's source on the server. */
const useKeepSource = () => {
  const auth = useAuth().data;
  const identities = auth?.identities ?? [];
  const userId = identities.find((identity) => identity.status === "active")?.userId;
  const keep = useAuthMutation(
    () => post<AuthPayload>("/api/auth/confirm", { userId }),
    (_previous, data) => data,
  );
  return { auth, canKeep: userId !== undefined && !keep.isPending, keep };
};

const chooseAnother = (): void => openExclusiveModal("settings");

export const IdentityConfirmBanner = (): ReactNode => {
  const { auth, canKeep, keep } = useKeepSource();
  // Only an explicit `false` asks: a payload without the field (an older server) has
  // nothing to confirm. Read as `unknown`, since the type says the field is always there.
  const confirmed: unknown = auth?.confirmed;
  if (auth?.state !== "signed-in" || confirmed !== false) return null;

  return (
    <div role="status" className={bannerClass}>
      <Text as="span" size="caption">
        {sourceLine(auth)}
      </Text>
      <div className={actionsGroupClass}>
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

/** Mounted only while a write waits, so each refusal starts with a clean error line. */
const ConfirmSheet = (): ReactNode => {
  const { auth, canKeep, keep } = useKeepSource();
  const [error, setError] = useState<string | null>(null);
  const titleId = useId();
  const keepRef = useRef<HTMLButtonElement>(null);

  const onKeep = async (): Promise<void> => {
    setError(null);
    try {
      await keep.mutateAsync();
      settleIdentityConfirmation(true);
    } catch (caught: unknown) {
      // The write stays pending: the user can try again, choose another, or close.
      setError(caught instanceof Error ? caught.message : "Couldn't keep this account");
    }
  };

  return (
    <Sheet
      open
      onOpenChange={(open) => {
        if (!open) settleIdentityConfirmation(false);
      }}
      backdrop
      trap="manual"
      variant="settings"
      aria-labelledby={titleId}
      aria-modal="true"
      initialFocus={keepRef}
      className={sheetClass}
    >
      <SheetHead
        title={
          <div id={titleId} role="heading" aria-level={2} className={dialogTitleClass}>
            Confirm your GitHub account
          </div>
        }
        onClose={() => settleIdentityConfirmation(false)}
        className={sheetHeadClass}
      />
      <Stack gap="6" css={{ paddingInline: "6" }}>
        <Stack gap="4">
          <Text as="div">{auth ? sourceLine(auth) : null}</Text>
          {error !== null && (
            <Text as="div" size="caption" tone="danger" role="alert">
              {error}
            </Text>
          )}
        </Stack>
        <Flex align="center" justify="flex-end" wrap="wrap" css={{ gap: "4" }}>
          <Button
            onClick={() => {
              settleIdentityConfirmation(false);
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
  const open = useUi((state) => state.pendingConfirmation !== null);
  // While mounted, this dialog is what answers a write refused for an
  // unconfirmed source. A pending answer belongs to the account that was
  // refused: any account change closes it and discards its writes
  // (AGENTS.md §6.1), and so does unmounting, which leaves nothing to ask.
  useEffect(() => {
    const unregister = setUnconfirmedWriteHandler(awaitIdentityConfirmation);
    const unsubscribe = subscribeAccountRevision(() => settleIdentityConfirmation(false));
    return () => {
      unregister();
      unsubscribe();
      settleIdentityConfirmation(false);
    };
  }, []);
  return open ? <ConfirmSheet /> : null;
};
