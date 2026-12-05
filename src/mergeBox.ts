// Pure mapping from GitHub's merge-box wire shape (`github.mergeBoxFor`) plus
// the poller's checks/review view to the `MergeBoxPayload` the client renders —
// a sibling of `src/checks.ts`/`src/reviewState.ts`, kept out of github.ts so
// the part with real decisions in it (which gate, which blocked reason, which
// methods, whether the branch checkbox is offered) is unit-testable without a
// fake `gh`.
//
// The SAME derivation answers two questions: what the box shows (GET
// .../merge) and whether the merge mutation may be issued at all (POST
// .../merge's own fresh read — `canMerge`). One predicate, evaluated twice
// against two different observations, is the whole point of §3.7: GitHub's API
// bypasses branch protection silently for admins, so the refusal has to live
// here, server-side, not in a disabled button.

import { createHash } from "node:crypto";

import type {
  MergeBlockedReason,
  MergeBoxPayload,
  MergeCancelAction,
  MergeGate,
  MergeMethod,
  MergeStackBlocker,
  MergeStackInfo,
  MergeStartAction,
  MergeStartOffer,
  MergeStateStatus,
  MergeableState,
  PrChecksPayload,
  PrGithubState,
  ProviderCapabilities,
} from "@purr/api-types";

import { isFailingCheck, isPendingCheck } from "./checks.ts";
import type { MergeBoxStackLayerWire, MergeBoxWire } from "./github.ts";
import { mergeActionPin, pinInputFor } from "./mergePin.ts";

/**
 * The only gates the merge mutation is allowed through. `UNSTABLE` is in
 * deliberately, as on GitHub: it means some NON-required check failed (a failing
 * REQUIRED check makes the state `BLOCKED` instead), and GitHub's own button
 * stays enabled there. `HAS_HOOKS` means the repo has pre-receive hooks, which
 * GitHub does not surface differently from `CLEAN`.
 */
// oxlint-disable-next-line purr/no-adhoc-state -- constant: mergeable gates
const MERGEABLE_GATES: ReadonlySet<MergeGate> = new Set<MergeGate>([
  "clean",
  "unstable",
  "has_hooks",
]);

/** `viewerPermission` values that may merge — GitHub's own set for the box. */
// oxlint-disable-next-line purr/no-adhoc-state -- constant: write permissions
const WRITE_PERMISSIONS: ReadonlySet<string> = new Set(["ADMIN", "MAINTAIN", "WRITE"]);

/** GitHub's `MergeStateStatus` → purr's gate name. */
const GATE_BY_STATUS: Readonly<Record<MergeStateStatus, MergeGate>> = {
  CLEAN: "clean",
  HAS_HOOKS: "has_hooks",
  UNSTABLE: "unstable",
  BLOCKED: "blocked",
  BEHIND: "behind",
  DIRTY: "dirty",
  UNKNOWN: "unknown",
};

// oxlint-disable-next-line purr/no-adhoc-state -- constant: merge state statuses
const MERGE_STATE_STATUSES = new Set<string>(Object.keys(GATE_BY_STATUS));
// oxlint-disable-next-line purr/no-adhoc-state -- constant: mergeable states
const MERGEABLE_STATES = new Set<string>(["MERGEABLE", "CONFLICTING", "UNKNOWN"]);
// oxlint-disable-next-line purr/no-adhoc-state -- constant: merge methods
const MERGE_METHODS = new Set<string>(["MERGE", "SQUASH", "REBASE"]);
// oxlint-disable-next-line purr/no-adhoc-state -- constant: PR states
const PR_STATES = new Set<string>(["OPEN", "MERGED", "CLOSED"]);

/**
 * Narrows an enum GitHub sent us, rather than trusting the wire type. A value
 * GitHub adds later (an eighth `MergeStateStatus`, say) reads as `null` here,
 * which lands on the `unknown` gate — refused by `canMerge`, which is the safe
 * direction for the one irreversible action. Same reasoning as
 * `normalizeCheck`'s defensive uppercasing in `src/checks.ts`.
 */
