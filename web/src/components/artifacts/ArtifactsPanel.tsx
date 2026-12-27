// The Inspector's Artifacts tab: the PR's artifacts judged against the displayed commit (spec
// §5.4), in the states that must not look alike (§5.8). The Inspector mounts one per PR (keyed by
// its locator), so what is open and the filter start afresh for each PR. While an artifact is
// open, the list folds into the switcher's bar and the reader takes the rest of the height.

import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { css, sva } from "styled-system/css";
import {
  ARTIFACTS_UNAVAILABLE_CODE,
  type ArtifactSummary,
  type ArtifactsPayload,
  type SessionPayload,
} from "@purr/api-types";

import { Button, EmptyState, Notice } from "@/ui";
import { ApiError } from "../../api.ts";
import { artifactFind } from "../../lib/artifactFind.ts";
import {
  answeredForOtherHead,
  groupArtifacts,
  openArtifactOf,
  pinnedSelectionOf,
  selectionIn,
  selectionOf,
  type ArtifactSelection,
  type OpenArtifact,
} from "../../lib/artifacts.ts";
import { openInBrowser } from "../../lib/openInBrowser.ts";
import { prPagePath } from "../../lib/prRef.ts";
import { useArtifacts } from "../../queries/artifacts.ts";
import { useWebUrl } from "../../queries/auth.ts";
import { artifactsNewestKey } from "../../queries/keys.ts";
import { useSessionFlag } from "../../queries/session.ts";
import { clearArtifactsOpenKey, selectDescribedPr, toast, useUi } from "../../store.ts";
import { isResponseRefusal, patHintOf, ResponseRefusalText } from "../ResponseRefusal.tsx";
import { LoadingLine } from "../Spinner.tsx";
import { ArtifactList, NO_ARTIFACT_FILTER, type ArtifactFilter } from "./ArtifactList.tsx";
import { ArtifactReader } from "./ArtifactReader.tsx";
import { ArtifactSwitcher } from "./ArtifactSwitcher.tsx";

const panelRecipe = sva({
  slots: ["panel", "header", "title", "list", "notice"],
  base: {
    panel: {
      display: "flex",
      flexDirection: "column",
      flex: "[1]",
      minHeight: "[0]",
    },
    header: {
      flex: "none",
      paddingTop: "4.5",
      paddingBottom: "3",
      paddingInline: "5",
    },
    title: {
      fontSize: "body",
      fontWeight: "semibold",
    },
    list: {
      flex: "[0 1 auto]",
      minHeight: "[0]",
      overflowY: "auto",
      paddingInline: "4",
      paddingBottom: "3",
    },
    notice: {
      flex: "none",
      paddingInline: "4",
      paddingBottom: "3",
    },
  },
});

const classes = panelRecipe();

const noticeLineClass = css({
  display: "flex",
  alignItems: "center",
  flexWrap: "wrap",
  gap: "1",
});

const defaultOpen = (artifacts: readonly ArtifactSummary[]): ArtifactSummary | null =>
  groupArtifacts(artifacts)[0]?.items[0] ?? null;

