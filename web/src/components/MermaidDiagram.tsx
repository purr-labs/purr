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
import { Check, Copy, Maximize2, TriangleAlert } from "lucide-react";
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
    overflowX: "auto",
    background: "bg",
    "& svg": {
      display: "block",
      maxWidth: "full",
      height: "auto",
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

const loadingClass = css({
  display: "flex",
  alignItems: "center",
  justifyContent: "center",
  gap: "2",
  padding: "6",
  fontSize: "caption",
  color: "text.muted",
  background: "bg",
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
  /** Raw Mermaid diagram source. */
  source: string;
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
}

interface RenderState {
  key: string;
  svg: string | null;
  error: string | null;
}

export const MermaidDiagram = memo(function MermaidDiagram({
  source,
  title,
  enabled = true,
  compact = false,
  spacing = "prose",
  showToolbar = true,
  showSourceToggle = true,
  externalSource = false,
  onSourceVisibilityChange,
}: MermaidDiagramProps): ReactNode {
  const effective = useTheme((s) => s.effective);
  const lightFamily = useTheme((s) => s.lightFamily);
  const darkFamily = useTheme((s) => s.darkFamily);
  const family = familyFor(effective, lightFamily, darkFamily);
  const instanceId = useId();

  const themeKey = useMemo<MermaidThemeKey>(() => ({ effective, family }), [effective, family]);
  const trimmed = source.trim();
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
      setRenderState({ key: renderKey, svg: null, error: "Empty Mermaid diagram" });
      return undefined;
    }
    if (cachedSvg !== null) {
      setRenderState((prev) =>
        prev.key === renderKey && prev.svg === cachedSvg && prev.error === null
          ? prev
          : { key: renderKey, svg: cachedSvg, error: null },
      );
      return undefined;
    }
    if (!enabled || !inView) return undefined;

    let cancelled = false;
    void renderMermaidDiagram(trimmed, themeKey)
      .then((svg) => {
        if (!cancelled) {
          setRenderState({ key: renderKey, svg, error: null });
        }
      })
      .catch((err: unknown) => {
        if (!cancelled) {
          setRenderState({ key: renderKey, svg: null, error: formatMermaidError(err) });
        }
      });

    return () => {
      cancelled = true;
    };
  }, [trimmed, themeKey, renderKey, cachedSvg, enabled, inView]);

  const activeSvg = cachedSvg ?? (renderState.key === renderKey ? renderState.svg : null);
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
            {activeSvg && !showingSource && (
              <Tooltip content="Expand diagram">
                <IconButton
                  variant="ghost"
                  size="xs"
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
          data-mermaid-svg=""
          className={canvasRecipe({ compact })}
          dangerouslySetInnerHTML={svgMarkup}
        />
      )}

      {!showingSource && !svgMarkup && (
        <div data-mermaid-loading="" className={loadingClass}>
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
