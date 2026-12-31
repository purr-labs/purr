// Says once that a walkthrough has its first stop, or that it did not get one, wherever the reader
// is by then. It takes no focus and goes nowhere by itself.
import type { AiConversationSummary } from "@purr/api-types";
import { X } from "lucide-react";
import { useEffect, type ReactNode } from "react";
import { cva } from "styled-system/css";

import { IconButton, Text } from "@/ui";
import { keepFocus } from "../../lib/keepFocus.ts";
import { turnKey } from "../../lib/walkKnown.ts";
import type { Notice } from "../../lib/walkTelling.ts";
import { useSeenAi, type AiOwner } from "../../queries/ai.ts";
import { useUi } from "../../store.ts";
import {
  perform,
  useStayInWalk,
  useTelling,
  useUntoldEnds,
  useWalkOwner,
} from "../../walkWriting.ts";
import { OfferButton } from "./OfferButton.tsx";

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

/** Tells purr that the reader knows how that turn ended: once, and again at the next load if need be. */
const Seen = ({
  owner,
  its: { id, turn },
}: {
  owner: AiOwner;
  its: AiConversationSummary;
}): ReactNode => {
  const { mutate } = useSeenAi(owner);
  useEffect(() => mutate({ conversation: id, turn }), [mutate, id, turn]);
  return null;
};

const Panel = ({ notice: { words, offer, close } }: { notice: Notice }): ReactNode => {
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
      {offer !== null && <OfferButton offer={offer} isMain />}
      <IconButton
        variant="ghost"
        size="xs"
        icon={<X size={14} aria-hidden="true" />}
        aria-label="Close"
        onClick={() => perform(close)}
      />
    </section>
  );
};

/**
 * What the reader is to be told of the walkthroughs of the view on screen, whichever list the
 * sidebar has: one thing at a time.
 */
export const WalkNotice = (): ReactNode => {
  useStayInWalk();
  const owner = useWalkOwner();
  const untold = useUntoldEnds();
  const { notice, byItself } = useTelling();
  useEffect(() => {
    // Once done, it is not among them any more.
    for (const act of byItself) perform(act);
  });
  if (owner === null) return null;
  return (
    <>
      {untold.map((its) => (
        <Seen key={turnKey(its)} owner={owner} its={its} />
      ))}
      {notice !== null && <Panel key={notice.key} notice={notice} />}
    </>
  );
};
