// A Markdown artifact's body, through the comments' renderer (spec §5.5). A long body has only a
// prefix parsed and rendered until the reader asks for all of it (§5.4, S7): parse, sanitise and
// DOM cost stay bounded, and "Show all" is never automatic. A body holding one Before/After image
// pair offers a Compare beside the Markdown as written (§5.11).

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
import { markdownPrefix } from "../../lib/artifacts.ts";
import { formatBytes } from "../../lib/storageFormat.ts";
import { useMentionHovercards } from "../Hovercard.tsx";
import { ImageCompareView } from "../ImageDiffView.tsx";
import { RenderedMarkdown, type CompareLayout } from "../RenderedMarkdown.tsx";

const actionsClass = css({
  display: "flex",
  flexWrap: "wrap",
  alignItems: "center",
  gap: "2",
  paddingTop: "3",
});

type MarkdownView = "markdown" | "compare";

const viewOptions = (ready: boolean): ReadonlyArray<SegmentedOption<MarkdownView>> => [
  { value: "markdown", label: "Markdown" },
  {
    value: "compare",
    label: "Compare",
    disabled: !ready,
    tooltip: ready ? undefined : "Compare needs both images",
  },
];
const VIEW_OPTIONS_READY = viewOptions(true);
const VIEW_OPTIONS_WAITING = viewOptions(false);

/**
 * `body` rendered as a comment is, bounded to `markdownPrefix` until "Show all". The reader keys
 * it by version, so a new version starts bounded again. `size` is the version's size in bytes.
 */
export const ArtifactMarkdown = memo(function ArtifactMarkdown({
  body,
  size,
  incarnation,
  switchSlot,
  scrollerRef,
}: {
  body: string;
  size: number;
  /** The binding incarnation `body` was read under (`ContentIncarnation`). */
  incarnation: string | null;
  /**
   * Where the Markdown / Compare switch goes: a slot in the reader's actions row, which is there
   * before any content, so the switch adds width there and never a row above the content.
   */
  switchSlot: HTMLElement | null;
  /** The reader's scroller: each view keeps its own place across the switch (§3.1). */
  scrollerRef: RefObject<HTMLElement | null>;
}): ReactNode {
  const [showAll, setShowAll] = useState(false);
  const { prefix, truncated } = useMemo(() => markdownPrefix(body), [body]);
  const { containerRef, hovercard } = useMentionHovercards();
  // Markdown by default, the document as written (§5.11). Per open reader: the reader is keyed
  // by artifact and this by version, so it resets with either.
  const [view, setView] = useState<MarkdownView>("markdown");
  // The Markdown's scroll position when Compare was chosen, put back (before paint) when the
  // Markdown is chosen again. Compare starts where the switch left the reader.
  const markdownTop = useRef<number | null>(null);
  const choose = (next: MarkdownView): void => {
    if (next === view) return;
    if (next === "compare") markdownTop.current = scrollerRef.current?.scrollTop ?? null;
    setView(next);
  };
  useLayoutEffect(() => {
    const top = markdownTop.current;
    if (view !== "markdown" || top === null) return;
    markdownTop.current = null;
    if (scrollerRef.current) scrollerRef.current.scrollTop = top;
  }, [view, scrollerRef]);
  // Compare shows the two sources the Markdown render gave the pair (minted, direct), so nothing
  // is loaded that the Markdown view doesn't load; a failed image re-mints through its
  // `retryImage`. The block stays mounted (hidden) in Compare, in one place in the tree whether
  // or not a pair is found, so its DOM and listeners are never rebuilt by the switch.
  //
  // The switch is portalled into the reader's actions row (React's `createPortal`): it belongs
  // to this render (the pair and its view are this Markdown's), but sits in a row that is laid
  // out before the content. It appears as soon as the parse finds the pair, with Compare
  // disabled until both images have their sources, so nothing is inserted when they arrive.
  const layout: CompareLayout = (block, compare, retryImage, found) => {
    const comparing = compare !== undefined && view === "compare";
    return (
      <>
        {found &&
          switchSlot !== null &&
          createPortal(
            <Segmented
              aria-label="Markdown view"
              size="mini"
              value={comparing ? "compare" : "markdown"}
              onValueChange={choose}
              options={compare ? VIEW_OPTIONS_READY : VIEW_OPTIONS_WAITING}
            />,
            switchSlot,
          )}
        {comparing && (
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
          />
        )}
        <div hidden={comparing}>{block}</div>
        {truncated && !showAll && !comparing && (
          <div className={actionsClass}>
            <Button size="sm" onClick={() => setShowAll(true)}>
              Show all ({formatBytes(size)})
            </Button>
          </div>
        )}
      </>
    );
  };
  // No `onToggleTask`: an artifact's task list is read-only in purr (spec §3), so its checkboxes
  // stay disabled. GitHub's viewer saves a tick as a new artifact version; purr does not.
  return (
    <>
      <RenderedMarkdown
        text={showAll ? body : prefix}
        incarnation={incarnation}
        containerRef={containerRef}
        className="comment-body"
        labelVideoLinks
        withCompare={layout}
      />
      {hovercard}
    </>
  );
});
