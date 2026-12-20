import {
  useContext,
  useId,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode,
  type SyntheticEvent,
} from "react";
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
    // Its own stacking context: the swipe divider's z-index orders it above this canvas's
    // images only, never above the scroller's sticky chrome (the artifact reader's title row).
    isolation: "isolate",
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

/** A failed image's message and its Retry: 2-Up's per pane, Swipe and Onion Skin's per stack. */
const ImageFailed = ({ message, onRetry }: { message: string; onRetry: () => void }): ReactNode => (
  <div className={imageErrorClass}>
    <span>
      {WARNING_ICON}
      {message}
    </span>
    <Button variant="ghost" size="sm" onClick={onRetry}>
      Retry
    </Button>
  </div>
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

/**
 * One side of an image compare: an image (its `src` null while its URL is not known yet, when it
 * shows as loading), or a side with no image and the message saying why.
 */
export type ImageCompareSide =
  | {
      readonly kind: "image";
      readonly src: string | null;
      readonly alt: string;
      readonly label: ReactNode;
    }
  | { readonly kind: "absent"; readonly message: string };

export interface ImageCompareViewProps {
  readonly "aria-label": string;
  /** The left/"old" side. */
  readonly before: ImageCompareSide;
  /** The right/"new" side. */
  readonly after: ImageCompareSide;
  /** Toolbar controls before the mode switch (the diff pane's SVG Rendered/Raw toggle). */
  readonly toolbarStart?: ReactNode;
  /** What shows in place of the mode switch when one side has no image. */
  readonly status?: ReactNode;
  /**
   * For an image that failed to load: asks its owner for a fresh source (the Markdown view's
   * `retryImage`). True when one is coming: the image loads again in a new element (the fresh
   * source may be the same URL), and its next failure shows. Retry asks it too.
   */
  readonly onImageError?: (src: string) => boolean;
  /**
   * Kept mounted out of sight (a Markdown artifact's Compare while its Markdown shows): it keeps
   * the mode and zoom it last showed, so a preference changed elsewhere (an ordinary diff's image
   * view) never swaps its images unseen. Shown again, it reads the preference as it is then.
   */
  readonly hidden?: boolean;
}

/**
 * The image compare itself (2-Up, Swipe, Onion Skin, zoom), driven by the two sources it is
 * given: nothing here derives or fetches a URL. Mode and zoom are the app's one image-compare
 * preference (`useUi`). `ImageDiffView` feeds it a diff's two revisions; a Markdown artifact's
 * Compare (spec §5.11) feeds it the Markdown view's own rendered sources.
 */
export const ImageCompareView = ({
  "aria-label": ariaLabel,
  before,
  after,
  toolbarStart,
  status,
  onImageError,
  hidden = false,
}: ImageCompareViewProps): ReactNode => {
  // While hidden, the selectors answer what was last shown, so a store change re-renders nothing.
  const [shownPrefs, setShownPrefs] = useState(() => {
    const { imageDiffMode, imageZoom } = useUi.getState();
    return { mode: imageDiffMode, zoom: imageZoom };
  });
  const mode = useUi((state) => (hidden ? shownPrefs.mode : state.imageDiffMode));
  const zoom = useUi((state) => (hidden ? shownPrefs.zoom : state.imageZoom));
  if (!hidden && (shownPrefs.mode !== mode || shownPrefs.zoom !== zoom)) {
    setShownPrefs({ mode, zoom });
  }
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
  // Bumped by Retry and by a promised fresh source: a new <img> element, so the browser asks for
  // the source again even when it is the same one (setting an unchanged src requests nothing).
  const [beforeAttempt, setBeforeAttempt] = useState(0);
  const [afterAttempt, setAfterAttempt] = useState(0);
  // The sources the owner already promised a fresh one for (`onImageError` answered true). A
  // source that fails again is failed: a re-mint under the same binding answers the same URL
  // (signing is deterministic), so its second load is the retry, and it failed too.
  const asked = useRef(new Set<string>());
  // A new source is a new image: a failure of the old one says nothing about it (adjusting state
  // while rendering, when the owner's content is read again under a new binding).
  const beforeUrl = before.kind === "image" ? before.src : null;
  const afterUrl = after.kind === "image" ? after.src : null;
  const [shownSources, setShownSources] = useState({ before: beforeUrl, after: afterUrl });
  if (shownSources.before !== beforeUrl || shownSources.after !== afterUrl) {
    setShownSources({ before: beforeUrl, after: afterUrl });
    if (shownSources.before !== beforeUrl) setBeforeError(false);
    if (shownSources.after !== afterUrl) setAfterError(false);
  }
  const swipeId = useId();
  const opacityId = useId();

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

  const hasBefore = before.kind === "image";
  const hasAfter = after.kind === "image";
  const beforeAlt = before.kind === "image" ? before.alt : "";
  const afterAlt = after.kind === "image" ? after.alt : "";
  const canCompare = hasBefore && hasAfter;
  // A placeholder until an image is showing: then the preview is being read.
  const imagesLoading =
    !beforeLoaded && !afterLoaded && ((hasBefore && !beforeError) || (hasAfter && !afterError));

  // Asks the owner for a fresh source for `src`, once per source: true when one is coming.
  const askFresh = (src: string | null): boolean => {
    if (src === null || asked.current.has(src) || !onImageError?.(src)) return false;
    asked.current.add(src);
    return true;
  };
  // A failed image whose owner can hand it a fresh source loads again in a new element, so it
  // ends loaded or failed whether or not the fresh source differs; else it shows as failed.
  const failBefore = (): void => {
    if (askFresh(beforeUrl)) setBeforeAttempt((n) => n + 1);
    else setBeforeError(true);
  };
  const failAfter = (): void => {
    if (askFresh(afterUrl)) setAfterAttempt((n) => n + 1);
    else setAfterError(true);
  };
  // Retry asks for a fresh source and loads the image again with a new element, so it ends
  // loaded or failed, never left loading.
  const retryBefore = (): void => {
    askFresh(beforeUrl);
    setBeforeError(false);
    setBeforeAttempt((n) => n + 1);
  };
  const retryAfter = (): void => {
    askFresh(afterUrl);
    setAfterError(false);
    setAfterAttempt((n) => n + 1);
  };
  // The stack's one Retry: whichever of its images failed.
  const retryFailed = (): void => {
    if (beforeError) retryBefore();
    if (afterError) retryAfter();
  };
  const loadBefore = (e: SyntheticEvent<HTMLImageElement>): void => {
    setBeforeLoaded(true);
    setBeforeDims({
      width: e.currentTarget.naturalWidth,
      height: e.currentTarget.naturalHeight,
    });
  };
  const loadAfter = (e: SyntheticEvent<HTMLImageElement>): void => {
    setAfterLoaded(true);
    setAfterDims({
      width: e.currentTarget.naturalWidth,
      height: e.currentTarget.naturalHeight,
    });
  };

  const isFit = zoom === "fit";

  const stackStyle: CSSProperties = {
    display: beforeError || afterError ? "none" : "inline-flex",
    opacity: beforeLoaded && afterLoaded ? 1 : 0,
    ...(zoom !== "fit" && (beforeDims ?? afterDims)
      ? {
          width: `${(beforeDims ?? afterDims)!.width * scale}px`,
          height: `${(beforeDims ?? afterDims)!.height * scale}px`,
        }
      : {}),
  };

  const stackLoading = (
    <>
      {(!beforeLoaded || !afterLoaded) && !beforeError && !afterError && (
        <div className={imageLoadingClass}>
          <Spinner size="md" />
          <span>Loading images…</span>
        </div>
      )}
      {(beforeError || afterError) && (
        <ImageFailed message="Failed to load comparison image" onRetry={retryFailed} />
      )}
    </>
  );

  // Swipe and Onion Skin stack both images in one parent: side-qualified keys, so retrying one
  // side never gives the two siblings the same key.
  const stackBase = (
    <img
      key={`before-${beforeAttempt}`}
      src={beforeUrl ?? undefined}
      alt={beforeAlt}
      referrerPolicy="no-referrer"
      data-image-fit={isFit ? "true" : undefined}
      className={imageRecipe({ fit: isFit })}
      style={zoom !== "fit" ? zoomStyle(beforeDims) : undefined}
      onClick={() => handleImageClick(beforeUrl, beforeAlt)}
      onLoad={loadBefore}
      onError={failBefore}
    />
  );

  const pane = (
    side: ImageCompareSide,
    heading: string,
    dims: ImageDims | null,
    loaded: boolean,
    error: boolean,
    attempt: number,
    onRetry: () => void,
    onLoad: (e: SyntheticEvent<HTMLImageElement>) => void,
    onError: () => void,
  ): ReactNode =>
    side.kind === "image" ? (
      <div className={paneClass}>
        <div className={paneHeaderClass}>
          <span>{side.label}</span>
          {dims && (
            <span className={dimsClass}>
              {dims.width} × {dims.height}
            </span>
          )}
        </div>
        <div className={checkerboardRecipe({ fit: isFit })}>
          {!loaded && !error && (
            <div className={imageLoadingClass}>
              <Spinner size="md" />
              <span>Loading image…</span>
            </div>
          )}
          {error && <ImageFailed message="Failed to load image" onRetry={onRetry} />}
          <img
            key={attempt}
            src={side.src ?? undefined}
            alt={side.alt}
            referrerPolicy="no-referrer"
            data-image-fit={isFit ? "true" : undefined}
            className={imageRecipe({ fit: isFit })}
            style={{
              display: error ? "none" : "block",
              opacity: loaded ? 1 : 0,
              position: loaded ? "static" : "absolute",
              pointerEvents: loaded ? "auto" : "none",
              ...zoomStyle(dims),
            }}
            onClick={() => handleImageClick(side.src, side.alt)}
            onLoad={onLoad}
            onError={onError}
          />
        </div>
      </div>
    ) : (
      <div className={paneClass}>
        <div className={paneHeaderClass}>{heading}</div>
        <div className={checkerboardRecipe({ fit: isFit })}>
          <span className={absentMessageClass}>{side.message}</span>
        </div>
      </div>
    );

  return (
    <div className={imageDiffClass} aria-label={ariaLabel} ref={ref}>
      {imagesLoading && <span hidden {...{ [PLACEHOLDER_ATTRIBUTE]: "" }} />}
      <div className={toolbarClass}>
        <div className={toolbarModesClass}>
          {toolbarStart}
          {canCompare ? (
            <Segmented<ImageDiffMode>
              value={mode}
              onValueChange={setImageDiffMode}
              options={MODE_OPTIONS}
              size="mini"
              aria-label="Image comparison mode"
            />
          ) : (
            status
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
            <label htmlFor={swipeId}>Swipe:</label>
            <input
              id={swipeId}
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
            <label htmlFor={opacityId}>Opacity:</label>
            <input
              id={opacityId}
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
          {pane(
            before,
            "Before",
            beforeDims,
            beforeLoaded,
            beforeError,
            beforeAttempt,
            retryBefore,
            loadBefore,
            failBefore,
          )}
          {pane(
            after,
            "After",
            afterDims,
            afterLoaded,
            afterError,
            afterAttempt,
            retryAfter,
            loadAfter,
            failAfter,
          )}
        </div>
      )}

      {canCompare && mode === "swipe" && (
        <div className={checkerboardRecipe({ fit: isFit })}>
          {stackLoading}
          <div className={stackCanvasRecipe({ fit: isFit })} style={stackStyle}>
            {stackBase}
            <img
              key={`after-${afterAttempt}`}
              src={afterUrl ?? undefined}
              alt={afterAlt}
              referrerPolicy="no-referrer"
              className={overlayImageClass}
              style={{
                clipPath: `inset(0 calc(100% - ${swipePos}%) 0 0)`,
                width: "100%",
                height: "100%",
              }}
              onClick={() => handleImageClick(afterUrl, afterAlt)}
              onLoad={loadAfter}
              onError={failAfter}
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
          {stackLoading}
          <div className={stackCanvasRecipe({ fit: isFit })} style={stackStyle}>
            {stackBase}
            <img
              key={`after-${afterAttempt}`}
              src={afterUrl ?? undefined}
              alt={afterAlt}
              referrerPolicy="no-referrer"
              className={overlayImageClass}
              style={{
                opacity: opacity / 100,
                width: "100%",
                height: "100%",
              }}
              onClick={() => handleImageClick(afterUrl, afterAlt)}
              onLoad={loadAfter}
              onError={failAfter}
            />
          </div>
        </div>
      )}
    </div>
  );
};

/** A diff's image file compared across its two revisions, whose raw URLs it derives. */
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

  const before: ImageCompareSide = hasBefore
    ? {
        kind: "image",
        src: beforeUrl,
        alt: `Before: ${file.oldPath ?? ""}`,
        label: (
          <>
            Before{" "}
            {file.status === "removed" && (
              <span className={statusBadgeRecipe({ tone: "removed" })}>(Deleted)</span>
            )}
          </>
        ),
      }
    : { kind: "absent", message: "File was added" };
  const after: ImageCompareSide = hasAfter
    ? {
        kind: "image",
        src: afterUrl,
        alt: `After: ${file.path ?? ""}`,
        label: (
          <>
            After{" "}
            {file.status === "added" && (
              <span className={statusBadgeRecipe({ tone: "added" })}>(Added)</span>
            )}
          </>
        ),
      }
    : { kind: "absent", message: "File was deleted" };

  return (
    <ImageCompareView
      aria-label={`Image diff for ${file.displayPath ?? ""}`}
      before={before}
      after={after}
      toolbarStart={
        canToggleRaw &&
        onSvgModeChange && (
          <Segmented<RenderedDiffViewMode>
            value={svgMode ?? "rendered"}
            onValueChange={onSvgModeChange}
            options={RENDERED_VIEW_OPTIONS}
            size="mini"
            aria-label="SVG diff view"
          />
        )
      }
      status={
        <span
          className={statusBadgeRecipe({ tone: file.status === "added" ? "added" : "removed" })}
        >
          {file.status === "added" ? "Added image" : "Deleted image"}
        </span>
      }
    />
  );
};
