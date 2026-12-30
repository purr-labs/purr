// What a stop of a walkthrough adds to the diff it is shown in: the row that stands for changed
// lines of other stops, and the link that says whose a line is. Which rows those are is
// `lib/walkPart.ts`'s.
import type { DiffFile, DiffHunk, OutlineSymbol, Side, WalkPlace } from "@purr/api-types";
import {
  createContext,
  Fragment,
  useContext,
  useLayoutEffect,
  useMemo,
  useRef,
  type ReactNode,
} from "react";
import { css } from "styled-system/css";

import { openStop } from "../actions.ts";
import { Button } from "../ui/index.ts";
import { foldAt, foldsKey, isOfRevs, partIn, stopFile, type StopView } from "../lib/walkPart.ts";
import { lightOf } from "../lib/walkState.ts";
import { modeOf } from "../lib/whitespaceMode.ts";
import type { DiffSettings } from "../queries/keys.ts";
import type { DocumentStop } from "../shownStop.ts";
import { isYetToBePlaced, stopById, stopNumber } from "../lib/walkPath.ts";
import { effectiveContext, openFold, useUi } from "../store.ts";

/** The stop the rows or the document around are of; null where files are shown whole. */
export const WalkStopContext = createContext<DocumentStop | null>(null);

/** What the rows of the file around were asked with, while they are those from before; else null. */
export const AskedWithContext = createContext<DiffSettings | null>(null);

/** The lines of a file to look at first, or that the reader asked to see; null for none. */
export const WalkLookContext = createContext<WalkPlace | null>(null);

/** The lines lit in `path`: what the reader asked for, else the main ones of the stop. */
export const useLook = (at: DocumentStop | null, path: string): WalkPlace | null => {
  const light = useUi((state) => (at === null ? null : lightOf(state, state.scope, at.walk)));
  if (at === null) return null;
  if (light !== null && light.stop === at.stop.id && light.file === path) return light.at;
  return stopFile(at, path)?.look ?? null;
};

/** Whether the line that is `old` before the change and `now` after it is lit; null for none. */
export const useIsLit = (old: number | null, now: number | null): boolean => {
  const look = useContext(WalkLookContext);
  if (look === null) return false;
  const number = look.side === "before" ? old : now;
  return number !== null && number >= look.from && number <= look.to;
};

const NOTHING_OPENED: readonly string[] = [];

interface StopPart<F> {
  /** The stop the rows are cut for; null where they are of a whole file. */
  at: DocumentStop | null;
  /** The rows; null while whose their lines are is not known. */
  part: F | null;
}

/**
 * `file` as the stop around shows it. The rows and the walkthrough come one after the other, after
 * a push or a change of the whitespace setting, and only two of the same versions and setting say
 * whose a line is. Until they are, the rows stay what they were, if it is a matter of the setting
 * alone. To be asked last, once threads and symbols have put their rows into the whole file.
 */
export const useStopPart = <F extends Partial<Pick<DiffFile, "hunks">>>(
  file: F,
  {
    path,
    revs,
    symbols,
    isOtherScope,
    panelId,
  }: {
    path: string;
    revs: { left: string; right: string } | null;
    symbols: readonly OutlineSymbol[] | undefined;
    /** The rows are of another view than the document's, quoted in it. */
    isOtherScope: boolean;
    panelId: string | undefined;
  },
): StopPart<F> => {
  const around = useContext(WalkStopContext);
  const at = isOtherScope ? null : around;
  const opened = useUi((state) =>
    at === null ? NOTHING_OPENED : (state.openedFolds[foldsKey(at, path)] ?? NOTHING_OPENED),
  );
  const wantedContext = useUi(effectiveContext);
  const wantedWs = useUi(modeOf);
  const askedWith = useContext(AskedWithContext);
  const context = askedWith?.context ?? wantedContext;
  const ws = askedWith === null ? wantedWs : modeOf(askedWith);
  const isOfRows = at === null || (revs !== null && isOfRevs(at, revs));
  const isKnown = isOfRows && (at === null || at.ws === ws);
  const part = useMemo(() => {
    if (at === null || !isKnown || file.hunks === undefined) return file;
    const expanded = symbols?.map(({ startLine, endLine }) => ({ start: startLine, end: endLine }));
    const hunks = partIn(at, path, file.hunks, { opened, context, expanded });
    return hunks === file.hunks ? file : { ...file, hunks: [...hunks] };
  }, [at, isKnown, path, file, opened, context, symbols]);

  // A jump or a step back to a line that is folded away opens it: it has no row to land on.
  const awaited = useUi(({ revealRequest, restorePin }) => {
    if (at === null) return null;
    const pane = panelId ?? "main";
    if (revealRequest?.panelId === pane && revealRequest.path === path && revealRequest.target) {
      return revealRequest.target;
    }
    return restorePin?.panelId === pane && restorePin.path === path ? restorePin.key : null;
  });
  useLayoutEffect(() => {
    if (at === null || !isKnown || awaited === null || part.hunks === undefined) return;
    const [side, line] = awaited.split(":");
    const key = foldAt(part.hunks, side === "LEFT" ? "LEFT" : "RIGHT", Number(line));
    if (key !== null) openFold(foldsKey(at, path), key);
  }, [at, isKnown, awaited, part, path]);

  const before = useRef<{ path: string; revs: typeof revs; shown: StopPart<F> } | null>(null);
  if (isKnown) before.current = { path, revs, shown: { at, part } };
  const kept = before.current;
  const isKept =
    isOfRows &&
    kept !== null &&
    kept.path === path &&
    kept.revs?.left === revs?.left &&
    kept.revs?.right === revs?.right &&
    kept.shown.at?.stop.id === at?.stop.id;
  return isKept ? kept.shown : { at, part: null };
};

