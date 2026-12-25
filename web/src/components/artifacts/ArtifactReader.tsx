// The open artifact (spec §5.2, §5.4): who added it and when on one line above the scroller, with
// the find bar a search result opened under it, then one card: its version and relation to the
// displayed commit with Copy contents and a ⋯ menu, the notices (missing evidence, View latest
// version (B5), a newer push), the content's own toolbar, and the content. The server decides
// every relation and version; the reader words them.

import {
  memo,
  useCallback,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type KeyboardEvent,
  type ReactNode,
  type RefObject,
} from "react";
import { Copy, Ellipsis, ExternalLink, GitCommitHorizontal, Link2 } from "lucide-react";
import { css, sva } from "styled-system/css";
import {
  ARTIFACT_VERSION_GONE_CODE,
  type ArtifactSummary,
  type ArtifactsPayload,
  type SessionPayload,
} from "@purr/api-types";

import { Button, Chip, ChipButton, EmptyState, IconButton, Menu, Notice } from "@/ui";
import { selectCommit } from "../../actions.ts";
import { ApiError, incarnationOf } from "../../api.ts";
import {
  hasText,
  headRelation,
  missingEvidence,
  newerPushSentence,
  shortOid,
  type OpenArtifact,
  type ShownVersion,
} from "../../lib/artifacts.ts";
import { artifactFind } from "../../lib/artifactFind.ts";
import { copyToClipboard } from "../../lib/clipboard.ts";
import { openInBrowser } from "../../lib/openInBrowser.ts";
import { onScrollInput } from "../../lib/paneFind.ts";
import { sessionHasCommit } from "../../lib/scope.ts";
import { useArtifactContent, useArtifactListsFetching } from "../../queries/artifacts.ts";
import { useSessionFlag } from "../../queries/session.ts";
import { toast, useUi } from "../../store.ts";
import { PaneFindBar } from "../PaneFindBar.tsx";
import { LoadingLine } from "../Spinner.tsx";
import { ArtifactByline } from "./ArtifactList.tsx";
import { ArtifactHtml } from "./ArtifactHtml.tsx";
import { ArtifactMarkdown } from "./ArtifactMarkdown.tsx";
import { useShownVersion } from "./useShownVersion.ts";

const readerRecipe = sva({
  slots: [
    "reader",
    "byline",
    "scroller",
    "card",
    "head",
    "version",
    "relation",
    "headActions",
    "notice",
    "toolbarSlot",
    "content",
  ],
  base: {
    // The byline above, fixed, the find bar while it is open, and the scroller under them taking the
    // rest of the panel's height.
    reader: {
      flex: "[1 1 0]",
      minHeight: "[0]",
      display: "flex",
      flexDirection: "column",
    },
    // One line at a fixed height, whatever it holds (a bot badge included), so switching
    // artifacts never moves the card below it.
    byline: {
      flex: "none",
      height: "[18px]",
      lineHeight: "[18px]",
      // The room between it and what follows.
      boxSizing: "content-box",
      paddingBottom: "2",
      paddingInline: "4",
      fontSize: "small",
      color: "text.muted",
      whiteSpace: "nowrap",
      overflow: "hidden",
      textOverflow: "ellipsis",
    },
    scroller: {
      flex: "[1 1 0]",
      minHeight: "[0]",
      overflowY: "auto",
      // It takes the focus only as the find bar closes, so that its keys scroll.
      outline: "[none]",
      paddingInline: "4",
      paddingBottom: "4",
    },
    card: {
      borderWidth: "1px",
      borderStyle: "solid",
      borderColor: "border",
      borderRadius: "card",
      background: "bg",
    },
    head: {
      display: "flex",
      alignItems: "center",
      gap: "2",
      minHeight: "[36px]",
      paddingInline: "3",
      paddingBlock: "1",
      background: "bg.raised",
      borderTopRadius: "card",
      borderBottomWidth: "1px",
      borderBottomStyle: "solid",
      borderBottomColor: "hairline",
    },
    version: {
      flex: "none",
      fontWeight: "semibold",
    },
    relation: {
      flex: "[1 1 auto]",
      minWidth: "[0]",
      display: "flex",
      flexWrap: "wrap",
      alignItems: "center",
      justifyContent: "flex-end",
      columnGap: "1",
      fontSize: "small",
      color: "text.muted",
      // Words from another scope's list, or the version a pending swap replaces.
      "&[data-stale]": { opacity: "[0.55]" },
    },
    headActions: {
      flex: "none",
      display: "flex",
      alignItems: "center",
      gap: "1",
    },
    notice: {
      display: "flex",
      flexWrap: "wrap",
      alignItems: "center",
      columnGap: "1",
      paddingInline: "3",
      paddingBlock: "1.5",
      fontSize: "small",
      color: "text.muted",
      overflowWrap: "anywhere",
      borderBottomWidth: "1px",
      borderBottomStyle: "solid",
      borderBottomColor: "hairline",
      "&[data-stale]": { opacity: "[0.55]" },
    },
    // A Markdown artifact's toolbar row, portalled in by the content: no box of its own.
    toolbarSlot: {
      display: "contents",
    },
    content: {
      minWidth: "[0]",
      // The previous version, still shown while the new one renders behind the diff.
      "&[data-stale]": { opacity: "[0.55]" },
    },
  },
  variants: {
    // Markdown, the states and notices are padded; an HTML artifact lays out its own toolbar
    // and padding, so its preview's frame spans the card's full inner width.
    body: {
      padded: { content: { padding: "3" } },
      flush: {
        content: {
          borderBottomRadius: "card",
          overflow: "hidden",
        },
      },
    },
  },
  defaultVariants: { body: "padded" },
});

