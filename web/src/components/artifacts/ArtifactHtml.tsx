// An HTML artifact (spec §5.6): Source shows the author's HTML as text; Preview runs it in a
// sandboxed frame (`sandbox="allow-scripts"`, never `allow-same-origin`) served by the frame route
// under its own CSP. The frame is mounted only in Preview, so the helper the route adds is never
// shown as the author's code. Its messages are untrusted (`parseFrameMessage`): a link to a file
// in this PR's diff navigates purr; any other, a file the diff doesn't show or another PR
// included, waits for a click on the parent-owned strip (`frameLinkAction`), which keeps the first
// link until it is acted on or dismissed; nothing else navigates the frame or purr. A frame that
// loads a second time navigated itself, and is replaced.

import { useEffect, useId, useMemo, useRef, useState, type ReactNode, type RefObject } from "react";
import { Code, Eye, Maximize2, Settings } from "lucide-react";
import { css, cva } from "styled-system/css";
import { MAX_HIGHLIGHT_SNIPPET_CHARS } from "@purr/api-types";

import {
  Button,
  EmptyState,
  IconButton,
  Notice,
  Popover,
  Segmented,
  type SegmentedOption,
  Sheet,
  SheetHead,
  Spacer,
  Text,
  Toggle,
} from "@/ui";
import {
  FRAME_ALLOW,
  frameLinkAction,
  hasText,
  parseFrameMessage,
  type ColorScheme,
  type FrameLinkAction,
} from "../../lib/artifacts.ts";
import { openInBrowser } from "../../lib/openInBrowser.ts";
import { sanitizeHtml } from "../../lib/sanitizeHtml.ts";
import { useSnippetHighlight } from "../../lib/useSnippetHighlight.ts";
import { useCommentLinkContext } from "../../queries.ts";
import { artifactFrameUrl } from "../../queries/artifacts.ts";
import { useRoutedPr } from "../../queries/session.ts";
import { setArtifactPreviewByDefault, useUi } from "../../store.ts";
import { useTheme } from "../../theme.ts";
import { followCommentLinkTarget } from "../RenderedMarkdown.tsx";
import { cardToolbarClass, cardToolbarRowClass } from "./artifactCardStyles.ts";

type HtmlView = "source" | "preview";

const VIEW_OPTIONS: ReadonlyArray<SegmentedOption<HtmlView>> = [
  { value: "source", label: "Source", icon: <Code size={14} aria-hidden="true" /> },
  { value: "preview", label: "Preview", icon: <Eye size={14} aria-hidden="true" /> },
];

/**
 * In the reader card, under its toolbar row, the HTML lays out its own padding: the strip and
 * Source are padded, Preview's frame spans the card's full inner width.
 */
const paddedClass = css({ padding: "3" });

const rowClass = css({ display: "flex", flexWrap: "wrap", alignItems: "center", gap: "1" });

/** The strip's question: a long unbroken URL wraps inside the strip rather than overflowing it. */
const stripTextClass = css({ minWidth: "[0]", overflowWrap: "anywhere" });

const settingsClass = css({
  display: "flex",
  flexDirection: "column",
  alignItems: "flex-start",
  gap: "1",
  padding: "3",
  maxWidth: "[18rem]",
});

/**
 * Source's text wraps (spec §5.6). Its surface (background, border, radius, padding, mono at the
 * code size) is rendered Markdown's fenced block: the same `.comment-body pre > code` markup gets
 * the same prose.css rules, so the two cannot drift apart.
 */
const sourceClass = css({ whiteSpace: "pre-wrap", overflowWrap: "anywhere" });

/**
 * Preview's box in the reader: it fills the reader's view, with no auto-height measuring (spec
 * §5.6). The box stays the same node whatever it holds (the frame, the navigate-away notice, or the
 * placeholder while Expand shows the frame), so the reader's scroll extent and scrollTop are
 * unchanged across opening and closing the sheet (0px drift).
 */
const frameBoxClass = css({
  display: "flex",
  flexDirection: "column",
  height: "[70vh]",
});

/**
 * A frame fills its box: Preview's in the reader, or the Expand sheet's body. Its backdrop is the
 * one Chrome paints behind a document whose used colour scheme differs from the frame element's
 * (purr's theme): that scheme's Canvas, opaque. WebKit paints none, so an undeclared document's
 * black text would land on purr's dark panel; purr paints it in every engine (spec §5.6). It sits
 * behind the document, not on its root, so the author's styles (a body background's propagation
 * to the viewport included) are untouched.
 */