export const asMergeStateStatus = (value: unknown): MergeStateStatus | null =>
  typeof value === "string" && MERGE_STATE_STATUSES.has(value)
    ? // oxlint-disable-next-line no-unsafe-type-assertion -- membership in GATE_BY_STATUS's own key set is the narrowing
      (value as MergeStateStatus)
    : null;

const asMergeableState = (value: unknown): MergeableState | null =>
  typeof value === "string" && MERGEABLE_STATES.has(value)
    ? // oxlint-disable-next-line no-unsafe-type-assertion -- membership in MERGEABLE_STATES is the narrowing
      (value as MergeableState)
    : null;

const asMergeMethod = (value: unknown): MergeMethod | null =>
  typeof value === "string" && MERGE_METHODS.has(value)
    ? // oxlint-disable-next-line no-unsafe-type-assertion -- membership in MERGE_METHODS is the narrowing
      (value as MergeMethod)
    : null;

/** An unrecognized PR state reads as `CLOSED` — a state purr never merges from. */
const asPrState = (value: unknown): PrGithubState =>
  typeof value === "string" && PR_STATES.has(value)
    ? // oxlint-disable-next-line no-unsafe-type-assertion -- membership in PR_STATES is the narrowing
      (value as PrGithubState)
    : "CLOSED";

/**
 * Which row of the status strip to show. The PR's own lifecycle wins over its
 * branch state — a merged PR has no meaningful `mergeStateStatus`, and a draft
 * reports whatever its branch state happens to be (typically `BLOCKED`), which
 * would explain the wrong thing to the user (§1.3: draft is an eighth row
 * derived from `isDraft`, not a `MergeStateStatus` value; GitHub has none).
 */
export const mergeGateFor = (input: {
  state: PrGithubState;
  isDraft: boolean;
  mergeStateStatus: MergeStateStatus | null;
}): MergeGate => {
  if (input.state === "MERGED") return "merged";
  if (input.state === "CLOSED") return "closed";
  if (input.isDraft) return "draft";
  return input.mergeStateStatus === null ? "unknown" : GATE_BY_STATUS[input.mergeStateStatus];
};

/**
 * The one gate the merge route re-evaluates against its OWN fresh read before
 * issuing the mutation (§3.7). Deliberately restates `state`/`isDraft` rather
 * than leaning only on `gate` covering them: this predicate is the last thing
 * between a click and an irreversible, publicly visible action, so it says all
 * three conditions out loud.
 */
export const canMergeGate = (input: {
  gate: MergeGate;
  state: PrGithubState;
  isDraft: boolean;
}): boolean => MERGEABLE_GATES.has(input.gate) && input.state === "OPEN" && !input.isDraft;

/**
 * The `blocked` gate's sub-line, from data purr already has. Order matters:
 * GitHub leads with the review requirement when there is one, then checks.
 * Everything purr cannot enumerate (unresolved conversations, code owners,
 * deployments, signed commits, rulesets) lands on `other`, whose copy points at
 * the PR on GitHub rather than guessing a reason (§1.3).
 */
export const blockedReasonFor = (input: {
  reviewDecision: string | null;
  checks: PrChecksPayload;
  requiredApprovals: number | null;
}): MergeBlockedReason => {
  if (input.reviewDecision === "REVIEW_REQUIRED") {
    return { kind: "review_required", requiredApprovals: input.requiredApprovals };
  }
  if (input.reviewDecision === "CHANGES_REQUESTED") {
    return { kind: "changes_requested", count: input.checks.review.changesRequestedBy.length };
  }
  const counts = checkCountsFor(input.checks);
  if (input.checks.checks.overall === "failure") {
    return { kind: "checks_failing", count: counts.failure };
  }
  if (input.checks.checks.overall === "running") {
    return { kind: "checks_pending", count: counts.pending };
  }
  return { kind: "other" };
};

/** Failing / pending / settled-and-not-failing counts, sharing `checks.ts`'s predicates. */
export const checkCountsFor = (
  checks: PrChecksPayload,
): { success: number; failure: number; pending: number } => {
  const failure = checks.checks.checks.filter(isFailingCheck).length;
  const pending = checks.checks.checks.filter(isPendingCheck).length;
  return { success: checks.checks.checks.length - failure - pending, failure, pending };
};

