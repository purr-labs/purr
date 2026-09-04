/** "3m ago"-style relative time for selector rows. Empty for unparseable input. */
export const relativeTime = (iso: string, now: number = Date.now()): string => {
  const then = Date.parse(iso);
  if (Number.isNaN(then)) return "";
  const seconds = Math.round((now - then) / 1000);
  if (seconds < 45) return "just now";
  const steps: Array<[label: string, size: number]> = [
    ["m", 60],
    ["h", 60 * 60],
    ["d", 60 * 60 * 24],
    ["mo", 60 * 60 * 24 * 30],
    ["y", 60 * 60 * 24 * 365],
  ];
  let best = "just now";
  for (const [label, size] of steps) {
    if (seconds < size) break;
    best = `${Math.floor(seconds / size)}${label} ago`;
  }
  return best;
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

/**
 * GitHub's exact-time tooltip format, e.g. "Sep 1, 2026, 10:23 AM GMT+0" —
 * the title attribute paired with `relativeTimeLong`'s display text. Empty
 * for unparseable input.
 */
export const exactTime = (iso: string): string => {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  const datePart = new Intl.DateTimeFormat("en-US", {
    month: "short",
    day: "numeric",
    year: "numeric",
  }).format(date);
  const timePart = new Intl.DateTimeFormat("en-US", {
    hour: "numeric",
    minute: "2-digit",
    hour12: true,
  }).format(date);
  return `${datePart}, ${timePart} ${gmtOffset(date)}`;
};