const frameRecipe = cva({
  base: {
    display: "block",
    flex: "[1 1 0]",
    width: "full",
    minHeight: "[0]",
    borderWidth: "0",
  },
  variants: {
    backdrop: {
      none: {},
      light: { background: "frameCanvas.light" },
      dark: { background: "frameCanvas.dark" },
    },
  },
});

const framePlaceholderClass = css({
  flex: "[1 1 0]",
  display: "flex",
  alignItems: "center",
  justifyContent: "center",
});

const sheetBodyClass = css({
  flex: "[1 1 0]",
  display: "flex",
  flexDirection: "column",
  gap: "2",
  paddingBlock: "3",
  paddingInline: "5.5",
  minHeight: "[0]",
});

/** Source: highlighted within the snippet limit, plain wrapped text above it (spec §5.6). */
const HtmlSource = ({ source }: { source: string }): ReactNode => {
  const lines = useSnippetHighlight(
    source.length <= MAX_HIGHLIGHT_SNIPPET_CHARS ? "html" : null,
    source,
  );
  const html = useMemo(
    () => (lines === null ? null : lines.map((line) => sanitizeHtml(line)).join("\n")),
    [lines],
  );
  if (!hasText(source)) return <EmptyState compact>This artifact is empty.</EmptyState>;
  return (
    <div className="comment-body">
      {html === null ? (
        <pre data-artifact-source="" className={sourceClass}>
          <code>{source}</code>
        </pre>
      ) : (
        <pre data-artifact-source="" data-highlighted="" className={sourceClass}>
          {/* Server-highlighted role spans, sanitized; the highlighter escapes the author's text. */}
          <code dangerouslySetInnerHTML={{ __html: html }} />
        </pre>
      )}
    </div>
  );
};

/**
 * The frame, guarded: a second `load` means the document navigated itself, so the frame is
 * unmounted (its `src` reset) and the notice offers Reload, which mounts it afresh. Keyed by its
 * `src` by the caller, so a new token starts a new count.
 */
const GuardedFrame = ({
  src,
  title,
  frameRef,
}: {
  src: string;
  title: string;
  frameRef: RefObject<HTMLIFrameElement | null>;
}): ReactNode => {
  const colorScheme = useTheme((state) => state.effective);
  const [generation, setGeneration] = useState(0);
  const [navigatedAway, setNavigatedAway] = useState(false);
  // The document's used scheme, as its helper reports it; light until then (most declare none),
  // so a dark-capable document drops the backdrop once it reports.
  const [documentScheme, setDocumentScheme] = useState<ColorScheme>("light");
  const loads = useRef(0);
  useEffect(() => {
    const listener = (event: MessageEvent): void => {
      const message = parseFrameMessage(event, frameRef.current?.contentWindow ?? null);
      if (message?.type === "scheme") setDocumentScheme(message.scheme);
    };
    window.addEventListener("message", listener);
    return () => window.removeEventListener("message", listener);
  }, [frameRef]);
  const backdrop = documentScheme === colorScheme ? "none" : documentScheme;
  if (navigatedAway) {
    return (
      <Notice>
        <span className={rowClass}>
          This artifact tried to navigate away
          <span aria-hidden="true">·</span>
          <Button
            variant="ghost"
            size="sm"
            onClick={() => {
              loads.current = 0;
              setDocumentScheme("light");
              setNavigatedAway(false);
              setGeneration((value) => value + 1);
            }}
          >
            Reload
          </Button>
        </span>
      </Notice>
    );
  }
  return (
    <iframe
      key={generation}
      ref={frameRef}
      sandbox="allow-scripts"
      allow={FRAME_ALLOW}
      referrerPolicy="no-referrer"
      title={title}
      src={src}
      className={frameRecipe({ backdrop })}
      data-frame-backdrop={backdrop === "none" ? undefined : backdrop}
      // A per-render value, so on the element: the artifact's `prefers-color-scheme` follows purr's
      // theme, and a theme change reaches an open frame without reloading it (spec §5.6).
      style={{ colorScheme }}
      onLoad={() => {
        loads.current += 1;
        if (loads.current > 1) setNavigatedAway(true);
      }}
    />
  );
};

type StripState = Omit<Extract<FrameLinkAction, { kind: "strip" }>, "kind">;

/**
 * The preview as its frame route answers it: `live`; `expired`, its page saying the version left
 * the server's store, with Reload offered; `reloading`, while Reload reads the content again;
 * `unavailable`, expired again after a Reload before its frame loaded live (a version whose page
 * is always evicted would expire again, so Reload is not offered twice). `reloads` counts Reloads
 * since the last live load.
 */
