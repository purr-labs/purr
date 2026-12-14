import { useContext, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { TriangleAlert } from "lucide-react";
import type { DiffFile, DiffResponse } from "@purr/api-types";
import { css, cva } from "styled-system/css";
import { Button, Segmented, type SegmentedOption } from "@/ui";
import { DiffSurfaceContext } from "../lib/diffSurface.ts";
import { PLACEHOLDER_ATTRIBUTE, usePlaceBlock } from "../lib/placeKeeper.ts";
import { scopeRevs, type SessionWithRanges } from "../lib/scope.ts";
import {
  openLightbox,
  setImageDiffMode,
  setImageZoom,
  useUi,
  type ImageDiffMode,
  type ImageZoomMode,
  type RenderedDiffViewMode,
} from "../store.ts";
import { Spinner } from "./Spinner.tsx";

import { isSvgFilename } from "../lib/diff.ts";
import { prReadScope } from "../lib/prRef.ts";
import { useNoAccount, usePrIncarnation } from "../queries/acting.ts";
import { changeRawUrl, repoRawUrl } from "../queries/raw.ts";

export type { ImageDiffMode, ImageZoomMode };

const warningIconClass = css({
  display: "inline-block",
  flex: "none",
  verticalAlign: "[-0.125em]",
  // oxlint-disable-next-line @pandacss/no-margin-properties, @pandacss/prefer-token -- .mark-icon trailing spacing before message
  marginInlineEnd: "[0.3em]",
});

const imageDiffClass = css({
  display: "flex",
  flexDirection: "column",
  gap: "4",
  padding: "5",
  background: "bg.raised",
  borderWidth: "1px",
  borderStyle: "solid",
  borderColor: "border.muted",
  borderRadius: "md",
  // oxlint-disable-next-line @pandacss/no-margin-properties -- preserves ImageDiffView.module.css outer vertical spacing
  marginBlock: "4",
});

const toolbarClass = css({
  display: "flex",
  alignItems: "center",
  justifyContent: "space-between",
  flexWrap: "wrap",
  gap: "4",
});

const toolbarModesClass = css({
  display: "flex",
  alignItems: "center",
  gap: "3",
  flexWrap: "wrap",
});

const sliderGroupClass = css({
  display: "flex",
  alignItems: "center",
  gap: "3",
  fontSize: "caption",
  color: "text.muted",
});

const sliderClass = css({
  cursor: "pointer",
  accentColor: "accent",
});

const canvas2UpClass = css({
  display: "flex",
  gap: "5",
  flexWrap: "wrap",
});

const paneClass = css({
  flex: "[1]",
  minWidth: "[260px]",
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

const dimsClass = css({
  fontSize: "small",
  color: "text.muted",
  fontFamily: "mono",
});

const checkerboardRecipe = cva({
  base: {
    position: "relative",
    display: "flex",
    alignItems: "center",
    justifyContent: "center",
    minHeight: "[180px]",
    maxHeight: "[520px]",
    overflow: "auto",
    padding: "4",
    backgroundColor: "bg.sunken",
    backgroundImage:
      "[linear-gradient(45deg, {colors.border.muted} 25%, transparent 25%), linear-gradient(-45deg, {colors.border.muted} 25%, transparent 25%), linear-gradient(45deg, transparent 75%, {colors.border.muted} 75%), linear-gradient(-45deg, transparent 75%, {colors.border.muted} 75%)]",
    backgroundSize: "[{spacing.6} {spacing.6}]",
    backgroundPosition:
      "[0 0, 0 {spacing.3}, {spacing.3} calc(-1 * {spacing.3}), calc(-1 * {spacing.3}) 0]",
    borderWidth: "1px",
    borderStyle: "solid",
    borderColor: "border.muted",
    borderRadius: "sm",
  },
  variants: {
    fit: {
      true: {
        height: "[380px]",
      },
      false: {},
    },
  },
  defaultVariants: {
    fit: false,
  },
});

const imageRecipe = cva({
  base: {
    maxWidth: "full",
    maxHeight: "[480px]",
    objectFit: "contain",
    display: "block",
    cursor: "zoom-in",
  },
  variants: {
    fit: {
      true: {
        width: "full",
        height: "full",
        maxWidth: "full",
        maxHeight: "full",
        objectFit: "contain",
        display: "block",
      },
      false: {},
    },
  },
  defaultVariants: {
    fit: false,
  },
});

const stackCanvasRecipe = cva({
  base: {
    position: "relative",
    display: "inline-flex",
    alignItems: "center",
    justifyContent: "center",
    overflow: "hidden",
  },
  variants: {
    fit: {
      true: {
        height: "full",
        maxHeight: "[348px]",
        width: "auto",
        maxWidth: "full",
      },
      false: {},
    },
  },
  defaultVariants: {
    fit: false,
  },
});

const overlayImageClass = css({
  position: "absolute",
  inset: "0",
  width: "full",
  height: "full",
  maxWidth: "full",
  maxHeight: "[480px]",
  objectFit: "contain",
  display: "block",
  pointerEvents: "none",
});

const swipeDividerClass = css({
  position: "absolute",
  top: "0",
  bottom: "0",
  width: "[2px]",
  backgroundColor: "accent",
  pointerEvents: "none",
  zIndex: "sticky",
  boxShadow: "[0 0 4px {colors.accent}]",
});

const absentMessageClass = css({
  display: "flex",
  alignItems: "center",
  justifyContent: "center",
  color: "text.muted",
  fontSize: "caption",
  fontStyle: "italic",
  minHeight: "[120px]",
});

const imageLoadingClass = css({
  display: "flex",
  flexDirection: "column",
  alignItems: "center",
  justifyContent: "center",
  gap: "3",
  minHeight: "[140px]",
  color: "text.muted",
  fontSize: "caption",
});

const imageErrorClass = css({
  display: "flex",
  flexDirection: "column",
  alignItems: "center",
  justifyContent: "center",
  gap: "3",
  minHeight: "[140px]",
  padding: "4",
  color: "text.muted",
  fontSize: "caption",
  textAlign: "center",
});

// Built once: shared by every load-failure message below.
const WARNING_ICON = <TriangleAlert size={14} className={warningIconClass} aria-hidden="true" />;
export const RENDERED_VIEW_OPTIONS: ReadonlyArray<SegmentedOption<RenderedDiffViewMode>> = [
  { value: "rendered", label: "Rendered" },
  { value: "raw", label: "Raw" },
];

const MODE_OPTIONS: ReadonlyArray<SegmentedOption<ImageDiffMode>> = [
  { value: "2-up", label: "2-Up" },
  { value: "swipe", label: "Swipe" },
  { value: "onion-skin", label: "Onion Skin" },
];

export const ZOOM_OPTIONS: ReadonlyArray<SegmentedOption<ImageZoomMode>> = [
  { value: "fit", label: "Fit" },
  { value: "1x", label: "1x" },
  { value: "2x", label: "2x" },
  { value: "4x", label: "4x" },
  { value: "8x", label: "8x" },
];

export interface ImageDiffViewProps {
  file: DiffFile;
  scope: string;
  /** With its loaded range views: a since scope's left side comes from one. */
  session?: SessionWithRanges;
  revs?: DiffResponse["revs"] | null;
  svgMode?: RenderedDiffViewMode;
  onSvgModeChange?: (mode: RenderedDiffViewMode) => void;
}

interface ImageDims {
  width: number;
  height: number;
}

const handleImageClick = (url: string | null, alt?: string): void => {
  if (url) openLightbox({ url, alt });
};

const getScale = (z: ImageZoomMode): number => {
  switch (z) {
    case "1x":
      return 1;
    case "2x":
      return 2;
    case "4x":
      return 4;
    case "8x":
      return 8;
    default:
      return 1;
  }
};

export const ImageDiffView = ({
  file,
  scope,
  session,
  revs: revsProp,
  svgMode,
  onSvgModeChange,
}: ImageDiffViewProps): ReactNode => {
  const surface = useContext(DiffSurfaceContext);
  const pr = useUi((state) => state.pr);
  const mode = useUi((state) => state.imageDiffMode);
  const zoom = useUi((state) => state.imageZoom);
  // The preview grows as its images load: a block of the pane's place keeper,
  // and a placeholder until an image has loaded (a marker below says so), so
  // that growth is corrected when the preview started above the reader, even
  // while part of it is on screen: a loading image is not read.
  const ref = useRef<HTMLDivElement>(null);
  usePlaceBlock(ref, { kind: "placeholder-capable" });
  const [swipePos, setSwipePos] = useState(50);
  const [opacity, setOpacity] = useState(50);
  const [beforeDims, setBeforeDims] = useState<ImageDims | null>(null);
  const [afterDims, setAfterDims] = useState<ImageDims | null>(null);
  const [beforeLoaded, setBeforeLoaded] = useState(false);
  const [afterLoaded, setAfterLoaded] = useState(false);
  const [beforeError, setBeforeError] = useState(false);
  const [afterError, setAfterError] = useState(false);

  const scale = getScale(zoom);

  const zoomStyle = (dims: ImageDims | null): CSSProperties => {
    if (zoom === "fit") return {};
    if (dims && dims.width > 0 && dims.height > 0) {
      return {
        width: `${dims.width * scale}px`,
        height: `${dims.height * scale}px`,
        maxWidth: "none",
        maxHeight: "none",
        objectFit: "contain",
      };
    }
    return scale !== 1 ? { transform: `scale(${scale})`, transformOrigin: "center" } : {};
  };

  const isSvg = isSvgFilename(file.path ?? file.oldPath ?? file.displayPath);
  const canToggleRaw = isSvg && (!file.binary || file.hunks.length > 0);

  const revs =
    surface.kind === "commit"
      ? revsProp
        ? { base: revsProp.left, head: revsProp.right }
        : null
      : session
        ? scopeRevs(session, scope)
        : null;
  // A since scope's left side is its baseline T (design 2026-09-24 §7), which
  // is unknown (null) until the scope's view loads: no before-image request
  // until then — the pane shows its loading state, never another revision.
  const baseRev = revs ? revs.base : "base";
  const headRev = revs?.head ?? "head";

  const hasBefore = file.status !== "added" && Boolean(file.oldPath);
  const hasAfter = file.status !== "removed" && Boolean(file.path);
  const canCompare = hasBefore && hasAfter;
  // A placeholder until an image is showing: then the preview is being read.
  const imagesLoading =
    !beforeLoaded && !afterLoaded && ((hasBefore && !beforeError) || (hasAfter && !afterError));

  // Image bytes are read under the binding the tab holds now; the server refuses a URL whose
  // binding has ended, so an image asked for after a rebind is never served as another identity.
  const scopePr = surface.kind === "commit" ? surface.scope : pr ? prReadScope(pr) : null;
  const incarnation = usePrIncarnation(scopePr?.kind === "pr" ? scopePr.pr : null);
  const noAccount = useNoAccount(pr);
  const imageUrl = (path: string, rev: string): string | null => {
    if (surface.kind === "commit") {
      if (surface.scope.kind === "pr" && incarnation === undefined) return null;
      return repoRawUrl(surface.scope, surface.repoPath, path, rev, incarnation ?? null);
    }
    return pr && incarnation !== undefined
      ? changeRawUrl(pr, noAccount, path, rev, incarnation)
      : null;
  };
  const beforeUrl =
    hasBefore && baseRev !== null && (surface.kind !== "commit" || baseRev !== "")
      ? imageUrl(file.oldPath!, baseRev)
      : null;
  const afterUrl = hasAfter && headRev !== "" ? imageUrl(file.path!, headRev) : null;

  const isFit = zoom === "fit";

  return (
    <div
      className={imageDiffClass}
      aria-label={`Image diff for ${file.displayPath ?? ""}`}
      ref={ref}
    >
      {imagesLoading && <span hidden {...{ [PLACEHOLDER_ATTRIBUTE]: "" }} />}
      <div className={toolbarClass}>
        <div className={toolbarModesClass}>
          {canToggleRaw && onSvgModeChange && (
            <Segmented<RenderedDiffViewMode>
              value={svgMode ?? "rendered"}
              onValueChange={onSvgModeChange}
              options={RENDERED_VIEW_OPTIONS}
              size="mini"
              aria-label="SVG diff view"
            />
          )}
          {canCompare ? (
            <Segmented<ImageDiffMode>
              value={mode}
              onValueChange={setImageDiffMode}
              options={MODE_OPTIONS}
              size="mini"
              aria-label="Image comparison mode"
            />
          ) : (
            <span
              className={statusBadgeRecipe({ tone: file.status === "added" ? "added" : "removed" })}
            >
              {file.status === "added" ? "Added image" : "Deleted image"}
            </span>
          )}
          <Segmented<ImageZoomMode>
            value={zoom}
            onValueChange={setImageZoom}
            options={ZOOM_OPTIONS}
            size="mini"
            aria-label="Image zoom"
          />
        </div>

        {canCompare && mode === "swipe" && (
          <div className={sliderGroupClass}>
            <label htmlFor="image-swipe-slider">Swipe:</label>
            <input
              id="image-swipe-slider"
              type="range"
              min={0}
              max={100}
              value={swipePos}
              onChange={(e) => setSwipePos(Number(e.target.value))}
              className={sliderClass}
              aria-label="Swipe comparison position"
            />
            <span>{swipePos}%</span>
          </div>
        )}

        {canCompare && mode === "onion-skin" && (
          <div className={sliderGroupClass}>
            <label htmlFor="image-opacity-slider">Opacity:</label>
            <input
              id="image-opacity-slider"
              type="range"
              min={0}
              max={100}
              value={opacity}
              onChange={(e) => setOpacity(Number(e.target.value))}
              className={sliderClass}
              aria-label="Overlay opacity"
            />
            <span>{opacity}%</span>
          </div>
        )}
      </div>

      {(!canCompare || mode === "2-up") && (
        <div className={canvas2UpClass}>
          {hasBefore ? (
            <div className={paneClass}>
              <div className={paneHeaderClass}>
                <span>
                  Before{" "}
                  {file.status === "removed" && (
                    <span className={statusBadgeRecipe({ tone: "removed" })}>(Deleted)</span>
                  )}
                </span>
                {beforeDims && (
                  <span className={dimsClass}>
                    {beforeDims.width} × {beforeDims.height}
                  </span>
                )}
              </div>
              <div className={checkerboardRecipe({ fit: isFit })}>
                {!beforeLoaded && !beforeError && (
                  <div className={imageLoadingClass}>
                    <Spinner size="md" />
                    <span>Loading image…</span>
                  </div>
                )}
                {beforeError && (
                  <div className={imageErrorClass}>
                    <span>
                      {WARNING_ICON}
                      Failed to load image
                    </span>
                    <Button variant="ghost" size="sm" onClick={() => setBeforeError(false)}>
                      Retry
                    </Button>
                  </div>
                )}
                <img
                  src={beforeUrl!}
                  alt={`Before: ${file.oldPath ?? ""}`}
                  data-image-fit={isFit ? "true" : undefined}
                  className={imageRecipe({ fit: isFit })}
                  style={{
                    display: beforeError ? "none" : "block",
                    opacity: beforeLoaded ? 1 : 0,
                    position: beforeLoaded ? "static" : "absolute",
                    pointerEvents: beforeLoaded ? "auto" : "none",
                    ...zoomStyle(beforeDims),
                  }}
                  onClick={() => handleImageClick(beforeUrl, `Before: ${file.oldPath ?? ""}`)}
                  onLoad={(e) => {
                    setBeforeLoaded(true);
                    setBeforeDims({
                      width: e.currentTarget.naturalWidth,
                      height: e.currentTarget.naturalHeight,
                    });
                  }}
                  onError={() => setBeforeError(true)}
                />
              </div>
            </div>
          ) : (
            <div className={paneClass}>
              <div className={paneHeaderClass}>Before</div>
              <div className={checkerboardRecipe({ fit: isFit })}>
                <span className={absentMessageClass}>File was added</span>
              </div>
            </div>
          )}

          {hasAfter ? (
            <div className={paneClass}>
              <div className={paneHeaderClass}>
                <span>
                  After{" "}
                  {file.status === "added" && (
                    <span className={statusBadgeRecipe({ tone: "added" })}>(Added)</span>
                  )}
                </span>
                {afterDims && (
                  <span className={dimsClass}>
                    {afterDims.width} × {afterDims.height}
                  </span>
                )}
              </div>
              <div className={checkerboardRecipe({ fit: isFit })}>
                {!afterLoaded && !afterError && (
                  <div className={imageLoadingClass}>
                    <Spinner size="md" />
                    <span>Loading image…</span>
                  </div>
                )}
                {afterError && (
                  <div className={imageErrorClass}>
                    <span>
                      {WARNING_ICON}
                      Failed to load image
                    </span>
                    <Button variant="ghost" size="sm" onClick={() => setAfterError(false)}>
                      Retry
                    </Button>
                  </div>
                )}
                <img
                  src={afterUrl!}
                  alt={`After: ${file.path ?? ""}`}
                  data-image-fit={isFit ? "true" : undefined}
                  className={imageRecipe({ fit: isFit })}
                  style={{
                    display: afterError ? "none" : "block",
                    opacity: afterLoaded ? 1 : 0,
                    position: afterLoaded ? "static" : "absolute",
                    pointerEvents: afterLoaded ? "auto" : "none",
                    ...zoomStyle(afterDims),
                  }}
                  onClick={() => handleImageClick(afterUrl, `After: ${file.path ?? ""}`)}
                  onLoad={(e) => {
                    setAfterLoaded(true);
                    setAfterDims({
                      width: e.currentTarget.naturalWidth,
                      height: e.currentTarget.naturalHeight,
                    });
                  }}
                  onError={() => setAfterError(true)}
                />
              </div>
            </div>
          ) : (
            <div className={paneClass}>
              <div className={paneHeaderClass}>After</div>
              <div className={checkerboardRecipe({ fit: isFit })}>
                <span className={absentMessageClass}>File was deleted</span>
              </div>
            </div>
          )}
        </div>
      )}

      {canCompare && mode === "swipe" && (
        <div className={checkerboardRecipe({ fit: isFit })}>
          {(!beforeLoaded || !afterLoaded) && !beforeError && !afterError && (
            <div className={imageLoadingClass}>
              <Spinner size="md" />
              <span>Loading images…</span>
            </div>
          )}
          {(beforeError || afterError) && (
            <div className={imageErrorClass}>
              <span>
                {WARNING_ICON}
                Failed to load comparison image
              </span>
            </div>
          )}
          <div
            className={stackCanvasRecipe({ fit: isFit })}
            style={{
              display: beforeError || afterError ? "none" : "inline-flex",
              opacity: beforeLoaded && afterLoaded ? 1 : 0,
              ...(zoom !== "fit" && (beforeDims ?? afterDims)
                ? {
                    width: `${(beforeDims ?? afterDims)!.width * scale}px`,
                    height: `${(beforeDims ?? afterDims)!.height * scale}px`,
                  }
                : {}),
            }}
          >
            <img
              src={beforeUrl!}
              alt={`Before: ${file.oldPath ?? ""}`}
              data-image-fit={isFit ? "true" : undefined}
              className={imageRecipe({ fit: isFit })}
              style={zoom !== "fit" ? zoomStyle(beforeDims) : undefined}
              onClick={() => handleImageClick(beforeUrl, `Before: ${file.oldPath ?? ""}`)}
              onLoad={(e) => {
                setBeforeLoaded(true);
                setBeforeDims({
                  width: e.currentTarget.naturalWidth,
                  height: e.currentTarget.naturalHeight,
                });
              }}
              onError={() => setBeforeError(true)}
            />
            <img
              src={afterUrl!}
              alt={`After: ${file.path ?? ""}`}
              className={overlayImageClass}
              style={{
                clipPath: `inset(0 calc(100% - ${swipePos}%) 0 0)`,
                width: "100%",
                height: "100%",
              }}
              onClick={() => handleImageClick(afterUrl, `After: ${file.path ?? ""}`)}
              onLoad={(e) => {
                setAfterLoaded(true);
                setAfterDims({
                  width: e.currentTarget.naturalWidth,
                  height: e.currentTarget.naturalHeight,
                });
              }}
              onError={() => setAfterError(true)}
            />
            <div
              className={swipeDividerClass}
              style={{ left: `${swipePos}%` }}
              aria-hidden="true"
            />
          </div>
        </div>
      )}

      {canCompare && mode === "onion-skin" && (
        <div className={checkerboardRecipe({ fit: isFit })}>
          {(!beforeLoaded || !afterLoaded) && !beforeError && !afterError && (
            <div className={imageLoadingClass}>
              <Spinner size="md" />
              <span>Loading images…</span>
            </div>
          )}
          {(beforeError || afterError) && (
            <div className={imageErrorClass}>
              <span>
                {WARNING_ICON}
                Failed to load comparison image
              </span>
            </div>
          )}
          <div
            className={stackCanvasRecipe({ fit: isFit })}
            style={{
              display: beforeError || afterError ? "none" : "inline-flex",
              opacity: beforeLoaded && afterLoaded ? 1 : 0,
              ...(zoom !== "fit" && (beforeDims ?? afterDims)
                ? {
                    width: `${(beforeDims ?? afterDims)!.width * scale}px`,
                    height: `${(beforeDims ?? afterDims)!.height * scale}px`,
                  }
                : {}),
            }}
          >
            <img
              src={beforeUrl!}
              alt={`Before: ${file.oldPath ?? ""}`}
              data-image-fit={isFit ? "true" : undefined}
              className={imageRecipe({ fit: isFit })}
              style={zoom !== "fit" ? zoomStyle(beforeDims) : undefined}
              onClick={() => handleImageClick(beforeUrl, `Before: ${file.oldPath ?? ""}`)}
              onLoad={(e) => {
                setBeforeLoaded(true);
                setBeforeDims({
                  width: e.currentTarget.naturalWidth,
                  height: e.currentTarget.naturalHeight,
                });
              }}
              onError={() => setBeforeError(true)}
            />
            <img
              src={afterUrl!}
              alt={`After: ${file.path ?? ""}`}
              className={overlayImageClass}
              style={{
                opacity: opacity / 100,
                width: "100%",
                height: "100%",
              }}
              onClick={() => handleImageClick(afterUrl, `After: ${file.path ?? ""}`)}
              onLoad={(e) => {
                setAfterLoaded(true);
                setAfterDims({
                  width: e.currentTarget.naturalWidth,
                  height: e.currentTarget.naturalHeight,
                });
              }}
              onError={() => setAfterError(true)}
            />
          </div>
        </div>
      )}
    </div>
  );
};