const classes = readerRecipe();
const flushClasses = readerRecipe({ body: "flush" });

const noticeRowClass = css({
  display: "flex",
  flexWrap: "wrap",
  alignItems: "center",
  gap: "1",
});

const commitIconClass = css({ flex: "none" });

const menuLayerClass = css({ zIndex: "popoverLayer" });

/** Copies `text` and says how it went, in the words `done` and `failed`. */
const copyWithToast = async (text: string, done: string, failed: string): Promise<void> => {
  const copied = await copyToClipboard(text);
  toast(copied ? done : failed);
};

/** "{text} · Open on GitHub", the button only when GitHub gave the artifact a page. */
const GithubNotice = ({ text, webUrl }: { text: string; webUrl: string | null }): ReactNode => (
  <Notice>
    <span className={noticeRowClass}>
      {text}
      {webUrl !== null && (
        <>
          {" · "}
          <Button variant="ghost" size="sm" onClick={() => openInBrowser(webUrl)}>
            Open on GitHub
          </Button>
        </>
      )}
    </span>
  </Notice>
);

type ContentAnswer = NonNullable<ReturnType<typeof useArtifactContent>["data"]>;

/**
 * A loaded version's raw text, whole however little of it is rendered; null when it has none,
 * an empty or blank body or source included ("This artifact is empty.", `hasText`).
 */
const rawText = (data: ContentAnswer): string | null => {
  const text = data.format === "markdown" ? data.body : data.format === "html" ? data.source : null;
  return hasText(text) ? text : null;
};

/**
 * The body of a loaded version, by its format and size. Memoized on what it shows, so a render of
 * the reader that keeps the version (the scope step's urgent pass) skips the Markdown and frame
 * work entirely (React's `useDeferredValue` pairing).
 */
const ContentBody = memo(function ContentBody({
  data,
  webUrl,
  title,
  size,
  onClose,
  onReload,
  toolbarSlot,
  scrollerRef,
  fromSearch,
}: {
  data: ContentAnswer;
  webUrl: string | null;
  title: string;
  size: number | null;
  onClose: () => void;
  /** Reads the version's content again: an expired HTML preview's recovery. */
  onReload: () => Promise<{ isError: boolean }>;
  /** The card's slot for a Markdown artifact's toolbar row, above the body. */
  toolbarSlot: HTMLElement | null;
  scrollerRef: RefObject<HTMLElement | null>;
  /** A search result opened this version. */
  fromSearch: boolean;
}): ReactNode {
  if (data.format === "unsupported") {
    return <GithubNotice text="This kind of artifact can't be shown here" webUrl={webUrl} />;
  }
  if (data.tooLarge) return <GithubNotice text="Too large to show here" webUrl={webUrl} />;
  if (data.format === "markdown") {
    return !hasText(data.body) ? (
      <EmptyState compact>This artifact is empty.</EmptyState>
    ) : (
      <ArtifactMarkdown
        key={data.fingerprint}
        body={data.body}
        fingerprint={data.fingerprint}
        size={size}
        incarnation={incarnationOf(data)}
        toolbarSlot={toolbarSlot}
        scrollerRef={scrollerRef}
      />
    );
  }
  // A token is minted for every HTML version that is not too large.
  if (data.previewToken === null) {
    return <GithubNotice text="Too large to show here" webUrl={webUrl} />;
  }
  return (
    <ArtifactHtml
      // A new version starts afresh in the view the setting names; the same one keeps its frame.
      key={data.fingerprint}
      name={title}
      source={data.source ?? ""}
      fingerprint={data.fingerprint}
      fromSearch={fromSearch}
      previewToken={data.previewToken}
      onClose={onClose}
      onReload={onReload}
      scrollerRef={scrollerRef}
    />
  );
});

