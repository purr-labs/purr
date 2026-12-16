// src/mergeService.ts — One owner for the merge path (R1).
// Encapsulates merge box read, merge start (direct/bypass/auto-merge),
// cancellations (delete-branch, disable-auto, dequeue), acknowledgement,
// and own-merge state queries.

import type {
  DeleteBranchResultPayload,
  DequeueResultPayload,
  DisableAutoMergeResultPayload,
  EnableAutoMergeRequestBody,
  EnableAutoMergeResultPayload,
  MergeBoxPayload,
  MergeErrorCode,
  MergeErrorPayload,
  MergeMethod,
  MergeOperationsPayload,
  MergeOperationView,
  MergeReadPayload,
  MergeRequestBody,
  MergeResultPayload,
  MergeStackInfo,
  MergeStartAction,
  PrChecksPayload,
  RebaseStackRequestBody,
  RebaseStackResultPayload,
  UpdateBranchMethod,
  UpdateBranchRequestBody,
  UpdateBranchResultPayload,
} from "@purr/api-types";
import type { ProviderCapabilities } from "@purr/api-types";

import type { GitHub } from "./github.ts";
import { wireMergeOp } from "./providers/github/wireKeys.ts";
import { AccountChangedError } from "./account/account.ts";
import {
  mergeFailureOf,
  MergeWriteRefusedError,
  type ChangeOperations,
  type MergeGateRead,
  type MergeRequest,
  type MergeSubmission,
} from "./providers/operations.ts";
import type { MergeHold } from "./appDispatch.ts";
import type { MergeOpReconciler } from "./mergeOpReconciler.ts";
import {
  failureCodeOf,
  isBlockingForAdmission,
  MergeOpStoreError,
  type MergeOpStore,
  type MergeStarter,
  type MergeOperationRead,
  type MergeOpSubmitted,
} from "./mergeOps.ts";
import type { OwnMergeState, Poller } from "./poller.ts";
import type { Session } from "./review.ts";
import { BadRequest } from "./scope.ts";
import type { PrRef, SessionManager } from "./sessions.ts";
import { legacyKey, legacyKeyAsGiven } from "./providers/github/prKeys.ts";
import { githubChangeOf, githubChangeOperations } from "./providers/github/operations.ts";

export class MergeDisabledError extends Error {
  constructor() {
    super("Merging from purr is disabled on this machine");
  }
}

export class MergeRefused extends Error {
  readonly code: MergeErrorCode;
  readonly gate: MergeErrorPayload["gate"] | undefined;
  /** The operation or fresh box a refusal carries (async-merge spec §3.3, §3.6). */
  readonly extra: Pick<MergeErrorPayload, "operation" | "box" | "rebased" | "failedAt">;
  /** 409 for a refusal; 503 when purr's own merge records are unreadable. */
  readonly status: number;

  constructor(
    code: MergeErrorCode,
    message: string,
    gate?: MergeErrorPayload["gate"],
    extra: Pick<MergeErrorPayload, "operation" | "box" | "rebased" | "failedAt"> = {},
    status = 409,
  ) {
    super(message);
    this.code = code;
    this.gate = gate;
    this.extra = extra;
    this.status = status;
  }
}

/** The provider's HTTP status for a refused merge, where it answered one; else a conflict. */
const httpStatusOf = (error: unknown): number =>
  error instanceof MergeWriteRefusedError ? (error.httpStatus ?? 409) : 409;

export const rethrowAsMergeRefusal = (error: unknown): never => {
  if (error instanceof AccountChangedError) throw error;
  const classified = mergeFailureOf(error);
  if (classified.code === "offline") throw error;
  throw new MergeRefused(classified.code, classified.message);
};

export const realDelay = (ms: number): Promise<void> =>
  new Promise<void>((resolve) => {
    setTimeout(resolve, ms).unref();
  });

/** A merge's submission as recorded at `detectedAt`; none (no answer at all) is indeterminate. */
export const submittedRecord = (
  submission: MergeSubmission | null,
  detectedAt: string,
): MergeOpSubmitted =>
  submission === null
    ? { outcome: "indeterminate", origin: "ours", detectedAt }
    : { ...submission, detectedAt };

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null;

const requireString = (value: unknown, field: string): string => {
  if (typeof value !== "string") throw new BadRequest(`${field} must be a string`);
  return value;
};

const optionalString = (value: unknown, field: string): string | undefined => {
  if (value === undefined) return undefined;
  return requireString(value, field);
};

const requireBoolean = (value: unknown, field: string): boolean => {
  if (typeof value !== "boolean") throw new BadRequest(`${field} must be a boolean`);
  return value;
};

const MAX_COMMIT_HEADLINE = 256;
const MAX_COMMIT_BODY = 64 * 1024;
const GIT_COMMIT_OID = /^[0-9a-f]{40}$/;

