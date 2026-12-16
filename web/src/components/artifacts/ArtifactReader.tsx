// The open artifact: who added it and when, its version and relation to the displayed commit
// (spec §5.2, §5.4), View latest version (B5), and its content. The server decides every relation
// and version; the reader words them.

import {
  memo,
  startTransition,
  useDeferredValue,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactNode,
  type RefObject,
} from "react";
import { X } from "lucide-react";
import { css, sva } from "styled-system/css";
import {
  ARTIFACT_VERSION_GONE_CODE,
  type ArtifactSummary,
  type ArtifactVersionRef,
  type ArtifactsPayload,
} from "@purr/api-types";

import { Button, ChipButton, EmptyState, IconButton, Notice, Text } from "@/ui";
import { selectCommit } from "../../actions.ts";
import { ApiError, incarnationOf } from "../../api.ts";
import { missingEvidence, relationSentence, shortOid } from "../../lib/artifacts.ts";
import { copyToClipboard } from "../../lib/clipboard.ts";
import { openInBrowser } from "../../lib/openInBrowser.ts";
import { useArtifactContent, useArtifactListsFetching } from "../../queries/artifacts.ts";
import { toast, useUi } from "../../store.ts";
import { LoadingLine } from "../Spinner.tsx";
import { ArtifactByline } from "./ArtifactList.tsx";
import { ArtifactHtml } from "./ArtifactHtml.tsx";
import { ArtifactMarkdown } from "./ArtifactMarkdown.tsx";

export type ArtifactWhich = "selected" | "newest";

const readerRecipe = sva({
  slots: [
    "reader",
    "titleRow",
    "body",
    "title",
    "meta",
    "relation",
    "actions",
    "contentActions",
    "content",
  ],
  base: {
    reader: {
      flex: "[1 1 0]",
      minHeight: "[0]",
      overflowY: "auto",
      borderTopWidth: "1px",
      borderTopStyle: "solid",
      borderTopColor: "hairline",
      // The title row carries the top padding, so it sits where it always did and sticks flush;
      // the title row and the body carry the side padding, so the row's surface spans the reader.
      paddingBottom: "4",
      display: "flex",
      flexDirection: "column",
      gap: "2",
    },
    // Pinned at the top of the reader (its own scroller) while the content scrolls under it: the
    // Inspector's sticky-head pattern (Conversation's head, Blame's), on the reader's surface with
    // a permanent hairline seam, full width so nothing scrolling under it shows beside it. Sticky
    // keeps its slot in the flow: no scroll extent or anchoring change, and no shift when it sticks.
    titleRow: {
      position: "sticky",
      top: "0",
      zIndex: "local",
      background: "bg.sunken",
      paddingInline: "5",
      paddingTop: "4",
      paddingBottom: "2",
      borderBottomWidth: "1px",
      borderBottomStyle: "solid",
      borderBottomColor: "hairline",
      display: "flex",
      alignItems: "flex-start",
      justifyContent: "space-between",
      gap: "2",
    },
    // Everything under the title row.
    body: {
      paddingInline: "5",
      display: "flex",
      flexDirection: "column",
      gap: "2",
    },
    title: {
      fontSize: "body",
      fontWeight: "semibold",
      overflowWrap: "anywhere",
      minWidth: "[0]",
    },
    meta: {
      display: "flex",
      flexWrap: "wrap",
      alignItems: "center",
      gap: "1",
      fontSize: "small",
      color: "text.muted",
    },
    relation: {
      display: "flex",
      flexWrap: "wrap",
      alignItems: "center",
      gap: "2",
      fontSize: "small",
    },
    actions: {
      display: "flex",
      flexWrap: "wrap",
      alignItems: "center",
      gap: "2",
    },
    // The content's own controls (a Markdown artifact's Markdown / Compare switch), portalled in
    // by the content: no box of its own, so an empty slot adds no gap.
    contentActions: {
      display: "contents",
    },
    content: {
      paddingTop: "2",
      // The previous version, still shown while the new one renders behind the diff.
      "&[data-stale]": { opacity: "[0.55]" },
    },
  },
});

const classes = readerRecipe();

