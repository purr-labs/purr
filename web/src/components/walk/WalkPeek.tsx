// Lines a picture leads to that are not on the page of any stop, or that belong beside others: to
// be read only, whatever the file is. What cannot be read says so.
import type { DiffLine, WalkPlace } from "@purr/api-types";
import { useLayoutEffect, useMemo, useRef, type ReactNode, type RefObject } from "react";
import { css, cva } from "styled-system/css";

import { Badge, Button, Text } from "@/ui";
import { compilePathFilter } from "../../lib/files.ts";
import { onReaderScroll } from "../../lib/readerScroll.ts";
import { sanitizeHtml } from "../../lib/sanitizeHtml.ts";
import { showInList } from "../../lib/showInList.ts";
import { lineHtml, useBlobHighlight } from "../../lib/useBlobHighlight.ts";
import type { WalkEnd } from "../../lib/walkState.ts";
import { modeOf } from "../../lib/whitespaceMode.ts";
import { useLinesAt } from "../../queries/lines.ts";
import { useSessionRepo } from "../../queries/session.ts";
import { useUi } from "../../store.ts";
import { showLines, type WalkView } from "../../walk.ts";
import { noteOf, changedLines } from "../../walkPictures.ts";
import { ExcerptRows } from "../ExcerptTable.tsx";
import { KrakenLoadingLine } from "../KrakenLoader.tsx";

/** How many lines are around those meant. */
const AROUND = 5;
/** The most of those that are shown: the file has the rest. */
const MOST = 200;

const peekRecipe = cva({
  base: { display: "flex", flexDirection: "column", minHeight: "[0]" },
  variants: {
    // Of two, both are in sight, and each scrolls by itself.
    isOne: { true: { flex: "auto" }, false: { flex: "[0 1 auto]" } },
  },
});

const headClass = css({
  flex: "none",
  display: "flex",
  alignItems: "center",
  // Where it is narrow each part takes a line of its own, so that none is squeezed to nothing.
  flexWrap: "wrap",
  columnGap: "4",
  rowGap: "1.5",
  paddingBlock: "3",
  paddingInline: "8",
  background: "bg.raised",
  borderBlockWidth: "1px",
  borderBlockStyle: "solid",
  borderBlockColor: "hairline",
});

const nameClass = css({ maxWidth: "full", overflowWrap: "anywhere" });

const pathClass = css({
  maxWidth: "full",
  overflow: "hidden",
  textOverflow: "ellipsis",
  whiteSpace: "nowrap",
  // The end of a path says which file it is.
  direction: "rtl",
  "& > bdi": { fontFamily: "mono", fontSize: "code" },
});

const whichClass = css({
  flex: "none",
  whiteSpace: "nowrap",
  fontSize: "caption",
  color: "text.muted",
});

const actionClass = css({ flex: "[1 0 auto]", display: "flex", justifyContent: "flex-end" });

const bodyClass = css({
  flex: "[0 1 auto]",
  // Some lines, however little room there is.
  minHeight: "[72px]",
  overflow: "auto",
  paddingBlock: "3",
  paddingInline: "8",
});

/**
 * Shows the first of the lines meant, and of the others what fits, in `body`: again when it gets
 * another height, from what is beside it, but not once the reader scrolls it.
 */
const useLinesInSight = (body: RefObject<HTMLElement | null>, isThere: boolean): void => {
  useLayoutEffect(() => {
    const own = body.current;
    if (!isThere || !own || typeof ResizeObserver === "undefined") return undefined;
    const show = (): void => {
      const rows = own.querySelectorAll<HTMLElement>("[data-excerpt-anchor]");
      for (const row of [[...rows].at(-1), rows[0]]) if (row) showInList(own, row, false);
    };
    show();
    const observer = new ResizeObserver(show);
    observer.observe(own);
    const stop = (): void => observer.disconnect();
    const stopWatching = onReaderScroll(own, stop);
    return () => {
      stop();
      stopWatching();
    };
  }, [body, isThere]);
};

const NOTES = {
  unchanged: "not changed in this PR",
  notShown: "not shown while whitespace is hidden",
  hidden: "hidden by your filter",
};

const linesOf = ({ from, to }: WalkPlace): string =>
  from === to ? `line ${String(from)}` : `lines ${String(from)} to ${String(to)}`;

