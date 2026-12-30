// What the page of a stop has beside its diff: the title over the files, the words beside each
// file, and for what is still open since the last review the lines it is about.
import type { DiffHunk, WalkFile, WalkPlace } from "@purr/api-types";
import { useContext, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { css, cva } from "styled-system/css";

import { Button, EmptyState, Text } from "@/ui";
import { compilePathFilter } from "../../lib/files.ts";
import { SECTION_HEAD_ATTRIBUTE } from "../../lib/panels.ts";
import { PlaceKeeperContext, usePlaceBlock } from "../../lib/placeKeeper.ts";
import { HUNK_HEAD_HEIGHT, ROW_HEIGHT } from "../../lib/sectionVirtualizer.ts";
import { openEntries } from "../../lib/stillOpen.ts";
import { usePaneReveal } from "../../lib/usePaneReveal.ts";
import { placesOf } from "../../lib/walkGroup.ts";
import { foldsKey, isOfRevs, partIn, stopFile } from "../../lib/walkPart.ts";
import { useConsumerSession, useDiff } from "../../queries.ts";
import type { DocumentStop } from "../../shownStop.ts";
import { isStopOpened } from "../../shownStop.ts";
import { effectiveContext, setPanelSection, useUi } from "../../store.ts";
import {
  goToStop,
  setGroupOpened,
  showAllFiles,
  showLines,
  tickFile,
  useWalkSpot,
  useWalkView,
} from "../../walk.ts";
import { SinceEntries } from "../ChangedSinceNotice.tsx";
import { DiffScrollerContext } from "../DiffPane.tsx";
import { WalkStopContext } from "../WalkStop.tsx";
import { WalkEnd } from "./WalkEnd.tsx";

const BLOCK = { kind: "block" } as const;

const countOf = (count: number, one: string): string =>
  `${String(count)} ${one}${count === 1 ? "" : "s"}`;

const headClass = css({
  boxSizing: "border-box",
  paddingBlockStart: "5.5",
  paddingBlockEnd: "4.5",
  paddingInline: "8",
  borderBottomWidth: "1px",
  borderBottomStyle: "solid",
  borderBottomColor: "hairline",
  display: "flex",
  flexDirection: "column",
  gap: "2",
});

const headTitleClass = css({
  fontSize: "heading",
  fontWeight: "semibold",
  lineHeight: "[1.35]",
  overflowWrap: "anywhere",
});

const headWordsClass = css({
  fontSize: "title",
  lineHeight: "[1.45]",
  display: "flex",
  flexWrap: "wrap",
  alignItems: "center",
  columnGap: "4",
  rowGap: "2",
});

const swapsClass = css({
  display: "flex",
  flexWrap: "wrap",
  columnGap: "6",
  rowGap: "1",
  fontFamily: "mono",
  fontSize: "code",
  // All of a name is read before anything is marked: a long one wraps.
  "& > span": { minWidth: "[0]", overflowWrap: "anywhere" },
});

/** The title of the stop, over its files. What a group is about is said here, all of it. */
export const StopHead = ({ at: { walk, stop } }: { at: DocumentStop }): ReactNode => {
  const ref = useRef<HTMLDivElement>(null);
  usePlaceBlock(ref, BLOCK);
  const filter = useUi((state) => state.filter);
  const isOpened = useUi((state) => isStopOpened(state, stop.id));
  const part = walk.parts.find(({ stops }) => stops.some(({ id }) => id === stop.id));
  const files = useMemo(() => {
    const compiled = compilePathFilter(filter);
    return stop.files.filter(({ path }) => compiled.test(path));
  }, [stop, filter]);
  // The header over the page has the title of a part, and of a stop that is in none.
  const hasTitle = part !== undefined && part.title !== stop.title;
  const isGroup = stop.kind === "same" || stop.kind === "rest";
  const { swaps = [] } = stop;
  if (!hasTitle && !isGroup && swaps.length === 0) return null;

  const all = placesOf(stop, files);
  const others = stop.kind === "rest" ? files.length : all.others;
  const words =
    stop.kind === "same"
      ? `The same edit is in ${countOf(all.places, "place")} in ${countOf(all.files, "file")}. Purr compared every one: nothing else changes there.`
      : stop.kind === "near"
        ? "Here the same names are swapped, and something else changes too."
        : stop.kind === "rest"
          ? countOf(files.length, "file")
          : null;
  return (
    <div ref={ref} data-stop-head="" className={headClass}>
      {hasTitle && <h3 className={headTitleClass}>{stop.title}</h3>}
      {swaps.length > 0 && (
        <div className={swapsClass} aria-label="Names swapped">
          {swaps.map(({ from, to }) => (
            <span key={`${from}\0${to}`}>
              {from} → {to}
            </span>
          ))}
        </div>
      )}
      {words !== null && (
        <div className={headWordsClass}>
          <span>{words}</span>
          {isGroup && others > 0 && (
            <Button size="sm" onClick={() => setGroupOpened(stop.id, !isOpened)}>
              {stop.kind === "rest"
                ? isOpened
                  ? "Hide them"
                  : "Look"
                : `${isOpened ? "Hide" : "Show"} the other ${String(others)}`}
            </Button>
          )}
        </div>
      )}
    </div>
  );
};

const tailClass = css({ height: "[70vh]" });

/** Room under the last file, for it to reach the top of the page like any other. */
export const StopTail = (): ReactNode => <div className={tailClass} aria-hidden="true" />;

/** The page of a stop, or the end of the walkthrough in its place. */
export const StopPage = ({
  panelId,
  children,
}: {
  panelId: string | undefined;
  children: ReactNode;
}): ReactNode => {
  const walk = useWalkView();
  return walk === null ? (
    children
  ) : (
    <PageOrEnd view={walk.view} panelId={panelId}>
      {children}
    </PageOrEnd>
  );
};

const PageOrEnd = ({
  view,
  panelId,
  children,
}: {
  view: NonNullable<ReturnType<typeof useWalkView>>["view"];
  panelId: string | undefined;
  children: ReactNode;
}): ReactNode => {
  const { isAtEnd } = useWalkSpot(view);
  const isActive = useUi((state) => panelId === undefined || state.panels.active === panelId);
  return isAtEnd && isActive ? <WalkEnd view={view} /> : children;
};

/** A stop with no file on its page: the filter hides them all, or its row is closed. */
export const NoFilesOnPage = ({
  at: { stop },
  panelId,
  active,
}: {
  at: DocumentStop;
  panelId: string | undefined;
  active: boolean;
}): ReactNode => {
  const walk = useWalkView();
  const filter = useUi((state) => state.filter);
  const path = useUi((state) => state.path);
  const session = useConsumerSession();
  const keeper = useContext(PlaceKeeperContext);
  const ref = useRef<HTMLDivElement>(null);
  usePaneReveal({
    panelId: panelId ?? "main",
    active,
    mode: "folder",
    path,
    snapshotId: session?.snapshotId ?? "unbound",
    keeper,
    getTargetRoot: () => ref.current,
    isTop: () => true,
  });
  const compiled = compilePathFilter(filter);
  if (stop.files.some((file) => compiled.test(file.path))) return <div ref={ref} />;
  const hasOthers = (walk?.view.steps.length ?? 0) > 0;
  return (
    <div ref={ref}>
      <EmptyState compact>
        <span>
          {hasOthers ? "The filter hides the files of this stop" : "No file matches the filter"}
        </span>
        <span>
          {hasOthers && <Button onClick={() => goToStop(1)}>Go to the next stop</Button>}{" "}
          <Button onClick={showAllFiles}>Show all files</Button>
        </span>
      </EmptyState>
    </div>
  );
};

/* ------------------------------------------------------------ the words beside a file */

const topClass = css({
  position: "sticky",
  top: "0",
  zIndex: "sectionHead",
  background: "bg.raised",
});

const wordsClass = css({
  boxSizing: "border-box",
  paddingBlockStart: "2",
  paddingBlockEnd: "3.5",
  paddingInline: "8",
  borderBottomWidth: "1px",
  borderBottomStyle: "solid",
  borderBottomColor: "hairline",
  fontSize: "title",
  lineHeight: "[1.4]",
  overflowWrap: "anywhere",
  display: "flex",
  flexDirection: "column",
  alignItems: "flex-start",
  gap: "1",
});

const linkRecipe = cva({
  base: {
    padding: "0",
    border: "none",
    background: "transparent",
    font: "[inherit]",
    textAlign: "start",
    cursor: "pointer",
    _hover: { textDecoration: "underline" },
  },
  variants: {
    kind: {
      lines: { color: "accent", fontSize: "caption", whiteSpace: "nowrap" },
      check: { color: "text", "& b": { color: "yellow", fontWeight: "semibold" } },
    },
  },
});

/** From the top of the file's rows to the last of `at`, in pixels; null when it has no row. */
const reachOf = (hunks: readonly DiffHunk[], at: WalkPlace): number | null => {
  let height = 0;
  for (const { lines, elsewhere } of hunks) {
    height += HUNK_HEAD_HEIGHT;
    if (elsewhere !== undefined) continue;
    const last = lines.findLastIndex((line) => isAt(line, at));
    if (last !== -1) return height + (last + 1) * ROW_HEIGHT;
    height += lines.length * ROW_HEIGHT;
  }
  return null;
};

const isAt = (
  line: { type: string; oldNumber: number | null; newNumber: number | null },
  { side, from, to }: WalkPlace,
): boolean => {
  const number =
    side === "before"
      ? line.type === "add"
        ? null
        : line.oldNumber
      : line.type === "del"
        ? null
        : line.newNumber;
  return number !== null && number >= from && number <= to;
};

/** Beside a file's name, which goes first where the page is narrow. */
const wideClass = css({ "@media (max-width: 1200px)": { display: "none" } });
const narrowClass = css({ "@media (min-width: 1200.02px)": { display: "none" } });

/** The way to the main lines, while they are further down than the page reaches. */
export const MainLines = ({ path }: { path: string }): ReactNode => {
  const at = useContext(WalkStopContext);
  const look = at === null ? undefined : stopFile(at, path)?.look;
  return at === null || look === undefined ? null : <MainLinesOf at={at} path={path} look={look} />;
};

const MainLinesOf = ({
  at,
  path,
  look,
}: {
  at: DocumentStop;
  path: string;
  look: WalkPlace;
}): ReactNode => {
  const scroller = useContext(DiffScrollerContext);
  const { data } = useDiff(path);
  const context = useUi(effectiveContext);
  const opened = useUi((state) => state.openedFolds[foldsKey(at, path)]);
  const reach = useMemo(() => {
    const file = data?.files.find((one) => (one.displayPath ?? one.path) === path);
    if (data === undefined || file === undefined || !isOfRevs(at, data.revs)) return null;
    return reachOf(partIn(at, path, file.hunks, { opened: opened ?? [], context }), look);
  }, [data, at, path, look, opened, context]);
  const [room, setRoom] = useState<number | null>(null);
  // How tall the page is, once for each diff: a pane made taller only leaves a way too many.
  useLayoutEffect(() => setRoom(scroller?.current?.clientHeight ?? null), [scroller, reach]);
  if (reach === null || room === null || reach + WORDS_ROOM <= room) return null;
  return (
    <button
      type="button"
      className={linkRecipe({ kind: "lines" })}
      aria-label={`Go to the main lines, ${String(look.from)}`}
      onClick={() => showLines(at.stop.id, look)}
    >
      <span className={wideClass}>Go to the main lines, {look.from}</span>
      <span className={narrowClass}>Line {look.from}</span>
    </button>
  );
};

/** What the head of a file and the words beside it take of the page. */
const WORDS_ROOM = 90;

/** What was said rests on lines that a push changed since. */
const OLD_NOTE = " (from before the push)";

/**
 * The head of a file with what is said of it under it, which stays in sight with it. All of it is
 * the model's words: plain text.
 */
export const FileTop = ({
  part,
  children,
}: {
  part: WalkFile | null;
  children: ReactNode;
}): ReactNode => {
  const at = useContext(WalkStopContext);
  const { sentence, check } = part ?? {};
  if (at === null || (sentence === undefined && check === undefined)) return children;
  return (
    <div className={topClass} {...{ [SECTION_HEAD_ATTRIBUTE]: "" }}>
      {children}
      <div className={wordsClass} data-walk-words="">
        {sentence !== undefined && (
          <p>
            {sentence.say}
            {sentence.isOld && <Text tone="muted">{OLD_NOTE}</Text>}
          </p>
        )}
        {check !== undefined && (
          <button
            type="button"
            className={linkRecipe({ kind: "check" })}
            onClick={() => showLines(at.stop.id, check.at)}
          >
            <b>Check:</b> {check.ask}
            {check.isOld && <Text tone="muted">{OLD_NOTE}</Text>}
          </button>
        )}
      </div>
    </div>
  );
};

/* ------------------------------------------------------------ still open since the last review */

const openFileClass = css({
  borderBottomWidth: "1px",
  borderBottomStyle: "solid",
  borderBottomColor: "hairline",
});

const openBodyClass = css({ paddingBlock: "3", paddingInline: "4" });

const openPathClass = css({
  flex: "1",
  minWidth: "[0]",
  overflow: "hidden",
  textOverflow: "ellipsis",
  fontFamily: "mono",
  fontSize: "code",
});

const openTickClass = css({
  display: "flex",
  gap: "3",
  alignItems: "center",
  fontSize: "caption",
});

/** The files something is still open in, each with what a push did to what was reviewed. */
export const StillOpen = ({
  at,
  active,
  panelId,
}: {
  at: DocumentStop;
  active: boolean;
  panelId: string | undefined;
}): ReactNode => {
  const pane = panelId ?? "main";
  const session = useConsumerSession();
  const filter = useUi((state) => state.filter);
  const current = useUi(
    (state) => state.panels.panels.find(({ id }) => id === pane)?.path ?? state.path,
  );
  const files = useMemo(() => {
    const compiled = compilePathFilter(filter);
    return at.stop.files.filter(({ path }) => compiled.test(path));
  }, [at, filter]);
  const list = useRef<HTMLDivElement>(null);
  usePlaceBlock(list, BLOCK);
  const keeper = useContext(PlaceKeeperContext);
  usePaneReveal({
    panelId: pane,
    active,
    mode: "folder",
    path: current,
    snapshotId: session?.snapshotId ?? "unbound",
    keeper,
    getTargetRoot: (path) =>
      [...(list.current?.children ?? [])].find(
        (one) => one.getAttribute("data-section-path") === path,
      ) ?? null,
    isTop: (path) => files[0]?.path === path,
  });
  if (files.length === 0) return <NoFilesOnPage at={at} panelId={panelId} active={active} />;
  return (
    <div ref={list}>
      {files.map((file) => {
        const entries = openEntries(session, file.path);
        return (
          <section
            key={file.path}
            data-section-path={file.path}
            className={`file-section ${openFileClass}${current === file.path ? " active" : ""}`}
            onMouseDownCapture={() => {
              if (current !== file.path) setPanelSection(pane, file.path);
            }}
          >
            <header className="file-section-head" {...{ [SECTION_HEAD_ATTRIBUTE]: "" }}>
              <span className={openPathClass} title={file.path}>
                {file.path}
              </span>
              <OpenTick at={at} file={file} />
            </header>
            <div className={openBodyClass}>
              {entries.length === 0 ? (
                <Text tone="muted">Nothing is open here any more</Text>
              ) : (
                <SinceEntries entries={entries} commits={session?.commits ?? []} />
              )}
            </div>
          </section>
        );
      })}
    </div>
  );
};

/** It says whether anything is open. What a push did is taken in by reading it, not taken back. */
const OpenTick = ({ at, file }: { at: DocumentStop; file: WalkFile }): ReactNode => {
  const walk = useWalkView();
  const isDone = walk?.view.progressOf([file]).isDone ?? false;
  return (
    <label className={openTickClass}>
      <input
        type="checkbox"
        checked={isDone}
        disabled={isDone || !at.isCurrent}
        onChange={() => tickFile(at.stop.id, file.path, true)}
      />
      Reviewed
    </label>
  );
};
