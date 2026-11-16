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
import { useQueryClient } from "@tanstack/react-query";
import type { GcResult, HistoryPolicy, StoragePolicy, StorageRepoStatus } from "@purr/api-types";
import { css } from "styled-system/css";

import { Box, Button, Flex, Segmented, Stack, Text } from "@/ui";
import { post, send } from "../api.ts";
import { failureToast } from "../actions.ts";
import { relativeTime } from "../lib/time.ts";
import { formatBytes } from "../lib/storageFormat.ts";
import { storageQuery, useStorage } from "../queries/storage.ts";
import { LoadingLine, Spinner } from "./Spinner.tsx";

const sectionTitleClass = css({
  fontSize: "caption",
  fontWeight: "semibold",
  color: "text.muted",
});

const loadingCaptionClass = css({
  fontSize: "caption",
});

const storageBlockClass = css({
  paddingTop: "5.5",
  display: "flex",
  flexDirection: "column",
  gap: "4",
});

const blockHeadingClass = css({
  fontSize: "body",
  fontWeight: "semibold",
  color: "text",
});

const storagePathClass = css({
  fontFamily: "mono",
  fontSize: "small",
  color: "text.muted",
  wordBreak: "break-all",
  userSelect: "text",
});

const reposListClass = css({
  paddingTop: "4",
  display: "flex",
  flexDirection: "column",
  gap: "4",
});

const repoCardClass = css({
  display: "flex",
  flexDirection: "column",
  gap: "3",
  paddingBlock: "4",
  paddingInline: "4.5",
  borderWidth: "1px",
  borderStyle: "solid",
  borderColor: "hairline.soft",
  borderRadius: "md",
  background: "bg.sunken",
  fontSize: "caption",
  color: "text.muted",
});

const repoNameClass = css({
  fontFamily: "mono",
  fontWeight: "medium",
  color: "text",
  wordBreak: "break-all",
});

const repoStateClass = css({
  display: "inline-flex",
  alignItems: "center",
  gap: "loadingGapTight",
});

const detailsClass = css({
  paddingTop: "2",
});

const summaryClass = css({
  cursor: "pointer",
  fontSize: "caption",
  color: "text.muted",
  userSelect: "none",
  display: "inline-flex",
  alignItems: "center",
  gap: "3",
  "&:hover": {
    color: "text",
  },
});

const disclosureBodyClass = css({
  paddingLeft: "4.5",
  borderLeftWidth: "2px",
  borderLeftStyle: "solid",
  borderLeftColor: "hairline",
  display: "flex",
  flexDirection: "column",
  gap: "3",
});

const disclosureTitleClass = css({
  fontSize: "caption",
  fontWeight: "medium",
  color: "text",
});

const savedDataClass = css({
  borderTopWidth: "1px",
  borderTopStyle: "solid",
  borderTopColor: "hairline",
  paddingTop: "5.5",
  display: "flex",
  flexDirection: "column",
  gap: "4",
});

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
          <span className={repoStateClass}>
            <Spinner size="sm" />
            Downloading history
            {repo.deepenPercent === null ? "" : ` · ${repo.deepenPercent}%`}
          </span>
        );
      case "failed":
        return (
          <Text as="span" size="caption" tone="warning">
            History download failed
          </Text>
        );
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
    <div role="listitem" className={repoCardClass}>
      <Flex align="baseline" wrap="wrap" justify="space-between" css={{ gap: "4" }}>
        <span className={repoNameClass}>{repo.repo}</span>
        <Text as="span" size="small" tone="muted" tabular>
          {formatBytes(repo.bytes)}
        </Text>
        <Text as="span" size="small" tone="muted">
          {lastUsedText} · {verdict}
        </Text>
        {repo.history === "deepening" && (
          <Button
            variant="ghost"
            disabled={busy}
            aria-label={`Stop history download for ${repo.repo}`}
            onClick={() => void cancel()}
          >
            Stop history download
          </Button>
        )}
      </Flex>

      <details className={detailsClass}>
        <summary className={summaryClass}>{historySummary()}</summary>
        <Box css={{ paddingTop: "4" }}>
          <div className={disclosureBodyClass}>
            <div role="heading" aria-level={5} className={disclosureTitleClass}>
              Full repository history
            </div>
            <Text as="div" size="caption" tone="muted">
              This downloads additional history for this cached repository; it does not open a new
              PR.
              {repo.history === "large" && (
                <>
                  {" "}
                  This repository is unusually large, so full history is not downloaded
                  automatically.
                </>
              )}
            </Text>
            {(repo.history === "shallow" || repo.history === "large") && (
              <Flex>
                <Button
                  variant="ghost"
                  disabled={busy}
                  aria-label={`Download full history for ${repo.repo}`}
                  onClick={() => void download()}
                >
                  Download full history
                </Button>
              </Flex>
            )}
            {repo.history === "failed" && (
              <Flex>
                <Button
                  variant="ghost"
                  disabled={busy}
                  aria-label={`Retry history download for ${repo.repo}`}
                  onClick={() => void download()}
                >
                  Retry history download
                </Button>
              </Flex>
            )}
          </div>
        </Box>
      </details>
    </div>
  );
};

