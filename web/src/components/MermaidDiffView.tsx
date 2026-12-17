import { memo, useContext, useMemo, useRef, useState, type ReactNode } from "react";
import type { DiffFile, DiffResponse } from "@purr/api-types";
import { GitCompareArrows, Link2 } from "lucide-react";
import { css, cva } from "styled-system/css";
import { Badge, Button, Notice, Segmented, Toggle } from "@/ui";
import { formatBytes } from "../lib/storageFormat.ts";
import { DiffSurfaceContext } from "../lib/diffSurface.ts";
import { PLACEHOLDER_ATTRIBUTE, usePlaceBlock } from "../lib/placeKeeper.ts";
import {
  useMermaidSemanticDiff,
  type MermaidSemanticDiffState,
} from "../lib/useMermaidSemanticDiff.ts";
import { createPanZoomSyncGroup } from "../lib/usePanZoom.ts";
import { useBlob } from "../queries/blob.ts";
import { useUi, type RenderedDiffViewMode } from "../store.ts";
import { RENDERED_VIEW_OPTIONS } from "./ImageDiffView.tsx";
import { MermaidDiagram } from "./MermaidDiagram.tsx";
import { Spinner } from "./Spinner.tsx";

const mermaidDiffClass = css({
  display: "flex",
  flexDirection: "column",
  gap: "4",
  padding: "5",
  background: "bg.raised",
  borderWidth: "1px",
  borderStyle: "solid",
  borderColor: "border.muted",
  borderRadius: "md",
  // oxlint-disable-next-line @pandacss/no-margin-properties -- matches ImageDiffView outer vertical spacing
  marginBlock: "4",
});

const toolbarClass = css({
  display: "flex",
  alignItems: "center",
  justifyContent: "space-between",
  flexWrap: "wrap",
  gap: "3",
});

const toolbarMetaClass = css({
  display: "flex",
  alignItems: "center",
  gap: "2",
});

const canvas2UpClass = css({
  display: "flex",
  gap: "5",
  flexWrap: "wrap",
});

const paneClass = css({
  flex: "[1]",
  minWidth: "[280px]",
  display: "flex",
  flexDirection: "column",
  gap: "2",
});

const paneHeaderClass = css({
  display: "flex",
  alignItems: "center",
  justifyContent: "space-between",
  fontSize: "caption",
  fontWeight: "semibold",
  color: "text.muted",
});

const statusBadgeRecipe = cva({
  base: {
    fontSize: "small",
  },
  variants: {
    tone: {
      added: { color: "green" },
      removed: { color: "red" },
    },
  },
});

const loadingBoxClass = css({
  display: "flex",
  alignItems: "center",
  justifyContent: "center",
  gap: "2",
  padding: "6",
  minHeight: "[220px]",
  fontSize: "caption",
  color: "text.muted",
});

const toolbarActionsClass = css({
  display: "flex",
  alignItems: "center",
  gap: "2",
});

/** Shared semantic diff highlight toggle used in standalone and Markdown 2-up diffs. */
export const MermaidHighlightDiffToggle = ({
  diff,
}: {
  diff: MermaidSemanticDiffState;
}): ReactNode => {
  if (!diff.annotation?.hasChanges) return null;
  return (
    <Toggle
      size="sm"
      pressed={diff.highlightDiff}
      onPressedChange={diff.setHighlightDiff}
      aria-label="Highlight added, removed, and modified diagram nodes"
    >
      <GitCompareArrows size={12} aria-hidden="true" />
      <span>Highlight diff{diff.summaryText}</span>
    </Toggle>
  );
};

export interface MermaidDiffViewProps {
  file: DiffFile;
  revs: DiffResponse["revs"];
  mermaidMode?: RenderedDiffViewMode;
  onMermaidModeChange?: (mode: RenderedDiffViewMode) => void;
  /** Called when the user clicks a rendered node to jump to its defining source line. */
  onSelectSourceLine?: (side: "LEFT" | "RIGHT", line: number) => void;
}

