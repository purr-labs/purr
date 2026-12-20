// The open artifact (spec §5.2, §5.4): who added it and when on one line above the scroller, then
// one card: its version and relation to the displayed commit with Copy contents and a ⋯ menu,
// the notices (missing evidence, View latest version (B5), a newer push), the content's own
// toolbar, and the content. The server decides every relation and version; the reader words them.

import {
  memo,
  startTransition,
  useCallback,
  useDeferredValue,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactNode,
  type RefObject,
} from "react";
import { Copy, Ellipsis, ExternalLink, GitCommitHorizontal, Link2 } from "lucide-react";
import { css, sva } from "styled-system/css";
import {
  ARTIFACT_VERSION_GONE_CODE,
  type ArtifactSummary,
  type ArtifactVersionRef,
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
  shownVersion,
  type ArtifactWhich,
} from "../../lib/artifacts.ts";
import { copyToClipboard } from "../../lib/clipboard.ts";
import { openInBrowser } from "../../lib/openInBrowser.ts";
import { sessionHasCommit } from "../../lib/scope.ts";
import { useArtifactContent, useArtifactListsFetching } from "../../queries/artifacts.ts";
import { useSessionFlag } from "../../queries/session.ts";
import { toast, useUi } from "../../store.ts";
import { LoadingLine } from "../Spinner.tsx";
import { ArtifactByline } from "./ArtifactList.tsx";
import { ArtifactHtml } from "./ArtifactHtml.tsx";
import { ArtifactMarkdown } from "./ArtifactMarkdown.tsx";

