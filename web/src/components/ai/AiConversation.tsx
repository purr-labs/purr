// An AI conversation as one scrolling column and a box to go on with, whatever the feature: what
// it is about and where it shows are the feature's (`AskPanel.tsx`).
import { useEffect, useRef, type ReactNode } from "react";
import { sva } from "styled-system/css";
import type { AiConversation, AiTurn } from "@purr/api-types";

import { Notice } from "@/ui";
import { viewStateOf } from "../../lib/aiPlaces.ts";
import type { PrTab } from "../../lib/prRef.ts";
import { useSession } from "../../queries.ts";
import { useAiReady, useAiTurnRuns, type AiOwner } from "../../queries/ai.ts";
import { AiTurnView } from "./AiTurn.tsx";
import { QuestionBox } from "./QuestionBox.tsx";

const conversationRecipe = sva({
  slots: ["turns"],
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
  },
});

const classes = conversationRecipe();

/** The box to go on with, which waits for `last` to end. */
const FollowUp = ({
  owner,
  pr,
  conversation: { id, scope },
  isCurrent,
  last,
}: {
  owner: AiOwner;
  pr: PrTab;
  conversation: AiConversation;
  isCurrent: boolean;
  last: AiTurn;
}): ReactNode => (
  <QuestionBox
    owner={owner}
    pr={pr}
    conversation={id}
    scope={scope}
    isCurrent={isCurrent}
    isBusy={useAiTurnRuns(owner, id, last)}
  />
);

export const AiConversationView = ({
  owner,
  pr,
  conversation,
}: {
  owner: AiOwner;
  pr: PrTab;
  conversation: AiConversation;
}): ReactNode => {
  const session = useSession().data;
  const isReady = useAiReady();
  const { turns, over } = conversation;
  const state = session === undefined ? "unknown" : viewStateOf(session, conversation);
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
      {state === "older" && (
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
      {over === null && isReady && last !== undefined && (
        <FollowUp
          owner={owner}
          pr={pr}
          conversation={conversation}
          isCurrent={state === "same"}
          last={last}
        />
      )}
    </>
  );
};
