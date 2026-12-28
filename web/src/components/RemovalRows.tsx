// The rows that show code a later push took away, among a file's own rows in All changes: one
// folded line a spot, and the lines it opens to. Where each goes is `lib/removals.ts`'s; the
// table (`UnifiedRows`, `SplitRows` in DiffPane) draws them in its chunks.

import {
  createContext,
  memo,
  useContext,
  useLayoutEffect,
  useMemo,
  useRef,
  type ReactNode,
  type RefObject,
} from "react";
import { Check, ChevronDown, ChevronRight } from "lucide-react";
import { useShallow } from "zustand/react/shallow";
import type { DiffHunk, RemovalItem, RemovedTextPayload } from "@purr/api-types";

import { RowRevsContext } from "../lib/rowRevs.ts";
import {
  allSpots,
  hasOldText,
  isAtHead,
  isSpotOpen,
  isMark,
  linesLeft,
  markedLines,
  openName,
  NO_REMOVALS,
  parseRemovalKey,
  placeRemovals,
  removalRowsSignature,
  removedLineKey,
  spotCount,
  spotOfKey,
  takenLinesText,
  type FileRemovals,
  type RemovalKey,
  type RemovalRow,
  type ShownSpot,
  type SpotForm,
} from "../lib/removals.ts";
import { listedPath } from "../lib/goneFiles.ts";
import { selectRemovedRange, setRemovedLinesReviewed, setSpotReviewed } from "../actions.ts";
import {
  asHtmlElement,
  clearGutterClickSuppression,
  consumeGutterClickSuppression,
  startRemovalDrag,
} from "../lib/gutterDrag.ts";
import { extendRemovedSelection, inRemovedSelection } from "../lib/lineSelection.ts";
import { Tooltip } from "./BaselineNote.tsx";
import { ACTION_SLOT_ELEMENT } from "./LineActionSlot.tsx";
import { MoveLaneAcross } from "./MoveLaneCell.tsx";
import { lineHtml } from "../lib/useBlobHighlight.ts";
import { useRemovedTexts, useSession } from "../queries.ts";
import { useShownEntries } from "../queries/shownMoves.ts";
import { Button, Notice } from "@/ui";
import {
  clearLineSelection,
  focusOnRow,
  selectRemovedLine,
  showsRemovals,
  showsSource,
  showSource,
  toggleRemoval,
  useUi,
} from "../store.ts";

const NO_ITEMS: readonly RemovalItem[] = [];

/** The code taken away since the reader's review of `path`, as All changes lists the file. */
export const useFileRemovals = (
  path: string,
  enabled: boolean,
): { fileId: string; items: readonly RemovalItem[]; head: string } => {
  const session = useSession().data;
  const entries = useShownEntries(enabled ? session : undefined);
  const entry = entries.find((each) => listedPath(each) === path);
  return {
    fileId: entry?.fileId ?? "",
    items: entry?.items ?? NO_ITEMS,
    head: session?.head ?? "",
  };
};

/** Whether the diff of `path`, as the pane shows it, shows what a push did to reviewed code. */
export const useShowsRemovedLines = (path: string | null): boolean => {
  const isShown = useUi(
    (state) =>
      path !== null &&
      state.scope === "head" &&
      showsSource(state, path) &&
      showsRemovals(state, path),
  );
  const { items } = useFileRemovals(path ?? "", isShown);
  return items.length > 0;
};

/** By file, how many folded lines its diff has for code taken away since its review, if any. */
export const useSpotCounts = (): ReadonlyMap<string, number> => {
  const entries = useShownEntries(useSession().data);
  const counts = useMemo(() => {
    const byPath = new Map<string, number>();
    for (const entry of entries) {
      const spots = spotCount(entry.items);
      if (spots > 0) byPath.set(listedPath(entry), spots);
    }
    return byPath;
  }, [entries]);
  const shown = useUi(
    useShallow((state) =>
      state.scope === "head"
        ? [...counts.keys()].filter(
            (path) => showsSource(state, path) && showsRemovals(state, path),
          )
        : [],
    ),
  );
  return useMemo(
    () => new Map(shown.map((path) => [path, counts.get(path) ?? 0])),
    [shown, counts],
  );
};

