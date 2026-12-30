// The sidebar of a walkthrough: its parts, the stops of the one the reader is in, and the files of
// that stop. A click is a jump, a tick marks all of what it stands for in one go.
import type { WalkFile, Walkthrough } from "@purr/api-types";
import { useEffect, useRef, useState, type ReactNode, type RefObject } from "react";
import { css, cva } from "styled-system/css";

import { Button, EmptyState, ListRow } from "@/ui";
import { openStop, type StopFiles } from "../../actions.ts";
import type { StopRef } from "../../lib/panels.ts";
import { splitName } from "../../lib/fileName.ts";
import { keepFocus } from "../../lib/keepFocus.ts";
import { pushDismissible } from "../../lib/dismissStack.ts";
import { showInList } from "../../lib/showInList.ts";
import { usePress } from "../../lib/usePress.ts";
import { placesOf } from "../../lib/walkGroup.ts";
import { nameIn, refOf, stepsOf, type WalkStep } from "../../lib/walkPath.ts";
import { pathsOnPage } from "../../shownStop.ts";
import { useUi } from "../../store.ts";
import {
  deedOf,
  isSaid,
  itemsOf,
  markAsTold,
  nameOf,
  openSteps,
  planFor,
  saidOfItems,
  saidOfPlan,
  showAllFiles,
  tickItems,
  useStopOnScreen,
  useWalkSpot,
  whyOff,
  type MarkPlan,
  type Said,
  type WalkSpot,
  type WalkView,
} from "../../walk.ts";
import { TriStateTick } from "../FilePane.tsx";
import { KeepRow } from "./KeepRow.tsx";

/** A stop with more files than anyone reads in a list shows the first of them. */
const FILES_SHOWN = 100;

const listClass = css({
  flex: "[1]",
  minHeight: "[0]",
  overflowY: "auto",
  // Its row is kept in place here (`KeepRow`), which the browser would do once more.
  overflowAnchor: "none",
  scrollbarGutter: "stable",
  scrollbarColor: "[color-mix(in srgb, {colors.text} 24%, transparent) transparent]",
  scrollbarWidth: "thin",
  display: "flex",
  flexDirection: "column",
  gap: "1",
  paddingBlock: "2",
  paddingInline: "4",
});

const roomClass = css({ flex: "none" });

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

const askClass = css({
  display: "flex",
  flexDirection: "column",
  alignItems: "flex-start",
  gap: "3",
  paddingBlock: "3",
  paddingInline: "4",
  borderRadius: "sm",
  background: "bg.raised",
  borderWidth: "1px",
  borderStyle: "solid",
  borderColor: "hairline",
  fontSize: "small",
  lineHeight: "[1.45]",
  overflowWrap: "anywhere",
});

// All of a name is read before anything is marked: a long one wraps.
const askSwapsClass = css({
  display: "flex",
  flexDirection: "column",
  gap: "1",
  fontFamily: "mono",
  fontSize: "code",
});

const askButtonsClass = css({ display: "flex", flexWrap: "wrap", gap: "2" });

/** The one row that asks before it marks, and what it asked about. */
interface Asked {
  readonly row: string;
  readonly said: Said;
}

interface Asking {
  readonly asked: Asked | null;
  readonly setAsked: (asked: Asked | null) => void;
  /** Holds what it asks, while that is on the screen. */
  readonly askRef: RefObject<HTMLDivElement | null>;
  /** The stop whose page is before the reader: a tick of another one asks about more. */
  readonly onScreen: string | null;
}

const countOf = (count: number, one: string): string =>
  `${count.toLocaleString("en-US")} ${one}${count === 1 ? "" : "s"}`;

/** What the button of a plan says it marks. */
const markWords = (walk: Walkthrough, { items, unseen, withOpen }: MarkPlan): string => {
  const [only] = unseen;
  if (items.length === 1 && only !== undefined && withOpen.length === 0) {
    const { places } = placesOf(only, only.files);
    return places === 1 ? "Mark this place reviewed" : `Mark all ${countOf(places, "place")}`;
  }
  const open =
    withOpen.length === 0
      ? ""
      : items.flatMap(({ paths }) => paths).length === 1
        ? ", with what is still open in it"
        : `, with what is still open in ${withOpen.map((path) => nameIn(walk, path)).join(", ")}`;
  return `Mark ${nameOf(walk, items)} reviewed${open}`;
};

