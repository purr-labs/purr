// The operation ids a change's writes are sent under (`?op=<id>&epoch=<n>`): registered before a
// write runs, settled on its outcome, and looked up once its answer was lost, whoever hosts the
// change. A record is kept by the change's key, which carries its host, so one set serves every
// host and the local changes alike.

import type { ServerResponse } from "node:http";
import type { OperationStatus, WriteReceipt, WriteRefusalCode } from "@purr/api-types";
import type { DisposerScope } from "./cache.ts";
import {
  createMutationAttempt,
  runWithMutationAttempt,
  type MutationAttempt,
} from "./githubTransport.ts";
import { sendJson } from "./http.ts";
import type { Ledger } from "./ledger.ts";
import {
  createReleasedOperations,
  runAsOperation,
  type OperationOutcome,
  type OperationRegistry,
} from "./operations.ts";
import * as outbox from "./outbox.ts";
import type { PrOwners } from "./prOwners.ts";
import type { ChangeKey } from "./providers/dispatch.ts";
import { unresolvedInLocalState } from "./providers/local/state.ts";
import { CommentMisplacedError } from "./providers/operations.ts";
import { responseError } from "./responseErrors.ts";
import { CommittedError } from "./reviewWrites.ts";

export class OutcomeUnknownError extends Error {
  readonly code = "outcome-unknown" satisfies WriteRefusalCode;
  override readonly cause: unknown;
  constructor(cause?: unknown) {
    // A misplaced comment purr could not take back says where it stands and what to do.
    super(
      cause instanceof CommentMisplacedError
        ? cause.message
        : "Couldn't confirm whether GitHub received this change",
      { cause },
    );
    this.name = "OutcomeUnknownError";
    this.cause = cause;
  }
}

/** A review write's receipt: the one its answer carries. */
export const carriedReceipt = ({ receipt }: { receipt: WriteReceipt }): WriteReceipt => receipt;

/**
 * Runs write `fn` as operation `op` (`runAsOperation`, its durable write records the id) and
 * settles the id on its outcome. Its answer commits it with the receipt `receiptOf` reads from
 * it; a `CommittedError` commits what it names; a failure
 * once GitHub accepted the mutation commits the change's revision (`CommittedError`); a failure
 * once it may have been sent, or an outbox change whose save failed, is not known
 * (`OutcomeUnknownError`); a local change's write left unresolved on disk stays pending, so a
 * retry under its id is not run again and is never answered as a success; anything else
 * refuses it.
 */
export const settleOperation = async <T>(
  op: { ops: OperationRegistry; id: string } | undefined,
  change: { readonly session: { readonly ledger: { readonly revision: number } } },
  receiptOf: (result: T) => WriteReceipt,
  fn: (attempt: MutationAttempt) => Promise<T>,
): Promise<T> => {
  const attempt = createMutationAttempt();
  try {
    const result = await runAsOperation(op?.id, () =>
      runWithMutationAttempt(attempt, () => fn(attempt)),
    );
    op?.ops.commit(op.id, receiptOf(result));
    return result;
  } catch (error) {
    if (error instanceof CommittedError) {
      op?.ops.commit(op.id, { committed: error.committed });
      throw error;
    }
    if (attempt.phase === "accepted") {
      const committed = change.session.ledger.revision;
      op?.ops.commit(op.id, { committed });
      throw new CommittedError(committed, error);
    }
    if (attempt.phase === "maybe-sent" || error instanceof outbox.OutboxPersistError) {
      op?.ops.unknown(op.id);
      throw new OutcomeUnknownError(error);
    }
    if (!unresolvedInLocalState(error)) op?.ops.refuse(op.id);
    throw error;
  }
};

/**
 * Answers a write its operation id already committed with what that id recorded, as its lookup
 * reads it, and nothing else: a repeat send of the id, or a write whose answer is void (its
 * identity was removed while it ran). Never a refusal: the write ran.
 */
export const sendCommittedOperation = (
  res: ServerResponse,
  outcome: Extract<OperationStatus, { status: "committed" }>,
): void => sendJson(res, 200, { ...outcome, duplicate: true });

/** Answers a write whose change has another owner now: 409 `stale_epoch`, naming its epoch. */
export const sendStaleEpoch = (res: ServerResponse, epoch: number | null): void =>
  sendJson(res, 409, {
    error: responseError("this PR has another owner now; read it again").message,
    code: "stale_epoch" satisfies WriteRefusalCode,
    epoch,
  });

export type ChangeOperationRecords = ReturnType<typeof createChangeOperations>;

