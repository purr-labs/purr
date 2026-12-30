// What the page of a stop has beside its diff: the title over the files, the words beside each
// file, and for what is still open since the last review the lines it is about.
import type { DiffHunk, WalkFile, WalkPlace } from "@purr/api-types";
import { useCallback, useContext, useEffect, useMemo, useRef, type ReactNode } from "react";
import { css, cva } from "styled-system/css";

import { Button, EmptyState, Text } from "@/ui";
import { hasRenderedView } from "../../lib/diff.ts";
import { compilePathFilter } from "../../lib/files.ts";
import { HEAD_SCOPE } from "../../lib/scope.ts";
import { registerPaneEnd } from "../../lib/paneHolds.ts";
import { heightWithRows, SECTION_HEAD_ATTRIBUTE } from "../../lib/panels.ts";
import { PlaceKeeperContext, usePlaceBlock } from "../../lib/placeKeeper.ts";
import { isStillOpenIn, openEntries } from "../../lib/stillOpen.ts";
import { usePaneReveal } from "../../lib/usePaneReveal.ts";
import { usePress } from "../../lib/usePress.ts";
import { placesOf } from "../../lib/walkGroup.ts";
import { foldsKey, isOfRevs, isShared, partIn, stopFile } from "../../lib/walkPart.ts";
import { useConsumerSession, useDiff } from "../../queries.ts";
import { nameIn } from "../../lib/walkPath.ts";
import type { DocumentStop } from "../../shownStop.ts";
import { isStopOpened, pathsOnPage } from "../../shownStop.ts";
import { effectiveContext, setPanelSection, useUi } from "../../store.ts";
import {
  goToNextOpen,
  isSaid,
  openSteps,
  saidOfFile,
  setGroupOpened,
  showAllFiles,
  showNamed,
  tickFile,
  useDeed,
  useWalkSpot,
  useWalkView,
  whyOff,
  type WalkView,
} from "../../walk.ts";
import { openWithTest } from "../../walkPictures.ts";
import { SinceEntries } from "../ChangedSinceNotice.tsx";
import { DiffScrollerContext, FileDiffBody } from "../DiffPane.tsx";
import { WalkStopContext } from "../WalkStop.tsx";
import { ScrolledWords } from "./ScrolledWords.tsx";
import { usePathFollower } from "./usePathFollower.ts";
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