export const asMergeBody = (body: unknown): MergeRequestBody => {
  if (!isRecord(body)) throw new BadRequest("expected an object body");
  const action = body.action;
  if (action !== "merge" && action !== "bypass_merge" && action !== "enqueue") {
    throw new BadRequest("action must be merge, bypass_merge or enqueue");
  }
  const pin = requireString(body.pin, "pin");
  if (pin === "" || pin.length > 128) throw new BadRequest("pin must be 1–128 characters");
  const clientToken = requireString(body.clientToken, "clientToken");
  if (clientToken === "" || clientToken.length > 128) {
    throw new BadRequest("clientToken must be 1–128 characters");
  }
  if ((body.bypass === true) !== (action === "bypass_merge")) {
    throw new BadRequest("bypass: true is required for bypass_merge and only for it");
  }
  const method = body.method;
  if (method !== undefined && method !== "MERGE" && method !== "SQUASH" && method !== "REBASE") {
    throw new BadRequest("method must be MERGE, SQUASH or REBASE");
  }
  if (method === undefined && action !== "enqueue") throw new BadRequest("method is required");
  const expectedHeadOid = requireString(body.expectedHeadOid, "expectedHeadOid");
  if (!GIT_COMMIT_OID.test(expectedHeadOid)) {
    throw new BadRequest("expectedHeadOid must be a 40-character hex sha");
  }
  const deleteBranch = requireBoolean(body.deleteBranch, "deleteBranch");
  const commitHeadline = optionalString(body.commitHeadline, "commitHeadline");
  if (commitHeadline !== undefined) {
    if (/[\n\r\u2028\u2029]/.test(commitHeadline)) {
      throw new BadRequest("commitHeadline must be a single line");
    }
    if (method !== "REBASE" && action !== "enqueue" && commitHeadline.trim() === "") {
      throw new BadRequest("commitHeadline must not be empty");
    }
    if (commitHeadline.length > MAX_COMMIT_HEADLINE) {
      throw new BadRequest(`commitHeadline must be ${MAX_COMMIT_HEADLINE} characters or fewer`);
    }
  }
  const commitBody = optionalString(body.commitBody, "commitBody");
  if (commitBody !== undefined && commitBody.length > MAX_COMMIT_BODY) {
    throw new BadRequest(`commitBody must be ${MAX_COMMIT_BODY} characters or fewer`);
  }
  const withText = action !== "enqueue" && method !== "REBASE";
  return {
    action,
    pin,
    clientToken,
    ...(method !== undefined && { method }),
    expectedHeadOid,
    deleteBranch,
    ...(action === "bypass_merge" && { bypass: true as const }),
    ...(withText && commitHeadline !== undefined && { commitHeadline }),
    ...(withText && commitBody !== undefined && { commitBody }),
  };
};

export const asUpdateBranchBody = (body: unknown): UpdateBranchRequestBody => {
  if (!isRecord(body)) throw new BadRequest("expected an object body");
  const expectedHeadOid = requireString(body.expectedHeadOid, "expectedHeadOid");
  if (!GIT_COMMIT_OID.test(expectedHeadOid)) {
    throw new BadRequest("expectedHeadOid must be a 40-character hex sha");
  }
  const method = body.method;
  if (method !== "MERGE" && method !== "REBASE") {
    throw new BadRequest("method must be MERGE or REBASE");
  }
  return { expectedHeadOid, method };
};

export const asRebaseStackBody = (body: unknown): RebaseStackRequestBody => {
  if (!isRecord(body)) throw new BadRequest("expected an object body");
  const pin = requireString(body.pin, "pin");
  if (pin === "" || pin.length > 128) throw new BadRequest("pin must be 1–128 characters");
  return { pin };
};

export const asEnableAutoMergeBody = (body: unknown): EnableAutoMergeRequestBody => {
  if (!isRecord(body)) throw new BadRequest("expected an object body");
  const action = body.action;
  if (action !== "enable_auto_merge" && action !== "merge_when_ready") {
    throw new BadRequest("action must be enable_auto_merge or merge_when_ready");
  }
  const pin = requireString(body.pin, "pin");
  if (pin === "" || pin.length > 128) throw new BadRequest("pin must be 1–128 characters");
  const expectedHeadOid = requireString(body.expectedHeadOid, "expectedHeadOid");
  if (!GIT_COMMIT_OID.test(expectedHeadOid)) {
    throw new BadRequest("expectedHeadOid must be a 40-character hex sha");
  }
  const method = body.method;
  if (action === "merge_when_ready") {
    if (method !== undefined) {
      throw new BadRequest("merge_when_ready does not accept a method");
    }
    return { action: "merge_when_ready", pin, expectedHeadOid };
  }
  if (method !== "MERGE" && method !== "SQUASH" && method !== "REBASE") {
    throw new BadRequest("method must be MERGE, SQUASH or REBASE");
  }
  const commitHeadline = optionalString(body.commitHeadline, "commitHeadline");
  if (commitHeadline !== undefined) {
    if (/[\n\r\u2028\u2029]/.test(commitHeadline)) {
      throw new BadRequest("commitHeadline must be a single line");
    }
    if (method !== "REBASE" && commitHeadline.trim() === "") {
      throw new BadRequest("commitHeadline must not be empty");
    }
    if (commitHeadline.length > MAX_COMMIT_HEADLINE) {
      throw new BadRequest(`commitHeadline must be ${MAX_COMMIT_HEADLINE} characters or fewer`);
    }
  }
  const commitBody = optionalString(body.commitBody, "commitBody");
  if (commitBody !== undefined && commitBody.length > MAX_COMMIT_BODY) {
    throw new BadRequest(`commitBody must be ${MAX_COMMIT_BODY} characters or fewer`);
  }
  return {
    action: "enable_auto_merge",
    pin,
    expectedHeadOid,
    method,
    ...(commitHeadline !== undefined && { commitHeadline }),
    ...(commitBody !== undefined && { commitBody }),
  };
};

interface BranchDeletion {
  deleted: boolean;
  error?: string;
}

const deleteHeadRef = async (change: ChangeOperations, branch: string): Promise<BranchDeletion> => {
  try {
    await change.deleteBranch(branch);
    return { deleted: true };
  } catch (error) {
    return { deleted: false, error: mergeFailureOf(error).message };
  }
};

export const deleteMergedHeadRef = async (
  change: ChangeOperations,
  gate: MergeGate,
  input: { deleteBranch: boolean; expectedHeadOid: string },
): Promise<BranchDeletion> => {
  const branch = gate.read.headBranch;
  if (!input.deleteBranch || !gate.box.branchDeletion.offered || branch === null) {
    return { deleted: false };
  }
  let oid: string | null;
  try {
    oid = await change.branchHead(branch);
  } catch (error) {
    return { deleted: false, error: mergeFailureOf(error).message };
  }
  if (oid !== input.expectedHeadOid) {
    return { deleted: false, error: "the branch moved after the merge, so it was not deleted" };
  }
  return deleteHeadRef(change, branch);
};

