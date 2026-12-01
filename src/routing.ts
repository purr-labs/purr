/**
 * Routing (spec §8): which stored identity opens a PR. This module holds the routing read's
 * answer shapes (the read itself is `GitHub.routingRead`, src/github.ts), the decision, and the
 * router that gathers the decision's inputs.
 */

import type { PrRefPayload, TabNoticeReason } from "@purr/api-types";
import { GitHubTimeoutError } from "./githubErrors.ts";
import type { IdentityChoices } from "./identityChoices.ts";
import {
  actingCandidates,
  type IdentityContext,
  type IdentityContexts,
} from "./identityContexts.ts";

/** Who is involved in a PR, as one routing read saw it. Logins as GitHub spells them. */
export interface RoutingFacts {
  author: string | null;
  /** User logins only; team requests wait for reach (4c). */
  requestedReviewers: readonly string[];
  assignees: readonly string[];
  /** participants ∪ latestReviews authors. */
  participants: readonly string[];
  /** The body and the last 30 conversation comment bodies, scanned for @mentions. */
  texts: readonly string[];
}

/** `viewerPermission`: ADMIN, MAINTAIN and WRITE are `write`; TRIAGE and READ are `read`. */
export type RepoPermission = "write" | "read" | "unknown";

export type RoutingRead =
  | { kind: "found"; facts: RoutingFacts; permission: RepoPermission }
  /** The repo is visible to this identity but has no such PR: no other identity is tried. */
  | { kind: "no-such-pr"; permission: RepoPermission }
  /** This identity cannot see the repo (NOT_FOUND on repository, or org-restricted / SAML). */
  | { kind: "not-visible" }
  /** Budget refused, or the account is signed out: no request was sent. */
  | { kind: "skipped" }
  /** Anything else, timeouts included. */
  | { kind: "failed"; error: unknown };

/** Each routing and permission read is bounded by this, through `graphql`'s own `timeoutMs`. */
export const ROUTING_READ_TIMEOUT_MS = 5_000;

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

const sameLogin = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase();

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

/** The highest rank `login` holds in `facts` (case-insensitive); null when not involved. */
export const involvementOf = (facts: RoutingFacts, login: string): InvolvementRank | null => {
  if (facts.requestedReviewers.some((r) => sameLogin(r, login))) return "requested-reviewer";
  if (facts.author !== null && sameLogin(facts.author, login)) return "author";
  if (facts.assignees.some((a) => sameLogin(a, login))) return "assignee";
  if (facts.participants.some((p) => sameLogin(p, login))) return "participant";
  const mention = mentionPattern(login);
  if (facts.texts.some((text) => mention.test(outsideCode(text)))) return "mentioned";
  return null;
};

/** The spec §8.1 step that decided. */
export type RoutingStep = 2 | 3 | 4 | 6 | 7 | 8;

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
   * Stored identities that can act now, in stored order, minus excluded ones. Never empty: the
   * router routes only with two or more, so the type keeps `decide` total.
   */
  candidates: Candidates;
  /** A candidate's userId, else null. */
  remembered: string | null;
  /** The inbox row's identity: a candidate's userId, else null. */
  via: string | null;
  reach: {
    /** Found the PR. */
    visible: ReadonlySet<string>;
    /** Cannot see the repo. */
    notVisible: ReadonlySet<string>;
    /** A visible repo has no such PR: stop. */
    noSuchPr: boolean;
  };
  facts: RoutingFacts | null;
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

export type Decision = Decided | { kind: "needs-permissions"; among: readonly string[] };

const nonEmpty = (list: readonly RoutingCandidate[]): list is Candidates => list.length > 0;

/** The default if it is in `set`, else the first member in stored order. */
const fallbackOf = (set: Candidates): RoutingCandidate => set.find((c) => c.isDefault) ?? set[0];

const decidedAs = (
  candidate: RoutingCandidate,
  step: RoutingStep,
  guess: TabNoticeReason | null,
  notFound = false,
): Decided => ({ kind: "decided", userId: candidate.userId, step, guess, notFound });

/**
 * Steps 2, 3 and 4, the not-found answers, the last one standing and the no-facts guess: a
 * decision, or the tie that write access, reach and the default settle.
 *
 * The last one standing (step 7, not a guess) needs reach to have narrowed the pool: every other
 * candidate was found unable to see the repo. A pool of one that is all the candidates (a
 * redecide that excluded the rest) is no evidence the others cannot see it, so it goes on as a
 * pool: involvement, or else a guess.
 */