/** One server's records of its writes' operations, for the changes of every host. */
export const createChangeOperations = ({
  owners,
  scope,
  unresolved,
}: {
  /** Who owns which change: a release hands its ownership's records over. */
  owners: PrOwners;
  /** The scope the release listener lives in. */
  scope: DisposerScope;
  /** Whether a write of this ownership left its change's state unresolved. */
  unresolved: (ledger: Ledger) => boolean;
}) => {
  // Each change's last released ownership, so a lookup under its epoch is answered from what it
  // recorded: its outcomes and receipts only, bounded by count and age.
  const releasedOperations = createReleasedOperations();
  const stopKeepingReleased = owners.onRelease((ledger) => {
    releasedOperations.keep(ledger.key, {
      epoch: ledger.epoch,
      ops: ledger.ops,
      ...(ledger.state.recentOps === undefined ? {} : { recentOps: ledger.state.recentOps }),
      unresolved: unresolved(ledger),
    });
  });
  scope.add(stopKeepingReleased);
  /**
   * A write operation's outcome (`GET …/review/ops/<id>?epoch=<n>`) for the change whose ledger key
   * is `key`. At the epoch of `ledger`, the ownership this process holds, its registry answers; a
   * pending id of an ownership a write left unresolved is `recovery-required`, since it settles
   * only once the change is acquired again. At another epoch: what the released ownership under it
   * recorded, then the receipts written with the effects (the review state's `recentOps`, and
   * `stored`'s: what a local change's files record). With none, `unknown-owner`: not known, never
   * "did not run".
   */
  const operationStatus = <Stored extends OperationOutcome = OperationOutcome>(
    ledger: Ledger | undefined,
    key: ChangeKey,
    id: string,
    epochParam: string | null,
    stored?: () => Stored | undefined,
  ): OperationStatus | Stored => {
    const epoch = epochParam !== null ? Number(epochParam) : null;
    if (epoch === null || Number.isNaN(epoch)) return { status: "unknown-owner" };
    const released = releasedOperations.get(key);
    /** What the receipts written with the effects say of `id`, if anything. */
    const receipt = (): OperationOutcome | Stored | undefined => {
      const recent = ledger
        ? ledger.state.recentOps?.find((op) => op.id === id)?.committed
        : released?.receipts.get(id);
      if (recent !== undefined) return { status: "committed", receipt: { committed: recent } };
      return stored?.();
    };
    if (ledger?.epoch === epoch) {
      const recorded = ledger.ops.peek(id);
      if (recorded?.status === "pending" && unresolved(ledger)) {
        return { status: "recovery-required" };
      }
      // An outcome this ownership recorded answers, unless it is lost (evicted, `unknown`): a
      // receipt still says it ran. Only then is an id never seen recorded refused, so a late
      // request under it is refused.
      if (recorded !== undefined && recorded.status !== "unknown") return recorded;
      return receipt() ?? ledger.ops.lookup(id);
    }
    if (released?.epoch === epoch) {
      const outcome = released.outcomes.get(id);
      if (outcome !== undefined && outcome.status !== "pending" && outcome.status !== "unknown") {
        return outcome;
      }
      // Still unresolved: nothing has acquired the change since to recover it.
      if (outcome?.status === "pending" && released.unresolved && !ledger) {
        return { status: "recovery-required" };
      }
      if (outcome?.status === "unknown") return receipt() ?? outcome;
    }
    return receipt() ?? { status: "unknown-owner" };
  };
  /**
   * Registers a write's operation id (`?op=<id>&epoch=<n>`) on `ledger`, the change's ledger this
   * process holds. Another owner's epoch (or none held) is refused (409 `stale_epoch`); an id seen
   * before answers its recorded outcome. `admitted` runs once the epoch is current, before the id
   * is registered. Answers the operation to settle (`settleOperation`), or null once the request
   * has been answered.
   */
  const registerOperation = (
    res: ServerResponse,
    ledger: Ledger | undefined,
    id: string,
    epochParam: string,
    admitted: (ledger: Ledger) => void = () => {},
  ): { ledger: Ledger; ops: OperationRegistry; id: string } | null => {
    const epoch = Number(epochParam);
    if (!ledger || Number.isNaN(epoch) || ledger.epoch !== epoch) {
      sendStaleEpoch(res, ledger?.epoch ?? null);
      return null;
    }
    const prior = ledger.ops.register(id);
    if (prior) {
      if (prior.status === "pending") {
        sendJson(res, 409, {
          code: "pending" satisfies WriteRefusalCode,
          error: responseError("this change is still being saved").message,
        });
      } else if (prior.status === "refused") {
        sendJson(res, 409, {
          code: "refused" satisfies WriteRefusalCode,
          error: responseError("this change was not saved").message,
        });
      } else if (prior.status === "ahead") {
        // Nothing was registered: the client sends again under an id its clock issues later.
        sendJson(res, 409, {
          code: "op_issued_ahead" satisfies WriteRefusalCode,
          error: responseError("this computer's clock is ahead of purr's; nothing was saved")
            .message,
        });
      } else if (prior.status === "unknown") {
        sendJson(res, 409, {
          code: "outcome-unknown" satisfies WriteRefusalCode,
          error: responseError("this change may or may not have been saved").message,
        });
      } else {
        sendCommittedOperation(res, prior);
      }
      return null;
    }
    admitted(ledger);
    return { ledger, ops: ledger.ops, id };
  };

  return { status: operationStatus, register: registerOperation };
};
