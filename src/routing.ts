/**
 * Routing (spec §8): which stored identity opens a PR. This module holds the routing read's
 * answer shapes (the read itself is `GitHub.routingRead`, src/github.ts), the decision, and the
 * router that gathers the decision's inputs.
 */

import type { PrRef } from "@purr/github-refs";
import type { TabNoticeReason } from "@purr/api-types";
import { GitHubTimeoutError } from "./githubErrors.ts";
import type { IdentityChoices } from "./identityChoices.ts";
import { identityCensus, type IdentityContext, type IdentityContexts } from "./identityContexts.ts";
import {
  INFERRED_REACH_MAX_AGE_MS,
  type IdentityReachStore,
  type ReachCandidateRef,
  type RepoVisibility,
  type WithheldSsoOrg,
} from "./reach.ts";
import type { SurpriseEvent } from "./reachController.ts";

/** Who is involved in a PR, as one routing read saw it. Logins as GitHub spells them. */
export interface RoutingFacts {
  author: string | null;
  requestedReviewers: readonly string[];
  /** Lowercased `org/slug` team requests from `PR_ROUTING_QUERY`. */
  requestedTeams: readonly string[];
  /** True when `reviewRequests.nodes` had a null `requestedReviewer` or incomplete `Team` (I4). */
  hasUnreadableReviewer: boolean;
  assignees: readonly string[];
  /** participants ∪ latestReviews authors. */
  participants: readonly string[];
  /** The body and the last 30 conversation comment bodies, scanned for @mentions. */
  texts: readonly string[];
}

/** `viewerPermission`: ADMIN, MAINTAIN and WRITE are `write`; TRIAGE and READ are `read`. */
export type RepoPermission = "write" | "read" | "unknown";

export type RoutingRead =
  | {
      kind: "found";
      facts: RoutingFacts;
      permission: RepoPermission;
      visibility: RepoVisibility;
    }
  /** The repo is visible to this identity but has no such PR: no other identity is tried. */
  | { kind: "no-such-pr"; permission: RepoPermission; visibility: RepoVisibility }
  /**
   * This identity cannot see the repo (`NOT_FOUND` on `repository`, repository-level `FORBIDDEN`
   * such as OAuth App restrictions or IP allow lists, or any SAML `FORBIDDEN` / 403 SAML
   * challenge — which also sets `needsAuthorising: true`, plus `samlOrg` when `X-GitHub-SSO`
   * names the specific org).
   */
  | { kind: "not-visible"; needsAuthorising?: boolean; samlOrg?: string }
  /** Budget refused, or the account is signed out: no request was sent. */
  | { kind: "skipped" }
  /** Anything else, timeouts included. */
  | { kind: "failed"; error: unknown };

/** Each routing and permission read is bounded by this, through `graphql`'s own `timeoutMs`. */
export const ROUTING_READ_TIMEOUT_MS = 5_000;
export const REPO_INVOLVEMENT_TIMEOUT_MS = 2_000;
export const MAX_REACH_PAGES = 3;
export const MAX_SSO_ORG_LOOKUPS = 5;

export type RepoInvolvementRead = "involved" | "none" | "unsearchable" | "skipped" | "failed";

export type ReachDiscoveryRead =
  | {
      kind: "ok";
      orgs: string[];
      repos: string[];
      /** Strictly `visibility === "private"` repos (`visibility === "internal"` excluded). */
      privateRepos: string[];
      teams: string[];
      complete: { orgs: boolean; repos: boolean; teams: boolean };
      needsAuthorising: WithheldSsoOrg[];
    }
  | { kind: "skipped" }
  | { kind: "failed"; error: unknown };

/** Involvement in the PR (spec §8.1 step 4), highest first. */
export type InvolvementRank =
  | "requested-reviewer"
  | "author"
  | "assignee"
  | "participant"
  | "mentioned";

export const INVOLVEMENT_ORDER: readonly InvolvementRank[] = [
  "requested-reviewer",
  "author",
  "assignee",
  "participant",
  "mentioned",
];

/** Whether two GitHub logins name the same user (GitHub logins are case-insensitive). */
export const sameLogin = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase();

