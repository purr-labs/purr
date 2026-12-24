// Whole-tree search's prefilter: the plain strings every match of a query
// must contain, as a `git grep -F` expression. JavaScript decides what
// matches (diffSearch.ts verifies every line git grep returns); this only
// narrows which lines reach it. Fixed strings mean the same to every git on
// every platform, unlike a regex dialect. The one rule: a line JS would
// match must always pass the prefilter, so anything this can't vouch for
// widens it (to "every line" at most), never narrows it.
//
// The required strings come from the regex's structure (the approach of
// Russ Cox's "Regular Expression Matching with a Trigram Index", without the
// trigrams): a literal is required, a concatenation requires what each part
// requires, an alternation requires one of its branches, and anything
// optional, repeated from zero, or unknown requires nothing.

import type { AST } from "@eslint-community/regexpp";
import { foldCase, regexAst, type SearchQuery } from "@purr/search-query";

/** What a line must contain: every string of an `and`, one branch of an `or`. */
export type Prefilter =
  | { kind: "all" }
  | { kind: "literal"; text: string }
  | { kind: "and"; of: Prefilter[] }
  | { kind: "or"; of: Prefilter[] };

const ALL: Prefilter = { kind: "all" };

/**
 * The bounds of an exact set: at most `MAX_EXACT` strings, none longer than
 * `MAX_EXACT_LENGTH`. Past them a piece is summarised as a requirement, so
 * no regex (`/a{150000}/`) can grow a string or a set without limit.
 */
const MAX_EXACT = 16;
const MAX_EXACT_LENGTH = 256;
/** The most strings one prefilter may hand to git grep. */
const MAX_LITERALS = 32;

/**
 * What a piece of a regex matches: either exactly one of a few strings
 * (`exact`), or something unknown that must contain `required`.
 */
interface Info {
  exact: string[] | null;
  required: Prefilter;
}

const UNKNOWN: Info = { exact: null, required: ALL };
const EMPTY: Info = { exact: [""], required: ALL };

const literal = (text: string): Prefilter =>
  // An empty string is in every line. A lone surrogate (half of an emoji,
  // which a non-unicode regex can split) has no UTF-8 form to search for.
  text === "" || !text.isWellFormed() ? ALL : { kind: "literal", text };

const and = (parts: Prefilter[]): Prefilter => {
  const of = parts.flatMap((p) => (p.kind === "all" ? [] : p.kind === "and" ? p.of : [p]));
  if (of.length === 0) return ALL;
  return of.length === 1 ? of[0]! : { kind: "and", of };
};

const or = (parts: Prefilter[]): Prefilter => {
  if (parts.length === 0 || parts.some((p) => p.kind === "all")) return ALL;
  const of = parts.flatMap((p) => (p.kind === "or" ? p.of : [p]));
  return of.length === 1 ? of[0]! : { kind: "or", of };
};

const requiredOf = (info: Info): Prefilter =>
  info.exact === null ? info.required : or(info.exact.map(literal));

const cross = (a: readonly string[], b: readonly string[]): string[] =>
  a.flatMap((x) => b.map((y) => x + y));

const longest = (strings: readonly string[]): number =>
  strings.reduce((n, s) => Math.max(n, s.length), 0);

/** Whether `cross(a, b)` stays within the exact-set bounds. */
const joinable = (a: readonly string[], b: readonly string[]): boolean =>
  a.length * b.length <= MAX_EXACT && longest(a) + longest(b) <= MAX_EXACT_LENGTH;

/**
 * A sequence of pieces. Adjacent exact pieces join into a run of whole
 * strings ("Err" + "or" is "Error", not "Err" and "or"); an unknown piece,
 * or one that would take the run past the exact-set bounds, ends the run,
 * which then becomes one of the requirements.
 */
