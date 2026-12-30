// How a reader comes to a walkthrough: the switch to it, what is there before there is one, and how
// it goes while one is written. That is under the list, so nothing it says moves a stop.
import type {
  AiConversation,
  AiConversationSummary,
  AiOutcome,
  Walkthrough,
} from "@purr/api-types";
import { useMutation } from "@tanstack/react-query";
import { MoreHorizontal, RefreshCw, Trash2 } from "lucide-react";
import type { ReactNode } from "react";
import { css } from "styled-system/css";

import {
  Button,
  IconButton,
  MenuItem,
  MenuPopup,
  MenuPortal,
  MenuPositioner,
  MenuRoot,
  MenuTrigger,
  Segmented,
  Text,
} from "@/ui";
import { failureToast, refresh } from "../../actions.ts";
import { ApiError } from "../../api.ts";
import { activityText } from "../../lib/aiActivity.ts";
import { keepFocus } from "../../lib/keepFocus.ts";
import { HEAD_SCOPE, parseScope } from "../../lib/scope.ts";
import { turnKey } from "../../lib/walkKnown.ts";
import type { WalkState } from "../../lib/walkState.ts";
import { writtenOf } from "../../lib/walkWritten.ts";
import {
  aiErrorText,
  isCommitsUnread,
  isViewChanged,
  useAiConversation,
  useAiProvider,
  useAiReady,
  useDeleteAllAi,
  useStopAiTurn,
  type AiOwner,
} from "../../queries/ai.ts";
import { useCommitsLoading, useRoutedPr } from "../../queries/session.ts";
import { useShownWalk } from "../../queries/walkthrough.ts";
import { WALKTHROUGH } from "../../ask.ts";
import { openExclusiveModal, useUi } from "../../store.ts";
import { useWalkView } from "../../walk.ts";
import {
  ALL,
  askedAgain,
  clearFilter,
  closeNotice,
  dismissStart,
  failureText,
  goToFirstStop,
  isOfPush,
  isUnderWay,
  keepWalk,
  letGoOfWalk,
  newIn,
  pickSidebar,
  readableIn,
  retryOf,
  useHasWalkthrough,
  useIsKnown,
  useWalkAsk,
  useWalkOwner,
  useWritings,
  type Unread,
  type WalkSubject,
  type Found,
  type Writing,
} from "../../walkWriting.ts";
import { ButtonProgress, LoadingLine } from "../Spinner.tsx";
import { WalkSidebar } from "./WalkSidebar.tsx";

/* ------------------------------------------------------------ the switch and its menu */

const switchClass = css({
  flex: "none",
  display: "flex",
  alignItems: "center",
  gap: "2",
  paddingBlock: "3",
  paddingInline: "4",
});

const segmentsClass = css({
  flex: "[1]",
  minWidth: "[0]",
  display: "flex",
  "& > *": { flex: "[1]" },
});

const menuLayerClass = css({ zIndex: "popoverLayer" });

const SIDEBAR_MODES = [
  { value: "files", label: "Files" },
  { value: "walk", label: "Walkthrough" },
] as const satisfies readonly { value: WalkState["mode"]; label: string }[];

/** Which list the sidebar has. */
export const SidebarSwitch = ({ mode }: { mode: WalkState["mode"] }): ReactNode => {
  const owner = useWalkOwner();
  return (
    <div className={switchClass} onMouseDown={keepFocus}>
      <div className={segmentsClass}>
        <Segmented
          aria-label="Sidebar"
          fullWidth
          value={mode}
          options={SIDEBAR_MODES}
          onValueChange={pickSidebar}
        />
      </div>
      {owner !== null && <WalkMenu owner={owner} />}
    </div>
  );
};

