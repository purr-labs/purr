// The selected discussion result, read-only. Comment and artifact text is untrusted, and reading
// it here must ask nobody for anything: Markdown goes through the sanitizing renderer without its
// images, the rest is shown as plain text.
import {
  memo,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type MouseEvent,
  type ReactNode,
  type RefObject,
} from "react";
import { css } from "styled-system/css";
import { querySpecKey, splitLines, type SearchQuerySpec } from "@purr/search-query";

import { closedDetailsAround, displayedBlocks, type MatchRanges } from "../lib/conversationFind.ts";
import {
  queueBadges,
  type DiscussionBadge,
  type DiscussionRow,
  type DiscussionTarget,
} from "../lib/discussionSearch.ts";
import { footnoteHrefTarget } from "../lib/sanitizeHtml.ts";
import { matchTexts } from "../lib/textMatch.ts";
import { markdownBlock } from "../markdown.ts";
import {
  DiscussionBadges,
  DiscussionByline,
  GROUP_LABELS,
  MarkedExcerpt,
} from "./DiscussionResults.tsx";
import { MatchOverlay } from "./MatchOverlay.tsx";
import { centreIn, PreviewLine, PreviewPane, useShown } from "./SearchPreviewPane.tsx";

const headingClass = css({ display: "inline-flex", alignItems: "center", gap: "3" });

const locationClass = css({ fontFamily: "mono" });

const itemClass = css({
  paddingBlock: "3",
  "& + &": { borderTopWidth: "1px", borderTopStyle: "solid", borderTopColor: "hairline" },
});

const bylineClass = css({
  display: "flex",
  flexWrap: "wrap",
  alignItems: "center",
  gap: "3",
  paddingBlockEnd: "2",
  fontSize: "small",
  color: "text.muted",
});

const sourceRowClass = css({ paddingBlockEnd: "3" });

const sourceClass = css({
  paddingBlock: "2",
  paddingInline: "3",
  background: "bg.sunken",
  borderRadius: "control",
  fontFamily: "mono",
  fontSize: "caption",
  whiteSpace: "pre-wrap",
  overflowWrap: "anywhere",
});

const plainLineClass = css({
  minHeight: "[1lh]",
  whiteSpace: "pre-wrap",
  overflowWrap: "anywhere",
});

/** No image has an address, so none is asked for. */
const noAddress = (): null => null;

/** Markdown as safe, still HTML: no image, live task box or lookup, so no request of any kind. */
export const StaticMarkdown = memo(({ text }: { text: string }): ReactNode => {
  const docId = useId();
  const ref = useRef<HTMLDivElement | null>(null);
  const html = useMemo(
    () => ({ __html: markdownBlock(text, docId, undefined, noAddress).html }),
    [text, docId],
  );
  // On the sanitized nodes themselves: writing them out to parse again would need another sanitizing.
  useLayoutEffect(() => {
    const root = ref.current;
    if (!root) return;
    for (const image of root.querySelectorAll("img")) {
      const label = document.createElement("span");
      label.textContent = image.alt.trim() === "" ? "Image" : `Image: ${image.alt.trim()}`;
      (image.closest("picture") ?? image).replaceWith(label);
    }
    for (const left of root.querySelectorAll("picture, source")) left.remove();
    for (const box of root.querySelectorAll("input")) box.disabled = true;
  }, [html]);

  const onClick = (event: MouseEvent<HTMLDivElement>): void => {
    const anchor = event.target instanceof Element ? event.target.closest("a") : null;
    const id = footnoteHrefTarget(anchor?.getAttribute("href") ?? "");
    if (id === null) return;
    // Left alone it would set the page's hash, which names the open PR.
    event.preventDefault();
    const note = [...event.currentTarget.querySelectorAll("[id]")].find((node) => node.id === id);
    const scroller = event.currentTarget.closest("[data-preview-scroller]");
    if (note && scroller) centreIn(scroller, note);
  };
  return (
    <div ref={ref} className="comment-body" dangerouslySetInnerHTML={html} onClick={onClick} />
  );
});

