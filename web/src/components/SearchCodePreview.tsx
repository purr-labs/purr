import {
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
  type RefObject,
} from "react";
import type { BlobLinesPayload, SearchResponse, SearchResult } from "@purr/api-types";
import { languageFor } from "@purr/highlight";
import { css, cva } from "styled-system/css";

import {
  codeLineHtml,
  codeResultId,
  resultLineHtml,
  resultRowKind,
  resultSource,
} from "../lib/searchResults.ts";
import { useBlobHighlight } from "../lib/useBlobHighlight.ts";
import { useDebouncedValue } from "../lib/useDebounced.ts";
import { useResultLines } from "../queries.ts";
import { useUi } from "../store.ts";
import { LoadingLine } from "./Spinner.tsx";

/** Lines shown above and below the match. */
const PREVIEW_RADIUS = 12;
/** How long a selection must rest before its lines are read: holding an arrow key reads only the last. */
const PREVIEW_SETTLE_MS = 100;

const previewClass = css({
  display: "flex",
  flexDirection: "column",
  flex: "[1.2 1 0]",
  minWidth: "[0]",
  borderLeftWidth: "1px",
  borderLeftStyle: "solid",
  borderLeftColor: "hairline",
  "@container search-panel (width < 720px)": { display: "none" },
});

const previewPathClass = css({
  flexShrink: "0",
  paddingInline: "4",
  paddingBlockEnd: "2",
  fontFamily: "mono",
  fontSize: "small",
  fontVariantNumeric: "tabular-nums",
  color: "text.muted",
  overflow: "hidden",
  textOverflow: "ellipsis",
  whiteSpace: "nowrap",
});

const previewCodeClass = css({
  flex: "[1]",
  minHeight: "[0]",
  overflowY: "auto",
  paddingBlockEnd: "4",
  fontFamily: "mono",
  fontSize: "caption",
  lineHeight: "[20px]",
});

const previewRowRecipe = cva({
  base: { display: "flex", alignItems: "stretch" },
  variants: {
    match: {
      none: {},
      add: { background: "add.bg" },
      del: { background: "del.bg" },
      context: { background: "bg.sunken" },
      repo: { background: "bg.sunken" },
    },
  },
});

const previewNumberClass = css({
  flexShrink: "0",
  minWidth: "[4em]",
  paddingInlineEnd: "3",
  textAlign: "right",
  color: "text.muted",
  fontVariantNumeric: "tabular-nums",
  userSelect: "none",
});

/** Wrapped, so the match is in view however far along its line it is. */
const previewTextClass = css({
  flex: "[1]",
  minWidth: "[0]",
  paddingInlineEnd: "3",
  whiteSpace: "pre-wrap",
  overflowWrap: "anywhere",
});

/** Whether the element has a size: a container query hides it in a narrow panel. */
const useShown = (): [RefObject<HTMLElement | null>, boolean] => {
  const ref = useRef<HTMLElement | null>(null);
  const [shown, setShown] = useState(false);
  useEffect(() => {
    const element = ref.current;
    if (element === null) return undefined;
    // Setting the same value commits nothing, so a resize only renders when this flips.
    const observer = new ResizeObserver((entries) => {
      const entry = entries.at(-1);
      if (entry) setShown(entry.contentRect.width > 0);
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  return [ref, shown];
};

interface PreviewRow {
  readonly line: number;
  readonly text: string;
}

/** The lines read, or the matched line alone when they can't be, or don't hold it. */
const previewRows = (result: SearchResult, payload: BlobLinesPayload | null): PreviewRow[] => {
  const rows = payload?.lines.map((text, i) => ({ line: payload.from + i, text })) ?? [];
  return rows.some((row) => row.line === result.line)
    ? rows
    : [{ line: result.line, text: result.text }];
};

/** The selected code result with the lines around it, read-only. */
export const SearchCodePreview = ({
  result,
  revs,
}: {
  result: SearchResult;
  revs: SearchResponse["revs"];
}): ReactNode => {
  const [paneRef, shown] = useShown();
  const codeRef = useRef<HTMLDivElement | null>(null);
  const selection = useMemo(() => ({ result, revs }), [result, revs]);
  const settled = useDebouncedValue(selection, PREVIEW_SETTLE_MS);
  const lines = useResultLines(shown ? settled.result : null, settled.revs, PREVIEW_RADIUS);

  const commitRepoPath = useUi((state) => state.activeCommit?.repoPath);
  const repoRef = useMemo(
    () => (commitRepoPath === undefined ? undefined : { repoPath: commitRepoPath }),
    [commitRepoPath],
  );
  const { path, rev } = resultSource(settled.result, settled.revs);
  const { blob } = settled.result;
  const highlightSide = useMemo(
    () => (shown && blob && languageFor(path) !== null ? { blob, rev, path } : null),
    [shown, blob, rev, path],
  );
  const highlighted = useBlobHighlight(highlightSide, repoRef);

  const loading = lines.status === "loading";
  const payload = lines.status === "loaded" ? lines.payload : null;
  const rows = useMemo(
    () =>
      previewRows(settled.result, payload).map(({ line, text }) => {
        const matched = line === settled.result.line;
        const html = matched
          ? resultLineHtml(highlighted, settled.result, path, true)
          : codeLineHtml(highlighted, line, text, path);
        return { line, matched, html: { __html: html } };
      }),
    [settled.result, payload, highlighted, path],
  );

  // Centres the match when another result shows, not when its colours arrive.
  const id = codeResultId(settled.result);
  useLayoutEffect(() => {
    const code = codeRef.current;
    const match = code?.querySelector("[data-preview-match]");
    if (!code || !match) return;
    const view = code.getBoundingClientRect();
    const box = (match.querySelector("mark") ?? match).getBoundingClientRect();
    code.scrollTop += box.top - view.top - (view.height - box.height) / 2;
  }, [id, payload, loading, shown]);

  return (
    <section ref={paneRef} className={previewClass} aria-label="Preview" data-search-preview="">
      <div className={previewPathClass}>{`${path}:${settled.result.line}`}</div>
      {/* Focusable, so its keys scroll it and Escape still closes the panel. */}
      <div ref={codeRef} className={previewCodeClass} tabIndex={0} role="group" aria-label="Code">
        {shown && loading && <LoadingLine text="Loading…" />}
        {shown &&
          !loading &&
          rows.map((row) => (
            <div
              key={row.line}
              data-preview-line={row.line}
              data-preview-match={row.matched ? "" : undefined}
              className={previewRowRecipe({
                match: row.matched ? resultRowKind(settled.result) : "none",
              })}
            >
              <span className={previewNumberClass}>{row.line}</span>
              <span className={previewTextClass} dangerouslySetInnerHTML={row.html} />
            </div>
          ))}
      </div>
    </section>
  );
};