/** A merge write's gate: the read its checks ran on, and the box derived from it. */
interface MergeGate {
  box: MergeBoxPayload;
  read: MergeGateRead;
}

const withStackTrunkLifecycle = (
  checksPayload: PrChecksPayload,
  stack: MergeStackInfo | null,
): PrChecksPayload =>
  stack === null || checksPayload.lifecycle.merged === null
    ? checksPayload
    : {
        ...checksPayload,
        lifecycle: {
          ...checksPayload.lifecycle,
          merged: { ...checksPayload.lifecycle.merged, into: stack.baseRefName },
        },
      };

/** How long a merge waits on its own follow-up status refresh. */
export const MERGE_ACK_TIMEOUT_MS = 10_000;

export interface CancelResultMap {
  "delete-branch": DeleteBranchResultPayload;
  "disable-auto": DisableAutoMergeResultPayload;
  dequeue: DequeueResultPayload;
}

export type CancelKind = keyof CancelResultMap;
export type CancelResultOf<K extends CancelKind> = CancelResultMap[K];

export interface MergeServiceTimeouts {
  putTimeoutMs?: number;
  submitDeadlineMs?: number;
  pollBudgetMs?: number;
  pollIntervalMs?: number;
  observeGetTimeoutMs?: number;
  stackEnrichTimeoutMs?: number;
}

export interface MergeServiceDeps {
  /** The served host, as `HostProfile.host`: what a merge operation's locator names it on. */
  host: string;
  poller: Poller;
  sessions: SessionManager;
  mergeOpStore: MergeOpStore;
  mergeOps: MergeOpReconciler;
  isOnline: () => boolean;
  requireOnline: () => void;
  withOwnMutation: <T>(ref: PrRef, mutate: () => Promise<T>) => Promise<T>;
  /** `ref`'s checks as `session`'s answers send them: the poller's observation with its offer. */
  checksOf: (session: Session, ref: PrRef) => PrChecksPayload;
  acknowledgeOwnUpdate: (ref: PrRef) => Promise<void>;
  /**
   * Waits for the new head to land after an update-branch mutation, bounded by timeout (design §3).
   * Returns the new oid or null if timed out (rebase-stack design §4).
   */
  acknowledgeHeadMove: (ref: PrRef, fromOid: string, deadline?: number) => Promise<string | null>;
  /**
   * Waits for a non-active stack layer's head to move after rebase (rebase-stack design §4),
   * read as the identity of `session`, the PR session the cascade's write was admitted for.
   */
  waitForRefMove: (
    session: Session,
    layer: { number: number; changeId: string | null },
    branch: string,
    fromOid: string,
    deadline: number,
  ) => Promise<string | null>;
  /**
   * `acknowledgeOwnUpdate`, but never longer than `mergeAckTimeoutMs`: a merge's
   * own refresh must not hold its request (or its record) behind a status read
   * that hangs — the poller catches up on its next tick (async-merge §3.6).
   */
  acknowledgeOwnUpdateBounded: (ref: PrRef) => Promise<void>;
  now: () => number;
  sleep: (ms: number) => Promise<void>;
  mergeDisabled: () => boolean;
  /** What the provider supports: the box is read as its column allows. */
  capabilities: ProviderCapabilities;
  mergesInFlight: Map<string, MergeHold>;
  timeouts?: MergeServiceTimeouts;
}

/** Who a merge read reads as (`MergeService.read`). */
export interface MergeReadAs {
  reads: GitHub;
  stillServes: () => boolean;
}

export interface MergeService {
  /**
   * `reads` is the client of the identity the request resolved, used for the whole read, as
   * every write entry uses the client it was admitted with. `stillServes` answers whether that
   * identity still serves the PR: once it does not, the read is refused rather than answered
   * with what one identity may do under another's name.
   */
  read: (ref: PrRef, as: MergeReadAs) => Promise<MergeReadPayload>;
  operations: (ref: PrRef) => Promise<MergeOperationsPayload>;
  startMerge: (
    session: Session,
    ref: PrRef,
    body: unknown,
    options: { gh: GitHub },
  ) => Promise<MergeResultPayload>;
  startAutoMerge: (
    session: Session,
    ref: PrRef,
    body: unknown,
    options: { gh: GitHub },
  ) => Promise<EnableAutoMergeResultPayload>;
  cancel: <K extends CancelKind>(
    session: Session,
    ref: PrRef,
    kind: K,
    options: { gh: GitHub },
  ) => Promise<CancelResultOf<K>>;
  ack: (ref: PrRef, body: unknown) => Promise<void>;
  updateBranch: (
    session: Session,
    ref: PrRef,
    body: unknown,
    options: { gh: GitHub },
  ) => Promise<UpdateBranchResultPayload>;
  rebaseStack: (
    session: Session,
    ref: PrRef,
    body: unknown,
    options: { gh: GitHub },
  ) => Promise<RebaseStackResultPayload>;
  ownMergeState: (ref: PrRef) => Promise<OwnMergeState | null>;
}

export interface CancelContext {
  session: Session;
  ref: PrRef;
  box: MergeBoxPayload;
  read: MergeGateRead;
  gate: MergeErrorPayload["gate"];
}

export type CancelResult =
  | DeleteBranchResultPayload
  | DisableAutoMergeResultPayload
  | DequeueResultPayload;

export interface CancelHandler<T extends CancelResult = CancelResult> {
  refuse: (ctx: CancelContext) => MergeRefused | null;
  done: (ctx: CancelContext, deps: MergeServiceDeps) => T | null;
  /** `change`: the change's operations through the client the cancel was admitted with. */
  act: (ctx: CancelContext, deps: MergeServiceDeps, change: ChangeOperations) => Promise<T>;
}

