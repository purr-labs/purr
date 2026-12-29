// The header's clone-history chip, next to `ChurnIndicator`. Hidden entirely
// for a complete clone — which is the normal case for a user's own clone, for
// `history: eager`, and for every repo whose download has finished — so it
// only ever appears while there is something to say.
//
// Four states, one glyph slot:
//
//   deepening   spinner + `43%` (or the commit count, when GitHub's own commit
//               total is unknown and there is no honest percentage to show)
//   shallow     a hollow history glyph; clicking it starts the download, but
//               only for a clone purr itself created — a user's own shallow
//               clone gets the same glyph with an explanatory tooltip and no
//               action, because purr never runs a fetch job in a directory it
//               did not create
//   failed      a warning glyph with the failure's own copy; clicking retries
//
// The transition to `full` is where the interesting side effect lives: blame
// and file-history results computed while the clone was shallow carry `≤ sha`
// annotations that are now knowably improvable, so an open panel is
// invalidated and repaints exact data the moment the download completes.

import { useEffect, useRef, type ReactNode } from "react";
import { CircleDashed, TriangleAlert, X } from "lucide-react";
import { partialMatchKey, useQueryClient } from "@tanstack/react-query";
import { css, cva } from "styled-system/css";
import type { ClonePayload, SessionClonePayload } from "@purr/api-types";

import { cancelCloneDeepen, cloneKey, startCloneDeepen, useClone, useSession } from "../queries.ts";
import { globalReadHost, hostReadScope } from "../lib/prRef.ts";
import { formatBytes } from "../lib/storageFormat.ts";
import { keyPr, prKey, repoKeyPrefix } from "../queries/keys.ts";
import { useUi } from "../store.ts";
import { Tooltip } from "@/ui";
import { Spinner } from "./Spinner.tsx";

const historyIndicatorRecipe = cva({
  base: {
    display: "inline-flex",
    alignItems: "center",
    gap: "2",
    fontFamily: "mono",
    fontSize: "small",
    color: "text.muted",
    background: "transparent",
    border: "none",
    padding: "0",
  },
  variants: {
    interactive: {
      true: {
        cursor: "pointer",
        "&:hover": {
          color: "text",
        },
      },
      false: {},
    },
    tone: {
      default: {},
      failed: {
        color: "yellow",
      },
    },
  },
  defaultVariants: {
    interactive: false,
    tone: "default",
  },
});

const historyProgressClass = css({
  display: "inline-flex",
  alignItems: "center",
  gap: "2",
});

const historyCancelClass = css({
  background: "transparent",
  border: "none",
  paddingBlock: "0",
  paddingInline: "1",
  cursor: "pointer",
  color: "text.muted",
  fontSize: "caption",
  lineHeight: "[1]",
  display: "inline-flex",
  alignItems: "center",
  justifyContent: "center",
  "&:hover": {
    color: "text",
  },
});

const inlineIconClass = css({
  display: "inline-block",
  flex: "none",
  verticalAlign: "[-0.125em]",
});

/**
 * What to show while a download runs, in falling order of how much it says:
 *
 *   1. the whole-job estimate, when there is one;
 *   2. the CURRENT step's `Receiving objects` percentage, when there isn't.
 *      This matters more than it sounds: the whole-job estimate is recomputed
 *      BETWEEN steps (its numerator is `rev-list --count --all` after a step
 *      committed its pack), so during the very first step there is no
 *      whole-job number at all — and a repo whose history fits in one or two
 *      steps (measured: `cli/cli` completes in one) would otherwise show a
 *      bare "…" for the entire download;
 *   3. how many commits have arrived so far, when git has not reached the
 *      receiving phase yet;
 *   4. "…" — counting/compressing on the server, nothing local to report.
 *
 * `deepenTooltip` names which of the two percentages it is, so the number is
 * never ambiguous to anyone who looks closer.
 */
