// The questions asked about a pull request, the last used first: what each is about and how it
// stands, with what can be done to it from here.
import { useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from "react";
import { Square } from "lucide-react";
import { css, sva } from "styled-system/css";
import type { AiConversationSummary, AiOutcome, SessionPayload } from "@purr/api-types";

import { Button, Flex, IconButton, ListRow, Text, Tooltip, type TextTone } from "@/ui";
import { failureToast } from "../../actions.ts";
import { openQuestion } from "../../ask.ts";
import { askedPlacesOf, placeName, viewStateOf } from "../../lib/aiPlaces.ts";
import { useDismissible } from "../../lib/dismissStack.ts";
import { useSession } from "../../queries.ts";
import {
  useDeleteAiConversation,
  useDeleteAllAi,
  useStopAiTurn,
  type AiOwner,
} from "../../queries/ai.ts";
import { ButtonProgress } from "../Spinner.tsx";
import { QuestionMenu } from "./QuestionMenu.tsx";

const listRecipe = sva({
  slots: ["scroller", "top", "head", "confirm", "row", "open", "body", "line", "place", "actions"],
  base: {
    scroller: {
      flex: "[1]",
      minHeight: "[0]",
      overflowY: "auto",
      scrollbarGutter: "stable",
      paddingInline: "2",
      paddingBottom: "4",
    },
    top: {
      position: "sticky",
      top: "0",
      background: "bg.sunken",
      paddingInlineStart: "4",
      paddingTop: "4",
      paddingBottom: "2",
    },
    head: { display: "flex", alignItems: "center", justifyContent: "space-between" },
    confirm: {
      display: "flex",
      flexDirection: "column",
      gap: "3",
      paddingBlock: "3",
      fontSize: "caption",
    },
    row: { display: "flex", alignItems: "flex-start", gap: "1" },
    open: { flex: "[1]", minWidth: "[0]" },
    body: {
      flex: "[1]",
      minWidth: "[0]",
      display: "flex",
      flexDirection: "column",
      gap: "1",
    },
    line: { display: "flex", alignItems: "baseline", gap: "3", minWidth: "[0]" },
    place: {
      display: "flex",
      minWidth: "[0]",
      whiteSpace: "nowrap",
      fontSize: "caption",
      color: "text.muted",
    },
    actions: { flex: "none", display: "flex", alignItems: "center", paddingTop: "1" },
  },
});

const classes = listRecipe();

const titleClass = css({
  flex: "[1]",
  minWidth: "[0]",
  overflow: "hidden",
  textOverflow: "ellipsis",
  whiteSpace: "nowrap",
});

// The folder gives way first, so that what is cut is never the file or its lines.
const folderClass = css({
  flexShrink: "9999",
  minWidth: "[0]",
  overflow: "hidden",
  textOverflow: "ellipsis",
});

/** What is worth knowing of how the last answer ended, whether or not it was seen. */
const ENDED: Readonly<Record<AiOutcome, string | null>> = {
  done: null,
  stopped: "stopped",
  unwatched: "stopped",
  limit: "reached a limit",
  failed: "failed",
  cut: "cut off",
};

const stateOf = (
  { running, last, isNew }: AiConversationSummary,
  isStopping: boolean,
): { text: string; tone: TextTone } | null => {
  if (running !== null) return { text: isStopping ? "stopping" : "answering", tone: "muted" };
  const ended = last === null ? null : ENDED[last];
  if (ended !== null) return { text: ended, tone: isNew ? "accent" : "muted" };
  return isNew ? { text: "new answer", tone: "accent" } : null;
};

/** `src/retry.ts:40 and 2 more`, the folder being what is cut. */
const About = ({ subject, isOlder }: { subject: unknown; isOlder: boolean }): ReactNode => {
  const [first, ...more] = askedPlacesOf(subject);
  const { folder, lines } = first ? placeName(first) : { folder: "", lines: "Whole pull request" };
  return (
    <span className={classes.place}>
      <span className={folderClass}>{folder}</span>
      <span className={titleClass}>
        {lines}
        {more.length > 0 && ` and ${String(more.length)} more`}
        {isOlder && " · earlier version"}
      </span>
    </span>
  );
};

const Row = ({
  owner,
  question,
  session,
}: {
  owner: AiOwner;
  question: AiConversationSummary;
  session: SessionPayload | undefined;
}): ReactNode => {
  const { id, running, subject } = question;
  const stop = useStopAiTurn(owner, id);
  const remove = useDeleteAiConversation(owner);
  const isStopping = stop.variables === running && (stop.isPending || stop.isSuccess);
  const state = stateOf(question, isStopping);
  const title = question.question ?? "Explain";
  return (
    <div role="listitem" className={classes.row}>
      <div className={classes.open}>
        <ListRow hoverTone="control" data-question={id} onClick={() => openQuestion(id)}>
          <span className={classes.body}>
            <span className={classes.line}>
              <span className={titleClass}>{title}</span>
              {state && (
                <Text size="caption" tone={state.tone}>
                  {state.text}
                </Text>
              )}
            </span>
            <About
              subject={subject}
              isOlder={session !== undefined && viewStateOf(session, question) === "older"}
            />
          </span>
        </ListRow>
      </div>
      <span className={classes.actions}>
        {running !== null && (
          <Tooltip content="Stop">
            <IconButton
              variant="ghost"
              size="sm"
              icon={<Square size={12} aria-hidden="true" />}
              aria-label={`Stop: ${title}`}
              disabled={isStopping}
              onClick={() =>
                stop.mutate(running, {
                  onError: (reason) => failureToast("Couldn't stop the answer", reason),
                })
              }
            />
          </Tooltip>
        )}
        <QuestionMenu
          label={`More about: ${title}`}
          item="Delete"
          isBusy={remove.isPending}
          onPick={() =>
            remove.mutate(id, {
              onError: (reason) => failureToast("Couldn't delete the question", reason),
            })
          }
        />
      </span>
    </div>
  );
};

const DeleteAll = ({
  owner,
  count,
  onClose,
}: {
  owner: AiOwner;
  count: number;
  onClose: () => void;
}): ReactNode => {
  const remove = useDeleteAllAi(owner);
  useDismissible(true, onClose);
  return (
    <div className={classes.confirm}>
      <span>
        {count === 1
          ? "Delete this question and its answers?"
          : `Delete these ${String(count)} questions and their answers?`}
      </span>
      <Flex css={{ gap: "2", justifyContent: "flex-end" }}>
        <Button variant="ghost" size="sm" disabled={remove.isPending} onClick={onClose}>
          Cancel
        </Button>
        <Button
          variant="danger"
          size="sm"
          disabled={remove.isPending}
          onClick={() =>
            remove.mutate(undefined, {
              onSuccess: onClose,
              onError: (reason) => failureToast("Couldn't delete the questions", reason),
            })
          }
        >
          <ButtonProgress busy={remove.isPending} idleLabel="Delete all" busyLabel="Deleting…" />
        </Button>
      </Flex>
    </div>
  );
};

/** `questions` as the server has them, the last used last. There is at least one. */
export const QuestionList = ({
  owner,
  questions,
  scrolled,
}: {
  owner: AiOwner;
  questions: readonly AiConversationSummary[];
  /** How far down it was when it was last shown. */
  scrolled: RefObject<number>;
}): ReactNode => {
  const session = useSession().data;
  const [isDeleting, setIsDeleting] = useState(false);
  const scroller = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (scroller.current) scroller.current.scrollTop = scrolled.current;
  }, [scrolled]);
  return (
    <div
      ref={scroller}
      className={classes.scroller}
      data-ask-list=""
      onScroll={({ currentTarget }) => {
        scrolled.current = currentTarget.scrollTop;
      }}
    >
      <div className={classes.top}>
        <div className={classes.head}>
          <Text as="div" size="caption" weight="semibold" tone="muted">
            Questions
          </Text>
          <QuestionMenu
            label="More about these questions"
            item="Delete all for this pull request"
            isBusy={isDeleting}
            onPick={() => setIsDeleting(true)}
          />
        </div>
        {isDeleting && (
          <DeleteAll owner={owner} count={questions.length} onClose={() => setIsDeleting(false)} />
        )}
      </div>
      <div role="list" aria-label="Questions">
        {questions.toReversed().map((question) => (
          <Row key={question.id} owner={owner} question={question} session={session} />
        ))}
      </div>
    </div>
  );
};
