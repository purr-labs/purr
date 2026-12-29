// What the page opens with: `GET /api/launch` says what purr was started on, where, and what it
// offers to open, as far as that is known yet. A `hosts-changed` event says when to ask again.
//
// The servers are in the same answer, so a page that starts asks one question for both.

import { useQuery, type DefaultError, type UseQueryResult } from "@tanstack/react-query";
import type { LaunchPayload } from "@purr/api-types";

import { api } from "../api.ts";
import { adoptHosts, askedNow } from "../lib/hostRevisions.ts";
import { queryClient } from "../queryClient.ts";
import { defineQuery, type QueryDef } from "./define.ts";
import { launchKey } from "./keys.ts";

/** How long the page waits to know what purr was started on, before it opens without it. */
export const LAUNCH_TIMEOUT_MS = 4000;

export const launchQuery = (): QueryDef<LaunchPayload, DefaultError, typeof launchKey> =>
  defineQuery({
    class: "on-demand",
    account: "local",
    queryKey: launchKey,
    staleTime: Number.POSITIVE_INFINITY,
    gcTime: Number.POSITIVE_INFINITY,
    networkMode: "always",
    // The splash is up meanwhile.
    retryDelay: (failures: number) => 250 * 2 ** failures,
    queryFn: async ({ signal }) => {
      const asked = askedNow();
      const answer = await api<LaunchPayload>("/api/launch", { signal });
      await adoptHosts(answer, { asked });
      return answer;
    },
  });

/**
 * Reactive: what `select` takes of the launch, as last answered. The answer holds the servers too,
 * and is read again for their news: a view renders again only for what it takes.
 */
export const useLaunch = <T>(select: (answer: LaunchPayload) => T): UseQueryResult<T> =>
  useQuery({ ...launchQuery(), select });

const startedInRepoOf = ({ currentRepo }: LaunchPayload): LaunchPayload["currentRepo"] =>
  currentRepo;

/** Reactive: the repo of the directory purr was started in; null until it is known. */
export const useStartedInRepo = (): LaunchPayload["currentRepo"] =>
  useLaunch(startedInRepoOf).data ?? null;

/**
 * Asks again, the servers with it. A read under way may have been answered before what is told of
 * now, so it is given up, a first one too, which TanStack Query would join. Given up silently, and
 * with nothing awaited before the next read starts, so that whoever waits for the old one gets the
 * new one's answer: neither what was held before nor a cancellation.
 * Only while a view reads it: otherwise nothing would ask again.
 *
 * Resolves once that read has ended, a failed one too; at once when none was started.
 */
export const rereadLaunch = (): Promise<void> => {
  void queryClient.cancelQueries(
    { queryKey: launchKey, type: "active" },
    { silent: true, revert: false },
  );
  return queryClient.invalidateQueries({ queryKey: launchKey });
};