/** "Version N" for the loaded version (never the newest's for older content, S9). */
const versionLabel = (data: ContentAnswer | undefined): string | null => {
  if (data === undefined) return null;
  return data.version === null ? "Version unknown" : `Version ${data.version}`;
};

/** Whether the body is an HTML artifact's own layout (its toolbar, padding and full-width frame). */
const flushBody = (data: ContentAnswer | undefined): boolean =>
  data !== undefined && data.format === "html" && !data.tooLarge && data.previewToken !== null;

/** The head's relation (§5.2, compact): words, a commit chip and its count. */
const HeadRelationView = ({
  version,
  payload,
}: {
  version: ShownVersion;
  payload: ArtifactsPayload;
}): ReactNode => {
  const revision = version.revision;
  const inSession = useSessionFlag(
    useCallback(
      (session: SessionPayload): boolean =>
        revision !== null && sessionHasCommit(session, revision),
      [revision],
    ),
  );
  const { label, commit, reviewable, behind } = headRelation(version, payload, inSession);
  return (
    <>
      {label !== null && <span>{label}</span>}
      {commit !== null && (
        <>
          <GitCommitHorizontal size={14} aria-hidden="true" className={commitIconClass} />
          {reviewable ? (
            <ChipButton
              mono
              aria-label={`Review commit ${shortOid(commit)}`}
              onClick={() => selectCommit(commit)}
            >
              {shortOid(commit)}
            </ChipButton>
          ) : (
            // Not in the session's loaded commits (a newer push, an unknown commit, the head while
            // paging), or the commit under review already: nothing to review.
            <Chip mono>{shortOid(commit)}</Chip>
          )}
        </>
      )}
      {behind !== null && <span>{behind}</span>}
    </>
  );
};

/** Copy artifact link and Open on GitHub, behind ⋯; only for an artifact with a GitHub page. */
const MoreMenu = ({ webUrl }: { webUrl: string }): ReactNode => (
  <Menu.Root modal={false}>
    <Menu.Trigger
      render={<Button variant="ghost" size="sm" icon />}
      aria-label="More artifact actions"
    >
      <Ellipsis size={14} aria-hidden="true" />
    </Menu.Trigger>
    <Menu.Portal>
      <Menu.Positioner side="bottom" align="end" sideOffset={4} className={menuLayerClass}>
        <Menu.Popup aria-label="Artifact actions">
          <Menu.Item
            icon={<Link2 size={14} aria-hidden="true" />}
            label="Copy artifact link"
            onClick={() =>
              void copyWithToast(webUrl, "Artifact link copied", "Could not copy link")
            }
          />
          <Menu.Item
            icon={<ExternalLink size={14} aria-hidden="true" />}
            label="Open on GitHub"
            onClick={() => openInBrowser(webUrl)}
          />
        </Menu.Popup>
      </Menu.Positioner>
    </Menu.Portal>
  </Menu.Root>
);

