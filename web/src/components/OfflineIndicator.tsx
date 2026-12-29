// The header's offline indicator and the offline↔online snackbars. Two
// signals drive it: the server's connectivity verdict (can `gh` reach
// GitHub? — polled with the servers, `GET /api/hosts`) and the browser's own
// navigator.onLine as an instant local hint (the purr server is local, so
// its requests keep succeeding even with the network cable pulled). Either
// saying "offline" shows the chip; the offline→online transition toasts
// "Back online — syncing…" when comments wait in the outbox, and a NEW
// completed replay toasts its outcome ("Synced N pending comments" or the
// failure count) and refetches review data so the local chips resolve. With
// several servers all of these name the ones they are about.

import { useEffect, useRef, useState, type ReactNode } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { css } from "styled-system/css";
import { isArea } from "../queries/keys.ts";

import {
  hasPartOfHost,
  refetchReconnected,
  rereadHosts,
  useConnections,
  useHostOnline,
  type HostConnection,
} from "../queries/hosts.ts";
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

const offlineNamesClass = css({
  maxWidth: "[280px]",
  overflow: "hidden",
  textOverflow: "ellipsis",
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
  const [online, setOnline] = useState(() => navigator.onLine);
  useEffect(() => {
    const update = (): void => {
      setOnline(navigator.onLine);
      // The browser's word is a hint; the server's gh-based verdict is the
      // truth — ask it right away rather than waiting out the poll interval.
      rereadHosts();
    };
    window.addEventListener("online", update);
    window.addEventListener("offline", update);
    return () => {
      window.removeEventListener("online", update);
      window.removeEventListener("offline", update);
    };
  }, []);
  return online;
};

const plural = (count: number): string => (count === 1 ? "" : "s");

/**
 * Whether `host` is reachable, as the chip below decides it: the browser's own
 * word AND the server's gh-based verdict, with "no data yet" counting as online
 * so a first load never flashes a false offline state.
 *
 * Exported because the merge box needs the SAME verdict (§3.5): it disables its
 * split button with "Offline — merging is disabled" before a request is made. Two
 * separate derivations of "are we offline" would eventually disagree, and the one
 * place that must not is the button for an irreversible action. The server's
 * `requireOnline` remains the check of record — this only saves a round-trip.
 */
export const useGithubReachable = (host: string | undefined): boolean => {
  const browserOnline = useBrowserOnline();
  return useHostOnline(host) && browserOnline;
};

/** The servers out of reach: every one while the browser says it is offline. */
const outOfReach = (connections: readonly HostConnection[], browserOnline: boolean): string[] =>
  connections
    .filter(({ connectivity }) => !browserOnline || connectivity?.online === false)
    .map(({ host }) => host);

/** How many comments wait to be sent to `hosts`. */
const pendingTo = (connections: readonly HostConnection[], hosts: readonly string[]): number =>
  connections.reduce(
    (count, { host, connectivity }) =>
      hosts.includes(host) ? count + (connectivity?.outboxCount ?? 0) : count,
    0,
  );

const verb = (hosts: readonly string[]): string => (hosts.length === 1 ? "is" : "are");
const theirs = (hosts: readonly string[]): string => (hosts.length === 1 ? "its" : "their");
const they = (hosts: readonly string[]): string => (hosts.length === 1 ? "it's" : "they're");

/**
 * Re-asks everything whose answer depended on a server being reachable, once that server is
 * again, and nothing of another. Without this the landing's table and search box kept their
 * offline results for their full 60s staleTime after purr was demonstrably back.
 */
const useReconnectRefetch = (down: readonly string[]): void => {
  // The servers out of reach, in one string: the same servers are the same dependency.
  const unreachable = JSON.stringify(down);
  const previous = useRef<readonly string[]>([]);
  useEffect(() => {
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- written above
    const now = JSON.parse(unreachable) as string[];
    const back = previous.current.filter((host) => !now.includes(host));
    previous.current = now;
    refetchReconnected(back);
  }, [unreachable]);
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
  const connections = useConnections();
  const browserOnline = useBrowserOnline();
  const several = connections.length > 1;
  // No data yet (first load) counts as online — no flash of a false chip. The
  // same verdict the merge box reads (see `useGithubReachable`).
  const down = outOfReach(connections, browserOnline);
  const downNames = down.join(", ");
  const offline = !browserOnline || down.length > 0;
  const outboxCount = pendingTo(connections, several ? down : connections.map(({ host }) => host));
  // A tab whose change no connection reaches is not offline with GitHub: GitHub's outage is
  // named as GitHub's, and its outbox's promise is not made for this tab.
  const notThisTab = variant === "pr" && servedWithoutConnection;

  useReconnectRefetch(down);

  // The offline↔online snackbars fire on transitions only — the first
  // observation is a state, not a transition.
  const previousOffline = useRef<boolean | null>(null);
  useEffect(() => {
    const previous = previousOffline.current;
    previousOffline.current = offline;
    if (several || previous === null || previous === offline) return;
    if (offline) {
      toast(
        notThisTab
          ? "GitHub is unreachable — comments on its PRs will be saved locally and synced later"
          : "You're offline — comments will be saved locally and synced later",
      );
    } else {
      const back = notThisTab ? "GitHub is reachable again" : "Back online";
      toast(outboxCount > 0 ? `${back} — syncing…` : back);
    }
  }, [several, offline, outboxCount, notThisTab]);

  // The same with several servers, each by its own transition: what one says first is none.
  const previousUp = useRef(new Map<string, boolean>());
  useEffect(() => {
    const went: string[] = [];
    const back: string[] = [];
    for (const { host, connectivity } of connections) {
      if (connectivity === null) continue;
      const up = browserOnline && connectivity.online;
      const previous = previousUp.current.get(host);
      previousUp.current.set(host, up);
      if (previous !== undefined && previous !== up) (up ? back : went).push(host);
    }
    if (!several) return;
    // One toast replaces another, so what goes as another comes back is said with it.
    const said: string[] = [];
    if (went.length > 0) {
      said.push(
        `${went.join(", ")} ${verb(went)} unreachable — comments on ${theirs(went)} PRs will be saved locally and synced later`,
      );
    }
    if (back.length > 0) {
      const syncing = pendingTo(connections, back) > 0 ? " — syncing…" : "";
      said.push(`${back.join(", ")} ${verb(back)} reachable again${syncing}`);
    }
    if (said.length > 0) toast(said.join(". "));
  }, [several, connections, browserOnline]);

  // A NEW completed replay (a lastSync we haven't seen this page load —
  // `undefined` start, so a stale result from before a reload never toasts)
  // reports its outcome and refetches review data so local chips resolve
  // into the real synced comments.
  const previousSyncAt = useRef(new Map<string, string | null>());
  useEffect(() => {
    for (const { host, connectivity } of connections) {
      // One of several that hasn't said its connection yet may say a result from before.
      if (several && connectivity === null) continue;
      const lastSync = connectivity?.lastSync ?? null;
      const previous = previousSyncAt.current.get(host);
      previousSyncAt.current.set(host, lastSync?.at ?? null);
      if (previous === undefined || lastSync === null || lastSync.at === previous) continue;
      const { synced, failed } = lastSync;
      const to = several ? ` to ${host}` : "";
      if (failed > 0) {
        toast(
          `Couldn't sync ${failed} comment${plural(failed)}${to} — kept locally` +
            (synced > 0 ? ` (${synced} synced)` : ""),
        );
      } else if (synced > 0) {
        toast(`Synced ${synced} pending comment${plural(synced)}${to}`);
      }
      void client.invalidateQueries({
        predicate: ({ queryKey }) =>
          isArea(queryKey, "review") && (!several || hasPartOfHost(queryKey, host)),
      });
    }
  }, [connections, several, client]);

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
  const landing = variant === "landing";
  const tooltip = several
    ? landing
      ? `${downNames} ${verb(down)} unreachable — ${theirs(down)} PRs here are what purr already has; they refresh when ${they(down)} back online`
      : `${downNames} ${verb(down)} unreachable — reviewing keeps working; comments on ${theirs(down)} PRs are saved locally and synced when ${they(down)} back online`
    : landing
      ? "GitHub is unreachable — this list is what purr already has; it refreshes itself when you're back online"
      : "GitHub is unreachable — reviewing keeps working; comments are saved locally and synced when you're back online";
  return (
    <Tooltip content={tooltip}>
      <span data-offline-chip="" className={offlineChipClass} role="status">
        <CloudOffIcon />{" "}
        {several ? <span className={offlineNamesClass}>Offline: {downNames}</span> : "Offline"}
        {outboxCount > 0 && <span className={offlineCountClass}>{outboxCount} pending</span>}
      </span>
    </Tooltip>
  );
};