/** What else can be done with a walkthrough there is, or that was begun. */
const WalkMenu = ({ owner }: { owner: AiOwner }): ReactNode => {
  const scope = useUi((state) => state.scope);
  const hasOne = useHasWalkthrough();
  const { writer } = useWritings();
  const isReady = useAiReady();
  const remove = useDeleteAllAi(owner, WALKTHROUGH, scope);
  if (!hasOne) return null;
  return (
    <MenuRoot>
      <MenuTrigger
        render={
          <IconButton
            variant="ghost"
            size="sm"
            icon={<MoreHorizontal size={14} aria-hidden="true" />}
            aria-label="More about this walkthrough"
          />
        }
      />
      <MenuPortal>
        <MenuPositioner side="bottom" align="end" sideOffset={4} className={menuLayerClass}>
          <MenuPopup tone="pop">
            <MenuItem
              icon={<RefreshCw size={14} aria-hidden="true" />}
              label="Write a new one"
              disabled={!isReady || writer === null}
              onClick={() => void writer?.write(ALL)}
            />
            <MenuItem
              tone="danger"
              icon={<Trash2 size={14} aria-hidden="true" />}
              label="Delete"
              disabled={remove.isPending}
              onClick={() => {
                letGoOfWalk();
                remove.mutate(undefined, {
                  onError: (reason) => {
                    keepWalk(scope);
                    failureToast("Couldn't delete the walkthrough", reason);
                  },
                });
              }}
            />
          </MenuPopup>
        </MenuPositioner>
      </MenuPortal>
    </MenuRoot>
  );
};

/* ------------------------------------------------------------ before there is one */

const startClass = css({
  flex: "[1]",
  minHeight: "[0]",
  overflowY: "auto",
  display: "flex",
  flexDirection: "column",
  alignItems: "stretch",
  gap: "5",
  paddingBlock: "5",
  paddingInline: "5",
});

const promiseClass = css({
  fontSize: "title",
  lineHeight: "[1.45]",
  textWrap: "pretty",
  overflowWrap: "anywhere",
});

const wideClass = css({ display: "grid" });

/** What a reader calls what `scope` shows. */
const nameOfView = (scope: string): string =>
  scope === HEAD_SCOPE
    ? "this pull request"
    : parseScope(scope)?.kind === "commit"
      ? "this commit"
      : "these changes";

const Start = (): ReactNode => (
  <div className={startClass} data-walk-next="">
    <StartPage />
  </div>
);

const StartPage = (): ReactNode => {
  const scope = useUi((state) => state.scope);
  const provider = useAiProvider();
  const isReady = useAiReady();
  const { own, other, unread, writer } = useWritings();
  const isLoading = useCommitsLoading(useRoutedPr());
  const writing = other.kind === "none" ? own : other;
  const isAsking = writing.kind === "asking";
  if (isUnderWay(writing) && !isAsking) {
    return (
      <>
        {unread?.isFailed && <NotRead failed={unread} />}
        <Status writing={writing} isBeside={false} />
        {writing.kind === "writing" && writing.error === null && (
          <Text tone="muted">
            You can look around meanwhile. purr tells you when the first stop is ready.
          </Text>
        )}
      </>
    );
  }
  if (provider.data === undefined) {
    return provider.error === null ? (
      <LoadingLine text="Loading…" size="sm" inline />
    ) : (
      <Problem
        text={aiErrorText(provider.error)}
        label="Try again"
        onClick={() => void provider.refetch()}
      />
    );
  }
  if (unread?.isFailed) return <NotRead failed={unread}>{!isReady && <SetUp />}</NotRead>;
  // Nothing is begun before it is known that there is none.
  const hasNone = writing.kind === "none" && (unread === null || unread.isListed);
  if (!isAsking && !hasNone) {
    if (writing.kind === "refused" || writing.kind === "early") {
      return <Status writing={writing} isBeside={false} />;
    }
    return writing.kind === "done" && writing.found.state === "none" ? (
      <Unavailable />
    ) : (
      <Waiting />
    );
  }
  return (
    <>
      <p className={promiseClass}>
        Read {nameOfView(scope)} one small step at a time, in the order that makes sense.
      </p>
      <div className={wideClass}>
        {isReady ? (
          <Button
            variant="primary"
            disabled={writer === null}
            onClick={() => void writer?.write(ALL)}
          >
            <ButtonProgress busy={isAsking} idleLabel="Walk me through it" busyLabel="Starting…" />
          </Button>
        ) : (
          <Button variant="primary" onClick={() => openExclusiveModal("settings")}>
            Set up AI first
          </Button>
        )}
      </div>
      {hasNone && unread !== null && isLoading && isReady && <Waiting />}
    </>
  );
};