/** In the place of a tick: what it would mark that is not on the screen, and whether to. */
const Ask = ({
  ref,
  walk,
  plan,
  onMark,
  onClose,
}: {
  ref: RefObject<HTMLDivElement | null>;
  walk: Walkthrough;
  plan: MarkPlan;
  onMark: () => void;
  onClose: () => void;
}): ReactNode => {
  const close = useRef(onClose);
  close.current = onClose;
  useEffect(() => pushDismissible(() => close.current()), []);
  useEffect(() => {
    const list = ref.current?.closest<HTMLElement>("[data-walk-list]");
    if (list && ref.current) showInList(list, ref.current, false);
  }, [ref]);
  return (
    <div ref={ref} role="group" aria-label="Before you mark this" className={askClass}>
      {plan.unseen.map((stop) => {
        const { places, files } = placesOf(stop, stop.files);
        return (
          <div key={stop.id}>
            <p>
              The same edit is in {countOf(places, "place")} in {countOf(files, "file")}:
            </p>
            <div className={askSwapsClass} aria-label="Names swapped">
              {(stop.swaps ?? []).map(({ from, to }) => (
                <span key={`${from}\0${to}`}>
                  {from} → {to}
                </span>
              ))}
            </div>
          </div>
        );
      })}
      {plan.leftOut.map(({ stop, paths }) => (
        <div key={stop.id}>
          <p>
            Something is still open since your review in{" "}
            {paths.map((path) => nameIn(walk, path)).join(", ")}. Look at it first:{" "}
            {paths.length === 1 ? "this file is" : "these files are"} not marked here.
          </p>
          <Button
            size="sm"
            variant="ghost"
            onClick={() => {
              onClose();
              openFileOfStop(
                refOf(walk, stop),
                stop.files.find(({ path }) => path === paths[0])!,
              );
            }}
          >
            Go to {nameIn(walk, paths[0]!)}
          </Button>
        </div>
      ))}
      <div className={askButtonsClass}>
        {plan.items.length > 0 && (
          <Button size="sm" variant="primary" onClick={onMark}>
            {markWords(walk, plan)}
          </Button>
        )}
        <Button size="sm" variant="ghost" onClick={onClose}>
          Not now
        </Button>
      </div>
    </div>
  );
};

interface RowProps extends Asking {
  /** What the row is among the others. */
  id: string;
  label: string;
  /** Set for a file, whose name is cut in the middle. */
  isFile?: boolean;
  files: readonly WalkFile[];
  /** What its tick marks. */
  items: readonly StopFiles[];
  view: WalkView;
  canMark: boolean;
  isCurrent?: boolean;
  isSkipped?: boolean;
  onOpen: () => void;
}

