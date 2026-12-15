// The server's GitHub pull request key formats, in one place. Every key the server builds
// from a pull request ref (in memory, on disk, or on the wire) comes from a named role here,
// so a format has one owner and every copy of it agrees.
//
// Three formats exist, each with a case rule that differs per use:
// - the legacy key, `owner/repo#number`, for the server's maps and locks, and for reading what
//   was stored by it before locators (the v1 ui-state buckets);
// - the storage stem, `owner__repo__number`, the name every per-PR file and directory is
//   built from (`src/prFiles.ts`);
// - the locator, `github:<host>:<owner>/<repo>#<number>`, the opaque name a client holds a PR
//   by: it names the provider and the host, so one string means one PR anywhere.
// GitHub names are case-insensitive, so most uses fold to lowercase; a few keep the ref's
// spelling as given, and each such use names the `AsGiven` role.
//
// The legacy key and the storage stem are compatibility formatters: they never validate or
// throw, and for every input they return exactly the string the copy they replaced returned,
// because installs already hold these names on disk and clients already compare these keys on
// the wire. Input is validated where it enters the server (route parsers, `makePrRef`), not
// here. The locator is new: its parse direction validates, and refuses anything but the one
// spelling `locator` builds.

import { isValidRepoSegment } from "@purr/github-refs";

import { isValidHost, normalizeHost } from "../../account/hostProfile.ts";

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
 * `owner/repo#number` with only the owner and repo lowercased: the browse stack key, and the key
 * the v1 ui-state buckets were stored by. It differs from `legacyKey` only for a number whose
 * text has capitals (`NaN`, `Infinity`), which those two always spelled as written.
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

/** The provider name a GitHub locator starts with. */
export const GITHUB_PROVIDER = "github";

/** What `locator` would spell for `ref` on `host`; may name what no locator can (see `locator`). */
const spelledLocator = (host: string, { owner, repo, number }: PrKeyRef): string =>
  `${GITHUB_PROVIDER}:${normalizeHost(host)}:${owner.toLowerCase()}/${repo.toLowerCase()}#${number}`;

/**
 * `github:<host>:<owner>/<repo>#<number>`: the PR's locator, what the wire names a PR by. The
 * host is normalized (`normalizeHost`: lowercase, a port kept), the owner and repo lowercased,
 * so every spelling of one PR on one host has one locator, and clients compare it with `===`.
 *
 * Total or absent: undefined, never a throw, for a ref no locator can name (a number past
 * `isLocatablePrNumber`, a name `isValidRepoSegment` refuses, an invalid host). What it returns
 * is exactly what `refFromLocator` reads back to the same host and ref, so no answer carries a
 * locator its own router refuses; a payload whose ref has none goes out without the field.
 */
export const locator = (host: string, ref: PrKeyRef): string | undefined => {
  try {
    const value = spelledLocator(host, ref);
    const back = refFromLocator(value);
    return back !== null &&
      back.host === normalizeHost(host) &&
      back.ref.owner === ref.owner.toLowerCase() &&
      back.ref.repo === ref.repo.toLowerCase() &&
      back.ref.number === ref.number
      ? value
      : undefined;
  } catch {
    return undefined;
  }
};

/** The largest PR number a locator names: nine digits, far past any real PR. */
export const MAX_PR_NUMBER = 999_999_999;

/**
 * Whether `number` is a PR number a locator can name: a positive integer of at most nine digits.
 * `refFromLocator` refuses any other number, so `locator` builds none for one.
 */
const isLocatablePrNumber = (number: number): boolean =>
  Number.isInteger(number) && number >= 1 && number <= MAX_PR_NUMBER;

// The host is everything between the provider and the last `:` before the owner. That split is
// unambiguous: a host may hold `:` (its port) but never `/` or `#`, and an owner or repo never
// holds `:`, `/` or `#`, so the last `:` in the string is the one before the owner. The number
// is digits with no leading zero (one PR, one spelling), checked by `isLocatablePrNumber`.
const LOCATOR = /^github:(.+):([^:/#]+)\/([^:/#]+)#([1-9]\d*)$/;

/** What a locator names: the host it is on and the PR there. */
export interface LocatedRef {
  host: string;
  ref: PrKeyRef;
}

/**
 * The host and PR a locator names, or null for anything `locator` would not have built: another
 * provider, a host or name spelled other than its normalized form, a segment purr refuses
 * (`isValidRepoSegment`), or a number that is not a plain positive integer. Never throws.
 */
export const refFromLocator = (value: string): LocatedRef | null => {
  const match = LOCATOR.exec(value);
  if (!match) return null;
  const [, host = "", owner = "", repo = "", digits = ""] = match;
  if (!isValidHost(host) || normalizeHost(host) !== host) return null;
  for (const segment of [owner, repo]) {
    if (!isValidRepoSegment(segment) || segment !== segment.toLowerCase()) return null;
  }
  const number = Number(digits);
  if (!isLocatablePrNumber(number)) return null;
  return { host, ref: { owner, repo, number } };
};

/**
 * `github:<host>:<owner>/<repo>/stack:<number>`: the opaque name of a GitHub stack, what a client
 * groups a stack's tabs by and remembers a collapsed stack under. Spelled like a locator (host
 * normalized, owner and repo lowercased) with the stack's number in place of the PR's; undefined
 * when the repo has no locator (`locator`) or the number is not a plain positive integer.
 */
export const stackKey = (
  host: string,
  repo: { owner: string; repo: string },
  stackNumber: number,
): string | undefined => {
  const located = locator(host, { ...repo, number: 1 });
  if (located === undefined || !isLocatablePrNumber(stackNumber)) return undefined;
  return `${located.slice(0, -"#1".length)}/stack:${stackNumber}`;
};
