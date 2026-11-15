import { useContext, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { TriangleAlert } from "lucide-react";
import type { DiffFile, DiffResponse } from "@purr/api-types";
import { cx } from "../lib/cx.ts";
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
import { Segmented, type SegmentedOption } from "../ui/Segmented/Segmented.tsx";
import { Spinner } from "./Spinner.tsx";
import styles from "./ImageDiffView.module.css";

import { isSvgFilename } from "../lib/diff.ts";

export type { ImageDiffMode, ImageZoomMode };

// Built once: shared by every load-failure message below.
const WARNING_ICON = (
  <TriangleAlert size={14} className="inline-icon mark-icon" aria-hidden="true" />
);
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
  const prOwner = pr?.owner ?? "";
  const prRepo = pr?.repo ?? "";
  const prNumber = pr?.number ?? 0;

  const hasBefore = file.status !== "added" && Boolean(file.oldPath);
  const hasAfter = file.status !== "removed" && Boolean(file.path);
  const canCompare = hasBefore && hasAfter;
  // A placeholder until an image is showing: then the preview is being read.
  const imagesLoading =
    !beforeLoaded && !afterLoaded && ((hasBefore && !beforeError) || (hasAfter && !afterError));

  const beforeUrl =
    surface.kind === "commit"
      ? hasBefore && baseRev !== null && baseRev !== ""
        ? `/api/repos/${encodeURIComponent(surface.owner)}/${encodeURIComponent(surface.repo)}/raw?path=${encodeURIComponent(file.oldPath!)}&rev=${encodeURIComponent(baseRev)}`
        : null
      : hasBefore && pr && baseRev !== null
        ? `/api/pr/${prOwner}/${prRepo}/${String(prNumber)}/raw?path=${encodeURIComponent(file.oldPath!)}&rev=${encodeURIComponent(baseRev)}`
        : null;

  const afterUrl =
    surface.kind === "commit"
      ? hasAfter && headRev !== ""
        ? `/api/repos/${encodeURIComponent(surface.owner)}/${encodeURIComponent(surface.repo)}/raw?path=${encodeURIComponent(file.path!)}&rev=${encodeURIComponent(headRev)}`
        : null
      : hasAfter && pr
        ? `/api/pr/${prOwner}/${prRepo}/${String(prNumber)}/raw?path=${encodeURIComponent(file.path!)}&rev=${encodeURIComponent(headRev)}`
        : null;

  return (
    <div
      className={styles["image-diff"]}
      aria-label={`Image diff for ${file.displayPath ?? ""}`}
      ref={ref}
    >
      {imagesLoading && <span hidden {...{ [PLACEHOLDER_ATTRIBUTE]: "" }} />}
      <div className={styles["toolbar"]}>
        <div className={styles["toolbar-modes"]}>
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
              className={file.status === "added" ? styles["badge-added"] : styles["badge-removed"]}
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
          <div className={styles["slider-group"]}>
            <label htmlFor="image-swipe-slider">Swipe:</label>
            <input
              id="image-swipe-slider"
              type="range"
              min={0}
              max={100}
              value={swipePos}
              onChange={(e) => setSwipePos(Number(e.target.value))}
              className={styles["slider"]}
              aria-label="Swipe comparison position"
            />
            <span>{swipePos}%</span>
          </div>
        )}

        {canCompare && mode === "onion-skin" && (
          <div className={styles["slider-group"]}>
            <label htmlFor="image-opacity-slider">Opacity:</label>
            <input
              id="image-opacity-slider"
              type="range"
              min={0}
              max={100}
              value={opacity}
              onChange={(e) => setOpacity(Number(e.target.value))}
              className={styles["slider"]}
              aria-label="Overlay opacity"
            />
            <span>{opacity}%</span>
          </div>
        )}
      </div>

      {(!canCompare || mode === "2-up") && (
        <div className={styles["canvas-2up"]}>
          {hasBefore ? (
            <div className={styles["pane"]}>
              <div className={styles["pane-header"]}>
                <span>
                  Before{" "}
                  {file.status === "removed" && (
                    <span className={styles["badge-removed"]}>(Deleted)</span>
                  )}
                </span>
                {beforeDims && (
                  <span className={styles["dims"]}>
                    {beforeDims.width} × {beforeDims.height}
                  </span>
                )}
              </div>
              <div
                className={cx(styles["checkerboard"], zoom === "fit" && styles["checkerboard-fit"])}
              >
                {!beforeLoaded && !beforeError && (
                  <div className={styles["image-loading"]}>
                    <Spinner size="md" />
                    <span>Loading image…</span>
                  </div>
                )}
                {beforeError && (
                  <div className={styles["image-error"]}>
                    <span>
                      {WARNING_ICON}
                      Failed to load image
                    </span>
                    <button
                      type="button"
                      className="btn btn-ghost btn-sm"
                      onClick={() => setBeforeError(false)}
                    >
                      Retry
                    </button>
                  </div>
                )}
                <img
                  src={beforeUrl!}
                  alt={`Before: ${file.oldPath ?? ""}`}
                  className={cx(styles["image"], zoom === "fit" && styles["image-fit"])}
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
            <div className={styles["pane"]}>
              <div className={styles["pane-header"]}>Before</div>
              <div
                className={cx(styles["checkerboard"], zoom === "fit" && styles["checkerboard-fit"])}
              >
                <span className={styles["absent-message"]}>File was added</span>
              </div>
            </div>
          )}

          {hasAfter ? (
            <div className={styles["pane"]}>
              <div className={styles["pane-header"]}>
                <span>
                  After{" "}
                  {file.status === "added" && (
                    <span className={styles["badge-added"]}>(Added)</span>
                  )}
                </span>
                {afterDims && (
                  <span className={styles["dims"]}>
                    {afterDims.width} × {afterDims.height}
                  </span>
                )}
              </div>
              <div
                className={cx(styles["checkerboard"], zoom === "fit" && styles["checkerboard-fit"])}
              >
                {!afterLoaded && !afterError && (
                  <div className={styles["image-loading"]}>
                    <Spinner size="md" />
                    <span>Loading image…</span>
                  </div>
                )}
                {afterError && (
                  <div className={styles["image-error"]}>
                    <span>
                      {WARNING_ICON}
                      Failed to load image
                    </span>
                    <button
                      type="button"
                      className="btn btn-ghost btn-sm"
                      onClick={() => setAfterError(false)}
                    >
                      Retry
                    </button>
                  </div>
                )}
                <img
                  src={afterUrl!}
                  alt={`After: ${file.path ?? ""}`}
                  className={cx(styles["image"], zoom === "fit" && styles["image-fit"])}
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
            <div className={styles["pane"]}>
              <div className={styles["pane-header"]}>After</div>
              <div
                className={cx(styles["checkerboard"], zoom === "fit" && styles["checkerboard-fit"])}
              >
                <span className={styles["absent-message"]}>File was deleted</span>
              </div>
            </div>
          )}
        </div>
      )}

      {canCompare && mode === "swipe" && (
        <div className={cx(styles["checkerboard"], zoom === "fit" && styles["checkerboard-fit"])}>
          {(!beforeLoaded || !afterLoaded) && !beforeError && !afterError && (
            <div className={styles["image-loading"]}>
              <Spinner size="md" />
              <span>Loading images…</span>
            </div>
          )}
          {(beforeError || afterError) && (
            <div className={styles["image-error"]}>
              <span>
                {WARNING_ICON}
                Failed to load comparison image
              </span>
            </div>
          )}
          <div
            className={cx(styles["stack-canvas"], zoom === "fit" && styles["stack-canvas-fit"])}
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
              className={cx(styles["image"], zoom === "fit" && styles["image-fit"])}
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
              className={styles["overlay-image"]}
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
              className={styles["swipe-divider"]}
              style={{ left: `${swipePos}%` }}
              aria-hidden="true"
            />
          </div>
        </div>
      )}

      {canCompare && mode === "onion-skin" && (
        <div className={cx(styles["checkerboard"], zoom === "fit" && styles["checkerboard-fit"])}>
          {(!beforeLoaded || !afterLoaded) && !beforeError && !afterError && (
            <div className={styles["image-loading"]}>
              <Spinner size="md" />
              <span>Loading images…</span>
            </div>
          )}
          {(beforeError || afterError) && (
            <div className={styles["image-error"]}>
              <span>
                {WARNING_ICON}
                Failed to load comparison image
              </span>
            </div>
          )}
          <div
            className={cx(styles["stack-canvas"], zoom === "fit" && styles["stack-canvas-fit"])}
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
              className={cx(styles["image"], zoom === "fit" && styles["image-fit"])}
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
              className={styles["overlay-image"]}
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
