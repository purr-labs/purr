// File-suffix breakdown for the churn tooltip's "By file type" section
// (extends feature 11/19's rich hover tooltips). Pure, dependency-free logic
// — mirrored byte-for-byte in `src/suffix.ts` (the server side, used to
// build the payload's `suffixes` field) since server and web code can't
// import each other's modules and this is only ~10 lines. The same fixture
// table is exercised on both sides (see test/suffix.test.ts and
// web/src/lib/suffix.test.ts) to keep the two implementations honest. Keep
// the two files in sync.
//
// Suffix rule: the lowercase text from a path's *last* dot onward, e.g.
// "src/foo.ts" -> ".ts", "schema.d.ts" -> ".ts" (the last dot is the one
// before "ts", so compound suffixes like `.d.ts`, `.test.ts`, `.spec.ts`
// fall out of the naive last-dot rule for free — no special-casing needed).
// A dotfile with no further dot ("`.gitignore`") and a basename with no dot
// at all both bucket under `NO_EXTENSION`, since neither has a meaningful
// "extension" to report.

/** The bucket label for files with no meaningful extension. */
export const NO_EXTENSION = "(no extension)";

/** The bucket label for the rolled-up remainder past `DEFAULT_SUFFIX_CAP`. */
export const OTHER_SUFFIX = "other";

/** How many distinct suffixes `aggregateSuffixes` keeps before rolling the rest into `OTHER_SUFFIX`. */
export const DEFAULT_SUFFIX_CAP = 12;

/** The lowercase final suffix of `path`'s basename, or `NO_EXTENSION`. */
export const fileSuffix = (path: string): string => {
  const base = path.split("/").pop() ?? path;
  const dot = base.lastIndexOf(".");
  // dot <= 0 covers both "no dot at all" (-1) and a dotfile whose only dot
  // is its leading one (0, e.g. ".gitignore") — neither has a real suffix.
  if (dot <= 0) return NO_EXTENSION;
  return base.slice(dot).toLowerCase();
};

export interface SuffixChurnInput {
  path: string;
  additions: number;
  deletions: number;
}

export interface ChurnSuffixEntry {
  ext: string;
  files: number;
  additions: number;
  deletions: number;
}

const emptyEntry = (ext: string): ChurnSuffixEntry => ({
  ext,
  files: 0,
  additions: 0,
  deletions: 0,
});

/**
 * Groups `files` by `fileSuffix`, sorted by total churn (additions +
 * deletions) descending, ties broken by extension name. Past `cap` distinct
 * suffixes, the remainder rolls up into one `OTHER_SUFFIX` entry (summing
 * their file counts and churn) so aggregation over a large folder stays
 * bounded regardless of how many distinct extensions it touches.
 */
export const aggregateSuffixes = (
  files: readonly SuffixChurnInput[],
  cap: number = DEFAULT_SUFFIX_CAP,
): ChurnSuffixEntry[] => {
  const byExt = new Map<string, ChurnSuffixEntry>();
  for (const file of files) {
    const ext = fileSuffix(file.path);
    const entry = byExt.get(ext) ?? emptyEntry(ext);
    entry.files += 1;
    entry.additions += file.additions;
    entry.deletions += file.deletions;
    byExt.set(ext, entry);
  }
  const sorted = [...byExt.values()].toSorted(
    (a, b) => b.additions + b.deletions - (a.additions + a.deletions) || a.ext.localeCompare(b.ext),
  );
  if (sorted.length <= cap) return sorted;
  const kept = sorted.slice(0, cap);
  const rest = sorted.slice(cap);
  const other = rest.reduce(
    (sum, entry) => ({
      ext: OTHER_SUFFIX,
      files: sum.files + entry.files,
      additions: sum.additions + entry.additions,
      deletions: sum.deletions + entry.deletions,
    }),
    emptyEntry(OTHER_SUFFIX),
  );
  return [...kept, other];
};
