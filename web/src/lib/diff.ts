import type { DiffLine } from "@purr/api-types";

export const CONTEXT_STEPS = [3, 12, 100000];

export const contextLabel = (context: number): string =>
  context >= 100000 ? "full file" : `${context} lines`;

export const nextContext = (context: number): number =>
  CONTEXT_STEPS[(CONTEXT_STEPS.indexOf(context) + 1) % CONTEXT_STEPS.length] ?? context;

export interface LinePair {
  left: DiffLine | null;
  right: DiffLine | null;
}

/** Pairs deletions with additions so both columns line up in split view. */
export const splitPairs = (lines: DiffLine[]): LinePair[] => {
  const pairs: LinePair[] = [];
  let index = 0;
  while (index < lines.length) {
    const line = lines[index]!;
    if (line.type === "context") {
      pairs.push({ left: line, right: line });
      index += 1;
      continue;
    }
    if (line.type === "meta") {
      index += 1;
      continue;
    }
    const dels: DiffLine[] = [];
    const adds: DiffLine[] = [];
    while (index < lines.length && lines[index]!.type === "del") dels.push(lines[index++]!);
    while (index < lines.length && lines[index]!.type === "add") adds.push(lines[index++]!);
    if (dels.length === 0 && adds.length === 0) index += 1;
    for (let offset = 0; offset < Math.max(dels.length, adds.length); offset += 1) {
      pairs.push({ left: dels[offset] ?? null, right: adds[offset] ?? null });
    }
  }
  return pairs;
};
