// Settings → Storage: the third section of SettingsModal.tsx. Reports the
// bare auto-clone cache's inventory (`GET /api/storage`) and the review
// state's own byte count (kept forever — never a candidate), and exposes the
// idle-eviction and size-cap policy knobs plus an on-demand clean-up.
//
// This component only ever mounts while the modal is open (SettingsModal
// renders nothing at all when closed), which is what satisfies the design's
// "the query is enabled only while the modal is open" — there is no separate
// flag to thread through.
import { useState, type ReactNode } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import type {
  GcResult,
  HistoryPolicy,
  StoragePayload,
  StoragePolicy,
  StorageRepoStatus,
} from "@purr/api-types";

import { api, post, send } from "../api.ts";
import { failureToast } from "../actions.ts";
import { relativeTime } from "../lib/time.ts";
import { formatBytes } from "../lib/storageFormat.ts";
import { LoadingLine, Spinner } from "./Spinner.tsx";

export const storageKey = ["storage"] as const;

const fetchStorage = (): Promise<StoragePayload> => api<StoragePayload>("/api/storage");

const IDLE_DAYS_OPTIONS: Array<{ value: number; label: string }> = [
  { value: 7, label: "7" },
  { value: 30, label: "30" },
  { value: 90, label: "90" },
  { value: 0, label: "never" },
];

const HISTORY_OPTIONS: Array<{ value: HistoryPolicy; label: string }> = [
  { value: "eager", label: "Up front" },
  { value: "after-open", label: "After opening" },
  { value: "on-demand", label: "When needed" },
  { value: "never", label: "Never" },
];

/**
 * How often the inventory refetches while ANY repo is downloading history —
 * and only then, and only while this modal is mounted (`SettingsModal` renders
 * nothing when closed, which is what makes "only while open" true with no flag
 * to thread through). 2 s, not the panel's 1 s: this payload walks the cache
 * tree, so it is the expensive one.
 */
const DEEPENING_POLL_INTERVAL_MS = 2_000;

const GB = 1024 * 1024 * 1024;
const MAX_BYTES_OPTIONS: Array<{ value: number; label: string }> = [
  { value: 1 * GB, label: "1 GB" },
  { value: 2 * GB, label: "2 GB" },
  { value: 5 * GB, label: "5 GB" },
  { value: 10 * GB, label: "10 GB" },
  { value: 0, label: "∞" },
];

/** A `Would remove …` sentence the plan's own rows drive — no separate wording per count. */
const describePlan = (result: GcResult): string => {
  const items = result.evicted
    .map((item) => `${item.repo} (${formatBytes(item.bytes)})`)
    .join(", ");
  return `Would remove ${items} — freeing ${formatBytes(result.freedBytes)}. Remove?`;
};

/** After a real apply: how many actually went, and — if any didn't — which ones and why. */
const describeResult = (result: GcResult): string => {
  const removed = `${result.evicted.length} repo${result.evicted.length === 1 ? "" : "s"} removed`;
  if (result.failed.length === 0) return `${removed}.`;
  const failures = result.failed.map((f) => `${f.repo} (${f.error})`).join(", ");
  return `${removed}, ${result.failed.length} failed: ${failures}.`;
};

/**
 * One repo in the cache: its size, how much of its history is downloaded, and
 * the one action that state affords. `Download now` and `Retry` are the SAME
 * request — `POST …/deepen` is idempotent and works under every policy, so the
 * button never needs to know why the history is missing.
 */
