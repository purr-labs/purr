import type { LedgerStamp, ProcessStamp } from "@purr/api-types";

/** Whether a server answer supersedes an acknowledged write. */
export const includesAcknowledgement = (
  current?: ProcessStamp,
  acknowledgement?: ProcessStamp,
): boolean =>
  Boolean(
    current &&
    acknowledgement &&
    (current.epoch !== acknowledgement.epoch || current.revision >= acknowledgement.revision),
  );

/** Whether a server answer is strictly newer, or comes from a new epoch. */
export const isNewerStamp = (candidate: ProcessStamp, current: ProcessStamp): boolean =>
  candidate.epoch !== current.epoch || candidate.revision > current.revision;

/** Owner-ledger epochs are ordered; only a current or newer ledger can meet a demand. */
export const includesLedgerRevision = (current?: LedgerStamp, required?: LedgerStamp): boolean =>
  Boolean(
    current &&
    required &&
    (current.epoch > required.epoch ||
      (current.epoch === required.epoch && current.revision >= required.revision)),
  );
