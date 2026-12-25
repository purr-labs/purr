// A Markdown artifact's body, through the comments' renderer (spec §5.5). A long body has only a
// prefix parsed and rendered until the reader asks for all of it (§5.4, S7): parse, sanitise and
// DOM cost stay bounded, and "Show all" is never automatic. A body holding one Before/After image
// pair offers a Compare beside the Markdown as written (§5.11). A search result going to a match
// in it is the reader asking: it shows the Markdown, and all of it when the match is past the prefix.

import {
  memo,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
  type RefObject,
} from "react";
import { createPortal } from "react-dom";
import { css } from "styled-system/css";

import { Button, Segmented, type SegmentedOption } from "@/ui";
import { artifactFind, spanInSource } from "../../lib/artifactFind.ts";
import { markdownPrefix } from "../../lib/artifacts.ts";
import { markdownPlace } from "../../lib/markdownPlace.ts";
import { formatBytes } from "../../lib/storageFormat.ts";
import { useCommentRepo } from "../../queries.ts";
import { useWebUrl } from "../../queries/auth.ts";
import { useMentionHovercards } from "../Hovercard.tsx";
import { ImageCompareView } from "../ImageDiffView.tsx";
import { RenderedMarkdown, type CompareLayout } from "../RenderedMarkdown.tsx";
import { cardToolbarClass, cardToolbarRowClass } from "./artifactCardStyles.ts";
import { ArtifactMatches, useArtifactFindHost, useAwaitedPlace } from "./useArtifactFind.tsx";

const actionsClass = css({
  display: "flex",
  flexWrap: "wrap",
  alignItems: "center",
  gap: "2",
  paddingTop: "3",
});

/**
 * The rendered prose wraps a long unbroken token (a 40-character sha in a sentence) rather than
 * pushing the card past the panel's edge; inherited, so every paragraph and list gets it. A code
 * block keeps `white-space: pre`, so it never wraps and keeps its own scroll. A table keeps its
 * own scroll too (prose.css): `anywhere` would shrink its columns' minimum to one character and
 * break every cell's words apart, so its cells wrap as they always did.
 */
const proseClass = css({ overflowWrap: "anywhere", "& table": { overflowWrap: "normal" } });

type MarkdownView = "markdown" | "compare";

const viewOptions = (reason?: string): ReadonlyArray<SegmentedOption<MarkdownView>> => [
  { value: "markdown", label: "Markdown" },
  // Disabled but focusable (aria-disabled), so a keyboard user reaches it and hears why.
  {
    value: "compare",
    label: "Compare",
    disabled: reason !== undefined,
    focusableWhenDisabled: true,
    tooltip: reason,
  },
];
const VIEW_OPTIONS_READY = viewOptions();
const VIEW_OPTIONS_WAITING = viewOptions("Compare needs both images");
const VIEW_OPTIONS_FAILED = viewOptions("Images couldn't be loaded");

/**
 * The Markdown view and, when the render holds a pair, its Compare and the switch between
 * them. Rendered by `RenderedMarkdown`'s `withCompare` render prop: the pair is known only
 * there, so the switch's state lives here too, and resets with the Markdown's own mount (per
 * artifact and version).
 */