type PreviewState = "live" | "expired" | "reloading" | "unavailable";

/**
 * "Open {href}? · Open · Dismiss": the only way a frame's link leaves this PR's diff. When purr can
 * open the link itself (another PR, or a file at one of this PR's commits that the diff doesn't
 * show), "Open in purr" too. Each acts only on its click; the full destination is shown, and it is
 * the one that opens: the strip's link does not change while it shows.
 */
const LinkStrip = ({
  strip: { href, inPurr },
  onOpenInPurr,
  onDone,
}: {
  strip: StripState;
  onOpenInPurr: () => void;
  onDone: () => void;
}): ReactNode => (
  <Notice>
    <span className={rowClass}>
      <span className={stripTextClass}>Open {href}?</span>
      <Button
        variant="ghost"
        size="sm"
        onClick={() => {
          openInBrowser(href);
          onDone();
        }}
      >
        Open
      </Button>
      {inPurr !== null && (
        <Button
          variant="ghost"
          size="sm"
          onClick={() => {
            onOpenInPurr();
            followCommentLinkTarget(inPurr);
            onDone();
          }}
        >
          Open in purr
        </Button>
      )}
      <Button variant="ghost" size="sm" onClick={onDone}>
        Dismiss
      </Button>
    </span>
  </Notice>
);

