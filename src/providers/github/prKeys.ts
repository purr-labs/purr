// The server's GitHub pull request key formats, in one place. Every key the server builds
// from a pull request ref (in memory, on disk, or on the wire) comes from a named role here,
// so a format has one owner and every copy of it agrees.
//
// Two formats exist, each with a case rule that differs per use:
// - the legacy key, `owner/repo#number`, for maps, locks, wire keys and ui-state buckets;
// - the storage stem, `owner__repo__number`, the name every per-PR file and directory is
//   built from (`src/prFiles.ts`).
// GitHub names are case-insensitive, so most uses fold to lowercase; a few keep the ref's
// spelling as given, and each such use names the `AsGiven` role.
//
// These are compatibility formatters: they never validate or throw, and for every input
// they return exactly the string the copy they replaced returned, because installs already
// hold these names on disk and clients already compare these keys on the wire. Input is
// validated where it enters the server (route parsers, `makePrRef`), not here.

/** The parts of a pull request ref the keys are built from. */
export interface PrKeyRef {
  owner: string;
  repo: string;
  number: number;
}

// Each role has an entry point per input shape, a ref (`owner`, `repo`, `number`) or a slug
// (`owner/repo`) and a number, and every caller names the one its replaced copy used.

/** `owner/repo#number` spelled as given. */
export const legacyKeyAsGiven = ({ owner, repo, number }: PrKeyRef): string =>
  `${owner}/${repo}#${number}`;

/** `slug#number` spelled as given. */
export const legacyKeyAsGivenOfSlug = (slug: string, number: number): string => `${slug}#${number}`;

/** `legacyKeyAsGiven`, the whole string lowercased: most maps, locks and wire answers. */
export const legacyKey = (ref: PrKeyRef): string => legacyKeyAsGiven(ref).toLowerCase();

/** `legacyKeyAsGivenOfSlug`, the whole string lowercased. */
export const legacyKeyOfSlug = (slug: string, number: number): string =>
  legacyKeyAsGivenOfSlug(slug, number).toLowerCase();

/**
 * `owner/repo#number` with only the owner and repo lowercased: the ui-state bucket key and the
 * browse stack key. It differs from `legacyKey` only for a number whose text has capitals
 * (`NaN`, `Infinity`), which those two always spelled as written.
 */
export const legacyKeyNamesFolded = ({ owner, repo, number }: PrKeyRef): string =>
  `${owner.toLowerCase()}/${repo.toLowerCase()}#${number}`;

const LEGACY_KEY = /^([^/]+)\/([^#]+)#(\d+)$/;

/** The ref a legacy key names, spelled as in the key; null for a string of another shape. */
export const refFromLegacyKey = (key: string): PrKeyRef | null => {
  const match = LEGACY_KEY.exec(key);
  if (!match) return null;
  return { owner: match[1]!, repo: match[2]!, number: Number(match[3]) };
};

/**
 * `owner__repo__number` with the owner and repo lowercased, the number as written: the stem of
 * the session cache files.
 */
export const storageStem = ({ owner, repo, number }: PrKeyRef): string =>
  `${owner.toLowerCase()}__${repo.toLowerCase()}__${number}`;

/**
 * The slug lowercased with its first `/` replaced by `__`, then `__number`: the stem of the state
 * directory's per-PR files and the outbox.
 */
export const storageStemOfSlug = (slug: string, number: number): string =>
  `${slug.toLowerCase().replace("/", "__")}__${number}`;

/** `owner__repo__number` spelled as the ref spells it: the merge-op directory's name. */
export const storageStemAsGiven = ({ owner, repo, number }: PrKeyRef): string =>
  `${owner}__${repo}__${number}`;

/**
 * The owed-Viewed record's stem: the legacy key with its first `/` and its first `#` each
 * replaced by `__`, verbatim (no case folding, no parse).
 */
export const storageStemOfKey = (key: string): string => key.replace("/", "__").replace("#", "__");

/**
 * What a storage stem looks like, for a positive filter over a shared directory (regex
 * source, unanchored). A name that matches is not proof of a PR: identity is read from a
 * file's contents, never parsed from its name.
 */
export const STORAGE_STEM_SOURCE = String.raw`[\w.-]+__[\w.-]+__\d+`;
