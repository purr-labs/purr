// The search panel's Discussion mode: its status line, results and preview, and the selection
// among them. The panel owns the input, whose keys reach this through `ResultKeys`.
import {
  useCallback,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  type ReactNode,
  type Ref,
} from "react";
import { css } from "styled-system/css";
import { querySpecKey, type SearchQuerySpec } from "@purr/search-query";
import { Button } from "@/ui";

import type { DiscussionRow } from "../lib/discussionSearch.ts";
import { useDebouncedValue } from "../lib/useDebounced.ts";
import { useDiscussionSearch, type DiscussionSearch } from "../lib/useDiscussionSearch.ts";
import { useSelectedInView } from "../lib/useSelectedInView.ts";
import { updateSearch } from "../store.ts";
import { DiscussionPreview } from "./DiscussionPreview.tsx";
import { DiscussionResults } from "./DiscussionResults.tsx";
import { LoadingLine } from "./Spinner.tsx";

/** How long a selection must rest before it is previewed: holding an arrow key renders only the last. */
const PREVIEW_SETTLE_MS = 100;

const statusClass = css({
  flexShrink: "0",
  paddingInline: "4",
  paddingBlockEnd: "3",
  fontSize: "caption",
  color: "text.muted",
  fontVariantNumeric: "tabular-nums",
});

const statusLineClass = css({ display: "flex", flexWrap: "wrap", alignItems: "center", gap: "3" });

const emptyClass = css({
  display: "grid",
  placeItems: "center",
  flex: "[1]",
  paddingInline: "4",
  color: "text.muted",
});

const columnsClass = css({ display: "flex", flex: "[1]", minHeight: "[0]" });

const listClass = css({
  display: "flex",
  flexDirection: "column",
  gap: "4",
  flex: "[1 1 0]",
  minWidth: "[0]",
  overflowY: "auto",
  paddingInline: "4",
  paddingBlockEnd: "4",
});

/** What the panel's keys do in the results. */
export interface ResultKeys {
  move: (by: 1 | -1) => void;
  open: (options: { split: boolean }) => void;
}

/** The list the input controls, and the selected row in it; for its `aria-` attributes. */
export interface ActiveOption {
  readonly expanded: boolean;
  readonly id: string | undefined;
}

/** What found nothing, what isn't covered, and the buttons that may help. */
const DiscussionStatus = ({
  search,
  focusInput,
}: {
  search: DiscussionSearch;
  focusInput: () => void;
}): ReactNode => {
  const { rows, total, coverage, searchAgain } = search;
  const { loading, problems, artifactsToLoad } = coverage;
  // Try again goes away once pressed and Load is disabled, so the input takes the focus back.
  const button = (label: string, onPress: () => void, busy = false): ReactNode => (
    <Button
      variant="ghost"
      size="sm"
      tabIndex={0}
      aria-busy={busy || undefined}
      disabled={busy}
      onClick={() => {
        onPress();
        focusInput();
      }}
    >
      {label}
    </Button>
  );
  return (
    <div role="status" aria-live="polite" className={statusClass}>
      {rows.length > 0 && total !== null && (
        <div>
          {total} result{total === 1 ? "" : "s"}
        </div>
      )}
      {loading.length > 0 && <div>Still loading: {loading.join(", ")}</div>}
      {problems.length > 0 && (
        <div className={statusLineClass}>
          <span>{problems.join(" · ")}</span>
          {searchAgain && button("Try again", searchAgain)}
        </div>
      )}
      {artifactsToLoad > 0 && (
        <div className={statusLineClass}>
          <span>
            {artifactsToLoad} artifact{artifactsToLoad === 1 ? "" : "s"} not searched
          </span>
          {button("Load", search.loadArtifacts, search.loadingArtifacts)}
        </div>
      )}
    </div>
  );
};

/** The index in `now` of what stands in the place `lost` had in `before`. */
const standIn = (before: readonly string[], now: readonly string[], lost: string): number => {
  const places = new Map(now.map((id, index) => [id, index]));
  for (let i = before.indexOf(lost) - 1; i >= 0; i--) {
    const place = places.get(before[i]!);
    if (place !== undefined) return Math.min(place + 1, now.length - 1);
  }
  return 0;
};

const selectRow = (id: string | null, { text }: SearchQuerySpec): void =>
  updateSearch({ selected: id, selectedFor: text });

/**
 * Keeps one row selected. Another text starts from its first; otherwise the selection stays while
 * its row exists or may still arrive. When the same search loses it, what is now in its place
 * takes over: the row after a deleted one, or a queued comment under the id GitHub gave it.
 */