const noticeRowClass = css({
  display: "flex",
  flexWrap: "wrap",
  alignItems: "center",
  gap: "1",
});

/** The version the reader shows: the commit's own (else, as missing evidence, the newest). */
const shownRef = (artifact: ArtifactSummary, which: ArtifactWhich): ArtifactVersionRef =>
  which === "newest" ? artifact.newest : (artifact.selected ?? artifact.newest);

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

const CloseButton = ({ onClose }: { onClose: () => void }): ReactNode => (
  <IconButton
    variant="ghost"
    size="sm"
    aria-label="Close artifact"
    icon={<X size={16} />}
    onClick={onClose}
  />
);

type ContentAnswer = NonNullable<ReturnType<typeof useArtifactContent>["data"]>;

/**
 * A loaded version's raw text, whole however little of it is rendered; null when it has none,
 * an empty or blank body included (`ContentBody`'s "This artifact is empty.").
 */
const rawText = (data: ContentAnswer): string | null => {
  if (data.format === "markdown")
    return data.body !== null && /\S/.test(data.body) ? data.body : null;
  if (data.format === "html") return data.source;
  return null;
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
  switchSlot,
  scrollerRef,
}: {
  data: ContentAnswer;
  webUrl: string | null;
  title: string;
  size: number;
  onClose: () => void;
  /** The actions row's slot for the content's own controls. */
  switchSlot: HTMLElement | null;
  scrollerRef: RefObject<HTMLElement | null>;
}): ReactNode {
  if (data.format === "unsupported") {
    return <GithubNotice text="This kind of artifact can't be shown here" webUrl={webUrl} />;
  }
  if (data.tooLarge) return <GithubNotice text="Too large to show here" webUrl={webUrl} />;
  if (data.format === "markdown") {
    return data.body === null || !/\S/.test(data.body) ? (
      <EmptyState compact>This artifact is empty.</EmptyState>
    ) : (
      <ArtifactMarkdown
        key={data.fingerprint}
        body={data.body}
        size={size}
        incarnation={incarnationOf(data)}
        switchSlot={switchSlot}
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
    />
  );
});