const sequence = (pieces: readonly Info[]): Info => {
  const required: Prefilter[] = [];
  let run: string[] = [""];
  let exact = true;
  for (const piece of pieces) {
    if (piece.exact !== null && joinable(run, piece.exact)) {
      run = cross(run, piece.exact);
      continue;
    }
    exact = false;
    required.push(or(run.map(literal)));
    run = piece.exact ?? [""];
    if (piece.exact === null) required.push(piece.required);
  }
  if (exact) return { exact: run, required: ALL };
  required.push(or(run.map(literal)));
  return { exact: null, required: and(required) };
};

const alternation = (branches: Info[]): Info => {
  if (branches.every((b) => b.exact !== null)) {
    const exact = [...new Set(branches.flatMap((b) => b.exact!))];
    if (exact.length <= MAX_EXACT) return { exact, required: ALL };
  }
  return { exact: null, required: or(branches.map(requiredOf)) };
};

/**
 * Which single characters a prefilter string may hold. git grep runs in the
 * C locale (git.ts `grepAtRev`), where `-i` folds exactly ASCII A–Z. A
 * string may only hold characters JS folds the same way: a non-unicode JS
 * regex's `i` does, for ASCII; JS's substring fold (`foldCase`) also folds a
 * few non-ASCII letters onto ASCII ones (the Kelvin sign onto "k"), so those
 * ASCII letters are left out of a substring query's strings.
 */
interface CharRules {
  ignoreCase: boolean;
  /** ASCII characters some non-ASCII code unit folds onto (substring queries that ignore case only). */
  foldTargets: ReadonlySet<string>;
}

const usable = (char: string, rules: CharRules): boolean => {
  if (char === "\n" || char === "\0") return false;
  if (!rules.ignoreCase) return true;
  if (rules.foldTargets.has(char.toLowerCase())) return false;
  return char.charCodeAt(0) < 0x80 || char.toLowerCase() === char.toUpperCase();
};

const charInfo = (char: string, rules: CharRules): Info =>
  usable(char, rules) ? { exact: [char], required: ALL } : UNKNOWN;

const fromCode = (code: number): string =>
  code <= 0xffff ? String.fromCharCode(code) : String.fromCodePoint(code);

const classInfo = (node: AST.CharacterClass, rules: CharRules): Info => {
  if (node.negate || node.unicodeSets) return UNKNOWN;
  const chars = new Set<string>();
  for (const element of node.elements) {
    if (element.type === "Character") {
      chars.add(fromCode(element.value));
    } else if (element.type === "CharacterClassRange") {
      if (element.max.value - element.min.value >= MAX_EXACT) return UNKNOWN;
      for (let code = element.min.value; code <= element.max.value; code++)
        chars.add(fromCode(code));
    } else {
      return UNKNOWN;
    }
    if (chars.size > MAX_EXACT) return UNKNOWN;
  }
  if (chars.size === 0) return UNKNOWN;
  const infos = [...chars].map((c) => charInfo(c, rules));
  return alternation(infos);
};

const repeat = (info: Info, min: number, max: number): Info => {
  if (max === 0) return EMPTY;
  // Zero copies or several: nothing is required, but it isn't "exactly empty".
  if (min === 0) return UNKNOWN;
  if (info.exact !== null && longest(info.exact) === 0) return EMPTY;
  // Spelled out only when the copies fit the exact-set bounds, checked before
  // building anything.
  if (
    min === max &&
    info.exact !== null &&
    info.exact.length ** min <= MAX_EXACT &&
    longest(info.exact) * min <= MAX_EXACT_LENGTH
  ) {
    return sequence(Array.from({ length: min }, () => info));
  }
  // At least one copy is there, whatever else follows it.
  return { exact: null, required: requiredOf(info) };
};

const alternativesInfo = (alternatives: AST.Alternative[], rules: CharRules): Info =>
  alternation(
    alternatives.map((alternative) =>
      sequence(alternative.elements.map((element) => elementInfo(element, rules))),
    ),
  );

