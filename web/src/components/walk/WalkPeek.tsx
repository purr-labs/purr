// Lines a picture leads to that are not on the page of any stop, or that belong beside others: to
// be read only, whatever the file is. What cannot be read says so.
import type { DiffLine, WalkPlace } from "@purr/api-types";
import { useMemo, type ReactNode } from "react";
import { css, cva } from "styled-system/css";

import { Badge, Button, Spacer, Text } from "@/ui";
import { compilePathFilter } from "../../lib/files.ts";
import { sanitizeHtml } from "../../lib/sanitizeHtml.ts";
import { lineHtml, useBlobHighlight } from "../../lib/useBlobHighlight.ts";
import type { WalkEnd } from "../../lib/walkState.ts";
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
    isOne: { true: { flex: "auto" }, false: { flex: "[0 1 auto]", minHeight: "[96px]" } },
  },
});

const headClass = css({
  flex: "none",
  display: "flex",
  alignItems: "center",
  gap: "4",
  paddingBlock: "3",
  paddingInline: "8",
  background: "bg.raised",
  borderBlockWidth: "1px",
  borderBlockStyle: "solid",
  borderBlockColor: "hairline",
});

const pathClass = css({
  minWidth: "[0]",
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

const bodyClass = css({
  minHeight: "[0]",
  overflow: "auto",
  paddingBlock: "3",
  paddingInline: "8",
});

const NOTES = { unchanged: "not changed in this PR", hidden: "hidden by your filter" };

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
  const note = useMemo(
    () => (isCurrent ? noteOf(view, at, compilePathFilter(filter).test) : null),
    [isCurrent, view, at, filter],
  );
  return (
    <section
      data-walk-peek=""
      aria-label={[name, at.path].filter(Boolean).join(": ")}
      className={peekRecipe({ isOne })}
    >
      <header className={headClass}>
        {name !== null && <Text weight="semibold">{name}</Text>}
        <span className={pathClass} title={at.path}>
          <bdi>{at.path}</bdi>
        </span>
        <span className={whichClass}>
          {linesOf(at)}
          {at.side === "before" && ", before the change"}
        </span>
        {note !== null && <Badge>{NOTES[note]}</Badge>}
        <Spacer />
        {isCurrent && (
          <Button size="sm" onClick={() => showLines(stop, at)}>
            Open the file
          </Button>
        )}
      </header>
      <div className={bodyClass}>
        {isOutside && (
          <Text as="p" tone="muted">
            What the picture shows here is outside the repository. These lines use it.
          </Text>
        )}
        <Lines view={view} at={at} />
      </div>
    </section>
  );
};

const Lines = ({ view, at }: { view: WalkView; at: WalkPlace }): ReactNode => {
  const { path, side } = at;
  const isChanged = useMemo(() => changedLines(view, at), [view, at]);
  const rev = side === "before" ? view.walk.revs.left : view.walk.revs.right;
  const from = Math.max(1, at.from - AROUND);
  const last = Math.min(at.to, at.from + MOST - 1);
  const read = useLinesAt({ rev, path, from, to: last + AROUND }, isChanged !== null);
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