export const SettingsStorage = (): ReactNode => {
  const client = useQueryClient();
  const refetch = (): Promise<void> =>
    client.invalidateQueries({ queryKey: storageQuery().queryKey, exact: true });
  const { data, isPending, isError } = useStorage();
  const [cleaning, setCleaning] = useState(false);
  const [importing, setImporting] = useState(false);
  const [importResult, setImportResult] = useState<{ copied: string[]; kept: string[] } | null>(
    null,
  );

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
      <Stack gap="4">
        <div role="heading" aria-level={3} className={sectionTitleClass}>
          Storage
        </div>
        <LoadingLine text="Loading…" inline className={loadingCaptionClass} />
      </Stack>
    );
  }
  if (isError || !data) {
    return (
      <Stack gap="4">
        <div role="heading" aria-level={3} className={sectionTitleClass}>
          Storage
        </div>
        <Text as="div" size="caption" tone="muted">
          Storage lifecycle management is unavailable on this server.
        </Text>
      </Stack>
    );
  }

  const cleanedLine = data.lastRun
    ? ` · last cleaned ${relativeTime(data.lastRun.at)} (freed ${formatBytes(data.lastRun.freedBytes)})`
    : data.lastSweepAt
      ? ` · last checked ${relativeTime(data.lastSweepAt)} — nothing to clean up`
      : "";

  return (
    <Stack gap="4">
      <div role="heading" aria-level={3} className={sectionTitleClass}>
        Storage
      </div>

      {/* 1. Repository cache */}
      <div className={storageBlockClass}>
        <div role="heading" aria-level={4} className={blockHeadingClass}>
          Repository cache
        </div>
        <Text as="div" size="caption" tone="muted">
          Local copies created when you open pull requests. They help purr load diffs and repository
          history. These repositories are already cached.
        </Text>
        <Text as="div" size="caption" tone="muted">
          {data.repos.length} cached {data.repos.length === 1 ? "repository" : "repositories"} ·{" "}
          {formatBytes(data.totalBytes)}
        </Text>
        <div className={storagePathClass}>
          {data.cacheDir}
          {cleanedLine}
        </div>
      </div>

      {/* 2. Automatic cleanup */}
      <div className={storageBlockClass}>
        <div role="heading" aria-level={4} className={blockHeadingClass}>
          Automatic cleanup
        </div>
        <Flex align="center" justify="space-between" css={{ gap: "5" }}>
          <Text as="span" size="caption">
            Remove unused cached repositories after
          </Text>
          <Segmented
            aria-label="Remove unused cached repositories after"
            itemRole="button"
            value={String(data.policy.idleDays)}
            onValueChange={(value) => void setPolicy({ ...data.policy, idleDays: Number(value) })}
            options={IDLE_DAYS_OPTIONS.map((option) => ({
              value: String(option.value),
              label: option.label,
            }))}
          />
        </Flex>

        <Flex align="center" justify="space-between" css={{ gap: "5" }}>
          <Text as="span" size="caption">
            Cache size target
          </Text>
          <Segmented
            aria-label="Cache size target"
            itemRole="button"
            value={String(data.policy.maxBytes)}
            onValueChange={(value) => void setPolicy({ ...data.policy, maxBytes: Number(value) })}
            options={MAX_BYTES_OPTIONS.map((option) => ({
              value: String(option.value),
              label: option.label,
            }))}
          />
        </Flex>
        <Text as="div" size="caption" tone="muted">
          Repositories in use are kept, so the cache may exceed this target.
        </Text>
        <Flex css={{ paddingTop: "2" }}>
          <Button disabled={cleaning} onClick={() => void cleanUpNow()}>
            Clean up now
          </Button>
        </Flex>
      </div>

      {/* 3. Repository history */}
      {data.policy.history !== undefined && (
        <div className={storageBlockClass}>
          <div role="heading" aria-level={4} className={blockHeadingClass}>
            Repository history
          </div>
          <Flex align="center" justify="space-between" css={{ gap: "5" }}>
            <Text as="span" size="caption">
              Repository history
            </Text>
            <Segmented
              aria-label="Repository history"
              itemRole="button"
              value={data.policy.history}
              onValueChange={(value) => void setPolicy({ ...data.policy, history: value })}
              options={HISTORY_OPTIONS}
            />
          </Flex>
          <Text as="div" size="caption" tone="muted">
            {historyPolicyExplanation(data.policy.history)}
          </Text>
        </div>
      )}

      {/* 4. Cached repositories */}
      <div className={storageBlockClass}>
        <div role="heading" aria-level={4} className={blockHeadingClass}>
          Cached repositories
        </div>
        {data.repos.length === 0 ? (
          <Text as="div" size="caption" tone="muted">
            No cached repositories.
          </Text>
        ) : (
          <div role="list" className={reposListClass}>
            {data.repos.map((repo) => (
              <RepoRow key={repo.repo} repo={repo} onChanged={refetch} />
            ))}
          </div>
        )}
      </div>

      {/* 5. Saved review data */}
      <Box css={{ paddingTop: "6" }}>
        <div className={savedDataClass}>
          <div role="heading" aria-level={4} className={blockHeadingClass}>
            Saved review data
          </div>
          <Text as="div" size="caption" tone="muted">
            {data.state.files} {data.state.files === 1 ? "PR" : "PRs"} ·{" "}
            {formatBytes(data.state.bytes)}
          </Text>
          <Text as="div" size="caption" tone="muted">
            Cache cleanup deletes only cached repositories. Saved review data is preserved
            separately and is not removed during cleanup.
          </Text>
        </div>
      </Box>

      {/* 6. Legacy review data import */}
      {data.host && data.host !== "github.com" && data.hasLegacyData && (
        <div className={storageBlockClass}>
          <div role="heading" aria-level={4} className={blockHeadingClass}>
            Pre-update review data
          </div>
          <Text as="div" size="caption" tone="muted">
            Review data from before purr supported multiple GitHub hosts is saved in the default
            namespace.
          </Text>
          <Flex css={{ paddingTop: "2" }}>
            <Button disabled={importing} onClick={() => void runImport()}>
              {importing
                ? "Importing…"
                : `Import review data from before the update into ${data.host}`}
            </Button>
          </Flex>
          {importResult && (
            <div className={storageBlockClass}>
              {importResult.copied.length > 0 && (
                <div className={storageBlockClass}>
                  <Text as="div" size="caption" tone="muted">
                    Copied ({importResult.copied.length})
                  </Text>
                  <div role="list" className={reposListClass}>
                    {importResult.copied.map((item) => (
                      <div role="listitem" key={item} className={storagePathClass}>
                        {item}
                      </div>
                    ))}
                  </div>
                </div>
              )}
              {importResult.kept.length > 0 && (
                <div className={storageBlockClass}>
                  <Text as="div" size="caption" tone="muted">
                    Kept ({importResult.kept.length})
                  </Text>
                  <div role="list" className={reposListClass}>
                    {importResult.kept.map((item) => (
                      <div role="listitem" key={item} className={storagePathClass}>
                        {item}
                      </div>
                    ))}
                  </div>
                </div>
              )}
            </div>
          )}
        </div>
      )}
    </Stack>
  );
};
