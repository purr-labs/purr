// Where the server's answers gain their wire keys: a PR ref its `locator`, an identity id its
// `identityKey`. Each payload that carries a ref or an identity id goes out through one of
// these, next to the field it already had, so the keys are added in one place per payload and
// built only by their owners (`prKeys.ts`, `identityKeys.ts`). A builder answers undefined for
// what no key can name; the field is then left out, and the payload goes out as it did before.

import type {
  ActingChoice,
  ActingNeedsAuthorisingPayload,
  AuthPayload,
  BrowsePrRow,
  PrActingPayload,
  PrActivityPayload,
  PrIdentity,
  PrRefPayload,
  PrStack,
  PrStackRead,
  PrStackSummary,
  PrStackSummaryRead,
  RememberedPayload,
  TabNoticePayload,
} from "@purr/api-types";

import { normalizeHost } from "../../account/hostProfile.ts";
import type { PrIdentities } from "../../prIdentity.ts";
import { prScopes } from "../../scopes.ts";
import { identityKey } from "./identityKeys.ts";
import {
  GITHUB_PROVIDER,
  legacyKey,
  locator,
  refFromLegacyKey,
  stackKey,
  type PrKeyRef,
} from "./prKeys.ts";

/** A server value carrying a ref, as the wire carries it: `PrRefPayload` in place of the ref. */
export type WireOf<T extends PrKeyRef> = Omit<T, "owner" | "repo" | "number"> & PrRefPayload;

/**
 * `ref` as the wire names it: `{ host, locator, repoPath, repoName, repoOwner, number }` in place of
 * its owner and repo, every other field kept, with what any GitHub PR carries but how it is served.
 * Its `scopes` are labelled with the server when purr has `several`. Undefined when no locator
 * names it (`locator`): an answer leaves such a ref out rather than send a PR the client could not
 * address or compare.
 */
export const githubWireName = <T extends PrKeyRef>(
  host: string,
  ref: T,
  names: { several: boolean },
): (WireOf<T> & { host: string; subjectsKey: string; webLinks: true }) | undefined => {
  const located = locator(host, ref);
  if (located === undefined) return undefined;
  const { owner, repo, number, ...rest } = ref;
  return {
    host: normalizeHost(host),
    locator: located,
    // The repo as the provider spells it, for display: the locator alone is the PR's name.
    repoPath: `${owner}/${repo}`,
    repoName: repo,
    repoOwner: owner,
    scopes: prScopes(host, ref, names),
    number,
    ...rest,
    // GitHub's subjects say who "you" are on a GitHub PR, and it has web pages on the configured
    // GitHub host.
    subjectsKey: GITHUB_PROVIDER,
    webLinks: true,
  };
};

/**
 * `ref` as the wire names it (`githubWireName`), opened as a GitHub account: for an answer that
 * names GitHub's PRs only. A ref the dispatcher describes takes how it is served from its
 * description instead (`wireRefOrNull`).
 */
export const githubWireRef = <T extends PrKeyRef>(
  host: string,
  ref: T,
  names: { several: boolean },
): (WireOf<T> & { needsAccount: true; subjectsKey: string; webLinks: true }) | undefined => {
  const named = githubWireName(host, ref, names);
  return named === undefined ? undefined : { ...named, needsAccount: true };
};

/** Each of `refs` on the wire (`githubWireRef`), in order, leaving out any no locator names. */
export const githubWireRefs = <T extends PrKeyRef>(
  host: string,
  refs: readonly T[],
  names: { several: boolean },
): WireOf<T>[] =>
  refs.flatMap((ref) => {
    const wired = githubWireRef(host, ref, names);
    return wired === undefined ? [] : [wired];
  });

/**
 * A stack summary as the wire names it: with its `key` (`stackKey`), the stack being in the repo
 * of the PR `of`. Undefined when no key names it: the answer then says nothing of the stack, as a
 * source that does not know it would.
 */
const wireStackSummary = (
  host: string,
  of: PrKeyRef,
  stack: PrStackSummaryRead,
): PrStackSummary | undefined => {
  const key = stackKey(host, of, stack.number);
  return key === undefined ? undefined : { ...stack, key };
};

