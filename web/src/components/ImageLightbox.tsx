import { useEffect, useId, useMemo, useState, type ReactNode } from "react";
import { Download, RotateCcw, TriangleAlert, X, ZoomIn, ZoomOut } from "lucide-react";
import { css, cva, cx } from "styled-system/css";
import { button } from "styled-system/recipes";
import { IconButton, Segmented, type SegmentedOption } from "@/ui";
import { pushDismissible } from "../lib/dismissStack.ts";
import { sanitizeMermaidSvg, scopeSvgIds } from "../lib/mermaid.ts";
import { downloadSvgFile, usePanZoom } from "../lib/usePanZoom.ts";
import { closeLightbox, useUi } from "../store.ts";
import { Spinner } from "./Spinner.tsx";

const ZOOM_OPTIONS: ReadonlyArray<SegmentedOption<"fit" | "actual">> = [
  { value: "fit", label: "Fit" },
  { value: "actual", label: "100%" },
];

const backdropClass = css({
  position: "fixed",
  inset: "0",
  background: "backdrop",
  zIndex: "backdrop",
  display: "flex",
  flexDirection: "column",
});

const headerClass = css({
  paddingBlock: "2",
  paddingInline: "4",
  background: "bg.raised",
  borderBottomWidth: "1px",
  borderBottomStyle: "solid",
  borderBottomColor: "border.muted",
  display: "flex",
  alignItems: "center",
  justifyContent: "space-between",
  gap: "4",
  flex: "none",
  zIndex: "raised",
  // On macOS the window's traffic lights float over the top band (see the
  // `--toolbar-*` tokens): take the toolbar's height and inset so the title
  // and the close button clear them as the app's own toolbar does.
  "html[data-shell='desktop'][data-platform='macos'] &": {
    minHeight: "[var(--toolbar-h)]",
    paddingBlock: "0",
    paddingInlineStart: "[var(--toolbar-pad-start)]",
    paddingInlineEnd: "[var(--toolbar-pad-end)]",
  },
});

const titleWrapClass = css({
  display: "flex",
  alignItems: "center",
  gap: "3",
  overflow: "hidden",
  fontSize: "caption",
  color: "text.muted",
});

const titleClass = css({
  fontWeight: "semibold",
  color: "text",
  whiteSpace: "nowrap",
  overflow: "hidden",
  textOverflow: "ellipsis",
  maxWidth: "[400px]",
});

const dimsClass = css({
  fontFamily: "mono",
  fontSize: "small",
  color: "text.muted",
  whiteSpace: "nowrap",
});

const actionsClass = css({
  display: "flex",
  alignItems: "center",
  gap: "3",
  flex: "none",
});

const openExternalLinkClass = css({
  textDecoration: "none",
});

const viewportClass = css({
  position: "relative",
  flex: "[1]",
  minHeight: "[0]",
  minWidth: "[0]",
  overflow: "auto",
  display: "flex",
  boxSizing: "border-box",
  padding: "5",
  backgroundColor: "bg.sunken",
  backgroundImage:
    "[linear-gradient(45deg, {colors.border.muted} 25%, transparent 25%), linear-gradient(-45deg, {colors.border.muted} 25%, transparent 25%), linear-gradient(45deg, transparent 75%, {colors.border.muted} 75%), linear-gradient(-45deg, transparent 75%, {colors.border.muted} 75%)]",
  backgroundSize: "[{spacing.6} {spacing.6}]",
  backgroundPosition:
    "[0 0, 0 {spacing.3}, {spacing.3} calc(-1 * {spacing.3}), calc(-1 * {spacing.3}) 0]",
});

const imageContainerRecipe = cva({
  base: {
    display: "flex",
    alignItems: "center",
    justifyContent: "center",
  },
  variants: {
    zoom: {
      fit: {
        width: "full",
        height: "full",
        minWidth: "[0]",
        minHeight: "[0]",
      },
      actual: {
        // oxlint-disable-next-line @pandacss/no-margin-properties -- centers oversized 100% image inside scrollable viewport
        margin: "auto",
        minWidth: "max-content",
        minHeight: "max-content",
      },
    },
  },
});

