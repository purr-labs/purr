// An AI conversation as one scrolling column and a box to go on with, whatever the feature: what
// it is about and where it shows are the feature's (`AskPanel.tsx`).
import { useEffect, useRef, type ReactNode, type Ref } from "react";
import { css, sva } from "styled-system/css";
import type { AiConversation, AiTurn } from "@purr/api-types";

import { Button, Notice } from "@/ui";
import type { PrTab } from "../../lib/prRef.ts";
import {
  aiErrorText,
  useAiReady,
  useAiTurnRuns,
  useAiViewState,
  useSeenAi,
  type AiOwner,
} from "../../queries/ai.ts";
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

const noticeClass = css({
  display: "flex",
  flexDirection: "column",
  alignItems: "flex-start",
  gap: "3",
  overflowWrap: "anywhere",
});

/** Why it does not simply go on, and what can be done instead. */
const Stands = ({ why, children }: { why: string; children: ReactNode }): ReactNode => (
  <Notice>
    <div className={noticeClass}>
      <span role="status">{why}</span>
      {children}
    </div>
  </Notice>
);

/** The box to go on with, which waits for `last` to end. */
const FollowUp = ({
  owner,
  pr,
  conversation: { id, scope },
  isCurrent,
  last,
  boxRef,
}: {
  owner: AiOwner;
  pr: PrTab;
  conversation: AiConversation;
  isCurrent: boolean;
  last: AiTurn;
  boxRef: Ref<HTMLTextAreaElement> | undefined;
}): ReactNode => (
  <QuestionBox
    owner={owner}
    pr={pr}
    conversation={id}
    scope={scope}
    isCurrent={isCurrent}
    isBusy={useAiTurnRuns(owner, id, last)}
    inputRef={boxRef}
  />
);

export const AiConversationView = ({
  owner,
  pr,
  conversation,
  again,
  hint,
  boxRef,
}: {
  owner: AiOwner;
  pr: PrTab;
  conversation: AiConversation;
  /** How to ask the same once more, for one that is over or about an earlier version. */
  again: (isOlder: boolean) => ReactNode;
  /** Said under the last answer. */
  hint?: ReactNode;
  boxRef?: Ref<HTMLTextAreaElement>;
}): ReactNode => {
  const isReady = useAiReady();
  const { id, turns, over, isNew, canGoOn } = conversation;
  const { state, error, lookAgain } = useAiViewState(owner, conversation);
  const last = turns.at(-1);
  const { mutate: see } = useSeenAi(owner);
  const unseen = isNew ? last?.id : undefined;
  useEffect(() => {
    if (unseen !== undefined) see({ conversation: id, turn: unseen });
  }, [see, id, unseen]);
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
        <Stands why="This is about an earlier version of the change.">
          {over === null && isReady && again(true)}
        </Stands>
      )}
      {error !== null && (
        <Stands
          why={`Couldn’t check whether this is about the current version. ${aiErrorText(error)}`}
        >
          <Button size="sm" onClick={lookAgain}>
            Try again
          </Button>
        </Stands>
      )}
      <div className={classes.turns} data-ai-turns="">
        {turns.map((turn) => (
          <div key={turn.id} ref={turn === last ? lastTurn : undefined}>
            <AiTurnView
              owner={owner}
              conversation={conversation}
              turn={turn}
              canGoOn={turn === last && canGoOn && isReady}
            />
          </div>
        ))}
        {hint}
      </div>
      {over !== null && <Stands why={over}>{isReady && again(state === "older")}</Stands>}
      {over === null && isReady && last !== undefined && (
        <FollowUp
          owner={owner}
          pr={pr}
          conversation={conversation}
          isCurrent={state === "same"}
          last={last}
          boxRef={boxRef}
        />
      )}
    </>
  );
};
