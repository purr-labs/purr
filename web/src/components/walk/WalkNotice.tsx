// Says once that a walkthrough has its first stop, or that it did not get one, wherever the reader
// is by then. It takes no focus and goes nowhere by itself.
import { walkthroughIdOf, type Walkthrough } from "@purr/api-types";
import { X } from "lucide-react";
import { useEffect, type ReactNode } from "react";
import { cva } from "styled-system/css";

import { Button, IconButton, Text } from "@/ui";
import { keepFocus } from "../../lib/keepFocus.ts";
import { useAiConversation, useAiReady, useSeenAi, type AiOwner } from "../../queries/ai.ts";
import { stopsOf } from "../../lib/walkPath.ts";
import { useCommitsLoading, useRoutedPr } from "../../queries/session.ts";
import { useUi } from "../../store.ts";
import { useIsAtNews, useWalkView, type WalkView } from "../../walk.ts";
import { useShownWalk } from "../../queries/walkthrough.ts";
import {
  clearFilter,
  closeLost,
  closeNotice,
  closePush,
  goToFirstStop,
  goToNews,
  isOfPush,
  isUnderWay,
  isUnsettled,
  readableIn,
  retryOf,
  showWriting,
  useHasEntered,
  useIsPushNews,
  useIsStillKept,
  useSidebarMode,
  useStayInWalk,
  useWalkAsk,
  useWalkOwner,
  useWritings,
  writeWhatIsNew,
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
  owner: AiOwner;
  writing: Followed;
  /** What is said when there is nothing new of this one. */
  children?: ReactNode;
}

const WritingNotice = ({
  owner,
  writing,
  isBeside,
  children,
}: NoticeOf & { isBeside: boolean }): ReactNode => {
  const { its, found, kind } = writing;
  const isLoading = useCommitsLoading(useRoutedPr());
  const before = readableIn(found);
  const isEntered = useHasEntered(walkthroughIdOf(its));
  const isClosed = useWalkAsk().closed.includes(its.id);
  const mode = useSidebarMode();
  const hasStop = before !== null && stopsOf(before).length > 0;
  // Under the switch it says why, and what can be done.
  const isSaid = mode === "walk" && (found.state === "failed" || (kind === "early" && !hasStop));
  if (isEntered || isClosed || isSaid) {
    // Of one beside theirs the reader says so themselves: it stays there until then.
    const isTold = isEntered || isClosed || !isBeside;
    return (
      <>
        {its.isNew && isTold && <Seen owner={owner} id={its.id} />}
        {children}
      </>
    );
  }
  // One that ended before, and was seen then, is news to nobody.
  if (kind !== "writing" && !its.isNew) return children;
  const close = (): void => closeNotice(its.id);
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
      onAction={showWriting}
      onClose={close}
    />
  ) : (
    children
  );
};

/** That what a push brought, which the reader asked to be told, can be gone to. */
const NewsNotice = ({
  owner,
  writing: { its, found, kind },
  view,
  children,
}: NoticeOf & { view: WalkView }): ReactNode => {
  const { id } = its;
  const at = useIsAtNews(view);
  const isClosed = useWalkAsk().closed.includes(id);
  const mode = useSidebarMode();
  const news = found.state === "there" ? found.news : "none";
  // Once they were there, by whatever way, they know.
  useEffect(() => {
    if (at === "at" && !isClosed) closeNotice(id);
  }, [at, isClosed, id]);
  const isSaid = kind === "early" && news === "none" && mode === "walk";
  if (isClosed || at !== null || isSaid) {
    return (
      <>
        {its.isNew && <Seen owner={owner} id={id} />}
        {children}
      </>
    );
  }
  if (kind !== "writing" && !its.isNew) return children;
  const close = (): void => closeNotice(id);
  if (news !== "none") {
    return news === "hidden" ? (
      <Panel
        words="What is new is ready, but your filter hides all of it"
        action="Show all files"
        onAction={clearFilter}
        onClose={close}
      />
    ) : (
      <Panel
        words="What is new is ready"
        action="Go to it"
        onAction={() => goToNews(id)}
        onClose={close}
      />
    );
  }
  return kind === "early" && (found.state === "there" || found.state === "none") ? (
    <Panel
      words="What is new could not be told"
      action="See why"
      onAction={showWriting}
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
const PushNotice = ({ walk, own }: { walk: Walkthrough; own: Writing }): ReactNode => {
  const isReady = useAiReady();
  const { added = 0, old = 0, gone = 0 } = walk.push ?? {};
  const said = [
    ...(added > 0 ? [lines(added)] : []),
    ...(old > 0 ? [explanations(old, "are from before that", "is from before that")] : []),
    ...(gone > 0 ? [explanations(gone, "are gone", "is gone")] : []),
  ];
  const canTell =
    added > 0 && isReady && walk.isOlder !== true && !isUnderWay(own) && !isUnsettled(own);
  return (
    <Panel
      words={`The change was updated: ${said.join(", ")}`}
      action={canTell ? "Walk me through what's new" : undefined}
      onAction={canTell ? () => writeWhatIsNew(walk) : undefined}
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
  const { lost, held } = useWalkAsk();
  const isHeld = held !== null;
  const view = useWalkView()?.view;
  const { own, other, isBeside } = useWritings();
  const walk = useShownWalk().walk;
  const isPush = useIsPushNews(walk);
  if (owner === null) return null;
  if (lost !== null) return <LostNotice id={lost} />;
  const push = isPush && walk !== null && <PushNotice walk={walk} own={own} />;
  const isTelling = isHeld && "its" in own && isOfPush(own.its);
  const ofOwn =
    isTelling && view !== undefined ? (
      <NewsNotice key={own.its.id} owner={owner} writing={own} view={view}>
        {push}
      </NewsNotice>
    ) : "its" in own ? (
      <WritingNotice key={own.its.id} owner={owner} writing={own} isBeside={false}>
        {push}
      </WritingNotice>
    ) : (
      push
    );
  return "its" in other ? (
    <WritingNotice key={other.its.id} owner={owner} writing={other} isBeside={isBeside}>
      {ofOwn}
    </WritingNotice>
  ) : (
    ofOwn
  );
};