export const deepenLabel = (clone: ClonePayload): string => {
  const progress = clone.progress;
  if (!progress) return "…";
  // The finishing fetch is one negotiation for all the remaining history: there
  // are no more steps to measure against, and the step's own object counters
  // belong to a transfer whose size purr does not know in advance. A number
  // here would be a guess, so there is none.
  if (clone.finishing) return "…";
  if (progress.percent !== null) return `${progress.percent}%`;
  if (progress.objectsTotal > 0) {
    // Clamped at 99 for the same reason the whole-job estimate is: `full` is
    // the completion signal, and this step's objects reaching 100% is not the
    // job finishing — git still has deltas to resolve, and there may be
    // another step after this one.
    return `${Math.min(99, Math.round((100 * progress.objectsDone) / progress.objectsTotal))}%`;
  }
  // A count of 0 is not "no commits": it is the depth fetch that opened the PR
  // having written only `FETCH_HEAD` (the server now counts that too, so this is
  // the last line of defence rather than the usual case). "0 commits" was the
  // one thing here that could be actively wrong.
  return progress.commitsLocal > 0
    ? `${progress.commitsLocal.toLocaleString()} commits`
    : "starting…";
};

const HISTORY_TOOLTIP = "Downloading this repo's full history for blame and file history";

const deepenTooltip = (clone: ClonePayload): string => {
  const progress = clone.progress;
  if (clone.finishing) return `${HISTORY_TOOLTIP} — downloading the rest in one go`;
  if (!progress) return HISTORY_TOOLTIP;
  if (progress.percent !== null) return `${HISTORY_TOOLTIP} — ${progress.percent}%`;
  if (progress.objectsTotal > 0) {
    return `${HISTORY_TOOLTIP} — receiving ${progress.objectsDone.toLocaleString()} of ${progress.objectsTotal.toLocaleString()} objects`;
  }
  return HISTORY_TOOLTIP;
};

/**
 * Everything a view of the open PR's clone needs: the session's own snapshot
 * (what it was at build time), the live route's answer, and the two actions.
 *
 * One hook for both views — this chip and the Blame panel's banner — because the
 * poll is per OBSERVER: two `useQuery` calls on one key each armed their own 1 Hz
 * timer, so opening the Blame panel doubled the request rate for the same data.
 * `poll` is true for exactly one caller (this chip, mounted whenever a PR is
 * open); the banner rides its results out of the shared cache.
 */
export const useCloneHistory = (
  poll: boolean,
): {
  clone: SessionClonePayload | undefined;
  /** The server the open PR's repo is on, as its session names it. */
  host: string | undefined;
  repo: string | null;
  state: ClonePayload["state"];
  data: ClonePayload | undefined;
  updatedAt: number;
  download: () => void;
  cancel: () => void;
} => {
  const sessionQuery = useSession();
  const session = sessionQuery.data;
  const clone: SessionClonePayload | undefined = session?.clone;
  const host = session?.ref.host;
  const repo = session?.repo ?? null;
  // Zero requests for a complete clone. An UNMANAGED shallow clone is not
  // polled either: there is no job to watch and no route that would report one.
  const query = useClone(host, repo, clone?.managed === true && clone.history === "shallow", poll);
  return {
    clone,
    host,
    repo,
    // The session's snapshot is from BUILD time; the clone route is live.
    state: query.data?.state ?? clone?.history ?? "full",
    data: query.data,
    updatedAt: sessionQuery.dataUpdatedAt,
    download: () => {
      if (repo) void startCloneDeepen(hostReadScope(host), repo);
    },
    cancel: () => {
      if (repo) void cancelCloneDeepen(hostReadScope(host), repo);
    },
  };
};

const shallowTooltip = (managed: boolean): string =>
  managed
    ? "Only this PR's commits are downloaded. Click to download the full history."
    : "This clone is shallow; blame and file history may be incomplete.";