/** Over a rendering of `path`, which has no place for them: how many changes to reviewed code its source shows. */
export const RemovalsNotRendered = ({ path }: { path: string }): ReactNode => {
  const isRendered = useUi((state) => !showsSource(state, path) && showsRemovals(state, path));
  const { items } = useFileRemovals(path, isRendered);
  if (items.length === 0) return null;
  return (
    <Notice>
      <span>
        {items.length === 1
          ? "1 change since your review isn't shown in the rendered view"
          : `${items.length} changes since your review aren't shown in the rendered view`}
      </span>{" "}
      <Button variant="ghost" size="sm" onClick={() => showSource(path)}>
        Show source
      </Button>
    </Notice>
  );
};

const NO_KEYS: ReadonlySet<string> = new Set();

/** The spots the reader opened, of the ones `placed` has, and what is known of their lines. */
export const useOpenRemovals = (
  placed: FileRemovals,
  head: string,
): {
  /** Opened, and every line is here to show. */
  ready: ReadonlySet<string>;
  /** Opened, and could not be read. */
  failed: ReadonlySet<string>;
  textOf: (item: RemovalItem) => RemovedTextPayload | null;
  readAgain: (spot: ShownSpot) => void;
} => {
  const spots = useMemo(() => (placed === NO_REMOVALS ? [] : allSpots(placed)), [placed]);
  // One string, so a spot opened in another file renders nothing here.
  const openKeys = useUi((state) =>
    spots.length === 0 || state.openRemovals.size === 0
      ? ""
      : spots
          .filter((spot) => isSpotOpen(spot, state.openRemovals, head))
          .map(({ key }) => key)
          .join("\0"),
  );
  const opened = useMemo(() => {
    const keys = new Set(openKeys.split("\0"));
    return spots.filter(({ key }) => keys.has(key));
  }, [spots, openKeys]);
  const items = useMemo(
    () =>
      opened.flatMap(({ form, removals }) =>
        hasOldText(form) ? removals.map(({ item }) => item) : [],
      ),
    [opened],
  );
  const { stateOf, retry } = useRemovedTexts(items);
  return useMemo(() => {
    const keysWhere = (test: (spot: ShownSpot) => boolean): ReadonlySet<string> => {
      const keys = opened.filter(test).map(({ key }) => key);
      return keys.length === 0 ? NO_KEYS : new Set(keys);
    };
    return {
      ready: keysWhere(
        ({ form, removals }) =>
          !hasOldText(form) || removals.every(({ item }) => stateOf(item).status === "loaded"),
      ),
      failed: keysWhere(
        ({ form, removals }) =>
          hasOldText(form) && removals.some(({ item }) => stateOf(item).status === "failed"),
      ),
      textOf: (item) => {
        const state = stateOf(item);
        return state.status === "loaded" ? state.text : null;
      },
      readAgain: (spot) => {
        for (const { item } of spot.removals) if (stateOf(item).status === "failed") retry(item);
      },
    };
  }, [opened, stateOf, retry]);
};

export interface RemovalsView {
  placed: FileRemovals;
  /** What is marked at the end of a changed line, by the line's key. */
  marked: ReadonlyMap<string, readonly ShownSpot[]>;
  /** The spots whose lines show. */
  open: ReadonlySet<string>;
  failed: ReadonlySet<string>;
  /** The head they are of (`openName`). */
  head: string;
  /** Changes with the rows the removals add (`removalRowsSignature`). */
  rows: string;
  textOf: (item: RemovalItem) => RemovedTextPayload | null;
  readAgain: (spot: ShownSpot) => void;
  /** The pane whose table this is, for its ticks. */
  panelId: string | undefined;
  /** The spot toggled from its focused button: drawn again in another chunk, it takes it back. */
  toggled: RefObject<string | null>;
}

const NOTHING_REMOVED: RemovalsView = {
  placed: NO_REMOVALS,
  marked: markedLines(NO_REMOVALS),
  open: NO_KEYS,
  failed: NO_KEYS,
  head: "",
  rows: "",
  textOf: () => null,
  readAgain: () => {},
  panelId: undefined,
  toggled: { current: null },
};