/** Until a walkthrough is read for what is on screen, nothing can be done with it. */
const Waiting = ({ what }: { what?: string }): ReactNode => {
  const isWaiting = useCommitsLoading(useRoutedPr());
  const text = isWaiting ? "The change is still loading…" : "Loading…";
  return <LoadingLine text={what === undefined ? text : `${what} ${text}`} size="sm" inline />;
};

/** What could not be read: what is there, and what can be asked for, is known only after that. */
const NotRead = ({
  failed: { error, readAgain },
  children,
}: {
  failed: Pick<Unread, "error" | "readAgain">;
  children?: ReactNode;
}): ReactNode => (
  <Problem text={failureText(error)} {...retryOf(error, readAgain)}>
    {children}
  </Problem>
);

/** One that was written, while there is none of it to show. */
const Unavailable = ({ children }: { children?: ReactNode }): ReactNode => (
  <div className={statusClass}>
    <Text role="alert">
      The walkthrough that was written cannot be shown for this version any more.
    </Text>
    <div className={rowClass}>
      <Begin subject={ALL} label="Write a new one" />
      {children}
    </div>
  </div>
);

/** Has a walkthrough written about `subject`, as soon as that can be asked for. */
const Begin = ({
  subject,
  label,
  isMain = true,
}: {
  subject: WalkSubject;
  label: string;
  /** Whether it is the first thing to do of those beside it. */
  isMain?: boolean;
}): ReactNode => {
  const isReady = useAiReady();
  const { writer } = useWritings();
  if (!isReady) return <SetUp />;
  return (
    <Button
      size="sm"
      variant={isMain ? "primary" : "default"}
      disabled={writer === null}
      onClick={() => void writer?.write(subject)}
    >
      {label}
    </Button>
  );
};

/* ------------------------------------------------------------ while it is written, and after */

const statusClass = css({
  display: "flex",
  flexDirection: "column",
  gap: "3",
  fontSize: "small",
  lineHeight: "[1.45]",
  overflowWrap: "anywhere",
});

/** Under the list, of the same height whatever it says next. */
const footClass = css({
  flex: "none",
  boxSizing: "border-box",
  paddingBlock: "4",
  paddingInline: "5",
  borderTopWidth: "1px",
  borderTopStyle: "solid",
  borderTopColor: "hairline",
});

const rowClass = css({ display: "flex", flexWrap: "wrap", alignItems: "center", gap: "2" });

/** One line, cut at its end: paths go by in it, and what is under it stays where it is. */
const lineClass = css({
  minWidth: "[0]",
  overflow: "hidden",
  textOverflow: "ellipsis",
  whiteSpace: "nowrap",
  color: "text.muted",
  fontVariantNumeric: "tabular-nums",
});

const Problem = ({
  text,
  label,
  onClick,
  children,
}: {
  text: string;
  label: string;
  onClick: () => void;
  children?: ReactNode;
}): ReactNode => (
  <div className={statusClass}>
    <Text role="alert">{text}</Text>
    <div className={rowClass}>
      <Button size="sm" variant="primary" onClick={onClick}>
        {label}
      </Button>
      {children}
    </div>
  </div>
);

interface Slot {
  /** Whether it goes on beside the walkthrough on screen. */
  isBeside: boolean;
  /** Whether something else is offered under it, in the place of what it would have done next. */
  hasNext?: boolean;
}

