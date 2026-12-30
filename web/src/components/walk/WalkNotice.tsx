// Says once that a walkthrough has its first stop, or that it did not get one, wherever the reader
// is by then. It takes no focus and goes nowhere by itself.
import { walkthroughIdOf, type AiConversationSummary, type Walkthrough } from "@purr/api-types";
import { X } from "lucide-react";
import { useEffect, type ReactNode } from "react";
import { cva } from "styled-system/css";

import { Button, IconButton, Text } from "@/ui";
import { keepFocus } from "../../lib/keepFocus.ts";
import { useAiReady, useSeenAi, type AiOwner } from "../../queries/ai.ts";
import { isClosed, turnKey } from "../../lib/walkKnown.ts";
import { stopsOf } from "../../lib/walkPath.ts";
import { useCommitsLoading, useRoutedPr } from "../../queries/session.ts";
import { useUi } from "../../store.ts";
import { openNews, useIsAtNews, useWalkView, type WalkView } from "../../walk.ts";
import { useShownWalk } from "../../queries/walkthrough.ts";
import {
  clearFilter,
  closeLost,
  closeNotice,
  closePush,
  goToFirstStop,
  isOfPush,
  newIn,
  readableIn,
  retryOf,
  showWriting,
  useHasEntered,
  useIsKnown,
  useIsPushNews,
  useIsStillKept,
  useSidebarMode,
  useStayInWalk,
  useUntoldEnds,
  useWalkAsk,
  useWalkOwner,
  useWritings,
  type Writer,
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

const Panel = ({
  words,
  action,
  onAction,
  onClose,
}: {
  words: string;
  /** Without one, there is only something to know. */
  action?: string | undefined;
  onAction?: (() => void) | undefined;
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
      {action !== undefined && (
        <Button variant="primary" onClick={onAction}>
          {action}
        </Button>
      )}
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

type Followed = Extract<Writing, { kind: "writing" | "early" | "done" }>;

interface NoticeOf {
  writing: Followed;
  /** What is said when there is nothing new of this one. */
  children?: ReactNode;
}

/** Whether a push brought something to `walk` that nobody was told of. */
const hasMore = ({ push }: Walkthrough): boolean => (push?.added ?? 0) > 0;

/**
 * Has it that the reader knows how it ended, for who is where that is seen. Once it ended early and
 * there is more to have told, that is offered in the place of its own end, which they close there.
 */
const useSeeEnd = ({ its, found, kind }: Followed, isSeen: boolean): void => {
  const isKnown = useIsKnown(its);
  const { state } = found;
  const isPlain =
    kind === "done" ||
    (kind === "early" && (state === "none" || (state === "there" && !hasMore(found.walk))));
  useEffect(() => {
    if (isSeen && isPlain && !isKnown) closeNotice(its, "ended");
  }, [isSeen, isPlain, isKnown, its]);
};

const WritingNotice = ({
  writing,
  isBeside,
  children,
}: NoticeOf & { isBeside: boolean }): ReactNode => {
  const { its, found, kind } = writing;
  const isLoading = useCommitsLoading(useRoutedPr());
  const before = readableIn(found);
  const isEntered = useHasEntered(walkthroughIdOf(its));
  const isKnown = useIsKnown(its);
  const isReadyKnown = useUi(({ walkKnown }) => isClosed(walkKnown, its, "ready"));
  const isRevealed = useWalkAsk().revealed === turnKey(its);
  const mode = useSidebarMode();
  const hasStop = before !== null && stopsOf(before).length > 0;
  const isOver = kind !== "writing";
  useSeeEnd(writing, isEntered || (isReadyKnown && kind === "done"));
  // Under the switch it is said that it could not be read, with the way to read it.
  const isSaid = mode === "walk" && found.state === "failed";
  // One that ended before, and was seen then, is news to nobody.
  if (isEntered || isKnown || isRevealed || isSaid) return children;
  if (isReadyKnown && hasStop) return children;
  const close = (): void => closeNotice(its, isOver ? "ended" : "ready");
  const [whole, first] = isBeside
    ? ["The new walkthrough is ready", "Stop 1 of the new walkthrough is ready"]
    : ["Your walkthrough is ready", "Stop 1 is ready"];
  const words = kind === "done" ? whole : first;
  if (found.state === "there" && found.standing !== "none") {
    const { walk } = found;
    return found.standing === "hidden" ? (
      <Panel
        words={`${words}, but your filter hides all of it`}
        action="Show all files"
        onAction={clearFilter}
        onClose={close}
      />
    ) : (
      <Panel
        words={words}
        action="Go to stop 1"
        onAction={() => goToFirstStop(walk)}
        onClose={close}
      />
    );
  }
  if (found.state === "pending" && hasStop) {
    const wait = isLoading ? "The change is still loading…" : "Loading…";
    return <Panel words={`${words}. ${wait}`} onClose={close} />;
  }
  if (found.state === "failed" && (hasStop || kind !== "writing")) {
    const { label, onClick } = retryOf(found.error, found.readAgain);
    return (
      <Panel
        words={`${isBeside ? "The new" : "Your"} walkthrough could not be read`}
        action={label}
        onAction={onClick}
        onClose={close}
      />
    );
  }
  return kind === "early" && found.state !== "pending" ? (
    <Panel
      words={`The ${isBeside ? "new " : ""}walkthrough could not be written`}
      action="See why"
      onAction={() => showWriting(its)}
      onClose={close}
    />
  ) : (
    children
  );
};

/** That what a push brought, which the reader asked to be told, can be gone to. */
const NewsNotice = ({ writing, view, children }: NoticeOf & { view: WalkView }): ReactNode => {
  const { its, found, kind } = writing;
  const at = useIsAtNews(view);
  const isReadyKnown = useUi(({ walkKnown }) => isClosed(walkKnown, its, "ready"));
  const isRevealed = useWalkAsk().revealed === turnKey(its);
  const isKnown = useIsKnown(its);
  const isOver = kind !== "writing";
  const news = found.state === "there" ? found.news : "none";
  // Once they were there, by whatever way, they know; and where it is offered, once it is all there.
  useSeeEnd(writing, at !== null || (isReadyKnown && kind === "done"));
  useEffect(() => {
    if (at === "at" && !isReadyKnown) closeNotice(its, "ready");
  }, [at, isReadyKnown, its]);
  if (isKnown || isRevealed || at !== null) return children;
  const close = (): void => closeNotice(its, isOver ? "ended" : "ready");
  if (news !== "none") {
    if (isReadyKnown) return children;
    return news === "hidden" ? (
      <Panel
        words="What is new is ready, but your filter hides all of it"
        action="Show all files"
        onAction={clearFilter}
        onClose={close}
      />
    ) : (
      <Panel words="What is new is ready" action="Go to it" onAction={openNews} onClose={close} />
    );
  }
  return kind === "early" && (found.state === "there" || found.state === "none") ? (
    <Panel
      words="What is new could not be told"
      action="See why"
      onAction={() => showWriting(its)}
      onClose={close}
    />
  ) : (
    children
  );
};

/** That the walkthrough the reader was in is gone, and what there is in its place. */
const LostNotice = ({ id }: { id: string }): ReactNode => {
  const isKept = useIsStillKept(id);
  const now = useShownWalk().walk;
  const { own } = useWritings();
  const canGo =
    now !== null && "found" in own && own.found.state === "there" && own.found.standing === "ready";
  const why = isKept
    ? "The walkthrough you were in cannot be shown any more"
    : "The walkthrough you were in was deleted";
  return (
    <Panel
      words={canGo ? `${why}. There is another one` : why}
      action={canGo ? "Go to its first stop" : undefined}
      onAction={canGo ? () => goToFirstStop(now) : undefined}
      onClose={closeLost}
    />
  );
};

const lines = (n: number): string =>
  n === 1 ? "1 line is new" : `${n.toLocaleString("en-US")} lines are new`;

const explanations = (n: number, are: string, is: string): string =>
  n === 1 ? `1 explanation ${is}` : `${String(n)} explanations ${are}`;

/** What a push did, once. It moves nobody: what is new is in the list, and can be told. */
const PushNotice = ({ walk, writer }: { walk: Walkthrough; writer: Writer | null }): ReactNode => {
  const isReady = useAiReady();
  const { added = 0, old = 0, gone = 0 } = walk.push ?? {};
  const said = [
    ...(added > 0 ? [lines(added)] : []),
    ...(old > 0 ? [explanations(old, "are from before that", "is from before that")] : []),
    ...(gone > 0 ? [explanations(gone, "are gone", "is gone")] : []),
  ];
  const canTell = added > 0 && isReady && walk.isOlder !== true && writer !== null;
  return (
    <Panel
      words={`The change was updated: ${said.join(", ")}`}
      action={canTell ? "Walk me through what's new" : undefined}
      onAction={canTell ? () => void writer.write(newIn(walk)) : undefined}
      onClose={() => closePush(walk)}
    />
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
  if (owner === null) return null;
  return (
    <>
      {untold.map((its) => (
        <Seen key={turnKey(its)} owner={owner} its={its} />
      ))}
      <Notice />
    </>
  );
};

const Notice = (): ReactNode => {
  const { lost } = useWalkAsk();
  const view = useWalkView()?.view;
  const { own, other, isBeside, writer } = useWritings();
  const isEntered = useHasEntered("its" in own ? walkthroughIdOf(own.its) : null);
  const walk = useShownWalk().walk;
  const isPush = useIsPushNews(walk);
  if (lost !== null) return <LostNotice id={lost} />;
  const push = isPush && walk !== null && <PushNotice walk={walk} writer={writer} />;
  const isTelling = isEntered && "its" in own && isOfPush(own.its);
  const ofOwn =
    isTelling && view !== undefined ? (
      <NewsNotice key={own.its.id} writing={own} view={view}>
        {push}
      </NewsNotice>
    ) : "its" in own ? (
      <WritingNotice key={own.its.id} writing={own} isBeside={false}>
        {push}
      </WritingNotice>
    ) : (
      push
    );
  return "its" in other ? (
    <WritingNotice key={other.its.id} writing={other} isBeside={isBeside}>
      {ofOwn}
    </WritingNotice>
  ) : (
    ofOwn
  );
};