const settle = (input: RoutingInput): Decided | { tie: Candidates; involved: boolean } => {
  const { candidates, reach, facts } = input;
  const named = (userId: string | null): RoutingCandidate | undefined =>
    userId === null ? undefined : candidates.find((c) => c.userId === userId);
  const remembered = named(input.remembered);
  if (remembered) return decidedAs(remembered, 2, null);
  const via = named(input.via);
  if (via) return decidedAs(via, 3, null);

  const pool = candidates.filter((c) => !reach.notVisible.has(c.userId));
  // A missing PR binds among those that can see the repo (the default whenever it can).
  if (reach.noSuchPr || !nonEmpty(pool)) {
    return decidedAs(fallbackOf(nonEmpty(pool) ? pool : candidates), 8, null, true);
  }
  if (pool.length === 1 && pool.length < candidates.length) return decidedAs(pool[0], 7, null);
  if (facts === null) return decidedAs(fallbackOf(pool), 8, "unchecked");

  const ranks = new Map(pool.map((c) => [c, involvementOf(facts, c.login)]));
  for (const rank of INVOLVEMENT_ORDER) {
    const holders = pool.filter((c) => ranks.get(c) === rank);
    if (holders.length === 1 && holders[0]) return decidedAs(holders[0], 4, null);
    if (nonEmpty(holders)) return { tie: holders, involved: true };
  }
  return { tie: pool, involved: false };
};

/** Steps 6, 7 (reach) and 8 on a tie whose permissions are known or will not be asked. */
const settleTie = (input: RoutingInput, tie: Candidates, involved: boolean): Decided => {
  const writers = tie.filter((c) => input.permissions.get(c.userId) === "write");
  if (writers.length === 1 && writers[0]) return decidedAs(writers[0], 6, "write-access");
  const left = nonEmpty(writers) ? writers : tie;
  if (input.reach.notVisible.size > 0) {
    const seen = left.filter((c) => input.reach.visible.has(c.userId));
    if (seen.length === 1 && seen[0] && left.every((c) => c === seen[0] || !c.live)) {
      return decidedAs(seen[0], 7, "reach");
    }
  }
  return decidedAs(fallbackOf(left), 8, involved ? "tied" : "default");
};

/** `decide` with no ask: a tie settles on the permissions `input` has. */
const settleAll = (input: RoutingInput): Decided => {
  const settled = settle(input);
  return "kind" in settled ? settled : settleTie(input, settled.tie, settled.involved);
};

/**
 * Which candidate opens the PR (spec §8.1), or which live tied candidates' write access to ask
 * first. Pure and total.
 */
export const decide = (input: RoutingInput): Decision => {
  const settled = settle(input);
  if ("kind" in settled) return settled;
  if (!input.permissionsAsked) {
    const among = settled.tie
      .filter((c) => c.live && !input.permissions.has(c.userId))
      .map((c) => c.userId);
    if (among.length > 0) return { kind: "needs-permissions", among };
  }
  return settleTie(input, settled.tie, settled.involved);
};

/**
 * `decide` without `exclude`, with no new reads (a tie settles on the permissions it has, as
 * after permissionsAsked); for a dead winner.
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
   * than two candidates), before any file read or request, and also when the candidates could
   * not be read (an unexpected error): either way the caller binds as 4a. Null is no proof
   * that only one identity is stored.
   * `via`: the inbox row's identity. A row that carries two identities does not decide (spec
   * §8.1 step 3), so the caller passes none for it.
   * `exclude`: a removed or unusable identity being routed away from.
   * Never throws: an unexpected error is an `unchecked` decision.
   */
  route(
    ref: PrRefPayload,
    input: { via?: string | null; exclude?: string },
  ): Promise<RouteResult | null>;
}

const deadlineError = (): GitHubTimeoutError =>
  new GitHubTimeoutError(`Routing read timed out after ${ROUTING_READ_TIMEOUT_MS}ms`);

/**
 * `read(signal)`, or `late()` once `ROUTING_READ_TIMEOUT_MS` has passed. `graphql`'s own
 * `timeoutMs` bounds only the HTTP request; the lease before it may wait on a first load (a
 * keychain prompt), a gh re-read or an app-token refresh. One deadline around the whole read
 * keeps a tab from hanging on "Opening…". At the deadline `signal` aborts, so a read still
 * waiting on its lease sends nothing when the lease clears, and one in flight is cancelled.
 * The timer is a plain `setTimeout`, not `AbortSignal.timeout`, so tests' mocked timers move
 * it.
 */
const withinDeadline = <T>(
  read: (signal: AbortSignal) => Promise<T>,
  late: () => T,
): Promise<T> => {
  const abort = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<T>((resolve) => {
    timer = setTimeout(() => {
      abort.abort(deadlineError());
      resolve(late());
    }, ROUTING_READ_TIMEOUT_MS);
  });
  return Promise.race([read(abort.signal), deadline]).finally(() => clearTimeout(timer));
};