const ReaderBody = ({
  row,
  open,
  version,
  payload,
  stale,
  busy,
  onClose,
  onShowNewest,
  scrollerRef,
}: {
  /** The open artifact's row, which the list has. */
  row: ArtifactSummary;
  open: OpenArtifact;
  /** The version the reader shows (`useShownVersion`). */
  version: ShownVersion;
  payload: ArtifactsPayload;
  stale: boolean;
  busy: boolean;
  onClose: () => void;
  onShowNewest: (row: ArtifactSummary) => void;
  scrollerRef: RefObject<HTMLElement | null>;
}): ReactNode => {
  // The card's slot for a Markdown artifact's toolbar row, as an element the content portals into.
  const [toolbarSlot, setToolbarSlot] = useState<HTMLElement | null>(null);
  const scope = useUi((state) => state.scope);
  const { which, version: current } = open;
  const swapping = version.fingerprint !== current.fingerprint;
  const query = useArtifactContent(scope, row.key, version.fingerprint);
  const listsFetching = useArtifactListsFetching();
  const { error } = query;
  const data = query.data?.fingerprint === version.fingerprint ? query.data : undefined;
  const { selected, newest, webUrl } = row;
  // Everything that describes the shown version (its relation, the notices and the body) is
  // muted and marked stale while the words come from another scope's list (see `ArtifactList`'s
  // `stale`), or a swap is pending (spec §5.4).
  const muted = stale || swapping;
  const staleMark = muted ? "" : undefined;
  // Missing evidence, or that the commit's version couldn't be loaded (`missingEvidence`).
  const missing = which === "selected" && selected === null ? missingEvidence(row, payload) : null;
  // A newer push's sentence ("… · Refresh to review it"), where the relation's words were before.
  const upstream =
    missing === null && version.relation === "newer-upstream" && version.revision !== null
      ? newerPushSentence(version.revision)
      : null;
  // Only when the row's version is not the newest: a row with no version (missing evidence)
  // already shows its newest, so there is nothing newer to view.
  const newerBar = which !== "newest" && current.fingerprint !== newest.fingerprint;
  // Said at once: whatever the lists name next, it isn't the version that was asked for.
  const pinnedGone =
    which === "pinned" &&
    data === undefined &&
    error instanceof ApiError &&
    error.code === ARTIFACT_VERSION_GONE_CODE;
  useEffect(() => {
    if (pinnedGone) artifactFind.leave();
  }, [pinnedGone]);
  // A result waits for its content: the reader scrolling meanwhile stays where they are.
  const awaited = useSyncExternalStore(
    artifactFind.subscribe,
    () => artifactFind.getSnapshot().destination !== null,
  );
  useEffect(() => {
    const scroller = scrollerRef.current;
    if (!awaited || !scroller) return undefined;
    const listening = new AbortController();
    onScrollInput(scroller, artifactFind.cancelReveal, listening.signal);
    return () => listening.abort();
  }, [awaited, scrollerRef]);
  // The bar moves the text by its height. The reader's line stays where it is, except at the very
  // top, where the bar would then cover what they read.
  const barHeight = useRef(0);
  const onBarHeight = useCallback(
    (height: number): void => {
      const change = height - barHeight.current;
      barHeight.current = height;
      const scroller = scrollerRef.current;
      if (scroller && scroller.scrollTop > 0) scroller.scrollTop += change;
    },
    [scrollerRef],
  );
  const closeFind = useCallback((): void => {
    artifactFind.close();
    // So the keys that scroll the artifact work.
    scrollerRef.current?.focus({ preventScroll: true });
  }, [scrollerRef]);
  const viewLatest = (
    <Button variant="ghost" size="sm" onClick={() => onShowNewest(row)}>
      View latest version
    </Button>
  );
  // The shown version's text: disabled until it loads, absent when the version has none.
  const raw = data === undefined ? undefined : rawText(data);

  let content: ReactNode;
  if (data !== undefined) {
    content = (
      <ContentBody
        data={data}
        webUrl={webUrl}
        title={version.title}
        size={version.size}
        onClose={onClose}
        // TanStack's `refetch` of this version's content (stable for the observer, so the memoized
        // body keeps its props): its new answer carries a token for the version stored again.
        onReload={query.refetch}
        toolbarSlot={toolbarSlot}
        scrollerRef={scrollerRef}
        fromSearch={which === "pinned"}
      />
    );
  } else if (pinnedGone) {
    content = (
      <EmptyState compact>
        <span>The version that matched is no longer available</span>
        {viewLatest}
      </EmptyState>
    );
  } else if (
    error === null ||
    (error instanceof ApiError && error.code === ARTIFACT_VERSION_GONE_CODE && listsFetching)
  ) {
    // A version gone upstream has marked the lists stale; the reader shows what they name next.
    // Lists that settle still naming this version leave the error, with Retry, below.
    content = <LoadingLine text="Loading artifact…" size="sm" inline inset="sm" />;
  } else {
    content = (
      <EmptyState compact>
        <span>Couldn't load this artifact — {error.message}</span>
        <Button onClick={() => void query.refetch()}>Retry</Button>
      </EmptyState>
    );
  }

  return (
    <>
      <div className={classes.byline}>
        <ArtifactByline version={version} strongLogin />
      </div>
      <PaneFindBar
        find={artifactFind}
        label="Find in artifact"
        onClose={closeFind}
        onHeight={onBarHeight}
      />
      <section
        ref={scrollerRef}
        aria-label="Open artifact"
        tabIndex={-1}
        className={classes.scroller}
      >
        <div className={classes.card} data-artifact-card="">
          {/* Not a heading: the title's heading is the switcher's. */}
          <div className={classes.head}>
            <span className={classes.version}>{versionLabel(data)}</span>
            <div className={classes.relation} data-stale={staleMark}>
              <HeadRelationView version={version} payload={payload} />
            </div>
            <div className={classes.headActions}>
              {raw !== null && (
                <IconButton
                  variant="ghost"
                  size="sm"
                  aria-label="Copy contents"
                  icon={<Copy size={14} />}
                  disabled={raw === undefined}
                  onClick={() =>
                    raw !== undefined &&
                    void copyWithToast(raw, "Artifact contents copied", "Could not copy contents")
                  }
                />
              )}
              {webUrl !== null && <MoreMenu webUrl={webUrl} />}
            </div>
          </div>
          {missing !== null && (
            <div className={classes.notice} data-stale={staleMark}>
              {missing}
            </div>
          )}
          {newerBar && !pinnedGone && (
            <div className={classes.notice} data-stale={staleMark}>
              <span className={noticeRowClass}>
                <span>
                  {newest.revision === null
                    ? "A newer version exists (no associated commit)"
                    : `A newer version exists (for ${shortOid(newest.revision)})`}
                </span>
                <span aria-hidden="true">·</span>
                {viewLatest}
              </span>
            </div>
          )}
          {upstream !== null && (
            <div className={classes.notice} data-stale={staleMark}>
              {upstream}
            </div>
          )}
          <span ref={setToolbarSlot} className={classes.toolbarSlot} />
          <div
            className={(flushBody(data) ? flushClasses : classes).content}
            data-artifact-content=""
            data-stale={staleMark}
            aria-busy={busy || swapping || undefined}
          >
            {content}
          </div>
        </div>
      </section>
    </>
  );
};