/** The removals among the rows of the file being drawn. */
export const RemovalsContext = createContext<RemovalsView>(NOTHING_REMOVED);

/** The view of a file's removals, placed among the rows it draws now (`hunks`). */
export const useRemovalsView = (
  hunks: readonly DiffHunk[],
  { fileId, items, head }: { fileId: string; items: readonly RemovalItem[]; head: string },
  open: ReadonlySet<string>,
  { failed, textOf, readAgain }: ReturnType<typeof useOpenRemovals>,
  panelId: string | undefined,
): RemovalsView => {
  const toggled = useRef<string | null>(null);
  const placed = useMemo(() => placeRemovals(hunks, fileId, items), [hunks, fileId, items]);
  const marked = useMemo(() => markedLines(placed), [placed]);
  return useMemo(
    () =>
      placed === NO_REMOVALS
        ? NOTHING_REMOVED
        : {
            placed,
            marked,
            open,
            failed,
            head,
            rows: removalRowsSignature(placed, open),
            textOf,
            readAgain,
            panelId,
            toggled,
          },
    [placed, marked, open, failed, head, textOf, readAgain, panelId],
  );
};

/** A table's columns, as the removed lines' cells need them. */
export interface RemovalColumns {
  /** The columns the removed code shows in, in order: the whole table's, or split view's left side's. */
  code: readonly ("blame" | "gutter" | "lane" | "code")[];
  /** Split view's other columns, which stay empty. */
  rest: readonly ("blame" | "gutter" | "lane" | "code")[];
}

/** What a folded line says; `lines` is all it stands for, the ones reviewed since included. */
const sentenceOf = (form: SpotForm, lines: number, left: number): string => {
  const one = lines === 1;
  let text = "Check this: a removal you reviewed may have come back";
  if (form === "unread") {
    return "Some lines you reviewed before a force-push could not be compared";
  }
  if (form === "removed") {
    text = one
      ? "1 line you reviewed was removed here"
      : `${lines} lines you reviewed were removed here`;
  } else if (form === "back") {
    text = one
      ? "1 line is back that you saw removed"
      : `${lines} lines are back that you saw removed`;
  }
  return left < lines ? `${text} · ${left} left` : text;
};

/** How many lines `spot` stands for, the ones reviewed since included. */
const linesOf = ({ form, removals }: ShownSpot): number =>
  removals.reduce(
    (sum, { item, place }) =>
      sum +
      (isAtHead(form)
        ? place.look.reduce((lines, [start, end]) => lines + end - start + 1, 0)
        : item.count),
    0,
  );

/** The button that opens and folds `spot`, and what state that is in. */
const useSpotToggle = (
  spot: ShownSpot,
): {
  isOpen: boolean;
  isBusy: boolean;
  hasFailed: boolean;
  button: RefObject<HTMLButtonElement | null>;
  toggle: () => void;
  onBlur: () => void;
} => {
  const { open, failed, head, toggled } = useContext(RemovalsContext);
  const wanted = useUi((state) => isSpotOpen(spot, state.openRemovals, head));
  const isOpen = open.has(spot.key);
  const hasFailed = failed.has(spot.key);
  const button = useRef<HTMLButtonElement>(null);
  // Opening cuts the rows into other chunks, so the row the reader pressed is drawn anew.
  useLayoutEffect(() => {
    if (toggled.current !== spot.key) return;
    if (document.activeElement === document.body) button.current?.focus({ preventScroll: true });
  }, [spot.key, toggled]);
  return {
    isOpen,
    isBusy: wanted && !isOpen && !hasFailed,
    hasFailed,
    button,
    toggle: () => {
      // Not every browser focuses a button that is clicked.
      if (document.activeElement === button.current) toggled.current = spot.key;
      toggleRemoval(spot.removals.map((removal) => openName(removal, head)));
    },
    onBlur: () => {
      toggled.current = null;
    },
  };
};