export const ArtifactsPanel = (): ReactNode => {
  const scope = useUi((state) => state.scope);
  const pr = useUi(selectDescribedPr);
  const webUrl = useWebUrl();
  // The panel shows only while its tab does, so the scope's list is read only then.
  const query = useArtifacts(scope, true);
  // null until the first list names a default; "closed" after Close, until a row is opened.
  const [pick, setPick] = useState<ArtifactSelection | "closed" | null>(null);
  // A deliberate pick, close or version switch is newer than any Conversation card request still
  // waiting for its list (below), so it consumes that request: its answer must not replace it.
  // Nor is it what a search result went to: its find bar, or its wait for one, ends too.
  // Stable, so the reader's memoized body (and an HTML frame's Escape handler) keeps its props.
  const choose = useCallback((next: ArtifactSelection | "closed") => {
    clearArtifactsOpenKey();
    artifactFind.leave();
    setPick(next);
  }, []);
  const closeReader = useCallback(() => choose("closed"), [choose]);
  // The list's filter, here so it outlives the switcher's popover (its list mounts only while
  // open) and carries between the popover and the full list.
  const [filter, setFilter] = useState<ArtifactFilter>(NO_ARTIFACT_FILTER);
  const openRow = (picked: ArtifactSummary): void => choose(selectionOf(picked));

  // A Conversation card row's request to open one artifact (consumed once, below).
  const request = useUi((state) => state.artifactsOpenRequest);
  // An unanswered one goes with the panel, whatever takes it off the screen, and never opens later.
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      const unanswered = useUi.getState().artifactsOpenRequest;
      // Asked a moment later: StrictMode mounts the panel again at once.
      queueMicrotask(() => {
        if (mounted.current) return;
        artifactFind.leave();
        if (useUi.getState().artifactsOpenRequest === unanswered) clearArtifactsOpenKey();
      });
    };
  }, []);
  // A request made on another PR (left unanswered when the user moved on) is not this panel's.
  const requestedKey = request !== null && request.locator === pr?.locator ? request.key : null;
  const fingerprint = request?.fingerprint;
  const client = useQueryClient();
  const foreignRequest = request !== null && requestedKey === null;

  const artifactsPage = pr ? webUrl?.(`${prPagePath(pr)}/artifacts`) : undefined;
  const { data, error } = query;
  // Another scope's answer standing in while this scope's loads. Not PrBrowser's `isFetching &&`
  // rule: on a cold step the list is disabled until the new scope's diff answers
  // (`useShownDiffsSettled`), so it shows the placeholder without fetching. Placeholder data exists
  // only while the query is pending (an errored query has none). An answer whose refetch failed
  // (TanStack keeps it beside the error) is stale too, but only when it was answered for another
  // head than the session's: after a Refresh it names the old head's relations ("Current
  // commit"). A failed poll at the same head leaves a correct answer, so nothing dims (offline has
  // the app's indicator). The reader and the list take this one flag.
  const placeholder = query.isPlaceholderData;
  const listed = query.data;
  const otherHead = useSessionFlag(
    useCallback(
      (session: SessionPayload): boolean =>
        listed !== undefined && answeredForOtherHead(listed, session),
      [listed],
    ),
  );
  const refreshFailed = query.isRefetchError && otherHead;
  const stale = placeholder || refreshFailed;
  // `aria-busy` only while what is shown is being replaced: a placeholder standing in, or a read
  // (Retry) running for a muted answer. A failed refresh stays muted (`stale`) but is not busy,
  // and a background poll of a current answer never marks it busy.
  const busy = placeholder || (stale && query.isFetching);
  const code = error instanceof ApiError ? error.code : undefined;
  const { isFetchedAfterMount } = query;

  // Consume the requested key against this scope's own list (never another scope's placeholder):
  // pick its row as soon as the list has it. A list that lacks it may be older than the
  // discovery answer the card row came from (a list cached on an earlier visit, refetched as the
  // tab mounts), so the key is cleared only once a read made since the tab mounted has settled
  // without it (a row gone upstream leaves the tab's default, with no notice), or failed. A search
  // result's request outlives a failure, for Retry; it goes with the panel (above). Clearing the store is the
  // one side effect, so this is an effect and not a render-time adjustment.
  useEffect(() => {
    if (foreignRequest) {
      clearArtifactsOpenKey();
      return;
    }
    if (requestedKey === null || placeholder) return;
    const row = data?.artifacts.find((artifact) => artifact.key === requestedKey);
    if (row === undefined && !isFetchedAfterMount) return; // a fresher answer is on its way
    if (fingerprint === undefined) {
      if (row !== undefined) {
        // It isn't what a search result went to.
        artifactFind.leave();
        setPick(selectionOf(row));
      }
    } else {
      if (data === undefined) return;
      // What the search went by: it names the matched version when this scope's list doesn't.
      const searched =
        pr &&
        client
          .getQueryData<ArtifactsPayload>(artifactsNewestKey(pr))
          ?.artifacts.find((artifact) => artifact.key === requestedKey);
      const known = row ?? searched;
      if (known) {
        setPick(pinnedSelectionOf(searched ? [known, searched] : [known], fingerprint));
      } else {
        toast("The version that matched is no longer available");
        artifactFind.leave();
        setPick("closed");
      }
    }
    clearArtifactsOpenKey();
  }, [
    foreignRequest,
    requestedKey,
    fingerprint,
    data,
    placeholder,
    isFetchedAfterMount,
    pr,
    client,
  ]);

  let body: ReactNode;
  let switcher: ((title: string) => ReactNode) | null = null;
  let notices: ReactNode = null;
  let open: OpenArtifact | null = null;
  if (code === ARTIFACTS_UNAVAILABLE_CODE) {
    body = <EmptyState compact>Artifacts aren't available for this repository</EmptyState>;
  } else if (isResponseRefusal(error)) {
    // forbidden / sso-required (and an org's app restriction): the app's own refusal wording.
    const hint = patHintOf(error);
    body = (
      <EmptyState compact>
        <span>
          <ResponseRefusalText error={error} />
        </span>
        {hint !== null && <span>{hint}</span>}
        <Button onClick={() => void query.refetch()}>Try again</Button>
      </EmptyState>
    );
  } else if (data === undefined) {
    body =
      error === null ? (
        <LoadingLine text="Loading artifacts…" size="sm" inline inset="sm" />
      ) : (
        <EmptyState compact>
          <span>Couldn't load artifacts — {error.message}</span>
          <Button onClick={() => void query.refetch()}>Retry</Button>
        </EmptyState>
      );
  } else {
    // An answer for another head whose refresh failed keeps its rows, marked stale (above), and
    // says so here.
    if (pick === null) {
      // The tab opens on the first artifact of the top group (spec §5.4), and it stays open
      // through later answers: one deleted upstream says so rather than another opening in its
      // place. Set while rendering, as React's "adjusting state when a prop changes" pattern does.
      const first = defaultOpen(data.artifacts);
      // Not while a card row's request is pending: it names what opens instead.
      if (first !== null && requestedKey === null) setPick(selectionOf(first));
    } else if (pick !== "closed") {
      const here = selectionIn(pick, scope);
      if (here !== pick) setPick(here);
      open = openArtifactOf(here, data.artifacts, scope);
    }
    // Above the full list, or above the switcher's bar while the list is folded: always in
    // sight, since they say the list (and the bar's "n of m") is out of date or incomplete.
    const refresh = refreshFailed ? (
      <Notice>
        <span className={noticeLineClass}>
          Couldn't refresh the artifacts list
          {" · "}
          <Button
            variant="ghost"
            size="sm"
            disabled={query.isFetching}
            onClick={() => void query.refetch()}
          >
            Retry
          </Button>
        </span>
      </Notice>
    ) : null;
    const cutShort = data.truncated ? (
      <Notice>
        <span className={noticeLineClass}>
          Some artifacts couldn't be loaded
          {artifactsPage !== undefined && (
            <>
              {" · "}
              <Button variant="ghost" size="sm" onClick={() => openInBrowser(artifactsPage)}>
                Open on GitHub
              </Button>
            </>
          )}
        </span>
      </Notice>
    ) : null;
    notices =
      refresh !== null || cutShort !== null ? (
        <>
          {refresh}
          {cutShort}
        </>
      ) : null;
    // The list: the full one with nothing open, else the switcher popover's.
    const list = (onPick: (artifact: ArtifactSummary) => void): ReactNode => (
      <>
        {data.artifacts.length === 0 ? (
          data.truncated ? null : (
            <EmptyState compact>No artifacts</EmptyState>
          )
        ) : (
          <ArtifactList
            payload={data}
            stale={stale}
            busy={busy}
            openKey={open?.key ?? null}
            onOpen={onPick}
            filter={filter}
            onFilterChange={setFilter}
          />
        )}
      </>
    );
    if (open === null)
      body = (
        <>
          {notices}
          {list(openRow)}
        </>
      );
    else {
      const opened = open;
      // Rendered by the reader, handed the title of the version it shows.
      switcher = (title) => (
        <ArtifactSwitcher
          payload={data}
          stale={stale}
          busy={busy}
          open={opened}
          title={title}
          onOpen={openRow}
          onClose={closeReader}
          list={list}
        />
      );
    }
  }

  const shown = open;
  // Not keyed: the reader keys its own body by the artifact (another artifact is another
  // document), and its switcher bar lives through artifact switches.
  const reader =
    shown !== null && data !== undefined ? (
      <ArtifactReader
        open={shown}
        payload={data}
        stale={stale}
        busy={busy}
        onClose={closeReader}
        onShowNewest={(row) => choose(selectionOf(row, scope))}
        bar={switcher ?? undefined}
      />
    ) : null;

  return (
    <section aria-label="Artifacts" data-artifacts-panel="" className={classes.panel}>
      <header className={classes.header}>
        <div role="heading" aria-level={3} className={classes.title}>
          Artifacts
        </div>
      </header>
      {switcher === null ? (
        <div data-artifact-list-scroll="" className={classes.list}>
          {body}
        </div>
      ) : (
        notices !== null && <div className={classes.notice}>{notices}</div>
      )}
      {reader}
    </section>
  );
};