/** How it goes with one of them; nothing once it is written and on screen, or is not read. */
const Status = ({ writing, ...slot }: Slot & { writing: Writing }): ReactNode => {
  const { isBeside } = slot;
  const owner = useWalkOwner();
  if (owner === null) return null;
  if (writing.kind === "asking") return <LoadingLine text="Starting…" size="sm" inline />;
  if (writing.kind === "refused") return <Refused refused={writing} />;
  if (writing.kind === "begun") {
    return (
      <div className={statusClass}>
        <LoadingLine text="Your walkthrough is being written" size="sm" inline />
        <div className={rowClass}>
          <StopWriting owner={owner} {...writing.started} />
        </div>
      </div>
    );
  }
  if (writing.kind === "writing") {
    return <Progress key={writing.its.id} owner={owner} writing={writing} {...slot} />;
  }
  if (writing.kind === "early") {
    return <EndedEarly key={turnKey(writing.its)} owner={owner} ended={writing} {...slot} />;
  }
  return writing.kind === "done" && isBeside ? <Ready done={writing} /> : null;
};

/** From the walkthrough on screen to the one that was written since; nothing while it has no stop. */
const ShowNew = ({ found }: { found: Found }): ReactNode => {
  if (found.state !== "there" || found.standing === "none") return null;
  const { walk, standing } = found;
  return standing === "hidden" ? (
    <Button size="sm" variant="primary" onClick={clearFilter}>
      Show all files
    </Button>
  ) : (
    <Button size="sm" variant="primary" onClick={() => goToFirstStop(walk)}>
      Show the new one
    </Button>
  );
};

const HIDDEN = "Your filter hides all of it.";

const Ready = ({
  done: { its, found },
}: {
  done: Extract<Writing, { kind: "done" }>;
}): ReactNode => {
  if (found.state === "pending") return <Waiting what="The new walkthrough is written." />;
  if (found.state === "failed") return null;
  if (found.state === "none") {
    return (
      <Unavailable>
        <CloseEnd its={its} isBeside />
      </Unavailable>
    );
  }
  if (found.standing === "none") {
    return (
      <Text role="status">
        The new walkthrough is written, but this view shows none of its lines.
      </Text>
    );
  }
  return (
    <div className={statusClass}>
      <Text role="status">
        The new walkthrough is ready.{found.standing === "hidden" && ` ${HIDDEN}`}
      </Text>
      <div className={rowClass}>
        <ShowNew found={found} />
      </div>
    </div>
  );
};

const StopWriting = ({
  owner,
  conversation,
  turn,
}: {
  owner: AiOwner;
  conversation: string;
  turn: string;
}): ReactNode => {
  const stop = useStopAiTurn(owner, conversation);
  const isStopping = stop.variables === turn && (stop.isPending || stop.isSuccess);
  return (
    <Button
      size="sm"
      disabled={isStopping}
      onClick={() =>
        stop.mutate(turn, {
          onError: (reason) => failureToast("Couldn't stop the walkthrough", reason),
        })
      }
    >
      <ButtonProgress busy={isStopping} idleLabel="Stop" busyLabel="Stopping…" />
    </Button>
  );
};

/** Whether purr said that there is nothing to walk through: asked again, it says the same. */
const isForGood = (error: Error): boolean =>
  error instanceof ApiError && error.status === 400 && error.code === undefined;

