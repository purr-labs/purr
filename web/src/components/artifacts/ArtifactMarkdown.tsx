// A Markdown artifact's body, through the comments' renderer (spec §5.5). A long body has only a
// prefix parsed and rendered until the reader asks for all of it (§5.4, S7): parse, sanitise and
// DOM cost stay bounded, and "Show all" is never automatic. A body holding one Before/After image
// pair offers a Compare beside the Markdown as written (§5.11).

import { memo, useMemo, useState, type ReactNode } from "react";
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

const toolbarClass = css({
  display: "flex",
  alignItems: "center",
  gap: "2",
  paddingBottom: "2",
});

type MarkdownView = "markdown" | "compare";

const VIEW_OPTIONS: ReadonlyArray<SegmentedOption<MarkdownView>> = [
  { value: "markdown", label: "Markdown" },
  { value: "compare", label: "Compare" },
];

/**
 * `body` rendered as a comment is, bounded to `markdownPrefix` until "Show all". The reader keys
 * it by version, so a new version starts bounded again. `size` is the version's size in bytes.
 */
export const ArtifactMarkdown = memo(function ArtifactMarkdown({
  body,
  size,
  incarnation,
}: {
  body: string;
  size: number;
  /** The binding incarnation `body` was read under (`ContentIncarnation`). */
  incarnation: string | null;
}): ReactNode {
  const [showAll, setShowAll] = useState(false);
  const { prefix, truncated } = useMemo(() => markdownPrefix(body), [body]);
  const { containerRef, hovercard } = useMentionHovercards();
  // Markdown by default, the document as written (§5.11). Per open reader: the reader is keyed
  // by artifact and this by version, so it resets with either.
  const [view, setView] = useState<MarkdownView>("markdown");
  // Compare shows the two sources the Markdown render gave the pair (minted, direct), so nothing
  // is loaded that the Markdown view doesn't load; a failed image re-mints through its
  // `retryImage`. The block stays mounted (hidden) in Compare, in one place in the tree whether
  // or not a pair is found, so its DOM and listeners are never rebuilt by the switch.
  const layout: CompareLayout = (block, compare, retryImage) => {
    const comparing = compare !== undefined && view === "compare";
    return (
      <>
        {compare && (
          <div className={toolbarClass}>
            <Segmented
              aria-label="Markdown view"
              size="mini"
              value={view}
              onValueChange={setView}
              options={VIEW_OPTIONS}
            />
          </div>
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
