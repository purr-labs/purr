// An AI conversation as one scrolling column and a box to go on with, whatever the feature: what
// it is about and where it shows are the feature's (`ExplainPanel.tsx`).
import { useEffect, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { sva } from "styled-system/css";
import { MAX_AI_QUESTION_CHARS, type AiConversation, type AiTurn } from "@purr/api-types";

import { Button, Notice, Text } from "@/ui";
import { viewStateOf } from "../../lib/aiPlaces.ts";
import { useSession } from "../../queries.ts";
import { aiErrorText, useAiTurnRuns, useReplyToAi, type AiOwner } from "../../queries/ai.ts";
import { ButtonProgress } from "../Spinner.tsx";
import { AiTurnView } from "./AiTurn.tsx";

const conversationRecipe = sva({
  slots: ["turns", "reply", "input", "send"],
  base: {
    turns: {
      flex: "[1]",
      minHeight: "[0]",
      overflowY: "auto",
      scrollbarGutter: "stable",
      paddingInline: "5",
      paddingBlock: "4",
      display: "flex",
      flexDirection: "column",
      gap: "6",
    },
    reply: {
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

const classes = conversationRecipe();

const ReplyBox = ({
  owner,
  conversation,
  last,
}: {
  owner: AiOwner;
  conversation: string;
  /** The turn a reply comes after. */
  last: AiTurn;
}): ReactNode => {
  const running = useAiTurnRuns(owner, conversation, last);
  const [text, setText] = useState("");
  const reply = useReplyToAi(owner, conversation);
  // Asked again with the same id while it is the same question: it may have got there.
  const asked = useRef({ text: "", start: "" });
  const question = text.trim();
  const canSend = question !== "" && !running && !reply.isPending;
  const ask = (): void => {
    if (!canSend) return;
    if (asked.current.text !== question) {
      asked.current = { text: question, start: crypto.randomUUID() };
    }
    reply.mutate(asked.current, {
      onSuccess: () => {
        asked.current = { text: "", start: "" };
        setText("");
      },
    });
  };
  const onKeyDown = (event: KeyboardEvent): void => {
    if (event.key !== "Enter" || event.shiftKey || event.nativeEvent.isComposing) return;
    event.preventDefault();
    ask();
  };
  return (
    <div className={classes.reply}>
      {reply.error && (
        <Text as="div" size="caption" tone="danger" role="alert">
          {aiErrorText(reply.error)}
        </Text>
      )}
      <textarea
        className={classes.input}
        aria-label="Ask a follow-up question"
        placeholder="Ask a follow-up question"
        rows={2}
        maxLength={MAX_AI_QUESTION_CHARS}
        value={text}
        readOnly={reply.isPending}
        onChange={(event) => setText(event.target.value)}
        onKeyDown={onKeyDown}
      />
      <div className={classes.send}>
        <Button variant="primary" size="sm" disabled={!canSend} onClick={ask}>
          <ButtonProgress busy={reply.isPending} idleLabel="Ask" busyLabel="Asking…" />
        </Button>
      </div>
    </div>
  );
};

export const AiConversationView = ({
  owner,
  conversation,
}: {
  owner: AiOwner;
  conversation: AiConversation;
}): ReactNode => {
  const session = useSession().data;
  const { turns, over } = conversation;
  const last = turns.at(-1);
  // A question just asked is brought to the top; coming back to a conversation moves nothing.
  const seen = useRef(last?.id);
  const lastTurn = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (last === undefined || seen.current === last.id) return;
    seen.current = last.id;
    if (last.question !== null) lastTurn.current?.scrollIntoView({ block: "start" });
  }, [last]);
  return (
    <>
      {session && viewStateOf(session, conversation) === "older" && (
        <Notice role="status">
          This is about an earlier version of the change. Select the lines again to ask about the
          current one.
        </Notice>
      )}
      <div className={classes.turns} data-ai-turns="">
        {turns.map((turn) => (
          <div key={turn.id} ref={turn === last ? lastTurn : undefined}>
            <AiTurnView owner={owner} conversation={conversation} turn={turn} />
          </div>
        ))}
      </div>
      {over !== null && <Notice role="status">{over}</Notice>}
      {over === null && last !== undefined && (
        <ReplyBox owner={owner} conversation={conversation.id} last={last} />
      )}
    </>
  );
};