const lightboxImageRecipe = cva({
  base: {
    display: "block",
    borderRadius: "sm",
    boxShadow: "pop",
  },
  variants: {
    zoom: {
      fit: {
        maxWidth: "full",
        maxHeight: "full",
        width: "full",
        height: "full",
        objectFit: "contain",
        cursor: "zoom-in",
      },
      actual: {
        maxWidth: "none",
        maxHeight: "none",
        width: "auto",
        height: "auto",
        cursor: "zoom-out",
      },
    },
  },
});

const lightboxSvgViewportClass = css({
  width: "full",
  height: "full",
  display: "flex",
  alignItems: "center",
  justifyContent: "center",
  overflow: "hidden",
  touchAction: "none",
  userSelect: "none",
  '&[data-pan-state="grab"]': {
    cursor: "grab",
  },
  '&[data-pan-state="grabbing"]': {
    cursor: "grabbing",
  },
});

const lightboxSvgStageClass = css({
  display: "flex",
  alignItems: "center",
  justifyContent: "center",
  background: "bg",
  borderRadius: "md",
  padding: "6",
  boxShadow: "pop",
  transformOrigin: "center",
  willChange: "transform",
  maxWidth: "full",
  maxHeight: "full",
  "& svg": {
    display: "block",
    maxWidth: "full",
    maxHeight: "[calc(100vh - 140px)]",
    height: "auto",
  },
});

const svgZoomControlsClass = css({
  display: "flex",
  alignItems: "center",
  gap: "1",
});

const svgZoomReadoutClass = css({
  fontFamily: "mono",
  fontSize: "small",
  color: "text.muted",
  minWidth: "[40px]",
  textAlign: "center",
  userSelect: "none",
});

const statusBoxRecipe = cva({
  base: {
    // oxlint-disable-next-line @pandacss/no-margin-properties -- centers loading/error message in flex viewport
    margin: "auto",
    display: "flex",
    flexDirection: "column",
    alignItems: "center",
    justifyContent: "center",
    gap: "3",
    color: "text.muted",
    fontSize: "caption",
    padding: "6",
  },
  variants: {
    tone: {
      loading: {},
      error: {
        textAlign: "center",
      },
    },
  },
});

const warningIconClass = css({
  display: "inline-block",
  flex: "none",
  verticalAlign: "[-0.125em]",
  // oxlint-disable-next-line @pandacss/no-margin-properties, @pandacss/prefer-token -- .mark-icon trailing spacing before message
  marginInlineEnd: "[0.3em]",
});

