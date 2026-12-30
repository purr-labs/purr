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
import { HEAD_SCOPE, parseScope, sameScope } from "../../lib/scope.ts";
import { endOf } from "../../lib/walkKnown.ts";
import type { WalkState } from "../../lib/walkState.ts";
import { writtenOf } from "../../lib/walkWritten.ts";
import {
  aiErrorText,
  dismissAiStart,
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
import { useShownWalk, useWalkRead } from "../../queries/walkthrough.ts";
import { WALKTHROUGH } from "../../ask.ts";
import { openExclusiveModal, useUi } from "../../store.ts";
import { useWalkView } from "../../walk.ts";
import {
  ALL,
  askedAgain,
  clearFilter,
  closeNotice,
  continueWriting,
  failureText,
  goToFirstStop,
  isOfPush,
  isUnderWay,
  isUnsettled,
  keepWalk,
  letGoOfWalk,
  pickSidebar,
  readableIn,
  retryOf,
  useHasWalkthrough,
  useWalkAsk,
  useWalkOwner,
  useWritings,
  writeWalkthrough,
  writeWhatIsNew,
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
  const { own, other } = useWritings();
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
              disabled={!isReady || [own, other].some((one) => isUnderWay(one) || isUnsettled(one))}
              onClick={() => void writeWalkthrough(ALL)}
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

const Start = (): ReactNode => {
  const scope = useUi((state) => state.scope);
  const provider = useAiProvider();
  const isReady = useAiReady();
  const { own, other, isBeside } = useWritings();
  const isLoading = useCommitsLoading(useRoutedPr());
  const writing = other.kind === "none" || other.kind === "unread" ? own : other;
  if (provider.data === undefined) {
    return (
      <div className={startClass}>
        {provider.error === null ? (
          <LoadingLine text="Loading…" size="sm" inline />
        ) : (
          <Problem
            text={aiErrorText(provider.error)}
            label="Try again"
            onClick={() => void provider.refetch()}
          />
        )}
      </div>
    );
  }
  // Nothing is begun before it is known that there is none.
  const hasNone = writing.kind === "none" || writing.kind === "unread";
  const unread = hasNone ? [other, own].find((one) => one.kind === "unread") : undefined;
  if (unread !== undefined && (unread.error !== null || !unread.isListed)) {
    return (
      <div className={startClass}>
        {unread.error === null ? (
          <Waiting />
        ) : (
          <NotRead failed={unread}>{!isReady && <SetUp />}</NotRead>
        )}
      </div>
    );
  }
  // One that is there and not read yet, or not over the versions on screen: that is for its own read
  // to say, whatever became of another one.
  const hasOne =
    isBeside ||
    writing.kind === "done" ||
    (writing.kind === "early" && writing.found.state !== "none") ||
    (writing.kind === "writing" && writing.found.state === "there");
  if (hasOne) {
    return (
      <div className={startClass}>
        <ToCome own={isBeside ? own : writing} />
        {isUnderWay(writing) && <Status writing={writing} isBeside={writing === other} />}
      </div>
    );
  }
  const isBegun = !hasNone && writing.kind !== "asking";
  return (
    <div className={startClass} data-walk-start="">
      {!isBegun && (
        <p className={promiseClass}>
          Read {nameOfView(scope)} one small step at a time, in the order that makes sense.
        </p>
      )}
      {isBegun ? (
        <>
          <Status writing={writing} isBeside={false} />
          {writing.kind === "writing" && writing.error === null && (
            <Text tone="muted">
              You can look around meanwhile. purr tells you when the first stop is ready.
            </Text>
          )}
        </>
      ) : (
        <div className={wideClass}>
          {isReady ? (
            <Button
              variant="primary"
              disabled={writing.kind === "asking" || unread !== undefined}
              onClick={() => void writeWalkthrough(ALL)}
            >
              <ButtonProgress
                busy={writing.kind === "asking"}
                idleLabel="Walk me through it"
                busyLabel="Starting…"
              />
            </Button>
          ) : (
            <Button variant="primary" onClick={() => openExclusiveModal("settings")}>
              Set up AI first
            </Button>
          )}
        </div>
      )}
      {unread !== undefined && isLoading && isReady && <Waiting />}
    </div>
  );
};

/** Until a walkthrough is read for what is on screen, nothing can be done with it. */
const Waiting = ({ what }: { what?: string }): ReactNode => {
  const isWaiting = useCommitsLoading(useRoutedPr());
  const text = isWaiting ? "The change is still loading…" : "Loading…";
  return <LoadingLine text={what === undefined ? text : `${what} ${text}`} size="sm" inline />;
};

/** One that could not be read: what it is, and what can be done with it, is known only after that. */
const NotRead = ({
  failed: { error, readAgain },
  children,
}: {
  failed: Pick<Extract<Found, { state: "failed" }>, "error" | "readAgain">;
  children?: ReactNode;
}): ReactNode => (
  <Problem text={failureText(error)} {...retryOf(error, readAgain)}>
    {children}
  </Problem>
);

/** One that was written, while there is none to show. */
const ToCome = ({ own }: { own: Writing }): ReactNode => {
  const its = useWalkRead();
  const read = "found" in own ? own.found : its;
  if (read.state === "failed") return <NotRead failed={read} />;
  return read.state === "none" ? <Problem text={UNAVAILABLE} {...NEW_ONE} /> : <Waiting />;
};

const UNAVAILABLE = "The walkthrough that was written cannot be shown for this version any more.";

const NEW_ONE = { label: "Write a new one", onClick: () => void writeWalkthrough(ALL) };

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
      <Button size="sm" onClick={onClick}>
        {label}
      </Button>
      {children}
    </div>
  </div>
);

interface Slot {
  /** Whether it goes on beside the walkthrough on screen. */
  isBeside: boolean;
}

/** How it goes with one of them; nothing once it is written and on screen. */
const Status = ({ writing, isBeside }: Slot & { writing: Writing }): ReactNode => {
  const owner = useWalkOwner();
  if (owner === null) return null;
  if (writing.kind === "asking") return <LoadingLine text="Starting…" size="sm" inline />;
  if (writing.kind === "refused") return <Refused owner={owner} refused={writing} />;
  if (writing.kind === "begun") return <Begun owner={owner} begun={writing} />;
  if (writing.kind === "writing") {
    return <Progress key={writing.its.id} owner={owner} writing={writing} isBeside={isBeside} />;
  }
  if (writing.kind === "early") {
    return <EndedEarly key={writing.its.id} owner={owner} ended={writing} isBeside={isBeside} />;
  }
  return writing.kind === "done" && isBeside ? <Ready done={writing} /> : null;
};

/** From the walkthrough on screen to the one that was written since; nothing while it has no stop. */
const ShowNew = ({ found }: { found: Found }): ReactNode => {
  if (found.state !== "there" || found.standing === "none") return null;
  const { walk, standing } = found;
  return standing === "hidden" ? (
    <Button size="sm" onClick={clearFilter}>
      Show all files
    </Button>
  ) : (
    <Button size="sm" onClick={() => goToFirstStop(walk)}>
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
  if (found.state === "failed") return <NotRead failed={found} />;
  if (found.state === "none") {
    return (
      <Problem text={UNAVAILABLE} {...NEW_ONE}>
        <KeepOld its={its} />
      </Problem>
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

/** One that was begun while the list of them could not be read: that is read again, nothing begun. */
const Begun = ({
  owner,
  begun: { started, error, readAgain },
}: {
  owner: AiOwner;
  begun: Extract<Writing, { kind: "begun" }>;
}): ReactNode => (
  <Problem
    text={`Your walkthrough is being written, but how far it is could not be read.${error === null ? "" : ` ${aiErrorText(error)}`}`}
    label="Try again"
    onClick={readAgain}
  >
    <StopWriting owner={owner} {...started} />
  </Problem>
);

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
      {isStopping ? "Stopping…" : "Stop"}
    </Button>
  );
};

/** Whether purr said that there is nothing to walk through: asked again, it says the same. */
const isForGood = (error: Error): boolean =>
  error instanceof ApiError && error.status === 400 && error.code === undefined;

const Refused = ({
  owner,
  refused: { error, subject },
}: {
  owner: AiOwner;
  refused: Extract<Writing, { kind: "refused" }>;
}): ReactNode => {
  const { scope } = useUi.getState();
  const dismiss = (): void =>
    dismissAiStart(owner, "walkthrough", ({ body }) => sameScope(body.scope, scope));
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
      onClick={() => void writeWalkthrough(subject)}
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
      {found.state === "failed" && <NotRead failed={found} />}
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

/** Why its last turn ended, in the words that came with it. */
const reasonIn = ({ turns }: AiConversation): string | null => {
  const failed = turns.at(-1)?.records.findLast((record) => record.kind === "error");
  return failed?.kind === "error" ? failed.message : null;
};

const WHY: Readonly<Record<Exclude<AiOutcome, "done" | "failed">, string>> = {
  limit: "It stopped early.",
  stopped: "You stopped it.",
  unwatched: "It stopped early, since nobody had it open.",
  cut: "It stopped early, since purr was closed.",
};

/** Whether the conversation has a stop of its own: what was there before a push is not. */
const hasOwnStop = ({ turns }: AiConversation): boolean =>
  turns.some(({ records }) =>
    records.some((record) => record.kind === "result" && record.type === "add_stop"),
  );

/**
 * The reader stays with what they have. That is their own choice, of the one they were shown: it is
 * not told of again, and nothing is deleted.
 */
const KeepOld = ({ its }: { its: AiConversationSummary }): ReactNode => (
  <Button size="sm" variant="ghost" onClick={() => closeNotice(its, true)}>
    Keep the old one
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
}: Slot & {
  owner: AiOwner;
  ended: Extract<Writing, { kind: "early" }>;
}): ReactNode => {
  const { data, error, refetch } = useAiConversation(owner, its.id);
  const isReady = useAiReady();
  const isRevealed = useWalkAsk().revealed === endOf(its);
  const goOn = useMutation({
    networkMode: "always",
    mutationFn: async (turn: string | null) => {
      if (turn === null) await writeWalkthrough(askedAgain(its));
      else await continueWriting(its.id, turn);
    },
  });
  // What it has decides whether it goes on or begins anew.
  if (found.state === "pending") return <Waiting what="It stopped early." />;
  if (found.state === "failed") return <NotRead failed={found} />;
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
  const keep = isBeside && <KeepOld its={its} />;
  if (data === undefined) {
    return error === null ? (
      <LoadingLine text="Loading…" size="sm" inline />
    ) : (
      <Problem
        text={`It stopped early, and why could not be read. ${aiErrorText(error)}`}
        label="Try again"
        onClick={() => void refetch()}
      >
        {keep}
      </Problem>
    );
  }
  const hasStop = isOfPush(its) ? hasOwnStop(data) : found.state === "there";
  // Without a stop there is nothing to go on from, and whoever answers may be another one by now.
  // After a limit only the same conversation goes on without it.
  const isGoingOn = data.canGoOn && (hasStop || outcome === "limit");
  const last = data.turns.at(-1)?.id ?? null;
  const left = found.state === "there" ? 100 - writtenOf(found.walk).percent : 0;
  const reason =
    outcome === "failed"
      ? (reasonIn(data) ?? "Something went wrong.")
      : hasStop
        ? WHY[outcome]
        : `${WHY[outcome]} There was no ${isOfPush(its) ? "new " : ""}stop yet.`;
  const why = isGoingOn || !hasStop || data.over === null ? reason : `${reason} ${data.over}`;
  const title = hasStop
    ? "It stopped early"
    : isOfPush(its)
      ? "What is new could not be told"
      : `The ${isBeside ? "new " : ""}walkthrough could not be written`;
  const label = !hasStop || outcome === "failed" ? "Try again" : "Continue";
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
          {!isReady ? (
            <SetUp />
          ) : isGoingOn || !hasStop ? (
            <Button
              size="sm"
              variant={hasStop ? "default" : "primary"}
              disabled={goOn.isPending}
              onClick={() => goOn.mutate(isGoingOn ? last : null)}
            >
              <ButtonProgress
                busy={goOn.isPending}
                idleLabel={isGoingOn && !hasStop ? "Continue" : label}
                busyLabel="Starting…"
              />
            </Button>
          ) : (
            <Button size="sm" onClick={NEW_ONE.onClick}>
              {NEW_ONE.label}
            </Button>
          )}
          {keep}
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
const WhatIsNew = ({ walk, added }: { walk: Walkthrough; added: number }): ReactNode => {
  const isReady = useAiReady();
  return (
    <div className={statusClass} data-walk-new="">
      <Text role="status">
        {count(added, "line")} {added === 1 ? "is" : "are"} new since this was written.
      </Text>
      <div className={rowClass}>
        {isReady ? (
          <Button size="sm" onClick={() => writeWhatIsNew(walk)}>
            Walk me through what's new
          </Button>
        ) : (
          <SetUp />
        )}
      </div>
    </div>
  );
};

const Older = (): ReactNode => {
  const isReady = useAiReady();
  return (
    <div className={statusClass} data-walk-older="">
      <Text role="status">
        This walkthrough went on after this, but the rest of it cannot be shown here.
      </Text>
      <div className={rowClass}>
        {isReady ? (
          <Button size="sm" onClick={NEW_ONE.onClick}>
            {NEW_ONE.label}
          </Button>
        ) : (
          <SetUp />
        )}
      </div>
    </div>
  );
};

/** How it goes with the walkthrough on screen; null when there is nothing to say. */
const ownStatus = (writing: Writing, isLoading: boolean): ReactNode => {
  if (writing.kind === "none") return null;
  if (writing.kind === "unread") {
    const { error, readAgain } = writing;
    return error && <NotRead failed={{ error, readAgain }} />;
  }
  if (writing.kind === "done" || writing.kind === "early") {
    const { found, kind } = writing;
    if (found.state === "failed") return <NotRead failed={found} />;
    if (found.state === "pending" && kind === "done") return isLoading ? <Waiting /> : null;
    if (found.state === "there") {
      const { walk } = found;
      const added = walk.push?.added ?? 0;
      if (walk.isOlder === true) return <Older />;
      if (added > 0) return <WhatIsNew walk={walk} added={added} />;
    }
    if (kind === "done") return null;
  }
  return <Status writing={writing} isBeside={false} />;
};

/** The sidebar of a walkthrough: the way to get one, or its list with how it goes under it. */
export const WalkColumn = (): ReactNode => {
  const walk = useWalkView();
  const { own, other } = useWritings();
  const isLoading = useCommitsLoading(useRoutedPr());
  if (walk === null) return <Start />;
  const { view, isCurrent } = walk;
  const about = ownStatus(own, isLoading);
  const isOther = other.kind !== "none" && other.kind !== "unread";
  return (
    <>
      <WalkSidebar key={view.walk.id} view={view} isCurrent={isCurrent} />
      {about !== null && (
        <div className={footClass} onMouseDown={keepFocus}>
          {about}
        </div>
      )}
      {isOther && (
        <div className={footClass} onMouseDown={keepFocus}>
          <Status writing={other} isBeside />
        </div>
      )}
    </>
  );
};