const ReaderBody = ({
  artifact,
  which,
  payload,
  stale,
  onClose,
  onShow,
  scrollerRef,
}: {
  artifact: ArtifactSummary;
  which: ArtifactWhich;
  payload: ArtifactsPayload;
  stale: boolean;
  onClose: () => void;
  onShow: (which: ArtifactWhich) => void;
  scrollerRef: RefObject<HTMLElement | null>;
}): ReactNode => {
  // The actions row's slot for the content's controls, as an element the content portals into.
  const [switchSlot, setSwitchSlot] = useState<HTMLElement | null>(null);
  const scope = useUi((state) => state.scope);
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
  // read until the new scope's diff has answered (`useDiffAnswered` in queries/artifacts.ts), so its
  // transfer and render don't land beside the diff's either.
  const current = shownRef(artifact, which);
  const deferred = useDeferredValue(current);
  const [shown, setShown] = useState(current);
  // The version asked for most recently, as of the last commit. A swap still pending when a newer
  // step commits is batched with that step's deferred pass; it must not land there, so it yields.
  const latest = useRef(current.fingerprint);
  useLayoutEffect(() => {
    latest.current = current.fingerprint;
  });
  useEffect(() => {
    const target = deferred;
    startTransition(() =>
      setShown((previous) => (latest.current === target.fingerprint ? target : previous)),
    );
    // Keyed on the version's identity: a new list naming the same version changes nothing.
  }, [deferred.fingerprint]);
  // The same version as the row's: the row's own ref, whose relation is the current list's.
  const version = shown.fingerprint === current.fingerprint ? current : shown;
  const swapping = version.fingerprint !== current.fingerprint;
  const query = useArtifactContent(scope, artifact.key, version.fingerprint);
  const listsFetching = useArtifactListsFetching();
  const { error } = query;
  const data = query.data?.fingerprint === version.fingerprint ? query.data : undefined;
  const { selected, newest, webUrl } = artifact;
  const relation =
    which === "selected" && selected === null
      ? missingEvidence(artifact, payload)
      : relationSentence(version, payload);
  const chipRevision =
    (version.relation === "this-commit" || version.relation === "other-commit") &&
    version.revision !== null
      ? version.revision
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
        switchSlot={switchSlot}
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
      <div className={classes.titleRow}>
        <div role="heading" aria-level={4} className={classes.title}>
          {version.title}
        </div>
        <CloseButton onClose={onClose} />
      </div>
      <div className={classes.body}>
        <div className={classes.meta}>
          <ArtifactByline version={version} />
          {data !== undefined && (
            <>
              <span aria-hidden="true">·</span>
              {/* The version's own number (never the newest's for older content, S9). */}
              <span>{data.version === null ? "Version unknown" : `Version ${data.version}`}</span>
            </>
          )}
        </div>
        <div className={classes.relation}>
          {/* Muted while the words come from another scope's list (see `ArtifactList`'s `stale`). */}
          <Text
            as="span"
            tone={stale || swapping ? "muted" : "default"}
            data-stale={stale || swapping ? "" : undefined}
          >
            {relation}
          </Text>
          {chipRevision !== null && (
            <ChipButton
              mono
              aria-label={`Review commit ${shortOid(chipRevision)}`}
              onClick={() => selectCommit(chipRevision)}
            >
              {shortOid(chipRevision)}
            </ChipButton>
          )}
        </div>
        {(webUrl !== null || raw !== null) && (
          <div className={classes.actions}>
            {webUrl !== null && (
              <Button
                size="sm"
                onClick={() =>
                  void copyWithToast(webUrl, "Artifact link copied", "Could not copy link")
                }
              >
                Copy artifact link
              </Button>
            )}
            {raw !== null && (
              <Button
                size="sm"
                disabled={raw === undefined}
                onClick={() =>
                  raw !== undefined &&
                  void copyWithToast(raw, "Artifact contents copied", "Could not copy contents")
                }
              >
                Copy contents
              </Button>
            )}
            {webUrl !== null && (
              <Button size="sm" variant="ghost" onClick={() => openInBrowser(webUrl)}>
                Open on GitHub
              </Button>
            )}
            <span ref={setSwitchSlot} className={classes.contentActions} />
          </div>
        )}
        {newerBar && (
          <Notice>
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
          </Notice>
        )}
        <div
          className={classes.content}
          data-artifact-content=""
          data-stale={swapping ? "" : undefined}
          aria-busy={swapping || undefined}
        >
          {content}
        </div>
      </div>
    </>
  );
};

/**
 * The reader for `summary`'s artifact, re-picked by key from `payload` (the list as it stands):
 * a version gone upstream makes the lists read again, and the reader follows what they name; an
 * artifact they no longer list was deleted.
 */
export const ArtifactReader = ({
  summary,
  which,
  payload,
  stale = false,
  onClose,
  onShow,
}: {
  summary: ArtifactSummary;
  which: ArtifactWhich;
  payload: ArtifactsPayload;
  /** `payload` is another scope's answer standing in while this one's loads. */
  stale?: boolean;
  onClose: () => void;
  onShow: (which: ArtifactWhich) => void;
}): ReactNode => {
  const current = payload.artifacts.find((a) => a.key === summary.key);
  const scrollerRef = useRef<HTMLElement>(null);
  const onKeyDown = (event: KeyboardEvent<HTMLElement>): void => {
    if (event.key !== "Escape" || event.nativeEvent.isComposing) return;
    event.preventDefault();
    event.stopPropagation();
    onClose();
  };
  return (
    <section
      ref={scrollerRef}
      aria-label="Open artifact"
      className={classes.reader}
      onKeyDown={onKeyDown}
    >
      {current === undefined ? (
        <>
          <div className={classes.titleRow}>
            <div role="heading" aria-level={4} className={classes.title}>
              {shownRef(summary, which).title}
            </div>
            <CloseButton onClose={onClose} />
          </div>
          <div className={classes.body}>
            <EmptyState compact>This artifact was deleted.</EmptyState>
          </div>
        </>
      ) : (
        <ReaderBody
          artifact={current}
          which={which}
          payload={payload}
          stale={stale}
          onClose={onClose}
          onShow={onShow}
          scrollerRef={scrollerRef}
        />
      )}
    </section>
  );
};