/**
 * Exactly the repo-allowed methods, in GitHub's own menu order. GitHub HIDES a
 * disallowed method rather than disabling it, so the user can never select
 * something the mutation would reject with "Squash merges are not allowed on
 * this repository". A repo always allows at least one; a wire response claiming
 * none (impossible in practice, reachable from a hand-written fixture) falls
 * back to `MERGE` so the box still renders something honest rather than an
 * empty menu.
 */
export const allowedMethodsFor = (repository: {
  mergeCommitAllowed: boolean;
  squashMergeAllowed: boolean;
  rebaseMergeAllowed: boolean;
}): MergeMethod[] => {
  const methods: MergeMethod[] = [];
  if (repository.mergeCommitAllowed) methods.push("MERGE");
  if (repository.squashMergeAllowed) methods.push("SQUASH");
  if (repository.rebaseMergeAllowed) methods.push("REBASE");
  return methods.length > 0 ? methods : ["MERGE"];
};

/**
 * `viewerDefaultMergeMethod` — GitHub's own per-viewer memory ("the last merge
 * method used by the viewer, or the repository's default"), narrowed to the
 * still-allowed set. purr keeps NO copy of this in `ui-state.json`: GitHub
 * updates the field after every merge by the viewer from any client, so a
 * purr-side memory could only ever disagree with it.
 */
export const defaultMethodFor = (
  methods: readonly MergeMethod[],
  viewerDefault: MergeMethod | null,
): MergeMethod => {
  if (viewerDefault !== null && methods.includes(viewerDefault)) return viewerDefault;
  return methods[0] ?? "MERGE";
};

/**
 * The stack a PR belongs to, from the merge box's own `stackEntry`/`stack`
 * pair — `null` when either is absent or null (both mean "not stacked" here,
 * unlike the identity fragment's three-state rule: the merge box's query
 * always selects both fields, so there is no "the source didn't ask" case to
 * distinguish). `merging` is this PR plus every layer below it (position <
 * this PR's) whose state is not `MERGED`, ascending, this PR last —
 * GitHub's async merge endpoint (§5.4) merges exactly that set as one
 * operation. `blockedBy` is the subset of those lower layers that are not
 * mergeable right now: closed, draft, or gated below `clean`/`unstable`/
 * `has_hooks`. A layer with no `pullRequest` (invisible to the viewer) is
 * skipped, not fatal.
 */