export const CANCELS: { [K in CancelKind]: CancelHandler<CancelResultOf<K>> } = {
  "delete-branch": {
    refuse: (ctx) => {
      if (ctx.box.prState !== "MERGED") {
        return new MergeRefused("not_mergeable", "this pull request has not been merged", ctx.gate);
      }
      if (ctx.read.headBranch !== null && !ctx.box.branchDeletion.offered) {
        return new MergeRefused(
          "forbidden",
          ctx.box.branchDeletion.fork
            ? "the head branch lives in a fork — delete it from there"
            : ctx.box.branchDeletion.defaultBranch
              ? "the head branch is this repository's default branch"
              : ctx.box.branchDeletion.reason === "stack"
                ? "branch deletion is not offered for a stack merge; GitHub rebases the layer above onto trunk first"
                : "this repository deletes the head branch itself",
          ctx.gate,
        );
      }
      return null;
    },
    done: (ctx, deps) => {
      if (ctx.read.headBranch === null) {
        return { checks: deps.checksOf(ctx.session, ctx.ref), branchDeleted: true };
      }
      return null;
    },
    act: async (ctx, deps, change) => {
      const outcome = await deleteHeadRef(change, ctx.read.headBranch!);
      return {
        checks: deps.checksOf(ctx.session, ctx.ref),
        branchDeleted: outcome.deleted,
        ...(outcome.error !== undefined && { branchDeleteError: outcome.error }),
      };
    },
  },
  "disable-auto": {
    refuse: (ctx) => {
      if (!ctx.box.writeAccess) {
        return new MergeRefused(
          "forbidden",
          "you do not have permission to disable auto-merge",
          ctx.gate,
          {},
          403,
        );
      }
      if (
        ctx.box.autoMerge !== null &&
        ctx.box.prState === "OPEN" &&
        !ctx.box.cancelActions.includes("disable_auto_merge")
      ) {
        return new MergeRefused(
          "forbidden",
          "you do not have permission to disable auto-merge",
          ctx.gate,
        );
      }
      return null;
    },
    done: (ctx) => {
      if (ctx.box.autoMerge === null || ctx.box.prState !== "OPEN") {
        return { disabled: true };
      }
      return null;
    },
    act: async (_ctx, _deps, change) => {
      await change.disableAutoMerge().catch(rethrowAsMergeRefusal);
      return { disabled: true };
    },
  },
  dequeue: {
    refuse: (ctx) => {
      if (!ctx.box.writeAccess) {
        return new MergeRefused(
          "forbidden",
          "you do not have permission to remove this pull request from the merge queue",
          ctx.gate,
          {},
          403,
        );
      }
      return null;
    },
    done: (ctx) => {
      if (ctx.box.inQueue === null || ctx.box.prState !== "OPEN") {
        return { dequeued: true };
      }
      return null;
    },
    act: async (_ctx, _deps, change) => {
      await change.dequeue().catch(rethrowAsMergeRefusal);
      return { dequeued: true };
    },
  },
};

/** A served PR's operation that no locator names: a request can only name a PR by its locator. */
const unreachableUnlocated = (prKey: string): never => {
  throw new Error(`no locator names the merge operation's PR ${prKey}`);
};

/** The identity a merge posts as: the account of the client it is submitted through. */
const startedByOf = (gh: GitHub): { startedBy?: MergeStarter } => {
  const state = gh.account.state();
  const userId = state.kind === "signed-in" ? state.principal.userId : gh.account.storedUserId();
  return userId === null ? {} : { startedBy: { host: gh.account.host().host, userId } };
};