export const MermaidDiffView = memo(function MermaidDiffView({
  file,
  revs,
  mermaidMode = "rendered",
  onMermaidModeChange,
  onSelectSourceLine,
}: MermaidDiffViewProps): ReactNode {
  const surface = useContext(DiffSurfaceContext);
  const pr = useUi((state) => state.pr);
  const repoPath = surface.kind === "commit" ? surface.repoPath : (pr?.repoPath ?? "");

  const isUnchangedRename = file.status === "renamed" && file.hunks.length === 0;
  const hasBefore = file.status !== "added" && !isUnchangedRename && Boolean(file.oldPath);
  const hasAfter = file.status !== "removed" && Boolean(file.path);

  const beforeBlob = useBlob(repoPath, hasBefore ? file.oldPath : null, revs.left, hasBefore);
  const afterBlob = useBlob(repoPath, hasAfter ? file.path : null, revs.right, hasAfter);

  const isLoading =
    (hasBefore && beforeBlob.data === undefined && !beforeBlob.isError) ||
    (hasAfter && afterBlob.data === undefined && !afterBlob.isError);

  const rootRef = useRef<HTMLDivElement | null>(null);
  usePlaceBlock(rootRef, {
    kind: "placeholder-capable",
    enabled: true,
  });

  const beforeText = useMemo(
    () =>
      hasBefore && beforeBlob.data && !beforeBlob.data.tooLarge
        ? beforeBlob.data.lines.join("\n")
        : null,
    [hasBefore, beforeBlob.data],
  );
  const afterText = useMemo(
    () =>
      hasAfter && afterBlob.data && !afterBlob.data.tooLarge
        ? afterBlob.data.lines.join("\n")
        : null,
    [hasAfter, afterBlob.data],
  );

  const displayPath = file.path ?? file.oldPath ?? file.displayPath ?? undefined;
  const fetchError =
    (hasBefore && beforeBlob.isError ? beforeBlob.error : null) ??
    (hasAfter && afterBlob.isError ? afterBlob.error : null);

  // Past the server's size limit a side has no text to draw: say so instead.
  const tooLargeBlob =
    (hasBefore && beforeBlob.data?.tooLarge ? beforeBlob.data : null) ??
    (hasAfter && afterBlob.data?.tooLarge ? afterBlob.data : null);
  const blocked = fetchError !== null || tooLargeBlob !== null;
  const is2Up = !isLoading && !blocked && beforeText !== null && afterText !== null;
  const [syncZoom, setSyncZoom] = useState(true);
  const syncGroup = useMemo(() => createPanZoomSyncGroup(), []);
  const semanticDiff = useMermaidSemanticDiff(beforeText, afterText);

  return (
    <div ref={rootRef} data-mermaid-diff="" className={mermaidDiffClass}>
      {isLoading && <span hidden {...{ [PLACEHOLDER_ATTRIBUTE]: "" }} />}
      <div className={toolbarClass}>
        <div className={toolbarMetaClass}>
          {onMermaidModeChange && (
            <Segmented<RenderedDiffViewMode>
              value={mermaidMode}
              onValueChange={onMermaidModeChange}
              options={RENDERED_VIEW_OPTIONS}
              size="mini"
              aria-label="Mermaid diff view"
            />
          )}
          {file.status === "added" && (
            <Badge tone="success" size="sm">
              Added
            </Badge>
          )}
          {file.status === "removed" && (
            <Badge tone="danger" size="sm">
              Removed
            </Badge>
          )}
          {isUnchangedRename && (
            <Badge tone="neutral" size="sm">
              Renamed without changes
            </Badge>
          )}
        </div>
        {is2Up && (
          <div className={toolbarActionsClass}>
            <MermaidHighlightDiffToggle diff={semanticDiff} />
            <Toggle
              size="sm"
              pressed={syncZoom}
              onPressedChange={setSyncZoom}
              aria-label="Sync zoom and pan between Before and After"
            >
              <Link2 size={12} aria-hidden="true" />
              <span>Sync view</span>
            </Toggle>
          </div>
        )}
      </div>

      {isLoading && (
        <div className={loadingBoxClass}>
          <Spinner size="sm" />
          <span>Loading Mermaid diagram…</span>
        </div>
      )}

      {!isLoading && fetchError && (
        <Notice>
          <span>Failed to load Mermaid file: {fetchError.message}</span>{" "}
          <Button
            variant="ghost"
            size="sm"
            onClick={() => {
              if (hasBefore && beforeBlob.isError) void beforeBlob.refetch();
              if (hasAfter && afterBlob.isError) void afterBlob.refetch();
            }}
          >
            Retry
          </Button>
        </Notice>
      )}

      {!isLoading && !fetchError && tooLargeBlob && (
        <Notice>Too large to render here ({formatBytes(tooLargeBlob.size)})</Notice>
      )}

      {is2Up && (
        <div className={canvas2UpClass} data-mermaid-diff-2up="">
          <div className={paneClass} data-mermaid-diff-side="before">
            <div className={paneHeaderClass}>
              <span>Before</span>
              <span className={statusBadgeRecipe({ tone: "removed" })}>Removed</span>
            </div>
            <MermaidDiagram
              source={beforeText}
              renderSource={
                semanticDiff.showSemanticDiff ? semanticDiff.annotation?.beforeAnnotated : undefined
              }
              title={`${file.oldPath ?? displayPath} (Before)`}
              spacing="flush"
              showSourceToggle={false}
              syncGroup={syncZoom ? syncGroup : null}
              onSelectSourceLine={
                onSelectSourceLine ? (line) => onSelectSourceLine("LEFT", line) : undefined
              }
            />
          </div>
          <div className={paneClass} data-mermaid-diff-side="after">
            <div className={paneHeaderClass}>
              <span>After</span>
              <span className={statusBadgeRecipe({ tone: "added" })}>Added</span>
            </div>
            <MermaidDiagram
              source={afterText}
              renderSource={
                semanticDiff.showSemanticDiff ? semanticDiff.annotation?.afterAnnotated : undefined
              }
              title={`${file.path ?? displayPath} (After)`}
              spacing="flush"
              showSourceToggle={false}
              syncGroup={syncZoom ? syncGroup : null}
              onSelectSourceLine={
                onSelectSourceLine ? (line) => onSelectSourceLine("RIGHT", line) : undefined
              }
            />
          </div>
        </div>
      )}

      {!isLoading && !blocked && beforeText === null && afterText !== null && (
        <div data-mermaid-diff-side="after">
          <MermaidDiagram
            source={afterText}
            title={displayPath}
            spacing="flush"
            showSourceToggle={false}
            onSelectSourceLine={
              onSelectSourceLine ? (line) => onSelectSourceLine("RIGHT", line) : undefined
            }
          />
        </div>
      )}

      {!isLoading && !blocked && beforeText !== null && afterText === null && (
        <div data-mermaid-diff-side="before">
          <MermaidDiagram
            source={beforeText}
            title={displayPath}
            spacing="flush"
            showSourceToggle={false}
            onSelectSourceLine={
              onSelectSourceLine ? (line) => onSelectSourceLine("LEFT", line) : undefined
            }
          />
        </div>
      )}
    </div>
  );
});
