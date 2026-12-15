import { expect, it } from "vitest";
import type { LedgerStamp, ProcessStamp, SessionPayload, ReviewPayload } from "@purr/api-types";
import { includesAcknowledgement, includesLedgerRevision } from "./stamp.ts";

it("keeps ledger and process stamp comparisons separate", () => {
  const ledger: LedgerStamp = { epoch: 2, revision: 3 };
  const process: ProcessStamp = { epoch: 2, revision: 3 };
  expect(includesLedgerRevision(ledger, { epoch: 1, revision: 99 })).toBe(true);
  expect(includesLedgerRevision({ epoch: 1, revision: 99 }, ledger)).toBe(false);
  expect(includesAcknowledgement(process, { epoch: 1, revision: 99 })).toBe(true);
  if (false as boolean) {
    // @ts-expect-error Ledger stamps cannot be passed to the process comparison.
    includesAcknowledgement(ledger, process);
    // @ts-expect-error Process stamps cannot satisfy a ledger revision.
    includesLedgerRevision(process, ledger);
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- compile-time-only payload probe
    const session = {} as SessionPayload;
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- compile-time-only payload probe
    const review = {} as ReviewPayload;
    // @ts-expect-error Session answers carry ledger stamps, not process stamps.
    includesAcknowledgement(session.stamp, review.receipt?.ack);
    // @ts-expect-error Review answers carry process stamps, not ledger stamps.
    includesLedgerRevision(review.stamp, session.stamp);
  }
});