const RepoRow = ({
  repo,
  onChanged,
}: {
  repo: StorageRepoStatus;
  onChanged: () => Promise<unknown>;
}): ReactNode => {
  const [busy, setBusy] = useState(false);
  const act = async (verb: "deepen" | "cancel"): Promise<void> => {
    setBusy(true);
    try {
      await post(`/api/storage/clone/${repo.repo}/${verb}`);
      await onChanged();
    } catch (error) {
      // Both verbs have real, reachable rejections — a cache slot that is not a
      // clone purr created (409), a clone evicted since this row was rendered
      // (404), a server with no downloads wired in (503). Unhandled, the button
      // just stopped being busy and the row stayed exactly as it was, which
      // reads as "the click did nothing".
      failureToast(verb === "deepen" ? "Couldn't start the download" : "Couldn't stop it", error);
    } finally {
      setBusy(false);
    }
  };
  const download = (): Promise<void> => act("deepen");
  const cancel = (): Promise<void> => act("cancel");
  return (
    <li className="settings-storage-repo">
      <span className="settings-storage-repo-name">{repo.repo}</span>
      <span className="settings-storage-repo-bytes">{formatBytes(repo.bytes)}</span>
      <span className="settings-storage-repo-state">
        {repo.history === "deepening" ? (
          <>
            <Spinner size="sm" />
            downloading history
            {repo.deepenPercent === null ? "" : ` · ${repo.deepenPercent}%`}
          </>
        ) : repo.history === "failed" ? (
          <span className="settings-storage-repo-failed">⚠ download failed</span>
        ) : repo.history === "large" ? (
          // Not a failure: purr stopped before starting a download this big on
          // its own, and this row is where the offer lives.
          <span>history not downloaded</span>
        ) : (
          repo.history
        )}
      </span>
      {repo.history === "deepening" ? (
        <button
          type="button"
          className="btn btn-ghost"
          disabled={busy}
          onClick={() => void cancel()}
        >
          Stop
        </button>
      ) : (
        (repo.history === "shallow" || repo.history === "failed" || repo.history === "large") && (
          <button
            type="button"
            className="btn btn-ghost"
            disabled={busy}
            onClick={() => void download()}
          >
            {repo.history === "failed" ? "Retry" : "Download now"}
          </button>
        )
      )}
    </li>
  );
};

