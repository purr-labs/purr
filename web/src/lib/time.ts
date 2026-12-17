/**
 * Seconds until `resetAt`, or null when it has passed / is unknown — the
 * live-countdown building block `PrSelector.tsx`'s own degraded status line
 * uses, and `PrBrowser.tsx`'s degraded banner (F17) shares rather than
 * re-deriving so the two surfaces' countdowns can't drift apart.
 */
export const secondsUntil = (resetAt: string | undefined, nowMs: number): number | null => {
  if (resetAt === undefined) return null;
  const at = Date.parse(resetAt);
  if (Number.isNaN(at)) return null;
  const seconds = Math.ceil((at - nowMs) / 1000);
  return seconds > 0 ? seconds : null;
};

/**
 * "3m ago"-style relative time for selector rows. Empty for unparseable
 * input.
 *
 * Rounds at every step, same as `relativeTimeLong` below — each unit is
 * derived by rounding the PREVIOUS (smaller) unit's already-rounded value,
 * not by re-dividing the raw second count per unit. The two used to
 * disagree at exactly this kind of boundary: the old per-unit `Math.floor`
 * here read a 36h-old review as "1d ago" while `relativeTimeLong`'s
 * cascading `Math.round` read the SAME instant as "2 days ago" (confirmed
 * live — GitHub itself rounds, e.g. a 36h-old comment reads "2 days ago" on
 * github.com too). Unified on rounding; see `time.test.ts`'s boundary
 * table (23h/36h/47h) for where floor and round used to diverge.
 */
export const relativeTime = (iso: string, now: number = Date.now()): string => {
  const then = Date.parse(iso);
  if (Number.isNaN(then)) return "";
  const seconds = Math.round((now - then) / 1000);
  if (seconds < 45) return "just now";
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.round(hours / 24);
  if (days < 30) return `${days}d ago`;
  const months = Math.round(days / 30);
  if (months < 12) return `${months}mo ago`;
  const years = Math.round(months / 12);
  return `${years}y ago`;
};

/**
 * GitHub-style relative time for comment timestamps ("3 minutes ago",
 * "yesterday", "2 days ago", "2 months ago", "2 years ago") — spelled out,
 * unlike `relativeTime`'s abbreviated selector-row form. Empty for
 * unparseable input; future timestamps (clock skew) read as "just now".
 */
export const relativeTimeLong = (iso: string, now: number = Date.now()): string => {
  const then = Date.parse(iso);
  if (Number.isNaN(then)) return "";
  const seconds = Math.round((now - then) / 1000);
  if (seconds < 45) return "just now";
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return plural(minutes, "minute");
  const hours = Math.round(minutes / 60);
  if (hours < 24) return plural(hours, "hour");
  const days = Math.round(hours / 24);
  if (days === 1) return "yesterday";
  if (days < 30) return plural(days, "day");
  const months = Math.round(days / 30);
  if (months < 12) return plural(months, "month");
  const years = Math.round(months / 12);
  return plural(years, "year");
};

const plural = (count: number, unit: string): string =>
  `${count} ${unit}${count === 1 ? "" : "s"} ago`;

/**
 * The GMT offset suffix GitHub's exact-time tooltip carries, e.g. "GMT+0" or
 * "GMT-4:30" — derived from the runtime's local timezone (matches whatever
 * `Date` formatting elsewhere in the app already assumes).
 */
const gmtOffset = (date: Date): string => {
  const offsetMinutes = -date.getTimezoneOffset();
  const sign = offsetMinutes >= 0 ? "+" : "-";
  const abs = Math.abs(offsetMinutes);
  const hours = Math.floor(abs / 60);
  const minutes = abs % 60;
  return minutes === 0
    ? `GMT${sign}${hours}`
    : `GMT${sign}${hours}:${String(minutes).padStart(2, "0")}`;
};

/** A calendar date as GitHub writes it, e.g. "Sep 1, 2026". Empty for unparseable input. */
export const exactDate = (iso: string): string => {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  return new Intl.DateTimeFormat("en-US", {
    month: "short",
    day: "numeric",
    year: "numeric",
  }).format(date);
};

/**
 * GitHub's exact-time tooltip format, e.g. "Sep 1, 2026, 10:23 AM GMT+0" —
 * the title attribute paired with `relativeTimeLong`'s display text. Empty
 * for unparseable input.
 */
export const exactTime = (iso: string): string => {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  const datePart = exactDate(iso);
  const timePart = new Intl.DateTimeFormat("en-US", {
    hour: "numeric",
    minute: "2-digit",
    hour12: true,
  }).format(date);
  return `${datePart}, ${timePart} ${gmtOffset(date)}`;
};

/**
 * Age bucket (0 = newest <1d … 4 = ≥180d) for blame heatmap stripes, shared by
 * `DiffPane` and `BlobPane` so both gutters color commit recency identically.
 */
export const blameAgeBucket = (authorTime: string, now: number = Date.now()): 0 | 1 | 2 | 3 | 4 => {
  const then = Date.parse(authorTime);
  if (Number.isNaN(then)) return 4;
  const ageDays = Math.max(0, now - then) / (1000 * 60 * 60 * 24);
  if (ageDays < 1) return 0;
  if (ageDays < 7) return 1;
  if (ageDays < 30) return 2;
  if (ageDays < 180) return 3;
  return 4;
};