/** Fenced code blocks (``` or ~~~, closed by the same fence) and inline code spans. */
const CODE_FENCE = /^(`{3,}|~{3,})[^\n]*\n[\s\S]*?^\1/gm;
const CODE_SPAN = /`[^`\n]*`/g;

/** Text GitHub would scan for mentions: code blocks and spans mention nobody. */
const outsideCode = (text: string): string => text.replace(CODE_FENCE, " ").replace(CODE_SPAN, " ");

/**
 * `@login` as GitHub links it: not inside a longer login (`@login2`, `@login-bot`), an email
 * (`ops@login.dev`), a package scope (`@login/utils`) or a domain (`@login.dev`).
 */
const mentionPattern = (login: string): RegExp =>
  new RegExp(
    `(?<![\\w-])@${login.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![\\w-]|\\/|\\.\\w)`,
    "i",
  );

/**
 * The highest rank `login` holds in `facts` (case-insensitive); null when not involved. `teams`:
 * the identity's lowercased `org/slug` memberships (reach, at most 7 days old), through which a
 * team review request makes it a requested reviewer.
 */
export const involvementOf = (
  facts: RoutingFacts,
  login: string,
  teams?: ReadonlySet<string>,
): InvolvementRank | null => {
  if (facts.requestedReviewers.some((r) => sameLogin(r, login))) return "requested-reviewer";
  if (teams !== undefined && facts.requestedTeams.some((team) => teams.has(team.toLowerCase()))) {
    return "requested-reviewer";
  }
  if (facts.author !== null && sameLogin(facts.author, login)) return "author";
  if (facts.assignees.some((a) => sameLogin(a, login))) return "assignee";
  if (facts.participants.some((p) => sameLogin(p, login))) return "participant";
  const mention = mentionPattern(login);
  if (facts.texts.some((text) => mention.test(outsideCode(text)))) return "mentioned";
  return null;
};

/** The spec §8.1 step that decided. */
export type RoutingStep = 2 | 3 | 4 | 5 | 6 | 7 | 8;

/** A stored identity that can act now. `live`: it has a context, so the router may read through it. */
export interface RoutingCandidate {
  userId: string;
  login: string;
  isDefault: boolean;
  live: boolean;
}

type Candidates = readonly [RoutingCandidate, ...RoutingCandidate[]];

export interface RoutingInput {
  /**
   * Stored identities that can act now, in stored order, minus excluded ones. Never empty, so
   * the type keeps `decide` total.
   */
  candidates: Candidates;
  /** A candidate's userId, else null. */
  remembered: string | null;
  /** The row's `via` entries that are candidates (spec §8.1 step 3); decides only when exactly one. */
  via: readonly string[];
  reach: {
    /** Found the PR in this call, or a fresh persisted snapshot lists the repo. */
    visible: ReadonlySet<string>;
    /** Hard-observed unable to see `owner/repo`: ONLY a trial `not-visible` in THIS `route` call (R2). */
    notVisible: ReadonlySet<string>;
    /**
     * Inferred unable to see `owner/repo` (B1, R2): a `< 24 h` persisted `notVisibleRepos` entry,
     * or a `<= 48 h` `credentialAt`-matched snapshot (owner needs SAML authorising, or a strictly
     * private repo missing from complete repos). Soft: involvement in the PR overrides it, and
     * it excludes nobody when it would exclude every candidate left.
     */
    inferredNotVisible: ReadonlySet<string>;
    /** A visible repo has no such PR: stop. */
    noSuchPr: boolean;
  };
  /** Each candidate's lowercased `org/slug` teams from reach (at most 7 days old); absent: none. */
  teams: ReadonlyMap<string, ReadonlySet<string>>;
  facts: RoutingFacts | null;
  /** Past PR involvement in the repo (step 5), cached or asked in this call; absent: unknown. */
  pastInvolvement: ReadonlyMap<string, boolean>;
  /** True once past involvement was asked (or must not be): never needs-past-involvement again. */
  pastInvolvementAsked: boolean;
  permissions: ReadonlyMap<string, RepoPermission>;
  /** True once permissions were asked (or must not be): never needs-permissions again. */
  permissionsAsked: boolean;
}

export type Decided = {
  kind: "decided";
  userId: string;
  step: RoutingStep;
  guess: TabNoticeReason | null;
  notFound: boolean;
};

export type Decision =
  | Decided
  | { kind: "needs-past-involvement"; among: readonly string[] }
  | { kind: "needs-permissions"; among: readonly string[] };

const nonEmpty = (list: readonly RoutingCandidate[]): list is Candidates => list.length > 0;

/** The default if it is in `set`, else the first member in stored order. */
const fallbackOf = (set: Candidates): RoutingCandidate => set.find((c) => c.isDefault) ?? set[0];

const decidedAs = (
  candidate: RoutingCandidate,
  step: RoutingStep,
  guess: TabNoticeReason | null,
  notFound = false,
): Decided => ({ kind: "decided", userId: candidate.userId, step, guess, notFound });

/** `c`'s involvement in the PR `input.facts` describe, through its reach teams. */
const involvementIn = (
  input: Pick<RoutingInput, "facts" | "teams">,
  c: RoutingCandidate,
): InvolvementRank | null =>
  input.facts === null ? null : involvementOf(input.facts, c.login, input.teams.get(c.userId));

/**
 * Inference alone (B1 rule 5, R2b) keeps `c` out of the pool: it is inferred unable to see the
 * repo and the PR does not show it involved (an involved identity can see the PR: access was
 * granted since reach recorded otherwise).
 */
const isExcludedByInference = (
  input: Pick<RoutingInput, "reach" | "facts" | "teams">,
  c: RoutingCandidate,
): boolean => input.reach.inferredNotVisible.has(c.userId) && involvementIn(input, c) === null;

/**
 * What the decision steps after step 4 settle. `narrowed`: reach left someone out of the pool
 * (found unable to see the repo in this call, or excluded by inference), the evidence step 7's
 * tie-break needs.
 */
interface Tie {
  tie: Candidates;
  involved: boolean;
  narrowed: boolean;
}

/**
 * Steps 2, 3 and 4, the not-found answers, the last one standing and the no-facts guess: a
 * decision, or the tie that past involvement, write access, reach and the default settle.
 *
 * The last one standing (step 7) needs reach to have narrowed the pool. When every other
 * candidate was found unable to see the repo in this call it is not a guess (4b's silent bind);
 * when inference alone (a peer that is not live, or whose confirming read did not answer) left
 * it, it is a "reach" guess (B1 rule 4, R1), or "unchecked" when no read found the PR. A pool of
 * one that is all the candidates (a redecide that excluded the rest) is no evidence the others
 * cannot see it, so it goes on as a pool: involvement, or else a guess.
 */
const settle = (input: RoutingInput): Decided | Tie => {
  const { candidates, reach, facts } = input;
  const named = (userId: string | null): RoutingCandidate | undefined =>
    userId === null ? undefined : candidates.find((c) => c.userId === userId);
  const remembered = named(input.remembered);
  if (remembered) return decidedAs(remembered, 2, null);
  const rowCandidates = input.via.flatMap((userId) => named(userId) ?? []);
  if (rowCandidates.length === 1) return decidedAs(rowCandidates[0]!, 3, null);

  const observed = candidates.filter((c) => !reach.notVisible.has(c.userId));
  // A missing PR binds among those that can see the repo (the default whenever it can).
  if (reach.noSuchPr || !nonEmpty(observed)) {
    return decidedAs(fallbackOf(nonEmpty(observed) ? observed : candidates), 8, null, true);
  }
  // Inference excludes nobody when it would exclude every candidate left (R2a).
  const effective = observed.filter((c) => !isExcludedByInference(input, c));
  const pool = nonEmpty(effective) ? effective : observed;
  const narrowed = reach.notVisible.size > 0 || pool.length < observed.length;
  if (pool.length === 1 && pool.length < candidates.length) {
    if (observed.length === 1) return decidedAs(pool[0], 7, null);
    // Inference alone left it; with no facts nothing confirmed it can see the PR either.
    if (facts !== null) return decidedAs(pool[0], 7, "reach");
  }
  if (facts === null) return decidedAs(fallbackOf(pool), 8, "unchecked");

  const ranks = new Map(pool.map((c) => [c, involvementIn(input, c)]));
  for (const rank of INVOLVEMENT_ORDER) {
    const holders = pool.filter((c) => ranks.get(c) === rank);
    if (holders.length === 1 && holders[0]) return decidedAs(holders[0], 4, null);
    if (nonEmpty(holders)) return { tie: holders, involved: true, narrowed };
  }
  return { tie: pool, involved: false, narrowed };
};

/** Step 5 asks and decides only when nobody is involved in the PR and more than one is left. */
const pastInvolvementApplies = (tie: Candidates, involved: boolean): boolean =>
  !involved && tie.length > 1;

/**
 * Step 5 on what `input` knows: the only identity that worked in the repo before, else the tie
 * narrowed to those that did (when any did).
 */
const settlePastInvolvement = (
  input: RoutingInput,
  tie: Candidates,
  involved: boolean,
): Decided | Candidates => {
  if (!pastInvolvementApplies(tie, involved)) return tie;
  const past = tie.filter((c) => input.pastInvolvement.get(c.userId) === true);
  if (past.length === 1 && past[0]) return decidedAs(past[0], 5, "repo-involvement");
  return nonEmpty(past) ? past : tie;
};

/** Steps 6, 7 (reach) and 8 on what is left once past involvement settled nothing. */
const settleRest = (input: RoutingInput, { tie, involved, narrowed }: Tie): Decided => {
  const writers = tie.filter((c) => input.permissions.get(c.userId) === "write");
  if (writers.length === 1 && writers[0]) return decidedAs(writers[0], 6, "write-access");
  const left = nonEmpty(writers) ? writers : tie;
  if (narrowed) {
    const seen = left.filter((c) => input.reach.visible.has(c.userId));
    if (seen.length === 1 && seen[0] && left.every((c) => c === seen[0])) {
      return decidedAs(seen[0], 7, "reach");
    }
  }
  return decidedAs(fallbackOf(left), 8, involved ? "tied" : "default");
};

/** `decide` with no ask: a tie settles on the past involvement and permissions `input` has. */
const settleAll = (input: RoutingInput): Decided => {
  const settled = settle(input);
  if ("kind" in settled) return settled;
  const left = settlePastInvolvement(input, settled.tie, settled.involved);
  return "kind" in left ? left : settleRest(input, { ...settled, tie: left });
};

/** Live members of `among` whose answer `known` lacks, as ids in stored order. */
const liveUnknown = (among: readonly RoutingCandidate[], known: ReadonlyMap<string, unknown>) =>
  among.filter((c) => c.live && !known.has(c.userId)).map((c) => c.userId);

/**
 * Which candidate opens the PR (spec §8.1), or which live tied candidates to ask first: their
 * past involvement in the repo (step 5), then their write access (step 6). Pure and total.
 */
export const decide = (input: RoutingInput): Decision => {
  const settled = settle(input);
  if ("kind" in settled) return settled;
  const { tie, involved } = settled;
  if (pastInvolvementApplies(tie, involved) && !input.pastInvolvementAsked) {
    const among = liveUnknown(tie, input.pastInvolvement);
    if (among.length > 0) return { kind: "needs-past-involvement", among };
  }
  const left = settlePastInvolvement(input, tie, involved);
  if ("kind" in left) return left;
  if (!input.permissionsAsked) {
    const among = liveUnknown(left, input.permissions);
    if (among.length > 0) return { kind: "needs-permissions", among };
  }
  return settleRest(input, { ...settled, tie: left });
};

/**
 * `decide` without `exclude`, with no new reads (a tie settles on the past involvement and
 * permissions it has, as after both were asked); for a dead winner.
 * `remembered` and `via` no longer decide when they equal `exclude` (it is not a candidate);
 * with no facts the result is `unchecked` unless reach leaves one. With nobody else left,
 * `exclude` is kept as is.
 */
export const redecide = (input: RoutingInput, exclude: string): Decided => {
  const candidates = input.candidates.filter((c) => c.userId !== exclude);
  // Every candidate was `exclude` (ids are unique), so the first one is it.
  if (!nonEmpty(candidates)) return decidedAs(input.candidates[0], 8, "unchecked");
  return settleAll({ ...input, candidates });
};

export interface RouteOutcome {
  userId: string;
  step: RoutingStep;
  guess: TabNoticeReason | null;
  notFound: boolean;
}

/** `input`: what decided, kept for `redecide` when the winner dies. */
export interface RouteResult {
  outcome: RouteOutcome;
  input: RoutingInput;
}

export interface Router {
  /**
   * Which stored identity opens `ref` (spec §8.1). Null when there is nothing to choose (fewer
   * than two candidates, unless the default identity cannot act: the one left then opens `ref`
   * with no read), before any file read or request, and also when the candidates could
   * not be read (an unexpected error): either way the caller binds as 4a. Null is no proof
   * that only one identity is stored.
   * `via`: the row's identities. Those that are candidates count: exactly one decides (spec
   * §8.1 step 3); two or more do not, and routing continues at step 4.
   * `exclude`: a removed or unusable identity being routed away from.
   * Never throws: an unexpected error is an `unchecked` decision.
   */
  route(
    ref: PrRef,
    input: { via?: readonly string[]; exclude?: string },
  ): Promise<RouteResult | null>;
}

const deadlineError = (ms: number): GitHubTimeoutError =>
  new GitHubTimeoutError(`Routing read timed out after ${ms}ms`);

/**
 * `read(signal)`, or `late()` once `ms` (by default `ROUTING_READ_TIMEOUT_MS`) has passed.
 * `graphql`'s and `rest`'s own `timeoutMs` bound only the HTTP request; the lease before it may
 * wait on a first load (a keychain prompt), a gh re-read or an app-token refresh. One deadline
 * around the whole read keeps a tab from hanging on "Opening…". At the deadline `signal`
 * aborts, so a read still waiting on its lease sends nothing when the lease clears, and one in
 * flight is cancelled. The timer is a plain `setTimeout`, not `AbortSignal.timeout`, so tests'
 * mocked timers move it.
 */
const withinDeadline = <T>(
  read: (signal: AbortSignal) => Promise<T>,
  late: () => T,
  ms: number = ROUTING_READ_TIMEOUT_MS,
): Promise<T> => {
  const abort = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<T>((resolve) => {
    timer = setTimeout(() => {
      abort.abort(deadlineError(ms));
      resolve(late());
    }, ms);
  });
  return Promise.race([read(abort.signal), deadline]).finally(() => clearTimeout(timer));
};

const timedOut = (): RoutingRead => ({
  kind: "failed",
  error: deadlineError(ROUTING_READ_TIMEOUT_MS),
});

const outcomeOf = ({ userId, step, guess, notFound }: Decided): RouteOutcome => ({
  userId,
  step,
  guess,
  notFound,
});

/** Nothing read: no reach, no facts. */
const unread = (
  candidates: Candidates,
  remembered: string | null,
  via: readonly string[],
): RoutingInput => ({
  candidates,
  remembered,
  via,
  reach: {
    visible: new Set(),
    notVisible: new Set(),
    inferredNotVisible: new Set(),
    noSuchPr: false,
  },
  teams: new Map(),
  facts: null,
  pastInvolvement: new Map(),
  pastInvolvementAsked: false,
  permissions: new Map(),
  permissionsAsked: false,
});

/** The final input (nothing more is read) and what it decides. */
const resultOf = (input: RoutingInput): RouteResult => {
  const final: RoutingInput = { ...input, pastInvolvementAsked: true, permissionsAsked: true };
  return { outcome: outcomeOf(settleAll(final)), input: final };
};

/** `facts` with the team requests `more` also saw (a member sees teams a non-member cannot). */
const withTeamsOf = (facts: RoutingFacts, more: RoutingFacts): RoutingFacts => ({
  ...facts,
  requestedTeams: [...new Set([...facts.requestedTeams, ...more.requestedTeams])],
  hasUnreadableReviewer: more.hasUnreadableReviewer,
});

interface Gathered {
  candidates: Candidates;
  /** The live candidates' contexts, in `live()` order. */
  trial: Map<string, IdentityContext>;
  /**
   * Each trial context's account generation when `gather` matched it to its user id: a read
   * records reach under that id only while this generation still serves (the default context
   * may serve another user by the time its read starts).
   */
  generations: Map<string, number>;
  /** Each candidate's stored `credentialAt` (absent on a legacy entry), for reach. */
  credentialAt: Map<string, string | undefined>;
}

export const createRouter = (deps: {
  contexts: IdentityContexts;
  /** The host's remembered choices; called only when routing runs. */
  choices: () => IdentityChoices;
  /** The host's persisted reach; called only when routing reads (never with one identity). */
  reach?: () => IdentityReachStore;
  /** What a routing read through `ctx` saw, for the reach refresh controller. */
  onSurprise?: (ctx: IdentityContext, event: SurpriseEvent) => void;
  /** A successful read cleared `owner` from an identity's SAML needs-authorising list. */
  onClearedSso?: (owner: string) => void;
  now?: () => number;
}): Router => {
  const { contexts } = deps;
  const now = deps.now ?? Date.now;

  /**
   * Stored identities that can act now (spec §7), minus `exclude`, in stored order; null with
   * fewer than two, except one left while two or more are stored and the default identity
   * cannot act (binding to the default would open the PR signed out). `trial`: the live
   * ones' contexts in `live()` order (the default first, then pinned contexts in creation
   * order), the only ones routing reads through. `isMoving`: the default has yet to follow another
   * purr's change. It is read through as nobody then, neither the user before nor the next.
   */
  const gather = (exclude: string | undefined, isMoving: boolean): Gathered | null => {
    const census = identityCensus(contexts);
    const stored = census.acting.filter((i) => i.userId !== exclude);
    const defaultUserId = contexts.defaultIdentity()?.userId ?? null;
    if (stored.length === 0) return null;
    if (
      stored.length === 1 &&
      (census.acting.some((i) => i.userId === defaultUserId) || !census.severalStored)
    ) {
      return null;
    }
    const trial = new Map<string, IdentityContext>();
    const generations = new Map<string, number>();
    for (const ctx of contexts.live()) {
      if (isMoving && ctx.kind === "default") continue;
      const userId = ctx.kind === "default" ? ctx.account.servedUserId() : ctx.kind.pinned;
      if (userId !== null && stored.some((i) => i.userId === userId)) {
        trial.set(userId, ctx);
        generations.set(userId, ctx.account.generation());
      }
    }
    const candidates = stored.map((i): RoutingCandidate => ({
      userId: i.userId,
      login: i.login,
      isDefault: i.userId === defaultUserId,
      live: trial.has(i.userId),
    }));
    const credentialAt = new Map(stored.map((i) => [i.userId, i.credentialAt]));
    return nonEmpty(candidates) ? { candidates, trial, generations, credentialAt } : null;
  };

  /** Write access of `among` (live tied candidates), in parallel; `unknown` when not told. */
  const askPermissions = async (
    input: RoutingInput,
    among: readonly string[],
    trial: ReadonlyMap<string, IdentityContext>,
    repo: string,
    stillServes: (ctx: IdentityContext, userId: string) => boolean,
  ): Promise<RoutingInput> => {
    const asked = await Promise.all(
      among.map(async (userId): Promise<[string, RepoPermission]> => {
        const ctx = trial.get(userId);
        if (!ctx) return [userId, "unknown"];
        const permission = await withinDeadline(
          (signal) => ctx.github.repoPermission(repo, { signal }),
          (): RepoPermission => "unknown",
        );
        return [userId, stillServes(ctx, userId) ? permission : "unknown"];
      }),
    );
    return { ...input, permissions: new Map([...input.permissions, ...asked]) };
  };

  /**
   * Everything routing reads for `ref` once steps 2 and 3 did not decide (spec §8.1, §11):
   * persisted reach seeds the inputs, routing reads through live candidates gather facts and
   * hard-observed reach, live inferred-excluded peers are confirmed, then past involvement and
   * write access are asked when the decision needs them. Every read is bounded; reach is
   * written only while the same account generation still serves the reading context.
   */
  const readAll = async (
    base: RoutingInput,
    { candidates, trial, generations, credentialAt }: Gathered,
    ref: PrRef,
  ): Promise<RoutingInput> => {
    const repo = `${ref.owner}/${ref.repo}`;
    const ownerLower = ref.owner.toLowerCase();
    const store = deps.reach?.() ?? null;
    const seededAt = now();
    const refs = candidates.map((c): ReachCandidateRef => {
      const at = credentialAt.get(c.userId);
      return at === undefined ? { userId: c.userId } : { userId: c.userId, credentialAt: at };
    });
    const seed = store?.repoReach(refs, repo, seededAt) ?? null;
    const visible = new Set(seed?.visible);
    // Hard-observed: only what a routing read answers in this call (R2).
    const notVisible = new Set<string>();
    let inferredNotVisible = new Set(seed?.inferredNotVisible);
    const orgMembers: ReadonlySet<string> = seed?.orgMembers ?? new Set();
    // Nobody could see it when reach was recorded (R2a): try everyone as if unseeded.
    if (candidates.every((c) => inferredNotVisible.has(c.userId))) inferredNotVisible = new Set();
    const teams = new Map(
      candidates.map((c): [string, ReadonlySet<string>] => [
        c.userId,
        store?.teamsOf(c.userId, seededAt, credentialAt.get(c.userId)) ?? new Set(),
      ]),
    );
    const pastInvolvement = store?.pastInvolvementOf(refs, repo, seededAt) ?? new Map();
    const permissions = new Map<string, RepoPermission>();
    const tried = new Set<string>();
    let facts: RoutingFacts | null = null;
    let noSuchPr = false;
    /** A read in this call failed (a timeout, say): no confirming read waits after it. */
    let failed = false;

    /**
     * Whether what was just read through `ctx` was read as `userId`: a lease can follow another
     * purr's switch, away and perhaps back, which takes two generations or more. The first check
     * of a user takes one.
     */
    const stillServes = (ctx: IdentityContext, userId: string): boolean =>
      contexts.readingAs(ctx).userId === userId &&
      ctx.account.generation() - (generations.get(userId) ?? Number.NaN) <= 1;

    /**
     * Records what `read` (through `ctx`, from `generation`, the one `gather` matched to
     * `userId`) says about reach.
     */
    const observe = (
      ctx: IdentityContext,
      userId: string,
      generation: number | undefined,
      read: RoutingRead,
    ): void => {
      const writes =
        store !== null && contexts.isLive(ctx) && ctx.account.generation() === generation;
      const at = credentialAt.get(userId);
      switch (read.kind) {
        case "found":
        case "no-such-pr": {
          // Reported before it is recorded, as a refusal is (below): recording the repo makes
          // its owner "seen", so the controller asked afterwards would never hear an unseen one.
          if (read.kind === "found") deps.onSurprise?.(ctx, { owner: ref.owner, repo });
          if (writes) {
            const { clearedSso } = store.noteRepoVisible(userId, repo, {
              visibility: read.visibility,
              ...(at === undefined ? {} : { credentialAt: at }),
            });
            if (clearedSso) deps.onClearedSso?.(ref.owner);
          }
          return;
        }
        case "not-visible": {
          // The controller judges a refusal against reach as it stood before it (is this SAML
          // org new? was the repo listed and not yet lost?), so it hears first; recording
          // afterwards keeps later refusals from refreshing again. Two recorders, on purpose:
          // routing records every refusal it reads (its inference needs them with or without a
          // refresh controller), and only while the read's generation still serves; the
          // controller records what its loop guard needs for any caller's surprise (a PR
          // route's SAML refusal records nothing itself). The same entry twice is a no-op.
          const samlOwner = read.samlOrg ?? ref.owner;
          deps.onSurprise?.(ctx, {
            owner: read.needsAuthorising === true ? samlOwner : ref.owner,
            repo,
            accessError: true,
            ...(read.needsAuthorising === true ? { saml: true } : {}),
          });
          if (!writes) return;
          if (read.needsAuthorising === true) {
            store.noteNeedsAuthorising(userId, { login: samlOwner.toLowerCase() }, at);
          } else {
            store.noteRepoNotVisible(userId, repo, new Date(now()).toISOString(), at);
          }
          return;
        }
        case "skipped":
        case "failed":
          return;
      }
    };

    /** One bounded routing read as live `userId`, observed. */
    const readAs = async (userId: string, ctx: IdentityContext): Promise<RoutingRead> => {
      tried.add(userId);
      const generation = generations.get(userId);
      const read = await withinDeadline(
        (signal) => ctx.github.routingRead(repo, ref.number, { signal }),
        timedOut,
      );
      if (!stillServes(ctx, userId)) return { kind: "skipped" };
      observe(ctx, userId, generation, read);
      return read;
    };

    const reachNow = (): RoutingInput["reach"] => ({
      visible,
      notVisible,
      inferredNotVisible,
      noSuchPr,
    });

    // Trial order: live candidates inference does not exclude first, members of `ref.owner`
    // first among them (team requests may read as null to a non-member, I4), then those reach
    // lists the repo for, then `live()` order (the default first). Inferred-excluded live
    // candidates come last, tried only if nobody before them finds the PR.
    const rank = (userId: string): number =>
      (inferredNotVisible.has(userId) ? 4 : 0) +
      (orgMembers.has(userId) ? 0 : 2) +
      (visible.has(userId) ? 0 : 1);
    let finder: string | null = null;
    trying: for (const userId of [...trial.keys()].toSorted((a, b) => rank(a) - rank(b))) {
      const ctx = trial.get(userId);
      if (!ctx) continue;
      const read = await readAs(userId, ctx);
      switch (read.kind) {
        case "found":
          visible.add(userId);
          permissions.set(userId, read.permission);
          facts = read.facts;
          finder = userId;
          if (store !== null && read.visibility !== "unknown") {
            // The repo's visibility is now known: a stale private list must not infer an
            // internal repo's peers away, and a private one infers from complete repos.
            inferredNotVisible = new Set(
              store.repoReach(refs, repo, now(), read.visibility).inferredNotVisible,
            );
          }
          inferredNotVisible.delete(userId);
          break trying;
        case "no-such-pr":
          // A typo'd number: no other identity is tried.
          permissions.set(userId, read.permission);
          noSuchPr = true;
          break trying;
        case "not-visible":
          notVisible.add(userId);
          continue;
        case "skipped":
          // A refused budget is never waited on.
          continue;
        case "failed":
          failed = true;
          break trying;
      }
    }

    // I4: a non-member found the PR with an unreadable review request and nobody requested.
    // One more read through a live member of `ref.owner` (fresh org reach, or 7-day teams
    // under the owner: a member whose org list is past the 48-hour inference window is not
    // tried first, yet its teams still count for step 4) may see the team.
    const found: RoutingFacts | null = facts;
    if (
      found !== null &&
      finder !== null &&
      !orgMembers.has(finder) &&
      found.hasUnreadableReviewer &&
      !candidates.some(
        (c) => involvementOf(found, c.login, teams.get(c.userId)) === "requested-reviewer",
      )
    ) {
      const isMember = (userId: string): boolean =>
        orgMembers.has(userId) ||
        [...(teams.get(userId) ?? [])].some((team) => team.startsWith(`${ownerLower}/`));
      const untried = [...trial].filter(
        ([userId]) =>
          !tried.has(userId) && !notVisible.has(userId) && !inferredNotVisible.has(userId),
      );
      // Prefer a known org member; if none has fresh org reach yet, fall back to an untried
      // live peer whose org membership is unknown (not proved absent by a complete fresh org list)
      // rather than falsely treating team membership as absent.
      const member =
        untried.find(([userId]) => isMember(userId)) ??
        untried.find(([userId]) => {
          const entry = store?.get(userId) ?? null;
          return (
            entry === null ||
            entry.refreshedAt === null ||
            !entry.complete.orgs ||
            now() - Date.parse(entry.refreshedAt) > INFERRED_REACH_MAX_AGE_MS
          );
        });
      if (member) {
        const read = await readAs(...member);
        if (read.kind === "found") {
          visible.add(member[0]);
          permissions.set(member[0], read.permission);
          facts = withTeamsOf(found, read.facts);
        } else if (read.kind === "not-visible") {
          notVisible.add(member[0]);
        }
        // A failed fallback read leaves `failed` unset (harmless): the PR is already found, and
        // `failed` only stops confirming reads below, which stay bounded by the candidates.
      }
    }

    // R1, R2c: while inference alone would narrow the pool to one, the next live
    // inferred-excluded peer not yet tried is confirmed by one routing read: a refusal makes
    // the winner the last one standing (no guess); a found PR puts the peer back in the pool,
    // which then no longer narrows, so no further peer is read. Never after a failed read: the
    // wait stays at most one deadline per read that answered quickly.
    const narrowsToOne = (): boolean => {
      const state = { reach: reachNow(), facts, teams };
      const observed = candidates.filter((c) => !notVisible.has(c.userId));
      return (
        observed.length > 1 && observed.filter((c) => !isExcludedByInference(state, c)).length === 1
      );
    };
    const nextPeer = (): RoutingCandidate | undefined => {
      const state = { reach: reachNow(), facts, teams };
      return candidates.find(
        (c) =>
          c.live &&
          !tried.has(c.userId) &&
          !notVisible.has(c.userId) &&
          isExcludedByInference(state, c),
      );
    };
    for (let peer = nextPeer(); peer !== undefined; peer = nextPeer()) {
      const ctx = trial.get(peer.userId);
      if (noSuchPr || failed || !ctx || !narrowsToOne()) break;
      const read = await readAs(peer.userId, ctx);
      if (read.kind === "found") {
        inferredNotVisible.delete(peer.userId);
        visible.add(peer.userId);
        permissions.set(peer.userId, read.permission);
        // A member sees team requests a non-member's read could not.
        facts = facts === null ? read.facts : withTeamsOf(facts, read.facts);
      } else if (read.kind === "not-visible") {
        notVisible.add(peer.userId);
      } else if (read.kind === "no-such-pr") {
        permissions.set(peer.userId, read.permission);
        noSuchPr = true;
      } else if (read.kind === "failed") {
        failed = true;
      }
      // skipped / failed: unconfirmed, so the narrowing stays a "reach" guess.
    }

    /**
     * Past PR involvement of `among` (live tied candidates) in the repo, in parallel, each
     * search bounded by `REPO_INVOLVEMENT_TIMEOUT_MS`; an answer is cached in reach, a skipped
     * or failed search is unknown.
     */
    const askPastInvolvement = async (
      input: RoutingInput,
      among: readonly string[],
    ): Promise<RoutingInput> => {
      const asked = await Promise.all(
        among.map(async (userId): Promise<[string, boolean] | null> => {
          const ctx = trial.get(userId);
          const login = candidates.find((c) => c.userId === userId)?.login;
          if (!ctx || login === undefined) return null;
          const generation = generations.get(userId);
          const read = await withinDeadline(
            (signal) => ctx.github.repoInvolvement(repo, login, { signal }),
            (): RepoInvolvementRead => "failed",
            REPO_INVOLVEMENT_TIMEOUT_MS,
          );
          if (read === "skipped" || read === "failed" || !stillServes(ctx, userId)) return null;
          if (store !== null && contexts.isLive(ctx) && ctx.account.generation() === generation) {
            store.setRepoInvolvement(userId, repo, read, new Date(now()).toISOString());
          }
          return [userId, read === "involved"];
        }),
      );
      const answered = asked.filter((entry): entry is [string, boolean] => entry !== null);
      return {
        ...input,
        pastInvolvement: new Map([...input.pastInvolvement, ...answered]),
        pastInvolvementAsked: true,
      };
    };

    let state: RoutingInput = {
      ...base,
      reach: reachNow(),
      teams,
      facts,
      pastInvolvement,
      permissions,
    };
    let decision = decide(state);
    if (decision.kind === "needs-past-involvement") {
      state = await askPastInvolvement(state, decision.among);
      decision = decide(state);
    }
    if (decision.kind === "needs-permissions") {
      state = await askPermissions(state, decision.among, trial, repo, stillServes);
    }
    return state;
  };

  return {
    async route(ref, { via = [], exclude }) {
      let candidates: Candidates | null = null;
      let named: readonly string[] = [];
      /** What is decided with no request (and no reach read), or what the reads begin with. */
      const begin = (isMoving: boolean) => {
        const gathered = gather(exclude, isMoving);
        candidates = gathered?.candidates ?? null;
        if (gathered === null) return { decided: null };
        const [first, ...others] = gathered.candidates;
        // The only identity that can act opens it, with no read: the last one standing.
        if (others.length === 0) {
          const outcome = { userId: first.userId, step: 7, guess: null, notFound: false } as const;
          return { decided: { outcome, input: unread(gathered.candidates, null, []) } };
        }
        const isCandidate = (userId: string | null): userId is string =>
          userId !== null && gathered.candidates.some((c) => c.userId === userId);
        named = via.filter(isCandidate);
        const lookedUp = deps.choices().lookup(ref.owner, ref.repo)?.userId ?? null;
        const remembered = isCandidate(lookedUp) ? lookedUp : null;
        const base = unread(gathered.candidates, remembered, named);
        // Steps 2 and 3.
        if (remembered !== null || named.length === 1) return { decided: resultOf(base) };
        return { decided: undefined, base, gathered };
      };
      try {
        const following = contexts.follow();
        let start = begin(following !== null);
        if (following !== null && start.decided === undefined) {
          // The default is read through first of all, as whom it follows to. It may be long in
          // following (a keychain prompt); the others are then read without it.
          await withinDeadline(
            () => following,
            () => {},
          );
          const isMoving = contexts.hasToFollow();
          start = begin(isMoving);
          if (isMoving && start.decided === undefined) {
            const result = resultOf(await readAll(start.base, start.gathered, ref));
            const { userId, guess } = result.outcome;
            const isDefault = result.input.candidates.some(
              (c) => c.userId === userId && c.isDefault,
            );
            if (guess === null || !isDefault) return result;
            // A guess at the user it follows to: binding to them waits for the follow in any case,
            // and with it they can be read. Once only, whatever it came to.
            await contexts.follow();
            start = begin(contexts.hasToFollow());
          }
        }
        if (start.decided !== undefined) return start.decided;
        return resultOf(await readAll(start.base, start.gathered, ref));
      } catch (error) {
        console.error("purr: routing failed; the PR opens as an unchecked guess:", error);
        return candidates === null ? null : resultOf(unread(candidates, null, named));
      }
    },
  };
};