/** The lines of one place, with some around them. */
export const WalkPeek = ({
  end: { name, at, isOutside = false },
  view,
  isCurrent,
  stop,
  isOne = true,
}: {
  end: WalkEnd;
  view: WalkView;
  /** Whether `view` is of the versions there are now; else nothing here can go to its lines. */
  isCurrent: boolean;
  stop: string;
  isOne?: boolean;
}): ReactNode => {
  const filter = useUi((state) => state.filter);
  const ws = useUi(modeOf);
  const note = useMemo(
    () =>
      isCurrent ? noteOf({ ...view, ws, isShown: compilePathFilter(filter).test }, at, stop) : null,
    [isCurrent, view, ws, at, stop, filter],
  );
  const body = useRef<HTMLDivElement>(null);
  return (
    <section
      data-walk-peek=""
      aria-label={[name, at.path].filter(Boolean).join(": ")}
      className={peekRecipe({ isOne })}
    >
      <header className={headClass}>
        {name !== null && (
          <span className={nameClass}>
            <Text weight="semibold">{name}</Text>
          </span>
        )}
        <span className={pathClass} title={at.path}>
          <bdi>{at.path}</bdi>
        </span>
        <span className={whichClass}>
          {linesOf(at)}
          {at.side === "before" && ", before the change"}
        </span>
        {note !== null && <Badge>{NOTES[note]}</Badge>}
        {isCurrent && (
          <span className={actionClass}>
            <Button size="sm" onClick={() => showLines(view.walk, stop, at)}>
              Open the file
            </Button>
          </span>
        )}
      </header>
      <div ref={body} className={bodyClass}>
        {isOutside && (
          <Text as="p" tone="muted">
            What the picture shows here is outside the repository. These lines use it.
          </Text>
        )}
        <Lines view={view} at={at} isCurrent={isCurrent} body={body} />
      </div>
    </section>
  );
};

const Lines = ({
  view,
  at,
  isCurrent,
  body,
}: {
  view: WalkView;
  at: WalkPlace;
  isCurrent: boolean;
  /** What they scroll in. */
  body: RefObject<HTMLElement | null>;
}): ReactNode => {
  const { path, side } = at;
  const isChanged = useMemo(() => changedLines(view, at), [view, at]);
  const rev = side === "before" ? view.walk.revs.left : view.walk.revs.right;
  const from = Math.max(1, at.from - AROUND);
  const last = Math.min(at.to, at.from + MOST - 1);
  const read = useLinesAt(
    { rev, path, from, to: last + AROUND },
    { isInChange: isChanged !== null, isCurrent },
  );
  useLinesInSight(body, read.data !== undefined);
  const repo = useSessionRepo(useUi((state) => state.pr));
  const source = useMemo(() => ({ blob: "", rev, path }), [rev, path]);
  const inRepo = useMemo(() => (repo === undefined ? null : { repoPath: repo }), [repo]);
  const highlighted = useBlobHighlight(source, inRepo);
  const excerpt = useMemo(() => {
    const lines = (read.data?.lines ?? []).map((text, index): DiffLine => {
      const line = from + index;
      const isBefore = side === "before";
      return {
        type: isChanged?.(line) ? (isBefore ? "del" : "add") : "context",
        oldNumber: isBefore ? line : null,
        newNumber: isBefore ? null : line,
        text,
      };
    });
    return { lines, anchorStart: at.from - from, anchorEnd: last - from };
  }, [read.data, from, last, at, side, isChanged]);
  const htmls = useMemo(
    () =>
      excerpt.lines.map(({ oldNumber, newNumber, text }) =>
        sanitizeHtml(lineHtml(highlighted, oldNumber ?? newNumber, text, path)),
      ),
    [excerpt, highlighted, path],
  );
  if (read.isError) {
    return (
      <p role="alert">
        These lines could not be read.{" "}
        <Button size="sm" onClick={() => void read.refetch()}>
          Try again
        </Button>
      </p>
    );
  }
  if (read.data === undefined) return <KrakenLoadingLine text="Loading…" />;
  if (excerpt.lines.length <= excerpt.anchorStart) {
    return <Text tone="muted">These lines are not in this version of the file.</Text>;
  }
  return (
    <>
      <ExcerptRows excerpt={excerpt} htmls={htmls} />
      {last < at.to && (
        <Text as="p" tone="muted">
          Only the first {MOST} lines are here. Open the file to see all of them.
        </Text>
      )}
    </>
  );
};
