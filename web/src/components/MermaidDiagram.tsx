import {
  memo,
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import {
  Check,
  Copy,
  Download,
  Maximize2,
  RotateCcw,
  TriangleAlert,
  ZoomIn,
  ZoomOut,
} from "lucide-react";
import { css, cva } from "styled-system/css";
import { IconButton, Segmented, Tooltip, type SegmentedOption } from "@/ui";
import {
  formatMermaidError,
  getCachedMermaidSvg,
  renderMermaidDiagram,
  scopeSvgIds,
  type MermaidThemeKey,
} from "../lib/mermaid.ts";
import { familyFor } from "../lib/themeFamilies.ts";
import { resolveMermaidClickLine } from "../lib/mermaidSourceMap.ts";
import { downloadSvgFile, usePanZoom, type PanZoomSyncGroup } from "../lib/usePanZoom.ts";
import { openLightbox } from "../store.ts";
import { useTheme } from "../theme.ts";
import { Spinner } from "./Spinner.tsx";

export type MermaidViewMode = "diagram" | "source";

const VIEW_OPTIONS: ReadonlyArray<SegmentedOption<MermaidViewMode>> = [
  { value: "diagram", label: "Diagram" },
  { value: "source", label: "Source" },
];

const containerRecipe = cva({
  base: {
    display: "flex",
    flexDirection: "column",
    borderWidth: "1px",
    borderStyle: "solid",
    borderColor: "border.muted",
    borderRadius: "md",
    background: "bg.raised",
    overflow: "hidden",
  },
  variants: {
    spacing: {
      prose: {
        // oxlint-disable-next-line @pandacss/no-margin-properties -- matches prose.css pre/blockquote vertical rhythm
        marginBlock: "3",
      },
      flush: {},
    },
    attachedSource: {
      true: {
        borderBottomRadius: "none",
        borderBottomWidth: "0",
        // oxlint-disable-next-line @pandacss/no-margin-properties -- connects cleanly to sibling <pre>
        marginBlockEnd: "0",
      },
      false: {},
    },
  },
  defaultVariants: {
    spacing: "prose",
    attachedSource: false,
  },
});

const headerClass = css({
  display: "flex",
  alignItems: "center",
  justifyContent: "space-between",
  gap: "3",
  paddingBlock: "1.5",
  paddingInline: "3",
  background: "bg.sunken",
  borderBottomWidth: "1px",
  borderBottomStyle: "solid",
  borderColor: "border.muted",
  fontSize: "small",
  color: "text.muted",
});

const labelGroupClass = css({
  display: "flex",
  alignItems: "center",
  gap: "2",
  minWidth: "[0]",
  fontWeight: "medium",
});

const titleClass = css({
  overflow: "hidden",
  textOverflow: "ellipsis",
  whiteSpace: "nowrap",
});

const actionsClass = css({
  display: "flex",
  alignItems: "center",
  gap: "1.5",
  flexShrink: "0",
});

const canvasRecipe = cva({
  base: {
    display: "flex",
    alignItems: "center",
    justifyContent: "center",
    overflow: "hidden",
    background: "bg",
    touchAction: "none",
    userSelect: "none",
    '&[data-pan-state="idle"]': {
      touchAction: "auto",
      userSelect: "text",
    },
    '&[data-pan-state="grab"]': {
      cursor: "grab",
    },
    '&[data-pan-state="grabbing"]': {
      cursor: "grabbing",
    },
  },
  variants: {
    compact: {
      true: {
        padding: "3",
      },
      false: {
        padding: "5",
      },
    },
  },
  defaultVariants: {
    compact: false,
  },
});

const svgStageRecipe = cva({
  base: {
    display: "flex",
    alignItems: "center",
    justifyContent: "center",
    width: "full",
    maxWidth: "full",
    transformOrigin: "center",
    willChange: "transform",
    "& svg": {
      display: "block",
      maxWidth: "full",
      height: "auto",
    },
  },
  variants: {
    interactive: {
      true: {
        "& svg .node, & svg .statediagram-state, & svg .actor": {
          cursor: "pointer",
        },
      },
      false: {},
    },
  },
  defaultVariants: {
    interactive: false,
  },
});

const zoomReadoutClass = css({
  fontFamily: "mono",
  fontSize: "small",
  color: "text.muted",
  minWidth: "[34px]",
  textAlign: "center",
  userSelect: "none",
});

const loadingRecipe = cva({
  base: {
    display: "flex",
    alignItems: "center",
    justifyContent: "center",
    gap: "2",
    padding: "6",
    fontSize: "caption",
    color: "text.muted",
    background: "bg",
  },
  variants: {
    compact: {
      true: {
        minHeight: "[140px]",
      },
      false: {
        minHeight: "[180px]",
      },
    },
  },
  defaultVariants: {
    compact: false,
  },
});

const errorBannerClass = css({
  display: "flex",
  alignItems: "center",
  gap: "2",
  paddingBlock: "2",
  paddingInline: "3",
  background: "del.bg",
  color: "red",
  fontSize: "small",
  lineHeight: "1.4",
});

const errorIconClass = css({
  flexShrink: "0",
});

const inlineSourceClass = css({
  padding: "3",
  overflowX: "auto",
  background: "bg.sunken",
  fontFamily: "mono",
  fontSize: "code",
  lineHeight: "1.45",
  color: "text",
  whiteSpace: "pre",
});

export interface MermaidDiagramProps {
  /** Raw Mermaid diagram source (canonical text for Copy, Source view, and line mapping). */
  source: string;
  /** Optional annotated source used only for SVG rendering (e.g. semantic diff highlights). */
  renderSource?: string;
  /** Optional title/label shown in the header and lightbox. */
  title?: string;
  /** Debounce gate (e.g. `MarkdownEditor` live preview). Defaults to `true`. */
  enabled?: boolean;
  /** Tighter padding for dense surfaces (check details, inline cards). */
  compact?: boolean;
  /** Margin style around the card (`"prose"` for comment/doc flow, `"flush"` inside frames). */
  spacing?: "prose" | "flush";
  /** Show the top toolbar (label, source toggle, copy, expand). Defaults to `true`. */
  showToolbar?: boolean;
  /** Show the Diagram/Source segmented toggle. Defaults to `true`. */
  showSourceToggle?: boolean;
  /**
   * When true, the caller owns displaying the raw `<pre>` source below this
   * component (used by `useFenceHighlight` so DOM text stays intact).
   */
  externalSource?: boolean;
  /** Notified when effective visibility of raw source changes (`"diagram"` vs `"source"`). */
  onSourceVisibilityChange?: (showSource: boolean) => void;
  /** Optional sync group to keep 2-up Before/After diagrams panning & zooming in lockstep. */
  syncGroup?: PanZoomSyncGroup | null;
  /** Called with a 1-based source line when the user clicks a rendered node. */
  onSelectSourceLine?: (line: number) => void;
}

interface RenderState {
  key: string;
  canonicalSource: string;
  svg: string | null;
  error: string | null;
}

export const MermaidDiagram = memo(function MermaidDiagram({
  source,
  renderSource,
  title,
  enabled = true,
  compact = false,
  spacing = "prose",
  showToolbar = true,
  showSourceToggle = true,
  externalSource = false,
  onSourceVisibilityChange,
  syncGroup = null,
  onSelectSourceLine,
}: MermaidDiagramProps): ReactNode {
  const effective = useTheme((s) => s.effective);
  const lightFamily = useTheme((s) => s.lightFamily);
  const darkFamily = useTheme((s) => s.darkFamily);
  const family = familyFor(effective, lightFamily, darkFamily);
  const instanceId = useId();

  const themeKey = useMemo<MermaidThemeKey>(() => ({ effective, family }), [effective, family]);
  const trimmed = (renderSource ?? source).trim();
  const renderKey = `${effective}:${family}\0${trimmed}`;

  const [mode, setMode] = useState<MermaidViewMode>("diagram");
  const [copied, setCopied] = useState(false);
  const [inView, setInView] = useState(() => typeof IntersectionObserver === "undefined");
  const rootRef = useRef<HTMLDivElement | null>(null);

  const cachedSvg = useMemo(
    () => (trimmed ? getCachedMermaidSvg(trimmed, themeKey) : null),
    [trimmed, themeKey],
  );

  const [renderState, setRenderState] = useState<RenderState>(() => ({
    key: renderKey,
    canonicalSource: source,
    svg: cachedSvg,
    error: null,
  }));

  // Observe viewport proximity so off-screen diagrams don't burn layout CPU.
  useEffect(() => {
    if (inView || cachedSvg !== null) return undefined;
    const node = rootRef.current;
    if (!node || typeof IntersectionObserver === "undefined") {
      setInView(true);
      return undefined;
    }
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) {
          setInView(true);
          observer.disconnect();
        }
      },
      { rootMargin: "400px" },
    );
    observer.observe(node);
    return () => observer.disconnect();
  }, [inView, cachedSvg]);

  // Render via lazy-loaded mermaid when visible, enabled, and not already cached.
  useEffect(() => {
    if (!trimmed) {
      setRenderState({
        key: renderKey,
        canonicalSource: source,
        svg: null,
        error: "Empty Mermaid diagram",
      });
      return undefined;
    }
    if (cachedSvg !== null) {
      setRenderState((prev) =>
        prev.key === renderKey && prev.svg === cachedSvg && prev.error === null
          ? prev
          : { key: renderKey, canonicalSource: source, svg: cachedSvg, error: null },
      );
      return undefined;
    }
    if (!enabled || !inView) return undefined;

    let cancelled = false;
    void renderMermaidDiagram(trimmed, themeKey)
      .then((svg) => {
        if (!cancelled) {
          setRenderState({ key: renderKey, canonicalSource: source, svg, error: null });
        }
      })
      .catch((err: unknown) => {
        if (!cancelled) {
          setRenderState({
            key: renderKey,
            canonicalSource: source,
            svg: null,
            error: formatMermaidError(err),
          });
        }
      });

    return () => {
      cancelled = true;
    };
  }, [trimmed, source, themeKey, renderKey, cachedSvg, enabled, inView]);

  // Keep displaying the previous SVG for the same canonical source while a
  // theme switch or semantic-diff toggle re-renders (prevents height collapse).
  const activeSvg =
    cachedSvg ??
    (renderState.key === renderKey || renderState.canonicalSource === source
      ? renderState.svg
      : null);
  const activeError =
    cachedSvg !== null ? null : renderState.key === renderKey ? renderState.error : null;

  const showingSource = mode === "source" || activeError !== null;

  useEffect(() => {
    onSourceVisibilityChange?.(showingSource);
  }, [onSourceVisibilityChange, showingSource]);

  const handleCopy = useCallback(() => {
    if (typeof navigator === "undefined" || !navigator.clipboard?.writeText) return;
    void navigator.clipboard.writeText(source).then(() => {
      setCopied(true);
    });
  }, [source]);

  useEffect(() => {
    if (!copied) return undefined;
    const timer = setTimeout(() => setCopied(false), 1600);
    return () => clearTimeout(timer);
  }, [copied]);

  const handleExpand = useCallback(() => {
    if (!activeSvg) return;
    openLightbox({
      svgHtml: activeSvg,
      title: title || "Mermaid diagram",
      alt: title || "Mermaid diagram",
    });
  }, [activeSvg, title]);

  const handleDownloadSvg = useCallback(() => {
    if (!activeSvg) return;
    downloadSvgFile(activeSvg, title || "mermaid-diagram");
  }, [activeSvg, title]);

  const panZoom = usePanZoom({
    enabled: Boolean(activeSvg) && !showingSource,
    wheelMode: "ctrl-only",
    panWhenUnzoomed: false,
    syncGroup,
    resetKey: source.trim(),
  });

  const handleSvgClick = useCallback(
    (e: React.MouseEvent<HTMLDivElement>) => {
      if (!onSelectSourceLine) return;
      if (panZoom.consumeDrag()) return;
      // Don't hijack link clicks inside diagrams.
      if (e.target instanceof Element && e.target.closest("a[href]")) return;
      const hit = resolveMermaidClickLine(e.target, source);
      if (hit) {
        onSelectSourceLine(hit.line);
      }
    },
    [onSelectSourceLine, panZoom, source],
  );

  const svgMarkup = useMemo(
    () => (activeSvg ? { __html: scopeSvgIds(activeSvg, `mmd-${instanceId}`) } : null),
    [activeSvg, instanceId],
  );

  return (
    <div
      ref={rootRef}
      data-mermaid-diagram=""
      data-mermaid-state={activeError ? "error" : activeSvg ? "ready" : "loading"}
      className={containerRecipe({
        spacing,
        attachedSource: externalSource && showingSource,
      })}
    >
      {showToolbar && (
        <div className={headerClass}>
          <div className={labelGroupClass}>
            <span className={titleClass}>{title || "Mermaid"}</span>
          </div>
          <div className={actionsClass}>
            {showSourceToggle && !activeError && (
              <Segmented<MermaidViewMode>
                value={mode}
                onValueChange={setMode}
                options={VIEW_OPTIONS}
                size="mini"
                aria-label="Mermaid view mode"
              />
            )}
            {!showingSource && (
              <>
                <Tooltip content="Zoom out">
                  <IconButton
                    variant="ghost"
                    size="xs"
                    disabled={!activeSvg}
                    onClick={panZoom.zoomOut}
                    aria-label="Zoom out diagram"
                    icon={<ZoomOut size={12} aria-hidden="true" />}
                  />
                </Tooltip>
                <span data-mermaid-zoom="" className={zoomReadoutClass}>
                  {panZoom.zoomPercent}%
                </span>
                <Tooltip content="Zoom in">
                  <IconButton
                    variant="ghost"
                    size="xs"
                    disabled={!activeSvg}
                    onClick={panZoom.zoomIn}
                    aria-label="Zoom in diagram"
                    icon={<ZoomIn size={12} aria-hidden="true" />}
                  />
                </Tooltip>
                <Tooltip content="Reset zoom">
                  <IconButton
                    variant="ghost"
                    size="xs"
                    disabled={!activeSvg || !panZoom.isTransformed}
                    onClick={panZoom.reset}
                    aria-label="Reset diagram zoom"
                    icon={<RotateCcw size={12} aria-hidden="true" />}
                  />
                </Tooltip>
                <Tooltip content="Download SVG">
                  <IconButton
                    variant="ghost"
                    size="xs"
                    disabled={!activeSvg}
                    onClick={handleDownloadSvg}
                    aria-label="Download Mermaid SVG"
                    icon={<Download size={12} aria-hidden="true" />}
                  />
                </Tooltip>
              </>
            )}
            <Tooltip content={copied ? "Copied" : "Copy Mermaid source"}>
              <IconButton
                variant="ghost"
                size="xs"
                onClick={handleCopy}
                aria-label="Copy Mermaid source"
                icon={
                  copied ? (
                    <Check size={12} aria-hidden="true" />
                  ) : (
                    <Copy size={12} aria-hidden="true" />
                  )
                }
              />
            </Tooltip>
            {!showingSource && (
              <Tooltip content="Expand diagram">
                <IconButton
                  variant="ghost"
                  size="xs"
                  disabled={!activeSvg}
                  onClick={handleExpand}
                  aria-label="Expand Mermaid diagram"
                  icon={<Maximize2 size={12} aria-hidden="true" />}
                />
              </Tooltip>
            )}
          </div>
        </div>
      )}

      {activeError && (
        <div role="alert" data-mermaid-error="" className={errorBannerClass}>
          <TriangleAlert size={13} className={errorIconClass} aria-hidden="true" />
          <span>Unable to render Mermaid diagram: {activeError}</span>
        </div>
      )}

      {!showingSource && svgMarkup && (
        <div
          ref={panZoom.viewportRef}
          data-mermaid-svg=""
          data-pan-state="idle"
          className={canvasRecipe({ compact })}
          onPointerDown={panZoom.onPointerDown}
          onDoubleClick={panZoom.onDoubleClick}
        >
          <div
            ref={panZoom.contentRef}
            data-mermaid-stage=""
            className={svgStageRecipe({ interactive: Boolean(onSelectSourceLine) })}
            onClick={onSelectSourceLine ? handleSvgClick : undefined}
            dangerouslySetInnerHTML={svgMarkup}
          />
        </div>
      )}

      {!showingSource && !svgMarkup && (
        <div data-mermaid-loading="" className={loadingRecipe({ compact })}>
          <Spinner size="sm" />
          <span>Rendering diagram…</span>
        </div>
      )}

      {showingSource && !externalSource && (
        <pre data-mermaid-source="" className={inlineSourceClass}>
          <code>{source}</code>
        </pre>
      )}
    </div>
  );
});