/** How the row `key` looks for where the reader is, in this pane: the row they are on, or were just taken to. */
const useRowFocus = (key: RemovalKey): { className: string; pinned: true | undefined } => {
  const { panelId } = useContext(RemovalsContext);
  const className = useUi(({ focusLine, flashLine, panels }) =>
    panelId === undefined || panels.active === panelId
      ? `${focusLine === key ? " focus" : ""}${flashLine === key ? " note-flash" : ""}`
      : "",
  );
  return { className, pinned: className !== "" || undefined };
};

const SpotRow = ({
  spot,
  path,
  columns: { code, rest },
}: {
  spot: ShownSpot;
  path: string;
  columns: RemovalColumns;
}): ReactNode => {
  const { readAgain, panelId } = useContext(RemovalsContext);
  const { isOpen, isBusy, hasFailed, button, toggle, onBlur } = useSpotToggle(spot);
  const focus = useRowFocus(spot.key);
  const left = linesLeft([spot]);
  const lines = linesOf(spot);
  const isRemoved = hasOldText(spot.form);
  const what =
    spot.form === "unread"
      ? "the lines that could not be compared"
      : takenLinesText({ removed: isRemoved ? left : 0, restored: isRemoved ? 0 : left });
  const label = `Mark ${what} reviewed`;
  const sentence = <span className="removal-count">{sentenceOf(spot.form, lines, left)}</span>;
  // Code that came back is right below its line, as far as it is on screen.
  const canOpen = isRemoved || spot.isCut || (isOpen && isAtHead(spot.form));
  const Chevron = isOpen ? ChevronDown : ChevronRight;
  // It starts where the code does.
  const before = code.indexOf("code");
  return (
    <tr
      className={`removal-spot${focus.className}`}
      data-removal-key={spot.key}
      data-pin={focus.pinned}
      onClick={() => focusOnRow(spot.key, path, panelId)}
    >
      {before > 0 && (
        <td colSpan={before}>
          <input
            type="checkbox"
            className="hunk-check"
            aria-label={label}
            title={label}
            checked={false}
            ref={(el) => {
              if (el) el.indeterminate = left < lines;
            }}
            onClick={(event) => event.stopPropagation()}
            // A refusal has said why already (`batchSetMarks`).
            onChange={() => void setSpotReviewed(path, spot, panelId).catch(() => {})}
          />
        </td>
      )}
      <td colSpan={code.length - before + rest.length}>
        <div className="removal-spot-line">
          {canOpen ? (
            <button
              ref={button}
              type="button"
              className="removal-toggle"
              aria-expanded={isOpen}
              aria-busy={isBusy || undefined}
              onClick={toggle}
              onBlur={onBlur}
            >
              <Chevron size={12} aria-hidden="true" />
              {sentence}
              {!isOpen && (
                <code className="removal-first-line">
                  {spot.removals[0]!.item.firstLine.trim()}
                </code>
              )}
            </button>
          ) : (
            <span className="removal-toggle">{sentence}</span>
          )}
          {hasFailed && (
            <span className="removal-failed">
              Couldn't read these lines
              <button type="button" className="hunk-retry-btn" onClick={() => readAgain(spot)}>
                Try again
              </button>
            </span>
          )}
        </div>
      </td>
    </tr>
  );
};

/** What a changed line was before, opened above it. */
const WasButton = ({ spot }: { spot: ShownSpot }): ReactNode => {
  const { readAgain } = useContext(RemovalsContext);
  const { isOpen, isBusy, hasFailed, button, toggle, onBlur } = useSpotToggle(spot);
  // The press also takes the reader to its line, so lines selected before are not what they are on.
  const pressed = (act: () => void) => () => {
    clearLineSelection();
    act();
  };
  return hasFailed ? (
    <button type="button" className="line-taken" onClick={pressed(() => readAgain(spot))}>
      couldn't read what this was, try again
    </button>
  ) : (
    <Tooltip
      content={isOpen ? "Hide what you reviewed" : "You reviewed this line as it was before"}
    >
      <button
        ref={button}
        type="button"
        className="line-taken"
        aria-label="Show what this line was"
        aria-expanded={isOpen}
        aria-busy={isBusy || undefined}
        onClick={pressed(toggle)}
        onBlur={onBlur}
      >
        was…
      </button>
    </Tooltip>
  );
};