export const deriveMergeStack = (
  pr: { number: number; id?: string; headRefOid?: string },
  wire: {
    stackEntry: { position: number } | null;
    stack: {
      number: number;
      size: number;
      baseRefName: string;
      entries: { nodes: (MergeBoxStackLayerWire | null)[] | null } | null;
    } | null;
  },
): MergeStackInfo | null => {
  // `== null` deliberately: an older fixture/response that OMITS the field
  // entirely (undefined) means the same "not stacked" as an explicit null —
  // the merge box's query always selects both, so there is no third state to
  // preserve here, unlike the identity fragment's `stackHeaderFromNode`.
  if (wire.stack == null || wire.stackEntry == null) return null;
  const { number, size, baseRefName } = wire.stack;
  const position = wire.stackEntry.position;

  const nodes = wire.stack.entries?.nodes ?? [];
  const layers = nodes
    .filter(
      (
        node,
      ): node is MergeBoxStackLayerWire & {
        pullRequest: NonNullable<MergeBoxStackLayerWire["pullRequest"]>;
      } => node !== null && node.pullRequest !== null,
    )
    .toSorted((a, b) => a.position - b.position);

  const merging: number[] = [];
  const blockedBy: MergeStackBlocker[] = [];
  for (const layer of layers) {
    if (layer.position >= position) continue;
    if (layer.pullRequest.state === "MERGED") continue;
    merging.push(layer.pullRequest.number);
    if (layer.pullRequest.state !== "OPEN") {
      blockedBy.push({
        number: layer.pullRequest.number,
        position: layer.position,
        reason: "closed",
      });
    } else if (layer.pullRequest.isDraft) {
      blockedBy.push({
        number: layer.pullRequest.number,
        position: layer.position,
        reason: "draft",
      });
    } else {
      const layerGate =
        layer.pullRequest.mergeStateStatus === null
          ? "unknown"
          : GATE_BY_STATUS[layer.pullRequest.mergeStateStatus];
      if (!MERGEABLE_GATES.has(layerGate)) {
        blockedBy.push({
          number: layer.pullRequest.number,
          position: layer.position,
          reason: layerGate,
        });
      }
    }
  }
  merging.push(pr.number);

  // Complete only when every entry is visible, carries what a merge set needs,
  // and the entries account for the whole stack (async-merge spec §3.1).
  const complete =
    nodes.every(
      (node) =>
        node !== null &&
        node.pullRequest !== null &&
        typeof node.pullRequest.id === "string" &&
        typeof node.pullRequest.headRefOid === "string",
    ) &&
    layers.length === size &&
    typeof pr.id === "string" &&
    typeof pr.headRefOid === "string";
  const mergeSet = [
    ...layers
      .filter((layer) => layer.position < position && layer.pullRequest.state !== "MERGED")
      .map((layer) => ({
        number: layer.pullRequest.number,
        nodeId: layer.pullRequest.id ?? "",
        headOid: layer.pullRequest.headRefOid ?? "",
      })),
    { number: pr.number, nodeId: pr.id ?? "", headOid: pr.headRefOid ?? "" },
  ];

  return { number, size, position, baseRefName, merging, blockedBy, complete, mergeSet };
};

/**
 * Pure decision on offering "Update branch" (design §2): brings the latest
 * changes from base into the head branch via merge or rebase.
 */
export const updateBranchOfferedFor = (input: {
  mergeDisabled: boolean;
  prState: PrGithubState;
  viewerCanUpdateBranch: boolean;
  mergeableState: MergeableState | null;
  mergeStateStatus: MergeStateStatus | null;
  queued: boolean;
  stacked: boolean;
}): boolean =>
  !input.mergeDisabled &&
  input.prState === "OPEN" &&
  input.viewerCanUpdateBranch &&
  input.mergeableState !== "CONFLICTING" &&
  input.mergeStateStatus !== "DIRTY" &&
  input.mergeStateStatus !== "UNKNOWN" &&
  !input.queued &&
  !input.stacked;

/**
 * Extracts unmerged stack layers in ascending position order (rebase-stack design §3).
 */
export const unmergedStackLayers = (
  wire: MergeBoxWire,
): (MergeBoxStackLayerWire & {
  pullRequest: NonNullable<MergeBoxStackLayerWire["pullRequest"]>;
})[] => {
  const nodes = wire.repository?.pullRequest?.stack?.entries?.nodes ?? [];
  return nodes
    .filter(
      (
        node,
      ): node is MergeBoxStackLayerWire & {
        pullRequest: NonNullable<MergeBoxStackLayerWire["pullRequest"]>;
      } => node !== null && node.pullRequest !== null,
    )
    .toSorted((a, b) => a.position - b.position)
    .filter((layer) => layer.pullRequest.state !== "MERGED");
};

/**
 * Confirmation pin for a stack rebase (design §3): sha256 of
 * `[[number, headRefOid, baseRefName], …]` in position order.
 */
export const stackRebasePin = (
  layers: readonly { number: number; headRefOid: string; baseRefName: string }[],
): string =>
  createHash("sha256")
    .update(JSON.stringify(layers.map((l) => [l.number, l.headRefOid, l.baseRefName])))
    .digest("hex");

/**
 * Pre-check deciding whether a stack rebase could be offered (all §3 conditions
 * except `behindBy`). Decides whether the linearity read is made at all.
 */