/** A full stack as the wire names it: its `key`, and each layer's locator (layers none names are left out). */
const wireStack = (host: string, of: PrKeyRef, stack: PrStackRead): PrStack | undefined => {
  const summary = wireStackSummary(host, of, stack);
  if (summary === undefined) return undefined;
  return {
    ...summary,
    layers: stack.layers.flatMap((layer) => {
      const located = locator(host, { owner: of.owner, repo: of.repo, number: layer.number });
      return located === undefined ? [] : [{ ...layer, locator: located }];
    }),
  };
};

/** `value` with its `stack` put on the wire by `wire`; a stack no key names is left out. */
const withWireStack = <T extends { stack?: S | null }, S, W>(
  value: T,
  wire: (stack: S) => W | undefined,
): Omit<T, "stack"> & { stack?: W | null } => {
  const { stack, ...rest } = value;
  if (stack === undefined) return rest;
  if (stack === null) return { ...rest, stack: null };
  const wired = wire(stack);
  return wired === undefined ? rest : { ...rest, stack: wired };
};

/** One located PR the client asked about: the locator it sent and the ref it names. */
export interface AskedPr {
  /** What the request named the PR by: its locator, or a text reference as sent. */
  locator: string;
  ref: PrKeyRef;
}

/**
 * What is known of the PRs `asked` at a glance, keyed as the client named each, each full stack on
 * the wire. The server's own answer is keyed by `legacyKey`; a key no asked PR has is left out.
 */
export const wireIdentities = (
  host: string,
  asked: readonly AskedPr[],
  { identities: read, remote }: PrIdentities<PrStackRead>,
): PrIdentities<PrStack> => {
  // Every spelling asked for one PR (a locator, a text reference, a case variant) gets its answer.
  const byKey = new Map<string, AskedPr[]>();
  for (const pr of asked) {
    const key = legacyKey(pr.ref);
    byKey.set(key, [...(byKey.get(key) ?? []), pr]);
  }
  const identities: Record<string, PrIdentity> = {};
  for (const [key, identity] of Object.entries(read)) {
    for (const pr of byKey.get(key) ?? []) {
      identities[pr.locator] = withWireStack<PrIdentity<PrStackRead>, PrStackRead, PrStack>(
        identity,
        (stack) => wireStack(host, pr.ref, stack),
      );
    }
  }
  return { identities, remote };
};

/** What was last observed on `ref`, its stack on the wire. */
export const wireActivity = (
  host: string,
  ref: PrKeyRef,
  activity: PrActivityPayload<PrStackSummaryRead, PrStackRead>,
): PrActivityPayload =>
  withWireStack<
    PrActivityPayload<PrStackSummaryRead, PrStackRead>,
    PrStackSummaryRead | PrStackRead,
    PrStackSummary | PrStack
  >(activity, (stack) =>
    "layers" in stack ? wireStack(host, ref, stack) : wireStackSummary(host, ref, stack),
  );

/**
 * A server value naming an identity by its user id, as the server keeps it: the wire's type with
 * `userId` in place of `identityKey`. On disk and inside the server an identity is a bare user id
 * (on its host's files); only an answer names it by key.
 */
export type ByUserId<T extends { identityKey: string }> = Omit<T, "identityKey"> & {
  userId: string;
};

/** An auth answer as the server builds it: its identities by user id. */
export type AuthPayloadRead<T extends AuthPayload = AuthPayload> = Omit<T, "identities"> & {
  identities: ByUserId<T["identities"][number]>[];
};

/** `…/acting`'s answer as the server builds it: every identity in it by user id. */
export type PrActingRead = Omit<
  PrActingPayload,
  "identityKey" | "scopes" | "notice" | "choices" | "remembered" | "needsAuthorising"
> & {
  userId: string | null;
  notice:
    | (Omit<TabNoticePayload, "from"> & {
        from: ByUserId<NonNullable<TabNoticePayload["from"]>> | null;
      })
    | null;
  choices: ByUserId<ActingChoice>[];
  remembered?: ByUserId<RememberedPayload> | null;
  needsAuthorising?: ByUserId<ActingNeedsAuthorisingPayload>[];
};

