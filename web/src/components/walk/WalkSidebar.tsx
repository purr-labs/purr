// The sidebar of a walkthrough: its parts, the stops of the one the reader is in, and the files of
// that stop. A click is a jump, a tick marks all of what it stands for in one go.
import type { WalkFile } from "@purr/api-types";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { css, cva } from "styled-system/css";

import { Button, EmptyState, ListRow, Segmented } from "@/ui";
import { openStop } from "../../actions.ts";
import { baseName, splitName } from "../../lib/fileName.ts";
import { keepFocus } from "../../lib/keepFocus.ts";
import { showInList } from "../../lib/showInList.ts";
import type { WalkStep } from "../../lib/walkPath.ts";
import type { WalkState } from "../../lib/walkState.ts";
import { useUi } from "../../store.ts";
import {
  openSteps,
  setSidebarMode,
  setStepsReviewed,
  showAllFiles,
  tickFile,
  useWalkSpot,
  type WalkSpot,
  type WalkView,
} from "../../walk.ts";
import { TriStateTick } from "../FilePane.tsx";

/** A stop with more files than anyone reads in a list shows the first of them. */
const FILES_SHOWN = 100;

const switchClass = css({
  flex: "none",
  display: "flex",
  "& > *": { flex: "[1]" },
  paddingBlock: "3",
  paddingInline: "4",
});

const SIDEBAR_MODES = [
  { value: "files", label: "Files" },
  { value: "walk", label: "Walkthrough" },
] as const satisfies readonly { value: WalkState["mode"]; label: string }[];

/** Which list the sidebar has. */
export const SidebarSwitch = ({ mode }: { mode: WalkState["mode"] }): ReactNode => (
  <div className={switchClass} onMouseDown={keepFocus}>
    <Segmented
      aria-label="Sidebar"
      fullWidth
      value={mode}
      options={SIDEBAR_MODES}
      onValueChange={setSidebarMode}
    />
  </div>
);

const listClass = css({
  flex: "[1]",
  minHeight: "[0]",
  overflowY: "auto",
  scrollbarGutter: "stable",
  scrollbarColor: "[color-mix(in srgb, {colors.text} 24%, transparent) transparent]",
  scrollbarWidth: "thin",
  display: "flex",
  flexDirection: "column",
  gap: "1",
  paddingBlock: "2",
  paddingInline: "4",
});

const groupClass = css({ display: "flex", flexDirection: "column", gap: "1" });
const filesClass = css({
  display: "flex",
  flexDirection: "column",
  gap: "1",
  paddingInlineStart: "7",
});
const stopsClass = css({
  display: "flex",
  flexDirection: "column",
  gap: "1",
  paddingInlineStart: "6",
});

const rowRecipe = cva({
  base: {
    display: "flex",
    alignItems: "flex-start",
    borderRadius: "sm",
    paddingInlineStart: "3",
  },
  variants: {
    isCurrent: {
      true: { background: "[color-mix(in srgb, {colors.accent} 22%, transparent)]" },
      false: {},
    },
  },
});

/** On the first line of a title that wraps, as the count is. */
const tickClass = css({
  flex: "none",
  display: "flex",
  alignItems: "center",
  height: "[26px]",
});

const buttonClass = css({
  flex: "[1]",
  minWidth: "[0]",
  display: "flex",
  "& > *": { minWidth: "[0]" },
});

const nameRecipe = cva({
  base: { flex: "[1]", minWidth: "[0]", overflowWrap: "anywhere", lineHeight: "[1.35]" },
  variants: {
    kind: {
      title: { fontWeight: "semibold" },
      file: { display: "flex", fontFamily: "mono", fontSize: "code", whiteSpace: "nowrap" },
    },
    isDone: { true: { color: "text.muted" }, false: {} },
  },
});

const nameStartClass = css({ overflow: "hidden", textOverflow: "ellipsis" });
const nameEndClass = css({ flex: "none" });

const countClass = css({
  flex: "none",
  alignSelf: "flex-start",
  lineHeight: "[1.6]",
  fontSize: "caption",
  color: "text.muted",
  fontVariantNumeric: "tabular-nums",
});

const skippedClass = css({ flex: "none", fontSize: "caption", color: "yellow" });

const noteClass = css({
  display: "flex",
  flexWrap: "wrap",
  alignItems: "center",
  gap: "2",
  paddingBlock: "3",
  paddingInline: "3",
  color: "text.muted",
  fontSize: "small",
});

