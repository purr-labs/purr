import type { UsageReport } from "@purr/usage-wire";

export interface ReportRows {
  active30d: number;
  byVersion: Array<{ version: string; installs: number }>;
  byHost: Array<{ host: string; installs: number }>;
  byCompany: Array<{ company: string; installs: number }>;
}

/**
 * Everything the endpoint does to storage. Four methods, not one: erasure,
 * retention and reporting are exactly the operations a provider migration
 * has to preserve, so they belong inside the portable boundary, not
 * outside it as ad-hoc SQL against whichever database we happen to run.
 */
export interface UsageStore {
  record(report: UsageReport, now: Date): Promise<void>;
  /**
   * Deletes by install or by github.com handle; returns rows removed. See spec §4.6.
   * Only handles are people: anonymous host rows and company signals never count as
   * "another person" when deciding whether an install goes with the handle.
   */
  forget(key: { installId: string } | { handle: string }): Promise<number>;
  /** Drops days and identity rows strictly older than `before`, then childless installs. */
  expire(before: Date): Promise<number>;
  report(): Promise<ReportRows>;
}

/** GitHub handles are case-insensitive; store and match them folded. */
export const normalizeHandle = (handle: string): string => handle.trim().toLowerCase();

/**
 * Spec §4.5: at most 8 remembered identities per install, the same number a
 * report may carry (`MAX_REPORT_IDENTITIES`). The endpoint's own limit is
 * stated separately: it bounds storage, whatever the grammar allows.
 */
export const MAX_IDENTITIES_PER_INSTALL = 8;

/** Clamps day to the end of month (month is 0-indexed: 0=Jan, 11=Dec). */
export const clampMonthEnd = (year: number, month: number, day: number): number => {
  const maxDay = new Date(Date.UTC(year, month + 1, 0)).getUTCDate();
  return Math.min(day, maxDay);
};

/**
 * Computes retention cutoff in UTC as the same day-of-month 24 months back,
 * clamped to month end.
 */
export const retentionCutoff = (now: Date, months = 24): Date => {
  const targetYear = now.getUTCFullYear() - Math.floor(months / 12);
  const targetMonth = now.getUTCMonth() - (months % 12);
  const y = targetYear + Math.floor(targetMonth / 12);
  const m = ((targetMonth % 12) + 12) % 12;
  const d = clampMonthEnd(y, m, now.getUTCDate());
  return new Date(
    Date.UTC(
      y,
      m,
      d,
      now.getUTCHours(),
      now.getUTCMinutes(),
      now.getUTCSeconds(),
      now.getUTCMilliseconds(),
    ),
  );
};