/**
 * `value` as the wire names it: its identity key on `host` in place of its user id. Undefined
 * when no key names it (`identityKey`): the answer then leaves that identity out (or, for a
 * single bound identity, says none), and never sends the client a bare user id.
 */
export const keyedIdentity = <T extends { identityKey: string }>(
  host: string,
  value: ByUserId<T>,
): T | undefined => {
  const { userId, ...rest } = value;
  const key = identityKey(host, userId);
  // oxlint-disable-next-line no-unsafe-type-assertion -- ByUserId<T> with the key put back is T
  return key === undefined ? undefined : ({ ...rest, identityKey: key } as unknown as T);
};

/** Each of `values` keyed (`keyedIdentity`), in order, leaving out any no key names. */
const keyedIdentities = <T extends { identityKey: string }>(
  host: string,
  values: readonly ByUserId<T>[],
): T[] =>
  values.flatMap((value) => {
    const keyed = keyedIdentity<T>(host, value);
    return keyed === undefined ? [] : [keyed];
  });

/** A browse answer: each row located and its stack keyed. Sources and `as`/`via` are already keyed. */
export const browseWithKeys = <
  P extends { rows: readonly BrowsePrRow<PrKeyRef, PrStackSummaryRead>[] },
>(
  host: string,
  payload: P,
  names: { several: boolean },
): Omit<P, "rows"> & { rows: BrowsePrRow[] } => ({
  ...payload,
  rows: payload.rows.flatMap((row) => {
    const wired = githubWireRef(host, row, names);
    return wired === undefined
      ? []
      : [
          withWireStack<typeof wired, PrStackSummaryRead, PrStackSummary>(wired, (stack) =>
            wireStackSummary(host, row, stack),
          ),
        ];
  }),
});

/** An auth answer, each stored identity keyed. `you` holds logins: as given. */
export const authWithKeys = <T extends AuthPayload>(
  host: string,
  payload: AuthPayloadRead<T>,
): T => {
  const { identities, ...rest } = payload;
  // oxlint-disable-next-line no-unsafe-type-assertion -- AuthPayloadRead<T> with its identities keyed is T
  return {
    ...rest,
    identities: keyedIdentities<T["identities"][number]>(host, identities),
  } as unknown as T;
};

/**
 * `…/acting`'s answer: the bound identity, each choice, the remembered choice, each identity
 * needing authorising, and the identity a notice moved the tab off, each named by key.
 */
export const actingWithKeys = (
  host: string,
  ref: PrKeyRef,
  payload: PrActingRead,
): PrActingPayload => {
  const { userId, notice, choices, remembered, needsAuthorising, ...rest } = payload;
  return {
    ...rest,
    scopes: {
      repo: { key: `${ref.owner}/${ref.repo}`.toLowerCase(), label: `${ref.owner}/${ref.repo}` },
      owner: { key: ref.owner.toLowerCase(), label: ref.owner },
    },
    identityKey: userId === null ? null : (identityKey(host, userId) ?? null),
    notice:
      notice === null
        ? null
        : {
            ...notice,
            from:
              notice.from === null
                ? null
                : (keyedIdentity<NonNullable<TabNoticePayload["from"]>>(host, notice.from) ?? null),
          },
    choices: keyedIdentities<ActingChoice>(host, choices),
    ...(remembered === undefined
      ? {}
      : {
          remembered:
            remembered === null
              ? null
              : (keyedIdentity<RememberedPayload>(host, remembered) ?? null),
        }),
    ...(needsAuthorising === undefined
      ? {}
      : {
          needsAuthorising: keyedIdentities<ActingNeedsAuthorisingPayload>(host, needsAuthorising),
        }),
  };
};

/**
 * A merge operation as the wire names it: its locator in place of the PR key the server keeps it
 * under. Undefined for a PR no locator names: the answer leaves the operation out.
 */
export const wireMergeOp = <T extends { prKey: string }>(
  host: string,
  view: T,
): (Omit<T, "prKey"> & { locator: string; number: number }) | undefined => {
  const { prKey, ...rest } = view;
  const ref = refFromLegacyKey(prKey);
  const located = ref === null ? undefined : locator(host, ref);
  return ref === null || located === undefined
    ? undefined
    : { locator: located, number: ref.number, ...rest };
};