export const stackRebaseCandidate = (
  wire: MergeBoxWire,
  options?: { mergeDisabled?: boolean },
): boolean => {
  const repository = wire.repository;
  const pr = repository?.pullRequest;
  if (!repository || !pr) return false;
  const writeAccess =
    repository.viewerPermission !== null &&
    repository.viewerPermission !== undefined &&
    WRITE_PERMISSIONS.has(repository.viewerPermission);
  const state = asPrState(pr.state);
  const stack = deriveMergeStack(
    { number: pr.number, id: pr.id, headRefOid: pr.headRefOid },
    { stackEntry: pr.stackEntry, stack: pr.stack },
  );
  const unmerged = unmergedStackLayers(wire);
  return (
    !options?.mergeDisabled &&
    writeAccess &&
    state === "OPEN" &&
    stack !== null &&
    stack.complete &&
    unmerged.length > 0 &&
    unmerged.every(layerRebasable)
  );
};

/**
 * One unmerged layer the cascade can rebase: open, not queued (a force-push
 * ejects it), and carrying every field the cascade dereferences — node id,
 * head oid, both branch names and the head ref's id. Shared by the pre-check
 * and the offer so the two can't disagree.
 */
const layerRebasable = (
  layer: MergeBoxStackLayerWire & {
    pullRequest: NonNullable<MergeBoxStackLayerWire["pullRequest"]>;
  },
): boolean => {
  const pr = layer.pullRequest;
  return (
    pr.state === "OPEN" &&
    pr.mergeQueueEntry == null &&
    Boolean(pr.id) &&
    Boolean(pr.headRefOid) &&
    Boolean(pr.headRefName) &&
    Boolean(pr.baseRefName) &&
    Boolean(pr.headRef?.id)
  );
};

/**
 * Pure decision on offering "Rebase stack" (design §3): non-null when every unmerged
 * layer is open, no layer is queued, and at least one layer is behind its base.
 */
export const stackRebaseOfferFor = (input: {
  mergeDisabled: boolean;
  writeAccess: boolean;
  prState: PrGithubState;
  stack: MergeStackInfo | null;
  unmergedLayers: readonly (MergeBoxStackLayerWire & {
    pullRequest: NonNullable<MergeBoxStackLayerWire["pullRequest"]>;
  })[];
  stackBehind: (number | null)[] | null | undefined;
}): { behind: { number: number; baseRefName: string }[]; pin: string } | null => {
  if (
    input.mergeDisabled ||
    !input.writeAccess ||
    input.prState !== "OPEN" ||
    input.stack === null ||
    !input.stack.complete ||
    input.unmergedLayers.length === 0
  ) {
    return null;
  }
  if (!input.unmergedLayers.every(layerRebasable)) return null;
  if (!input.stackBehind || input.stackBehind.length !== input.unmergedLayers.length) {
    return null;
  }
  for (const behindBy of input.stackBehind) {
    if (behindBy === null || behindBy === undefined) return null;
  }
  const behind: { number: number; baseRefName: string }[] = [];
  for (let i = 0; i < input.unmergedLayers.length; i++) {
    const behindBy = input.stackBehind[i]!;
    if (behindBy > 0) {
      const layer = input.unmergedLayers[i]!;
      behind.push({
        number: layer.pullRequest.number,
        baseRefName: layer.pullRequest.baseRefName!,
      });
    }
  }
  if (behind.length === 0) return null;
  const pin = stackRebasePin(
    input.unmergedLayers.map((l) => ({
      number: l.pullRequest.number,
      headRefOid: l.pullRequest.headRefOid!,
      baseRefName: l.pullRequest.baseRefName!,
    })),
  );
  return { behind, pin };
};

/**
 * The box read as the PR's provider supports it: what a capability it lacks would report is
 * dropped before anything is derived from it, so no offer, cancellation or follow-up read
 * comes from it.
 */
export const mergeBoxWithin = (
  wire: MergeBoxWire,
  capabilities: ProviderCapabilities,
): MergeBoxWire => {
  const repository = wire.repository;
  const pr = repository?.pullRequest;
  if (!repository || !pr) return wire;
  return {
    ...wire,
    repository: {
      ...repository,
      ...(!capabilities.autoMerge && { autoMergeAllowed: false }),
      ...(!capabilities.mergeQueue && { mergeQueue: null }),
      pullRequest: {
        ...pr,
        ...(!capabilities.mergeQueue && { mergeQueueEntry: null }),
        ...(!capabilities.nativeStacks && { stackEntry: null, stack: null }),
        ...(!capabilities.updateFromBase && { viewerCanUpdateBranch: false }),
        ...(!capabilities.autoMerge && { autoMergeRequest: null }),
      },
    },
  };
};