/** Over the files of a group: what the group is about, all of it. */
export const StopHead = ({
  at,
  panelId,
}: {
  at: DocumentStop;
  panelId: string | undefined;
}): ReactNode => {
  const { stop } = at;
  const pane = panelId ?? "main";
  const ref = useRef<HTMLDivElement>(null);
  usePlaceBlock(ref, BLOCK);
  const filter = useUi((state) => state.filter);
  const isOpened = useUi((state) => isStopOpened(state, at));
  const files = useMemo(() => {
    const compiled = compilePathFilter(filter);
    return stop.files.filter(({ path }) => compiled.test(path));
  }, [stop, filter]);
  const isGroup = stop.kind === "same" || stop.kind === "rest";
  // The file the panel has open can leave the page, as when the others are hidden again: the
  // keys and the list are of one that is there. One that left the stop is `usePathFollower`'s.
  const first = useUi((state) => {
    if (!isGroup) return null;
    const open = state.panels.panels.find(({ id }) => id === pane)?.path;
    const onPage = pathsOnPage(stop, filter, isOpened);
    const isHidden = stop.files.some(({ path }) => path === open) && !onPage.includes(open!);
    return isHidden ? (onPage[0] ?? null) : null;
  });
  useEffect(() => {
    if (first !== null) setPanelSection(pane, first);
  }, [first, pane]);
  const session = useConsumerSession();
  const scope = useUi((state) => state.scope);
  // Marked with the group, so it is said here while their files are not on the page.
  const alsoOpen = useMemo(() => {
    const onPage = new Set(pathsOnPage(stop, filter, isOpened));
    return files.filter(
      ({ path, isLineless }) =>
        isGroup && isLineless === true && !onPage.has(path) && isStillOpenIn(session, path, scope),
    );
  }, [stop, files, filter, isGroup, isOpened, session, scope]);
  const { swaps = [] } = stop;
  if (files.length === 0 || (!isGroup && swaps.length === 0)) return null;

  const all = placesOf(stop, files);
  const others = stop.kind === "rest" ? files.length : all.places - all.here;
  const hasOthers = stop.kind === "rest" ? files.length > 0 : all.files > 1;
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
          <span>
            {words}
            {stop.kind === "same" &&
              hasOthers &&
              !isOpened &&
              ` ${String(all.here)} of the ${countOf(all.places, "place")} ${all.here === 1 ? "is" : "are"} in this file.`}
          </span>
          {isGroup && hasOthers && (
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
      {alsoOpen.map(({ path }) => (
        <OpenOf key={path} path={path} />
      ))}
    </div>
  );
};

/** Until the page is measured. */
const tailClass = css({ height: "[70vh]" });

/**
 * Room under the last file, for it to reach the top of the page like any other. There is more while
 * lines stay where they are on screen, with less room for the page, that would else move down: as
 * much as that takes, with a row of the last file on the page. Without that its end would be blank.
 */
export const StopTail = ({ panelId }: { panelId: string | undefined }): ReactNode => {
  const ref = useRef<HTMLDivElement>(null);
  const scroller = useContext(DiffScrollerContext);
  // Not in a layout effect: the page around this has no ref yet in the commit that brings both.
  useEffect(() => {
    const [tail, page] = [ref.current, scroller?.current];
    const files = tail?.previousElementSibling;
    if (!tail || !page || !files) return undefined;
    /** Room for the page as it is, once it is scrolled by `by`. */
    const makeRoom = (by: number): void => {
      const pane = page.getBoundingClientRect();
      if (pane.height <= 0) return;
      const last = files.lastElementChild instanceof HTMLElement ? files.lastElementChild : null;
      const end = tail.getBoundingClientRect().top;
      const used = end - (last ?? files).getBoundingClientRect().top;
      const least = Math.max(0, page.clientHeight - used);
      const toStay = pane.top + page.clientHeight - (end - by);
      const isLeft = end - by >= pane.top + Math.min(used, heightWithRows(last, pane, 1));
      tail.style.height = `${String(isLeft ? Math.max(least, toStay) : least)}px`;
    };
    const measure = (): void => makeRoom(0);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(page);
    observer.observe(files);
    const unregister = registerPaneEnd(panelId ?? "main", makeRoom);
    return () => {
      observer.disconnect();
      unregister();
    };
  });
  return <div ref={ref} className={tailClass} aria-hidden="true" />;
};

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
          {hasOthers && <Button onClick={goToNextOpen}>Go to the next stop</Button>}{" "}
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
  // Over the head of the hunk that sticks there, too. The section keeps it to itself.
  zIndex: "raised",
  background: "bg.raised",
});

