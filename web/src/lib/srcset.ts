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

const INTEGER = /^\d+$/;
const FLOAT = /^-?(?:\d+(?:\.\d+)?|\.\d+)(?:[eE][+-]?\d+)?$/;

/**
 * A candidate's descriptor tokens (split on ASCII whitespace outside parentheses) as one
 * descriptor, or null when a browser drops the candidate: an unknown token, a repeated or
 * conflicting one (`1x 2x`, `100w 2x`), a width or height that is no positive integer, a negative
 * density, or a height with no width.
 */
const descriptorOf = (text: string): string | null => {
  const tokens: string[] = [];
  let token = "";
  let inParens = false;
  for (const c of text) {
    if (inParens) {
      token += c;
      if (c === ")") inParens = false;
    } else if (SPACE.test(c)) {
      if (token !== "") tokens.push(token);
      token = "";
    } else {
      token += c;
      if (c === "(") inParens = true;
    }
  }
  if (token !== "") tokens.push(token);
  let width = false;
  let density = false;
  let height = false;
  for (const t of tokens) {
    const value = t.slice(0, -1);
    switch (t.at(-1)) {
      case "w":
        if (width || density || !INTEGER.test(value) || Number(value) === 0) return null;
        width = true;
        break;
      case "x":
        if (width || density || height || !FLOAT.test(value) || Number(value) < 0) return null;
        density = true;
        break;
      case "h":
        if (height || density || !INTEGER.test(value) || Number(value) === 0) return null;
        height = true;
        break;
      default:
        return null;
    }
  }
  if (height && !width) return null;
  return tokens.join(" ");
};

/** The candidates a browser reads from `value`, in order: the ones it would choose among. */
export const parseSrcset = (value: string): SrcsetCandidate[] => {
  const candidates: SrcsetCandidate[] = [];
  let at = 0;
  while (at < value.length) {
    while (at < value.length && (SPACE.test(value[at]!) || value[at] === ",")) at++;
    if (at >= value.length) break;
    const start = at;
    while (at < value.length && !SPACE.test(value[at]!)) at++;
    let url = value.slice(start, at);
    let descriptor: string | null = "";
    if (url.endsWith(",")) {
      // A URL ending in commas ends its candidate, with no descriptor.
      url = url.replace(/,+$/, "");
    } else {
      // The descriptors run to the next comma outside parentheses.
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
      descriptor = descriptorOf(value.slice(from, at));
      at++;
    }
    if (url !== "" && descriptor !== null) candidates.push({ url, descriptor });
  }
  return candidates;
};

/** Candidates as a `srcset` that `parseSrcset` reads back unchanged. */
export const serializeSrcset = (candidates: readonly SrcsetCandidate[]): string =>
  candidates.map((c) => (c.descriptor === "" ? c.url : `${c.url} ${c.descriptor}`)).join(", ");
