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
import type { ClonePayload, SessionClonePayload } from "@purr/api-types";

import {
  cloneKey,
  invalidateHistoryDependentQueries,
  startCloneDeepen,
  useClone,
  useSession,
} from "../queries.ts";
import { queryClient } from "../queryClient.ts";
import { useUi } from "../store.ts";
import { Spinner } from "./Spinner.tsx";
import { Tooltip } from "./Tooltip.tsx";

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
  if (progress.percent !== null) return `${progress.percent}%`;
  if (progress.objectsTotal > 0) {
    // Clamped at 99 for the same reason the whole-job estimate is: `full` is
    // the completion signal, and this step's objects reaching 100% is not the
    // job finishing — git still has deltas to resolve, and there may be
    // another step after this one.
    return `${Math.min(99, Math.round((100 * progress.objectsDone) / progress.objectsTotal))}%`;
  }
  return progress.commitsLocal > 0 ? `${progress.commitsLocal.toLocaleString()} commits` : "…";
};

const HISTORY_TOOLTIP = "Downloading this repo's full history for blame and file history";

const deepenTooltip = (clone: ClonePayload): string => {
  const progress = clone.progress;
  if (!progress) return HISTORY_TOOLTIP;
  if (progress.percent !== null) return `${HISTORY_TOOLTIP} — ${progress.percent}%`;
  if (progress.objectsTotal > 0) {
    return `${HISTORY_TOOLTIP} — receiving ${progress.objectsDone.toLocaleString()} of ${progress.objectsTotal.toLocaleString()} objects`;
  }
  return HISTORY_TOOLTIP;
};

const shallowTooltip = (managed: boolean): string =>
  managed
    ? "Only this PR's commits are downloaded. Click to download the full history."
    : "This clone is shallow; blame and file history may be incomplete.";

export const HistoryIndicator = (): ReactNode => {
  const pr = useUi((state) => state.pr);
  const sessionQuery = useSession();
  const session = sessionQuery.data;
  const clone: SessionClonePayload | undefined = session?.clone;
  const repo = session?.repo ?? null;
  // Zero requests for a complete clone. An UNMANAGED shallow clone is not
  // polled either: there is no job to watch and no route that would report one.
  const query = useClone(repo, clone?.managed === true && clone.history === "shallow");
  const state = query.data?.state ?? clone?.history ?? "full";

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
  const sessionUpdatedAt = sessionQuery.dataUpdatedAt;
  useEffect(() => {
    if (repo === null || clone?.managed !== true || clone.history !== "shallow") return;
    void queryClient.invalidateQueries({ queryKey: cloneKey(repo) });
  }, [sessionUpdatedAt, repo, clone?.managed, clone?.history]);

  // Repaint annotated blame/history the moment the download finishes.
  const previous = useRef<string | null>(null);
  useEffect(() => {
    const was = previous.current;
    previous.current = state;
    if (pr && was !== null && was !== "full" && state === "full") {
      void invalidateHistoryDependentQueries(pr);
    }
  }, [state, pr]);

  // The session's snapshot is from BUILD time; the clone route is live. Either
  // saying `full` hides the chip — otherwise a clone that finished while the
  // tab stayed open would keep offering to download history it already has,
  // until the next session rebuild.
  if (!clone || clone.history === "full" || state === "full") return null;
  const download = (): void => {
    if (repo) void startCloneDeepen(repo);
  };

  if (state === "deepening" && query.data) {
    return (
      <Tooltip content={deepenTooltip(query.data)}>
        <span className="history-indicator history-deepening">
          <Spinner size="sm" />
          <span>{deepenLabel(query.data)}</span>
        </span>
      </Tooltip>
    );
  }

  if (state === "failed" && query.data) {
    return (
      <Tooltip content={`${query.data.error ?? "The history download failed."} Click to retry.`}>
        <button
          type="button"
          className="history-indicator history-failed"
          onClick={download}
          aria-label="Retry downloading the full history"
        >
          <span aria-hidden="true">⚠</span>
          <span>history</span>
        </button>
      </Tooltip>
    );
  }

  // `shallow`, from either the session snapshot or the clone route.
  const glyph = (
    <>
      <span aria-hidden="true">◌</span>
      <span>shallow</span>
    </>
  );
  return (
    <Tooltip content={shallowTooltip(clone.managed)}>
      {clone.managed ? (
        <button
          type="button"
          className="history-indicator history-shallow"
          onClick={download}
          aria-label="Download the full history"
        >
          {glyph}
        </button>
      ) : (
        <span className="history-indicator history-shallow">{glyph}</span>
      )}
    </Tooltip>
  );
};