export const createMergeService = (deps: MergeServiceDeps): MergeService => {
  const mergesInFlight = deps.mergesInFlight;
  /** The operations on change `number` of `repo` (bound to `id`, when known) through `gh`. */
  const changeOn = (gh: GitHub, repo: string, number: number, id?: string): ChangeOperations =>
    githubChangeOperations(
      gh,
      { repo, number, ...(id === undefined ? {} : { id }) },
      deps.capabilities,
    );
  /** The operations on `session`'s change through `gh`. */
  const sessionChange = (gh: GitHub, session: Session): ChangeOperations =>
    githubChangeOperations(gh, githubChangeOf(session), deps.capabilities);

  const putTimeoutMs = deps.timeouts?.putTimeoutMs ?? 30_000;
  const submitDeadlineMs = deps.timeouts?.submitDeadlineMs ?? putTimeoutMs + 120_000;
  const pollBudgetMs = deps.timeouts?.pollBudgetMs ?? 90_000;
  const pollIntervalMs = deps.timeouts?.pollIntervalMs ?? 1000;
  const observeGetTimeoutMs = deps.timeouts?.observeGetTimeoutMs ?? 10_000;
  const stackEnrichTimeoutMs = deps.timeouts?.stackEnrichTimeoutMs ?? 5000;

  /** `view` as an answer carries it (`wireMergeOp`); left out for a PR no locator names. */
  const wired = (view: MergeOperationRead): MergeOperationView | undefined =>
    wireMergeOp(deps.host, view);
  const wiredAll = (views: readonly MergeOperationRead[]): MergeOperationView[] =>
    views.flatMap((view) => {
      const one = wired(view);
      return one === undefined ? [] : [one];
    });

  const operationsOf = async (opsKey: string): Promise<MergeOperationRead[]> => {
    try {
      return await deps.mergeOps.viewsFor(opsKey);
    } catch (error) {
      if (!(error instanceof MergeOpStoreError)) throw error;
      throw new MergeRefused(
        "merge_records_unreadable",
        "purr's merge records for this pull request could not be read",
        undefined,
        {},
        503,
      );
    }
  };

  const admitStart = async (opsKey: string): Promise<void> => {
    for (const view of await operationsOf(opsKey)) {
      const blocking = isBlockingForAdmission(view);
      if (blocking === "in_flight") {
        throw new MergeRefused(
          "in_flight",
          "a merge of this pull request is already running",
          undefined,
          { operation: wired(view) },
        );
      }
      if (blocking === "outcome_unknown") {
        throw new MergeRefused(
          "outcome_unknown",
          "an earlier merge's outcome is unknown — check it on GitHub, then dismiss it",
          undefined,
          { operation: wired(view) },
        );
      }
    }
  };

  const readGate = async (
    ref: PrRef,
    change: ChangeOperations,
    base: string,
  ): Promise<MergeGateRead> => {
    const read = await change.mergeGate(base);
    if (read.queue !== null)
      deps.poller.recordQueueTarget(ref, read.queue.branch, read.queue.exists);
    return read;
  };

  const readStartGate = async (
    session: Session,
    ref: PrRef,
    input: { action: MergeStartAction; pin: string; expectedHeadOid: string; method?: MergeMethod },
    change: ChangeOperations,
  ): Promise<MergeGate> => {
    const read = await readGate(ref, change, session.pr.baseBranch);
    const box = read.boxFor(deps.poller.checks(ref), { mergeDisabled: false });
    const gate = { status: box.mergeStateStatus, isDraft: box.isDraft, state: box.prState };
    if (box.prState !== "OPEN" || box.isDraft || box.gate === "dirty") {
      throw new MergeRefused(
        "not_mergeable",
        `this pull request is not in a mergeable state (${box.gate})`,
        gate,
      );
    }
    if (box.headRefOid !== input.expectedHeadOid) {
      throw new MergeRefused(
        "head_moved",
        "new commits landed on this pull request — review them, then merge",
        gate,
      );
    }
    const offer = box.startActions.find((candidate) => candidate.action === input.action);
    if (offer === undefined) {
      throw new MergeRefused(
        "action_not_offered",
        `this pull request cannot be merged that way right now (${box.gate})`,
        gate,
      );
    }
    if (offer.pin !== input.pin) {
      throw new MergeRefused(
        "confirm_changed",
        "the merge target changed — review the box, then merge",
        gate,
        { box },
      );
    }
    if (input.method !== undefined && !box.methods.includes(input.method)) {
      throw new MergeRefused(
        "method_not_allowed",
        `${input.method.toLowerCase()} merges are not allowed on this repository`,
        gate,
      );
    }
    return { box, read };
  };

  const operationView = async (opsKey: string, opId: string): Promise<MergeOperationRead> => {
    const view = (await deps.mergeOps.viewsFor(opsKey)).find(
      (candidate) => candidate.opId === opId,
    );
    if (view === undefined) throw new Error(`merge operation ${opId} disappeared`);
    return view;
  };

  const submitMerge = async (
    session: Session,
    ref: PrRef,
    gate: MergeGate,
    input: MergeRequestBody,
    gh: GitHub,
    change: ChangeOperations,
  ): Promise<MergeResultPayload> => {
    const opsKey = legacyKeyAsGiven(ref);
    const opId = deps.mergeOpStore.newOpId();
    const startedAt = deps.now();
    const stacked = gate.box.stack !== null;
    const pullRequestId = gate.read.changeId ?? session.pr.id;
    const queued = input.action === "enqueue";
    const bypass = input.action === "bypass_merge";
    const text = {
      ...(input.commitHeadline !== undefined && { commitTitle: input.commitHeadline }),
      ...(input.commitBody !== undefined && { commitMessage: input.commitBody }),
    };
    await deps.mergeOpStore.writeClaim(opsKey, opId, {
      pid: process.pid,
      startedAt: new Date(startedAt).toISOString(),
      submitDeadline: new Date(startedAt + submitDeadlineMs).toISOString(),
      clientToken: input.clientToken,
      pin: input.pin,
      target: gate.read.target ?? gate.box.baseRefName,
      stacked,
      mergeSet: gate.box.stack?.mergeSet ?? [
        { number: ref.number, nodeId: pullRequestId, headOid: input.expectedHeadOid },
      ],
      requested: {
        action: input.action,
        ...(input.method !== undefined && { method: input.method }),
        sha: input.expectedHeadOid,
        bypass,
        ...text,
        deleteBranch: input.deleteBranch,
      },
      ...startedByOf(gh),
      ...(session.pr.url ? { prUrl: session.pr.url } : {}),
    });
    await deps.mergeOps.publishChanged(opsKey);

    const request: MergeRequest =
      queued || input.method === undefined
        ? { action: "merge_queue", sha: input.expectedHeadOid }
        : {
            action: "direct_merge",
            method: input.method,
            sha: input.expectedHeadOid,
            bypass,
            ...text,
          };
    let submission: MergeSubmission | null = null;
    let recorded = false;
    const record = async (override?: MergeOpSubmitted): Promise<void> => {
      if (recorded) return;
      recorded = true;
      await deps.mergeOpStore.writeSubmitted(
        opsKey,
        opId,
        override ?? submittedRecord(submission, new Date(deps.now()).toISOString()),
      );
    };
    const recordRejectedAccountChanged = async (err: AccountChangedError): Promise<never> => {
      await record({
        outcome: "rejected",
        httpStatus: 409,
        details: { message: "account changed", code: "account-changed" },
        origin: "ours",
        detectedAt: new Date(deps.now()).toISOString(),
      });
      await deps.mergeOps.publishChanged(opsKey);
      throw err;
    };

    try {
      await change.relocate();
    } catch (err) {
      if (err instanceof AccountChangedError) {
        return await recordRejectedAccountChanged(err);
      }
      const classified = mergeFailureOf(err);
      await record({
        outcome: "rejected",
        httpStatus: httpStatusOf(err),
        details: { message: classified.message, code: classified.code },
        origin: "ours",
        detectedAt: new Date(deps.now()).toISOString(),
      });
      await deps.mergeOps.publishChanged(opsKey);
      throw err;
    }

    try {
      await deps.withOwnMutation(ref, async () => {
        try {
          submission = await change.merge(request, { timeoutMs: putTimeoutMs });
        } catch (err) {
          if (err instanceof AccountChangedError) throw err;
          const classified = mergeFailureOf(err);
          await record({
            outcome: "rejected",
            httpStatus: httpStatusOf(err),
            details: { message: classified.message, code: classified.code },
            origin: "ours",
            detectedAt: new Date(deps.now()).toISOString(),
          });
          await deps.mergeOps.publishChanged(opsKey);
          throw err;
        }
        await record();
        await deps.acknowledgeOwnUpdateBounded(ref);
      });
    } catch (err) {
      if (err instanceof AccountChangedError) {
        return await recordRejectedAccountChanged(err);
      }
      throw err;
    } finally {
      await record();
    }
    await deps.mergeOps.publishChanged(opsKey);

    const deadline = startedAt + pollBudgetMs;
    let view = await operationView(opsKey, opId);
    while (view.state === "pending") {
      let remaining = deadline - deps.now();
      if (remaining <= 0) break;
      // oxlint-disable-next-line no-await-in-loop -- sequential polling of ONE operation
      await deps.sleep(Math.min(pollIntervalMs, remaining));
      remaining = deadline - deps.now();
      if (remaining <= 0) break;
      // oxlint-disable-next-line no-await-in-loop -- sequential polling of ONE operation
      await Promise.race([
        deps.mergeOps.observe(opsKey, opId, Math.min(observeGetTimeoutMs, remaining)),
        realDelay(remaining),
      ]);
      // oxlint-disable-next-line no-await-in-loop -- sequential polling of ONE operation
      view = await operationView(opsKey, opId);
    }
    const definitive =
      view.state === "merged" || view.state === "enqueued" || view.state === "failed";
    const remaining = deadline - deps.now();
    if (stacked && definitive && remaining > 0) {
      const bound = Math.min(stackEnrichTimeoutMs, remaining);
      await Promise.race([deps.mergeOps.enrich(opsKey, opId, bound), realDelay(bound)]);
      await deps.mergeOps.publishChanged(opsKey);
      view = await operationView(opsKey, opId);
    }
    if (view.state === "failed") {
      const files = (await deps.mergeOpStore.list(opsKey)).find((op) => op.opId === opId);
      throw new MergeRefused(
        (files && failureCodeOf(files)) ?? "unknown",
        view.result?.message ?? "the merge failed",
        undefined,
        { operation: wired(view) },
      );
    }

    let deletion: BranchDeletion = { deleted: false };
    if (view.state === "merged" || view.state === "enqueued") {
      deletion = await deps.withOwnMutation(ref, async () => {
        const outcome =
          view.state === "merged" && view.origin === "ours" && !stacked
            ? await deleteMergedHeadRef(change, gate, input)
            : { deleted: false };
        await deps.acknowledgeOwnUpdateBounded(ref);
        return outcome;
      });
    }
    return {
      checks: withStackTrunkLifecycle(deps.checksOf(session, ref), gate.box.stack),
      // The request named this PR by its locator, so its operation has one.
      operation: wired(view) ?? unreachableUnlocated(view.prKey),
      branchDeleted: deletion.deleted,
      ...(deletion.error !== undefined && { branchDeleteError: deletion.error }),
    };
  };

  /**
   * One write to a PR's branch at a time — a merge, an auto-merge, an
   * update-branch, or a rebase-stack: holds the PRs' `mergesInFlight` keys for
   * `run`'s whole span and admits each past persisted merge operations first.
   */
  const withMergeLock = async <T>(
    refs: PrRef | readonly PrRef[],
    writer: GitHub,
    inFlightMessage: string,
    run: () => Promise<T>,
  ): Promise<T> => {
    const refList = Array.isArray(refs) ? refs : [refs];
    const keys = [...new Set(refList.map(legacyKey))];
    for (const key of keys) {
      if (mergesInFlight.has(key)) throw new MergeRefused("in_flight", inFlightMessage);
    }
    // This run's hold: an account change of its writer may free the keys and let a later
    // run take them, which this run's end must then leave alone.
    const hold: MergeHold = { writer: writer.account };
    for (const key of keys) {
      mergesInFlight.set(key, hold);
    }
    try {
      for (const r of refList) {
        await admitStart(legacyKeyAsGiven(r));
      }
      return await run();
    } finally {
      for (const key of keys) {
        if (mergesInFlight.get(key) === hold) mergesInFlight.delete(key);
      }
    }
  };

  const runStart = async <T, B extends MergeRequestBody | EnableAutoMergeRequestBody>(
    session: Session,
    ref: PrRef,
    input: B,
    mutate: (gate: MergeGate, input: B) => Promise<T>,
    gh: GitHub,
  ): Promise<T> => {
    if (deps.mergeDisabled()) throw new MergeDisabledError();
    deps.requireOnline();
    return await withMergeLock(
      ref,
      gh,
      "a merge of this pull request is already running",
      async () => {
        const gate = await readStartGate(session, ref, input, sessionChange(gh, session));
        return await mutate(gate, input);
      },
    );
  };

  /** One branch update of one PR, then the wait for its new head. */
  const updateLayer = async (input: {
    /** The layer's operations, through the client the write was admitted with. */
    change: ChangeOperations;
    /** The PR whose box this is: its head is acknowledged into the poller. */
    ref: PrRef;
    /** `ref`'s session, which the write was admitted for: other layers' waits read as it. */
    session: Session;
    /** `headBranch` is only read for layers other than `ref`, whose wait watches the branch tip. */
    layer: {
      number: number;
      changeId: string | null;
      headRefOid: string;
      headBranch: string | null;
    };
    /** Brings the layer up to date by `method`, or rebases it as a layer of its stack. */
    update: { method: UpdateBranchMethod } | "stack";
    deadline: number;
  }): Promise<
    { outcome: "landed"; headRefOid: string } | { outcome: "pending" } | { outcome: "up_to_date" }
  > => {
    try {
      if (input.update === "stack") {
        await input.change.rebaseStackLayer({ expectedHeadOid: input.layer.headRefOid });
      } else {
        await input.change.updateBranch({
          expectedHeadOid: input.layer.headRefOid,
          method: input.update.method,
        });
      }
    } catch (error) {
      if (error instanceof AccountChangedError) throw error;
      const classified = mergeFailureOf(error);
      if (classified.code === "already_up_to_date") {
        return { outcome: "up_to_date" };
      }
      if (classified.code === "offline") throw error;
      throw new MergeRefused(classified.code, classified.message);
    }

    const newOid =
      input.layer.number === input.ref.number
        ? await deps.acknowledgeHeadMove(input.ref, input.layer.headRefOid, input.deadline)
        : await deps.waitForRefMove(
            input.session,
            { number: input.layer.number, changeId: input.layer.changeId },
            input.layer.headBranch!,
            input.layer.headRefOid,
            input.deadline,
          );

    if (newOid !== null) {
      return { outcome: "landed", headRefOid: newOid };
    }
    return { outcome: "pending" };
  };

  return {
    read: async (ref: PrRef, { reads, stillServes }: MergeReadAs): Promise<MergeReadPayload> => {
      const opsKey = legacyKeyAsGiven(ref);
      const operations = await operationsOf(opsKey);
      const session = deps.sessions.peek(ref);
      const baseGuess = session?.pr.baseBranch ?? "main";
      let box: MergeBoxPayload | null = null;
      let boxError: MergeErrorPayload | null = null;
      if (!deps.isOnline()) {
        return {
          box,
          boxError: { error: "You're offline", code: "offline" },
          operations: wiredAll(operations),
        };
      }
      if (!stillServes()) throw new AccountChangedError("binding moved");
      try {
        const read = await readGate(
          ref,
          changeOn(reads, `${ref.owner}/${ref.repo}`, ref.number, session?.pr.id),
          baseGuess,
        );
        await read.readStackBehind({ mergeDisabled: deps.mergeDisabled() });
        const checks = deps.poller.checks(ref);
        box = read.boxFor(checks, {
          mergeDisabled: deps.mergeDisabled(),
        });
        const observedPrState = checks.prState;
        if (
          observedPrState !== undefined &&
          observedPrState !== "OPEN" &&
          observedPrState !== box.prState
        ) {
          box = {
            ...box,
            prState: observedPrState,
            gate: observedPrState === "MERGED" ? "merged" : "closed",
            canMerge: false,
            startActions: [],
            cancelActions: [],
            updateBranchOffered: false,
            stackRebase: null,
          };
        }
      } catch (error) {
        const classified = mergeFailureOf(error);
        boxError = { error: classified.message, code: classified.code };
      }
      if (!stillServes()) throw new AccountChangedError("binding moved");
      if (box !== null && operations.some((view) => isBlockingForAdmission(view) !== null)) {
        box = { ...box, startActions: [], updateBranchOffered: false, stackRebase: null };
      }
      return { box, boxError, operations: wiredAll(operations) };
    },

    operations: async (ref: PrRef): Promise<MergeOperationsPayload> => {
      const opsKey = legacyKeyAsGiven(ref);
      return { operations: wiredAll(await operationsOf(opsKey)) };
    },

    startMerge: async (
      session: Session,
      ref: PrRef,
      body: unknown,
      options: { gh: GitHub },
    ): Promise<MergeResultPayload> => {
      const input = asMergeBody(body);
      const { gh } = options;
      return await runStart(
        session,
        ref,
        input,
        (gate, valid) => submitMerge(session, ref, gate, valid, gh, sessionChange(gh, session)),
        gh,
      );
    },

    startAutoMerge: async (
      session: Session,
      ref: PrRef,
      body: unknown,
      options: { gh: GitHub },
    ): Promise<EnableAutoMergeResultPayload> => {
      const { gh } = options;
      const input = asEnableAutoMergeBody(body);
      return await runStart(
        session,
        ref,
        input,
        async (_gate, valid) => {
          const autoMerge = await deps.withOwnMutation(ref, async () => {
            const result = await sessionChange(gh, session)
              .enableAutoMerge({
                expectedHeadOid: valid.expectedHeadOid,
                ...(valid.action === "enable_auto_merge" && {
                  mergeMethod: valid.method,
                  ...(valid.commitHeadline !== undefined && {
                    commitHeadline: valid.commitHeadline,
                  }),
                  ...(valid.commitBody !== undefined && { commitBody: valid.commitBody }),
                }),
              })
              .catch(rethrowAsMergeRefusal);
            await deps.acknowledgeOwnUpdate(ref);
            return result;
          });
          return { autoMerge };
        },
        gh,
      );
    },

    cancel: async <K extends CancelKind>(
      session: Session,
      ref: PrRef,
      kind: K,
      options: { gh: GitHub },
    ): Promise<CancelResultOf<K>> => {
      if (deps.mergeDisabled()) throw new MergeDisabledError();
      deps.requireOnline();

      const change = sessionChange(options.gh, session);

      const read = await readGate(ref, change, session.pr.baseBranch);
      const box = read.boxFor(deps.poller.checks(ref), { mergeDisabled: false });
      const gate = { status: box.mergeStateStatus, isDraft: box.isDraft, state: box.prState };
      const handler = CANCELS[kind];
      const ctx: CancelContext = { session, ref, box, read, gate };

      const refusal = handler.refuse(ctx);
      if (refusal !== null) throw refusal;

      const done = handler.done(ctx, deps);
      if (done !== null) return done;

      return await deps.withOwnMutation(ref, async () => {
        const result = await handler.act(ctx, deps, change);
        await deps.acknowledgeOwnUpdate(ref);
        return result;
      });
    },

    updateBranch: async (
      session: Session,
      ref: PrRef,
      body: unknown,
      options: { gh: GitHub },
    ): Promise<UpdateBranchResultPayload> => {
      const input = asUpdateBranchBody(body);
      if (deps.mergeDisabled()) throw new MergeDisabledError();
      deps.requireOnline();

      return await withMergeLock(
        ref,
        options.gh,
        "an update or merge of this pull request is already running",
        async () => {
          const change = sessionChange(options.gh, session);
          const read = await readGate(ref, change, session.pr.baseBranch);
          const box = read.boxFor(deps.poller.checks(ref), {
            mergeDisabled: false,
          });
          const gate = { status: box.mergeStateStatus, isDraft: box.isDraft, state: box.prState };

          if (!box.updateBranchOffered) {
            throw new MergeRefused(
              "action_not_offered",
              "this branch can't be updated right now",
              gate,
            );
          }

          if (box.headRefOid !== input.expectedHeadOid) {
            throw new MergeRefused(
              "head_moved",
              "new commits landed on this pull request — review them, then update",
              gate,
            );
          }

          const result = await deps.withOwnMutation(ref, async () => {
            return await updateLayer({
              change,
              ref,
              session,
              layer: {
                number: ref.number,
                changeId: read.changeId,
                headRefOid: input.expectedHeadOid,
                headBranch: read.headBranch,
              },
              update: { method: input.method },
              deadline: deps.now() + MERGE_ACK_TIMEOUT_MS,
            });
          });

          if (result.outcome === "up_to_date") {
            throw new MergeRefused("already_up_to_date", "this branch is already up to date", gate);
          }

          return { landed: result.outcome === "landed" };
        },
      );
    },

    rebaseStack: async (
      session: Session,
      ref: PrRef,
      body: unknown,
      options: { gh: GitHub },
    ): Promise<RebaseStackResultPayload> => {
      const input = asRebaseStackBody(body);
      if (deps.mergeDisabled()) throw new MergeDisabledError();
      deps.requireOnline();

      const { gh } = options;
      const read = await readGate(ref, sessionChange(gh, session), session.pr.baseBranch);
      await read.readStackBehind({ mergeDisabled: false });

      const unmerged = read.stackLayers;
      const lockRefs =
        unmerged.length > 0
          ? unmerged.map((l) => ({
              owner: ref.owner,
              repo: ref.repo,
              number: l.number,
            }))
          : [ref];

      return await withMergeLock(
        lockRefs,
        gh,
        "a rebase or merge of this pull request is already running",
        async () => {
          const box = read.boxFor(deps.poller.checks(ref), {
            mergeDisabled: false,
          });
          const gate = { status: box.mergeStateStatus, isDraft: box.isDraft, state: box.prState };

          if (box.stackRebase === null) {
            throw new MergeRefused(
              "action_not_offered",
              "this stack can't be rebased right now",
              gate,
            );
          }

          if (box.stackRebase.pin !== input.pin) {
            throw new MergeRefused(
              "confirm_changed",
              "the stack changed — review it, then rebase",
              gate,
              { box },
            );
          }

          const lowestBehind = box.stackRebase.behind[0]!;
          const startIndex = unmerged.findIndex((l) => l.number === lowestBehind.number);
          const cascadeLayers = startIndex >= 0 ? unmerged.slice(startIndex) : unmerged;

          const rebased: number[] = [];
          const cascadeCapMs = 60_000;
          const cascadeDeadline = deps.now() + cascadeCapMs;

          await deps.withOwnMutation(ref, async () => {
            // Every wait below is capped by `cascadeDeadline`; a wait that runs
            // out stops the cascade at the layer it was waiting on.
            for (const layer of cascadeLayers) {
              const layerNumber = layer.number;
              let layerResult: Awaited<ReturnType<typeof updateLayer>>;
              try {
                layerResult = await updateLayer({
                  change: changeOn(gh, session.repo, layerNumber, layer.changeId),
                  ref,
                  session,
                  layer: {
                    number: layerNumber,
                    changeId: layer.changeId,
                    headRefOid: layer.headOid,
                    headBranch: layer.headBranch,
                  },
                  update: "stack",
                  deadline: cascadeDeadline,
                });
              } catch (error) {
                if (error instanceof MergeRefused) {
                  throw new MergeRefused(
                    error.code,
                    error.message,
                    error.gate,
                    { ...error.extra, rebased, failedAt: layerNumber },
                    error.status,
                  );
                }
                throw error;
              }

              if (layerResult.outcome === "up_to_date") {
                continue;
              }
              if (layerResult.outcome === "pending") {
                throw new MergeRefused(
                  "outcome_unknown",
                  `GitHub hasn't finished rebasing #${layerNumber} — check the stack on GitHub`,
                  undefined,
                  { rebased, failedAt: layerNumber },
                );
              }

              rebased.push(layerNumber);
            }
          });

          return { rebased };
        },
      );
    },

    ack: async (ref: PrRef, body: unknown): Promise<void> => {
      if (!isRecord(body)) throw new BadRequest("expected an object body");
      const opId = requireString(body.opId, "opId");
      const revision = requireString(body.revision, "revision");
      if (opId.length > 64 || revision.length > 64) {
        throw new BadRequest("opId and revision are short ids");
      }
      const opsKey = legacyKeyAsGiven(ref);
      const view = (await operationsOf(opsKey)).find((candidate) => candidate.opId === opId);
      const settled =
        view !== undefined &&
        (view.state === "merged" ||
          view.state === "enqueued" ||
          view.state === "failed" ||
          view.state === "outcome_unknown");
      if (!settled || view.revision !== revision) return;
      await deps.mergeOpStore.ack(opsKey, opId);
      await deps.mergeOps.publishChanged(opsKey);
    },

    ownMergeState: async (ref: PrRef): Promise<OwnMergeState | null> => {
      const views = await deps.mergeOps.viewsFor(legacyKeyAsGiven(ref)).catch(() => []);
      const active = views.find(
        (view) =>
          view.origin === "ours" && (view.state === "submitting" || view.state === "pending"),
      );
      if (active !== undefined) return { opId: active.opId, settled: false };
      const done = views.find((view) => view.origin === "ours" && view.state === "merged");
      return done === undefined
        ? null
        : { opId: done.opId, settled: true, mergeCommitOid: done.result?.mergeCommitOid ?? null };
    },
  };
};