/** A note's text: written plain, so shown plain, a line at a time. */
const PlainText = ({ text }: { text: string }): ReactNode =>
  splitLines(text).map((line, index) => (
    // oxlint-disable-next-line react/no-array-index-key -- a line's place is all that names it
    <div key={index} className={plainLineClass}>
      {line}
    </div>
  ));

/** Scrolls the block of code or table around `range`, if it is wider than its room, to show it. */
const revealSideways = (range: Range, root: Element): void => {
  let around = range.startContainer.parentElement;
  while (around && around !== root && around.scrollWidth <= around.clientWidth) {
    around = around.parentElement;
  }
  if (!around || around === root) return;
  const view = around.getBoundingClientRect();
  const box = range.getBoundingClientRect();
  if (box.left < view.left || box.right > view.right) {
    around.scrollLeft += box.left - view.left - view.width / 2;
  }
};

const NOT_DISPLAYED: MatchRanges = { all: [], current: null };

/** Where `query` matches in the text `root` displays, a line at a time as search does. */
const displayedMatches = async (
  root: Element,
  item: string,
  query: SearchQuerySpec,
  signal: AbortSignal,
): Promise<MatchRanges> => {
  const lines = displayedBlocks(root, item).flatMap((block) => {
    let at = 0;
    return block.text.split("\n").map((text) => {
      const line = { block, text, at };
      at += text.length + 1;
      return line;
    });
  });
  const { spans } = await matchTexts(
    query,
    lines.map(({ text }) => text),
    { signal },
  );
  signal.throwIfAborted();
  const all = lines.flatMap(({ block, at }, index) =>
    spans[index]!.map(({ start, end }) => block.range({ start: at + start, end: at + end })),
  );
  return { all, current: all[0] ?? null };
};

/**
 * The text that matched, its matches marked and the first brought into view. The marks are this
 * preview's own: the Conversation pane's find keeps its.
 */
const MatchedText = ({
  row,
  query,
  scrollRef,
  children,
}: {
  row: DiscussionRow;
  query: SearchQuerySpec;
  scrollRef: RefObject<HTMLDivElement | null>;
  children: ReactNode;
}): ReactNode => {
  const bodyRef = useRef<HTMLDivElement | null>(null);
  const sourceRef = useRef<HTMLDivElement | null>(null);
  const { id } = row;
  const wanted = JSON.stringify([querySpecKey(query), row.source.body]);
  const [found, setFound] = useState<{ wanted: string; ranges: MatchRanges } | null>(null);
  useEffect(() => {
    const root = bodyRef.current;
    if (!root) return undefined;
    const run = new AbortController();
    const show = (ranges: MatchRanges): void => {
      if (run.signal.aborted) return;
      const first = ranges.current?.startContainer;
      if (first) for (const details of closedDetailsAround(first, root)) details.open = true;
      setFound({ wanted, ranges });
    };
    displayedMatches(root, id, query, run.signal).then(show, () => show(NOT_DISPLAYED));
    return () => run.abort();
    // `wanted` holds all of `query`, and the text.
    // oxlint-disable-next-line react/exhaustive-deps
  }, [id, wanted]);

  const answer = found?.wanted === wanted ? found.ranges : null;
  useLayoutEffect(() => {
    if (answer === null || !scrollRef.current || !bodyRef.current) return;
    const target = answer.current ?? sourceRef.current;
    if (target) centreIn(scrollRef.current, target);
    if (answer.current) revealSideways(answer.current, bodyRef.current);
  }, [answer, scrollRef]);

  return (
    <>
      {answer?.current === null && (
        <div className={sourceRowClass}>
          <div ref={sourceRef} role="note" aria-label="Match in the source" className={sourceClass}>
            <MarkedExcerpt excerpt={row.excerpt} current />
          </div>
        </div>
      )}
      <div ref={bodyRef}>{children}</div>
      <MatchOverlay root={bodyRef} ranges={answer ?? NOT_DISPLAYED} />
    </>
  );
};

