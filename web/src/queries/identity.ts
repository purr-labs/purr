import { previousGithubData, useHostRevision } from "./account.ts";
import { useEffect, useMemo, useRef } from "react";
import { useQueries, useQuery, useQueryClient, type DefaultError } from "@tanstack/react-query";
import type { PrIdentitiesPayload } from "@purr/api-types";
import { api } from "../api.ts";
import { adoptPrDetails, upsertTabIdentity } from "../store.ts";
import { defaultRefetchInterval, defineQuery, type QueryDef } from "./define.ts";
import { identityQueryKey, prKey } from "./keys.ts";
import { useSeveralFingerprint } from "./hosts.ts";
import { useSession } from "./session.ts";
import { useReview } from "./review.ts";

import type { PrTab } from "../lib/prRef.ts";
export const MAX_IDENTITY_KEYS_PER_REQUEST = 64;

export const identityRequestParam = (keys: readonly string[]): string => keys.toSorted().join(",");

export interface QueryIntervalContext {
  state: {
    status: string;
    error?: unknown;
    errorUpdateCount: number;
  };
  options?: {
    meta?: {
      terminal?: (error: unknown) => boolean;
    };
  };
}

/**
 * The longest delay a timer honours: above 2^31 - 1 ms it fires at once, so a far next attempt
 * (the server's clock ahead of the browser's) would refetch in a storm. Not
 * `MAX_DEGRADED_DELAY_MS`: the server's deadline is respected beyond that (retry.test.ts).
 */
export const MAX_TIMER_DELAY_MS = 2 ** 31 - 1;

export const computeIdentityInterval = (
  data: PrIdentitiesPayload | undefined,
  _query?: QueryIntervalContext,
  now = Date.now,
): number | false => {
  if (data !== undefined) {
    const raw = data.nextAttemptAt !== undefined ? data.nextAttemptAt : data.remote?.nextAttemptAt;
    if (raw === null) return false;
    if (typeof raw === "string") {
      const parsed = Date.parse(raw);
      if (!Number.isNaN(parsed)) {
        return Math.min(MAX_TIMER_DELAY_MS, Math.max(1_000, parsed - now()));
      }
    }
    return false;
  }
  return false;
};

/**
 * The identities of the PRs `requested` names: locators (`prs`), or text references read from PR
 * bodies (`refs`), which only the server reads. The answer is keyed as they were sent.
 */
export const identityQuery = (
  by: "prs" | "refs",
  requested: string,
): QueryDef<PrIdentitiesPayload, DefaultError, ReturnType<typeof identityQueryKey>> =>
  defineQuery({
    class: "live",
    account: "github",
    queryKey: identityQueryKey(by, requested),
    refetchInterval: (q) =>
      q.state.status === "success"
        ? computeIdentityInterval(q.state.data, q)
        : defaultRefetchInterval(q),
    queryFn: () =>
      api<PrIdentitiesPayload>(`/api/prs/identity?${by}=${encodeURIComponent(requested)}`),
  });

const CROSS_REPO_REFERENCE = /(?:^|[^\w/])([A-Za-z0-9._-]+)\/([A-Za-z0-9._-]+)#(\d+)(?!\w)/g;
const OWN_REPO_REFERENCE = /(?:^|[^\w/])(?:#|GH-|gh-)(\d+)(?!\w)/g;

/**
 * The PR references (`owner/repo#n`, lowercase) written in `bodies`: text for the server to read
 * (`?refs=`), never a key the client builds a PR from.
 */
export const collectReferenceKeys = (
  bodies: readonly (string | null | undefined)[],
  repo: string | undefined,
): string[] => {
  const keys = new Set<string>();
  const add = (repoPath: string, raw: string): void => {
    const value = Number(raw);
    if (Number.isSafeInteger(value) && value > 0) {
      keys.add(`${repoPath.toLowerCase()}#${String(value)}`);
    }
  };
  for (const body of bodies) {
    if (!body) continue;
    for (const match of body.matchAll(CROSS_REPO_REFERENCE)) {
      add(`${match[1]!}/${match[2]!}`, match[3]!);
    }
    if (repo) {
      for (const match of body.matchAll(OWN_REPO_REFERENCE)) {
        add(repo, match[1]!);
      }
    }
  }
  return [...keys].toSorted();
};

export const useConfirmedPulls = (repo: string | undefined): ReadonlySet<string> => {
  const client = useQueryClient();
  // The text references of a comment name no server, so only an only server answers them.
  useHostRevision(undefined);
  const { data: sessionData } = useSession();
  const { data: reviewData } = useReview();
  const keys = useMemo(
    () =>
      collectReferenceKeys(
        [
          sessionData?.pr.body,
          ...(reviewData?.threads?.flatMap((thread) => thread.comments.map((c) => c.body)) ?? []),
          ...(reviewData?.conversation?.map((comment) => comment.body) ?? []),
        ],
        repo,
      ).slice(0, MAX_IDENTITY_KEYS_PER_REQUEST),
    [sessionData?.pr.body, reviewData?.threads, reviewData?.conversation, repo],
  );
  const requested = identityRequestParam(keys);
  const def = identityQuery("refs", requested);
  const query = useQuery({
    ...def,
    enabled: keys.length > 0,
    placeholderData: () => previousGithubData<PrIdentitiesPayload>(client, def.queryKey),
  });
  const { data } = query;
  return useMemo(() => {
    if (data?.remote.status !== "ok") return new Set<string>();
    return new Set(Object.keys(data.identities));
  }, [data]);
};

/* oxlint-disable @tanstack/query/no-unstable-deps */
export const useTabIdentities = (tabs: readonly PrTab[]): void => {
  const client = useQueryClient();
  const account = useHostRevision(undefined);
  const accounts = useSeveralFingerprint();
  const allKeys = useMemo(() => tabs.map(prKey), [tabs]);
  const chunks = useMemo(() => {
    if (allKeys.length === 0) return [];
    const res: string[] = [];
    for (let i = 0; i < allKeys.length; i += MAX_IDENTITY_KEYS_PER_REQUEST) {
      res.push(identityRequestParam(allKeys.slice(i, i + MAX_IDENTITY_KEYS_PER_REQUEST)));
    }
    return res;
  }, [allKeys]);

  const queries = useMemo(
    () =>
      chunks.map((chunk) => {
        const def = identityQuery("prs", chunk);
        return {
          ...def,
          enabled: chunk !== "",
          placeholderData: () => previousGithubData<PrIdentitiesPayload>(client, def.queryKey),
        };
      }),
    [chunks, client, account, accounts],
  );
  const results = useQueries({ queries });
  for (const res of results) {
    void res.data;
  }
  const lastAccepted = useRef<Map<string, PrIdentitiesPayload>>(new Map());

  useEffect(() => {
    const chunkSet = new Set(chunks);
    for (const k of lastAccepted.current.keys()) {
      if (!chunkSet.has(k)) lastAccepted.current.delete(k);
    }
    for (let i = 0; i < chunks.length; i++) {
      const chunk = chunks[i]!;
      const res = results[i];
      if (!res?.data?.identities) continue;
      if (lastAccepted.current.get(chunk) !== res.data) {
        lastAccepted.current.set(chunk, res.data);
        for (const [locator, identity] of Object.entries(res.data.identities)) {
          if (identity.ref) adoptPrDetails(identity.ref);
          upsertTabIdentity({ locator }, identity);
        }
      }
    }
  }, [results, chunks]);
};