const wordsClass = css({
  boxSizing: "border-box",
  paddingBlockStart: "2",
  paddingBlockEnd: "3.5",
  paddingInline: "8",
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

/** Whether `at` is what the rows of a file begin with: any row before it can put it out of sight. */
const isFirst = ([first]: readonly DiffHunk[], at: WalkPlace): boolean => {
  const line = first?.elsewhere === undefined ? first?.lines[0] : undefined;
  return line !== undefined && isAt(line, at);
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
const wideClass = css({ "@container stop-files (max-width: 940px)": { display: "none" } });
const narrowClass = css({ "@container stop-files (min-width: 940.02px)": { display: "none" } });

/**
 * The main lines of a file whose rows are on the page, where these do not begin with them; null
 * where there is no way to show.
 */
export const useMainLines = (
  at: DocumentStop,
  path: string,
  hasRows: boolean,
): WalkPlace | null => {
  const look = hasRows ? stopFile(at, path)?.look : undefined;
  const { data } = useDiff(look === undefined ? null : path);
  const context = useUi(effectiveContext);
  const opened = useUi((state) => state.openedFolds[foldsKey(at, path)]);
  return useMemo(() => {
    const file = data?.files.find((one) => (one.displayPath ?? one.path) === path);
    if (look === undefined || data === undefined || file === undefined) return null;
    if (!isOfRevs(at, data.revs)) return null;
    const hunks = partIn(at, path, file.hunks, { opened: opened ?? [], context });
    return isFirst(hunks, look) ? null : look;
  }, [data, at, path, look, opened, context]);
};

/** The way to the main lines of a file. */
export const MainLines = ({ at, look }: { at: DocumentStop; look: WalkPlace }): ReactNode => (
  <button
    type="button"
    className={linkRecipe({ kind: "lines" })}
    aria-label={`Go to the main lines, ${String(look.from)}`}
    title={`Go to the main lines, ${String(look.from)}`}
    onClick={() => showNamed(at.walk, at.stop.id, look)}
  >
    <span className={wideClass}>Go to the main lines, {look.from}</span>
    <span className={narrowClass}>Line {look.from}</span>
  </button>
);

/** What was said rests on lines that a push changed since. */
const OLD_NOTE = " (from before the push)";

/**
 * The head of a file with what is said of it under it, which stays in sight with it where nothing
 * else sticks there, and scrolls where the page is too low for it. All of it is the model's words:
 * plain text.
 */
export const FileTop = ({
  part,
  panelId,
  children,
}: {
  part: WalkFile | null;
  panelId: string | undefined;
  children: ReactNode;
}): ReactNode => {
  const at = useContext(WalkStopContext);
  const { path = "", sentence, check, test } = part ?? {};
  if (at === null || (sentence === undefined && check === undefined && test === undefined)) {
    return children;
  }
  const words = (
    <ScrolledWords of="file" label="About this file">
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
            onClick={() => showNamed(at.walk, at.stop.id, check.at)}
          >
            <b>Check:</b> {check.ask}
            {check.isOld && <Text tone="muted">{OLD_NOTE}</Text>}
          </button>
        )}
        {test !== undefined && (
          <button
            type="button"
            className={linkRecipe({ kind: "lines" })}
            onClick={() => openWithTest(at, path, panelId ?? "main")}
          >
            See it with its test
          </button>
        )}
      </div>
    </ScrolledWords>
  );
  // The choice of Rendered or Raw sticks under the name, so what is said scrolls away over it. One
  // that is in other stops too is shown by its lines alone, with no such choice.
  if (hasRenderedView(path) && !isShared(at, path)) {
    return (
      <>
        {children}
        {words}
      </>
    );
  }
  return (
    <div className={topClass} {...{ [SECTION_HEAD_ATTRIBUTE]: "" }}>
      {children}
      {words}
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
  const view = useWalkView()?.view ?? null;
  const sections = useRef(new Map<string, Element>());
  const register = useCallback((section: HTMLElement | null) => {
    const path = section?.getAttribute("data-section-path");
    if (!section || !path) return undefined;
    sections.current.set(path, section);
    return () => {
      if (sections.current.get(path) === section) sections.current.delete(path);
    };
  }, []);
  usePathFollower({
    panelId: pane,
    enabled: true,
    shown: [at.stop.id, ...files.map(({ path }) => path)].join("\0"),
    sections,
    activate: (path) => setPanelSection(pane, path),
  });
  if (files.length === 0) return <NoFilesOnPage at={at} panelId={panelId} active={active} />;
  return (
    <div ref={list}>
      {files.map((file) => {
        const entries = openEntries(session, file.path, HEAD_SCOPE);
        return (
          <section
            key={file.path}
            ref={register}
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
              {view !== null && <OpenTick view={view} at={at} file={file} />}
            </header>
            <div className={openBodyClass}>
              {entries.length === 0 ? (
                <Text tone="muted">Nothing is open here any more</Text>
              ) : (
                <SinceEntries isPage entries={entries} commits={session?.commits ?? []} />
              )}
              {view !== null && entries.length > 0 && (
                <OpenEnd view={view} at={at} path={file.path} />
              )}
            </div>
          </section>
        );
      })}
    </div>
  );
};

/** It says whether anything is open. What a push did is taken in by reading it, not taken back. */
const OpenTick = ({
  view,
  at,
  file,
}: {
  view: WalkView;
  at: DocumentStop;
  file: WalkFile;
}): ReactNode => {
  const { isDone } = view.progressOf([file]);
  const deed = useDeed(view, at.stop, [file.path]);
  const said = saidOfFile(view, at.stop, file.path);
  const { props, isAsSaid } = usePress(said, isSaid);
  const next = deed.does === "mark" ? deed.open : null;
  return (
    <label className={openTickClass} title={whyOff(deed)} {...props}>
      <input
        type="checkbox"
        checked={isDone}
        disabled={isDone || !at.isCurrent || next === null}
        onChange={() => {
          if (isAsSaid()) tickFile(at, file.path, true, { said });
        }}
      />
      {next?.kind === "one" && next.count > 1
        ? `Reviewed the first of ${String(next.count)}`
        : "Reviewed"}
    </label>
  );
};

const openEndClass = css({
  display: "flex",
  flexDirection: "column",
  alignItems: "flex-start",
  gap: "3",
  paddingBlockStart: "4",
});

/** After what is open in a file: what else its mark covers, or why there is none to make. */
const OpenEnd = ({
  view,
  at,
  path,
}: {
  view: WalkView;
  at: DocumentStop;
  path: string;
}): ReactNode => {
  const deed = useDeed(view, at.stop, [path]);
  if (deed.does === "mark" && deed.open?.kind === "check" && deed.open.withFile) {
    return (
      <div className={openEndClass}>
        <p>Marking this file reviewed also marks its own change in this pull request:</p>
        {/* The change is of another stop: here it is shown whole. */}
        <WalkStopContext.Provider value={null}>
          <FileDiffBody path={path} />
        </WalkStopContext.Provider>
      </div>
    );
  }
  if (deed.does !== "none") return null;
  const rest = view.steps.filter(
    (step) =>
      step.stop.id !== at.stop.id &&
      step.stop.files.some((file) => file.path === path) &&
      !view.isDone(step),
  );
  return (
    <div className={openEndClass}>
      <Text tone="muted">
        {deed.why === "no-file"
          ? "This file is not in the pull request any more, so there is nothing here to mark."
          : "This can be marked once the rest of the file is reviewed."}
      </Text>
      {deed.why === "lines-left" && rest[0] !== undefined && (
        <Button
          size="sm"
          onClick={() => openSteps(({ id }) => rest.some((step) => step.id === id))}
        >
          Go to the rest of {nameIn(view.walk, path)}
        </Button>
      )}
    </div>
  );
};

const OpenOf = ({ path }: { path: string }): ReactNode => {
  const session = useConsumerSession();
  return (
    <div data-also-open="">
      <p>
        Changed since you reviewed it, and still open. Marking the file reviewed closes this too:
      </p>
      <SinceEntries
        isPage
        entries={openEntries(session, path, HEAD_SCOPE)}
        commits={session?.commits ?? []}
      />
    </div>
  );
};

/** What is still open in a file that only a check marks: over its change, as the check is of both. */
export const AlsoOpen = ({ path }: { path: string }): ReactNode => {
  const ref = useRef<HTMLDivElement>(null);
  usePlaceBlock(ref, BLOCK);
  return (
    <div ref={ref} className={`${openFileClass} ${openBodyClass}`}>
      <OpenOf path={path} />
    </div>
  );
};
