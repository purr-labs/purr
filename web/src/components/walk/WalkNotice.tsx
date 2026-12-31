// Says once that a walkthrough has its first stop, or that it did not get one, wherever the reader
// is by then. It takes no focus and goes nowhere by itself.
import { X } from "lucide-react";
import { useEffect, type ReactNode } from "react";
import { cva } from "styled-system/css";

import { Button, IconButton, Text } from "@/ui";
import { keepFocus } from "../../lib/keepFocus.ts";
import { useAiConversation, useSeenAi, type AiOwner } from "../../queries/ai.ts";
import { useUi } from "../../store.ts";
import {
  closeNotice,
  goToFirstStop,
  showWriting,
  useHasEntered,
  useIsOtherShown,
  useSidebarMode,
  useWalkAsk,
  useWalkOwner,
  useWriting,
  type Writing,
} from "../../walkWriting.ts";

const noticeRecipe = cva({
  base: {
    position: "fixed",
    // oxlint-disable-next-line @pandacss/prefer-token -- viewport centering offset, not a spacing token
    left: "[50%]",
    transform: "[translateX(-50%)]",
    zIndex: "overlay",
    boxSizing: "border-box",
    maxWidth: "[calc(100vw - 32px)]",
    display: "flex",
    alignItems: "center",
    gap: "4",
    paddingBlock: "4",
    paddingInlineStart: "6",
    paddingInlineEnd: "4",
    background: "bg.raised",
    borderWidth: "1px",
    borderStyle: "solid",
    borderColor: "hairline",
    borderRadius: "lg",
    boxShadow: "pop",
    color: "text",
  },
  variants: {
    edge: {
      // oxlint-disable-next-line @pandacss/prefer-token -- clear of the toast, whose Undo stays in reach
      bottom: { bottom: "[60px]" },
      // oxlint-disable-next-line @pandacss/prefer-token -- clear of the window's bar and the file's
      top: { top: "[84px]" },
    },
  },
});

/** Tells purr that the reader knows how it ended. */
const Seen = ({ owner, id }: { owner: AiOwner; id: string }): ReactNode => {
  const { data } = useAiConversation(owner, id);
  const { mutate } = useSeenAi(owner);
  const turn = data?.isNew === true ? data.turns.at(-1)?.id : undefined;
  useEffect(() => {
    if (turn !== undefined) mutate({ conversation: id, turn });
  }, [mutate, id, turn]);
  return null;
};

const Panel = ({
  words,
  action,
  onAction,
  onClose,
}: {
  words: string;
  action: string;
  onAction: () => void;
  onClose: () => void;
}): ReactNode => {
  const guideBar = useUi((state) => state.guideBarHeight);
  const edge = useUi(({ sameEdits }) => (sameEdits.offer === null ? "bottom" : "top"));
  return (
    <section
      aria-label="Your walkthrough"
      data-walk-notice=""
      className={noticeRecipe({ edge })}
      // As far above the bar of a walkthrough as it is above the window's edge without one.
      style={guideBar > 0 && edge === "bottom" ? { bottom: guideBar + 82 } : undefined}
      onMouseDown={keepFocus}
    >
      <Text role="status" weight="medium">
        {words}
      </Text>
      <Button variant="primary" onClick={onAction}>
        {action}
      </Button>
      <IconButton
        variant="ghost"
        size="xs"
        icon={<X size={14} aria-hidden="true" />}
        aria-label="Close"
        onClick={onClose}
      />
    </section>
  );
};

const NoticeOf = ({
  owner,
  writing,
}: {
  owner: AiOwner;
  writing: Extract<Writing, { kind: "writing" | "early" | "done" }>;
}): ReactNode => {
  const { its, hasStop, kind } = writing;
  const isEntered = useHasEntered(its.id);
  const isClosed = useWalkAsk().closed === its.id;
  const isOther = useIsOtherShown(its.id);
  const mode = useSidebarMode();
  // Under the switch it says why, and what can be done.
  const isSaid = kind === "early" && !hasStop && mode === "walk";
  if (isEntered || isClosed || isSaid) return its.isNew ? <Seen owner={owner} id={its.id} /> : null;
  // One that ended before, and was seen then, is news to nobody.
  if (kind !== "writing" && !its.isNew) return null;
  if (hasStop) {
    const [whole, first] = isOther
      ? ["The new walkthrough is ready", "Stop 1 of the new walkthrough is ready"]
      : ["Your walkthrough is ready", "Stop 1 is ready"];
    return (
      <Panel
        words={kind === "done" ? whole : first}
        action="Go to stop 1"
        onAction={() => goToFirstStop(its.id)}
        onClose={() => closeNotice(its.id)}
      />
    );
  }
  return kind === "early" ? (
    <Panel
      words={`The ${isOther ? "new " : ""}walkthrough could not be written`}
      action="See why"
      onAction={showWriting}
      onClose={() => closeNotice(its.id)}
    />
  ) : null;
};

/** Follows what is being written of the view on screen, whichever list the sidebar has. */
export const WalkNotice = (): ReactNode => {
  const owner = useWalkOwner();
  const writing = useWriting();
  return owner !== null && "its" in writing ? (
    <NoticeOf key={writing.its.id} owner={owner} writing={writing} />
  ) : null;
};