const elementInfo = (node: AST.Element, rules: CharRules): Info => {
  switch (node.type) {
    case "Character":
      return charInfo(fromCode(node.value), rules);
    case "CharacterClass":
      return classInfo(node, rules);
    case "Quantifier":
      return repeat(elementInfo(node.element, rules), node.min, node.max);
    case "CapturingGroup":
      return alternativesInfo(node.alternatives, rules);
    case "Group":
      // `(?i:…)` changes case rules inside; don't vouch for it.
      return node.modifiers ? UNKNOWN : alternativesInfo(node.alternatives, rules);
    case "Assertion":
      // Zero-width: `^`, `$`, `\b`, and lookarounds consume nothing here.
      return EMPTY;
    default:
      // `.`, `\d`/`\w`/`\s`, `\p{…}`, backreferences, set expressions.
      return UNKNOWN;
  }
};

const literalCount = (filter: Prefilter): number =>
  filter.kind === "all"
    ? 0
    : filter.kind === "literal"
      ? 1
      : filter.of.reduce((n, part) => n + literalCount(part), 0);

/** Keeps a prefilter within `MAX_LITERALS` by dropping `and` parts (only ever widening). */
const capped = (filter: Prefilter): Prefilter => {
  if (literalCount(filter) <= MAX_LITERALS) return filter;
  if (filter.kind !== "and") return ALL;
  const kept: Prefilter[] = [];
  let total = 0;
  for (const part of filter.of.toSorted((a, b) => literalCount(a) - literalCount(b))) {
    if (total + literalCount(part) > MAX_LITERALS) break;
    kept.push(part);
    total += literalCount(part);
  }
  return and(kept);
};

let foldTargetsCache: ReadonlySet<string> | null = null;
/** ASCII characters `foldCase` maps some non-ASCII code unit onto. */
const foldTargets = (): ReadonlySet<string> => {
  if (foldTargetsCache) return foldTargetsCache;
  const targets = new Set<string>();
  for (let code = 0x80; code <= 0xffff; code++) {
    const folded = foldCase(`é${String.fromCharCode(code)}`).slice(1);
    if (folded.length === 1 && folded.charCodeAt(0) < 0x80) targets.add(folded);
  }
  foldTargetsCache = targets;
  return targets;
};

/**
 * Whether git grep must ignore case (`-i`) for `query`'s prefilter. The
 * strings `prefilterFor` picks are safe only under this answer.
 */
export const grepIgnoresCase = (query: SearchQuery): boolean =>
  query.kind === "substring" ? !query.matchCase : query.ignoreCase;

/** The strings every line `query` matches must contain, case as `grepIgnoresCase` says. */
export const prefilterFor = (query: SearchQuery): Prefilter => {
  if (query.kind === "substring") {
    const rules: CharRules = query.matchCase
      ? { ignoreCase: false, foldTargets: new Set() }
      : { ignoreCase: true, foldTargets: foldTargets() };
    // By code point, so an emoji's two halves stay one piece.
    const chars = Array.from(query.text);
    return capped(requiredOf(sequence(chars.map((char) => charInfo(char, rules)))));
  }
  // JS compiled it (parseSearchQuery checked); if this parser can't read
  // it, search every line and let JS decide.
  const pattern = regexAst(query.pattern);
  if (pattern === null) return ALL;
  const rules: CharRules = { ignoreCase: query.ignoreCase, foldTargets: new Set() };
  return capped(requiredOf(alternativesInfo(pattern.alternatives, rules)));
};

/** The prefilter as `git grep` pattern arguments (used with `-F`). */
export const grepPatternArgs = (filter: Prefilter): string[] => {
  if (filter.kind === "all") return ["-e", ""];
  if (filter.kind === "literal") return ["-e", filter.text];
  const joiner = filter.kind === "and" ? "--and" : "--or";
  return [
    "(",
    ...filter.of.flatMap((part, i) => [...(i > 0 ? [joiner] : []), ...grepPatternArgs(part)]),
    ")",
  ];
};
