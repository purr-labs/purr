// Finds a place in a Markdown source in its rendered text. The renderer marks each block with its
// lines (`SOURCE_BLOCK_ATTR`), which says which block. Where in the block: the source is parsed
// again with a mark at the place, and that block alone rendered; the mark comes out where the
// place is displayed, or doesn't come out when it isn't (a link's address, a comment).
import {
  markdownBlocksHolding,
  SOURCE_BLOCK_ATTR,
  type PlainMarkdownOptions,
} from "../markdown.ts";
import { artifactBlocks } from "./artifactFind.ts";
import { firstPassing, type DisplayedBlock, type Landing } from "./paneFind.ts";

/** A rendered block: its number in the document, and its lines, from 0, the last one excluded. */
interface SourceBlock {
  readonly element: Element;
  readonly index: number;
  readonly from: number;
  readonly to: number;
}

const sourceBlocksIn = (root: Element): SourceBlock[] =>
  [...root.querySelectorAll(`[${SOURCE_BLOCK_ATTR}]`)].map((element) => {
    const [index = 0, from = -1, to = -1] = (element.getAttribute(SOURCE_BLOCK_ATTR) ?? "")
      .split(" ")
      .map(Number);
    return { element, index, from, to };
  });

/** A character `text` doesn't have, from those no font or syntax knows. */
const unusedCharacter = (text: string): string => {
  let code = 0xe000;
  while (text.includes(String.fromCharCode(code))) code += 1;
  return String.fromCharCode(code);
};

/** `html`'s text as the reader shows it. Nothing in it runs or loads: its document has no window. */
const blocksOfHtml = (html: string): DisplayedBlock[] => {
  const holder = document.implementation.createHTMLDocument("").createElement("div");
  holder.innerHTML = html;
  return artifactBlocks(holder);
};

/** The first of `blocks` whose text comes after the start of `element`. */
const firstAfter = (blocks: readonly DisplayedBlock[], element: Element): number =>
  firstPassing(blocks.length, (i) => {
    const { startContainer } = blocks[i]!.range({ start: 0, end: 1 });
    return (
      (element.compareDocumentPosition(startContainer) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0
    );
  });

/** Which of `blocks` came from the source block `index`: raw HTML may have no element of its own. */
const blocksOf = (
  index: number,
  sources: readonly SourceBlock[],
  blocks: readonly DisplayedBlock[],
): { from: number; to: number } => {
  let first: SourceBlock | null = null;
  let next: SourceBlock | null = null;
  for (const source of sources) {
    if (source.index <= index && source.index >= (first?.index ?? 0)) first = source;
    if (source.index > index && source.index < (next?.index ?? Infinity)) next = source;
  }
  return {
    from: first ? firstAfter(blocks, first.element) : 0,
    to: next ? firstAfter(blocks, next.element) : blocks.length,
  };
};

/** Where the text at `offset` is displayed; null when it isn't. */
const displayedAt = (
  text: string,
  offset: number,
  sources: readonly SourceBlock[],
  blocks: readonly DisplayedBlock[],
  options: PlainMarkdownOptions,
): { block: number; start: number } | null => {
  const mark = unusedCharacter(text);
  const marked = text.slice(0, offset) + mark + text.slice(offset);
  for (const { index, html } of markdownBlocksHolding(marked, mark, options)) {
    const rendered = blocksOfHtml(html);
    const at = rendered.findIndex((block) => block.text.includes(mark));
    if (at === -1) continue;
    const start = rendered[at]!.text.indexOf(mark);
    const wanted = rendered[at]!.text.replace(mark, "");
    if (wanted.trim() === "") continue;
    const after = rendered.slice(at + 1).filter((block) => block.text === wanted).length;
    const { from, to } = blocksOf(index, sources, blocks);
    /** The same one of the blocks that pass, counted from the end, where the next one's begin. */
    const pick = (passes: (text: string) => boolean): number | undefined => {
      const passing: number[] = [];
      for (let i = from; i < to; i++) if (passes(blocks[i]!.text)) passing.push(i);
      return passing.at(-1 - after);
    };
    // A notice in an image's place can stand in the same line.
    const block = pick((shown) => shown === wanted) ?? pick((shown) => shown.includes(wanted));
    if (block !== undefined) return { block, start: blocks[block]!.text.indexOf(wanted) + start };
  }
  return null;
};

/** The block `line` is in, else the nearest one shown. */
const nearestTo = (line: number, sources: readonly SourceBlock[]): SourceBlock | null => {
  const distance = ({ from, to }: SourceBlock): number =>
    line < from ? from - line : Math.max(0, line - to + 1);
  let nearest: SourceBlock | null = null;
  for (const source of sources) {
    // A note written in its reference has no lines of its own.
    if (source.from === -1) continue;
    if (nearest === null || distance(source) < distance(nearest)) nearest = source;
  }
  return nearest;
};

/** All of `element`; of what stands before it while it is hidden (a diagram, for its source). */
const rangeOver = (element: Element): Range => {
  const hidden = element.closest("[hidden]");
  const shown = hidden?.previousElementSibling ?? element;
  const range = shown.ownerDocument.createRange();
  if (shown.childNodes.length > 0) range.selectNodeContents(shown);
  else range.selectNode(shown);
  return range;
};

/**
 * The place at `offset` of `text`, in `root`, which shows `text` rendered with its source blocks
 * and displays `blocks`.
 */
export const markdownPlace = (
  text: string,
  offset: number,
  root: Element,
  blocks: readonly DisplayedBlock[],
  options: PlainMarkdownOptions,
): Landing => {
  const sources = sourceBlocksIn(root);
  const match = displayedAt(text, offset, sources, blocks, options);
  // As the parser counts them, a lone CR ends a line too.
  const line = text.slice(0, offset).match(/\r\n?|\n/g)?.length ?? 0;
  const index = nearestTo(line, sources)?.index;
  const around = (): Range | null => {
    const element =
      index === undefined ? root : root.querySelector(`[${SOURCE_BLOCK_ATTR}^="${index} "]`);
    return element && rangeOver(element);
  };
  const shown = match && blocks[match.block];
  return {
    match,
    origin: shown ? shown.range({ start: match.start, end: shown.text.length }) : around(),
    around,
    item: null,
  };
};