function MarkdownViews({
  block,
  compare,
  retryImage,
  found,
  settled,
  toolbarSlot,
  scrollerRef,
  blockRef,
  awaited,
  footer,
}: {
  block: ReactNode;
  compare: Parameters<CompareLayout>[1];
  retryImage: (src: string) => boolean;
  found: boolean;
  settled: boolean;
  toolbarSlot: HTMLElement | null;
  scrollerRef: RefObject<HTMLElement | null>;
  /** What holds the Markdown: the text find searches. */
  blockRef: RefObject<HTMLDivElement | null>;
  /** A search result is about to go to a match in the Markdown. */
  awaited: boolean;
  /** What follows the Markdown (its Show all), hidden in Compare. */
  footer: ReactNode;
}): ReactNode {
  // Markdown by default, the document as written (§5.11).
  const [view, setView] = useState<MarkdownView>("markdown");
  // Compare, once shown, stays mounted (hidden) while the pair lasts: its images are never asked
  // for again (minted assets are `no-store`, so a remount would reload them from scratch), so its
  // height, and the scroll offset put back over it, holds.
  const [compareKept, setCompareKept] = useState(false);
  // No pair, no Compare: the view is the Markdown while the pair is gone, and the choice is
  // dropped (adjusting state while rendering), so a pair that comes back never reopens Compare
  // unasked.
  if (compare === undefined && view === "compare") setView("markdown");
  if (awaited && view === "compare") setView("markdown");
  if (compare === undefined && compareKept) setCompareKept(false);
  const shown: MarkdownView = compare === undefined ? "markdown" : view;
  // Each view's scroll position, saved as the switch leaves it and put back (before paint) when
  // it shows again (§3.1). Compare's first showing starts where the switch left the reader.
  const tops = useRef<Record<MarkdownView, number | null>>({ markdown: null, compare: null });
  const choose = (next: MarkdownView): void => {
    if (next === shown) return;
    tops.current[shown] = scrollerRef.current?.scrollTop ?? null;
    if (next === "compare") {
      setCompareKept(true);
      // The find bar is for the Markdown's text.
      artifactFind.leave();
    }
    setView(next);
  };
  useLayoutEffect(() => {
    const top = tops.current[shown];
    if (top === null) return;
    tops.current[shown] = null;
    if (scrollerRef.current) scrollerRef.current.scrollTop = top;
  }, [shown, scrollerRef]);
  const comparing = shown === "compare" ? compare : undefined;
  // Compare shows the two sources the Markdown render gave the pair (minted, direct), so nothing
  // is loaded that the Markdown view doesn't load; a failed image re-mints through its
  // `retryImage`. The block stays mounted (hidden) in Compare, in one place in the tree whether
  // or not a pair is found, so its DOM and listeners are never rebuilt by the switch.
  //
  // The switch's toolbar row is portalled (`createPortal`) into the reader card's slot above the
  // body, so the row is in place from the parse's first pass, in the same render that finds the
  // pair, and nothing moves when the images resolve. Why a portal: the pair is known only inside
  // this render (`withCompare`); lifting the row to the reader would need an effect reporting the
  // pair up (React: "You Might Not Need an Effect") and a row a frame late, a shift of the whole
  // body; and here its state resets with the Markdown's own mount, for free.
  return (
    <>
      {found &&
        toolbarSlot !== null &&
        createPortal(
          <div className={cardToolbarClass} data-artifact-toolbar="">
            <div className={cardToolbarRowClass}>
              <Segmented
                aria-label="Markdown view"
                value={shown}
                onValueChange={choose}
                options={
                  compare
                    ? VIEW_OPTIONS_READY
                    : settled
                      ? VIEW_OPTIONS_FAILED
                      : VIEW_OPTIONS_WAITING
                }
              />
            </div>
          </div>,
          toolbarSlot,
        )}
      {compare !== undefined && (comparing !== undefined || compareKept) && (
        <div hidden={comparing === undefined}>
          <ImageCompareView
            aria-label="Before and after images"
            before={{
              kind: "image",
              src: compare.before.src,
              alt: compare.before.alt || "Before",
              label: "Before",
            }}
            after={{
              kind: "image",
              src: compare.after.src,
              alt: compare.after.alt || "After",
              label: "After",
            }}
            onImageError={retryImage}
            hidden={comparing === undefined}
          />
        </div>
      )}
      <div ref={blockRef} hidden={comparing !== undefined}>
        {block}
      </div>
      <ArtifactMatches root={blockRef} />
      {comparing === undefined && footer}
    </>
  );
}

/**
 * `body` rendered as a comment is, bounded to `markdownPrefix` until "Show all". The reader keys
 * it by version, so a new version starts bounded again. `size` is the version's size in bytes,
 * null when it isn't known.
 */
export const ArtifactMarkdown = memo(function ArtifactMarkdown({
  body,
  fingerprint,
  size,
  incarnation,
  toolbarSlot,
  scrollerRef,
}: {
  body: string;
  /** The version's. */
  fingerprint: string;
  size: number | null;
  /** The binding incarnation `body` was read under (`ContentIncarnation`). */
  incarnation: string | null;
  /**
   * Where the Markdown / Compare switch's toolbar row goes: the reader card's slot above the
   * body, there before any content, filled in the render that finds the pair.
   */
  toolbarSlot: HTMLElement | null;
  /** The reader's scroller: each view keeps its own place across the switch (§3.1). */
  scrollerRef: RefObject<HTMLElement | null>;
}): ReactNode {
  const [showAll, setShowAll] = useState(false);
  const { prefix, truncated } = useMemo(() => markdownPrefix(body), [body]);
  const awaited = useAwaitedPlace(fingerprint);
  if (awaited !== null && truncated && !showAll) {
    if (!prefix.startsWith(body.slice(0, spanInSource(body, awaited).end))) setShowAll(true);
  }
  const text = showAll ? body : prefix;
  const blockRef = useRef<HTMLDivElement>(null);
  const repo = useCommentRepo();
  const webUrl = useWebUrl();
  useArtifactFindHost({
    rootRef: blockRef,
    scrollerRef,
    fingerprint,
    locate: (place, root, blocks) =>
      markdownPlace(text, spanInSource(text, place).start, root, blocks, {
        repo,
        webUrl,
        labelVideoLinks: true,
      }),
  });
  const { containerRef, hovercard } = useMentionHovercards();
  const layout: CompareLayout = (block, compare, retryImage, found, settled) => (
    <MarkdownViews
      block={block}
      compare={compare}
      retryImage={retryImage}
      found={found}
      settled={settled}
      toolbarSlot={toolbarSlot}
      scrollerRef={scrollerRef}
      blockRef={blockRef}
      awaited={awaited !== null}
      footer={
        truncated &&
        !showAll && (
          <div className={actionsClass}>
            <Button size="sm" onClick={() => setShowAll(true)}>
              {size === null ? "Show all" : `Show all (${formatBytes(size)})`}
            </Button>
          </div>
        )
      }
    />
  );
  // No `onToggleTask`: an artifact's task list is read-only in purr (spec §3), so its checkboxes
  // stay disabled. GitHub's viewer saves a tick as a new artifact version; purr does not.
  return (
    <div className={proseClass} data-artifact-prose="">
      <RenderedMarkdown
        text={text}
        incarnation={incarnation}
        // An artifact as GitHub stores it.
        source="published"
        containerRef={containerRef}
        className="comment-body"
        labelVideoLinks
        sourceBlocks
        withCompare={layout}
      />
      {hovercard}
    </div>
  );
});