export const SettingsStorage = (): ReactNode => {
  const client = useQueryClient();
  const { data, isPending, isError } = useQuery({
    queryKey: storageKey,
    queryFn: fetchStorage,
    refetchInterval: (query) =>
      query.state.data?.repos.some((repo) => repo.history === "deepening")
        ? DEEPENING_POLL_INTERVAL_MS
        : false,
  });
  const [cleaning, setCleaning] = useState(false);

  const refetch = (): Promise<unknown> => client.invalidateQueries({ queryKey: storageKey });

  const setPolicy = async (policy: StoragePolicy): Promise<void> => {
    await send<StoragePolicy>("PUT", "/api/storage/policy", policy);
    await refetch();
  };

  // "Clean up now" always runs the dry-run first and shows what would go
  // BEFORE applying anything (design §5) — a real gc never fires from a
  // click the user hasn't confirmed the plan for. The confirmed repo list
  // from THIS dry-run is passed back on the apply call (`repos`), so a
  // repo that becomes newly evictable in the gap between the two requests
  // is never swept just because the user confirmed a different list a
  // moment earlier — confirmed plan and applied plan are always the same
  // set of repos, never more.
  const cleanUpNow = async (): Promise<void> => {
    setCleaning(true);
    try {
      const dryRun = await post<GcResult>("/api/storage/gc", { dryRun: true });
      if (dryRun.evicted.length === 0) {
        window.alert("Nothing to clean up right now.");
        return;
      }
      if (!window.confirm(describePlan(dryRun))) return;
      const applied = await post<GcResult>("/api/storage/gc", {
        dryRun: false,
        repos: dryRun.evicted.map((item) => item.repo),
      });
      await refetch();
      if (applied.failed.length > 0) window.alert(describeResult(applied));
    } finally {
      setCleaning(false);
    }
  };

  if (isPending) {
    return (
      <section className="settings-section">
        <h3>Storage</h3>
        <LoadingLine text="Loading…" className="settings-hint loading-line-inline" />
      </section>
    );
  }
  if (isError || !data) {
    return (
      <section className="settings-section">
        <h3>Storage</h3>
        <p className="settings-hint">Storage lifecycle management is unavailable on this server.</p>
      </section>
    );
  }

  // `lastRun` only ever updates when a sweep actually freed something, so
  // it's the one worth surfacing when it exists; `lastSweepAt` (every
  // completed sweep, no-ops included) is the fallback for "the janitor DID
  // run, it just found nothing to do" — otherwise a server that's been up
  // for days with a small, fully-idle-free cache would show nothing at all.
  const cleanedLine = data.lastRun
    ? ` · last cleaned ${relativeTime(data.lastRun.at)} (freed ${formatBytes(data.lastRun.freedBytes)})`
    : data.lastSweepAt
      ? ` · last checked ${relativeTime(data.lastSweepAt)} — nothing to clean up`
      : "";

  return (
    <section className="settings-section">
      <h3>Storage</h3>
      <p className="settings-hint">
        {data.repos.length} repo{data.repos.length === 1 ? "" : "s"} ·{" "}
        {formatBytes(data.totalBytes)} in {data.cacheDir}
        {cleanedLine}
      </p>
      <p className="settings-hint">
        Review state: {data.state.files} PR{data.state.files === 1 ? "" : "s"} ·{" "}
        {formatBytes(data.state.bytes)} — kept forever
      </p>

      <div className="settings-storage-row">
        <span>Remove unused repos after</span>
        <div className="tree-toggle" role="group" aria-label="Remove unused repos after">
          {IDLE_DAYS_OPTIONS.map((option) => (
            <button
              key={option.value}
              type="button"
              className="tree-toggle-btn btn-toggle"
              aria-pressed={data.policy.idleDays === option.value}
              onClick={() => void setPolicy({ ...data.policy, idleDays: option.value })}
            >
              {option.label}
            </button>
          ))}
        </div>
      </div>

      <div className="settings-storage-row">
        <span>Keep the cache under</span>
        <div className="tree-toggle" role="group" aria-label="Keep the cache under">
          {MAX_BYTES_OPTIONS.map((option) => (
            <button
              key={option.value}
              type="button"
              className="tree-toggle-btn btn-toggle"
              aria-pressed={data.policy.maxBytes === option.value}
              onClick={() => void setPolicy({ ...data.policy, maxBytes: option.value })}
            >
              {option.label}
            </button>
          ))}
        </div>
      </div>

      {/* A server from before this feature answers a policy with no `history`
          at all (the field is required in the wire type, absent on the wire) —
          the toggle would then render with nothing pressed and the sentence
          below it would promise behaviour that server does not have. A new UI
          talking to an old purr is a real pairing: `pnpm build:web` output is
          served by whatever binary is running. */}
      {data.policy.history !== undefined && (
        <>
          <div className="settings-storage-row">
            <span>Full history</span>
            <div className="tree-toggle" role="group" aria-label="Full history">
              {HISTORY_OPTIONS.map((option) => (
                <button
                  key={option.value}
                  type="button"
                  className="tree-toggle-btn btn-toggle"
                  aria-pressed={data.policy.history === option.value}
                  onClick={() => void setPolicy({ ...data.policy, history: option.value })}
                >
                  {option.label}
                </button>
              ))}
            </div>
          </div>
          <p className="settings-hint">
            Shallow first: opening a PR fetches only its commits; the rest of the repo's history
            (for blame and file history) downloads afterwards.
          </p>
        </>
      )}

      {data.repos.length > 0 && (
        <ul className="settings-storage-repos">
          {data.repos.map((repo) => (
            <RepoRow key={repo.repo} repo={repo} onChanged={refetch} />
          ))}
        </ul>
      )}

      <button type="button" className="btn" disabled={cleaning} onClick={() => void cleanUpNow()}>
        Clean up now
      </button>
    </section>
  );
};
