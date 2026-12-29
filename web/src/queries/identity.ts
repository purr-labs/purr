import { useEffect, useMemo, useRef } from "react";
import { useQueries, useQuery, type DefaultError } from "@tanstack/react-query";
import type { ListHost, ListsIdentityBody, ListsIdentityPayload } from "@purr/api-types";
import { api } from "../api.ts";
import { hostsRetryMs, soonest } from "../lib/useBrowseRefresh.ts";
import { adoptPrDetails, upsertTabIdentity } from "../store.ts";
import { defaultRefetchInterval, defineQuery, type QueryDef } from "./define.ts";
import { identityQueryKey, prKey, referencesKey } from "./keys.ts";
import {
  readKeepingParts,
  useHostName,
  useHostsFingerprint,
  usePreviousParts,
  type HeldPage,
  type StampedPage,
} from "./hosts.ts";
import { useSession } from "./session.ts";
import { useReview } from "./review.ts";

import type { PrTab } from "../lib/prRef.ts";
export const MAX_IDENTITY_KEYS_PER_REQUEST = 64;

export const identityRequestParam = (keys: readonly string[]): string => keys.toSorted().join(",");

/**
 * The longest delay a timer honours: above 2^31 - 1 ms it fires at once, so a far next attempt
 * (the server's clock ahead of the browser's) would refetch in a storm. Not
 * `MAX_DEGRADED_DELAY_MS`: the server's deadline is respected beyond that (retry.test.ts).
 */
export const MAX_TIMER_DELAY_MS = 2 ** 31 - 1;

/** When to ask again: at the first next attempt any server named, or as soon as a late one says. */
export const computeIdentityInterval = (
  hosts: readonly ListHost[] | undefined,
  now = Date.now,
): number | false => {
  const attempts = (hosts ?? []).map(({ remote }) => {
    const at = Date.parse(remote?.nextAttemptAt ?? "");
    return Number.isNaN(at) ? undefined : Math.max(1_000, at - now());
  });
  const next = soonest([...attempts, hostsRetryMs(hosts)]);
  return next === undefined ? false : Math.min(MAX_TIMER_DELAY_MS, next);
};

/** The titles of tabs, as the client holds them. */
export interface IdentityList extends StampedPage<ListsIdentityPayload["identities"][number]> {
  readonly hosts: readonly ListHost[];
}
/** The references of a server's texts that name a PR, as the client holds them. */
export interface ReferenceList extends StampedPage<ListsIdentityPayload["refs"][number]> {
  readonly hosts: readonly ListHost[];
}

const askIdentity = (body: ListsIdentityBody, signal: AbortSignal): Promise<ListsIdentityPayload> =>
  api<ListsIdentityPayload>("/api/lists/identity", {
    method: "POST",
    body: JSON.stringify(body),
    signal,
  });

/** The titles of the PRs whose locators `requested` holds (`identityRequestParam`). */
export const identityQuery = (
  requested: string,
): QueryDef<HeldPage<IdentityList>, DefaultError, ReturnType<typeof identityQueryKey>> =>
  defineQuery({
    class: "live",
    account: "github",
    refetchInterval: (query) =>
      query.state.status === "success"
        ? computeIdentityInterval(query.state.data?.hosts)
        : defaultRefetchInterval(query),
    queryKey: identityQueryKey(requested),
    queryFn: ({ queryKey, signal }) =>
      readKeepingParts(
        queryKey,
        async (): Promise<IdentityList> => {
          const answer = await askIdentity({ prs: requested.split(","), refs: [] }, signal);
          return { rows: answer.identities, hosts: answer.hosts, stamps: answer.stamps };
        },
        ({ hosts }) => hosts,
      ),
  });

/**
 * Which of the text references `requested` holds (`identityRequestParam`) name a PR of `host`, the
 * server of the PR whose text they are from. Only the server reads them.
 */
export const referencesQuery = (
  host: string,
  requested: string,
): QueryDef<HeldPage<ReferenceList>, DefaultError, ReturnType<typeof referencesKey>> =>
  defineQuery({
    class: "live",
    account: "github",
    refetchInterval: (query) =>
      query.state.status === "success"
        ? computeIdentityInterval(query.state.data?.hosts)
        : defaultRefetchInterval(query),
    queryKey: referencesKey(host, requested),
    queryFn: ({ queryKey, signal }) =>
      readKeepingParts(
        queryKey,
        async (): Promise<ReferenceList> => {
          const refs = [{ host, texts: requested.split(",") }];
          const answer = await askIdentity({ prs: [], refs }, signal);
          return { rows: answer.refs, hosts: answer.hosts, stamps: answer.stamps };
        },
        ({ hosts }) => hosts,
      ),
  });

const CROSS_REPO_REFERENCE = /(?:^|[^\w/])([A-Za-z0-9._-]+)\/([A-Za-z0-9._-]+)#(\d+)(?!\w)/g;
const OWN_REPO_REFERENCE = /(?:^|[^\w/])(?:#|GH-|gh-)(\d+)(?!\w)/g;

/**
 * The PR references (`owner/repo#n`, lowercase) written in `bodies`: text for the server to read
 * (`referencesQuery`), never a key the client builds a PR from.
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

/** The references in the texts of `pr`, the one shown, that name a PR of its server. */
export const useConfirmedPulls = (
  pr: Pick<PrTab, "host" | "repoPath"> | null,
): ReadonlySet<string> => {
  const repo = pr?.repoPath;
  const host = useHostName(pr?.host);
  useHostsFingerprint();
  const standIn = usePreviousParts();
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
  const def = referencesQuery(host ?? "", requested);
  const { data } = useQuery({
    ...def,
    enabled: keys.length > 0 && host !== undefined,
    placeholderData: () => standIn<ReferenceList>(def.queryKey),
  });
  return useMemo(() => new Set(data?.rows.map(({ text }) => text)), [data]);
};

/* oxlint-disable @tanstack/query/no-unstable-deps */
export const useTabIdentities = (tabs: readonly PrTab[]): void => {
  const fingerprint = useHostsFingerprint();
  const standIn = usePreviousParts();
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
        const def = identityQuery(chunk);
        return {
          ...def,
          enabled: chunk !== "",
          placeholderData: () => standIn<IdentityList>(def.queryKey),
        };
      }),
    // oxlint-disable-next-line react-hooks/exhaustive-deps -- the keys read the fingerprint themselves
    [chunks, fingerprint, standIn],
  );
  const results = useQueries({ queries });
  for (const res of results) {
    void res.data;
  }
  const lastAccepted = useRef<Map<string, IdentityList>>(new Map());

  useEffect(() => {
    const chunkSet = new Set(chunks);
    for (const k of lastAccepted.current.keys()) {
      if (!chunkSet.has(k)) lastAccepted.current.delete(k);
    }
    for (let i = 0; i < chunks.length; i++) {
      const chunk = chunks[i]!;
      const res = results[i];
      if (!res?.data) continue;
      if (lastAccepted.current.get(chunk) !== res.data) {
        lastAccepted.current.set(chunk, res.data);
        for (const { locator, identity } of res.data.rows) {
          if (identity.ref) adoptPrDetails(identity.ref);
          upsertTabIdentity({ locator }, identity);
        }
      }
    }
  }, [results, chunks]);
};