const ArtifactLines = ({
  target: { context, line },
  scrollRef,
}: {
  target: Extract<DiscussionTarget, { kind: "artifact" }>;
  scrollRef: RefObject<HTMLDivElement | null>;
}): ReactNode => {
  useLayoutEffect(() => {
    const scroller = scrollRef.current;
    const mark = scroller?.querySelector("[data-preview-match] mark");
    if (scroller && mark) centreIn(scroller, mark);
  }, [context, scrollRef]);
  return context.lines.map((text, index) => {
    const number = context.from + index;
    return (
      <PreviewLine key={number} line={number} match={number === line ? "context" : null}>
        {number === line ? (
          <MarkedExcerpt
            excerpt={{ text, start: context.match.start, end: context.match.end }}
            current
          />
        ) : (
          text
        )}
      </PreviewLine>
    );
  });
};

const ThreadComments = ({
  target: { thread, commentId },
  matched,
}: {
  target: Extract<DiscussionTarget, { kind: "thread" }>;
  /** Wraps the comment that matched. */
  matched: (body: ReactNode) => ReactNode;
}): ReactNode =>
  thread.comments.map((comment) => {
    const badges: DiscussionBadge[] = [
      ...(comment.pending ? (["pending"] as const) : []),
      ...queueBadges(comment),
    ];
    const body = <StaticMarkdown text={comment.body} />;
    return (
      <article key={comment.id} className={itemClass}>
        <div className={bylineClass}>
          <DiscussionByline
            author={comment.author ?? null}
            at={comment.createdAt}
            ownerLogin={comment.ownerLogin ?? null}
          />
          <DiscussionBadges badges={badges} />
        </div>
        {comment.id === commentId ? matched(body) : body}
      </article>
    );
  });

const PreviewContent = ({
  row,
  query,
  scrollRef,
}: {
  row: DiscussionRow;
  query: SearchQuerySpec;
  scrollRef: RefObject<HTMLDivElement | null>;
}): ReactNode => {
  const { source } = row;
  const { target } = source;
  const matched = (body: ReactNode): ReactNode => (
    <MatchedText row={row} query={query} scrollRef={scrollRef}>
      {body}
    </MatchedText>
  );
  if (target.kind === "artifact") return <ArtifactLines target={target} scrollRef={scrollRef} />;
  if (target.kind === "thread") return <ThreadComments target={target} matched={matched} />;
  return (
    <article className={itemClass}>
      <div className={bylineClass}>
        <DiscussionByline {...source} />
        <DiscussionBadges badges={source.badges} />
      </div>
      {matched(
        target.kind === "note" || target.kind === "unfinished-note" ? (
          <PlainText text={source.body} />
        ) : (
          <StaticMarkdown text={source.body} />
        ),
      )}
    </article>
  );
};

export const DiscussionPreview = ({
  row,
  query,
}: {
  row: DiscussionRow;
  query: SearchQuerySpec;
}): ReactNode => {
  const [paneRef, shown] = useShown();
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const { source } = row;
  const { kind } = source.target;
  return (
    <PreviewPane
      paneRef={paneRef}
      scrollRef={scrollRef}
      heading={
        <span className={headingClass}>
          {source.location === null ? (
            <span>{GROUP_LABELS[source.group]}</span>
          ) : (
            <span className={locationClass}>{source.location}</span>
          )}
          {kind === "thread" && (
            <DiscussionBadges
              badges={source.badges.filter((badge) => badge === "resolved" || badge === "outdated")}
            />
          )}
        </span>
      }
      label="Text"
      code={kind === "artifact"}
    >
      {/* Keyed, so that no mark or note of one result shows with the next. */}
      {shown && <PreviewContent key={row.id} row={row} query={query} scrollRef={scrollRef} />}
    </PreviewPane>
  );
};