/**
 * Everything the merge box renders, from one GraphQL read plus the poller's
 * last checks/review observation. Pure: no `gh`, no clock, no env read except
 * the caller-supplied `mergeDisabled` (the route passes `PURR_NO_MERGE`'s value
 * in rather than reading it here, so a test can exercise both without mutating
 * `process.env`).
 */
export const deriveMergeBox = (
  wire: MergeBoxWire,
  checks: PrChecksPayload,
  options: { mergeDisabled: boolean },
): MergeBoxPayload => {
  const repository = wire.repository;
  const pr = repository?.pullRequest;
  if (!repository || !pr) throw new Error("merge box read returned no pull request");

  const state = asPrState(pr.state);
  const mergeStateStatus = asMergeStateStatus(pr.mergeStateStatus);
  const baseGate = mergeGateFor({ state, isDraft: pr.isDraft, mergeStateStatus });
  const stack = deriveMergeStack(
    { number: pr.number, id: pr.id, headRefOid: pr.headRefOid },
    { stackEntry: pr.stackEntry, stack: pr.stack },
  );
  // A blocked lower stack layer forces THIS PR's gate to `blocked` too — but
  // never over its own lifecycle (§5.4): a merged/closed/draft PR's gate stays
  // exactly what it was, same as `mergeGateFor` already decides.
  const lifecycleGate = baseGate === "merged" || baseGate === "closed" || baseGate === "draft";
  const stackBlocks = stack !== null && stack.blockedBy.length > 0 && !lifecycleGate;
  const gate: MergeGate = stackBlocks ? "blocked" : baseGate;
  const methods = allowedMethodsFor(repository);
  // A fork head is one whose repository node id differs from the base's. Both
  // sides null (a fixture, or a deleted fork) is NOT a fork — the safe read,
  // since the only consequence is offering a deletion GitHub itself will refuse.
  const fork =
    pr.headRepository !== null &&
    pr.baseRepository !== null &&
    pr.headRepository.id !== pr.baseRepository.id;
  const headRefDeleted = pr.headRef === null;
  // A null `defaultBranchRef` (an empty repo — no commits, so no default branch)
  // reads as "not the default branch", which is the safe direction: the only cost
  // is offering a deletion GitHub would refuse, versus offering to delete `main`.
  // Optional chaining, not `!== null`: a response that OMITS the field gives
  // `undefined`, which `!== null` waves through into a `.name` read that throws —
  // the same undefined-not-null boundary `orNull` exists for in github.ts. Caught
  // by the browser harness, whose fake had not been taught the new field.
  const defaultBranch =
    pr.headRef != null &&
    repository.defaultBranchRef != null &&
    pr.headRef.name === repository.defaultBranchRef.name;

  const autoMergeAllowed = repository.autoMergeAllowed ?? false;
  const writeAccess =
    repository.viewerPermission !== null && WRITE_PERMISSIONS.has(repository.viewerPermission);
  const canMerge = canMergeGate({ gate, state, isDraft: pr.isDraft });
  // GitHub's raw capabilities, for the offered-action rules (async-merge spec
  // §3.2). Each action applies its own conditions (no queue, no stack, not
  // mergeable, not already enabled); these say only what the viewer may do.
  const facts: MergeCapabilityFacts = {
    viewerCanMergeAsAdmin: pr.viewerCanMergeAsAdmin,
    viewerCanEnableAutoMerge: pr.viewerCanEnableAutoMerge ?? (autoMergeAllowed && writeAccess),
    viewerCanDisableAutoMerge: pr.viewerCanDisableAutoMerge ?? writeAccess,
    effectiveTarget: wire.effectiveTarget ?? pr.stack?.baseRefName ?? pr.baseRefName,
  };

  const box: Omit<MergeBoxPayload, "startActions" | "cancelActions"> = {
    headRefOid: pr.headRefOid,
    prState: state,
    isDraft: pr.isDraft,
    mergeStateStatus,
    mergeableState: asMergeableState(pr.mergeable),
    gate,
    canMerge,
    blocked: stackBlocks
      ? { kind: "stack_layer_blocked" }
      : gate === "blocked"
        ? blockedReasonFor({
            reviewDecision: pr.reviewDecision,
            checks,
            requiredApprovals:
              pr.baseRef?.branchProtectionRule?.requiredApprovingReviewCount ?? null,
          })
        : null,
    checkCounts: checkCountsFor(checks),
    methods,
    defaultMethod: defaultMethodFor(methods, asMergeMethod(repository.viewerDefaultMergeMethod)),
    defaults: {
      MERGE: { headline: pr.mergeHeadline ?? "", body: pr.mergeBody ?? "" },
      SQUASH: { headline: pr.squashHeadline ?? "", body: pr.squashBody ?? "" },
    },
    writeAccess,
    viewerCanMergeAsAdmin: pr.viewerCanMergeAsAdmin,
    updateBranchOffered: updateBranchOfferedFor({
      mergeDisabled: options.mergeDisabled,
      prState: state,
      viewerCanUpdateBranch: pr.viewerCanUpdateBranch,
      mergeableState: asMergeableState(pr.mergeable),
      mergeStateStatus,
      queued: pr.mergeQueueEntry !== null,
      stacked: stack !== null,
    }),
    stackRebase: stackRebaseOfferFor({
      mergeDisabled: options.mergeDisabled,
      writeAccess,
      prState: state,
      stack,
      unmergedLayers: unmergedStackLayers(wire),
      stackBehind: wire.stackBehind,
    }),
    baseRefName: pr.baseRefName,
    effectiveTarget: facts.effectiveTarget,
    headRefName: pr.headRef?.name ?? null,
    branchDeletion: {
      automatic: repository.deleteBranchOnMerge,
      // Unchecked-by-default opt-in, offered only when there is something purr
      // could actually delete: GitHub's own post-merge UI is a BUTTON, not an
      // automatic deletion, so opt-in is the faithful default (§1.7).
      //
      // `defaultBranch` is the fourth exclusion, and the one with real teeth: a PR
      // whose HEAD is the repo's default branch is unusual but real (a fork's
      // `main → upstream/main` sync, a release branch merged back), and deleting it
      // is destructive in a way no other head deletion is. GitHub refuses it too,
      // but this is not a refusal purr should need GitHub's help to make.
      // A stacked PR (§5.4) is the fifth exclusion: GitHub is rebasing the
      // layer above onto trunk at merge time, and `github/gh-stack` never
      // deletes branches either, so purr doesn't offer to.
      offered:
        !repository.deleteBranchOnMerge &&
        !headRefDeleted &&
        !fork &&
        !defaultBranch &&
        stack === null,
      headRefDeleted,
      fork,
      defaultBranch,
      ...(stack !== null && { reason: "stack" as const }),
    },
    autoMerge:
      pr.autoMergeRequest === null
        ? null
        : {
            enabledAt: pr.autoMergeRequest.enabledAt,
            mergeMethod: asMergeMethod(pr.autoMergeRequest.mergeMethod),
            login: pr.autoMergeRequest.enabledBy?.login ?? null,
          },
    autoMergeAllowed,
    queueTarget: repository.mergeQueue !== null,
    mergeDisabled: options.mergeDisabled,
    stack,
    inQueue:
      pr.mergeQueueEntry === null
        ? null
        : {
            position: pr.mergeQueueEntry.position ?? null,
            state: pr.mergeQueueEntry.state ?? null,
          },
  };
  return { ...box, ...offeredActions(box, facts) };
};

