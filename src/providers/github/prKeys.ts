// The server's GitHub pull request key formats, in one place. Every key the server builds
// from a pull request ref (in memory, on disk, or on the wire) comes from a named role here,
// so a format has one owner and every copy of it agrees.
//
// Two formats exist, each with a case rule that differs per use:
// - the legacy key, `owner/repo#number`, for maps, locks, wire keys and ui-state buckets;
// - the storage stem, `owner__repo__number`, the name every per-PR file and directory is
//   built from (`src/prFiles.ts`).
// GitHub names are case-insensitive, so most uses fold to lowercase; a few keep the ref's
// spelling as given, and each such use names the `AsGiven` role. The values are what installs
// already hold and clients already compare: changing one here moves data on disk and breaks
// comparisons on the wire.

import { isValidRepoSegment } from "@purr/github-refs";

/** The parts of a pull request ref the keys are built from. */
export interface PrKeyRef {
  owner: string;
  repo: string;
  number: number;
}

/** Whether a key may be built from `ref`: safe owner and repo segments and a whole number. */
export const isPrKeyRef = (ref: PrKeyRef): boolean =>
  isValidRepoSegment(ref.owner) &&
  isValidRepoSegment(ref.repo) &&
  Number.isSafeInteger(ref.number) &&
  ref.number >= 0;

/** Refuses a ref no key may be built from. */
const checked = (ref: PrKeyRef): PrKeyRef => {
  if (!isPrKeyRef(ref)) {
    throw new Error(`not a pull request ref: ${ref.owner}/${ref.repo} ${ref.number}`);
  }
  return ref;
};

/** The ref of `slug` (`owner/repo`) and `number`; throws for anything but one safe pair. */
export const refFromSlug = (slug: string, number: number): PrKeyRef => {
  const [owner = "", repo = "", ...rest] = slug.split("/");
  if (rest.length > 0) throw new Error(`not a repository slug: ${slug}`);
  return checked({ owner, repo, number });
};

/** `owner/repo#number`, lowercased: the key most maps, locks and wire answers use. */
export const legacyKey = (ref: PrKeyRef): string => legacyKeyAsGiven(ref).toLowerCase();

/** `owner/repo#number` spelled as the ref spells it, for the uses that never folded case. */
export const legacyKeyAsGiven = (ref: PrKeyRef): string => {
  const { owner, repo, number } = checked(ref);
  return `${owner}/${repo}#${number}`;
};

const LEGACY_KEY = /^([^/]+)\/([^#]+)#(\d+)$/;

/** The ref a legacy key names, spelled as in the key; null for anything else. */
export const refFromLegacyKey = (key: string): PrKeyRef | null => {
  const match = LEGACY_KEY.exec(key);
  if (!match) return null;
  const ref = { owner: match[1]!, repo: match[2]!, number: Number(match[3]) };
  return isPrKeyRef(ref) ? ref : null;
};

/** `owner__repo__number`, lowercased: the stem of every per-PR state and cache file. */
export const storageStem = (ref: PrKeyRef): string => storageStemAsGiven(ref).toLowerCase();

/** `owner__repo__number` spelled as the ref spells it: the merge-op directory's name. */
export const storageStemAsGiven = (ref: PrKeyRef): string => {
  const { owner, repo, number } = checked(ref);
  return `${owner}__${repo}__${number}`;
};

/**
 * What a storage stem looks like, for a positive filter over a shared directory (regex
 * source, unanchored). A name that matches is not proof of a PR: identity is read from a
 * file's contents, never parsed from its name.
 */
export const STORAGE_STEM_SOURCE = String.raw`[\w.-]+__[\w.-]+__\d+`;

/** An owner never holds `__` (GitHub logins allow single underscores only), a repo may. */
const STEM = /^((?:[^_]|_(?!_))+)__(.+)__(\d+)$/;

/** The ref a storage stem names (lowercased when the stem is); null for anything else. */
export const refFromStem = (stem: string): PrKeyRef | null => {
  const match = STEM.exec(stem);
  if (!match) return null;
  const ref = { owner: match[1]!, repo: match[2]!, number: Number(match[3]) };
  return isPrKeyRef(ref) ? ref : null;
};