/** What a push did to reviewed code at a changed line, said at the line's end. */
export const LineTaken = ({ spots }: { spots: readonly ShownSpot[] }): ReactNode =>
  spots.map((spot) => {
    if (spot.form === "was") return <WasButton key={spot.key} spot={spot} />;
    const lines = linesOf(spot);
    const isBack = spot.form === "back-mark";
    const about = lines === 1 ? "" : `${lines} lines: `;
    return (
      <Tooltip
        key={spot.key}
        content={
          isBack
            ? "You reviewed removing this, and a later push put it back"
            : "A removal you reviewed may have come back here"
        }
      >
        <span className="line-taken">{`${about}${isBack ? "back again" : "check this"}`}</span>
      </Tooltip>
    );
  });

const RemovedLineRow = ({
  row: { spot, removal, line },
  boundary,
  path,
  columns,
}: {
  row: Extract<RemovalRow, { kind: "removed-line" }>;
  boundary: number;
  path: string;
  columns: RemovalColumns;
}): ReactNode => {
  const { textOf, panelId } = useContext(RemovalsContext);
  const rowRevs = useContext(RowRevsContext);
  const { item } = removal;
  const text = textOf(item);
  const key = removedLineKey(item.id, removal.place.key, line);
  const focus = useRowFocus(key);
  const isSelected = useUi(({ lineSelection }) => inRemovedSelection(lineSelection, item, line));
  const split = columns.rest.length > 0;
  const side = split ? "LEFT" : undefined;
  const reviewed = item.done.some(([start, end]) => start <= line && line <= end)
    ? "true"
    : undefined;
  // What a changed line was is reviewed with that line: nothing here selects or ticks it.
  const isReadOnly = isMark(spot.form);
  // The row's one ✓, and the button for it, sit in its first number cell.
  const tickAt = isReadOnly ? -1 : columns.code.indexOf("gutter");
  return (
    <tr
      className={`${split ? "" : "del"}${focus.className}`}
      data-removed-line=""
      data-removal-key={key}
      data-selected={isSelected || undefined}
      data-pin={focus.pinned}
      onClick={() => focusOnRow(key, path, panelId)}
      data-removal-start={(line === 1 && removal !== spot.removals[0]) || undefined}
      data-reviewed={split ? undefined : reviewed}
    >
      {columns.code.map((column, index) => {
        if (column === "blame") {
          return <td key={index} className="blame-col empty" data-blame-col="" data-side={side} />;
        }
        if (column === "lane") return <MoveLaneAcross key={index} boundary={boundary} />;
        if (column === "gutter") {
          return (
            <td
              key={index}
              className="num del"
              data-side={side}
              data-reviewed={index === tickAt ? reviewed : undefined}
              data-action-host={index === tickAt ? "" : undefined}
              data-action-removal={index === tickAt ? key : undefined}
              // As on a line of the code, a press selects the line and a drag the ones it covers;
              // only the ✓ writes.
              onPointerDown={(event) => {
                if (event.button !== 0 || isReadOnly) return;
                const pinned = rowRevs ?? undefined;
                clearGutterClickSuppression();
                startRemovalDrag(event.pointerId, asHtmlElement(event.currentTarget), {
                  id: item.id,
                  count: item.count,
                  line,
                  onCommit: (from, head) =>
                    selectRemovedRange(
                      path,
                      { removal: item, place: removal.place.key },
                      { line: from, head },
                      panelId,
                      pinned,
                    ),
                });
              }}
              // No text is selected by it.
              onMouseDown={(event) => event.preventDefault()}
              onClick={(event) => {
                // The click a drag ends with chooses no row.
                const isDragEnd = consumeGutterClickSuppression();
                if (isReadOnly && !isDragEnd) return;
                event.stopPropagation();
                if (isDragEnd) return;
                selectRemovedLine(
                  path,
                  { key, removal: item, line },
                  event.shiftKey ? "extend" : null,
                  panelId,
                );
              }}
            >
              {index === tickAt && ACTION_SLOT_ELEMENT}
            </td>
          );
        }
        return (
          <td
            key={index}
            className={split ? "code del left" : "code"}
            data-side={side}
            data-reviewed={split ? reviewed : undefined}
          >
            <div className="code-body">
              {!split && <span className="marker">−</span>}
              <span
                dangerouslySetInnerHTML={{
                  __html: lineHtml(text?.html ?? null, line, text?.lines[line - 1] ?? "", path),
                }}
              />
            </div>
          </td>
        );
      })}
      {columns.rest.map((column, index) =>
        column === "lane" ? (
          <MoveLaneAcross key={index} boundary={boundary} />
        ) : (
          <td
            key={index}
            className={
              column === "blame"
                ? "blame-col empty"
                : column === "gutter"
                  ? "num empty right"
                  : "code empty right"
            }
            data-blame-col={column === "blame" ? "" : undefined}
            data-side="RIGHT"
          />
        ),
      )}
    </tr>
  );
};

