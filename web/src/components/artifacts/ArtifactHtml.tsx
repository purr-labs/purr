// An HTML artifact (spec §5.6): Source shows the author's HTML as text; Preview runs it in a
// sandboxed frame (`sandbox="allow-scripts"`, never `allow-same-origin`) served by the frame route
// under its own CSP. The frame is mounted only in Preview, so the helper the route adds is never
// shown as the author's code. Its messages are untrusted (`parseFrameMessage`): a link to a file
// in this PR's diff navigates purr; any other, a file the diff doesn't show or another PR
// included, waits for a click on the parent-owned strip (`frameLinkAction`), which keeps the first
// link until it is acted on or dismissed; nothing else navigates the frame or purr. A frame that
// loads again without its document answering for itself navigated itself, and is replaced.
// A search result opens in Source, the text that was searched, whatever the setting says. What was
// searched for stays out of the frame: its document may send on whatever it is told.

import {
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
  type RefObject,
} from "react";
import { Code, Eye, Maximize2, Settings } from "lucide-react";
import { css, cva } from "styled-system/css";
import { MAX_HIGHLIGHT_SNIPPET_CHARS } from "@purr/api-types";

import {
  Button,
  EmptyState,
  IconButton,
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
import { artifactFind, sourcePlace } from "../../lib/artifactFind.ts";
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
import { ArtifactMatches, useArtifactFindHost, useAwaitedPlace } from "./useArtifactFind.tsx";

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

/**
 * The link strip: a contained prompt above the frame, its own box rather than a band, so it reads
 * as one question with its answers wherever it sits (the reader card, the Expand sheet).
 */
const stripClass = css({
  display: "flex",
  flexDirection: "column",
  gap: "2",
  padding: "3",
  borderWidth: "1px",
  borderStyle: "solid",
  borderColor: "border.muted",
  borderRadius: "card",
  background: "bg.sunken",
});

/**
 * The full destination, as data: a long unbroken URL wraps inside the strip and is never clipped
 * or elided. Past a few lines it scrolls in place, so the answers below stay in view, in the Expand
 * sheet's fixed height too.
 */
const stripUrlClass = css({
  fontFamily: "mono",
  fontSize: "code",
  color: "text",
  overflowWrap: "anywhere",
  maxHeight: "[6lh]",
  overflowY: "auto",
});

/** The answers, right-aligned, Dismiss first and Open last, wrapping as a group. */
const stripActionsClass = css({
  display: "flex",
  flexWrap: "wrap",
  justifyContent: "flex-end",
  gap: "2",
});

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
const HtmlSource = ({
  source,
  fingerprint,
  scrollerRef,
}: {
  source: string;
  fingerprint: string;
  scrollerRef: RefObject<HTMLElement | null>;
}): ReactNode => {
  const rootRef = useRef<HTMLDivElement>(null);
  useArtifactFindHost({
    rootRef,
    scrollerRef,
    fingerprint,
    locate: (place, _root, blocks) => sourcePlace(source, place, blocks),
  });
  const lines = useSnippetHighlight(
    source.length <= MAX_HIGHLIGHT_SNIPPET_CHARS ? "html" : null,
    source,
  );
  // One object per text: React writes the text again for a new one, equal or not.
  const html = useMemo(
    () => (lines === null ? null : { __html: lines.map((line) => sanitizeHtml(line)).join("\n") }),
    [lines],
  );
  if (!hasText(source)) return <EmptyState compact>This artifact is empty.</EmptyState>;
  return (
    <>
      <div ref={rootRef} className="comment-body">
        {html === null ? (
          <pre data-artifact-source="" className={sourceClass}>
            <code>{source}</code>
          </pre>
        ) : (
          <pre data-artifact-source="" data-highlighted="" className={sourceClass}>
            {/* Server-highlighted role spans, sanitized; the highlighter escapes the author's text. */}
            <code dangerouslySetInnerHTML={html} />
          </pre>
        )}
      </div>
      <ArtifactMatches root={rootRef} />
    </>
  );
};

/** How long a document has to answer the ping after an extra `load`. */
const PING_TIMEOUT_MS = 1_000;

/** A ping awaiting its pong, and the timer that gives up on it. */
interface PendingPing {
  readonly n: string;
  readonly timer: ReturnType<typeof setTimeout>;
}

/** Drops the ping awaiting its pong, if any. */
const clearPing = (ping: { current: PendingPing | null }): void => {
  if (ping.current !== null) clearTimeout(ping.current.timer);
  ping.current = null;
};

/**
 * The frame, guarded. A `load` after the first may be WebKit's for a same-document navigation (a
 * `#part` link, `location.hash`), so the frame's document is asked: purr pings it, and its helper
 * answers with the nonce of its first hello. That hello may still be in flight when both loads
 * arrive (a page that moves to a `#part` as it starts), and it is delivered before the pong. No
 * matching answer within `PING_TIMEOUT_MS` means the document navigated itself: the frame is
 * unmounted (its `src` reset) and the notice offers Reload, which mounts it afresh. A notice, not the wall: the app's `frame-src 'self'` keeps
 * external pages out (spec §5.6). Keyed by its `src` by the caller, so a new token starts afresh.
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
  /** The nonce of the document this frame mounted with, from its helper's hello. */
  const nonce = useRef<string | null>(null);
  const ping = useRef<PendingPing | null>(null);
  // A layout effect, so the listener is there before the frame can load and say hello.
  useLayoutEffect(() => {
    const listener = (event: MessageEvent): void => {
      const message = parseFrameMessage(event, frameRef.current?.contentWindow ?? null);
      if (message === null) return;
      if (message.type === "scheme") setDocumentScheme(message.scheme);
      // The first hello names the document. A later one is no new document (that would load):
      // it is the helper run again in this one, as a page that re-inserts its scripts does.
      else if (message.type === "hello") nonce.current ??= message.nonce;
      else if (
        message.type === "pong" &&
        ping.current?.n === message.n &&
        message.nonce === nonce.current
      ) {
        clearPing(ping);
      }
    };
    window.addEventListener("message", listener);
    return () => {
      window.removeEventListener("message", listener);
      clearPing(ping);
    };
  }, [frameRef]);
  const backdrop = documentScheme === colorScheme ? "none" : documentScheme;
  if (navigatedAway) {
    return (
      <EmptyState>
        <span>This artifact tried to navigate away</span>
        <Button
          size="sm"
          onClick={() => {
            loads.current = 0;
            nonce.current = null;
            setDocumentScheme("light");
            setNavigatedAway(false);
            setGeneration((value) => value + 1);
          }}
        >
          Reload
        </Button>
      </EmptyState>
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
      onLoad={(event) => {
        loads.current += 1;
        if (loads.current === 1) return;
        clearPing(ping);
        const n = crypto.randomUUID();
        const timer = setTimeout(() => {
          ping.current = null;
          setNavigatedAway(true);
        }, PING_TIMEOUT_MS);
        ping.current = { n, timer };
        // Opaque-origin frame: no origin to name. `n` is no secret; the nonce answers it.
        event.currentTarget.contentWindow?.postMessage({ type: "purr-artifact-ping", n }, "*");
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
 * "This artifact links to {href}" with Dismiss and Open: the only way a frame's link leaves this
 * PR's diff. When purr can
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
  <div
    role="group"
    aria-label="Link from the artifact"
    data-artifact-link-strip=""
    className={stripClass}
  >
    <Text as="span" size="caption" tone="muted">
      This artifact links to
    </Text>
    <span className={stripUrlClass}>{href}</span>
    <span className={stripActionsClass}>
      <Button variant="ghost" size="sm" onClick={onDone}>
        Dismiss
      </Button>
      {inPurr !== null && (
        <Button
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
      <Button
        size="sm"
        onClick={() => {
          openInBrowser(href);
          onDone();
        }}
      >
        Open
      </Button>
    </span>
  </div>
);

export const ArtifactHtml = ({
  name,
  source,
  fingerprint,
  fromSearch,
  previewToken,
  onClose,
  onReload,
  scrollerRef,
}: {
  name: string;
  source: string;
  /** The version's. */
  fingerprint: string;
  /** A search result opened it. */
  fromSearch: boolean;
  previewToken: string;
  /** Closes the reader: a frame's Escape when no expanded preview is open. */
  onClose: () => void;
  /**
   * Reads this version's content again (the reader's `refetch`): the server stores the version
   * again and answers a token for it. Resolves once the read has settled, saying whether it failed.
   */
  onReload: () => Promise<{ isError: boolean }>;
  /** The reader's scroller. */
  scrollerRef: RefObject<HTMLElement | null>;
}): ReactNode => {
  const previewByDefault = useUi((state) => state.artifactPreviewByDefault);
  const defaultView: HtmlView = previewByDefault ? "preview" : "source";
  const [view, setView] = useState<HtmlView>(fromSearch ? "source" : defaultView);
  const [expanded, setExpanded] = useState(false);
  // Opened again another way, it follows the setting again (adjusting state while rendering).
  const [wasFromSearch, setWasFromSearch] = useState(fromSearch);
  if (wasFromSearch !== fromSearch) {
    setWasFromSearch(fromSearch);
    if (!fromSearch) setView(defaultView);
  }
  const awaited = useAwaitedPlace(fingerprint) !== null;
  if (awaited && view !== "source") setView("source");
  if (awaited && expanded) setExpanded(false);
  const chooseView = (next: HtmlView): void => {
    // The find bar is for Source's text.
    if (next === "preview") artifactFind.leave();
    setView(next);
  };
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
    // The liveness messages are the frame's own business (`GuardedFrame`).
    if (message.type !== "link") return;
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
      <EmptyState>
        {preview.state === "unavailable" ? (
          <span>The preview isn't available for this version</span>
        ) : (
          <>
            <span>This preview expired</span>
            <Button size="sm" disabled={preview.state === "reloading"} onClick={reload}>
              Reload
            </Button>
          </>
        )}
      </EmptyState>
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
            onValueChange={chooseView}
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
          <HtmlSource source={source} fingerprint={fingerprint} scrollerRef={scrollerRef} />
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