const Refused = ({
  refused: { error, subject },
}: {
  refused: Extract<Writing, { kind: "refused" }>;
}): ReactNode => {
  const scope = useUi((state) => state.scope);
  const { writer } = useWritings();
  const dismiss = (): void => dismissStart(scope);
  const hasOther = useShownWalk().walk !== null;
  const close = hasOther && (
    <Button size="sm" variant="ghost" onClick={dismiss}>
      Close
    </Button>
  );
  if (isForGood(error)) {
    return (
      <div className={statusClass}>
        <Text role="status">{error.message}</Text>
        {close && <div className={rowClass}>{close}</div>}
      </div>
    );
  }
  return isViewChanged(error) || isCommitsUnread(error) ? (
    <Problem
      text={aiErrorText(error)}
      label="Refresh"
      onClick={() => {
        dismiss();
        void refresh();
      }}
    >
      {close}
    </Problem>
  ) : (
    <Problem
      text={aiErrorText(error)}
      label="Try again"
      onClick={() => void writer?.write(subject)}
    >
      {close}
    </Problem>
  );
};

const count = (n: number, one: string): string =>
  `${n.toLocaleString("en-US")} ${one}${n === 1 ? "" : "s"}`;

const Progress = ({
  owner,
  writing,
  isBeside,
}: Slot & {
  owner: AiOwner;
  writing: Extract<Writing, { kind: "writing" }>;
}): ReactNode => {
  const { its, turn, found, doing, error, followAgain } = writing;
  const walk = readableIn(found);
  const written = walk === null ? null : writtenOf(walk);
  const far =
    written !== null && written.stops > 0
      ? `${count(written.stops, "stop")} so far, ${String(written.percent)}% of the change`
      : doing !== null
        ? activityText(doing)
        : "Reading the change";
  const what = isBeside
    ? "is writing a new walkthrough"
    : isOfPush(its)
      ? "is telling you what is new"
      : "is writing your walkthrough";
  return (
    <div className={statusClass} data-walk-writing="">
      {error === null ? (
        <LoadingLine text={`${its.answeredBy.name} ${what}`} size="sm" inline />
      ) : (
        <Text role="alert">{aiErrorText(error)}</Text>
      )}
      {error === null && (
        <div className={lineClass} title={far}>
          {far}
        </div>
      )}
      {isBeside && found.state === "there" && found.standing === "hidden" && <Text>{HIDDEN}</Text>}
      <div className={rowClass}>
        {error !== null && (
          <Button size="sm" onClick={followAgain}>
            Try again
          </Button>
        )}
        {isBeside && <ShowNew found={found} />}
        <StopWriting owner={owner} conversation={its.id} turn={turn} />
      </div>
    </div>
  );
};

/** Why the turn `id` ended, in the words that came with it. */
const reasonIn = ({ turns }: AiConversation, id: string): string | null => {
  const failed = turns
    .find((turn) => turn.id === id)
    ?.records.findLast((record) => record.kind === "error");
  return failed?.kind === "error" ? failed.message : null;
};

const WHY: Readonly<Record<Exclude<AiOutcome, "done" | "failed">, string>> = {
  limit: "It stopped early.",
  stopped: "You stopped it.",
  unwatched: "It stopped early, since nobody had it open.",
  cut: "It stopped early, since purr was closed.",
};

/**
 * The reader has read how it ended, or stays with what they have: it is not told of again, and
 * nothing is deleted.
 */
const CloseEnd = ({
  its,
  isBeside,
}: Pick<Slot, "isBeside"> & { its: AiConversationSummary }): ReactNode => (
  <Button size="sm" variant="ghost" onClick={() => closeNotice(its, "ended")}>
    {isBeside ? "Keep the old one" : "Close"}
  </Button>
);

/** Framed for who was led here from the notice, also with the mouse. */
const reasonClass = css({
  _focus: {
    outlineWidth: "2px",
    outlineStyle: "solid",
    outlineColor: "accent",
    outlineOffset: "3",
    borderRadius: "xs",
  },
});

/** Where the notice leads who asks why. */
const focusOn = (reason: HTMLElement | null): void => reason?.focus();