export const ArtifactHtml = ({
  name,
  source,
  previewToken,
  onClose,
  onReload,
}: {
  name: string;
  source: string;
  previewToken: string;
  /** Closes the reader: a frame's Escape when no expanded preview is open. */
  onClose: () => void;
  /**
   * Reads this version's content again (the reader's `refetch`): the server stores the version
   * again and answers a token for it. Resolves once the read has settled, saying whether it failed.
   */
  onReload: () => Promise<{ isError: boolean }>;
}): ReactNode => {
  const previewByDefault = useUi((state) => state.artifactPreviewByDefault);
  const [view, setView] = useState<HtmlView>(() => (previewByDefault ? "preview" : "source"));
  const [expanded, setExpanded] = useState(false);
  const [strip, setStrip] = useState<StripState | null>(null);
  const [preview, setPreview] = useState<{ state: PreviewState; reloads: number }>({
    state: "live",
    reloads: 0,
  });
  const descriptionId = useId();
  const pr = useRoutedPr();
  const linkContext = useCommentLinkContext();
  const inlineFrame = useRef<HTMLIFrameElement | null>(null);
  const sheetFrame = useRef<HTMLIFrameElement | null>(null);
  const src = pr === null ? null : artifactFrameUrl(pr, previewToken);
  const title = `Artifact: ${name}`;
  const framed = src !== null && (view === "preview" || expanded);

  // The latest handler, so the listener is added once per mounted frame, not per render.
  const onMessage = useRef<(event: MessageEvent) => void>(() => {});
  onMessage.current = (event) => {
    const message =
      parseFrameMessage(event, inlineFrame.current?.contentWindow ?? null) ??
      parseFrameMessage(event, sheetFrame.current?.contentWindow ?? null);
    if (message === null) return;
    if (message.type === "scheme") {
      // The scheme is the frame's own business (`GuardedFrame`); here it says the page loaded
      // live (only the helper of a real artifact page reports it, never the expired page). A
      // reloaded frame that loaded live has its Reload back: only an expiry before that is the
      // loop the one-Reload limit stops.
      setPreview((now) => (now.reloads === 0 ? now : { ...now, reloads: 0 }));
      return;
    }
    if (message.type === "escape") {
      if (expanded) setExpanded(false);
      else onClose();
      return;
    }
    if (message.type === "expired") {
      setPreview((now) => ({ ...now, state: now.reloads > 0 ? "unavailable" : "expired" }));
      return;
    }
    const action = frameLinkAction(message.href, linkContext);
    if (action.kind === "strip") {
      // A showing strip is never replaced: the address the user read is the one Open opens. A
      // frame could otherwise post a second link just before the click (spec §5.6, S11). Later
      // links are dropped until the strip is acted on or dismissed. An updater, so messages
      // delivered before the next render keep the first, too.
      const next = { href: action.href, inPurr: action.inPurr };
      setStrip((showing) => showing ?? next);
      return;
    }
    // A file in this PR's diff: purr moves the selection there, out from under the expanded
    // preview. Only diff targets are followed without a click (see `frameLinkAction`).
    setExpanded(false);
    followCommentLinkTarget(action.target);
  };
  useEffect(() => {
    if (!framed) return undefined;
    const listener = (event: MessageEvent): void => onMessage.current(event);
    window.addEventListener("message", listener);
    return () => window.removeEventListener("message", listener);
  }, [framed]);

  const reload = (): void => {
    setPreview((now) => ({ ...now, state: "reloading" }));
    // A read that failed counts for nothing: the old token would expire again, so Reload stays.
    void onReload().then(({ isError }) =>
      setPreview((now) =>
        isError ? { ...now, state: "expired" } : { state: "live", reloads: now.reloads + 1 },
      ),
    );
  };
  // In the frame's place, the parent's own words: the expired page is not trusted to say them.
  // The frame is unmounted meanwhile, so the one after Reload is a new load, even when the read
  // answers the same token (it is minted from the version, not per read).
  const previewNotice =
    preview.state === "live" ? null : (
      <Notice>
        {preview.state === "unavailable" ? (
          <span>The preview isn't available for this version</span>
        ) : (
          <span className={rowClass}>
            <span>This preview expired</span>
            <span aria-hidden="true">·</span>
            <Button
              variant="ghost"
              size="sm"
              disabled={preview.state === "reloading"}
              onClick={reload}
            >
              Reload
            </Button>
          </span>
        )}
      </Notice>
    );
  const frameIn = (frameRef: RefObject<HTMLIFrameElement | null>): ReactNode =>
    previewNotice ??
    (src !== null && <GuardedFrame key={src} src={src} title={title} frameRef={frameRef} />);

  const stripNode =
    strip === null ? null : (
      <LinkStrip
        strip={strip}
        onOpenInPurr={() => setExpanded(false)}
        onDone={() => setStrip(null)}
      />
    );

  return (
    <div data-artifact-html="">
      <div className={cardToolbarClass} data-artifact-toolbar="">
        <div className={cardToolbarRowClass}>
          <Segmented
            aria-label="HTML view"
            value={view}
            onValueChange={setView}
            options={VIEW_OPTIONS}
          />
          <Spacer />
          {view === "preview" && (
            <IconButton
              variant="ghost"
              size="sm"
              aria-label="Expand"
              icon={<Maximize2 size={14} />}
              onClick={() => setExpanded(true)}
            />
          )}
          <Popover.Root modal={false}>
            <Popover.Trigger
              render={<Button variant="ghost" size="sm" icon />}
              aria-label="HTML preview settings"
            >
              <Settings size={14} aria-hidden="true" />
            </Popover.Trigger>
            <Popover.Portal>
              <Popover.Positioner side="bottom" align="end" sideOffset={4}>
                <Popover.Popup role="dialog" aria-label="HTML preview settings">
                  <div className={settingsClass}>
                    <Toggle
                      size="sm"
                      pressed={previewByDefault}
                      onPressedChange={setArtifactPreviewByDefault}
                      aria-describedby={descriptionId}
                    >
                      Show preview by default
                    </Toggle>
                    <Text as="span" size="small" tone="muted" id={descriptionId}>
                      Automatically run HTML artifacts when you open them
                    </Text>
                  </div>
                </Popover.Popup>
              </Popover.Positioner>
            </Popover.Portal>
          </Popover.Root>
        </div>
        {/* Its own line under the controls, never squeezed beside them. */}
        <Text as="p" size="small" tone="muted">
          Previewing runs this code, which may send its contents to external sites.
        </Text>
      </div>
      {!expanded && stripNode !== null && <div className={paddedClass}>{stripNode}</div>}
      {view === "source" ? (
        <div className={paddedClass}>
          <HtmlSource source={source} />
        </div>
      ) : (
        <div data-frame-box="" className={frameBoxClass}>
          {expanded ? (
            // One running copy: the inline frame comes back (reloaded) when the sheet closes.
            <div className={framePlaceholderClass}>
              <Text as="p" size="small" tone="muted">
                Showing in the expanded preview
              </Text>
            </div>
          ) : (
            frameIn(inlineFrame)
          )}
        </div>
      )}
      <Sheet
        open={expanded}
        onOpenChange={setExpanded}
        variant="large"
        backdrop
        trap="manual"
        aria-label={`HTML preview: ${name}`}
      >
        <SheetHead title={`HTML preview: ${name}`} onClose={() => setExpanded(false)} />
        <div className={sheetBodyClass}>
          <Text as="p" size="small" tone="muted">
            If keyboard focus becomes trapped, use your browser's focus-navigation shortcut (usually
            F6) to leave the preview.
          </Text>
          {expanded && stripNode}
          {frameIn(sheetFrame)}
        </div>
      </Sheet>
    </div>
  );
};
