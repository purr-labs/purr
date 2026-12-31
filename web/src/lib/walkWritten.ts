// How far a walkthrough that is being written is.
import type { Walkthrough, WalkStop } from "@purr/api-types";

const linesOf = (stops: readonly WalkStop[]): number =>
  stops
    .flatMap(({ files }) => files)
    .flatMap(({ lines }) => [...lines.before, ...lines.after])
    .reduce((sum, { start, end }) => sum + end - start + 1, 0);

/**
 * Its stops, and how much of the change they have, in percent. What purr sets aside by its own rules
 * is not counted: nothing has to be written about it. What a push added is. Never 100 while a line
 * has no stop.
 */
export const writtenOf = ({ parts, last }: Walkthrough): { stops: number; percent: number } => {
  const stops = parts.flatMap((part) => part.stops);
  const placed = linesOf(stops);
  const left = linesOf(last.filter(({ kind }) => kind === "unplaced" || kind === "new"));
  return {
    stops: stops.length,
    percent: left === 0 ? 100 : Math.floor((placed / (placed + left)) * 100),
  };
};