const EndedEarly = ({
  owner,
  ended: { its, found, outcome },
  isBeside,
  hasNext = false,
}: Slot & {
  owner: AiOwner;
  ended: Extract<Writing, { kind: "early" }>;
}): ReactNode => {
  const { data, error, refetch } = useAiConversation(owner, its.id);
  const { writer } = useWritings();
  const isReady = useAiReady();
  const isRevealed = useWalkAsk().revealed === turnKey(its);
  const goOn = useMutation({
    networkMode: "always",
    mutationFn: async ({ isGoingOn }: { isGoingOn: boolean }) =>
      isGoingOn ? await writer?.goOn(its.id, its.turn) : await writer?.write(askedAgain(its)),
  });
  // What it has decides whether it goes on or begins anew.
  if (found.state === "pending") return <Waiting what="It stopped early." />;
  if (found.state === "failed") return null;
  if (isBeside && found.state === "there" && found.standing !== "none") {
    // Why, and how it goes on, is under its own list.
    return (
      <div className={statusClass} data-walk-early="">
        <Text role="status">
          The new walkthrough stopped early.{found.standing === "hidden" && ` ${HIDDEN}`}
        </Text>
        <div className={rowClass}>
          <ShowNew found={found} />
        </div>
      </div>
    );
  }
  // One with stops, and nothing else to do, goes on from here whenever the reader likes.
  const hasOwn = found.state === "there" && (!isOfPush(its) || found.news !== "none");
  const close = (hasNext || !hasOwn) && <CloseEnd its={its} isBeside={isBeside} />;
  if (data === undefined) {
    return error === null ? (
      <LoadingLine text="Loading…" size="sm" inline />
    ) : (
      <Problem
        text={`It stopped early, and why could not be read. ${aiErrorText(error)}`}
        label="Try again"
        onClick={() => void refetch()}
      >
        {close}
      </Problem>
    );
  }
  // Without a stop there is nothing to go on from, and whoever answers may be another one by now.
  // After a limit only the same conversation goes on without it.
  const isGoingOn = data.canGoOn && (hasOwn || outcome === "limit");
  const left = found.state === "there" ? 100 - writtenOf(found.walk).percent : 0;
  const reason =
    outcome === "failed"
      ? (reasonIn(data, its.turn) ?? "Something went wrong.")
      : hasOwn
        ? WHY[outcome]
        : `${WHY[outcome]} There was no ${isOfPush(its) ? "new " : ""}stop yet.`;
  const why = isGoingOn || !hasOwn || data.over === null ? reason : `${reason} ${data.over}`;
  const title = hasOwn
    ? "It stopped early"
    : isOfPush(its)
      ? "What is new could not be told"
      : `The ${isBeside ? "new " : ""}walkthrough could not be written`;
  const label = !hasOwn || outcome === "failed" ? "Try again" : "Continue";
  return (
    <div
      ref={isRevealed ? focusOn : undefined}
      tabIndex={-1}
      className={reasonClass}
      data-walk-early=""
    >
      <div className={statusClass}>
        {outcome === "failed" && <Text weight="semibold">{title}</Text>}
        <Text role={outcome === "failed" ? "alert" : "status"}>
          {why}
          {left > 0 && ` ${String(left)}% of the change has no stop yet.`}
        </Text>
        {goOn.error !== null && (
          <Text tone="danger" role="alert">
            {aiErrorText(goOn.error)}
          </Text>
        )}
        <div className={rowClass}>
          {hasNext ? null : !isReady ? (
            <SetUp />
          ) : isGoingOn || !hasOwn ? (
            <Button
              size="sm"
              variant="primary"
              disabled={goOn.isPending || writer === null}
              onClick={() => goOn.mutate({ isGoingOn })}
            >
              <ButtonProgress
                busy={goOn.isPending}
                idleLabel={isGoingOn && !hasOwn ? "Continue" : label}
                busyLabel="Starting…"
              />
            </Button>
          ) : (
            <Begin subject={ALL} label="Write a new one" />
          )}
          {close}
        </div>
      </div>
    </div>
  );
};

const SetUp = (): ReactNode => (
  <Button size="sm" onClick={() => openExclusiveModal("settings")}>
    Set up AI
  </Button>
);