const progressClass = css({
  flex: "none",
  display: "flex",
  flexDirection: "column",
  gap: "2",
  paddingBlock: "3",
  paddingInline: "5",
  color: "text.muted",
  fontSize: "small",
  fontVariantNumeric: "tabular-nums",
});

const barClass = css({
  display: "block",
  height: "[4px]",
  borderRadius: "full",
  background: "control.bg",
  overflow: "hidden",
  "& span": { display: "block", height: "full", background: "accent" },
});

interface RowProps {
  label: string;
  /** Set for a file, whose name is cut in the middle. */
  isFile?: boolean;
  files: readonly WalkFile[];
  view: WalkView;
  canMark: boolean;
  isCurrent?: boolean;
  isSkipped?: boolean;
  onOpen: () => void;
  onTick: (reviewed: boolean) => void;
}

const Row = ({
  label,
  isFile = false,
  files,
  view,
  canMark,
  isCurrent = false,
  isSkipped = false,
  onOpen,
  onTick,
}: RowProps): ReactNode => {
  const { changed, left, isDone } = view.progressOf(files);
  // These are marked one change at a time, on their page: nothing else shows what is marked.
  const isOneByOne = files.some(({ open }) => open !== undefined);
  const name = isFile ? baseName(label) : label;
  const [start, end] = isFile ? splitName(name) : [name, ""];
  return (
    <div
      className={rowRecipe({ isCurrent })}
      data-walk-row=""
      data-current={isCurrent ? "" : undefined}
      title={isOneByOne ? "Each of these changes is marked on its page" : undefined}
    >
      <span className={tickClass}>
        <TriStateTick
          label={isFile ? label : name}
          isAll={isDone}
          isSome={!isDone && left < changed}
          disabled={!canMark || isOneByOne}
          onToggle={onTick}
        />
      </span>
      <span className={buttonClass}>
        <ListRow
          aria-current={isCurrent ? "step" : undefined}
          title={isFile ? label : undefined}
          onClick={onOpen}
        >
          <span className={nameRecipe({ kind: isFile ? "file" : "title", isDone })}>
            {isFile ? (
              <>
                <span className={nameStartClass}>{start}</span>
                <span className={nameEndClass}>{end}</span>
              </>
            ) : (
              name
            )}
          </span>
          {isSkipped && !isDone && <span className={skippedClass}>skipped</span>}
          {changed > 0 && (
            <span className={countClass} title="Changed lines">
              {changed.toLocaleString("en-US")}
            </span>
          )}
        </ListRow>
      </span>
    </div>
  );
};

interface ListProps {
  view: WalkView;
  spot: WalkSpot;
  canMark: boolean;
}

/** The files of whole stops, of which `steps` have every step. */
const filesOf = (steps: readonly WalkStep[]): WalkFile[] =>
  [...new Set(steps.map(({ stop }) => stop))].flatMap(({ files }) => files);

/** The files of the stop the reader is at. */
const StopFiles = ({
  view,
  spot,
  canMark,
  steps,
}: ListProps & { steps: readonly WalkStep[] }): ReactNode => {
  const [isAllShown, setIsAllShown] = useState(false);
  const path = useUi((state) => state.path);
  const [first] = steps;
  if (first === undefined) return null;
  const { stop } = first;
  const files = isAllShown ? stop.files : stop.files.slice(0, FILES_SHOWN);
  return (
    <div className={filesClass}>
      {files.map((file) => {
        const step = steps.find((one) => one.path === file.path);
        return (
          <Row
            key={file.path}
            label={file.path}
            isFile
            files={[file]}
            view={view}
            canMark={canMark}
            isCurrent={spot.step?.stop.id === stop.id && file.path === path}
            isSkipped={step !== undefined && spot.state.skipped.includes(step.id)}
            onOpen={() => {
              if (step !== undefined) openSteps(({ id }) => id === step.id);
              else openFileOfGroup(stop.id, file);
            }}
            onTick={(reviewed) => {
              // Here the reader stays: only the page's own tick and `r` go on.
              if (step !== undefined) void setStepsReviewed(view, [step], reviewed);
              else tickFile(stop.id, file.path, reviewed);
            }}
          />
        );
      })}
      {files.length < stop.files.length && (
        <Button size="sm" variant="ghost" onClick={() => setIsAllShown(true)}>
          Show the other {String(stop.files.length - files.length)}
        </Button>
      )}
    </div>
  );
};

const openFileOfGroup = (stop: string, { path, lines }: WalkFile): void => {
  const [added] = lines.after;
  const [removed] = lines.before;
  if (added !== undefined) openStop(stop, { path, side: "RIGHT", line: added.start });
  else openStop(stop, { path, side: "LEFT", line: removed?.start ?? 1 });
};

