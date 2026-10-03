import type { CarryOverEntry } from "@purr/api-types";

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
