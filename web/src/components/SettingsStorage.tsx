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
  { value: 7, label: "7 days" },
  { value: 30, label: "30 days" },
  { value: 90, label: "90 days" },
  { value: 0, label: "Never" },
];

const HISTORY_OPTIONS: Array<{ value: HistoryPolicy; label: string }> = [
  { value: "eager", label: "Up front" },
  { value: "after-open", label: "After opening" },
  { value: "on-demand", label: "When needed" },
  { value: "never", label: "Never automatically" },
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
  { value: 0, label: "No limit" },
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

export const historyPolicyExplanation = (policy: HistoryPolicy): string => {
  switch (policy) {
    case "eager":
      return "Full repository history is downloaded up front when opening a pull request. Supports blame and file history immediately.";
    case "after-open":
      return "Opening a pull request fetches only its commits; the rest of the repository's history (for blame and file history) downloads in the background afterwards.";
    case "on-demand":
      return "Opening a pull request fetches only its commits; full history downloads when needed for blame or file history.";
    case "never":
    default:
      return "Pull requests fetch only their commits. History is never downloaded automatically; manual download remains available per repository.";
  }
};

export const repoEvictionVerdict = (repo: StorageRepoStatus): string => {
  if (repo.protected) return "In use · kept";
  switch (repo.evictable) {
    case "idle":
      return "Eligible for cleanup: idle";
    case "over-cap":
      return "Eligible for cleanup: over size target";
    case "all":
      return "Eligible for cleanup";
    case "no":
    default:
      return "Kept under current policy";
  }
};

/**
 * One repo in the cache: its size, relative last used, server-derived verdict,
 * and a native <details> disclosure for full history download/retry actions.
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
      failureToast(verb === "deepen" ? "Couldn't start the download" : "Couldn't stop it", error);
    } finally {
      setBusy(false);
    }
  };
  const download = (): Promise<void> => act("deepen");
  const cancel = (): Promise<void> => act("cancel");

  const lastUsedText = repo.lastUsedAt
    ? `Used ${relativeTime(repo.lastUsedAt)}`
    : "Last use unknown";

  const verdict = repoEvictionVerdict(repo);

  const historySummary = (): ReactNode => {
    switch (repo.history) {
      case "deepening":
        return (
          <span className="settings-storage-repo-state">
            <Spinner size="sm" />
            Downloading history
            {repo.deepenPercent === null ? "" : ` · ${repo.deepenPercent}%`}
          </span>
        );
      case "failed":
        return <span className="settings-storage-repo-failed">History download failed</span>;
      case "large":
        return <span>Full history not downloaded · large repository</span>;
      case "full":
        return <span>Full history available</span>;
      case "shallow":
      default:
        return <span>PR commits only</span>;
    }
  };

  return (
    <li className="settings-storage-repo">
      <div className="settings-storage-repo-header">
        <span className="settings-storage-repo-name">{repo.repo}</span>
        <span className="settings-storage-repo-bytes">{formatBytes(repo.bytes)}</span>
        <span className="settings-storage-repo-meta">
          {lastUsedText} · {verdict}
        </span>
        {repo.history === "deepening" && (
          <button
            type="button"
            className="btn btn-ghost"
            disabled={busy}
            aria-label={`Stop history download for ${repo.repo}`}
            onClick={() => void cancel()}
          >
            Stop history download
          </button>
        )}
      </div>

      <details className="settings-storage-details">
        <summary className="settings-storage-summary">{historySummary()}</summary>
        <div className="settings-storage-disclosure-body">
          <h5>Full repository history</h5>
          <p className="settings-hint">
            This downloads additional history for this cached repository; it does not open a new PR.
            {repo.history === "large" && (
              <>
                {" "}
                This repository is unusually large, so full history is not downloaded automatically.
              </>
            )}
          </p>
          {(repo.history === "shallow" || repo.history === "large") && (
            <button
              type="button"
              className="btn btn-ghost"
              disabled={busy}
              aria-label={`Download full history for ${repo.repo}`}
              onClick={() => void download()}
            >
              Download full history
            </button>
          )}
          {repo.history === "failed" && (
            <button
              type="button"
              className="btn btn-ghost"
              disabled={busy}
              aria-label={`Retry history download for ${repo.repo}`}
              onClick={() => void download()}
            >
              Retry history download
            </button>
          )}
        </div>
      </details>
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
  const [importing, setImporting] = useState(false);
  const [importResult, setImportResult] = useState<{ copied: string[]; kept: string[] } | null>(
    null,
  );

  const refetch = (): Promise<unknown> => client.invalidateQueries({ queryKey: storageKey });

  const setPolicy = async (policy: StoragePolicy): Promise<void> => {
    await send<StoragePolicy>("PUT", "/api/storage/policy", policy);
    await refetch();
  };

  const runImport = async (): Promise<void> => {
    setImporting(true);
    try {
      const res = await post<{ copied: string[]; kept: string[] }>("/api/storage/import");
      setImportResult(res);
      await refetch();
    } catch (error) {
      failureToast("Import failed", error);
    } finally {
      setImporting(false);
    }
  };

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
      <section className="settings-section settings-storage">
        <h3>Storage</h3>
        <LoadingLine text="Loading…" className="settings-hint loading-line-inline" />
      </section>
    );
  }
  if (isError || !data) {
    return (
      <section className="settings-section settings-storage">
        <h3>Storage</h3>
        <p className="settings-hint">Storage lifecycle management is unavailable on this server.</p>
      </section>
    );
  }

  const cleanedLine = data.lastRun
    ? ` · last cleaned ${relativeTime(data.lastRun.at)} (freed ${formatBytes(data.lastRun.freedBytes)})`
    : data.lastSweepAt
      ? ` · last checked ${relativeTime(data.lastSweepAt)} — nothing to clean up`
      : "";

  return (
    <section className="settings-section settings-storage">
      <h3>Storage</h3>

      {/* 1. Repository cache */}
      <div className="settings-storage-block">
        <h4>Repository cache</h4>
        <p className="settings-hint">
          Local copies created when you open pull requests. They help purr load diffs and repository
          history. These repositories are already cached.
        </p>
        <p className="settings-hint settings-storage-stats">
          {data.repos.length} cached {data.repos.length === 1 ? "repository" : "repositories"} ·{" "}
          {formatBytes(data.totalBytes)}
        </p>
        <p className="settings-hint settings-storage-path">
          {data.cacheDir}
          {cleanedLine}
        </p>
      </div>

      {/* 2. Automatic cleanup */}
      <div className="settings-storage-block">
        <h4>Automatic cleanup</h4>
        <div className="settings-storage-row">
          <span>Remove unused cached repositories after</span>
          <div
            className="tree-toggle"
            role="group"
            aria-label="Remove unused cached repositories after"
          >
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
          <span>Cache size target</span>
          <div className="tree-toggle" role="group" aria-label="Cache size target">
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
        <p className="settings-hint">
          Repositories in use are kept, so the cache may exceed this target.
        </p>
        <button
          type="button"
          className="btn settings-storage-clean-btn"
          disabled={cleaning}
          onClick={() => void cleanUpNow()}
        >
          Clean up now
        </button>
      </div>

      {/* 3. Repository history */}
      {data.policy.history !== undefined && (
        <div className="settings-storage-block">
          <h4>Repository history</h4>
          <div className="settings-storage-row">
            <span>Repository history</span>
            <div className="tree-toggle" role="group" aria-label="Repository history">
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
          <p className="settings-hint">{historyPolicyExplanation(data.policy.history)}</p>
        </div>
      )}

      {/* 4. Cached repositories */}
      <div className="settings-storage-block">
        <h4>Cached repositories</h4>
        {data.repos.length === 0 ? (
          <p className="settings-hint">No cached repositories.</p>
        ) : (
          <ul className="settings-storage-repos">
            {data.repos.map((repo) => (
              <RepoRow key={repo.repo} repo={repo} onChanged={refetch} />
            ))}
          </ul>
        )}
      </div>

      {/* 5. Saved review data */}
      <div className="settings-storage-block settings-storage-saved-data">
        <h4>Saved review data</h4>
        <p className="settings-hint">
          {data.state.files} {data.state.files === 1 ? "PR" : "PRs"} ·{" "}
          {formatBytes(data.state.bytes)}
        </p>
        <p className="settings-hint">
          Cache cleanup deletes only cached repositories. Saved review data is preserved separately
          and is not removed during cleanup.
        </p>
      </div>

      {/* 6. Legacy review data import */}
      {data.host && data.host !== "github.com" && data.hasLegacyData && (
        <div className="settings-storage-block settings-storage-legacy-import">
          <h4>Pre-update review data</h4>
          <p className="settings-hint">
            Review data from before purr supported multiple GitHub hosts is saved in the default
            namespace.
          </p>
          <button
            type="button"
            className="btn settings-storage-clean-btn"
            disabled={importing}
            onClick={() => void runImport()}
          >
            {importing
              ? "Importing…"
              : `Import review data from before the update into ${data.host}`}
          </button>
          {importResult && (
            <div className="settings-storage-block">
              {importResult.copied.length > 0 && (
                <div className="settings-storage-block">
                  <p className="settings-hint">Copied ({importResult.copied.length})</p>
                  <ul className="settings-storage-repos">
                    {importResult.copied.map((item) => (
                      <li key={item} className="settings-storage-path">
                        {item}
                      </li>
                    ))}
                  </ul>
                </div>
              )}
              {importResult.kept.length > 0 && (
                <div className="settings-storage-block">
                  <p className="settings-hint">Kept ({importResult.kept.length})</p>
                  <ul className="settings-storage-repos">
                    {importResult.kept.map((item) => (
                      <li key={item} className="settings-storage-path">
                        {item}
                      </li>
                    ))}
                  </ul>
                </div>
              )}
            </div>
          )}
        </div>
      )}
    </section>
  );
};
