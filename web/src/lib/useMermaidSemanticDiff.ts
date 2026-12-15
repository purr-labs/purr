import { useMemo, useState } from "react";
import type { DiffFile, Side } from "@purr/api-types";
import { jump } from "../reviewNavigation.ts";
import { useTheme } from "../theme.ts";
import { annotateMermaidDiff, type MermaidDiffAnnotation } from "./mermaidSourceMap.ts";

/**
 * Shared click-node navigation helper for both standalone `.mmd`/`.mermaid`
 * diffs (`DiffPane`) and inline Markdown Mermaid diffs (`MarkdownDiffView`).
 *
 * Widens context to full when the target line is outside the file's current
 * diff hunks (ensuring unchanged nodes and commit-view jumps always land).
 */
export const jumpToMermaidSourceLine = (
  file: Pick<DiffFile, "hunks">,
  path: string,
  side: Side,
  line: number,
): Promise<void> => {
  const inVisibleHunk = file.hunks.some((h) =>
    h.lines.some((l) => (side === "LEFT" ? l.oldNumber === line : l.newNumber === line)),
  );
  return jump(() => ({
    kind: "diff",
    path,
    target: { kind: "line", side, line },
    widenContext: !inVisibleHunk,
  }));
};

export interface MermaidSemanticDiffState {
  annotation: MermaidDiffAnnotation | null;
  highlightDiff: boolean;
  setHighlightDiff: (next: boolean) => void;
  showSemanticDiff: boolean;
  summaryText: string;
}

/**
 * Shared state hook for semantic node/edge diff highlighting across standalone
 * `MermaidDiffView` and inline `MarkdownDiffView` (Unified & Split).
 */
export const useMermaidSemanticDiff = (
  beforeSource: string | null,
  afterSource: string | null,
): MermaidSemanticDiffState => {
  const effective = useTheme((s) => s.effective);
  const [highlightDiff, setHighlightDiff] = useState(true);

  const annotation = useMemo(
    () =>
      beforeSource !== null && afterSource !== null
        ? annotateMermaidDiff(beforeSource, afterSource, effective)
        : null,
    [beforeSource, afterSource, effective],
  );

  const showSemanticDiff = Boolean(annotation?.hasChanges) && highlightDiff;

  const summaryText = useMemo(() => {
    if (!showSemanticDiff || !annotation) return "";
    const parts = [
      annotation.counts.added > 0 ? `+${annotation.counts.added}` : "",
      annotation.counts.modified > 0 ? `~${annotation.counts.modified}` : "",
      annotation.counts.removed > 0 ? `-${annotation.counts.removed}` : "",
    ].filter(Boolean);
    return parts.length > 0 ? ` (${parts.join(" ")})` : "";
  }, [showSemanticDiff, annotation]);

  return {
    annotation,
    highlightDiff,
    setHighlightDiff,
    showSemanticDiff,
    summaryText,
  };
};