/**
 * The hover strip of a removed line, `rowKey`: a ✓ that marks it reviewed, or the lines dragged to
 * from it, or the ones selected around it. None on a line that is reviewed.
 */
export const RemovedLineActions = ({
  path,
  rowKey,
  placed,
  panelId,
  rowRevs,
}: {
  path: string;
  rowKey: string;
  /** The removals among the rows the table shows. */
  placed: FileRemovals;
  panelId: string | undefined;
  rowRevs: { left: string; right: string } | null;
}): ReactNode => {
  const parsed = parseRemovalKey(rowKey);
  const line = parsed?.kind === "line" ? parsed : null;
  const spot = line && spotOfKey(placed, rowKey);
  const removal = spot?.removals.find(({ item: { id } }) => id === line?.id);
  const item = removal?.item;
  const isSelected = useUi(
    ({ lineSelection }) =>
      line !== null && item !== undefined && inRemovedSelection(lineSelection, item, line.line),
  );
  if (!line || !spot || !removal || !item) return null;
  if (item.done.some(([start, end]) => start <= line.line && line.line <= end)) return null;
  const mark = (from: number, to: number): void => {
    clearLineSelection();
    // A refusal has said why already (`batchSetMarks`).
    void setRemovedLinesReviewed(
      path,
      { fileId: spot.fileId, item, place: removal.place.key },
      { start: Math.min(from, to), end: Math.max(from, to) },
      panelId,
      rowRevs ?? undefined,
    ).catch(() => {});
  };
  const label = isSelected ? "Mark selected lines reviewed" : "Mark line reviewed";
  return (
    <span className="line-actions">
      <Tooltip content={label}>
        <button
          type="button"
          className={`comment-button mark-button${isSelected ? " selected" : ""}`}
          aria-label={label}
          onPointerDown={(event) => {
            if (event.button !== 0) return;
            event.preventDefault();
            event.stopPropagation();
            clearGutterClickSuppression();
            // Captured by the cell: the strip hides while a drag goes on.
            startRemovalDrag(event.pointerId, event.currentTarget.closest("td"), {
              id: item.id,
              count: item.count,
              line: line.line,
              onCommit: mark,
            });
          }}
          onMouseDown={(event) => event.preventDefault()}
          onClick={(event) => {
            event.stopPropagation();
            if (consumeGutterClickSuppression()) return;
            const { lineSelection } = useUi.getState();
            const marked =
              isSelected && lineSelection && !event.shiftKey
                ? lineSelection
                : extendRemovedSelection(
                    event.shiftKey ? lineSelection : null,
                    path,
                    item,
                    line.line,
                  );
            mark(marked.anchor, marked.head);
          }}
        >
          <Check size={11} strokeWidth={2.6} aria-hidden="true" />
        </button>
      </Tooltip>
    </span>
  );
};

/** One row of a removal: a spot's folded line, or one of the lines it opened to. */
export const RemovalTableRow = memo(function RemovalTableRow({
  row,
  boundary,
  path,
  columns,
}: {
  row: RemovalRow;
  /** The boundary between the table's display rows it sits at (`MoveLaneCell.tsx`). */
  boundary: number;
  path: string;
  columns: RemovalColumns;
}): ReactNode {
  return row.kind === "spot" ? (
    <SpotRow spot={row.spot} path={path} columns={columns} />
  ) : (
    <RemovedLineRow row={row} boundary={boundary} path={path} columns={columns} />
  );
});