export const ImageLightbox = (): ReactNode => {
  const image = useUi((state) => state.lightboxImage);
  const [zoom, setZoom] = useState<"fit" | "actual">("fit");
  const [loaded, setLoaded] = useState(false);
  const [error, setError] = useState(false);
  const [dims, setDims] = useState<{ width: number; height: number } | null>(null);

  const lightboxId = useId();
  const sanitizedSvgHtml = useMemo(
    () =>
      image?.svgHtml ? scopeSvgIds(sanitizeMermaidSvg(image.svgHtml), `lb-${lightboxId}`) : null,
    [image?.svgHtml, lightboxId],
  );
  const sanitizedSvg = useMemo(
    () => (sanitizedSvgHtml ? { __html: sanitizedSvgHtml } : null),
    [sanitizedSvgHtml],
  );

  const svgPanZoom = usePanZoom({
    enabled: sanitizedSvg !== null,
    wheelMode: "direct",
    panWhenUnzoomed: true,
    resetKey: image?.svgHtml ?? "",
  });

  // Close on Escape via the shared dismiss stack so tooltips inside the
  // lightbox peel off first rather than racing a second capture listener.
  useEffect(() => {
    if (!image) return undefined;
    return pushDismissible(closeLightbox);
  }, [image]);

  useEffect(() => {
    setZoom("fit");
    setLoaded(false);
    setError(false);
    setDims(null);
  }, [image]);

  if (!image) return null;

  const isInlineSvg = sanitizedSvg !== null;
  const displayName =
    image.title ||
    image.alt ||
    (image.url ? image.url.split("/").pop() : undefined) ||
    (isInlineSvg ? "Mermaid diagram" : "Image");

  return (
    <div
      className={backdropClass}
      role="dialog"
      aria-modal="true"
      aria-label={`Enlarged image: ${displayName}`}
      onClick={(e) => {
        if (e.target === e.currentTarget) closeLightbox();
      }}
    >
      <div className={headerClass}>
        <div className={titleWrapClass}>
          <span className={titleClass} title={displayName}>
            {displayName}
          </span>
          {dims && (
            <span className={dimsClass}>
              {dims.width} × {dims.height}px
            </span>
          )}
        </div>
        <div className={actionsClass}>
          {isInlineSvg ? (
            <div className={svgZoomControlsClass}>
              <IconButton
                variant="ghost"
                size="sm"
                onClick={svgPanZoom.zoomOut}
                aria-label="Zoom out"
                icon={<ZoomOut size={14} aria-hidden="true" />}
              />
              <span data-lightbox-zoom="" className={svgZoomReadoutClass}>
                {svgPanZoom.zoomPercent}%
              </span>
              <IconButton
                variant="ghost"
                size="sm"
                onClick={svgPanZoom.zoomIn}
                aria-label="Zoom in"
                icon={<ZoomIn size={14} aria-hidden="true" />}
              />
              <IconButton
                variant="ghost"
                size="sm"
                disabled={!svgPanZoom.isTransformed}
                onClick={svgPanZoom.reset}
                aria-label="Reset zoom"
                icon={<RotateCcw size={14} aria-hidden="true" />}
              />
              <IconButton
                variant="ghost"
                size="sm"
                onClick={() => downloadSvgFile(sanitizedSvgHtml ?? "", displayName)}
                aria-label="Download SVG"
                icon={<Download size={14} aria-hidden="true" />}
              />
            </div>
          ) : (
            loaded &&
            !error && (
              <Segmented<"fit" | "actual">
                value={zoom}
                onValueChange={setZoom}
                options={ZOOM_OPTIONS}
                size="mini"
                aria-label="Zoom mode"
              />
            )
          )}
          {image.url && (
            <a
              href={image.url}
              target="_blank"
              rel="noreferrer"
              className={cx(button({ variant: "ghost", size: "sm" }), openExternalLinkClass)}
              aria-label="Open original image in new tab"
            >
              Open external
            </a>
          )}
          <IconButton
            variant="ghost"
            size="sm"
            onClick={closeLightbox}
            aria-label="Close image viewer"
            icon={<X size={14} aria-hidden="true" />}
          />
        </div>
      </div>

      <div
        className={viewportClass}
        onClick={(e) => {
          if (e.target === e.currentTarget) closeLightbox();
        }}
      >
        {!isInlineSvg && !loaded && !error && (
          <div className={statusBoxRecipe({ tone: "loading" })}>
            <Spinner size="lg" />
            <span>Loading image…</span>
          </div>
        )}

        {!isInlineSvg && error && (
          <div className={statusBoxRecipe({ tone: "error" })}>
            <span>
              <TriangleAlert size={14} className={warningIconClass} aria-hidden="true" />
              Failed to load image
            </span>
          </div>
        )}

        {isInlineSvg ? (
          <div
            ref={svgPanZoom.viewportRef}
            data-lightbox-svg-viewport=""
            data-pan-state="grab"
            className={lightboxSvgViewportClass}
            onPointerDown={svgPanZoom.onPointerDown}
            onDoubleClick={svgPanZoom.onDoubleClick}
            onClick={(e) => {
              if (e.target === e.currentTarget && !svgPanZoom.isTransformed) closeLightbox();
            }}
          >
            <div
              ref={svgPanZoom.contentRef}
              data-lightbox-svg=""
              className={lightboxSvgStageClass}
              dangerouslySetInnerHTML={sanitizedSvg}
            />
          </div>
        ) : (
          <div
            className={imageContainerRecipe({ zoom })}
            onClick={(e) => {
              if (e.target === e.currentTarget) closeLightbox();
            }}
          >
            <img
              src={image.url}
              alt={image.alt ?? ""}
              title={zoom === "fit" ? "Click to zoom to 100%" : "Click to fit to window"}
              className={lightboxImageRecipe({ zoom })}
              style={{
                display: error ? "none" : "block",
                opacity: loaded ? 1 : 0,
              }}
              onClick={() => setZoom((z) => (z === "fit" ? "actual" : "fit"))}
              onLoad={(e) => {
                setLoaded(true);
                setDims({
                  width: e.currentTarget.naturalWidth,
                  height: e.currentTarget.naturalHeight,
                });
              }}
              onError={() => setError(true)}
            />
          </div>
        )}
      </div>
    </div>
  );
};