export type { ArtifactWhich };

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
    // The byline above, fixed, and the scroller under it taking the rest of the panel's height.
    reader: {
      flex: "[1 1 0]",
      minHeight: "[0]",
      display: "flex",
      flexDirection: "column",
      gap: "2",
    },
    // One line at a fixed height, whatever it holds (a bot badge included), so switching
    // artifacts never moves the card below it.
    byline: {
      flex: "none",
      height: "[18px]",
      lineHeight: "[18px]",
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
}: {
  data: ContentAnswer;
  webUrl: string | null;
  title: string;
  size: number;
  onClose: () => void;
  /** Reads the version's content again: an expired HTML preview's recovery. */
  onReload: () => Promise<{ isError: boolean }>;
  /** The card's slot for a Markdown artifact's toolbar row, above the body. */
  toolbarSlot: HTMLElement | null;
  scrollerRef: RefObject<HTMLElement | null>;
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
      previewToken={data.previewToken}
      onClose={onClose}
      onReload={onReload}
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
  version: ArtifactVersionRef;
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

/**
 * The version the reader shows for `current` (the version the row names now) of the artifact
 * `key`: `current` itself, except while a swap to it is pending, when it is the version shown
 * before. Here rather than in the reader's keyed body so the switcher's bar, which outlives an
 * artifact switch, takes its title from the same commit as the content.
 */
const useShownVersion = (key: string, current: ArtifactVersionRef): ArtifactVersionRef => {
  // The version the row names now (`current`), and the one the reader shows (`shown`).
  //
  // Why an effect plus a transition (AGENTS.md §7's written reason): spec §7 keeps artifacts off
  // the diff's critical path. Measured on `artifacts-commit-stepping`, swapping the version in the
  // step's own commit cost the diff ~22-27 ms per warm step against the control, and so did
  // `useDeferredValue` alone: React renders every deferred value of one update in one pass, so the
  // reader's swap committed together with DiffPane's deferred rows (its own `useDeferredValue`).
  // The effect below runs after that combined commit; the transition it starts there is a new
  // update, rendered in a pass of its own (A/B: within noise of the control). Until then the old
  // version stays up, marked stale. On a cold step the content (and the scope list) is also not
  // read until the new scope's diffs have answered (`useShownDiffsSettled` in queries/artifacts.ts), so its
  // transfer and render don't land beside the diff's either.
  const deferred = useDeferredValue(current);
  const [state, setState] = useState({ key, shown: current });
  // Another artifact is another document: it shows its version at once, with no swap (as React's
  // "adjusting state when a prop changes" does it, while rendering).
  if (state.key !== key) setState({ key, shown: current });
  const shown = state.key === key ? state.shown : current;
  // The version asked for most recently, as of the last commit. A swap still pending when a newer
  // step commits is batched with that step's deferred pass; it must not land there, so it yields.
  const latest = useRef(current.fingerprint);
  useLayoutEffect(() => {
    latest.current = current.fingerprint;
  });
  useEffect(() => {
    const target = deferred;
    startTransition(() =>
      setState((previous) =>
        latest.current === target.fingerprint && previous.shown.fingerprint !== target.fingerprint
          ? { key: previous.key, shown: target }
          : previous,
      ),
    );
    // Keyed on the version's identity: a new list naming the same version changes nothing.
  }, [deferred.fingerprint]);
  // The same version as the row's: the row's own ref, whose relation is the current list's.
  return shown.fingerprint === current.fingerprint ? current : shown;
};

const ReaderBody = ({
  artifact,
  which,
  current,
  version,
  payload,
  stale,
  busy,
  onClose,
  onShow,
  scrollerRef,
}: {
  artifact: ArtifactSummary;
  which: ArtifactWhich;
  /** The version the row names now. */
  current: ArtifactVersionRef;
  /** The version the reader shows (`useShownVersion`). */
  version: ArtifactVersionRef;
  payload: ArtifactsPayload;
  stale: boolean;
  busy: boolean;
  onClose: () => void;
  onShow: (which: ArtifactWhich) => void;
  scrollerRef: RefObject<HTMLElement | null>;
}): ReactNode => {
  // The card's slot for a Markdown artifact's toolbar row, as an element the content portals into.
  const [toolbarSlot, setToolbarSlot] = useState<HTMLElement | null>(null);
  const scope = useUi((state) => state.scope);
  const swapping = version.fingerprint !== current.fingerprint;
  const query = useArtifactContent(scope, artifact.key, version.fingerprint);
  const listsFetching = useArtifactListsFetching();
  const { error } = query;
  const data = query.data?.fingerprint === version.fingerprint ? query.data : undefined;
  const { selected, newest, webUrl } = artifact;
  // Everything that describes the shown version (its relation, the notices and the body) is
  // muted and marked stale while the words come from another scope's list (see `ArtifactList`'s
  // `stale`), or a swap is pending (spec §5.4).
  const muted = stale || swapping;
  const staleMark = muted ? "" : undefined;
  // Missing evidence, or that the commit's version couldn't be loaded (`missingEvidence`).
  const missing =
    which === "selected" && selected === null ? missingEvidence(artifact, payload) : null;
  // A newer push's sentence ("… · Refresh to review it"), where the relation's words were before.
  const upstream =
    missing === null && version.relation === "newer-upstream" && version.revision !== null
      ? newerPushSentence(version.revision)
      : null;
  // Only when the row's version is not the newest: a row with no version (missing evidence)
  // already shows its newest, so there is nothing newer to view.
  const newerBar = which === "selected" && current.fingerprint !== newest.fingerprint;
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
      />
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
      <section ref={scrollerRef} aria-label="Open artifact" className={classes.scroller}>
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
          {newerBar && (
            <div className={classes.notice} data-stale={staleMark}>
              <span className={noticeRowClass}>
                <span>
                  {newest.revision === null
                    ? "A newer version exists (no associated commit)"
                    : `A newer version exists (for ${shortOid(newest.revision)})`}
                </span>
                <span aria-hidden="true">·</span>
                <Button variant="ghost" size="sm" onClick={() => onShow("newest")}>
                  View latest version
                </Button>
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
 * The reader for `summary`'s artifact, re-picked by key from `payload` (the list as it stands):
 * a version gone upstream makes the lists read again, and the reader follows what they name; an
 * artifact a whole list no longer has was deleted (one cut short, `truncated`, says only that it
 * couldn't be loaded). `bar`, above it, is handed the title of the version it shows.
 */
export const ArtifactReader = ({
  summary,
  which,
  payload,
  stale = false,
  busy = false,
  onClose,
  onShow,
  bar,
}: {
  summary: ArtifactSummary;
  which: ArtifactWhich;
  payload: ArtifactsPayload;
  /**
   * `payload` may not describe the scope now (another scope's answer standing in, or an old
   * head's whose refresh failed): everything describing the shown version is muted.
   */
  stale?: boolean;
  /** A placeholder stands in or a read is running: the content is `aria-busy`. */
  busy?: boolean;
  onClose: () => void;
  onShow: (which: ArtifactWhich) => void;
  /** The switcher's bar, given the shown version's title: it changes in the content's commit. */
  bar?: (title: string) => ReactNode;
}): ReactNode => {
  const current = payload.artifacts.find((a) => a.key === summary.key);
  const version = useShownVersion(summary.key, shownVersion(current ?? summary, which));
  const scrollerRef = useRef<HTMLElement>(null);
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
        {current === undefined ? (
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
            key={current.key}
            artifact={current}
            which={which}
            current={shownVersion(current, which)}
            version={version}
            payload={payload}
            stale={stale}
            busy={busy}
            onClose={onClose}
            onShow={onShow}
            scrollerRef={scrollerRef}
          />
        )}
      </div>
    </>
  );
};