const useKeptSelection = (
  search: DiscussionSearch,
  usable: boolean,
  query: SearchQuerySpec,
  selected: string | null,
  selectedFor: string | null,
): void => {
  const { rows, awaits } = search;
  const last = useRef<{ key: string; ids: readonly string[] } | null>(null);
  useLayoutEffect(() => {
    if (!usable) return;
    const key = querySpecKey(query);
    const ids = rows.map(({ id }) => id);
    const before = last.current;
    if (selected !== null && selectedFor === query.text) {
      if (ids.includes(selected)) {
        last.current = { key, ids };
        return;
      }
      if (awaits(selected)) return;
    }
    const lost = selected !== null && before?.key === key && before.ids.includes(selected);
    const next = ids[lost ? standIn(before.ids, ids, selected) : 0] ?? null;
    last.current = { key, ids };
    if (next !== selected || (next !== null && selectedFor !== query.text)) selectRow(next, query);
  }, [usable, query, rows, selected, selectedFor, awaits]);
};

export const DiscussionMode = ({
  query,
  searchable,
  settled,
  selected,
  selectedFor,
  listId,
  keys,
  onActiveOption,
  focusInput,
  onActivate,
}: {
  query: SearchQuerySpec;
  /** Whether `query` can be searched; the panel says why not. */
  searchable: boolean;
  /** Whether `query` is what the reader has typed by now. */
  settled: boolean;
  selected: string | null;
  /** The query text `selected` was chosen in. */
  selectedFor: string | null;
  listId: string;
  keys: Ref<ResultKeys>;
  onActiveOption: (option: ActiveOption) => void;
  focusInput: () => void;
  onActivate: (row: DiscussionRow, options: { split: boolean }) => void;
}): ReactNode => {
  const asking = searchable && query.text !== "";
  const search = useDiscussionSearch(query, asking);
  const { rows } = search;
  // What a row's own events read, so that no row renders because these change.
  const latest = useRef({ usable: false, query, onActivate });
  // Rows of an earlier search, or of texts changed since, can't be used.
  const usable = asking && settled && search.current;
  useLayoutEffect(() => {
    latest.current = { usable, query, onActivate };
  }, [usable, query, onActivate]);
  useKeptSelection(search, usable, query, selected, selectedFor);

  const index = useMemo(() => rows.findIndex(({ id }) => id === selected), [rows, selected]);
  const optionId = useCallback((at: number) => `${listId}-${at}`, [listId]);
  const expanded = rows.length > 0;
  const activeId = index >= 0 ? optionId(index) : undefined;
  useLayoutEffect(
    () => onActiveOption({ expanded, id: activeId }),
    [onActiveOption, expanded, activeId],
  );
  useEffect(() => () => onActiveOption({ expanded: false, id: undefined }), [onActiveOption]);

  useImperativeHandle(
    keys,
    () => ({
      move: (by) => {
        const row = rows[Math.max(0, Math.min(index + by, rows.length - 1))];
        if (usable && row) selectRow(row.id, query);
      },
      open: (options) => {
        const row = rows[index];
        if (usable && row) onActivate(row, options);
      },
    }),
    [rows, index, usable, query, onActivate],
  );
  const listRef = useRef<HTMLDivElement | null>(null);
  const press = useSelectedInView(listRef, {
    rowId: activeId,
    first: index === 0,
    selected,
    search: query,
    rows,
    usable,
  });
  const select = useCallback(
    (id: string): void => {
      if (latest.current.usable) {
        press(id);
        selectRow(id, latest.current.query);
      }
      focusInput();
    },
    [focusInput, press],
  );
  const activate = useCallback((row: DiscussionRow, options: { split: boolean }): void => {
    if (latest.current.usable) latest.current.onActivate(row, options);
  }, []);

  // The row is always one of those shown now; only which one waits for the selection to rest.
  const rested = useDebouncedValue(selected, PREVIEW_SETTLE_MS);
  const previewed = rows.find(({ id }) => id === rested) ?? rows[Math.max(index, 0)];

  if (!searchable) return null;
  if (query.text === "") return <div className={emptyClass}>Type to search.</div>;
  return (
    <>
      <DiscussionStatus search={search} focusInput={focusInput} />
      {previewed ? (
        <div className={columnsClass}>
          <div
            ref={listRef}
            id={listId}
            role="listbox"
            aria-label="Search results"
            aria-disabled={!usable || undefined}
            className={listClass}
          >
            <DiscussionResults
              rows={rows}
              selected={selected}
              onSelect={select}
              onActivate={activate}
              optionId={optionId}
            />
          </div>
          <DiscussionPreview row={previewed} query={search.rowsQuery} />
        </div>
      ) : !search.first && search.coverage.loading.length === 0 ? (
        <div className={emptyClass}>No matches</div>
      ) : (
        <LoadingLine text="Searching…" className={emptyClass} />
      )}
    </>
  );
};
