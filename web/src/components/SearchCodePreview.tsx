import { useLayoutEffect, useMemo, useRef, type ReactNode } from "react";
import type { BlobLinesPayload, SearchResponse, SearchResult } from "@purr/api-types";
import { languageFor } from "@purr/highlight";
import { excerptAround } from "@purr/search-query";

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
import { MarkedExcerpt } from "./DiscussionResults.tsx";
import { centreIn, PreviewLine, PreviewPane, useShown } from "./SearchPreviewPane.tsx";
import { LoadingLine } from "./Spinner.tsx";

/** Lines shown above and below the match. */
const PREVIEW_RADIUS = 12;
/** How long a selection must rest before its lines are read: holding an arrow key reads only the last. */
const PREVIEW_SETTLE_MS = 100;

/** A longer line shows this much of it, uncoloured: a minified file is one line of megabytes. */
const MAX_LINE_LENGTH = 1000;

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

/** A long line cut around its match, or to its start where it has none, as plain text. */
const LongLine = ({
  text,
  match,
}: {
  text: string;
  match: Pick<SearchResult, "matchStart" | "matchEnd"> | null;
}): ReactNode => {
  const { matchStart = -1, matchEnd = -1 } = match ?? {};
  const marked = matchStart >= 0 && matchEnd >= 0;
  const span = marked ? { start: matchStart, end: matchEnd } : { start: 0, end: 0 };
  const excerpt = excerptAround(text, span, MAX_LINE_LENGTH);
  const from = span.start - excerpt.start;
  return (
    <span>
      {from > 0 && "…"}
      {marked ? <MarkedExcerpt excerpt={excerpt} current /> : excerpt.text}
      {from + excerpt.text.length < text.length && "…"}
    </span>
  );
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
        const whole = matched ? settled.result.text : text;
        if (whole.length > MAX_LINE_LENGTH) {
          const content = <LongLine text={whole} match={matched ? settled.result : null} />;
          return { line, matched, content };
        }
        const html = matched
          ? resultLineHtml(highlighted, settled.result, path, true)
          : codeLineHtml(highlighted, line, text, path);
        return { line, matched, content: <span dangerouslySetInnerHTML={{ __html: html }} /> };
      }),
    [settled.result, payload, highlighted, path],
  );

  // Centres the match when another shows, on the same line too, not when its colours arrive.
  const id = codeResultId(settled.result);
  const { matchStart, matchEnd } = settled.result;
  useLayoutEffect(() => {
    const code = codeRef.current;
    const match = code?.querySelector("[data-preview-match]");
    if (!code || !match) return;
    centreIn(code, match.querySelector("mark") ?? match);
  }, [id, matchStart, matchEnd, payload, loading, shown]);

  return (
    <PreviewPane
      paneRef={paneRef}
      scrollRef={codeRef}
      heading={`${path}:${settled.result.line}`}
      label="Code"
      code
    >
      {shown && loading && <LoadingLine text="Loading…" />}
      {shown &&
        !loading &&
        rows.map((row) => (
          <PreviewLine
            key={row.line}
            line={row.line}
            match={row.matched ? resultRowKind(settled.result) : null}
          >
            {row.content}
          </PreviewLine>
        ))}
    </PreviewPane>
  );
};