/**
 * The reader for the open artifact, as `payload` (the list as it stands) has it: a version gone
 * upstream makes the lists read again, and the reader follows what they name; an artifact a whole
 * list no longer has was deleted (one cut short, `truncated`, says only that it couldn't be
 * loaded). `bar`, above it, is handed the title of the version it shows.
 */
export const ArtifactReader = ({
  open,
  payload,
  stale = false,
  busy = false,
  onClose,
  onShowNewest,
  bar,
}: {
  open: OpenArtifact;
  payload: ArtifactsPayload;
  /**
   * `payload` may not describe the scope now (another scope's answer standing in, or an old
   * head's whose refresh failed): everything describing the shown version is muted.
   */
  stale?: boolean;
  /** A placeholder stands in or a read is running: the content is `aria-busy`. */
  busy?: boolean;
  onClose: () => void;
  /** "View latest version", for the open artifact's row. */
  onShowNewest: (row: ArtifactSummary) => void;
  /** The switcher's bar, given the shown version's title: it changes in the content's commit. */
  bar?: (title: string) => ReactNode;
}): ReactNode => {
  const { row } = open;
  const version = useShownVersion(open.key, open.version);
  const scrollerRef = useRef<HTMLElement>(null);
  const deleted = row === undefined;
  useEffect(() => {
    if (deleted) artifactFind.leave();
  }, [deleted]);
  const onKeyDown = (event: KeyboardEvent<HTMLElement>): void => {
    if (event.key !== "Escape" || event.nativeEvent.isComposing) return;
    event.preventDefault();
    event.stopPropagation();
    onClose();
  };
  return (
    <>
      {bar?.(version.title)}
      <div className={classes.reader} onKeyDown={onKeyDown}>
        {row === undefined ? (
          <>
            <div className={classes.byline}>
              <ArtifactByline version={version} strongLogin />
            </div>
            <section ref={scrollerRef} aria-label="Open artifact" className={classes.scroller}>
              <div className={classes.card} data-artifact-card="">
                <div className={classes.content} data-artifact-content="">
                  {/* Absent from a list cut short says nothing: only a whole list says deleted. */}
                  <EmptyState compact>
                    {payload.truncated
                      ? "Couldn't load this artifact."
                      : "This artifact was deleted."}
                  </EmptyState>
                </div>
              </div>
            </section>
          </>
        ) : (
          <ReaderBody
            // Another artifact is another document: its body starts afresh (scroll, Show all, a
            // running frame). The same artifact keeps its body through scope steps, so never key
            // it by version. The bar above is not keyed, so stepping keeps its focus.
            key={row.key}
            row={row}
            open={open}
            version={version}
            payload={payload}
            stale={stale}
            busy={busy}
            onClose={onClose}
            onShowNewest={onShowNewest}
            scrollerRef={scrollerRef}
          />
        )}
      </div>
    </>
  );
};
