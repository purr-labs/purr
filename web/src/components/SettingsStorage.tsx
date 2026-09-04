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
import type { GcResult, StoragePayload, StoragePolicy } from "@purr/api-types";

import { api, post, send } from "../api.ts";
import { relativeTime } from "../lib/time.ts";
import { formatBytes } from "../lib/storageFormat.ts";
import { LoadingLine } from "./Spinner.tsx";

export const storageKey = ["storage"] as const;

const fetchStorage = (): Promise<StoragePayload> => api<StoragePayload>("/api/storage");

const IDLE_DAYS_OPTIONS: Array<{ value: number; label: string }> = [
  { value: 7, label: "7" },
  { value: 30, label: "30" },
  { value: 90, label: "90" },
  { value: 0, label: "never" },
];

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

export const SettingsStorage = (): ReactNode => {
  const client = useQueryClient();
  const { data, isPending, isError } = useQuery({ queryKey: storageKey, queryFn: fetchStorage });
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
        <LoadingLine text="Loading…" className="settings-hint" />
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

      <button type="button" className="btn" disabled={cleaning} onClick={() => void cleanUpNow()}>
        Clean up now
      </button>
    </section>
  );
};
