// The header's offline indicator and the offline↔online snackbars. Two
// signals drive it: the server's connectivity verdict (can `gh` reach
// GitHub? — polled via /api/connectivity) and the browser's own
// navigator.onLine as an instant local hint (the purr server is local, so
// its requests keep succeeding even with the network cable pulled). Either
// saying "offline" shows the chip; the offline→online transition toasts
// "Back online — syncing…" when comments wait in the outbox, and a NEW
// completed replay toasts its outcome ("Synced N pending comments" or the
// failure count) and refetches review data so the local chips resolve.

import { useEffect, useRef, useState, type ReactNode } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { css } from "styled-system/css";
import { isArea } from "../queries/keys.ts";

import { connectivityKey, useConnectivity } from "../queries.ts";
import { toast, useUi } from "../store.ts";
import {
  recoverNow,
  RECOVERING_TEXT,
  useRecovering,
  useWaitingForServer,
} from "../lib/reviewQueue.ts";
import { Button, Tooltip } from "@/ui";

const cloudOffIconClass = css({
  flex: "none",
  verticalAlign: "[-1px]",
});

const offlineChipClass = css({
  fontFamily: "[inherit]",
  fontSize: "small",
  display: "inline-flex",
  alignItems: "center",
  gap: "2",
  height: "[18px]",
  background: "control.bg",
  border: "none",
  borderRadius: "full",
  paddingBlock: "0",
  paddingInline: "3.5",
  color: "yellow",
  whiteSpace: "nowrap",
  boxSizing: "border-box",
});

const offlineCountClass = css({
  color: "text.muted",
});

/** A small cloud-with-a-slash glyph, shared with the local-comment chips. */
export const CloudOffIcon = (): ReactNode => (
  <svg
    data-cloud-off-icon=""
    className={cloudOffIconClass}
    viewBox="0 0 16 16"
    width="12"
    height="12"
    aria-hidden="true"
    fill="none"
    stroke="currentColor"
    strokeWidth="1.5"
    strokeLinecap="round"
    strokeLinejoin="round"
  >
    <path d="M4.8 5.2A3.5 3.5 0 0 1 11.4 6.3 2.8 2.8 0 0 1 13.6 9.9M11 12H4.5A2.5 2.5 0 0 1 3 7.5" />
    <path d="M2 2l12 12" />
  </svg>
);

/** `navigator.onLine`, live — plus an immediate server re-check on each flip. */
export const useBrowserOnline = (): boolean => {
  const client = useQueryClient();
  const [online, setOnline] = useState(() => navigator.onLine);
  useEffect(() => {
    const update = (): void => {
      setOnline(navigator.onLine);
      // The browser's word is a hint; the server's gh-based verdict is the
      // truth — ask it right away rather than waiting out the poll interval.
      void client.invalidateQueries({ queryKey: connectivityKey });
    };
    window.addEventListener("online", update);
    window.addEventListener("offline", update);
    return () => {
      window.removeEventListener("online", update);
      window.removeEventListener("offline", update);
    };
  }, [client]);
  return online;
};

const plural = (count: number): string => (count === 1 ? "" : "s");

/**
 * Whether GitHub is reachable, as the chip below decides it: the browser's own
 * word AND the server's gh-based verdict, with "no data yet" counting as online
 * so a first load never flashes a false offline state.
 *
 * Exported because the merge box needs the SAME verdict (§3.5): it disables its
 * split button with "Offline — merging is disabled" before a request is made. Two
 * separate derivations of "are we offline" would eventually disagree, and the one
 * place that must not is the button for an irreversible action. The server's
 * `requireOnline` remains the check of record — this only saves a round-trip.
 */
export const useGithubReachable = (): boolean => {
  const connectivity = useConnectivity().data;
  return useBrowserOnline() && connectivity?.online !== false;
};

/**
 * The offline chip, and the reconnect refresh behind it.
 *
 * `variant="landing"` is the same state on the dashboard, which had no indicator
 * at all: its PR table and search box are the two surfaces MOST likely to be
 * showing stale offline results, and they were the two with nothing to say so.
 */
