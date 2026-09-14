import { useState, type ReactNode } from "react";
import type { DiffFile, SessionPayload } from "@purr/api-types";
import { scopeRevs } from "../lib/scope.ts";
import { openLightbox, useUi } from "../store.ts";
import { Segmented, type SegmentedOption } from "../ui/Segmented/Segmented.tsx";
import { Spinner } from "./Spinner.tsx";
import styles from "./ImageDiffView.module.css";

const IMAGE_EXTENSIONS = new Set([
  ".png",
  ".jpg",
  ".jpeg",
  ".gif",
  ".webp",
  ".svg",
  ".ico",
  ".bmp",
  ".avif",
  ".tif",
  ".tiff",
]);

/**
 * Returns true if the file path has a supported image extension.
 */
export const isImageFilename = (path: string | null | undefined): boolean => {
  if (!path) return false;
  const dot = path.lastIndexOf(".");
  if (dot === -1) return false;
  return IMAGE_EXTENSIONS.has(path.slice(dot).toLowerCase());
};

export type ImageDiffMode = "2-up" | "swipe" | "onion-skin";

const MODE_OPTIONS: ReadonlyArray<SegmentedOption<ImageDiffMode>> = [
  { value: "2-up", label: "2-Up" },
  { value: "swipe", label: "Swipe" },
  { value: "onion-skin", label: "Onion Skin" },
];

export interface ImageDiffViewProps {
  file: DiffFile;
  scope: string;
  session?: SessionPayload;
}

interface ImageDims {
  width: number;
  height: number;
}

const handleImageClick = (url: string | null, alt?: string): void => {
  if (url) openLightbox({ url, alt });
};

export const ImageDiffView = ({ file, scope, session }: ImageDiffViewProps): ReactNode => {
  const pr = useUi((state) => state.pr);
  const [mode, setMode] = useState<ImageDiffMode>("2-up");
  const [swipePos, setSwipePos] = useState(50);
  const [opacity, setOpacity] = useState(50);
  const [beforeDims, setBeforeDims] = useState<ImageDims | null>(null);
  const [afterDims, setAfterDims] = useState<ImageDims | null>(null);
  const [beforeLoaded, setBeforeLoaded] = useState(false);
  const [afterLoaded, setAfterLoaded] = useState(false);
  const [beforeError, setBeforeError] = useState(false);
  const [afterError, setAfterError] = useState(false);

  const revs = session ? scopeRevs(session, scope) : null;
  const baseRev = revs?.base ?? "base";
  const headRev = revs?.head ?? "head";
  const prOwner = pr?.owner ?? "";
  const prRepo = pr?.repo ?? "";
  const prNumber = pr?.number ?? 0;

  const hasBefore = file.status !== "added" && Boolean(file.oldPath);
  const hasAfter = file.status !== "removed" && Boolean(file.path);
  const canCompare = hasBefore && hasAfter;

  const beforeUrl =
    hasBefore && pr
      ? `/api/pr/${prOwner}/${prRepo}/${String(prNumber)}/raw?path=${encodeURIComponent(file.oldPath!)}&rev=${encodeURIComponent(baseRev)}`
      : null;

  const afterUrl =
    hasAfter && pr
      ? `/api/pr/${prOwner}/${prRepo}/${String(prNumber)}/raw?path=${encodeURIComponent(file.path!)}&rev=${encodeURIComponent(headRev)}`
      : null;

  return (
    <div className={styles["image-diff"]} aria-label={`Image diff for ${file.displayPath ?? ""}`}>
      <div className={styles["toolbar"]}>
        {canCompare ? (
          <Segmented<ImageDiffMode>
            value={mode}
            onValueChange={setMode}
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
              <div className={styles["checkerboard"]}>
                {!beforeLoaded && !beforeError && (
                  <div className={styles["image-loading"]}>
                    <Spinner size="md" />
                    <span>Loading image…</span>
                  </div>
                )}
                {beforeError && (
                  <div className={styles["image-error"]}>
                    <span>⚠️ Failed to load image</span>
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
                  className={styles["image"]}
                  style={{
                    display: beforeError ? "none" : "block",
                    opacity: beforeLoaded ? 1 : 0,
                    position: beforeLoaded ? "static" : "absolute",
                    pointerEvents: beforeLoaded ? "auto" : "none",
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
              <div className={styles["checkerboard"]}>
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
              <div className={styles["checkerboard"]}>
                {!afterLoaded && !afterError && (
                  <div className={styles["image-loading"]}>
                    <Spinner size="md" />
                    <span>Loading image…</span>
                  </div>
                )}
                {afterError && (
                  <div className={styles["image-error"]}>
                    <span>⚠️ Failed to load image</span>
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
                  className={styles["image"]}
                  style={{
                    display: afterError ? "none" : "block",
                    opacity: afterLoaded ? 1 : 0,
                    position: afterLoaded ? "static" : "absolute",
                    pointerEvents: afterLoaded ? "auto" : "none",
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
              <div className={styles["checkerboard"]}>
                <span className={styles["absent-message"]}>File was deleted</span>
              </div>
            </div>
          )}
        </div>
      )}

      {canCompare && mode === "swipe" && (
        <div className={styles["checkerboard"]}>
          {(!beforeLoaded || !afterLoaded) && !beforeError && !afterError && (
            <div className={styles["image-loading"]}>
              <Spinner size="md" />
              <span>Loading images…</span>
            </div>
          )}
          {(beforeError || afterError) && (
            <div className={styles["image-error"]}>
              <span>⚠️ Failed to load comparison image</span>
            </div>
          )}
          <div
            className={styles["stack-canvas"]}
            style={{
              display: beforeError || afterError ? "none" : "inline-flex",
              opacity: beforeLoaded && afterLoaded ? 1 : 0,
            }}
          >
            <img
              src={beforeUrl!}
              alt={`Before: ${file.oldPath ?? ""}`}
              className={styles["image"]}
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
              style={{ clipPath: `inset(0 calc(100% - ${swipePos}%) 0 0)` }}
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
        <div className={styles["checkerboard"]}>
          {(!beforeLoaded || !afterLoaded) && !beforeError && !afterError && (
            <div className={styles["image-loading"]}>
              <Spinner size="md" />
              <span>Loading images…</span>
            </div>
          )}
          {(beforeError || afterError) && (
            <div className={styles["image-error"]}>
              <span>⚠️ Failed to load comparison image</span>
            </div>
          )}
          <div
            className={styles["stack-canvas"]}
            style={{
              display: beforeError || afterError ? "none" : "inline-flex",
              opacity: beforeLoaded && afterLoaded ? 1 : 0,
            }}
          >
            <img
              src={beforeUrl!}
              alt={`Before: ${file.oldPath ?? ""}`}
              className={styles["image"]}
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
              style={{ opacity: opacity / 100 }}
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