/**
 * What the viewer may do, from GitHub's own capability fields: server-internal,
 * never sent to the client (async-merge spec §3.2).
 */
export interface MergeCapabilityFacts {
  viewerCanMergeAsAdmin: boolean;
  viewerCanEnableAutoMerge: boolean;
  viewerCanDisableAutoMerge: boolean;
  effectiveTarget: string;
}

/**
 * The server-owned offers (async-merge spec §3.2). Cancellations are computed
 * first and depend on authorisation only; start actions also need an open,
 * non-draft, conflict-free PR and, for a stack, a complete picture. Each start
 * action carries the pin `mergeActionPin` derives, which the gate recomputes.
 */
/**
 * Whether the viewer can enable auto-merge (or merge-when-ready on a queue target):
 * the repo allows auto-merge, the PR does not already have auto-merge enabled,
 * and the viewer has permission to enable it.
 */
export const canEnableAutoMerge = (
  box: { autoMergeAllowed: boolean; autoMerge: unknown },
  facts: MergeCapabilityFacts,
): boolean => box.autoMergeAllowed && box.autoMerge === null && facts.viewerCanEnableAutoMerge;

export const offeredActions = (
  box: Omit<MergeBoxPayload, "startActions" | "cancelActions">,
  facts: MergeCapabilityFacts,
): { startActions: MergeStartOffer[]; cancelActions: MergeCancelAction[] } => {
  const cancelActions: MergeCancelAction[] = [];
  const authorised = !box.mergeDisabled && box.writeAccess;
  if (authorised && box.autoMerge !== null && facts.viewerCanDisableAutoMerge) {
    cancelActions.push("disable_auto_merge");
  }
  if (authorised && box.inQueue !== null) {
    cancelActions.push("dequeue");
  }

  const none = { startActions: [], cancelActions };
  if (!authorised || box.prState !== "OPEN" || box.isDraft || box.gate === "dirty") return none;
  const stack = box.stack;
  if (stack !== null && !stack.complete) return none;
  const queued = box.queueTarget;
  const actions: MergeStartAction[] = [];
  if (!queued && box.canMerge) actions.push("merge");
  if (!queued && stack === null && !box.canMerge && canEnableAutoMerge(box, facts)) {
    actions.push("enable_auto_merge");
  }
  const lowerUnmerged = stack === null ? 0 : stack.mergeSet.length - 1;
  const bypassGate = box.gate === "blocked" || box.gate === "behind" || (queued && box.canMerge);
  if (facts.viewerCanMergeAsAdmin && bypassGate && lowerUnmerged === 0)
    actions.push("bypass_merge");
  actions.push(...queueStartActions(box, facts));
  return {
    startActions: actions.map((action) => ({
      action,
      pin: mergeActionPin(pinInputFor(action, box, facts.effectiveTarget)),
    })),
    cancelActions,
  };
};