export const HistoryIndicator = (): ReactNode => {
  const client = useQueryClient();
  const pr = useUi((state) => state.pr);
  // THE polling observer for the clone route (see `useCloneHistory`): this chip
  // is mounted whenever a PR is open, which is also whenever any other view of
  // the same data can be.
  const {
    clone,
    host,
    repo,
    state,
    data,
    updatedAt: sessionUpdatedAt,
    download,
    cancel,
  } = useCloneHistory(true);

  // The clone query stops polling on any TERMINAL state (`full`, `failed`,
  // `shallow`) — correctly, there is nothing left to watch. But a SESSION
  // BUILD is exactly the moment the server may have changed the answer: it
  // re-creates a clone that was evicted, and it re-arms a failed job through
  // the `after-open`/`on-demand` triggers. So every new session payload marks
  // the clone stale, and the query re-reads it once.
  //
  // `dataUpdatedAt` (not the payload's identity) is the trigger: a rebuild
  // that produced byte-identical data still means the server just re-ran those
  // triggers. This is also why the invalidation lives here rather than in the
  // refresh action — this query only exists for the ACTIVE PR's session, so
  // "a session payload arrived" is both necessary and sufficient.
  useEffect(() => {
    if (repo === null || clone?.managed !== true || clone.history !== "shallow") return;
    void client.invalidateQueries({ queryKey: cloneKey(hostReadScope(host), repo) });
  }, [sessionUpdatedAt, host, repo, clone?.managed, clone?.history, client]);

  // Repaint annotated blame/history the moment the download finishes.
  const previous = useRef<string | null>(null);
  useEffect(() => {
    const was = previous.current;
    previous.current = state;
    if (pr && was !== null && was !== "full" && state === "full") {
      void client.invalidateQueries({
        predicate: (query) =>
          query.meta?.historyDependent === true &&
          (keyPr(query.queryKey) === prKey(pr) ||
            (pr.repoPath !== undefined &&
              partialMatchKey(
                query.queryKey,
                repoKeyPrefix(globalReadHost(hostReadScope(pr.host)), pr.repoPath),
              ))),
      });
    }
  }, [state, pr, client]);

  // The session's snapshot is from BUILD time; the clone route is live. Either
  // saying `full` hides the chip — otherwise a clone that finished while the
  // tab stayed open would keep offering to download history it already has,
  // until the next session rebuild.
  if (!clone || clone.history === "full" || state === "full") return null;

  if (state === "deepening" && data) {
    return (
      <span
        data-history-indicator="deepening"
        className={historyIndicatorRecipe({ interactive: false, tone: "default" })}
      >
        <Tooltip content={deepenTooltip(data)}>
          <span className={historyProgressClass}>
            <Spinner size="sm" />
            <span>{deepenLabel(data)}</span>
          </span>
        </Tooltip>
        <Tooltip content="Stop downloading. Everything already downloaded is kept.">
          <button
            type="button"
            className={historyCancelClass}
            onClick={cancel}
            aria-label="Stop downloading the full history"
          >
            <X size={12} aria-hidden="true" />
          </button>
        </Tooltip>
      </span>
    );
  }

  // Stopped before a download nobody asked for: an offer, not a failure.
  if (state === "large" && data) {
    const size = data.remoteBytes === null ? "" : ` (~${formatBytes(data.remoteBytes)})`;
    return (
      <Tooltip content={`${data.error ?? ""} Click to download it${size}.`}>
        <button
          type="button"
          data-history-indicator="shallow"
          className={historyIndicatorRecipe({ interactive: true, tone: "default" })}
          onClick={download}
          aria-label={`Download the full history${size}`}
        >
          <CircleDashed size={12} className={inlineIconClass} aria-hidden="true" />
          <span>history{size}</span>
        </button>
      </Tooltip>
    );
  }

  if (state === "failed" && data) {
    return (
      <Tooltip content={`${data.error ?? "The history download failed."} Click to retry.`}>
        <button
          type="button"
          data-history-indicator="failed"
          className={historyIndicatorRecipe({ interactive: true, tone: "failed" })}
          onClick={download}
          aria-label="Retry downloading the full history"
        >
          <TriangleAlert size={12} className={inlineIconClass} aria-hidden="true" />
          <span>history</span>
        </button>
      </Tooltip>
    );
  }

  // `shallow`, from either the session snapshot or the clone route.
  const glyph = (
    <>
      <CircleDashed size={12} className={inlineIconClass} aria-hidden="true" />
      <span>shallow</span>
    </>
  );
  return (
    <Tooltip content={shallowTooltip(clone.managed)}>
      {clone.managed ? (
        <button
          type="button"
          data-history-indicator="shallow"
          className={historyIndicatorRecipe({ interactive: true, tone: "default" })}
          onClick={download}
          aria-label="Download the full history"
        >
          {glyph}
        </button>
      ) : (
        <span
          data-history-indicator="shallow"
          className={historyIndicatorRecipe({ interactive: false, tone: "default" })}
        >
          {glyph}
        </span>
      )}
    </Tooltip>
  );
};
