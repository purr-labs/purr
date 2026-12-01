// "Post as @octocat?" (spec §8.2). A tab with an unanswered identity notice
// (a guess or a re-route) has its first content write refused with 409
// `identity-unanswered` until the user says who posts. `api()` asks through
// this question (see `awaitIdentityAnswer` in store.ts), once per PR, with
// every concurrent write of the PR waiting on the same answer:
//
// - Post as @new keeps the identity (`PUT …/acting` with the bound id),
//   and the write is retried once, under its original revision;
// - Switch to … switches the tab, and the write is discarded, never
//   re-routed (AGENTS.md §6);
// - Cancel discards the write.
//
// The sheet repeats the notice's sentence (who, moved from whom, and why).
// Remember (This tab, the repo, everything under its owner) goes with Post
// or Switch: the identity chosen is also remembered for that scope (spec §7).
// The scope labels come from the PR ref (presentation); the server owns the
// keys and their precedence. A scope the server could not write is told in a
// toast (`toastIfRememberRefused`); the answer itself landed.
//
// The copy and the anatomy follow the source confirmation dialog
// (`IdentityConfirmDialog`): the same sheet, title and action row, with
// "Switch to …" shared with the tab notice (`SwitchIdentityAction`).
import { useEffect, useId, useRef, useState, type ReactNode } from "react";

import type { RememberScope } from "@purr/api-types";
import { css } from "styled-system/css";
import { Button, Flex, Segmented, Sheet, SheetHead, Stack, Text } from "@/ui";
import { setUnansweredWriteHandler } from "../api.ts";
import { hasIdentityChoices, useActing, useSwitchActing } from "../queries/acting.ts";
import {
  awaitIdentityAnswer,
  type PendingIdentityQuestion,
  settleIdentityAnswer,
  useUi,
} from "../store.ts";
import {
  identityLabelLoginClass,
  identitySheetClass,
  identitySheetHeadClass,
  identitySheetTitleClass,
} from "./identityNoticeStyles.ts";
import { ButtonProgress } from "./Spinner.tsx";
import {
  IdentityNoticeText,
  SwitchIdentityAction,
  toastIfRememberRefused,
} from "./TabIdentityNotice.tsx";

/** How far the answer reaches: this tab only, or remembered for the repo or owner. */
type AnswerScope = "tab" | RememberScope;

/** A scope's label in the Remember control: one line, the full name as its tooltip. */
const scopeLabelClass = css({
  display: "block",
  maxWidth: "[168px]",
  overflow: "hidden",
  textOverflow: "ellipsis",
  whiteSpace: "nowrap",
});

const rememberRowClass = css({
  display: "flex",
  alignItems: "center",
  flexWrap: "wrap",
  columnGap: "3",
  rowGap: "2",
});

/**
 * Mounted only while a write waits, so each question starts with a clean
 * error line and its scope at This tab.
 */
const IdentityWriteSheet = ({ pending }: { pending: PendingIdentityQuestion }): ReactNode => {
  const { pr } = pending;
  const acting = useActing(pr);
  const switchActing = useSwitchActing(pr);
  const [error, setError] = useState<string | null>(null);
  const [choosing, setChoosing] = useState<string | null>(null);
  const [scope, setScope] = useState<AnswerScope>("tab");
  const titleId = useId();
  const postRef = useRef<HTMLButtonElement>(null);
  const login = acting?.login ?? null;
  const keepId = acting?.userId ?? null;
  const notice = acting?.notice ?? null;

  /** Sends the tab's identity choice; `post` is whether the waiting writes go. */
  const choose = async (userId: string, post: boolean): Promise<void> => {
    setError(null);
    setChoosing(userId);
    const remember = scope === "tab" ? undefined : scope;
    try {
      const answer = await switchActing.mutateAsync({ userId, remember });
      toastIfRememberRefused(pr, answer, remember);
      settleIdentityAnswer(post, pending);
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
        if (!open) settleIdentityAnswer(false, pending);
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
          <div
            id={titleId}
            role="heading"
            aria-level={2}
            title={login === null ? undefined : `Post as @${login}?`}
            aria-label={login === null ? undefined : `Post as @${login}?`}
            className={identitySheetTitleClass}
          >
            {login === null ? "Who posts this?" : <>Post as @{login}?</>}
          </div>
        }
        onClose={() => settleIdentityAnswer(false, pending)}
        className={identitySheetHeadClass}
      />
      <Stack gap="6" css={{ paddingInline: "6" }}>
        <Stack gap="4">
          {notice !== null && hasIdentityChoices(acting) && (
            <Text as="div">
              <IdentityNoticeText pr={pr} acting={acting} notice={notice} />
            </Text>
          )}
          <div className={rememberRowClass}>
            <Text as="span" size="caption" tone="muted" aria-hidden="true">
              Remember
            </Text>
            <Segmented<AnswerScope>
              aria-label="Remember"
              value={scope}
              onValueChange={setScope}
              options={[
                { value: "tab", label: "This tab" },
                {
                  value: "repo",
                  label: <span className={scopeLabelClass}>{pr.repo}</span>,
                  tooltip: `${pr.owner}/${pr.repo}`,
                },
                {
                  value: "owner",
                  label: <span className={scopeLabelClass}>{`Everything under ${pr.owner}`}</span>,
                  tooltip: `Everything under ${pr.owner}`,
                },
              ]}
            />
          </div>
          {error !== null && (
            <Text as="div" size="caption" tone="danger" role="alert">
              {error}
            </Text>
          )}
        </Stack>
        <Flex align="center" justify="flex-end" wrap="wrap" css={{ gap: "4" }}>
          <Button variant="ghost" onClick={() => settleIdentityAnswer(false, pending)}>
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
              title={`Post as @${login}`}
              aria-label={choosing === keepId ? undefined : `Post as @${login}`}
              onClick={() => void choose(keepId, true)}
            >
              <ButtonProgress
                busy={choosing === keepId}
                idleLabel={
                  <span>
                    Post as{" "}
                    <span data-identity-label-login="" className={identityLabelLoginClass}>
                      @{login}
                    </span>
                  </span>
                }
                busyLabel="Posting…"
              />
            </Button>
          )}
        </Flex>
      </Stack>
    </Sheet>
  );
};

export const IdentityWriteQuestion = (): ReactNode => {
  const pending = useUi((state) => state.pendingIdentityQuestion);
  // While mounted, this question is what answers a write refused because its
  // tab has an unanswered identity notice. Unmounting leaves nothing to ask:
  // the writes are discarded.
  useEffect(() => {
    const unregister = setUnansweredWriteHandler(awaitIdentityAnswer);
    return () => {
      unregister();
      settleIdentityAnswer(false);
    };
  }, []);
  return pending ? (
    <IdentityWriteSheet
      key={`${pending.pr.owner}/${pending.pr.repo}#${pending.pr.number}`}
      pending={pending}
    />
  ) : null;
};
