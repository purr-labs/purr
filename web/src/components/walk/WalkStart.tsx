// How a reader comes to a walkthrough: the switch to it, what is there before there is one, and how
// it goes while one is written. That is under the list, so nothing it says moves a stop.
import type { AiConversation, AiOutcome } from "@purr/api-types";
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
import type { WalkState } from "../../lib/walkState.ts";
import { writtenOf } from "../../lib/walkWritten.ts";
import {
  aiErrorText,
  dismissAiStart,
  isViewChanged,
  useAiConversation,
  useAiProvider,
  useAiReady,
  useDeleteAiConversations,
  useStopAiTurn,
  type AiOwner,
} from "../../queries/ai.ts";
import { useLastWalkthrough, useWalkthrough } from "../../queries/walkthrough.ts";
import { openExclusiveModal, useUi } from "../../store.ts";
import { useWalkView } from "../../walk.ts";
import {
  ALL,
  continueWriting,
  goToFirstStop,
  leaveWalkthrough,
  pickSidebar,
  useIsOtherShown,
  useWalkConversations,
  useWalkOwner,
  useWriting,
  writeWalkthrough,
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
  const conversations = useWalkConversations();
  const isReady = useAiReady();
  const remove = useDeleteAiConversations(owner);
  const last = conversations.at(-1);
  if (last === undefined) return null;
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
              disabled={!isReady || last.running !== null}
              onClick={() => void writeWalkthrough(ALL)}
            />
            <MenuItem
              tone="danger"
              icon={<Trash2 size={14} aria-hidden="true" />}
              label="Delete"
              disabled={remove.isPending}
              onClick={() => {
                leaveWalkthrough();
                remove.mutate(
                  conversations.map(({ id }) => id),
                  { onError: (reason) => failureToast("Couldn't delete the walkthrough", reason) },
                );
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

const Start = ({ writing }: { writing: Writing }): ReactNode => {
  const scope = useUi((state) => state.scope);
  const provider = useAiProvider();
  const isReady = useAiReady();
  const read = useWalkthrough();
  if (provider.data === undefined || writing.kind === "unread") {
    const failed = writing.kind === "unread" ? writing : null;
    const error = failed?.error ?? provider.error;
    return (
      <div className={startClass}>
        {error === null ? (
          <LoadingLine text="Loading…" size="sm" inline />
        ) : (
          <Problem
            text={aiErrorText(error)}
            label="Try again"
            onClick={failed?.readAgain ?? (() => void provider.refetch())}
          />
        )}
      </div>
    );
  }
  // One that is there and not read yet, or not over the versions on screen.
  const isToCome = writing.kind === "done" || ("hasStop" in writing && writing.hasStop);
  if (isToCome) {
    return (
      <div className={startClass}>
        {read.error === null || read.isFetching ? (
          <LoadingLine text="Loading…" size="sm" inline />
        ) : (
          <Problem
            text={aiErrorText(read.error)}
            label="Try again"
            onClick={() => void read.refetch()}
          />
        )}
      </div>
    );
  }
  const isBegun = writing.kind !== "none" && writing.kind !== "asking";
  return (
    <div className={startClass} data-walk-start="">
      {!isBegun && (
        <p className={promiseClass}>
          Read {nameOfView(scope)} one small step at a time, in the order that makes sense.
        </p>
      )}
      {isBegun ? (
        <>
          <Status writing={writing} />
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
              disabled={writing.kind === "asking"}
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
    </div>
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
      <Button size="sm" onClick={onClick}>
        {label}
      </Button>
      {children}
    </div>
  </div>
);

/** How it goes with the one asked for last; nothing once it is written. */
const Status = ({ writing }: { writing: Writing }): ReactNode => {
  const owner = useWalkOwner();
  if (owner === null) return null;
  if (writing.kind === "asking") return <LoadingLine text="Starting…" size="sm" inline />;
  if (writing.kind === "refused") return <Refused owner={owner} refused={writing} />;
  if (writing.kind === "writing") return <Progress owner={owner} writing={writing} />;
  if (writing.kind === "early") {
    return <EndedEarly key={writing.its.id} owner={owner} ended={writing} />;
  }
  return writing.kind === "done" ? <Ready conversation={writing.its.id} /> : null;
};

/** From the walkthrough on screen to the one that was written since. */
const ShowNew = ({ conversation }: { conversation: string }): ReactNode => (
  <Button size="sm" onClick={() => goToFirstStop(conversation)}>
    Show the new one
  </Button>
);

const Ready = ({ conversation }: { conversation: string }): ReactNode => (
  <div className={statusClass}>
    <Text role="status">The new walkthrough is ready.</Text>
    <div className={rowClass}>
      <ShowNew conversation={conversation} />
    </div>
  </div>
);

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
  const dismiss = (): void => dismissAiStart(owner, "walkthrough");
  const hasOther = useWalkthrough().data?.walkthrough != null;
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
  return isViewChanged(error) ? (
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
  writing: { its, turn, hasStop, doing, error, followAgain },
}: {
  owner: AiOwner;
  writing: Extract<Writing, { kind: "writing" }>;
}): ReactNode => {
  const stop = useStopAiTurn(owner, its.id);
  const isOther = useIsOtherShown(its.id);
  const walk = useLastWalkthrough();
  const isStopping = stop.variables === turn && (stop.isPending || stop.isSuccess);
  const written = hasStop && walk !== null ? writtenOf(walk) : null;
  const far =
    written !== null
      ? `${count(written.stops, "stop")} so far, ${String(written.percent)}% of the change`
      : doing !== null
        ? activityText(doing)
        : "Reading the change";
  return (
    <div className={statusClass} data-walk-writing="">
      {error === null ? (
        <LoadingLine
          text={
            isStopping
              ? "Stopping…"
              : `${its.answeredBy.name} is writing ${isOther ? "a new" : "your"} walkthrough`
          }
          size="sm"
          inline
        />
      ) : (
        <Text role="alert">{aiErrorText(error)}</Text>
      )}
      {error === null && (
        <div className={lineClass} title={far}>
          {far}
        </div>
      )}
      <div className={rowClass}>
        {error !== null && (
          <Button size="sm" onClick={followAgain}>
            Try again
          </Button>
        )}
        {isOther && hasStop && <ShowNew conversation={its.id} />}
        <Button
          size="sm"
          disabled={isStopping}
          onClick={() =>
            stop.mutate(turn, {
              onError: (reason) => failureToast("Couldn't stop the walkthrough", reason),
            })
          }
        >
          Stop
        </Button>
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

const EndedEarly = ({
  owner,
  ended: { its, hasStop, outcome },
}: {
  owner: AiOwner;
  ended: Extract<Writing, { kind: "early" }>;
}): ReactNode => {
  const { data, error } = useAiConversation(owner, its.id);
  const isReady = useAiReady();
  const walk = useLastWalkthrough();
  const isOther = useIsOtherShown(its.id);
  const remove = useDeleteAiConversations(owner);
  const last = data?.turns.at(-1)?.id;
  // Without a stop there is nothing to go on from, and whoever answers may be another one by now.
  // After a limit only the same conversation goes on without it.
  const canGoOn = data?.canGoOn === true && (hasStop || outcome === "limit");
  const goOn = useMutation({
    networkMode: "always",
    mutationFn: async (turn: string | null) => {
      if (turn === null) await writeWalkthrough(its.subject);
      else await continueWriting(its.id, turn);
    },
  });
  if (data === undefined && error === null) return <LoadingLine text="Loading…" size="sm" inline />;
  if (isOther && hasStop) {
    // Why, and how it goes on, is under its own list.
    return (
      <div className={statusClass} data-walk-early="">
        <Text role="status">The new walkthrough stopped early.</Text>
        <div className={rowClass}>
          <ShowNew conversation={its.id} />
        </div>
      </div>
    );
  }
  const left = hasStop && walk !== null ? 100 - writtenOf(walk).percent : 0;
  const reason = data === undefined ? null : reasonIn(data);
  const why =
    outcome === "failed"
      ? (reason ?? "Something went wrong.")
      : hasStop
        ? WHY[outcome]
        : `${WHY[outcome]} There was no stop yet.`;
  const label = !hasStop || outcome === "failed" ? "Try again" : "Continue";
  return (
    <div className={statusClass} data-walk-early="">
      {outcome === "failed" && (
        <Text weight="semibold">
          {hasStop
            ? "It stopped early"
            : `The ${isOther ? "new " : ""}walkthrough could not be written`}
        </Text>
      )}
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
        {isReady ? (
          (canGoOn || !hasStop) && (
            <Button
              size="sm"
              variant={hasStop ? "default" : "primary"}
              disabled={goOn.isPending}
              onClick={() => goOn.mutate(canGoOn ? (last ?? null) : null)}
            >
              <ButtonProgress busy={goOn.isPending} idleLabel={label} busyLabel="Starting…" />
            </Button>
          )
        ) : (
          <Button size="sm" onClick={() => openExclusiveModal("settings")}>
            Set up AI
          </Button>
        )}
        {isOther && (
          <Button
            size="sm"
            variant="ghost"
            disabled={remove.isPending}
            onClick={() => remove.mutate([its.id])}
          >
            Keep the old one
          </Button>
        )}
      </div>
    </div>
  );
};

/** The sidebar of a walkthrough: the way to get one, or its list with how it goes under it. */
export const WalkColumn = (): ReactNode => {
  const walk = useWalkView();
  const writing = useWriting();
  if (walk === null) return <Start writing={writing} />;
  const { view, isCurrent } = walk;
  const hasStatus =
    writing.kind === "done"
      ? writing.hasStop && writing.its.id !== view.walk.conversation
      : writing.kind !== "none" && writing.kind !== "unread";
  return (
    <>
      <WalkSidebar key={view.walk.conversation} view={view} isCurrent={isCurrent} />
      {hasStatus && (
        <div className={footClass} onMouseDown={keepFocus}>
          <Status writing={writing} />
        </div>
      )}
    </>
  );
};
