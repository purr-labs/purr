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
