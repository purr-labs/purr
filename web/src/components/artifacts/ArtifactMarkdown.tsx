// A Markdown artifact's body, through the comments' renderer (spec §5.5). A long body has only a
// prefix parsed and rendered until the reader asks for all of it (§5.4, S7): parse, sanitise and
// DOM cost stay bounded, and "Show all" is never automatic.

import { memo, useMemo, useState, type ReactNode } from "react";
import { css } from "styled-system/css";

import { Button } from "@/ui";
import { markdownPrefix } from "../../lib/artifacts.ts";
import { formatBytes } from "../../lib/storageFormat.ts";
import { useMentionHovercards } from "../Hovercard.tsx";
import { RenderedMarkdown } from "../RenderedMarkdown.tsx";

const actionsClass = css({
  display: "flex",
  flexWrap: "wrap",
  alignItems: "center",
  gap: "2",
  paddingTop: "3",
});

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
      />
      {hovercard}
      {truncated && !showAll && (
        <div className={actionsClass}>
          <Button size="sm" onClick={() => setShowAll(true)}>
            Show all ({formatBytes(size)})
          </Button>
        </div>
      )}
    </>
  );
});