const timedOut = (): RoutingRead => ({ kind: "failed", error: deadlineError() });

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
  via: string | null,
): RoutingInput => ({
  candidates,
  remembered,
  via,
  reach: { visible: new Set(), notVisible: new Set(), noSuchPr: false },
  facts: null,
  permissions: new Map(),
  permissionsAsked: false,
});

/** The final input (nothing more is read) and what it decides. */
const resultOf = (input: RoutingInput): RouteResult => {
  const final: RoutingInput = { ...input, permissionsAsked: true };
  return { outcome: outcomeOf(settleAll(final)), input: final };
};

export const createRouter = (deps: {
  contexts: IdentityContexts;
  /** The host's remembered choices; called only when routing runs. */
  choices: () => IdentityChoices;
}): Router => {
  const { contexts } = deps;

  /**
   * Stored identities that can act now (spec §7), minus `exclude`, in stored order; null with
   * fewer than two. `trial`: the live ones' contexts in `live()` order (the default first,
   * then pinned contexts in creation order), the only ones routing reads through.
   */
  const gather = (
    exclude: string | undefined,
  ): { candidates: Candidates; trial: Map<string, IdentityContext> } | null => {
    const stored = actingCandidates(contexts).filter((i) => i.userId !== exclude);
    if (stored.length < 2) return null;
    const defaultUserId = contexts.defaultIdentity()?.userId ?? null;
    const trial = new Map<string, IdentityContext>();
    for (const ctx of contexts.live()) {
      const userId = ctx.kind === "default" ? defaultUserId : ctx.kind.pinned;
      if (userId !== null && stored.some((i) => i.userId === userId)) trial.set(userId, ctx);
    }
    const candidates = stored.map((i): RoutingCandidate => ({
      userId: i.userId,
      login: i.login,
      isDefault: i.userId === defaultUserId,
      live: trial.has(i.userId),
    }));
    return nonEmpty(candidates) ? { candidates, trial } : null;
  };

  /** The routing read through each live candidate in turn, until one answers (spec §8.1). */
  const readReach = async (
    input: RoutingInput,
    trial: ReadonlyMap<string, IdentityContext>,
    repo: string,
    number: number,
  ): Promise<RoutingInput> => {
    const visible = new Set<string>();
    const notVisible = new Set<string>();
    const permissions = new Map<string, RepoPermission>();
    let noSuchPr = false;
    let facts: RoutingFacts | null = null;
    trying: for (const [userId, ctx] of trial) {
      const read = await withinDeadline(
        (signal) => ctx.github.routingRead(repo, number, { signal }),
        timedOut,
      );
      switch (read.kind) {
        case "found":
          visible.add(userId);
          permissions.set(userId, read.permission);
          facts = read.facts;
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
          break trying;
      }
    }
    return { ...input, reach: { visible, notVisible, noSuchPr }, facts, permissions };
  };

  /** Write access of `among` (live tied candidates), in parallel; `unknown` when not told. */
  const askPermissions = async (
    input: RoutingInput,
    among: readonly string[],
    trial: ReadonlyMap<string, IdentityContext>,
    repo: string,
  ): Promise<RoutingInput> => {
    const asked = await Promise.all(
      among.map(async (userId): Promise<[string, RepoPermission]> => {
        const ctx = trial.get(userId);
        if (!ctx) return [userId, "unknown"];
        const permission = await withinDeadline(
          (signal) => ctx.github.repoPermission(repo, { signal }),
          (): RepoPermission => "unknown",
        );
        return [userId, permission];
      }),
    );
    return { ...input, permissions: new Map([...input.permissions, ...asked]) };
  };

  return {
    async route(ref, { via = null, exclude }) {
      let candidates: Candidates | null = null;
      let named: string | null = null;
      try {
        const gathered = gather(exclude);
        if (gathered === null) return null;
        candidates = gathered.candidates;
        const isCandidate = (userId: string | null): userId is string =>
          userId !== null && gathered.candidates.some((c) => c.userId === userId);
        named = isCandidate(via) ? via : null;
        const lookedUp = deps.choices().lookup(ref.owner, ref.repo)?.userId ?? null;
        const remembered = isCandidate(lookedUp) ? lookedUp : null;
        const base = unread(candidates, remembered, named);
        // Steps 2 and 3 decide with no request.
        if (remembered !== null || named !== null) return resultOf(base);

        const repo = `${ref.owner}/${ref.repo}`;
        const read = await readReach(base, gathered.trial, repo, ref.number);
        const decision = decide(read);
        return resultOf(
          decision.kind === "needs-permissions"
            ? await askPermissions(read, decision.among, gathered.trial, repo)
            : read,
        );
      } catch (error) {
        console.error("purr: routing failed; the PR opens as an unchecked guess:", error);
        return candidates === null ? null : resultOf(unread(candidates, null, named));
      }
    },
  };
};