/* ------------------------------------------------------------ after a push */

/** What a push added, with the way to have it told. */
const WhatIsNew = ({
  walk,
  added,
  isMain,
}: {
  walk: Walkthrough;
  added: number;
  isMain: boolean;
}): ReactNode => (
  <div className={statusClass} data-walk-new="">
    <Text role="status">
      {count(added, "line")} {added === 1 ? "is" : "are"} new since this was written.
    </Text>
    <div className={rowClass}>
      <Begin subject={newIn(walk)} label="Walk me through what's new" isMain={isMain} />
    </div>
  </div>
);

const Older = ({ isMain }: { isMain: boolean }): ReactNode => (
  <div className={statusClass} data-walk-older="">
    <Text role="status">
      This walkthrough went on after this, but the rest of it cannot be shown here.
    </Text>
    <div className={rowClass}>
      <Begin subject={ALL} label="Write a new one" isMain={isMain} />
    </div>
  </div>
);

/** Whether there is a stop of it to go to, or can be once it is read. */
const canBeGoneTo = (writing: Writing): boolean =>
  "found" in writing && (writing.found.state === "pending" || writing.found.state === "there");

/** Under the list. */
const Foot = ({ children }: { children: ReactNode }): ReactNode => (
  <div className={footClass} data-walk-next="" onMouseDown={keepFocus}>
    {children}
  </div>
);

/**
 * What is to be known of the walkthroughs, and what can be done next. While one is written there is
 * only that one, and what could not be read goes before all that can be begun. How one ended is over
 * what is offered next.
 */
const Footers = (): ReactNode => {
  const { own, other, unread } = useWritings();
  const isLoading = useCommitsLoading(useRoutedPr());
  const { revealed } = useWalkAsk();
  const isKnown = useIsKnown("its" in own ? own.its : null);
  const running = [own, other].find(isUnderWay);
  if (unread?.isFailed || running !== undefined) {
    return (
      <>
        {unread?.isFailed && (
          <Foot>
            <NotRead failed={unread} />
          </Foot>
        )}
        {running !== undefined && (
          <Foot>
            <Status writing={running} isBeside={running === other} />
          </Foot>
        )}
      </>
    );
  }
  if (own.kind === "refused") {
    return (
      <Foot>
        <Status writing={own} isBeside={false} />
      </Foot>
    );
  }
  const walk = "found" in own && own.found.state === "there" ? own.found.walk : null;
  const added = walk?.push?.added ?? 0;
  const hasNext = walk !== null && (walk.isOlder === true || added > 0);
  const hasOther = other.kind !== "none";
  const isOtherNext = canBeGoneTo(other);
  const beside = hasOther && (
    <Foot>
      <Status writing={other} isBeside hasNext={hasNext} />
    </Foot>
  );
  const isEndSaid = !hasNext || !isKnown || ("its" in own && revealed === turnKey(own.its));
  return (
    <>
      {walk === null && isLoading && (
        <Foot>
          <Waiting />
        </Foot>
      )}
      {walk !== null && own.kind === "early" && isEndSaid && (
        <Foot>
          <Status writing={own} isBeside={false} hasNext={hasNext || hasOther} />
        </Foot>
      )}
      {!isOtherNext && beside}
      {hasNext && (
        <Foot>
          {walk.isOlder === true ? (
            <Older isMain={!isOtherNext} />
          ) : (
            <WhatIsNew walk={walk} added={added} isMain={!isOtherNext} />
          )}
        </Foot>
      )}
      {isOtherNext && beside}
    </>
  );
};

/** The sidebar of a walkthrough: the way to get one, or its list with how it goes under it. */
export const WalkColumn = (): ReactNode => {
  const walk = useWalkView();
  if (walk === null) return <Start />;
  return (
    <>
      <WalkSidebar key={walk.view.walk.id} view={walk.view} isCurrent={walk.isCurrent} />
      <Footers />
    </>
  );
};