/**
 * The queue's start actions (async-merge spec §3.2, PR 2): on a queued target
 * and not already in the queue, a mergeable PR enqueues; a regular PR that is
 * blocked or behind arms merge-when-ready (never for a stack, which GitHub's
 * auto-merge does not support); a stack enqueues only with a complete picture
 * and every merge-set layer mergeable.
 */
const queueStartActions = (
  box: Omit<MergeBoxPayload, "startActions" | "cancelActions">,
  facts: MergeCapabilityFacts,
): MergeStartAction[] => {
  if (!box.queueTarget || box.inQueue !== null) return [];
  const stack = box.stack;
  if (stack === null) {
    if (box.canMerge) return ["enqueue"];
    if ((box.gate === "blocked" || box.gate === "behind") && canEnableAutoMerge(box, facts)) {
      return ["merge_when_ready"];
    }
    return [];
  }
  return stack.complete && stack.blockedBy.length === 0 && box.canMerge ? ["enqueue"] : [];
};

/** The head ref's node id, for the post-merge `deleteRef` — never sent by the client. */
export const headRefIdOf = (wire: MergeBoxWire): string | null =>
  wire.repository?.pullRequest?.headRef?.id ?? null;

/** The PR's node id from the box read — the merge mutation's subject. */
export const pullRequestIdOf = (wire: MergeBoxWire): string | null =>
  wire.repository?.pullRequest?.id ?? null;
