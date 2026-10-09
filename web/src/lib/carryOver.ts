import type { CarryOverEntry, PrRefPayload } from "@purr/api-types";
import { toast, useUi } from "../store.ts";

type CarryOverListener = (
  pr: PrRefPayload,
  before: CarryOverEntry | null,
  after: CarryOverEntry | null,
  readToken?: number,
) => void;
const carryOverListeners = new Set<CarryOverListener>();

export const onNewCarryOver = (listener: CarryOverListener): (() => void) => {
  carryOverListeners.add(listener);
  return () => {
    carryOverListeners.delete(listener);
  };
};

export const handleNewCarryOver = (
  pr: PrRefPayload,
  before: CarryOverEntry | null,
  after: CarryOverEntry | null,
  readToken?: number,
): void => {
  if (after !== null && !sameCarryOver(before, after)) {
    for (const listener of carryOverListeners) {
      listener(pr, before, after, readToken);
    }
  }
};

/** Why a carry-over went by content only, as the sentence ends. */
const REASONS: Record<NonNullable<CarryOverEntry["reason"]>, string> = {
  shallow: "the clone is shallow",
  offline: "purr is offline",
  fetch: "the old commits could not be fetched",
};

/**
 * The one sentence a carry-over is told in (rebase carry-over spec §6): the
 * toast when it lands, and the changed-since-review notice's footer while
 * it is current. The counts are the server's; this only words them.
 */
export const carryOverLine = (entry: CarryOverEntry): string => {
  const keptChecks = entry.keptChecks ?? 0;
  const lostChecks = entry.lostChecks ?? 0;
  const parts: string[] = [];
  if (entry.keptLines + entry.lostLines > 0 || keptChecks + lostChecks === 0) {
    const kept = `${entry.keptLines} ${entry.keptLines === 1 ? "line" : "lines"} kept`;
    parts.push(`${kept}, ${entry.lostLines} changed`);
  }
  if (keptChecks + lostChecks > 0) {
    const kept = `${keptChecks} file ${keptChecks === 1 ? "check" : "checks"} kept`;
    parts.push(`${kept}, ${lostChecks} dropped`);
  }
  const line = `Carried your review across the rewrite: ${parts.join("; ")}`;
  if (entry.mode !== "content") return line;
  return entry.reason === undefined
    ? `${line}, by content only`
    : `${line}, by content only, because ${REASONS[entry.reason]}`;
};

/** Whether two summaries name the same carry-over (or both none). */
export const sameCarryOver = (a: CarryOverEntry | null, b: CarryOverEntry | null): boolean =>
  a === null || b === null ? a === b : a.at === b.at && a.head === b.head;

/** Toasts `after` on its own tab when it is a carry-over `before` did not show. */
export const toastNewCarryOver = (
  pr: PrRefPayload,
  before: CarryOverEntry | null,
  after: CarryOverEntry | null,
): void => {
  const currentPr = useUi.getState().pr;
  const isCurrent =
    currentPr !== null &&
    currentPr.owner.toLowerCase() === pr.owner.toLowerCase() &&
    currentPr.repo.toLowerCase() === pr.repo.toLowerCase() &&
    currentPr.number === pr.number;
  if (after === null || sameCarryOver(before, after) || !isCurrent) return;
  toast(carryOverLine(after));
};
