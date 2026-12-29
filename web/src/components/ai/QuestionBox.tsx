// Where a question is written in the Ask AI tab: a new one, or one more in a conversation. It takes
// lines from anywhere in the pull request ("Add to question" in the comment box). What is in it is
// the store's, so it is there after looking at something else.
import type { KeyboardEvent, ReactNode, Ref } from "react";
import { css, sva } from "styled-system/css";
import { MAX_AI_QUESTION_CHARS, type AiAskedPlace } from "@purr/api-types";

import { Button, Flex, Text } from "@/ui";
import { refresh } from "../../actions.ts";
import { askDraft, editDraft, useAskDraft } from "../../ask.ts";
import { askedBy, canAsk, NEW_QUESTION, withoutPlace, type AskDraft } from "../../lib/askDrafts.ts";
import type { PrTab } from "../../lib/prRef.ts";
import { HEAD_SCOPE } from "../../lib/scope.ts";
import {
  aiErrorText,
  isViewChanged,
  useFollowedPlaces,
  useLastAskedIn,
  type AiOwner,
  type FoundPlace,
} from "../../queries/ai.ts";
import { ButtonProgress } from "../Spinner.tsx";
import { Places, type ShownPlace } from "./Places.tsx";

const boxRecipe = sva({
  slots: ["box", "input", "send"],
  base: {
    box: {
      flex: "none",
      display: "flex",
      flexDirection: "column",
      gap: "3",
      paddingBlock: "4",
      paddingInline: "5",
      borderTopWidth: "1px",
      borderTopStyle: "solid",
      borderTopColor: "hairline",
    },
    input: {
      width: "full",
      paddingBlock: "3",
      paddingInline: "4",
      borderWidth: "1px",
      borderStyle: "solid",
      borderColor: "border",
      borderRadius: "control",
      background: "bg",
      color: "text",
      font: "[inherit]",
      fontSize: "body",
      resize: "vertical",
    },
    send: {
      display: "flex",
      alignItems: "center",
      justifyContent: "flex-end",
      gap: "3",
    },
  },
});

const classes = boxRecipe();

// Twenty places take no more of a small window than the question does.
const placesClass = css({ maxHeight: "[96px]", overflowY: "auto" });

const APART: Readonly<Record<NonNullable<AskDraft["apart"]>, string>> = {
  older: "Added to a new question: the open one is about an earlier version.",
  over: "Added to a new question: the open one takes no more.",
  lines: "Added to a new question: these lines are of another version than the open one.",
};

/** A place as it is now, or as it was picked while that is not known. */
const shownPlace = (place: AiAskedPlace, found: FoundPlace | undefined): ShownPlace => {
  const followed = found?.followed;
  if (found === undefined || followed === undefined) return { place, scope: null };
  if ("place" in followed) return { place: followed.place, scope: found.scope };
  return {
    place,
    scope: null,
    lost: followed.lost === "changed" ? "changed" : "earlier version",
  };
};

export const QuestionBox = ({
  owner,
  pr,
  conversation = NEW_QUESTION,
  scope: scopeOfIt = null,
  isCurrent = true,
  isBusy = false,
  inputRef,
}: {
  owner: AiOwner;
  pr: PrTab;
  /** The conversation it goes on with. */
  conversation?: string;
  /** The view that one is about. */
  scope?: string | null;
  /** Whether that view still is what its scope shows. */
  isCurrent?: boolean;
  /** Whether it still answers: it takes one question at a time. */
  isBusy?: boolean;
  inputRef?: Ref<HTMLTextAreaElement> | undefined;
}): ReactNode => {
  const draft = useAskDraft(pr, conversation);
  const isNew = conversation === NEW_QUESTION;
  const { text, places } = draft;
  const scope = (isNew ? draft.scope : scopeOfIt) ?? HEAD_SCOPE;
  const found = useFollowedPlaces(owner, places, { scope, isShown: isCurrent });
  const shown = places.map((place, index) => shownPlace(place, found[index]));
  const last = useLastAskedIn(owner, isNew ? null : conversation);
  const isAsking = last !== null && last.error === null;
  // Of something else that was in the box, it says nothing any more.
  const error = last !== null && last.asked.draft === askedBy(draft) ? last.error : null;
  const lost = shown.map((one) => one.lost !== undefined);
  const notFound = found.filter((one) => one.error !== null);
  const canSend = canAsk(draft, lost) && !isBusy && !isAsking;
  const ask = (): void => {
    if (canSend) void askDraft(conversation);
  };
  const onKeyDown = (event: KeyboardEvent): void => {
    if (event.key !== "Enter" || event.shiftKey || event.nativeEvent.isComposing) return;
    event.preventDefault();
    ask();
  };
  const label = isNew ? "Ask AI a question" : "Ask a follow-up question";
  const about = places.length > 0 ? "Ask about these lines…" : "Ask about this pull request…";
  return (
    <div className={classes.box}>
      {draft.apart && (
        <Text as="div" size="caption" tone="muted" role="status">
          {APART[draft.apart]}
        </Text>
      )}
      {error !== null && (
        <Text as="div" size="caption" tone="danger" role="alert">
          {aiErrorText(error)}
        </Text>
      )}
      {places.length > 0 && (
        <div className={placesClass}>
          <Places
            places={shown}
            onRemove={(index) => {
              const place = places[index];
              if (place) editDraft(conversation, (now) => withoutPlace(now, place));
            }}
          />
        </div>
      )}
      {notFound[0]?.error && (
        <Flex css={{ alignItems: "center", gap: "3" }}>
          <Text size="caption" tone="danger" role="alert">
            Couldn’t look up where these lines are now. {aiErrorText(notFound[0].error)}
          </Text>
          <Button size="sm" onClick={() => notFound.forEach((one) => one.lookAgain())}>
            Try again
          </Button>
        </Flex>
      )}
      <textarea
        ref={inputRef}
        className={classes.input}
        aria-label={label}
        placeholder={isNew ? about : label}
        rows={2}
        maxLength={MAX_AI_QUESTION_CHARS}
        value={text}
        onChange={({ target }) =>
          editDraft(conversation, (now) => ({ ...now, text: target.value }))
        }
        onKeyDown={onKeyDown}
      />
      <div className={classes.send}>
        {isViewChanged(error) && (
          <Button size="sm" onClick={() => void refresh(pr)}>
            Refresh
          </Button>
        )}
        <Button variant="primary" size="sm" disabled={!canSend} onClick={ask}>
          <ButtonProgress busy={isAsking} idleLabel="Ask" busyLabel="Asking…" />
        </Button>
      </div>
    </div>
  );
};
