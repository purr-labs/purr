// What people wrote about a change, as a model is given it: each text in a block of its own that
// says whose it is. Anyone may have written it, so it can neither end its block nor begin one.
import { createHash } from "node:crypto";

import { hasRoom, lineBytes, MAX_LINE_CHARS } from "./tools/repo.ts";
import { answered, refused, type ToolAnswer } from "./tools/tool.ts";

/** The blocks purr puts texts in. None of these names, nor of many, opens or closes one in a text. */
const TAGS = [
  "description",
  "comment",
  "review",
  "commit",
  "commits",
  "artifact",
  "artifacts",
  "diff",
  "stack",
  "files",
] as const;

type Tag = (typeof TAGS)[number];

const TAG = new RegExp(`<(?=\\s*(?:/\\s*)?(?:${TAGS.join("|")})s?\\b)`, "gi");

/** Data in a URL, long enough to be a file and not an example of one. */
const EMBEDDED = /data:[\w.+-]+\/[\w.+-]+(?:;[\w.=+-]+)*,[^\s"')>]{200,}/gi;

const MAX_ATTRIBUTE_CHARS = 300;

/** `text` without what would end a block or begin another, and without files embedded in it. */
export const plain = (text: string): string =>
  text.replace(/\r\n?/g, "\n").replace(EMBEDDED, "[embedded data left out]").replace(TAG, "&lt;");

/** `text` on one line, and never more than the value of an attribute. */
export const oneLine = (text: string, most = MAX_ATTRIBUTE_CHARS): string => {
  const line = text
    // oxlint-disable-next-line no-control-regex -- these are what must not reach the block's head
    .replace(/[\u0000-\u001f\u007f\u2028\u2029"<> ]+/g, " ")
    .trim();
  return line.length > most ? `${cutAt(line, most)}…` : line;
};

/** Where `text` can be cut at `end`, or one before where that would halve a character. */
const cutBefore = (text: string, end: number): number => {
  const last = text.charCodeAt(end - 1);
  return last >= 0xd800 && last <= 0xdbff && text.length > end ? end - 1 : end;
};

const cutAt = (text: string, most: number): string => text.slice(0, cutBefore(text, most));

/** One text with its head, which every page that has some of it repeats. */
export interface Material {
  tag: Tag;
  head: string;
  text: string;
}

export const material = (
  tag: Tag,
  about: Readonly<Record<string, string | undefined>>,
  text: string,
): Material => {
  const attributes = Object.entries(about)
    .filter(([, value]) => value !== undefined && value !== "")
    .map(([name, value]) => ` ${name}="${oneLine(value ?? "")}"`);
  return {
    tag,
    head: `<${tag}${attributes.join("")}`,
    text: plain(text),
  };
};

/** `block` for a prompt. */
export const inFull = ({ tag, head, text }: Material): string => `${head}>\n${text}\n</${tag}>`;

/** `block` with the first `most` characters of its text, then `note`; itself when it has no more. */
export const shortened = (block: Material, most: number, note: string): Material =>
  block.text.length <= most ? block : { ...block, text: `${cutAt(block.text, most)}\n${note}` };

/** A line of a text, or a piece of one: a paragraph is one line, however long. */
interface Piece {
  block: Material;
  from: number;
  to: number;
  isFirst: boolean;
  isLast: boolean;
}

/** The lines of `blocks` as a model is shown them, each found only when it is asked for. */
function* piecesOf(blocks: readonly Material[]): Generator<Piece> {
  for (const block of blocks) {
    const { text } = block;
    let start = 0;
    let isLast = false;
    while (!isLast) {
      const lineEnd = text.indexOf("\n", start);
      const end = lineEnd === -1 ? text.length : lineEnd;
      let from = start;
      do {
        const to = end - from > MAX_LINE_CHARS ? cutBefore(text, from + MAX_LINE_CHARS) : end;
        isLast = lineEnd === -1 && to === end;
        yield { block, from, to, isFirst: from === 0, isLast };
        from = to;
      } while (from < end);
      start = end + 1;
    }
  }
}

const CHANGED =
  "This does not go on from there: the rest of the input is another, or the text has changed " +
  "since. Give the same input as before, or read it from the start, without next.";

/** Tells `blocks` from the same ones with anything in them changed. */
const markOf = (blocks: readonly Material[]): string => {
  const hash = createHash("sha256");
  for (const { head, text } of blocks) hash.update(`${head}\0${text}\0`);
  return hash.digest("hex").slice(0, 12);
};

/**
 * The part of `blocks` that fits in one answer of `most` bytes, after `before`: the first, or the
 * one `next` is for, which the part before it named. Nothing is kept in between, so whoever asks
 * finds them again, and `next` holds only for the very same texts: in others its place is another
 * one. A part is never empty, so that going on always gets further.
 */
export const pageOf = (
  blocks: readonly Material[],
  most: number,
  next?: string,
  before = "",
): ToolAnswer => {
  const [, line = "1", mark = null] = /^(\d{1,9})-([0-9a-f]{12})$/.exec(next ?? "") ?? [];
  if (next !== undefined && mark !== markOf(blocks)) {
    return refused(CHANGED);
  }
  const start = Number(line);
  const shown = before === "" ? [] : [before];
  let size = lineBytes(before);
  let number = 0;
  for (const { block, from, to, isFirst, isLast } of piecesOf(blocks)) {
    number += 1;
    if (number < start) continue;
    const opens = isFirst || number === start;
    // With what it opens and closes, whichever is the last that fits.
    const text = [
      ...(opens ? [`${block.head}${isFirst ? "" : " continued"}>`] : []),
      block.text.slice(from, to),
      ...(isLast ? [`</${block.tag}>`] : []),
    ].join("\n");
    size += lineBytes(text);
    if (number > start && !hasRoom(size, most)) {
      if (!isFirst) shown.push(`</${block.tag}>`);
      shown.push(
        `[More follows. Go on with the same input and next: "${String(number)}-${markOf(blocks)}".]`,
      );
      break;
    }
    shown.push(text);
  }
  return number < start ? refused(CHANGED) : answered(shown.join("\n"));
};