/** Stops in a row, with the files under the one the reader is at when it has more than one. */
const Stops = ({
  steps,
  at,
  ...list
}: ListProps & {
  steps: readonly WalkStep[];
  at: WalkStep | null;
}): ReactNode =>
  [...Map.groupBy(steps, ({ stop }) => stop.id).values()].map((its) => {
    const { stop } = its[0]!;
    const isHere = at?.stop.id === stop.id;
    const hasFiles = isHere && stop.files.length > 1;
    const { skipped } = list.spot.state;
    return (
      <div key={stop.id} className={groupClass}>
        <Row
          label={stop.title}
          files={stop.files}
          view={list.view}
          canMark={list.canMark}
          isCurrent={isHere && !hasFiles}
          isSkipped={!hasFiles && its.some(({ id }) => skipped.includes(id))}
          onOpen={() => openSteps((step) => step.stop.id === stop.id)}
          onTick={(reviewed) => void setStepsReviewed(list.view, its, reviewed)}
        />
        {hasFiles && <StopFiles {...list} steps={its} />}
      </div>
    );
  });

/** The parts and stops of a walkthrough, and how much of it is reviewed. */
export const WalkSidebar = ({
  view,
  isCurrent: canMark,
}: {
  view: WalkView;
  /** False while its lines are not those on screen: nothing of it can be marked. */
  isCurrent: boolean;
}): ReactNode => {
  const spot = useWalkSpot(view);
  const listRef = useRef<HTMLDivElement | null>(null);
  const at = spot.isAtEnd
    ? null
    : (spot.step ?? view.steps.find(({ id }) => id === spot.state.path) ?? null);
  const atId = at?.id;
  useEffect(() => {
    const row = listRef.current?.querySelector<HTMLElement>("[data-current]");
    if (listRef.current && row) showInList(listRef.current, row, false);
  }, [atId]);

  const list = { view, spot, canMark };
  const { parts } = view.walk;
  const all = view.progressOf(filesOf(view.steps));
  const { files: hidden, left: hiddenLeft } = view.hidden;
  return (
    <>
      <div
        ref={listRef}
        onMouseDown={keepFocus}
        className={listClass}
        data-walk-list=""
        role="navigation"
        aria-label="Walkthrough"
      >
        {parts.length === 1 ? (
          <Stops {...list} steps={view.steps.filter(({ part }) => part !== null)} at={at} />
        ) : (
          parts.map((part) => {
            const steps = view.steps.filter((step) => step.part?.id === part.id);
            if (steps.length === 0) return null;
            const isOpen = at?.part?.id === part.id;
            return (
              <div key={part.id} className={groupClass}>
                <Row
                  label={part.title}
                  files={filesOf(steps)}
                  view={view}
                  canMark={canMark}
                  isSkipped={!isOpen && steps.some(({ id }) => spot.state.skipped.includes(id))}
                  onOpen={() => openSteps((step) => step.part?.id === part.id)}
                  onTick={(reviewed) => void setStepsReviewed(view, steps, reviewed)}
                />
                {isOpen && (
                  <div className={stopsClass}>
                    <Stops {...list} steps={steps} at={at} />
                  </div>
                )}
              </div>
            );
          })
        )}
        <Stops {...list} steps={view.steps.filter(({ part }) => part === null)} at={at} />
        {view.steps.length === 0 && <EmptyState compact title="No file matches the filter" />}
        {hidden > 0 && (
          <div className={noteClass} data-walk-hidden="">
            <span>{hiddenText(hidden, hiddenLeft)}</span>
            <Button size="sm" variant="ghost" onClick={showAllFiles}>
              Show {hidden === 1 ? "it" : "them"}
            </Button>
          </div>
        )}
      </div>
      <div className={progressClass}>
        <span>
          {(all.changed - all.left).toLocaleString("en-US")} of{" "}
          {all.changed.toLocaleString("en-US")} changed lines reviewed
        </span>
        <span className={barClass} aria-hidden="true">
          <span
            style={{
              width: `${String(((all.changed - all.left) / Math.max(1, all.changed)) * 100)}%`,
            }}
          />
        </span>
      </div>
    </>
  );
};

/** What the filter hides, and that none of it, or how much, was reviewed. */
export const hiddenText = (files: number, left: number): string => {
  const are = files === 1 ? "is" : "are";
  const start = `${String(files)} more ${are} hidden by the filter`;
  if (left === 0) return `${start}, and reviewed`;
  if (left === files) return `${start}, and not reviewed`;
  return `${start}, ${String(left)} of them not reviewed`;
};