const Row = ({
  id,
  label,
  isFile = false,
  files,
  items,
  view,
  canMark,
  isCurrent = false,
  isSkipped = false,
  onOpen,
  asked,
  setAsked,
  askRef,
  onScreen,
}: RowProps): ReactNode => {
  const { changed, isDone, isSome } = view.progressOf(files);
  // These are marked one change at a time, on their page: nothing else shows what is marked.
  const isOneByOne = files.some(({ open }) => open !== undefined);
  const name = isFile ? nameIn(view.walk, label) : label;
  const [start, end] = isFile ? splitName(name) : [name, ""];
  const drawn = saidOfItems(view, items);
  const { props: press, isAsSaid } = usePress(drawn, isSaid);
  // Here the reader stays: only the page's own tick and `r` go on.
  const tick = (): void => {
    if (isAsSaid()) tickItems(items, drawn, (said) => setAsked({ row: id, said }));
  };
  const [only] = items;
  const why =
    items.length === 1 && only !== undefined && only.stop.id === onScreen
      ? whyOff(deedOf(view, only.stop, only.paths))
      : undefined;
  // What it asked about can change under it: then it is not asked any more.
  const plan = asked?.row === id ? planFor(view, items) : null;
  const isAsking =
    plan !== null &&
    canMark &&
    !isDone &&
    asked !== null &&
    isSaid(asked.said, saidOfPlan(view, plan));
  const row = (
    <div
      className={rowRecipe({ isCurrent })}
      data-walk-row={id}
      data-current={isCurrent ? "" : undefined}
      title={isOneByOne ? "Each of these changes is marked on its page" : why}
    >
      <span className={tickClass} {...press}>
        <TriStateTick
          label={isFile ? label : name}
          isAll={isDone}
          isSome={isSome}
          disabled={!canMark || isOneByOne || why !== undefined}
          onToggle={tick}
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
  return (
    <>
      {row}
      {isAsking && plan !== null && (
        <Ask
          // Asked anew, it is another question.
          key={asked.said.what}
          ref={askRef}
          walk={view.walk}
          plan={plan}
          onClose={() => setAsked(null)}
          onMark={() => {
            setAsked(null);
            markAsTold(items, asked.said);
          }}
        />
      )}
    </>
  );
};

interface ListProps extends Asking {
  view: WalkView;
  spot: WalkSpot;
  canMark: boolean;
}

/** The files of whole stops, of which `steps` have every step. */
const filesOf = (steps: readonly WalkStep[]): WalkFile[] =>
  [...new Set(steps.map(({ stop }) => stop))].flatMap(({ files }) => files);

/** The files of the stop the reader is at; `current` is the one the page is at. */
const FilesOfStop = ({
  steps,
  current,
  spot,
  view,
  ...list
}: ListProps & { steps: readonly WalkStep[]; current: string | null }): ReactNode => {
  const [isAllShown, setIsAllShown] = useState(false);
  const [first] = steps;
  if (first === undefined) return null;
  const { stop } = first;
  const files = stop.files.filter(
    ({ path }, index) => isAllShown || index < FILES_SHOWN || path === current,
  );
  return (
    <div className={filesClass}>
      {files.map((file) => {
        const step = steps.find((one) => one.path === file.path);
        return (
          <Row
            {...list}
            view={view}
            key={file.path}
            id={`${stop.id}\0${file.path}`}
            label={file.path}
            isFile
            files={[file]}
            items={[{ stop, paths: [file.path] }]}
            isCurrent={file.path === current}
            isSkipped={step !== undefined && spot.state.skipped.includes(step.id)}
            onOpen={() => {
              if (step !== undefined) openSteps(({ id }) => id === step.id);
              else openFileOfStop(refOf(view.walk, stop), file);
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

/** At its first changed line; at its start when it has none. */
const openFileOfStop = (stop: StopRef, { path, lines }: WalkFile): void => {
  const [added] = lines.after;
  const [removed] = lines.before;
  openStop(stop, {
    path,
    at:
      added !== undefined
        ? { side: "RIGHT", line: added.start }
        : removed !== undefined
          ? { side: "LEFT", line: removed.start }
          : null,
  });
};

/** Stops in a row, with the files under the one the reader is at when it has more than one. */
const Stops = ({
  steps,
  at,
  spot,
  ...list
}: ListProps & {
  steps: readonly WalkStep[];
  at: WalkStep | null;
}): ReactNode => {
  const path = useUi((state) => state.path);
  const filter = useUi((state) => state.filter);
  const { skipped, opened } = spot.state;
  return [...Map.groupBy(steps, ({ stop }) => stop.id).values()].map((its) => {
    const { stop } = its[0]!;
    const isHere = at?.stop.id === stop.id;
    const hasFiles = isHere && stop.files.length > 1;
    // A group leaves files off its page: then the reader is at the stop, and at none of these.
    const current =
      spot.step?.stop.id === stop.id &&
      path !== null &&
      pathsOnPage(stop, filter, opened.includes(stop.id)).includes(path)
        ? path
        : null;
    return (
      <div key={stop.id} className={groupClass} data-walk-stop="">
        <Row
          {...list}
          id={stop.id}
          label={stop.title}
          files={stop.files}
          items={itemsOf(its)}
          isCurrent={isHere && (!hasFiles || current === null)}
          isSkipped={!hasFiles && its.some(({ id }) => skipped.includes(id))}
          onOpen={() => openSteps((step) => step.stop.id === stop.id)}
        />
        {hasFiles && <FilesOfStop {...list} spot={spot} steps={its} current={current} />}
      </div>
    );
  });
};

/** Scrolls to where the reader is: the file, with the title of its stop when there is room for both. */
const showCurrent = (list: HTMLElement): void => {
  const row = list.querySelector<HTMLElement>("[data-current]");
  if (row === null) return;
  showInList(list, row, false);
  const title = row.closest("[data-walk-stop]")?.querySelector<HTMLElement>("[data-walk-row]");
  if (!title || title === row) return;
  const height = row.getBoundingClientRect().bottom - title.getBoundingClientRect().top;
  if (height <= list.clientHeight) showInList(list, title, false);
};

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
  const roomRef = useRef<HTMLDivElement | null>(null);
  const at = spot.isAtEnd
    ? null
    : (spot.step ?? view.steps.find(({ id }) => id === spot.state.path) ?? null);
  const atId = at?.id;
  const path = useUi((state) => state.path);
  // Once for each place the reader comes to: how they scroll the list after that is theirs.
  useEffect(() => {
    if (listRef.current) showCurrent(listRef.current);
  }, [atId, path]);
  const [asked, setAsked] = useState<Asked | null>(null);
  const askRef = useRef<HTMLDivElement>(null);
  const onScreen = useStopOnScreen(view, spot);
  // Once its row is gone, or stands for something else, it is not asked any more: also not when all
  // is as it was again.
  useEffect(() => {
    if (asked !== null && askRef.current === null) setAsked(null);
  });

  const list = { view, spot, canMark, asked, setAsked, askRef, onScreen };
  const { parts, isWriting = false, last } = view.walk;
  const all = view.progressOf([
    ...filesOf(view.steps),
    ...(isWriting
      ? last.flatMap(({ files: its }) => its.filter(({ path: one }) => view.isShown(one)))
      : []),
  ]);
  // A part that is alone needs no title. When another one comes while the reader is in it, a title
  // above their stops would push them down.
  const [isAlone, setIsAlone] = useState(parts.length === 1 && !isWriting);
  const isInFirst = at === null || at.part === null || at.part.id === parts[0]?.id;
  if (isAlone && parts.length > 1 && !isInFirst) setIsAlone(false);
  const { files: hidden, left: hiddenLeft } = view.hidden;
  return (
    <KeepRow list={listRef} room={roomRef} of={view.walk}>
      <div
        ref={listRef}
        onMouseDown={keepFocus}
        className={listClass}
        data-walk-list=""
        role="navigation"
        aria-label="Walkthrough"
      >
        {parts.map((part, index) => {
          const steps = view.steps.filter((step) => step.part?.id === part.id);
          if (steps.length === 0) return null;
          if (isAlone && index === 0)
            return <Stops key={part.id} {...list} steps={steps} at={at} />;
          // The first is open for a reader who is in none yet: it is where they will begin.
          const isOpen = at === null ? index === 0 && !spot.state.isAtEnd : at.part?.id === part.id;
          return (
            <div key={part.id} className={groupClass}>
              <Row
                id={part.id}
                label={part.title}
                files={filesOf(steps)}
                items={itemsOf(steps)}
                view={view}
                canMark={canMark}
                asked={asked}
                setAsked={setAsked}
                askRef={askRef}
                onScreen={onScreen}
                isSkipped={!isOpen && steps.some(({ id }) => spot.state.skipped.includes(id))}
                onOpen={() => openSteps((step) => step.part?.id === part.id)}
              />
              {isOpen && (
                <div className={stopsClass}>
                  <Stops {...list} steps={steps} at={at} />
                </div>
              )}
            </div>
          );
        })}
        <Stops {...list} steps={view.steps.filter(({ part }) => part === null)} at={at} />
        {view.steps.length === 0 && <EmptyState compact>{noStops(view)}</EmptyState>}
        {hidden > 0 && (
          <div className={noteClass} data-walk-hidden="">
            <span>{hiddenText(hidden, hiddenLeft)}</span>
            <Button size="sm" variant="ghost" onClick={showAllFiles}>
              Show {hidden === 1 ? "it" : "them"}
            </Button>
          </div>
        )}
        <div ref={roomRef} className={roomClass} />
      </div>
      {all.changed > 0 && (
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
      )}
    </KeepRow>
  );
};

/** Why the list is empty. */
const noStops = ({ walk }: WalkView): string => {
  if (stepsOf(walk, () => true).length > 0) return "No file matches the filter";
  return walk.isWriting === true
    ? "The first stop is being written"
    : "This view shows none of its lines";
};

/** What the filter hides, and that none of it, or how much, was reviewed. */
export const hiddenText = (files: number, left: number): string => {
  const are = files === 1 ? "is" : "are";
  const start = `${String(files)} more ${are} hidden by the filter`;
  if (left === 0) return `${start}, and reviewed`;
  if (left === files) return `${start}, and not reviewed`;
  return `${start}, ${String(left)} of them not reviewed`;
};
