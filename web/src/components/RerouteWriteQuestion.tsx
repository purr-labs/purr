// "Post as @octocat?" (spec §8.2). A tab whose identity was removed or became
// unusable is re-routed by the server to another identity, and its first
// content write is refused with 409 `identity-rerouted` until the user says
// who posts. `api()` asks through this question (see `awaitRerouteAnswer` in
// store.ts), once per PR, with every concurrent write of the PR waiting on the
// same answer:
//
// - Post as @new keeps the new identity (`PUT …/acting` with the bound id),
//   and the write is retried once, under its original revision;
// - Switch to … switches the tab, and the write is discarded, never
//   re-routed (AGENTS.md §6);
// - Cancel discards the write.
//
// The copy and the anatomy follow the source confirmation dialog
// (`IdentityConfirmDialog`): the same sheet, title and action row, with
// "Switch to …" shared with the re-route notice (`SwitchIdentityAction`).
import { useEffect, useId, useRef, useState, type ReactNode } from "react";

import { Button, Flex, Sheet, SheetHead, Stack, Text } from "@/ui";
import { setReroutedWriteHandler } from "../api.ts";
import { useActing, useSwitchActing } from "../queries/acting.ts";
import { awaitRerouteAnswer, type PendingReroute, settleRerouteAnswer, useUi } from "../store.ts";
import {
  identitySheetClass,
  identitySheetHeadClass,
  identitySheetTitleClass,
} from "./identityNoticeStyles.ts";
import { ButtonProgress } from "./Spinner.tsx";
import { SwitchIdentityAction } from "./TabIdentityNotice.tsx";

/** Mounted only while a write waits, so each question starts with a clean error line. */
const RerouteSheet = ({ pending }: { pending: PendingReroute }): ReactNode => {
  const { pr } = pending;
  const acting = useActing(pr);
  const switchActing = useSwitchActing(pr);
  const [error, setError] = useState<string | null>(null);
  const [choosing, setChoosing] = useState<string | null>(null);
  const titleId = useId();
  const postRef = useRef<HTMLButtonElement>(null);
  const login = acting?.login ?? null;
  const keepId = acting?.userId ?? null;
  const from = acting?.notice?.from.login ?? null;

  /** Sends the tab's identity choice; `post` is whether the waiting writes go. */
  const choose = async (userId: string, post: boolean): Promise<void> => {
    setError(null);
    setChoosing(userId);
    try {
      await switchActing.mutateAsync(userId);
      settleRerouteAnswer(post, pending);
    } catch (caught: unknown) {
      // The writes stay waiting: the user can try again, switch, or cancel.
      setError(caught instanceof Error ? caught.message : "Couldn't change this tab's identity");
    } finally {
      setChoosing(null);
    }
  };

  return (
    <Sheet
      open
      onOpenChange={(open) => {
        if (!open) settleRerouteAnswer(false, pending);
      }}
      backdrop
      trap="manual"
      variant="settings"
      aria-labelledby={titleId}
      aria-modal="true"
      initialFocus={postRef}
      className={identitySheetClass}
    >
      <SheetHead
        title={
          <div id={titleId} role="heading" aria-level={2} className={identitySheetTitleClass}>
            {login === null ? "Who posts this?" : `Post as @${login}?`}
          </div>
        }
        onClose={() => settleRerouteAnswer(false, pending)}
        className={identitySheetHeadClass}
      />
      <Stack gap="6" css={{ paddingInline: "6" }}>
        <Stack gap="4">
          {from !== null && <Text as="div">This tab was moved from @{from}.</Text>}
          {error !== null && (
            <Text as="div" size="caption" tone="danger" role="alert">
              {error}
            </Text>
          )}
        </Stack>
        <Flex align="center" justify="flex-end" wrap="wrap" css={{ gap: "4" }}>
          <Button variant="ghost" onClick={() => settleRerouteAnswer(false, pending)}>
            Cancel
          </Button>
          <SwitchIdentityAction
            choices={acting?.choices ?? []}
            busyUserId={choosing === keepId ? null : choosing}
            disabled={choosing === keepId && choosing !== null}
            onChoose={(userId) => void choose(userId, false)}
          />
          {keepId !== null && login !== null && (
            <Button
              ref={postRef}
              variant="primary"
              disabled={choosing !== null}
              onClick={() => void choose(keepId, true)}
            >
              <ButtonProgress
                busy={choosing === keepId}
                idleLabel={`Post as @${login}`}
                busyLabel="Posting…"
              />
            </Button>
          )}
        </Flex>
      </Stack>
    </Sheet>
  );
};

export const RerouteWriteQuestion = (): ReactNode => {
  const pending = useUi((state) => state.pendingReroute);
  // While mounted, this question is what answers a write refused because its
  // tab was re-routed. Unmounting leaves nothing to ask: the writes are
  // discarded.
  useEffect(() => {
    const unregister = setReroutedWriteHandler(awaitRerouteAnswer);
    return () => {
      unregister();
      settleRerouteAnswer(false);
    };
  }, []);
  return pending ? (
    <RerouteSheet
      key={`${pending.pr.owner}/${pending.pr.repo}#${pending.pr.number}`}
      pending={pending}
    />
  ) : null;
};
