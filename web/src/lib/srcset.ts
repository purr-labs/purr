/**
 * A `srcset` read the way a browser reads it (HTML's "parse a srcset attribute"), so what purr
 * checks, judges and keys is the URL the browser would load: a comma inside a URL is part of it,
 * and only a comma after a URL's whitespace (or ending a URL) separates candidates.
 */

/** One candidate: its URL, and its descriptor text (`2x`, `100w`), "" when it has none. */
export interface SrcsetCandidate {
  readonly url: string;
  readonly descriptor: string;
}

const SPACE = /[\t\n\f\r ]/;

export const parseSrcset = (value: string): SrcsetCandidate[] => {
  const candidates: SrcsetCandidate[] = [];
  let at = 0;
  while (at < value.length) {
    while (at < value.length && (SPACE.test(value[at]!) || value[at] === ",")) at++;
    if (at >= value.length) break;
    const start = at;
    while (at < value.length && !SPACE.test(value[at]!)) at++;
    let url = value.slice(start, at);
    let descriptor = "";
    if (url.endsWith(",")) {
      // A URL ending in commas ends its candidate, with no descriptor.
      url = url.replace(/,+$/, "");
    } else {
      // The descriptor runs to the next comma outside parentheses.
      const from = at;
      let inParens = false;
      while (at < value.length) {
        const c = value[at]!;
        if (inParens) {
          if (c === ")") inParens = false;
        } else if (c === "(") {
          inParens = true;
        } else if (c === ",") {
          break;
        }
        at++;
      }
      descriptor = value
        .slice(from, at)
        .trim()
        .split(/[\t\n\f\r ]+/)
        .join(" ");
      at++;
    }
    if (url !== "") candidates.push({ url, descriptor });
  }
  return candidates;
};

/** Candidates as a `srcset` that `parseSrcset` reads back unchanged. */
export const serializeSrcset = (candidates: readonly SrcsetCandidate[]): string =>
  candidates.map((c) => (c.descriptor === "" ? c.url : `${c.url} ${c.descriptor}`)).join(", ");
