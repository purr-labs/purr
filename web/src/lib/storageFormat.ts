// Byte formatting for Settings → Storage. Mirrors `src/storage.ts#formatBytes`
// (the CLI's own formatter) — kept separate rather than shared because the
// server module pulls in `node:fs`/`node:crypto` and has no business in the
// web bundle; this is the one arithmetic function worth not importing across
// that boundary for.

const UNITS = ["B", "KB", "MB", "GB", "TB"] as const;

/** Human-sized bytes, one decimal place past the first unit — `"2.7 MB"`, `"0 B"`. */
export const formatBytes = (bytes: number): string => {
  if (bytes <= 0) return "0 B";
  let value = bytes;
  let unitIndex = 0;
  while (value >= 1024 && unitIndex < UNITS.length - 1) {
    value /= 1024;
    unitIndex += 1;
  }
  const unit = UNITS[unitIndex] ?? "TB";
  return `${unitIndex === 0 ? value : value.toFixed(1)} ${unit}`;
};