export const OfflineIndicator = ({
  variant = "pr",
  servedWithoutConnection = false,
}: {
  variant?: "pr" | "landing";
  /**
   * The PR's session says no connection reaches its change (`useServedWithoutConnection`):
   * passed by the PR's header, which reads it inside the PR's provider.
   */
  servedWithoutConnection?: boolean;
} = {}): ReactNode => {
  const client = useQueryClient();
  const connectivity = useConnectivity().data;
  // No data yet (first load) counts as online — no flash of a false chip. The
  // same verdict the merge box reads (see `useGithubReachable`).
  const offline = !useGithubReachable();
  const outboxCount = connectivity?.outboxCount ?? 0;
  // A tab whose change no connection reaches is not offline with GitHub: GitHub's outage is
  // named as GitHub's, and its outbox's promise is not made for this tab.
  const notThisTab = variant === "pr" && servedWithoutConnection;

  // The offline↔online snackbars fire on transitions only — the first
  // observation is a state, not a transition.
  const previousOffline = useRef<boolean | null>(null);
  useEffect(() => {
    const previous = previousOffline.current;
    previousOffline.current = offline;
    if (previous === null || previous === offline) return;
    if (offline) {
      toast(
        notThisTab
          ? "GitHub is unreachable — comments on its PRs will be saved locally and synced later"
          : "You're offline — comments will be saved locally and synced later",
      );
    } else {
      const back = notThisTab ? "GitHub is reachable again" : "Back online";
      toast(outboxCount > 0 ? `${back} — syncing…` : back);
      // Re-ask everything whose answer depended on GitHub being reachable. Without
      // this the landing's table and search box kept their offline results for
      // their full 60s staleTime after purr was demonstrably back.
      void client.invalidateQueries({
        predicate: (query) => query.meta?.recoverOnReconnect === true,
      });
    }
  }, [offline, outboxCount, client, notThisTab]);

  // A NEW completed replay (a lastSync we haven't seen this page load —
  // `undefined` start, so a stale result from before a reload never toasts)
  // reports its outcome and refetches review data so local chips resolve
  // into the real synced comments.
  const lastSync = connectivity?.lastSync ?? null;
  const previousSyncAt = useRef<string | null | undefined>(undefined);
  useEffect(() => {
    const previous = previousSyncAt.current;
    previousSyncAt.current = lastSync?.at ?? null;
    if (previous === undefined || lastSync === null || lastSync.at === previous) return;
    const { synced, failed } = lastSync;
    if (failed > 0) {
      toast(
        `Couldn't sync ${failed} comment${plural(failed)} — kept locally` +
          (synced > 0 ? ` (${synced} synced)` : ""),
      );
    } else if (synced > 0) {
      toast(`Synced ${synced} pending comment${plural(synced)}`);
    }
    void client.invalidateQueries({ predicate: (query) => isArea(query.queryKey, "review") });
  }, [lastSync]);

  const pr = useUi((s) => s.pr);
  const waitingForServer = useWaitingForServer(pr);
  const recovering = useRecovering(pr);
  const [recoverBusy, setRecoverBusy] = useState(false);

  // Only a local change's writes are held for recovery, and it is the one to recover now.
  if (recovering && pr !== null) {
    const recover = (): void => {
      setRecoverBusy(true);
      recoverNow(pr)
        .catch((error: unknown) => {
          toast(`Recovering failed: ${error instanceof Error ? error.message : String(error)}`);
        })
        .finally(() => setRecoverBusy(false));
    };
    return (
      <span data-offline-chip="" data-recovering="" className={offlineChipClass} role="status">
        {RECOVERING_TEXT}
        <Button variant="ghost" size="sm" disabled={recoverBusy} onClick={recover}>
          Recover now
        </Button>
      </span>
    );
  }

  if (waitingForServer) {
    return (
      <span data-offline-chip="" data-waiting-server="" className={offlineChipClass} role="status">
        Waiting for the server…
      </span>
    );
  }

  if (!offline || notThisTab) return null;
  const tooltip =
    variant === "landing"
      ? "GitHub is unreachable — this list is what purr already has; it refreshes itself when you're back online"
      : "GitHub is unreachable — reviewing keeps working; comments are saved locally and synced when you're back online";
  return (
    <Tooltip content={tooltip}>
      <span data-offline-chip="" className={offlineChipClass} role="status">
        <CloudOffIcon /> Offline
        {outboxCount > 0 && <span className={offlineCountClass}>{outboxCount} pending</span>}
      </span>
    </Tooltip>
  );
};