const linkClass = css({
  padding: "0",
  border: "none",
  background: "transparent",
  font: "[inherit]",
  color: "accent",
  cursor: "pointer",
  _hover: { textDecoration: "underline" },
});

/** "stop 3", which goes there: to `line` of `path`, on its page. */
const StopLink = ({
  at: { walk },
  id,
  path,
  side,
  line,
  panelId,
}: {
  at: StopView;
  id: string;
  path: string;
  side: Side;
  line: number;
  panelId: string | undefined;
}): ReactNode => {
  const number = stopNumber(walk, id);
  if (number === null) return null;
  return (
    <button
      type="button"
      className={linkClass}
      title={stopById(walk, id)?.title}
      onClick={(event) => {
        event.stopPropagation();
        openStop({ walk: walk.id, id }, { path, at: { side, line } }, panelId);
      }}
    >
      stop {number}
    </button>
  );
};

const besideClass = css({
  fontFamily: "sans",
  fontSize: "small",
  lineHeight: "[1]",
  color: "text.muted",
  paddingInlineStart: "4",
  userSelect: "none",
  whiteSpace: "nowrap",
});

/** Beside the code of the first line of a run of another stop's: whose it is. */
export const ElsewhereNote = ({
  id,
  path,
  side,
  line,
  panelId,
}: {
  id: string;
  path: string;
  side: Side;
  line: number;
  panelId: string | undefined;
}): ReactNode => {
  const at = useContext(WalkStopContext);
  if (at === null || id === "" || isYetToBePlaced(at.walk, id)) return null;
  return (
    <span className={besideClass} data-elsewhere-note="">
      in <StopLink at={at} id={id} path={path} side={side} line={line} panelId={panelId} />
    </span>
  );
};

/** Stops a fold names before it only counts them. */
const NAMED_STOPS = 3;

const foldClass = css({
  display: "flex",
  alignItems: "center",
  gap: "3",
  fontFamily: "sans",
  fontSize: "small",
  color: "text.muted",
  // The table scrolls sideways; this stays in sight, as a hunk's header does.
  position: "sticky",
  insetInlineStart: "0",
  width: "[fit-content]",
});

/** The row that stands for a run of changed lines of other stops, and shows them here. */
export const FoldRow = ({
  fold,
  columns,
  path,
  panelId,
}: {
  fold: NonNullable<DiffHunk["elsewhere"]>;
  columns: number;
  path: string;
  panelId: string | undefined;
}): ReactNode => {
  const at = useContext(WalkStopContext);
  if (at === null) return null;
  const { lines, stops, key, rows } = fold;
  const placed = stops.filter((id) => !isYetToBePlaced(at.walk, id));
  const named = placed.slice(0, NAMED_STOPS);
  const more = placed.length - named.length;
  const count = `${String(lines)} changed ${lines === 1 ? "line" : "lines"}`;
  return (
    <tr className="elsewhere-fold" data-elsewhere-fold="">
      <td colSpan={columns}>
        <span className={foldClass}>
          <span>
            {count}
            {named.map((id, index) => {
              const first = rows.find(({ elsewhere }) => elsewhere === id);
              const line = first?.type === "del" ? first.oldNumber : first?.newNumber;
              if (first === undefined || line === undefined || line === null) return null;
              return (
                <Fragment key={id}>
                  {index === 0 ? " in " : ", "}
                  <StopLink
                    at={at}
                    id={id}
                    path={path}
                    side={first.type === "del" ? "LEFT" : "RIGHT"}
                    line={line}
                    panelId={panelId}
                  />
                </Fragment>
              );
            })}
            {more > 0 && ` and ${String(more)} more`}
            {stops.length > 0 && placed.length === 0 && " in no stop yet"}
          </span>
          <Button
            variant="quiet"
            size="sm"
            aria-label={`Show ${count}`}
            onClick={() => openFold(foldsKey(at, path), key)}
          >
            Show
          </Button>
        </span>
      </td>
    </tr>
  );
};
