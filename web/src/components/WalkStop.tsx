// What a stop of a walkthrough adds to the diff it is shown in: the row that stands for changed
// lines of other stops, and the link that says whose a line is. Which rows those are is
// `lib/walkPart.ts`'s.
import type { DiffFile, DiffHunk, OutlineSymbol, Side } from "@purr/api-types";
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
import { foldAt, foldsKey, isOfRevs, partIn, type StopView } from "../lib/walkPart.ts";
import { stopById, stopNumber } from "../lib/walkPath.ts";
import { effectiveContext, openFold, useUi } from "../store.ts";

/** The stop the document around is of; null where files are shown whole. */
export const WalkStopContext = createContext<StopView | null>(null);

const NOTHING_OPENED: readonly string[] = [];

/**
 * `file` as the stop around shows it: null while its lines are not known for these rows, between a
 * push and the walkthrough laid out over it. To be asked last, once threads and symbols have put
 * their rows into the whole file.
 */
export const useStopPart = <F extends Partial<Pick<DiffFile, "hunks">>>(
  file: F,
  {
    path,
    revs,
    symbols,
    isPlaceholder,
    isOtherScope,
    panelId,
  }: {
    path: string;
    revs: { left: string; right: string } | null;
    symbols: readonly OutlineSymbol[] | undefined;
    /** The rows are those before a change of the context, which they do not have yet. */
    isPlaceholder: boolean;
    /** The rows are of another view than the document's, quoted in it. */
    isOtherScope: boolean;
    panelId: string | undefined;
  },
): F | null => {
  const around = useContext(WalkStopContext);
  const at = isOtherScope ? null : around;
  const opened = useUi((state) =>
    at === null ? NOTHING_OPENED : (state.openedFolds[foldsKey(at, path)] ?? NOTHING_OPENED),
  );
  const wanted = useUi(effectiveContext);
  const shownContext = useRef(wanted);
  if (!isPlaceholder) shownContext.current = wanted;
  const context = shownContext.current;
  const isKnown = at === null || (revs !== null && isOfRevs(at, revs));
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
    if (at === null || awaited === null || part.hunks === undefined) return;
    const [side, line] = awaited.split(":");
    const key = foldAt(part.hunks, side === "LEFT" ? "LEFT" : "RIGHT", Number(line));
    if (key !== null) openFold(foldsKey(at, path), key);
  }, [at, awaited, part, path]);

  return isKnown ? part : null;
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
        openStop(id, { path, side, line }, panelId);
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
  if (at === null || id === "") return null;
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
  const named = stops.slice(0, NAMED_STOPS);
  const more = stops.length - named.length;
  const count = `${String(lines)} changed ${lines === 1 ? "line" : "lines"}`;
  return (
    <tr className="elsewhere-fold">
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
