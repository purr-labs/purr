// The locator of a change a local provider serves, `<provider>:local:<name>#<number>`, in one
// place: its spelling, its parse, and the grammars of its parts. GitHub's locator lives with
// GitHub's keys (`github/prKeys.ts`); the two never read each other's strings, because a local
// locator's second field is always `local` and no GitHub host is.
//
// The provider and the name become directory names under the provider's namespace, so their
// grammars are path-safe: lowercase letters, digits and `-` (and `_` in a name), never empty,
// never `.` or `..`, never a separator.

/** A provider's name: what its locators start with. `github` is GitHub's and never a local one. */
const PROVIDER_NAME = /^[a-z][a-z0-9-]{0,31}$/;

/** A change's name within its provider (a sandbox, a repository): path-safe, as the provider is. */
const CHANGE_NAME = /^[a-z0-9][a-z0-9_-]{0,63}$/;

/** The field every local locator holds second, where a GitHub locator holds its host. */
const LOCAL_FIELD = "local";

/** The provider name GitHub's locators carry, reserved. */
const RESERVED = "github";

/** Whether `name` can be a local provider's name: the grammar, and not GitHub's. */
export const isLocalProviderName = (name: string): boolean =>
  PROVIDER_NAME.test(name) && name !== RESERVED;

/** Whether `name` can be a change's name within a local provider. */
export const isLocalChangeName = (name: string): boolean => CHANGE_NAME.test(name);

/** The largest change number a locator spells: nine digits. */
const MAX_CHANGE_NUMBER = 999_999_999;

/** Whether `number` can be a local change's number, as a locator spells it. */
export const isLocalChangeNumber = (number: number): boolean =>
  Number.isSafeInteger(number) && number >= 1 && number <= MAX_CHANGE_NUMBER;

/** The parts a local locator names. */
export interface LocalLocatorParts {
  provider: string;
  name: string;
  number: number;
}

// A number is spelled without a leading zero; its range is `isLocalChangeNumber`'s.
const LOCAL_LOCATOR = /^([^:]+):local:([^:#]+)#([1-9]\d*)$/;

/**
 * The parts `value` names, or null for anything `localLocator` would not have built: another
 * shape, a provider, name or number outside its grammar, GitHub's provider name, a number with a
 * leading zero. A locator it accepts is its canonical spelling (one change, one spelling), so a
 * reader keeps the text it accepted.
 */
export const parseLocalLocator = (value: string): LocalLocatorParts | null => {
  const match = LOCAL_LOCATOR.exec(value);
  if (!match) return null;
  const [, provider = "", name = "", digits = ""] = match;
  const number = Number(digits);
  if (!isLocalChangeNumber(number) || !isLocalProviderName(provider) || !isLocalChangeName(name)) {
    return null;
  }
  return { provider, name, number };
};

/** `<provider>:local:<name>#<number>`; undefined for parts no locator can name. */
export const localLocator = ({ provider, name, number }: LocalLocatorParts): string | undefined =>
  isLocalProviderName(provider) && isLocalChangeName(name) && isLocalChangeNumber(number)
    ? `${provider}:${LOCAL_FIELD}:${name}#${number}`
    : undefined;

// A provider name, `:`, then a field with no `/` before the next `:`. A URL (`https://…`), a
// `host:port/…` and an `owner/repo#n` never match; every locator, GitHub's or a local one, does.
const LOCATOR_SHAPE = /^([a-z][a-z0-9-]*):[^:/]+:/;

/**
 * The provider name of locator-shaped text, or null for text of another shape. Shape only: the
 * locator may still be invalid, or name a provider nobody registered.
 */
export const locatorProvider = (text: string): string | null =>
  LOCATOR_SHAPE.exec(text)?.[1] ?? null;
