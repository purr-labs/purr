import type { Token } from "markdown-it";
import { escapeHtml, escapeHtmlWithSwatches, languageForFence } from "@purr/highlight";
import type { DiffFile, DiffHunk, DiffLine, Side } from "@purr/api-types";
import {
  createMarkdownFileRenderer,
  type AlertKind,
  type MarkdownFileOptions,
} from "../markdown.ts";
import { diffBlock, type Segment, type WhitespaceMarks } from "./blockDiff.ts";
import { whitespaceMarks } from "./diff.ts";
import { decodeHtmlText, markRanges, sliceHtml } from "./markRanges.ts";
import { isMermaidFenceInfo } from "./mermaid.ts";
import type { Coverage, WriteBounds } from "./reviewProgress.ts";
import { isLineCovered } from "./reviewProgress.ts";
import type { ResolvedImage } from "./heldImage.ts";
import { sanitizeHtml } from "./sanitizeHtml.ts";

export interface MarkdownSideContext {
  filePath: string;
  rev: string;
  resolveImageUrl?: (repoRelativeOrRawUrl: string) => ResolvedImage;
  resolveLinkUrl?: (repoRelativePath: string, hash: string) => string | null;
}

export type MarkdownBlockKind =
  | "heading"
  | "paragraph"
  | "list"
  | "table"
  | "fence"
  | "blockquote"
  | "alert"
  | "hr"
  | "html";

export type RenderedLineStatus = "unchanged" | "added" | "removed" | "edited";

export interface RenderedTableCell {
  html: string;
  text: string;
  align: string | null;
  isHeader: boolean;
  status: "unchanged" | "added" | "removed" | "edited";
}

export interface RenderedMarkdownLine {
  id: string;
  blockId: string;
  blockKind: MarkdownBlockKind;
  status: RenderedLineStatus;
  /** 1-based inclusive base source line range (including attached blank lines), or null for added lines. */
  leftRange: readonly [number, number] | null;
  /** 1-based inclusive head source line range (including attached blank lines), or null for removed lines. */
  rightRange: readonly [number, number] | null;
  /** 1-based inclusive own content line range (excluding attached blank separator lines). */
  leftOwnRange?: readonly [number, number] | null;
  rightOwnRange?: readonly [number, number] | null;
  /** Changed source lines (`del` on LEFT, `add` on RIGHT) owned by this rendered line. */
  changedLeftLines: readonly number[];
  changedRightLines: readonly number[];
  primarySide: Side;
  primaryLine: number;
  gutterLabel: string;
  /** Heading `id` attribute (`"user-content-..."`) when this line is a heading. */
  headingId?: string | null;
  leftHeadingId?: string | null;
  /** Sanitized HTML for this rendered line in Unified view. */
  unifiedHtml: string;
  /** Sanitized HTML for each side (used by Split view in Part 3). */
  leftHtml: string | null;
  rightHtml: string | null;
  /** Visible plain text of this rendered line (for ⌘F and intraline diffing). */
  plainText: string;
  leftPlainText: string | null;
  rightPlainText: string | null;
  /** Form-change marker when text is paired across a form change ("H2 → H3", "bulleted → numbered", "ts → tsx"). */
  formChange: string | null;
  listMeta?: {
    kind: "bulleted" | "numbered";
    depth: number;
    orderNumber?: number;
    isContinuation?: boolean;
  };
  leftListMeta?: {
    kind: "bulleted" | "numbered";
    depth: number;
    orderNumber?: number;
    isContinuation?: boolean;
  };
  tableMeta?: {
    tableId: string;
    isHeader: boolean;
    isFirstRow: boolean;
    isLastRow: boolean;
    isAfterGap?: boolean;
    colWidthsPct: readonly number[];
    minWidthPx: number;
    leftColWidthsPct?: readonly number[];
    leftMinWidthPx?: number;
    rightColWidthsPct?: readonly number[];
    rightMinWidthPx?: number;
    unifiedCells: readonly RenderedTableCell[];
    leftCells?: readonly RenderedTableCell[];
    rightCells?: readonly RenderedTableCell[];
  };
  fenceMeta?: {
    fenceId: string;
    language: string | null;
    isMermaid?: boolean;
    fullFenceText: string;
    bodyStartLine?: number;
    fenceLineIndex: number;
    codeText: string;
    leftFenceId?: string;
    leftLanguage?: string | null;
    leftIsMermaid?: boolean;
    leftFullFenceText?: string;
    leftBodyStartLine?: number;
    leftFenceLineIndex?: number;
    leftCodeText?: string;
    leftIsFirstLine?: boolean;
    leftIsLastLine?: boolean;
    oldSegments?: readonly Segment[];
    newSegments?: readonly Segment[];
    isFirstLine: boolean;
    isLastLine: boolean;
  };
  quoteMeta?: {
    depth: number;
    alertKind?: AlertKind;
    isAlertTitle?: boolean;
    isFirstLine: boolean;
    isLastLine: boolean;
  };
  leftQuoteMeta?: {
    depth: number;
    alertKind?: AlertKind;
    isAlertTitle?: boolean;
    isFirstLine: boolean;
    isLastLine: boolean;
  };
}

export interface SplitMarkdownRow {
  id: string;
  blockId: string;
  blockKind: MarkdownBlockKind;
  left: RenderedMarkdownLine | null;
  right: RenderedMarkdownLine | null;
  /** True when this row is inside a markdown table and one side is a gap opposite an added/removed row. */
  isTableGap: boolean;
}

export interface RenderedMarkdownBlock {
  id: string;
  kind: MarkdownBlockKind;
  lines: readonly RenderedMarkdownLine[];
  hasChanges: boolean;
}

export interface RenderedMarkdownHunk {
  hunk: DiffHunk;
  startLineIndex: number;
  endLineIndex: number;
}

export interface RenderedSplitMarkdownHunk {
  hunk: DiffHunk;
  startRowIndex: number;
  endRowIndex: number;
}

export interface RenderableFence {
  fenceId: string;
  language: string | null;
  text: string;
}

export interface MarkdownDiffModel {
  blocks: readonly RenderedMarkdownBlock[];
  lines: readonly RenderedMarkdownLine[];
  splitRows: readonly SplitMarkdownRow[];
  hunks: readonly DiffHunk[];
  renderedHunks: readonly RenderedMarkdownHunk[];
  splitHunks: readonly DiffHunk[];
  splitRenderedHunks: readonly RenderedSplitMarkdownHunk[];
  fences: readonly RenderableFence[];
  headingLines: ReadonlyMap<string, RenderedMarkdownLine>;
  leftHeadingLines: ReadonlyMap<string, RenderedMarkdownLine>;
  rightHeadingLines: ReadonlyMap<string, RenderedMarkdownLine>;
  candidateCount: number;
  structureCheckCount: number;
  hunkLookupCount: number;
}

/**
 * The diff's later sanitize pass. It only ever receives a side's already-rendered HTML (inline
 * markup or a table cell, sanitized by the first pass) wrapped in diff markup, so every held key in
 * it was put there by the first pass, which drops any authored one; it is kept. Raw authored HTML
 * must never reach it.
 */
const sanitizeFileHtml = (html: string): string =>
  sanitizeHtml(html, undefined, { mode: "file", keepHeldMarker: true });

export { decodeHtmlText };

/** The URL as written for a URL either side resolved it to (a repository image's carries the
 * side's revision): an image is the same on both sides when it was written the same. */
type ImageIdentity = (resolvedUrl: string) => string;

/**
 * The fragment with each image source (`<img>` and `<source>`, `src` and `srcset`) as written:
 * the two sides compare equal where only their revisions differ.
 */
const asWritten = (html: string, identity: ImageIdentity | undefined): string => {
  if (identity === undefined || !/<(?:img|source)\b/.test(html)) return html;
  const template = document.createElement("template");
  template.innerHTML = html;
  for (const el of template.content.querySelectorAll("img, source")) {
    const src = el.getAttribute("src");
    if (src !== null) el.setAttribute("src", identity(src));
    const srcset = el.getAttribute("srcset");
    if (srcset !== null) {
      const written = srcset.split(",").map((candidate) => {
        const [url = "", ...rest] = candidate.trim().split(/\s+/);
        return [identity(url), ...rest].join(" ");
      });
      el.setAttribute("srcset", written.join(", "));
    }
  }
  return template.innerHTML;
};

/** A fragment's images and picture sources, in order: what an equal-text edit compares. */
const imagesOf = (html: string): string =>
  (html.match(/<(?:img|source)\b[^>]*>/g) ?? []).join("\n");

export const tableRowFindText = (cells: readonly { html: string }[]): string =>
  cells.map((cell) => decodeHtmlText(cell.html)).join("\n");

const wrapSegmentsWithTag = (
  html: string,
  segments: readonly Segment[],
  tag: "del" | "ins",
  className: string,
): string => {
  if (segments.length === 0) return html;
  const marked = markRanges(html, segments, className);
  return marked
    .replaceAll(`<mark class="${className}">`, `<${tag} class="${className}">`)
    .replaceAll("</mark>", `</${tag}>`);
};

const complementSegments = (totalLength: number, changed: readonly Segment[]): Segment[] => {
  const kept: Segment[] = [];
  let cursor = 0;
  for (const seg of changed) {
    const start = Math.max(cursor, Math.min(totalLength, seg.start));
    const end = Math.max(start, Math.min(totalLength, seg.end));
    if (start > cursor) {
      kept.push({ start: cursor, end: start });
    }
    cursor = end;
  }
  if (cursor < totalLength) {
    kept.push({ start: cursor, end: totalLength });
  }
  return kept;
};

/**
 * Composes unified HTML (`<del class="md-intraline-del">` and `<ins class="md-intraline-add">`)
 * and per-side HTML from sanitized inline HTML on `LEFT` and `RIGHT`, passing all outputs
 * through `sanitizeHtml` in `"file"` mode last.
 */
export const composeIntralineHtml = (
  leftInlineHtml: string,
  rightInlineHtml: string,
  whitespace: WhitespaceMarks = "all",
  wrapTag?: {
    leftOpen: string;
    leftClose: string;
    rightOpen: string;
    rightClose: string;
  },
  imageIdentity?: ImageIdentity,
): {
  unifiedHtml: string;
  leftHtml: string;
  rightHtml: string;
  oldSegments: readonly Segment[];
  newSegments: readonly Segment[];
} => {
  const leftPlain = decodeHtmlText(leftInlineHtml);
  const rightPlain = decodeHtmlText(rightInlineHtml);

  const hasInlineTags = leftInlineHtml.includes("<") || rightInlineHtml.includes("<");
  const wrapLeft = (inner: string): string => {
    const wrapped = wrapTag ? `${wrapTag.leftOpen}${inner}${wrapTag.leftClose}` : inner;
    return hasInlineTags ? sanitizeFileHtml(wrapped) : wrapped;
  };
  const wrapRight = (inner: string): string => {
    const wrapped = wrapTag ? `${wrapTag.rightOpen}${inner}${wrapTag.rightClose}` : inner;
    return hasInlineTags ? sanitizeFileHtml(wrapped) : wrapped;
  };

  if (leftPlain === rightPlain) {
    // The same text: one rendering, unless something besides text changed with no text to
    // carry it, or an image changed (the old one must show). Image sources compare as written.
    const leftWritten = asWritten(leftInlineHtml, imageIdentity);
    const rightWritten = asWritten(rightInlineHtml, imageIdentity);
    if (
      leftWritten !== rightWritten &&
      (leftPlain.length === 0 || imagesOf(leftWritten) !== imagesOf(rightWritten))
    ) {
      const delPart = leftInlineHtml ? `<del class="md-intraline-del">${leftInlineHtml}</del>` : "";
      const insPart = rightInlineHtml
        ? `<ins class="md-intraline-add">${rightInlineHtml}</ins>`
        : "";
      return {
        unifiedHtml: wrapRight(`${delPart}${delPart && insPart ? " " : ""}${insPart}`),
        leftHtml: wrapLeft(delPart),
        rightHtml: wrapRight(insPart),
        oldSegments: [],
        newSegments: [],
      };
    }
    return {
      unifiedHtml: wrapRight(rightInlineHtml),
      leftHtml: wrapLeft(leftInlineHtml),
      rightHtml: wrapRight(rightInlineHtml),
      oldSegments: [],
      newSegments: [],
    };
  }

  const diff = diffBlock([leftPlain], [rightPlain], { whitespace });
  let oldSegments: readonly Segment[] = diff.oldMarks[0] ?? [];
  let newSegments: readonly Segment[] = diff.newMarks[0] ?? [];

  if (
    oldSegments.length === 0 &&
    newSegments.length === 0 &&
    leftPlain.trim() !== rightPlain.trim()
  ) {
    oldSegments = leftPlain.length > 0 ? [{ start: 0, end: leftPlain.length }] : [];
    newSegments = rightPlain.length > 0 ? [{ start: 0, end: rightPlain.length }] : [];
    const delPart = leftInlineHtml ? `<del class="md-intraline-del">${leftInlineHtml}</del>` : "";
    const insPart = rightInlineHtml ? `<ins class="md-intraline-add">${rightInlineHtml}</ins>` : "";
    return {
      unifiedHtml: wrapRight(`${delPart}${delPart && insPart ? " " : ""}${insPart}`),
      leftHtml: wrapLeft(delPart),
      rightHtml: wrapRight(insPart),
      oldSegments,
      newSegments,
    };
  }

  const leftMarked = wrapSegmentsWithTag(leftInlineHtml, oldSegments, "del", "md-intraline-del");
  const rightMarked = wrapSegmentsWithTag(rightInlineHtml, newSegments, "ins", "md-intraline-add");

  const oldKept = complementSegments(leftPlain.length, oldSegments);
  const newKept = complementSegments(rightPlain.length, newSegments);

  if (oldKept.length !== newKept.length) {
    const delPieces = oldSegments
      .map((s) => sliceHtml(leftInlineHtml, s.start, s.end))
      .filter(Boolean)
      .map((h) => `<del class="md-intraline-del">${h}</del>`)
      .join(" ");
    const combined = delPieces ? `${delPieces} ${rightMarked}` : rightMarked;
    return {
      unifiedHtml: wrapRight(combined),
      leftHtml: wrapLeft(leftMarked),
      rightHtml: wrapRight(rightMarked),
      oldSegments,
      newSegments,
    };
  }

  let unifiedInline = "";
  const m = oldKept.length;
  for (let i = 0; i <= m; i++) {
    const oldDelStart = i === 0 ? 0 : oldKept[i - 1]!.end;
    const oldDelEnd = i === m ? leftPlain.length : oldKept[i]!.start;
    const newInsStart = i === 0 ? 0 : newKept[i - 1]!.end;
    const newInsEnd = i === m ? rightPlain.length : newKept[i]!.start;

    if (oldDelEnd > oldDelStart) {
      const delSlice = sliceHtml(leftInlineHtml, oldDelStart, oldDelEnd);
      if (delSlice) {
        unifiedInline += `<del class="md-intraline-del">${delSlice}</del>`;
      }
    }
    if (newInsEnd > newInsStart) {
      const insSlice = sliceHtml(rightInlineHtml, newInsStart, newInsEnd);
      if (insSlice) {
        unifiedInline += `<ins class="md-intraline-add">${insSlice}</ins>`;
      }
    }
    if (i < m) {
      const keptSlice = sliceHtml(rightInlineHtml, newKept[i]!.start, newKept[i]!.end);
      if (keptSlice) {
        unifiedInline += keptSlice;
      }
    }
  }

  return {
    unifiedHtml: wrapRight(unifiedInline),
    leftHtml: wrapLeft(leftMarked),
    rightHtml: wrapRight(rightMarked),
    oldSegments,
    newSegments,
  };
};

interface SideLineRaw {
  range: [number, number];
  ownRange: [number, number];
  primaryLine: number;
  headingId?: string | null;
  inlineHtml: string;
  wrapOpen: string;
  wrapClose: string;
  html: string;
  plainText: string;
  formKey: string | null;
  listMeta?: {
    kind: "bulleted" | "numbered";
    depth: number;
    orderNumber?: number;
    isContinuation?: boolean;
  };
  tableRowMeta?: {
    isHeader: boolean;
    cells: { html: string; text: string; align: string | null; isHeader: boolean }[];
  };
  fenceLineMeta?: {
    fenceId: string;
    language: string | null;
    isMermaid: boolean;
    rawInfo: string | null;
    fullFenceText: string;
    bodyStartLine: number;
    fenceLineIndex: number;
    codeText: string;
    isFirstLine: boolean;
    isLastLine: boolean;
  };
  quoteMeta?: {
    depth: number;
    alertKind?: AlertKind;
    isAlertTitle?: boolean;
    isFirstLine: boolean;
    isLastLine: boolean;
  };
}

interface SideBlockRaw {
  kind: MarkdownBlockKind;
  range: [number, number];
  ownRange: [number, number];
  formKey: string | null;
  lines: SideLineRaw[];
  fence?: RenderableFence;
}

const splitSourceLines = (text: string | null): string[] => {
  if (!text) return [];
  const withoutBom = text.startsWith("\uFEFF") ? text.slice(1) : text;
  const lines = withoutBom.split(/\r?\n/);
  if (lines.length > 0 && lines[lines.length - 1] === "" && /\r?\n$/.test(withoutBom)) {
    lines.pop();
  }
  return lines;
};

const toRange1 = (map: [number, number] | null | undefined, fallback = 1): [number, number] => {
  if (!map) return [fallback, fallback];
  const start = map[0] + 1;
  const end = Math.max(start, map[1]);
  return [start, end];
};

const isAlertKind = (value: string): value is AlertKind =>
  value === "note" ||
  value === "tip" ||
  value === "important" ||
  value === "warning" ||
  value === "caution";

const hasAlertTitleMeta = (meta: unknown): boolean =>
  typeof meta === "object" &&
  meta !== null &&
  "isAlertTitle" in meta &&
  Boolean(Reflect.get(meta, "isAlertTitle"));

const findMatchingClose = (
  tokens: readonly Token[],
  openIdx: number,
  openType: string,
  closeType: string,
): number => {
  let depth = 1;
  for (let i = openIdx + 1; i < tokens.length; i++) {
    if (tokens[i]?.type === openType) depth++;
    else if (tokens[i]?.type === closeType) {
      depth--;
      if (depth === 0) return i;
    }
  }
  return tokens.length - 1;
};

const parseSideBlocks = (
  text: string | null,
  sidePrefix: "L" | "R",
  context?: MarkdownSideContext,
  theme?: "light" | "dark",
  changedLinesSet?: ReadonlySet<number>,
  written?: Map<string, string>,
): { blocks: SideBlockRaw[]; fences: RenderableFence[]; sourceLines: string[] } => {
  const sourceLines = splitSourceLines(text);
  if (!text || sourceLines.length === 0) {
    return { blocks: [], fences: [], sourceLines };
  }

  const resolve = context?.resolveImageUrl;
  const fileOptions: MarkdownFileOptions = {
    filePath: context?.filePath,
    theme,
    resolveImageUrl:
      resolve === undefined || written === undefined
        ? resolve
        : (url) => {
            const resolved = resolve(url);
            if (typeof resolved === "string" && !written.has(resolved)) written.set(resolved, url);
            return resolved;
          },
    resolveLinkUrl: context?.resolveLinkUrl,
  };

  const fileRenderer = createMarkdownFileRenderer(fileOptions);
  const tokens = fileRenderer.parse(text);
  const fences: RenderableFence[] = [];
  let fenceCounter = 0;

  const extractListItems = (
    listTokens: readonly Token[],
    listOpenIdx: number,
    listCloseIdx: number,
    listKind: "bulleted" | "numbered",
    depth: number,
    outLines: SideLineRaw[],
    quoteCtx: { depth: number; alertKind?: AlertKind } | null,
  ): void => {
    const openToken = listTokens[listOpenIdx]!;
    let orderNumber = Number.parseInt(String(openToken.attrGet("start") ?? "1"), 10);
    if (!Number.isFinite(orderNumber) || orderNumber < 1) orderNumber = 1;

    let idx = listOpenIdx + 1;
    while (idx < listCloseIdx) {
      const tok = listTokens[idx];
      if (tok?.type !== "list_item_open") {
        idx++;
        continue;
      }
      const itemCloseIdx = findMatchingClose(listTokens, idx, "list_item_open", "list_item_close");
      const itemRange = toRange1(tok.map, 1);
      const currentOrder = listKind === "numbered" ? orderNumber++ : undefined;
      const itemClass = tok.attrGet("class");
      const wrapOpen = `<div class="md-list-item${itemClass ? ` ${escapeHtml(String(itemClass))}` : ""}">`;
      const wrapClose = "</div>";

      // Split direct children of this list_item at any nested list or block element
      const leadInlineParts: string[] = [];
      let leadEndLine = itemRange[0];
      let seenNestedBlock = false;
      let markerAssigned = false;
      const itemStartOutIdx = outLines.length;

      const flushLead = (nestedStartLine: number): void => {
        if (seenNestedBlock) return;
        seenNestedBlock = true;
        if (leadInlineParts.length === 0) return;
        markerAssigned = true;
        const computedLeadEnd = Math.max(itemRange[0], Math.min(leadEndLine, nestedStartLine));
        const leadRange: [number, number] = [itemRange[0], computedLeadEnd];
        const inlineHtml = leadInlineParts.join(" ");
        const html = `${wrapOpen}${inlineHtml}${wrapClose}`;
        outLines.push({
          range: [...leadRange],
          ownRange: [...leadRange],
          primaryLine: leadRange[0],
          inlineHtml,
          wrapOpen,
          wrapClose,
          html,
          plainText: decodeHtmlText(inlineHtml),
          formKey: listKind,
          listMeta: {
            kind: listKind,
            depth,
            ...(currentOrder !== undefined ? { orderNumber: currentOrder } : {}),
          },
          ...(quoteCtx
            ? {
                quoteMeta: {
                  depth: quoteCtx.depth,
                  ...(quoteCtx.alertKind ? { alertKind: quoteCtx.alertKind } : {}),
                  isFirstLine: false,
                  isLastLine: false,
                },
              }
            : {}),
        });
      };

      let childIdx = idx + 1;
      while (childIdx < itemCloseIdx) {
        const child = listTokens[childIdx]!;
        if (child.type === "bullet_list_open" || child.type === "ordered_list_open") {
          const closeType =
            child.type === "bullet_list_open" ? "bullet_list_close" : "ordered_list_close";
          const nestedCloseIdx = findMatchingClose(listTokens, childIdx, child.type, closeType);
          const nestedStart = child.map ? child.map[0] : itemRange[0];
          flushLead(nestedStart);

          const beforeNestedIdx = outLines.length;
          extractListItems(
            listTokens,
            childIdx,
            nestedCloseIdx,
            child.type === "ordered_list_open" ? "numbered" : "bulleted",
            depth + 1,
            outLines,
            quoteCtx,
          );
          if (!markerAssigned && outLines.length > beforeNestedIdx) {
            markerAssigned = true;
            const firstNested = outLines[beforeNestedIdx]!;
            if (firstNested.range[0] > itemRange[0]) {
              firstNested.range = [itemRange[0], Math.max(itemRange[0], firstNested.range[1])];
            }
            if (firstNested.ownRange[0] > itemRange[0]) {
              firstNested.ownRange = [
                itemRange[0],
                Math.max(itemRange[0], firstNested.ownRange[1]),
              ];
              firstNested.primaryLine = firstNested.ownRange[0];
            }
          }
          childIdx = nestedCloseIdx + 1;
          continue;
        }

        if (child.type === "paragraph_open") {
          const childEndIdx = findMatchingClose(
            listTokens,
            childIdx,
            "paragraph_open",
            "paragraph_close",
          );
          const childRange = toRange1(child.map, itemRange[0]);
          const inlineTok = listTokens[childIdx + 1];
          const childInlineHtml = fileRenderer.renderInline(inlineTok);

          if (!seenNestedBlock) {
            if (childInlineHtml) leadInlineParts.push(childInlineHtml);
            leadEndLine = Math.max(leadEndLine, childRange[1]);
          } else {
            // Post-subblock continuation paragraph line (or first row if preceding block was empty)
            const attachMarker = !markerAssigned;
            if (attachMarker) {
              markerAssigned = true;
              if (childRange[0] > itemRange[0]) childRange[0] = itemRange[0];
            }
            const contWrapOpen = attachMarker
              ? wrapOpen
              : `<div class="md-list-item md-list-continuation">`;
            const contWrapClose = "</div>";
            const html = `${contWrapOpen}${childInlineHtml}${contWrapClose}`;
            outLines.push({
              range: [...childRange],
              ownRange: [...childRange],
              primaryLine: childRange[0],
              inlineHtml: childInlineHtml,
              wrapOpen: contWrapOpen,
              wrapClose: contWrapClose,
              html,
              plainText: decodeHtmlText(childInlineHtml),
              formKey: listKind,
              listMeta: attachMarker
                ? {
                    kind: listKind,
                    depth,
                    ...(currentOrder !== undefined ? { orderNumber: currentOrder } : {}),
                  }
                : {
                    kind: listKind,
                    depth,
                    isContinuation: true,
                  },
              ...(quoteCtx
                ? {
                    quoteMeta: {
                      depth: quoteCtx.depth,
                      ...(quoteCtx.alertKind ? { alertKind: quoteCtx.alertKind } : {}),
                      isFirstLine: false,
                      isLastLine: false,
                    },
                  }
                : {}),
            });
          }

          childIdx = childEndIdx + 1;
          continue;
        }

        // Direct non-paragraph block child inside list_item (fence, code_block, table, blockquote, html_block, etc.):
        // extract through the single shared `extractBlocksInRange` path and carry list indentation metadata.
        let childEndIdx = childIdx;
        if (child.type.endsWith("_open")) {
          const closeType = child.type.replace(/_open$/, "_close");
          childEndIdx = findMatchingClose(listTokens, childIdx, child.type, closeType);
        }
        const nestedStart = child.map ? child.map[0] : itemRange[0];
        flushLead(nestedStart);
        const nestedBlocks = extractBlocksInRange(childIdx, childEndIdx + 1, quoteCtx);
        for (const nb of nestedBlocks) {
          for (const nl of nb.lines) {
            const attachMarker = !markerAssigned;
            if (attachMarker) {
              markerAssigned = true;
              if (nl.range[0] > itemRange[0]) {
                nl.range = [itemRange[0], Math.max(itemRange[0], nl.range[1])];
              }
              if (nl.ownRange[0] > itemRange[0]) {
                nl.ownRange = [itemRange[0], Math.max(itemRange[0], nl.ownRange[1])];
                nl.primaryLine = nl.ownRange[0];
              }
            }
            outLines.push({
              ...nl,
              listMeta: nl.listMeta
                ? {
                    ...nl.listMeta,
                    depth: depth + 1 + nl.listMeta.depth,
                  }
                : attachMarker
                  ? {
                      kind: listKind,
                      depth,
                      ...(currentOrder !== undefined ? { orderNumber: currentOrder } : {}),
                    }
                  : {
                      kind: listKind,
                      depth,
                      isContinuation: true,
                    },
            });
          }
        }
        childIdx = childEndIdx + 1;
      }

      if (!seenNestedBlock || outLines.length === itemStartOutIdx) {
        const inlineHtml = leadInlineParts.join(" ");
        const html = `${wrapOpen}${inlineHtml}${wrapClose}`;
        const ownEnd =
          leadInlineParts.length > 0 ? Math.max(itemRange[0], leadEndLine) : itemRange[1];
        const ownRange: [number, number] = [itemRange[0], ownEnd];
        const fullRange: [number, number] = [itemRange[0], Math.max(ownEnd, itemRange[1])];
        outLines.push({
          range: [...fullRange],
          ownRange: [...ownRange],
          primaryLine: ownRange[0],
          inlineHtml,
          wrapOpen,
          wrapClose,
          html,
          plainText: decodeHtmlText(inlineHtml),
          formKey: listKind,
          listMeta: {
            kind: listKind,
            depth,
            ...(currentOrder !== undefined ? { orderNumber: currentOrder } : {}),
          },
          ...(quoteCtx
            ? {
                quoteMeta: {
                  depth: quoteCtx.depth,
                  ...(quoteCtx.alertKind ? { alertKind: quoteCtx.alertKind } : {}),
                  isFirstLine: false,
                  isLastLine: false,
                },
              }
            : {}),
        });
      }

      idx = itemCloseIdx + 1;
    }
  };

  const extractBlocksInRange = (
    startIdx: number,
    endIdx: number,
    quoteCtx: { depth: number; alertKind?: AlertKind } | null,
  ): SideBlockRaw[] => {
    const rangeBlocks: SideBlockRaw[] = [];
    let i = startIdx;

    while (i < endIdx) {
      const token = tokens[i]!;

      if (token.type === "heading_open") {
        const closeIdx = findMatchingClose(tokens, i, "heading_open", "heading_close");
        const inlineToken = tokens[i + 1];
        const range = toRange1(token.map, 1);
        const tag = token.tag || "h2";
        const idAttr = token.attrGet("id");
        const headingId = idAttr !== null ? String(idAttr) : null;
        const wrapOpen = `<${tag}${headingId ? ` id="${escapeHtml(headingId)}"` : ""}>`;
        const wrapClose = `</${tag}>`;
        const inlineHtml = fileRenderer.renderInline(inlineToken);
        const html = `${wrapOpen}${inlineHtml}${wrapClose}`;
        const formKey = tag.toUpperCase();
        rangeBlocks.push({
          kind: "heading",
          range: [...range],
          ownRange: [...range],
          formKey,
          lines: [
            {
              range: [...range],
              ownRange: [...range],
              primaryLine: range[0],
              headingId,
              inlineHtml,
              wrapOpen,
              wrapClose,
              html,
              plainText: decodeHtmlText(inlineHtml),
              formKey,
              ...(quoteCtx
                ? {
                    quoteMeta: {
                      depth: quoteCtx.depth,
                      ...(quoteCtx.alertKind ? { alertKind: quoteCtx.alertKind } : {}),
                      isFirstLine: false,
                      isLastLine: false,
                    },
                  }
                : {}),
            },
          ],
        });
        i = closeIdx + 1;
        continue;
      }

      if (token.type === "paragraph_open") {
        const closeIdx = findMatchingClose(tokens, i, "paragraph_open", "paragraph_close");
        const inlineToken = tokens[i + 1];
        const range = toRange1(token.map, 1);
        const isAlertTitle = hasAlertTitleMeta(token.meta);
        const wrapOpen = isAlertTitle ? '<p class="markdown-alert-title">' : "<p>";
        const wrapClose = "</p>";
        const inlineHtml = fileRenderer.renderInline(inlineToken);
        const html = `${wrapOpen}${inlineHtml}${wrapClose}`;
        rangeBlocks.push({
          kind: "paragraph",
          range: [...range],
          ownRange: [...range],
          formKey: null,
          lines: [
            {
              range: [...range],
              ownRange: [...range],
              primaryLine: range[0],
              inlineHtml,
              wrapOpen,
              wrapClose,
              html,
              plainText: decodeHtmlText(inlineHtml),
              formKey: null,
              ...(quoteCtx
                ? {
                    quoteMeta: {
                      depth: quoteCtx.depth,
                      ...(quoteCtx.alertKind ? { alertKind: quoteCtx.alertKind } : {}),
                      ...(isAlertTitle ? { isAlertTitle: true } : {}),
                      isFirstLine: false,
                      isLastLine: false,
                    },
                  }
                : {}),
            },
          ],
        });
        i = closeIdx + 1;
        continue;
      }

      if (token.type === "hr") {
        const range = toRange1(token.map, 1);
        rangeBlocks.push({
          kind: "hr",
          range: [...range],
          ownRange: [...range],
          formKey: null,
          lines: [
            {
              range: [...range],
              ownRange: [...range],
              primaryLine: range[0],
              inlineHtml: "<hr>",
              wrapOpen: "",
              wrapClose: "",
              html: "<hr>",
              plainText: "---",
              formKey: null,
              ...(quoteCtx
                ? {
                    quoteMeta: {
                      depth: quoteCtx.depth,
                      ...(quoteCtx.alertKind ? { alertKind: quoteCtx.alertKind } : {}),
                      isFirstLine: false,
                      isLastLine: false,
                    },
                  }
                : {}),
            },
          ],
        });
        i += 1;
        continue;
      }

      if (token.type === "fence" || token.type === "code_block") {
        const range = toRange1(token.map, 1);
        const rawInfo = (token.info ?? "").trim().split(/\s+/)[0] || null;
        const language = languageForFence(token.info ?? "");
        const isMermaid = isMermaidFenceInfo(token.info ?? "");
        const fenceId = `${sidePrefix}-fence-${fenceCounter++}`;
        const fullFenceText = token.content;
        fences.push({ fenceId, language, text: fullFenceText });

        const rawCodeLines = splitSourceLines(fullFenceText);
        const codeLines = rawCodeLines.length > 0 ? rawCodeLines : [""];
        const isFenced = token.type === "fence";
        const totalCodeLines = codeLines.length;
        const start1 = range[0];
        const end1 = range[1];

        const fenceLines: SideLineRaw[] = codeLines.map((codeText, idx) => {
          let lineRange: [number, number];
          if (!isFenced || totalCodeLines === 1) {
            lineRange =
              totalCodeLines === 1
                ? [start1, end1]
                : [
                    Math.min(end1, start1 + idx),
                    idx === totalCodeLines - 1 ? end1 : Math.min(end1, start1 + idx),
                  ];
          } else if (idx === 0) {
            lineRange = [start1, Math.min(end1, start1 + 1)];
          } else if (idx === totalCodeLines - 1) {
            lineRange = [Math.min(end1, start1 + idx + 1), end1];
          } else {
            const ln = Math.min(end1, start1 + idx + 1);
            lineRange = [ln, ln];
          }
          const escaped =
            language !== null || isMermaid
              ? escapeHtml(codeText)
              : escapeHtmlWithSwatches(codeText);
          const wrapOpen = '<pre><code class="hl-fence">';
          const wrapClose = "</code></pre>";
          return {
            range: [...lineRange],
            ownRange: [...lineRange],
            primaryLine: lineRange[0],
            inlineHtml: escaped,
            wrapOpen,
            wrapClose,
            html: `${wrapOpen}${escaped}${wrapClose}`,
            plainText: codeText,
            formKey: idx === 0 ? (rawInfo ?? "plain") : null,
            fenceLineMeta: {
              fenceId,
              language,
              isMermaid,
              rawInfo,
              fullFenceText,
              bodyStartLine: start1 + 1,
              fenceLineIndex: idx,
              codeText,
              isFirstLine: idx === 0,
              isLastLine: idx === totalCodeLines - 1,
            },
            ...(quoteCtx
              ? {
                  quoteMeta: {
                    depth: quoteCtx.depth,
                    ...(quoteCtx.alertKind ? { alertKind: quoteCtx.alertKind } : {}),
                    isFirstLine: false,
                    isLastLine: false,
                  },
                }
              : {}),
          };
        });

        rangeBlocks.push({
          kind: "fence",
          range: [...range],
          ownRange: [...range],
          formKey: rawInfo ?? "plain",
          lines: fenceLines,
          fence: { fenceId, language, text: fullFenceText },
        });
        i += 1;
        continue;
      }

      if (token.type === "bullet_list_open" || token.type === "ordered_list_open") {
        const closeType =
          token.type === "bullet_list_open" ? "bullet_list_close" : "ordered_list_close";
        const closeIdx = findMatchingClose(tokens, i, token.type, closeType);
        const range = toRange1(token.map, 1);
        const listKind = token.type === "ordered_list_open" ? "numbered" : "bulleted";
        const listLines: SideLineRaw[] = [];
        extractListItems(tokens, i, closeIdx, listKind, 0, listLines, quoteCtx);
        if (listLines.length > 0) {
          rangeBlocks.push({
            kind: "list",
            range: [...range],
            ownRange: [...range],
            formKey: listKind,
            lines: listLines,
          });
        }
        i = closeIdx + 1;
        continue;
      }

      if (token.type === "table_open") {
        const closeIdx = findMatchingClose(tokens, i, "table_open", "table_close");
        const range = toRange1(token.map, 1);
        const tableLines: SideLineRaw[] = [];
        let inThead = false;
        let trIdx = i + 1;
        while (trIdx < closeIdx) {
          const tok = tokens[trIdx]!;
          if (tok.type === "thead_open") inThead = true;
          else if (tok.type === "thead_close") inThead = false;
          else if (tok.type === "tr_open") {
            const trCloseIdx = findMatchingClose(tokens, trIdx, "tr_open", "tr_close");
            const rowRange = toRange1(tok.map, range[0]);
            if (inThead && rowRange[1] === rowRange[0] && range[1] >= rowRange[0] + 1) {
              // Include the `| --- | --- |` delimiter line in the header row's source range
              rowRange[1] = rowRange[0] + 1;
            }
            const cells: {
              html: string;
              text: string;
              align: string | null;
              isHeader: boolean;
            }[] = [];
            let cIdx = trIdx + 1;
            while (cIdx < trCloseIdx) {
              const cTok = tokens[cIdx]!;
              if (cTok.type === "th_open" || cTok.type === "td_open") {
                const isHeader = cTok.type === "th_open";
                const cCloseType = isHeader ? "th_close" : "td_close";
                const cCloseIdx = findMatchingClose(tokens, cIdx, cTok.type, cCloseType);
                const styleVal = String(cTok.attrGet("style") ?? "");
                const alignMatch = /text-align:\s*(\w+)/i.exec(styleVal);
                const rawAlign = cTok.attrGet("align");
                const align =
                  (rawAlign !== null ? String(rawAlign) : null) ?? alignMatch?.[1] ?? null;
                const inlineTok = tokens[cIdx + 1];
                const cellHtml = fileRenderer.renderInline(inlineTok);
                cells.push({
                  html: cellHtml,
                  text: decodeHtmlText(cellHtml),
                  align,
                  isHeader,
                });
                cIdx = cCloseIdx + 1;
              } else {
                cIdx++;
              }
            }
            const plainText = cells.map((c) => c.text).join("\n");
            const cellsHtml = cells
              .map((c) => {
                const tag = c.isHeader ? "th" : "td";
                const alignAttr = c.align ? ` align="${escapeHtml(c.align)}"` : "";
                return `<${tag}${alignAttr}>${c.html}</${tag}>`;
              })
              .join("");
            const html = `<table><tbody><tr>${cellsHtml}</tr></tbody></table>`;
            tableLines.push({
              range: [...rowRange],
              ownRange: [...rowRange],
              primaryLine: rowRange[0],
              inlineHtml: cellsHtml,
              wrapOpen: "",
              wrapClose: "",
              html,
              plainText,
              formKey: null,
              tableRowMeta: {
                isHeader: inThead,
                cells,
              },
              ...(quoteCtx
                ? {
                    quoteMeta: {
                      depth: quoteCtx.depth,
                      ...(quoteCtx.alertKind ? { alertKind: quoteCtx.alertKind } : {}),
                      isFirstLine: false,
                      isLastLine: false,
                    },
                  }
                : {}),
            });
            trIdx = trCloseIdx + 1;
            continue;
          }
          trIdx++;
        }
        if (tableLines.length > 0) {
          rangeBlocks.push({
            kind: "table",
            range: [...range],
            ownRange: [...range],
            formKey: null,
            lines: tableLines,
          });
        }
        i = closeIdx + 1;
        continue;
      }

      if (token.type === "blockquote_open" || token.type === "alert_open") {
        const isAlert = token.type === "alert_open";
        const closeType = isAlert ? "alert_close" : "blockquote_close";
        const closeIdx = findMatchingClose(tokens, i, token.type, closeType);
        const range = toRange1(token.map, 1);
        const alertKind = isAlert && isAlertKind(token.info) ? token.info : quoteCtx?.alertKind;
        const nextQuoteCtx = {
          depth: (quoteCtx?.depth ?? 0) + (isAlert ? 0 : 1) || 1,
          ...(alertKind ? { alertKind } : {}),
        };
        const nestedBlocks = extractBlocksInRange(i + 1, closeIdx, nextQuoteCtx);
        const quoteLines = nestedBlocks.flatMap((b) => b.lines);

        if (quoteLines.length > 0) {
          const firstQuoteMeta = quoteLines[0]!.quoteMeta;
          if (firstQuoteMeta) firstQuoteMeta.isFirstLine = true;
          const lastQuoteMeta = quoteLines[quoteLines.length - 1]!.quoteMeta;
          if (lastQuoteMeta) {
            lastQuoteMeta.isLastLine = true;
          }
          rangeBlocks.push({
            kind: isAlert ? "alert" : "blockquote",
            range: [...range],
            ownRange: [...range],
            formKey: alertKind ?? "quote",
            lines: quoteLines,
          });
        }
        i = closeIdx + 1;
        continue;
      }

      if (token.type === "html_block") {
        const range = toRange1(token.map, 1);
        const rendered = fileRenderer.sanitizeRaw(token.content);
        const hasChange =
          changedLinesSet !== undefined &&
          Array.from({ length: range[1] - range[0] + 1 }, (_, k) => range[0] + k).some((ln) =>
            changedLinesSet.has(ln),
          );
        if (rendered || hasChange) {
          const rawSource = sourceLines.slice(range[0] - 1, range[1]).join("\n");
          const wrapOpen = rendered ? "" : '<code class="md-source-meta">';
          const wrapClose = rendered ? "" : "</code>";
          const inlineHtml = rendered || escapeHtml(rawSource);
          const html = `${wrapOpen}${inlineHtml}${wrapClose}`;
          const plainText = rendered ? decodeHtmlText(rendered) || rawSource : rawSource;
          rangeBlocks.push({
            kind: "html",
            range: [...range],
            ownRange: [...range],
            formKey: rendered ? null : "source-meta",
            lines: [
              {
                range: [...range],
                ownRange: [...range],
                primaryLine: range[0],
                inlineHtml,
                wrapOpen,
                wrapClose,
                html,
                plainText,
                formKey: rendered ? null : "source-meta",
                ...(quoteCtx
                  ? {
                      quoteMeta: {
                        depth: quoteCtx.depth,
                        ...(quoteCtx.alertKind ? { alertKind: quoteCtx.alertKind } : {}),
                        isFirstLine: false,
                        isLastLine: false,
                      },
                    }
                  : {}),
              },
            ],
          });
        }
        i += 1;
        continue;
      }

      i += 1;
    }

    return rangeBlocks;
  };

  const blocks = extractBlocksInRange(0, tokens.length, null);

  // Post-pass for total source-line coverage (Review Focus #2 & Finding #5):
  // 1. Any uncovered non-blank line (such as a `[ref]: url` link reference definition or
  //    standalone HTML comment) emits a `.md-source-meta` block at its source line position.
  const covered = new Uint8Array(sourceLines.length + 1);
  for (const b of blocks) {
    for (const l of b.lines) {
      for (let ln = l.range[0]; ln <= l.range[1] && ln <= sourceLines.length; ln++) {
        covered[ln] = 1;
      }
    }
  }

  for (let ln = 1; ln <= sourceLines.length; ln++) {
    if (covered[ln]) continue;
    const rawText = sourceLines[ln - 1] ?? "";
    const trimmed = rawText.trim();
    const isLinkDef = /^\[[^\]]+\]:/.test(trimmed);
    const isChanged = changedLinesSet?.has(ln) ?? false;
    if (trimmed.length > 0 && (isLinkDef || isChanged)) {
      const wrapOpen = '<code class="md-source-meta">';
      const wrapClose = "</code>";
      const inlineHtml = escapeHtml(rawText);
      const html = `${wrapOpen}${inlineHtml}${wrapClose}`;
      blocks.push({
        kind: "html",
        range: [ln, ln],
        ownRange: [ln, ln],
        formKey: "source-meta",
        lines: [
          {
            range: [ln, ln],
            ownRange: [ln, ln],
            primaryLine: ln,
            inlineHtml,
            wrapOpen,
            wrapClose,
            html,
            plainText: rawText,
            formKey: "source-meta",
          },
        ],
      });
      covered[ln] = 1;
    }
  }

  blocks.sort((a, b) => a.range[0] - b.range[0] || a.range[1] - b.range[1]);

  // 2. Attach ALL remaining uncovered source lines 1..sourceLines.length (changed and unchanged
  //    blank separator lines alike, Finding #5) to an adjacent rendered line on this side while
  //    preserving each line's `ownRange` and `primaryLine`.
  const allLines: SideLineRaw[] = blocks.flatMap((b) => b.lines);
  if (allLines.length === 0 && sourceLines.length > 0) {
    const rawText = sourceLines.join("\n");
    const wrapOpen = '<code class="md-source-meta">';
    const wrapClose = "</code>";
    const inlineHtml = escapeHtml(rawText);
    const lineObj: SideLineRaw = {
      range: [1, sourceLines.length],
      ownRange: [1, sourceLines.length],
      primaryLine: 1,
      inlineHtml,
      wrapOpen,
      wrapClose,
      html: `${wrapOpen}${inlineHtml}${wrapClose}`,
      plainText: rawText,
      formKey: "source-meta",
    };
    blocks.push({
      kind: "html",
      range: [1, sourceLines.length],
      ownRange: [1, sourceLines.length],
      formKey: "source-meta",
      lines: [lineObj],
    });
  } else if (allLines.length > 0) {
    const lineHasChange = (l: SideLineRaw): boolean => {
      if (!changedLinesSet) return false;
      for (let k = l.ownRange[0]; k <= l.ownRange[1]; k++) {
        if (changedLinesSet.has(k)) return true;
      }
      return false;
    };

    // Leading uncovered lines before the first rendered line
    if (allLines[0]!.range[0] > 1) {
      allLines[0]!.range[0] = 1;
    }

    // Gaps between consecutive rendered lines
    for (let k = 0; k < allLines.length - 1; k++) {
      const prev = allLines[k]!;
      const next = allLines[k + 1]!;
      if (prev.range[1] + 1 >= next.range[0]) continue;
      const gapStart = prev.range[1] + 1;
      const gapEnd = next.range[0] - 1;
      const prevChanged = lineHasChange(prev);
      const nextChanged = lineHasChange(next);
      const gapHasChange =
        changedLinesSet !== undefined &&
        Array.from({ length: gapEnd - gapStart + 1 }, (_, d) => gapStart + d).some((ln) =>
          changedLinesSet.has(ln),
        );

      if (gapHasChange && !prevChanged && nextChanged) {
        next.range[0] = gapStart;
      } else {
        prev.range[1] = gapEnd;
      }
    }

    // Trailing uncovered lines after the last rendered line
    const lastLine = allLines[allLines.length - 1]!;
    if (lastLine.range[1] < sourceLines.length) {
      lastLine.range[1] = sourceLines.length;
    }

    for (const b of blocks) {
      if (b.lines.length > 0) {
        b.range = [b.lines[0]!.range[0], b.lines[b.lines.length - 1]!.range[1]];
      }
    }
  }

  return { blocks, fences, sourceLines };
};

interface DiffAlignment {
  changedLeft: Set<number>;
  changedRight: Set<number>;
  delByLine: Map<number, DiffLine>;
  addByLine: Map<number, DiffLine>;
  /** Exact unchanged line pairs: leftLine -> rightLine. */
  leftToRightUnchanged: Map<number, number>;
  /** Change group ID (0..G-1) per changed line on each side. */
  leftChangeGroup: Map<number, number>;
  rightChangeGroup: Map<number, number>;
}

const buildDiffAlignment = (
  file: DiffFile,
  leftTotal: number,
  rightTotal: number,
): DiffAlignment => {
  const changedLeft = new Set<number>();
  const changedRight = new Set<number>();
  const delByLine = new Map<number, DiffLine>();
  const addByLine = new Map<number, DiffLine>();
  const leftToRightUnchanged = new Map<number, number>();
  const leftChangeGroup = new Map<number, number>();
  const rightChangeGroup = new Map<number, number>();

  let groupCounter = 0;
  let prevLeftEnd = 0;
  let prevRightEnd = 0;

  for (const hunk of file.hunks) {
    // Unchanged lines before this hunk run in lockstep
    const gapCount = Math.min(
      Math.max(0, hunk.oldStart - 1 - prevLeftEnd),
      Math.max(0, hunk.newStart - 1 - prevRightEnd),
    );
    for (let d = 1; d <= gapCount; d++) {
      leftToRightUnchanged.set(prevLeftEnd + d, prevRightEnd + d);
    }

    let idx = 0;
    let maxOld = hunk.oldStart - 1;
    let maxNew = hunk.newStart - 1;
    while (idx < hunk.lines.length) {
      const line = hunk.lines[idx]!;
      if (line.type === "context") {
        if (line.oldNumber !== null && line.newNumber !== null) {
          leftToRightUnchanged.set(line.oldNumber, line.newNumber);
          maxOld = Math.max(maxOld, line.oldNumber);
          maxNew = Math.max(maxNew, line.newNumber);
        }
        idx++;
        continue;
      }
      if (line.type === "meta") {
        idx++;
        continue;
      }
      const groupId = groupCounter++;
      while (
        idx < hunk.lines.length &&
        (hunk.lines[idx]!.type === "del" || hunk.lines[idx]!.type === "add")
      ) {
        const cur = hunk.lines[idx]!;
        if (cur.type === "del" && cur.oldNumber !== null) {
          changedLeft.add(cur.oldNumber);
          delByLine.set(cur.oldNumber, cur);
          leftChangeGroup.set(cur.oldNumber, groupId);
          maxOld = Math.max(maxOld, cur.oldNumber);
        } else if (cur.type === "add" && cur.newNumber !== null) {
          changedRight.add(cur.newNumber);
          addByLine.set(cur.newNumber, cur);
          rightChangeGroup.set(cur.newNumber, groupId);
          maxNew = Math.max(maxNew, cur.newNumber);
        }
        idx++;
      }
    }
    prevLeftEnd = maxOld;
    prevRightEnd = maxNew;
  }

  const tailCount = Math.min(
    Math.max(0, leftTotal - prevLeftEnd),
    Math.max(0, rightTotal - prevRightEnd),
  );
  for (let d = 1; d <= tailCount; d++) {
    leftToRightUnchanged.set(prevLeftEnd + d, prevRightEnd + d);
  }

  return {
    changedLeft,
    changedRight,
    delByLine,
    addByLine,
    leftToRightUnchanged,
    leftChangeGroup,
    rightChangeGroup,
  };
};

type BlockCandidate = readonly [number, number, number];

/**
 * Maximum-weight strictly increasing chain over sparse candidate pairs `(leftIdx, rightIdx, weight)`,
 * in O(C log R) time and O(C + R) memory using a Fenwick tree.
 */
const heaviestBlockChain = (
  candidates: readonly BlockCandidate[],
  rightCount: number,
): [number, number][] => {
  if (candidates.length === 0 || rightCount === 0) return [];
  const treeBest = new Float64Array(rightCount + 1);
  const treeAt = new Int32Array(rightCount + 1).fill(-1);
  const best = new Float64Array(candidates.length);
  const previous = new Int32Array(candidates.length).fill(-1);
  let top = -1;
  let start = 0;

  while (start < candidates.length) {
    let end = start;
    while (end < candidates.length && candidates[end]![0] === candidates[start]![0]) end += 1;
    for (let k = start; k < end; k += 1) {
      const [, rIdx, weight] = candidates[k]!;
      let before = 0;
      let at = -1;
      for (let i = rIdx; i > 0; i -= i & -i) {
        if (treeBest[i]! > before) {
          before = treeBest[i]!;
          at = treeAt[i]!;
        }
      }
      const score = before + weight;
      best[k] = score;
      previous[k] = at;
      if (top < 0 || score > best[top]!) top = k;
    }
    for (let k = start; k < end; k += 1) {
      const score = best[k]!;
      for (let i = candidates[k]![1] + 1; i <= rightCount; i += i & -i) {
        if (score > treeBest[i]!) {
          treeBest[i] = score;
          treeAt[i] = k;
        }
      }
    }
    start = end;
  }

  const chain: [number, number][] = [];
  for (let k = top; k >= 0; k = previous[k]!) {
    const [lIdx, rIdx] = candidates[k]!;
    chain.push([lIdx, rIdx]);
  }
  return chain.toReversed();
};

const UNMATCHED_GROUP_WINDOW = 2;

const candidateSimilarityBonus = (aText: string, bText: string): number => {
  if (aText === bText) return 1;
  const aLen = aText.length;
  const bLen = bText.length;
  if (aLen === 0 || bLen === 0) return 0;
  const minLen = Math.min(aLen, bLen);
  const maxLen = Math.max(aLen, bLen);
  let prefix = 0;
  while (prefix < minLen && aText.charCodeAt(prefix) === bText.charCodeAt(prefix)) {
    prefix += 1;
  }
  let suffix = 0;
  while (
    suffix < minLen - prefix &&
    aText.charCodeAt(aLen - 1 - suffix) === bText.charCodeAt(bLen - 1 - suffix)
  ) {
    suffix += 1;
  }
  return (prefix + suffix) / maxLen;
};

const pairSideItems = <
  T extends { range: [number, number]; ownRange: [number, number]; plainText?: string },
>(
  leftItems: readonly T[],
  rightItems: readonly T[],
  alignment: DiffAlignment,
  structureKey: (item: T) => string,
  sameStructure: (a: T, b: T) => boolean,
): {
  pairs: [number | null, number | null][];
  candidateCount: number;
  structureCheckCount: number;
} => {
  const nL = leftItems.length;
  const nR = rightItems.length;
  if (nL === 0) {
    return {
      pairs: rightItems.map((_, j) => [null, j]),
      candidateCount: 0,
      structureCheckCount: 0,
    };
  }
  if (nR === 0) {
    return {
      pairs: leftItems.map((_, i) => [i, null]),
      candidateCount: 0,
      structureCheckCount: 0,
    };
  }

  let minR = Infinity;
  let maxR = 0;
  for (let j = 0; j < nR; j++) {
    const rOwn = rightItems[j]!.ownRange;
    if (rOwn[0] < minR) minR = rOwn[0];
    if (rOwn[1] > maxR) maxR = rOwn[1];
  }
  const spanR = maxR >= minR ? maxR - minR + 2 : 0;
  const rightItemAtLine = new Int32Array(spanR).fill(-1);
  const rightOwnUnchanged = new Uint8Array(nR);
  const rightItemsByGroupAndKind = new Map<string, number[]>();

  for (let j = 0; j < nR; j++) {
    const rb = rightItems[j]!;
    const rKey = structureKey(rb);
    let rChanged = false;
    for (let rn = rb.ownRange[0]; rn <= rb.ownRange[1]; rn++) {
      rightItemAtLine[rn - minR] = j;
      if (alignment.changedRight.has(rn)) rChanged = true;
    }
    if (!rChanged) rightOwnUnchanged[j] = 1;
    for (let rn = rb.range[0]; rn <= rb.range[1]; rn++) {
      const g = alignment.rightChangeGroup.get(rn);
      if (g !== undefined) {
        const key = `${g}:${rKey}`;
        let list = rightItemsByGroupAndKind.get(key);
        if (!list) {
          list = [];
          rightItemsByGroupAndKind.set(key, list);
        }
        if (list[list.length - 1] !== j) list.push(j);
      }
    }
  }

  let structureCheckCount = 0;
  const perLeftWeights: Map<number, number>[] = Array.from({ length: nL }, () => new Map());
  const unmatchedLeftByGroupAndKind = new Map<string, number[]>();

  for (let i = 0; i < nL; i++) {
    const lb = leftItems[i]!;
    const lKey = structureKey(lb);
    const weights = perLeftWeights[i]!;
    let lChanged = false;
    for (let ln = lb.ownRange[0]; ln <= lb.ownRange[1]; ln++) {
      if (alignment.changedLeft.has(ln)) {
        lChanged = true;
        break;
      }
    }
    for (let ln = lb.ownRange[0]; ln <= lb.ownRange[1]; ln++) {
      const mappedR = alignment.leftToRightUnchanged.get(ln);
      if (mappedR !== undefined && mappedR >= minR && mappedR <= maxR) {
        const j = rightItemAtLine[mappedR - minR] ?? -1;
        if (j >= 0) {
          structureCheckCount += 1;
          if (sameStructure(lb, rightItems[j]!)) {
            const bonus = !lChanged && rightOwnUnchanged[j] ? 15 : 10;
            weights.set(j, (weights.get(j) ?? 0) + bonus);
          }
        }
      }
    }
    if (weights.size === 0) {
      if (i === 0 && lKey.startsWith("thead") && rightItems[0]) {
        structureCheckCount += 1;
        if (sameStructure(lb, rightItems[0])) {
          weights.set(0, 10);
          continue;
        }
      }
      for (let ln = lb.range[0]; ln <= lb.range[1]; ln++) {
        const g = alignment.leftChangeGroup.get(ln);
        if (g !== undefined) {
          const key = `${g}:${lKey}`;
          let list = unmatchedLeftByGroupAndKind.get(key);
          if (!list) {
            list = [];
            unmatchedLeftByGroupAndKind.set(key, list);
          }
          if (list[list.length - 1] !== i) list.push(i);
        }
      }
    }
  }

  for (const [key, lList] of unmatchedLeftByGroupAndKind) {
    const rList = rightItemsByGroupAndKind.get(key);
    if (!rList || rList.length === 0) continue;
    const m = lList.length;
    const n = rList.length;
    for (let p = 0; p < m; p++) {
      const i = lList[p]!;
      const lItem = leftItems[i]!;
      const weights = perLeftWeights[i]!;
      const center = Math.floor((p * n) / m);
      const qStart = Math.max(0, center - UNMATCHED_GROUP_WINDOW);
      const qEnd = Math.min(n - 1, center + UNMATCHED_GROUP_WINDOW);
      for (let q = qStart; q <= qEnd; q++) {
        const j = rList[q]!;
        if (!weights.has(j)) {
          structureCheckCount += 1;
          const rItem = rightItems[j]!;
          if (sameStructure(lItem, rItem)) {
            const sim =
              lItem.plainText !== undefined && rItem.plainText !== undefined
                ? candidateSimilarityBonus(lItem.plainText, rItem.plainText)
                : 0;
            weights.set(j, 1 + sim);
          }
        }
      }
    }
  }

  const candidates: BlockCandidate[] = [];
  for (let i = 0; i < nL; i++) {
    const weights = perLeftWeights[i]!;
    if (weights.size === 0) continue;
    const sortedJs = [...weights.keys()].toSorted((a, b) => a - b);
    for (const j of sortedJs) {
      candidates.push([i, j, weights.get(j)!]);
    }
  }

  const matched = heaviestBlockChain(candidates, nR);
  const pairs: [number | null, number | null][] = [];
  let nextL = 0;
  let nextR = 0;

  for (const [mL, mR] of matched) {
    while (nextL < mL) pairs.push([nextL++, null]);
    while (nextR < mR) pairs.push([null, nextR++]);
    pairs.push([mL, mR]);
    nextL = mL + 1;
    nextR = mR + 1;
  }
  while (nextL < nL) pairs.push([nextL++, null]);
  while (nextR < nR) pairs.push([null, nextR++]);
  return { pairs, candidateCount: candidates.length, structureCheckCount };
};

const rangeChangedLines = (
  range: readonly [number, number] | null,
  changedSet: ReadonlySet<number>,
): number[] => {
  if (!range) return [];
  const out: number[] = [];
  for (let ln = range[0]; ln <= range[1]; ln++) {
    if (changedSet.has(ln)) out.push(ln);
  }
  return out;
};

const formatGutterLabel = (range: readonly [number, number]): string =>
  range[0] === range[1] ? String(range[0]) : `${range[0]}–${range[1]}`;

const computeTableLayout = (
  rows: readonly { unifiedCells: readonly RenderedTableCell[] }[],
): { colWidthsPct: number[]; minWidthPx: number } => {
  const numCols = Math.max(1, ...rows.map((r) => r.unifiedCells.length));
  const maxLengths = Array.from({ length: numCols }, () => 8);
  for (const row of rows) {
    row.unifiedCells.forEach((cell, cIdx) => {
      const longestWord = Math.max(
        0,
        ...cell.text
          .trim()
          .split(/\s+/)
          .map((w) => w.length),
      );
      const weight = Math.round(Math.max(longestWord * 1.4, cell.text.length * 0.85) + 4);
      maxLengths[cIdx] = Math.max(maxLengths[cIdx] ?? 8, Math.min(48, weight));
    });
  }
  const totalWeight = maxLengths.reduce((acc, w) => acc + w, 0) || 1;
  const colWidthsPct = maxLengths.map((w) => Math.round((w / totalWeight) * 1000) / 10);
  const minWidthPx = numCols <= 4 && totalWeight <= 88 ? 0 : Math.round(totalWeight * 6.5);
  return { colWidthsPct, minWidthPx };
};

const pairTableCells = (
  leftCells: readonly { html: string; text: string; align: string | null; isHeader: boolean }[],
  rightCells: readonly { html: string; text: string; align: string | null; isHeader: boolean }[],
  whitespace: WhitespaceMarks,
  imageIdentity: ImageIdentity,
): {
  unifiedCells: RenderedTableCell[];
  leftCells: RenderedTableCell[];
  rightCells: RenderedTableCell[];
} => {
  const unifiedCells: RenderedTableCell[] = [];
  const leftOut: RenderedTableCell[] = [];
  const rightOut: RenderedTableCell[] = [];

  if (leftCells.length === rightCells.length) {
    for (let c = 0; c < rightCells.length; c++) {
      const lc = leftCells[c]!;
      const rc = rightCells[c]!;
      if (lc.text === rc.text && lc.html === rc.html) {
        const cell: RenderedTableCell = {
          html: rc.html,
          text: rc.text,
          align: rc.align,
          isHeader: rc.isHeader,
          status: "unchanged",
        };
        unifiedCells.push(cell);
        leftOut.push(cell);
        rightOut.push(cell);
      } else {
        const composed = composeIntralineHtml(
          lc.html,
          rc.html,
          whitespace,
          undefined,
          imageIdentity,
        );
        unifiedCells.push({
          html: composed.unifiedHtml,
          text: rc.text,
          align: rc.align,
          isHeader: rc.isHeader,
          status: "edited",
        });
        leftOut.push({
          html: composed.leftHtml,
          text: lc.text,
          align: lc.align,
          isHeader: lc.isHeader,
          status: "edited",
        });
        rightOut.push({
          html: composed.rightHtml,
          text: rc.text,
          align: rc.align,
          isHeader: rc.isHeader,
          status: "edited",
        });
      }
    }
    return { unifiedCells, leftCells: leftOut, rightCells: rightOut };
  }

  const block = diffBlock(
    leftCells.map((c) => c.text),
    rightCells.map((c) => c.text),
    { whitespace },
  );
  for (const [o, n] of block.rows) {
    const lc = o !== null ? leftCells[o]! : null;
    const rc = n !== null ? rightCells[n]! : null;
    if (lc && rc) {
      if (lc.text === rc.text && lc.html === rc.html) {
        const cell: RenderedTableCell = {
          html: rc.html,
          text: rc.text,
          align: rc.align,
          isHeader: rc.isHeader,
          status: "unchanged",
        };
        unifiedCells.push(cell);
        leftOut.push(cell);
        rightOut.push(cell);
      } else {
        const composed = composeIntralineHtml(
          lc.html,
          rc.html,
          whitespace,
          undefined,
          imageIdentity,
        );
        unifiedCells.push({
          html: composed.unifiedHtml,
          text: rc.text,
          align: rc.align,
          isHeader: rc.isHeader,
          status: "edited",
        });
        leftOut.push({
          html: composed.leftHtml,
          text: lc.text,
          align: lc.align,
          isHeader: lc.isHeader,
          status: "edited",
        });
        rightOut.push({
          html: composed.rightHtml,
          text: rc.text,
          align: rc.align,
          isHeader: rc.isHeader,
          status: "edited",
        });
      }
    } else if (rc) {
      const cell: RenderedTableCell = {
        html: rc.html,
        text: rc.text,
        align: rc.align,
        isHeader: rc.isHeader,
        status: "added",
      };
      unifiedCells.push(cell);
      rightOut.push(cell);
    } else if (lc) {
      const delHtml = sanitizeFileHtml(`<del class="md-intraline-del">${lc.html}</del>`);
      unifiedCells.push({
        html: delHtml,
        text: lc.text,
        align: lc.align,
        isHeader: lc.isHeader,
        status: "removed",
      });
      leftOut.push({
        html: lc.html,
        text: lc.text,
        align: lc.align,
        isHeader: lc.isHeader,
        status: "removed",
      });
    }
  }
  return { unifiedCells, leftCells: leftOut, rightCells: rightOut };
};

const renderTableRowHtml = (cells: readonly RenderedTableCell[]): string => {
  const inner = cells
    .map((c) => {
      const tag = c.isHeader ? "th" : "td";
      const alignAttr = c.align ? ` align="${escapeHtml(c.align)}"` : "";
      const statusClass =
        c.status === "added"
          ? ' class="md-cell-add"'
          : c.status === "removed"
            ? ' class="md-cell-del"'
            : "";
      return `<${tag}${alignAttr}${statusClass}>${c.html}</${tag}>`;
    })
    .join("");
  return `<table><tbody><tr>${inner}</tr></tbody></table>`;
};

const computeFormChange = (
  kind: MarkdownBlockKind,
  leftForm: string | null,
  rightForm: string | null,
): string | null => {
  if (!leftForm || !rightForm || leftForm === rightForm) return null;
  if (kind === "heading" || kind === "list" || kind === "fence") {
    return `${leftForm} → ${rightForm}`;
  }
  return null;
};

const composeWidenedHunk = (
  groupHunks: readonly DiffHunk[],
  contextRanges: readonly {
    leftRange: readonly [number, number] | null;
    rightRange: readonly [number, number] | null;
  }[],
): DiffHunk => {
  const combinedLines: DiffLine[] = [];
  const seenLeft = new Set<number>();
  const seenRight = new Set<number>();

  for (const h of groupHunks) {
    for (const dl of h.lines) {
      if (dl.type === "del" || dl.type === "add") {
        combinedLines.push(dl);
        if (dl.oldNumber !== null) seenLeft.add(dl.oldNumber);
        if (dl.newNumber !== null) seenRight.add(dl.newNumber);
      } else if (dl.type === "context") {
        const dupLeft = dl.oldNumber !== null && seenLeft.has(dl.oldNumber);
        const dupRight = dl.newNumber !== null && seenRight.has(dl.newNumber);
        if (!dupLeft || !dupRight) {
          combinedLines.push(dl);
          if (dl.oldNumber !== null) seenLeft.add(dl.oldNumber);
          if (dl.newNumber !== null) seenRight.add(dl.newNumber);
        }
      }
    }
  }

  // Include context entries for all source lines in the widened rendered rows so
  // `toggleCurrentHunkReviewed` (`g`) resolves any focused interior line to this hunk.
  for (const r of contextRanges) {
    if (r.leftRange) {
      for (let ln = r.leftRange[0]; ln <= r.leftRange[1]; ln++) {
        if (!seenLeft.has(ln)) {
          seenLeft.add(ln);
          combinedLines.push({ type: "context", oldNumber: ln, newNumber: null, text: "" });
        }
      }
    }
    if (r.rightRange) {
      for (let rn = r.rightRange[0]; rn <= r.rightRange[1]; rn++) {
        if (!seenRight.has(rn)) {
          seenRight.add(rn);
          combinedLines.push({ type: "context", oldNumber: null, newNumber: rn, text: "" });
        }
      }
    }
  }

  const firstHunk = groupHunks[0]!;
  return {
    header: firstHunk.header,
    oldStart: firstHunk.oldStart,
    newStart: firstHunk.newStart,
    lines: combinedLines,
  };
};

const mapRawHunksToRenderedLines = (
  rawHunks: readonly DiffHunk[],
  blocks: readonly RenderedMarkdownBlock[],
  lines: readonly RenderedMarkdownLine[],
  splitRows: readonly SplitMarkdownRow[],
): {
  renderedHunks: RenderedMarkdownHunk[];
  splitRenderedHunks: RenderedSplitMarkdownHunk[];
  hunkLookupCount: number;
} => {
  if (lines.length === 0) {
    return { renderedHunks: [], splitRenderedHunks: [], hunkLookupCount: 0 };
  }
  const realHunks = rawHunks.filter(
    (h) => !h.synthetic && h.lines.some((l) => l.type === "del" || l.type === "add"),
  );
  if (realHunks.length === 0) {
    return { renderedHunks: [], splitRenderedHunks: [], hunkLookupCount: 0 };
  }

  const blockSpanById = new Map<string, [number, number]>();
  let cursor = 0;
  for (const b of blocks) {
    if (b.lines.length > 0) {
      blockSpanById.set(b.id, [cursor, cursor + b.lines.length - 1]);
      cursor += b.lines.length;
    }
  }

  let maxLeft = 0;
  let maxRight = 0;
  for (const l of lines) {
    if (l.leftRange && l.leftRange[1] > maxLeft) maxLeft = l.leftRange[1];
    if (l.leftOwnRange && l.leftOwnRange[1] > maxLeft) maxLeft = l.leftOwnRange[1];
    for (const n of l.changedLeftLines) if (n > maxLeft) maxLeft = n;
    if (l.rightRange && l.rightRange[1] > maxRight) maxRight = l.rightRange[1];
    if (l.rightOwnRange && l.rightOwnRange[1] > maxRight) maxRight = l.rightOwnRange[1];
    for (const n of l.changedRightLines) if (n > maxRight) maxRight = n;
  }
  for (const h of realHunks) {
    for (const dl of h.lines) {
      if (dl.oldNumber !== null && dl.oldNumber > maxLeft) maxLeft = dl.oldNumber;
      if (dl.newNumber !== null && dl.newNumber > maxRight) maxRight = dl.newNumber;
    }
  }

  const leftOwnToLineIdx = new Int32Array(maxLeft + 2).fill(-1);
  const rightOwnToLineIdx = new Int32Array(maxRight + 2).fill(-1);
  const leftFullToLineIdx = new Int32Array(maxLeft + 2).fill(-1);
  const rightFullToLineIdx = new Int32Array(maxRight + 2).fill(-1);

  for (let idx = 0; idx < lines.length; idx++) {
    const l = lines[idx]!;
    if (l.leftRange) {
      for (let ln = l.leftRange[0]; ln <= l.leftRange[1]; ln++) {
        leftFullToLineIdx[ln] = idx;
      }
    }
    for (const ln of l.changedLeftLines) {
      leftFullToLineIdx[ln] = idx;
    }
    const lOwn = l.leftOwnRange ?? l.leftRange;
    if (lOwn) {
      for (let ln = lOwn[0]; ln <= lOwn[1]; ln++) {
        leftOwnToLineIdx[ln] = idx;
      }
    }
    if (l.rightRange) {
      for (let rn = l.rightRange[0]; rn <= l.rightRange[1]; rn++) {
        rightFullToLineIdx[rn] = idx;
      }
    }
    for (const rn of l.changedRightLines) {
      rightFullToLineIdx[rn] = idx;
    }
    const rOwn = l.rightOwnRange ?? l.rightRange;
    if (rOwn) {
      for (let rn = rOwn[0]; rn <= rOwn[1]; rn++) {
        rightOwnToLineIdx[rn] = idx;
      }
    }
  }

  let hunkLookupCount = 0;
  const rawIntervals: {
    startLineIndex: number;
    endLineIndex: number;
    rawHunks: DiffHunk[];
  }[] = [];

  for (const rawHunk of realHunks) {
    let firstIdx = Infinity;
    let lastIdx = -1;

    // Map ALL source lines in the raw hunk (leading/trailing context included) via O(1) index lookup
    for (const dl of rawHunk.lines) {
      hunkLookupCount += 1;
      const isChanged = dl.type === "del" || dl.type === "add";
      if (dl.oldNumber !== null && dl.oldNumber < leftOwnToLineIdx.length) {
        let idx = leftOwnToLineIdx[dl.oldNumber]!;
        if (idx < 0 && isChanged) idx = leftFullToLineIdx[dl.oldNumber]!;
        if (idx >= 0) {
          if (idx < firstIdx) firstIdx = idx;
          if (idx > lastIdx) lastIdx = idx;
        }
      }
      if (dl.newNumber !== null && dl.newNumber < rightOwnToLineIdx.length) {
        let idx = rightOwnToLineIdx[dl.newNumber]!;
        if (idx < 0 && isChanged) idx = rightFullToLineIdx[dl.newNumber]!;
        if (idx >= 0) {
          if (idx < firstIdx) firstIdx = idx;
          if (idx > lastIdx) lastIdx = idx;
        }
      }
    }

    if (lastIdx < 0) {
      for (const dl of rawHunk.lines) {
        if (dl.oldNumber !== null && dl.oldNumber < leftFullToLineIdx.length) {
          const idx = leftFullToLineIdx[dl.oldNumber]!;
          if (idx >= 0) {
            if (idx < firstIdx) firstIdx = idx;
            if (idx > lastIdx) lastIdx = idx;
          }
        }
        if (dl.newNumber !== null && dl.newNumber < rightFullToLineIdx.length) {
          const idx = rightFullToLineIdx[dl.newNumber]!;
          if (idx >= 0) {
            if (idx < firstIdx) firstIdx = idx;
            if (idx > lastIdx) lastIdx = idx;
          }
        }
      }
    }

    if (lastIdx < 0) {
      firstIdx = 0;
      lastIdx = lines.length - 1;
    }

    // Widen to the whole element (RenderedMarkdownBlock) at both ends
    const firstBlockSpan = blockSpanById.get(lines[firstIdx]!.blockId);
    const lastBlockSpan = blockSpanById.get(lines[lastIdx]!.blockId);
    const startLineIndex = firstBlockSpan ? firstBlockSpan[0] : firstIdx;
    const endLineIndex = lastBlockSpan ? lastBlockSpan[1] : lastIdx;

    rawIntervals.push({
      startLineIndex,
      endLineIndex,
      rawHunks: [rawHunk],
    });
  }

  rawIntervals.sort(
    (a, b) => a.startLineIndex - b.startLineIndex || a.endLineIndex - b.endLineIndex,
  );

  // Merge hunks that overlap or share a rendered line
  const merged: typeof rawIntervals = [];
  for (const interval of rawIntervals) {
    const prev = merged[merged.length - 1];
    if (prev && interval.startLineIndex <= prev.endLineIndex) {
      prev.endLineIndex = Math.max(prev.endLineIndex, interval.endLineIndex);
      prev.rawHunks.push(...interval.rawHunks);
    } else {
      merged.push({
        startLineIndex: interval.startLineIndex,
        endLineIndex: interval.endLineIndex,
        rawHunks: [...interval.rawHunks],
      });
    }
  }

  const renderedHunks = merged.map(({ startLineIndex, endLineIndex, rawHunks: groupHunks }) => ({
    startLineIndex,
    endLineIndex,
    hunk: composeWidenedHunk(
      groupHunks,
      lines.slice(startLineIndex, endLineIndex + 1).map((l) => ({
        leftRange: l.leftRange,
        rightRange: l.rightRange,
      })),
    ),
  }));

  if (splitRows.length === 0) {
    return { renderedHunks, splitRenderedHunks: [], hunkLookupCount };
  }

  const splitSpanByBlockId = new Map<string, [number, number]>();
  const splitRowIdxByLineId = new Map<string, number>();
  for (let rowIdx = 0; rowIdx < splitRows.length; rowIdx++) {
    const r = splitRows[rowIdx]!;
    if (r.left && !splitRowIdxByLineId.has(r.left.id)) {
      splitRowIdxByLineId.set(r.left.id, rowIdx);
    }
    if (r.right && !splitRowIdxByLineId.has(r.right.id)) {
      splitRowIdxByLineId.set(r.right.id, rowIdx);
    }
    for (const bId of [r.blockId, r.left?.blockId, r.right?.blockId]) {
      if (!bId) continue;
      const span = splitSpanByBlockId.get(bId);
      if (!span) {
        splitSpanByBlockId.set(bId, [rowIdx, rowIdx]);
      } else {
        if (rowIdx < span[0]) span[0] = rowIdx;
        if (rowIdx > span[1]) span[1] = rowIdx;
      }
    }
  }

  const rawSplitIntervals: {
    startRowIndex: number;
    endRowIndex: number;
    rawHunks: DiffHunk[];
  }[] = merged.map(({ startLineIndex, endLineIndex, rawHunks: groupHunks }) => {
    const startLine = lines[startLineIndex]!;
    const endLine = lines[endLineIndex]!;
    const startSpan = splitSpanByBlockId.get(startLine.blockId);
    const endSpan = splitSpanByBlockId.get(endLine.blockId);
    const s0 = startSpan ? startSpan[0] : (splitRowIdxByLineId.get(startLine.id) ?? 0);
    const s1 = startSpan ? startSpan[1] : s0;
    const e0 = endSpan ? endSpan[0] : (splitRowIdxByLineId.get(endLine.id) ?? s1);
    const e1 = endSpan ? endSpan[1] : e0;
    return {
      startRowIndex: Math.min(s0, e0),
      endRowIndex: Math.max(s1, e1),
      rawHunks: groupHunks,
    };
  });

  rawSplitIntervals.sort(
    (a, b) => a.startRowIndex - b.startRowIndex || a.endRowIndex - b.endRowIndex,
  );

  // Merge hunks that overlap or share a SplitMarkdownRow (e.g. adjacent removed/added fences paired on one split row)
  const mergedSplit: typeof rawSplitIntervals = [];
  for (const interval of rawSplitIntervals) {
    const prev = mergedSplit[mergedSplit.length - 1];
    if (prev && interval.startRowIndex <= prev.endRowIndex) {
      prev.endRowIndex = Math.max(prev.endRowIndex, interval.endRowIndex);
      prev.rawHunks.push(...interval.rawHunks);
    } else {
      mergedSplit.push({
        startRowIndex: interval.startRowIndex,
        endRowIndex: interval.endRowIndex,
        rawHunks: [...interval.rawHunks],
      });
    }
  }

  const splitRenderedHunks = mergedSplit.map(
    ({ startRowIndex, endRowIndex, rawHunks: groupHunks }) => ({
      startRowIndex,
      endRowIndex,
      hunk: composeWidenedHunk(
        groupHunks,
        splitRows.slice(startRowIndex, endRowIndex + 1).map((r) => ({
          leftRange: r.left?.leftRange ?? null,
          rightRange: r.right?.rightRange ?? null,
        })),
      ),
    }),
  );

  return { renderedHunks, splitRenderedHunks, hunkLookupCount };
};

const sameLineStructure = (a: SideLineRaw, b: SideLineRaw): boolean => {
  if (Boolean(a.fenceLineMeta) !== Boolean(b.fenceLineMeta)) return false;
  if (Boolean(a.tableRowMeta) !== Boolean(b.tableRowMeta)) return false;
  if (a.tableRowMeta && b.tableRowMeta && a.tableRowMeta.isHeader !== b.tableRowMeta.isHeader) {
    return false;
  }
  if (Boolean(a.listMeta) !== Boolean(b.listMeta)) return false;
  if (a.listMeta && b.listMeta) {
    if (a.listMeta.depth !== b.listMeta.depth) return false;
    if (
      !a.fenceLineMeta &&
      !a.tableRowMeta &&
      Boolean(a.listMeta.isContinuation) !== Boolean(b.listMeta.isContinuation)
    ) {
      return false;
    }
  }
  return true;
};

const lineStructureKey = (line: SideLineRaw): string => {
  const kindPart = line.fenceLineMeta
    ? "fence"
    : line.tableRowMeta
      ? line.tableRowMeta.isHeader
        ? "thead"
        : "tbody"
      : "line";
  if (!line.listMeta) return kindPart;
  const contPart =
    line.fenceLineMeta || line.tableRowMeta
      ? "block"
      : line.listMeta.isContinuation
        ? "cont"
        : "item";
  return `${kindPart}:list:${line.listMeta.depth}:${contPart}`;
};

export const buildMarkdownDiff = (input: {
  file: DiffFile;
  baseText: string | null;
  headText: string | null;
  leftContext?: MarkdownSideContext;
  rightContext?: MarkdownSideContext;
  theme?: "light" | "dark";
}): MarkdownDiffModel => {
  const { file, baseText, headText, leftContext, rightContext, theme } = input;
  const whitespace = whitespaceMarks(file);

  const rawLeftLines = splitSourceLines(baseText);
  const rawRightLines = splitSourceLines(headText);
  const alignment = buildDiffAlignment(file, rawLeftLines.length, rawRightLines.length);

  // Each side's resolved image URLs, to the URL as written: a repository image resolves at its
  // side's revision, yet is the same image when written the same.
  const written = new Map<string, string>();
  const imageIdentity: ImageIdentity = (url) => written.get(url) ?? url;
  const leftParsed = parseSideBlocks(
    baseText,
    "L",
    leftContext ?? (file.oldPath ? { filePath: file.oldPath, rev: "" } : undefined),
    theme,
    alignment.changedLeft,
    written,
  );
  const rightParsed = parseSideBlocks(
    headText,
    "R",
    rightContext ?? (file.path ? { filePath: file.path, rev: "" } : undefined),
    theme,
    alignment.changedRight,
    written,
  );

  const leftBlocks = leftParsed.blocks;
  const rightBlocks = rightParsed.blocks;
  const {
    pairs: blockPairs,
    candidateCount: blockCandidateCount,
    structureCheckCount: blockStructureCheckCount,
  } = pairSideItems(
    leftBlocks,
    rightBlocks,
    alignment,
    (b) => b.kind,
    (a, b) => a.kind === b.kind,
  );
  let totalCandidateCount = blockCandidateCount;
  let totalStructureChecks = blockStructureCheckCount;

  const outBlocks: RenderedMarkdownBlock[] = [];
  const outLines: RenderedMarkdownLine[] = [];
  const headingLines = new Map<string, RenderedMarkdownLine>();
  const leftHeadingLines = new Map<string, RenderedMarkdownLine>();
  const rightHeadingLines = new Map<string, RenderedMarkdownLine>();
  let lineCounter = 0;
  let tableCounter = 0;

  const makeOneSidedLine = (
    blockId: string,
    kind: MarkdownBlockKind,
    side: "LEFT" | "RIGHT",
    raw: SideLineRaw,
    tableId?: string,
    isFirstRow?: boolean,
    isLastRow?: boolean,
  ): RenderedMarkdownLine => {
    const id = `md-line-${lineCounter++}`;
    const isLeft = side === "LEFT";
    const status: RenderedLineStatus = isLeft ? "removed" : "added";
    const leftRange = isLeft ? raw.range : null;
    const rightRange = isLeft ? null : raw.range;
    const leftOwnRange = isLeft ? raw.ownRange : null;
    const rightOwnRange = isLeft ? null : raw.ownRange;
    const changedLeftLines = isLeft ? rangeChangedLines(raw.range, alignment.changedLeft) : [];
    const changedRightLines = isLeft ? [] : rangeChangedLines(raw.range, alignment.changedRight);
    const actualStatus: RenderedLineStatus =
      (isLeft ? changedLeftLines.length : changedRightLines.length) > 0 ? status : "unchanged";

    let tableMeta: RenderedMarkdownLine["tableMeta"];
    let unifiedHtml = raw.html;
    if (raw.tableRowMeta && tableId !== undefined) {
      const cells: RenderedTableCell[] = raw.tableRowMeta.cells.map((c) => ({
        html: c.html,
        text: c.text,
        align: c.align,
        isHeader: c.isHeader,
        status: actualStatus,
      }));
      unifiedHtml = renderTableRowHtml(cells);
      tableMeta = {
        tableId,
        isHeader: raw.tableRowMeta.isHeader,
        isFirstRow: Boolean(isFirstRow),
        isLastRow: Boolean(isLastRow),
        colWidthsPct: [],
        minWidthPx: 320,
        unifiedCells: cells,
        ...(isLeft ? { leftCells: cells } : { rightCells: cells }),
      };
    }

    const lineObj: RenderedMarkdownLine = {
      id,
      blockId,
      blockKind: kind,
      status: actualStatus,
      leftRange,
      rightRange,
      leftOwnRange,
      rightOwnRange,
      changedLeftLines,
      changedRightLines,
      primarySide: side,
      primaryLine: raw.primaryLine,
      gutterLabel: formatGutterLabel(raw.ownRange),
      ...(raw.headingId ? { headingId: raw.headingId } : {}),
      unifiedHtml,
      leftHtml: isLeft ? unifiedHtml : null,
      rightHtml: isLeft ? null : unifiedHtml,
      plainText: raw.plainText,
      leftPlainText: isLeft ? raw.plainText : null,
      rightPlainText: isLeft ? null : raw.plainText,
      formChange: null,
      ...(raw.listMeta ? { listMeta: raw.listMeta } : {}),
      ...(tableMeta ? { tableMeta } : {}),
      ...(raw.fenceLineMeta
        ? {
            fenceMeta: {
              fenceId: raw.fenceLineMeta.fenceId,
              language: raw.fenceLineMeta.language,
              ...(raw.fenceLineMeta.isMermaid ? { isMermaid: true } : {}),
              fullFenceText: raw.fenceLineMeta.fullFenceText,
              bodyStartLine: raw.fenceLineMeta.bodyStartLine,
              fenceLineIndex: raw.fenceLineMeta.fenceLineIndex,
              codeText: raw.fenceLineMeta.codeText,
              isFirstLine: raw.fenceLineMeta.isFirstLine,
              isLastLine: raw.fenceLineMeta.isLastLine,
            },
          }
        : {}),
      ...(raw.quoteMeta ? { quoteMeta: raw.quoteMeta } : {}),
    };
    if (raw.headingId) {
      if (isLeft) {
        if (!leftHeadingLines.has(raw.headingId)) leftHeadingLines.set(raw.headingId, lineObj);
        if (!headingLines.has(raw.headingId)) headingLines.set(raw.headingId, lineObj);
      } else {
        if (!rightHeadingLines.has(raw.headingId)) rightHeadingLines.set(raw.headingId, lineObj);
        headingLines.set(raw.headingId, lineObj);
      }
    }
    return lineObj;
  };

  const makePairedLine = (
    blockId: string,
    kind: MarkdownBlockKind,
    lRaw: SideLineRaw,
    rRaw: SideLineRaw,
    blockFormChange: string | null,
    tableId?: string,
    isFirstRow?: boolean,
    isLastRow?: boolean,
  ): RenderedMarkdownLine => {
    const id = `md-line-${lineCounter++}`;
    const changedLeftLines = rangeChangedLines(lRaw.range, alignment.changedLeft);
    const changedRightLines = rangeChangedLines(rRaw.range, alignment.changedRight);
    const effectiveKind: MarkdownBlockKind = rRaw.fenceLineMeta
      ? "fence"
      : rRaw.tableRowMeta
        ? "table"
        : kind;
    const lineFormChange =
      computeFormChange(effectiveKind, lRaw.formKey, rRaw.formKey) ?? blockFormChange;
    const hasChangedLines = changedLeftLines.length > 0 || changedRightLines.length > 0;
    const status: RenderedLineStatus =
      hasChangedLines || lineFormChange !== null ? "edited" : "unchanged";

    if (lRaw.tableRowMeta && rRaw.tableRowMeta && tableId !== undefined) {
      const pairedCells =
        status === "unchanged"
          ? {
              unifiedCells: rRaw.tableRowMeta.cells.map((c): RenderedTableCell => ({
                html: c.html,
                text: c.text,
                align: c.align,
                isHeader: c.isHeader,
                status: "unchanged",
              })),
              leftCells: lRaw.tableRowMeta.cells.map((c): RenderedTableCell => ({
                html: c.html,
                text: c.text,
                align: c.align,
                isHeader: c.isHeader,
                status: "unchanged",
              })),
              rightCells: rRaw.tableRowMeta.cells.map((c): RenderedTableCell => ({
                html: c.html,
                text: c.text,
                align: c.align,
                isHeader: c.isHeader,
                status: "unchanged",
              })),
            }
          : pairTableCells(
              lRaw.tableRowMeta.cells,
              rRaw.tableRowMeta.cells,
              whitespace,
              imageIdentity,
            );

      const unifiedHtml =
        status === "unchanged" ? rRaw.html : renderTableRowHtml(pairedCells.unifiedCells);
      const leftHtml =
        status === "unchanged" ? lRaw.html : renderTableRowHtml(pairedCells.leftCells);
      const rightHtml =
        status === "unchanged" ? rRaw.html : renderTableRowHtml(pairedCells.rightCells);
      const plainText =
        status === "unchanged" ? rRaw.plainText : tableRowFindText(pairedCells.unifiedCells);

      return {
        id,
        blockId,
        blockKind: kind,
        status,
        leftRange: lRaw.range,
        rightRange: rRaw.range,
        leftOwnRange: lRaw.ownRange,
        rightOwnRange: rRaw.ownRange,
        changedLeftLines,
        changedRightLines,
        primarySide: "RIGHT",
        primaryLine: rRaw.primaryLine,
        gutterLabel: formatGutterLabel(rRaw.ownRange),
        unifiedHtml,
        leftHtml,
        rightHtml,
        plainText,
        leftPlainText: lRaw.plainText,
        rightPlainText: rRaw.plainText,
        formChange: lineFormChange,
        ...(rRaw.listMeta ? { listMeta: rRaw.listMeta } : {}),
        ...(rRaw.quoteMeta ? { quoteMeta: rRaw.quoteMeta } : {}),
        ...(lRaw.quoteMeta ? { leftQuoteMeta: lRaw.quoteMeta } : {}),
        tableMeta: {
          tableId,
          isHeader: rRaw.tableRowMeta.isHeader,
          isFirstRow: Boolean(isFirstRow),
          isLastRow: Boolean(isLastRow),
          colWidthsPct: [],
          minWidthPx: 320,
          unifiedCells: pairedCells.unifiedCells,
          leftCells: pairedCells.leftCells,
          rightCells: pairedCells.rightCells,
        },
      };
    }

    const composed =
      status === "unchanged"
        ? {
            unifiedHtml: rRaw.html,
            leftHtml: lRaw.html,
            rightHtml: rRaw.html,
            oldSegments: [] as readonly Segment[],
            newSegments: [] as readonly Segment[],
          }
        : composeIntralineHtml(
            lRaw.inlineHtml,
            rRaw.inlineHtml,
            whitespace,
            {
              leftOpen: lRaw.wrapOpen,
              leftClose: lRaw.wrapClose,
              rightOpen: rRaw.wrapOpen,
              rightClose: rRaw.wrapClose,
            },
            imageIdentity,
          );

    const headingId = rRaw.headingId ?? lRaw.headingId ?? null;
    const lineObj: RenderedMarkdownLine = {
      id,
      blockId,
      blockKind: kind,
      status,
      leftRange: lRaw.range,
      rightRange: rRaw.range,
      leftOwnRange: lRaw.ownRange,
      rightOwnRange: rRaw.ownRange,
      changedLeftLines,
      changedRightLines,
      primarySide: "RIGHT",
      primaryLine: rRaw.primaryLine,
      gutterLabel: formatGutterLabel(rRaw.ownRange),
      ...(headingId ? { headingId } : {}),
      ...(lRaw.headingId ? { leftHeadingId: lRaw.headingId } : {}),
      unifiedHtml: composed.unifiedHtml,
      leftHtml: composed.leftHtml,
      rightHtml: composed.rightHtml,
      plainText: rRaw.plainText,
      leftPlainText: lRaw.plainText,
      rightPlainText: rRaw.plainText,
      formChange: lineFormChange,
      ...(rRaw.listMeta ? { listMeta: rRaw.listMeta } : {}),
      ...(lRaw.listMeta ? { leftListMeta: lRaw.listMeta } : {}),
      ...(rRaw.fenceLineMeta
        ? {
            fenceMeta: {
              fenceId: rRaw.fenceLineMeta.fenceId,
              language: rRaw.fenceLineMeta.language,
              ...(rRaw.fenceLineMeta.isMermaid ? { isMermaid: true } : {}),
              fullFenceText: rRaw.fenceLineMeta.fullFenceText,
              bodyStartLine: rRaw.fenceLineMeta.bodyStartLine,
              fenceLineIndex: rRaw.fenceLineMeta.fenceLineIndex,
              codeText: rRaw.fenceLineMeta.codeText,
              ...(lRaw.fenceLineMeta
                ? {
                    leftFenceId: lRaw.fenceLineMeta.fenceId,
                    leftLanguage: lRaw.fenceLineMeta.language,
                    ...(lRaw.fenceLineMeta.isMermaid ? { leftIsMermaid: true } : {}),
                    leftFullFenceText: lRaw.fenceLineMeta.fullFenceText,
                    leftBodyStartLine: lRaw.fenceLineMeta.bodyStartLine,
                    leftFenceLineIndex: lRaw.fenceLineMeta.fenceLineIndex,
                    leftCodeText: lRaw.fenceLineMeta.codeText,
                    leftIsFirstLine: lRaw.fenceLineMeta.isFirstLine,
                    leftIsLastLine: lRaw.fenceLineMeta.isLastLine,
                  }
                : {}),
              oldSegments: composed.oldSegments,
              newSegments: composed.newSegments,
              isFirstLine: rRaw.fenceLineMeta.isFirstLine,
              isLastLine: rRaw.fenceLineMeta.isLastLine,
            },
          }
        : {}),
      ...(rRaw.quoteMeta ? { quoteMeta: rRaw.quoteMeta } : {}),
      ...(lRaw.quoteMeta ? { leftQuoteMeta: lRaw.quoteMeta } : {}),
    };
    if (lRaw.headingId && !leftHeadingLines.has(lRaw.headingId)) {
      leftHeadingLines.set(lRaw.headingId, lineObj);
    }
    if (rRaw.headingId && !rightHeadingLines.has(rRaw.headingId)) {
      rightHeadingLines.set(rRaw.headingId, lineObj);
    }
    if (rRaw.headingId) headingLines.set(rRaw.headingId, lineObj);
    if (lRaw.headingId && !headingLines.has(lRaw.headingId)) {
      headingLines.set(lRaw.headingId, lineObj);
    }
    return lineObj;
  };

  const alignBlockLines = (
    lb: SideBlockRaw,
    rb: SideBlockRaw,
  ): [number | null, number | null][] => {
    const lLines = lb.lines;
    const rLines = rb.lines;
    if (lLines.length === 1 && rLines.length === 1) {
      totalStructureChecks += 1;
      if (sameLineStructure(lLines[0]!, rLines[0]!)) {
        return [[0, 0]];
      }
      return [
        [0, null],
        [null, 0],
      ];
    }
    const aligned = pairSideItems(lLines, rLines, alignment, lineStructureKey, sameLineStructure);
    totalCandidateCount += aligned.candidateCount;
    totalStructureChecks += aligned.structureCheckCount;
    return aligned.pairs;
  };

  const finalizeBlockTablesAndFences = (blockLines: RenderedMarkdownLine[]): void => {
    let i = 0;
    while (i < blockLines.length) {
      if (!blockLines[i]!.tableMeta) {
        i += 1;
        continue;
      }
      let j = i + 1;
      while (j < blockLines.length && blockLines[j]!.tableMeta !== undefined) {
        j += 1;
      }
      const run = blockLines.slice(i, j);
      const runTableId = `md-table-${tableCounter++}`;
      const layout = computeTableLayout(
        run.map((l) => ({ unifiedCells: l.tableMeta?.unifiedCells ?? [] })),
      );
      const leftRows = run.filter((l) => l.tableMeta?.leftCells !== undefined);
      const leftLayout =
        leftRows.length > 0
          ? computeTableLayout(
              leftRows.map((l) => ({ unifiedCells: l.tableMeta?.leftCells ?? [] })),
            )
          : layout;
      const rightRows = run.filter((l) => l.tableMeta?.rightCells !== undefined);
      const rightLayout =
        rightRows.length > 0
          ? computeTableLayout(
              rightRows.map((l) => ({ unifiedCells: l.tableMeta?.rightCells ?? [] })),
            )
          : layout;
      run.forEach((l, idx) => {
        if (l.tableMeta) {
          l.tableMeta = {
            ...l.tableMeta,
            tableId: runTableId,
            isFirstRow: idx === 0,
            isLastRow: idx === run.length - 1,
            colWidthsPct: layout.colWidthsPct,
            minWidthPx: layout.minWidthPx,
            leftColWidthsPct: leftLayout.colWidthsPct,
            leftMinWidthPx: leftLayout.minWidthPx,
            rightColWidthsPct: rightLayout.colWidthsPct,
            rightMinWidthPx: rightLayout.minWidthPx,
          };
        }
      });
      i = j;
    }

    let f = 0;
    while (f < blockLines.length) {
      const firstFence = blockLines[f]!.fenceMeta;
      if (!firstFence) {
        f += 1;
        continue;
      }
      let g = f + 1;
      while (g < blockLines.length) {
        const nextFence = blockLines[g]!.fenceMeta;
        if (!nextFence) break;
        const sameRight = nextFence.fenceId === firstFence.fenceId;
        const sameLeft =
          (nextFence.leftFenceId ?? nextFence.fenceId) ===
          (firstFence.leftFenceId ?? firstFence.fenceId);
        if (!sameRight && !sameLeft) break;
        g += 1;
      }
      const run = blockLines.slice(f, g);
      const leftIndices = run
        .map((l, idx) => (l.leftRange !== null ? idx : -1))
        .filter((idx) => idx >= 0);
      const firstLeftIdx = leftIndices[0] ?? 0;
      const lastLeftIdx = leftIndices[leftIndices.length - 1] ?? run.length - 1;
      run.forEach((l, idx) => {
        if (l.fenceMeta) {
          l.fenceMeta = {
            ...l.fenceMeta,
            isFirstLine: idx === 0,
            isLastLine: idx === run.length - 1,
            leftIsFirstLine: idx === firstLeftIdx,
            leftIsLastLine: idx === lastLeftIdx,
          };
        }
      });
      f = g;
    }
  };

  for (const [lIdx, rIdx] of blockPairs) {
    const blockIdx = outBlocks.length;
    const blockId = `md-block-${blockIdx}`;

    if (lIdx !== null && rIdx !== null) {
      const lb = leftBlocks[lIdx]!;
      const rb = rightBlocks[rIdx]!;
      const kind = rb.kind;
      const hasTable =
        kind === "table" ||
        lb.lines.some((l) => l.tableRowMeta !== undefined) ||
        rb.lines.some((l) => l.tableRowMeta !== undefined);
      const placeholderTableId = hasTable ? "pending" : undefined;
      const blockFormChange =
        kind === "list" ? computeFormChange(kind, lb.formKey, rb.formKey) : null;
      const linePairs = alignBlockLines(lb, rb);
      const blockLines: RenderedMarkdownLine[] = [];

      linePairs.forEach(([li, ri], pairIdx) => {
        const isFirst = pairIdx === 0;
        const isLast = pairIdx === linePairs.length - 1;
        if (li !== null && ri !== null) {
          blockLines.push(
            makePairedLine(
              blockId,
              kind,
              lb.lines[li]!,
              rb.lines[ri]!,
              isFirst ? blockFormChange : null,
              placeholderTableId,
              isFirst,
              isLast,
            ),
          );
        } else if (li !== null) {
          blockLines.push(
            makeOneSidedLine(
              blockId,
              kind,
              "LEFT",
              lb.lines[li]!,
              placeholderTableId,
              isFirst,
              isLast,
            ),
          );
        } else if (ri !== null) {
          blockLines.push(
            makeOneSidedLine(
              blockId,
              kind,
              "RIGHT",
              rb.lines[ri]!,
              placeholderTableId,
              isFirst,
              isLast,
            ),
          );
        }
      });

      finalizeBlockTablesAndFences(blockLines);

      const hasChanges = blockLines.some((l) => l.status !== "unchanged");
      outBlocks.push({
        id: blockId,
        kind,
        lines: blockLines,
        hasChanges,
      });
      outLines.push(...blockLines);
    } else if (lIdx !== null) {
      const lb = leftBlocks[lIdx]!;
      const kind = lb.kind;
      const hasTable = kind === "table" || lb.lines.some((l) => l.tableRowMeta !== undefined);
      const placeholderTableId = hasTable ? "pending" : undefined;
      const blockLines = lb.lines.map((raw, idx) =>
        makeOneSidedLine(
          blockId,
          kind,
          "LEFT",
          raw,
          placeholderTableId,
          idx === 0,
          idx === lb.lines.length - 1,
        ),
      );
      finalizeBlockTablesAndFences(blockLines);
      const hasChanges = blockLines.some((l) => l.status !== "unchanged");
      outBlocks.push({
        id: blockId,
        kind,
        lines: blockLines,
        hasChanges,
      });
      outLines.push(...blockLines);
    } else if (rIdx !== null) {
      const rb = rightBlocks[rIdx]!;
      const kind = rb.kind;
      const hasTable = kind === "table" || rb.lines.some((l) => l.tableRowMeta !== undefined);
      const placeholderTableId = hasTable ? "pending" : undefined;
      const blockLines = rb.lines.map((raw, idx) =>
        makeOneSidedLine(
          blockId,
          kind,
          "RIGHT",
          raw,
          placeholderTableId,
          idx === 0,
          idx === rb.lines.length - 1,
        ),
      );
      finalizeBlockTablesAndFences(blockLines);
      const hasChanges = blockLines.some((l) => l.status !== "unchanged");
      outBlocks.push({
        id: blockId,
        kind,
        lines: blockLines,
        hasChanges,
      });
      outLines.push(...blockLines);
    }
  }

  const usedFenceIds = new Set<string>();
  for (const line of outLines) {
    if (line.fenceMeta) {
      usedFenceIds.add(line.fenceMeta.fenceId);
      if (line.fenceMeta.leftFenceId) {
        usedFenceIds.add(line.fenceMeta.leftFenceId);
      }
    }
  }

  const splitRows = buildSplitRowsFromBlocks(outBlocks);

  const { renderedHunks, splitRenderedHunks, hunkLookupCount } = mapRawHunksToRenderedLines(
    file.hunks,
    outBlocks,
    outLines,
    splitRows,
  );

  return {
    blocks: outBlocks,
    lines: outLines,
    splitRows,
    hunks: renderedHunks.map((rh) => rh.hunk),
    renderedHunks,
    splitHunks: splitRenderedHunks.map((sh) => sh.hunk),
    splitRenderedHunks,
    fences: [
      ...leftParsed.fences.filter((f) => usedFenceIds.has(f.fenceId)),
      ...rightParsed.fences.filter((f) => usedFenceIds.has(f.fenceId)),
    ],
    headingLines,
    leftHeadingLines,
    rightHeadingLines,
    candidateCount: totalCandidateCount,
    structureCheckCount: totalStructureChecks,
    hunkLookupCount,
  };
};

const clipRangeToDiffHunks = (
  file: DiffFile,
  side: Side,
  rawStart: number,
  rawEnd: number,
): [number, number] => {
  let minInHunk = Infinity;
  let maxInHunk = -Infinity;
  for (const hunk of file.hunks) {
    for (const line of hunk.lines) {
      const n = side === "LEFT" ? line.oldNumber : line.newNumber;
      if (n !== null && n >= rawStart && n <= rawEnd) {
        minInHunk = Math.min(minInHunk, n);
        maxInHunk = Math.max(maxInHunk, n);
      }
    }
  }
  if (minInHunk <= maxInHunk) {
    return [minInHunk, maxInHunk];
  }
  return [rawStart, rawEnd];
};

const selectRenderedLines = (
  model: MarkdownDiffModel,
  side: Side,
  start: number,
  end: number,
): RenderedMarkdownLine[] => {
  const lo = Math.min(start, end);
  const hi = Math.max(start, end);
  const ownMatched = model.lines.filter((line) => {
    const own =
      side === "LEFT"
        ? (line.leftOwnRange ?? line.leftRange)
        : (line.rightOwnRange ?? line.rightRange);
    if (own && own[0] <= hi && own[1] >= lo) return true;
    return line.primarySide === side && line.primaryLine >= lo && line.primaryLine <= hi;
  });
  if (ownMatched.length > 0) return ownMatched;
  return model.lines.filter((line) => {
    const range = side === "LEFT" ? line.leftRange : line.rightRange;
    return range !== null && range[0] <= hi && range[1] >= lo;
  });
};

/**
 * Resolves the source-line comment target (`side`, `line`, optional `startLine` and `startSide`)
 * for a clicked or dragged rendered line range, clipping multi-line ranges to the lines present
 * in `file.hunks` (and spanning `LEFT → RIGHT` for edited unified rows).
 */
export const resolveRenderedCommentTarget = (
  model: MarkdownDiffModel,
  file: DiffFile,
  side: Side,
  start: number,
  end: number,
  options?: { splitView?: boolean },
): {
  side: Side;
  line: number;
  startLine?: number;
  startSide?: Side;
  rightStartLine?: number;
} => {
  const selected = selectRenderedLines(model, side, start, end);
  if (selected.length === 0) {
    const lo = Math.min(start, end);
    const hi = Math.max(start, end);
    const [cStart, cEnd] = clipRangeToDiffHunks(file, side, lo, hi);
    return cStart < cEnd ? { side, line: cEnd, startLine: cStart } : { side, line: cEnd };
  }

  if (!options?.splitView) {
    const hasLeftChanges = selected.some(
      (l) => l.changedLeftLines.length > 0 || (l.status === "removed" && l.leftRange !== null),
    );
    const hasRightSide = selected.some(
      (l) => l.changedRightLines.length > 0 || (l.status !== "removed" && l.rightRange !== null),
    );

    if (hasLeftChanges && hasRightSide) {
      const leftLines = selected.flatMap((l) => {
        if (l.changedLeftLines.length > 0) return l.changedLeftLines;
        const own = l.leftOwnRange ?? l.leftRange;
        return own ? [own[0], own[1]] : [];
      });
      const rightLines = selected.flatMap((l) => {
        if (l.changedRightLines.length > 0) return l.changedRightLines;
        const own = l.rightOwnRange ?? l.rightRange;
        return own ? [own[0], own[1]] : [];
      });
      const [lStart] = clipRangeToDiffHunks(
        file,
        "LEFT",
        Math.min(...leftLines),
        Math.max(...leftLines),
      );
      const [rStart, rEnd] = clipRangeToDiffHunks(
        file,
        "RIGHT",
        Math.min(...rightLines),
        Math.max(...rightLines),
      );
      return {
        side: "RIGHT",
        line: rEnd,
        startLine: lStart,
        startSide: "LEFT",
        rightStartLine: rStart,
      };
    }
  }

  const targetSide: Side =
    !options?.splitView && selected.every((l) => l.status === "removed") ? "LEFT" : side;
  const rawRanges = selected
    .map((l) =>
      targetSide === "LEFT" ? (l.leftOwnRange ?? l.leftRange) : (l.rightOwnRange ?? l.rightRange),
    )
    .filter((r): r is readonly [number, number] => r !== null);

  if (rawRanges.length === 0) {
    const lo = Math.min(start, end);
    const hi = Math.max(start, end);
    return lo < hi ? { side: targetSide, line: hi, startLine: lo } : { side: targetSide, line: hi };
  }

  const rawStart = Math.min(...rawRanges.map((r) => r[0]));
  const rawEnd = Math.max(...rawRanges.map((r) => r[1]));
  const [cStart, cEnd] = clipRangeToDiffHunks(file, targetSide, rawStart, rawEnd);
  return cStart < cEnd
    ? { side: targetSide, line: cEnd, startLine: cStart }
    : { side: targetSide, line: cEnd };
};

/**
 * Resolves the changed `DiffLine`s and per-side `WriteBounds` covered by a rendered line
 * or dragged range of rendered lines so marking an edited unified line marks both its
 * `LEFT` deletions and `RIGHT` additions.
 */
export const resolveRenderedMarkSpan = (
  model: MarkdownDiffModel,
  side: Side,
  bounds: WriteBounds,
  options?: { splitView?: boolean },
): { rows: readonly DiffLine[]; bounds: Partial<Record<Side, WriteBounds>> } => {
  const selected = selectRenderedLines(model, side, bounds.start, bounds.end);
  const includeBothSides = !options?.splitView;

  const leftNums = new Set<number>();
  const rightNums = new Set<number>();

  for (const line of selected) {
    if (includeBothSides || side === "LEFT") {
      for (const n of line.changedLeftLines) leftNums.add(n);
    }
    if (includeBothSides || side === "RIGHT") {
      for (const n of line.changedRightLines) rightNums.add(n);
    }
  }

  const rows: DiffLine[] = [];
  const activeHunks = options?.splitView ? model.splitHunks : model.hunks;
  for (const hunk of activeHunks) {
    for (const diffLine of hunk.lines) {
      if (
        diffLine.type === "del" &&
        diffLine.oldNumber !== null &&
        leftNums.has(diffLine.oldNumber)
      ) {
        rows.push(diffLine);
      } else if (
        diffLine.type === "add" &&
        diffLine.newNumber !== null &&
        rightNums.has(diffLine.newNumber)
      ) {
        rows.push(diffLine);
      }
    }
  }

  const outBounds: Partial<Record<Side, WriteBounds>> = {};
  if (leftNums.size > 0) {
    outBounds.LEFT = { start: Math.min(...leftNums), end: Math.max(...leftNums) };
  }
  if (rightNums.size > 0) {
    outBounds.RIGHT = { start: Math.min(...rightNums), end: Math.max(...rightNums) };
  }
  return { rows, bounds: outBounds };
};

export const isRenderedLineCovered = (line: RenderedMarkdownLine, coverage: Coverage): boolean => {
  const totalChanges = line.changedLeftLines.length + line.changedRightLines.length;
  if (totalChanges === 0) return false;
  for (const n of line.changedLeftLines) {
    if (!coverage.coveredOld.has(n)) return false;
  }
  for (const n of line.changedRightLines) {
    if (!coverage.coveredNew.has(n)) return false;
  }
  return true;
};

const toLeftSideLine = (line: RenderedMarkdownLine): RenderedMarkdownLine => {
  const projectedTableMeta = line.tableMeta
    ? {
        ...line.tableMeta,
        colWidthsPct: line.tableMeta.leftColWidthsPct ?? line.tableMeta.colWidthsPct,
        minWidthPx: line.tableMeta.leftMinWidthPx ?? line.tableMeta.minWidthPx,
        unifiedCells: line.tableMeta.leftCells ?? line.tableMeta.unifiedCells,
      }
    : undefined;
  if (line.rightRange === null) {
    return projectedTableMeta ? { ...line, tableMeta: projectedTableMeta } : line;
  }
  const leftOwn = line.leftOwnRange ?? line.leftRange!;
  return {
    ...line,
    rightRange: null,
    rightOwnRange: null,
    changedRightLines: [],
    primarySide: "LEFT",
    primaryLine: leftOwn[0],
    gutterLabel: formatGutterLabel(leftOwn),
    ...(line.leftHeadingId !== undefined ? { headingId: line.leftHeadingId } : {}),
    unifiedHtml: line.leftHtml ?? line.unifiedHtml,
    rightHtml: null,
    plainText: line.leftPlainText ?? line.plainText,
    rightPlainText: null,
    formChange: null,
    ...(line.leftListMeta ? { listMeta: line.leftListMeta } : {}),
    ...(line.leftQuoteMeta ? { quoteMeta: line.leftQuoteMeta } : {}),
    ...(projectedTableMeta ? { tableMeta: projectedTableMeta } : {}),
    ...(line.fenceMeta
      ? {
          fenceMeta: {
            ...line.fenceMeta,
            fenceId: line.fenceMeta.leftFenceId ?? line.fenceMeta.fenceId,
            language: line.fenceMeta.leftLanguage ?? line.fenceMeta.language,
            // When paired with a distinct left fence, never inherit the right side's
            // Mermaid classification onto a non-Mermaid left fence (e.g. ts -> mermaid).
            isMermaid:
              line.fenceMeta.leftFenceId !== undefined
                ? Boolean(line.fenceMeta.leftIsMermaid)
                : Boolean(line.fenceMeta.isMermaid),
            fullFenceText: line.fenceMeta.leftFullFenceText ?? line.fenceMeta.fullFenceText,
            bodyStartLine: line.fenceMeta.leftBodyStartLine ?? line.fenceMeta.bodyStartLine,
            fenceLineIndex: line.fenceMeta.leftFenceLineIndex ?? line.fenceMeta.fenceLineIndex,
            codeText: line.fenceMeta.leftCodeText ?? line.fenceMeta.codeText,
            isFirstLine: line.fenceMeta.leftIsFirstLine ?? line.fenceMeta.isFirstLine,
            isLastLine: line.fenceMeta.leftIsLastLine ?? line.fenceMeta.isLastLine,
          },
        }
      : {}),
  };
};

const toRightSideLine = (line: RenderedMarkdownLine): RenderedMarkdownLine => {
  const projectedTableMeta = line.tableMeta
    ? {
        ...line.tableMeta,
        colWidthsPct: line.tableMeta.rightColWidthsPct ?? line.tableMeta.colWidthsPct,
        minWidthPx: line.tableMeta.rightMinWidthPx ?? line.tableMeta.minWidthPx,
        unifiedCells: line.tableMeta.rightCells ?? line.tableMeta.unifiedCells,
      }
    : undefined;
  if (line.leftRange === null) {
    return projectedTableMeta ? { ...line, tableMeta: projectedTableMeta } : line;
  }
  const rightOwn = line.rightOwnRange ?? line.rightRange!;
  return {
    ...line,
    leftRange: null,
    leftOwnRange: null,
    changedLeftLines: [],
    primarySide: "RIGHT",
    primaryLine: rightOwn[0],
    gutterLabel: formatGutterLabel(rightOwn),
    unifiedHtml: line.rightHtml ?? line.unifiedHtml,
    leftHtml: null,
    plainText: line.rightPlainText ?? line.plainText,
    leftPlainText: null,
    ...(projectedTableMeta ? { tableMeta: projectedTableMeta } : {}),
  };
};

const isPureRemovedFence = (b: RenderedMarkdownBlock | undefined): boolean =>
  Boolean(
    b &&
    b.kind === "fence" &&
    b.lines.length > 0 &&
    b.lines.every((l) => l.leftRange !== null && l.rightRange === null),
  );

const isPureAddedFence = (b: RenderedMarkdownBlock | undefined): boolean =>
  Boolean(
    b &&
    b.kind === "fence" &&
    b.lines.length > 0 &&
    b.lines.every((l) => l.rightRange !== null && l.leftRange === null),
  );

/**
 * Aligns rendered lines row-by-row across `LEFT` and `RIGHT` for Split rendered view (C):
 * - Paired (`unchanged` / `edited`) lines occupy the same `SplitMarkdownRow` with per-side
 *   word marks (`leftHtml` with `<del>`, `rightHtml` with `<ins>`).
 * - Unpaired list items and table rows emit a row with `null` on the opposite side (`isTableGap: true`
 *   inside tables) so surrounding matched items/rows remain aligned row-for-row.
 * - Unpaired removed and added lines inside a code fence (or across adjacent removed/added fence blocks)
 *   pair positionally row-by-row with `null` gaps for any length difference.
 */
const buildSplitRowsFromBlocks = (blocks: readonly RenderedMarkdownBlock[]): SplitMarkdownRow[] => {
  const rows: SplitMarkdownRow[] = [];
  let rowCounter = 0;

  let bIdx = 0;
  while (bIdx < blocks.length) {
    const block = blocks[bIdx]!;
    const nextBlock = blocks[bIdx + 1];

    if (isPureRemovedFence(block) && isPureAddedFence(nextBlock)) {
      const removedLines = block.lines;
      const addedLines = nextBlock!.lines;
      const len = Math.max(removedLines.length, addedLines.length);
      for (let k = 0; k < len; k++) {
        const lLine = removedLines[k];
        const rLine = addedLines[k];
        rows.push({
          id: `split-row-${rowCounter++}`,
          blockId: nextBlock!.id,
          blockKind: "fence",
          left: lLine ? toLeftSideLine(lLine) : null,
          right: rLine ? toRightSideLine(rLine) : null,
          isTableGap: false,
        });
      }
      bIdx += 2;
      continue;
    }

    let lIdx = 0;
    while (lIdx < block.lines.length) {
      const line = block.lines[lIdx]!;
      if (line.fenceMeta !== undefined && (line.leftRange === null || line.rightRange === null)) {
        const fenceListDepth = line.listMeta?.depth ?? null;
        const removedRun: RenderedMarkdownLine[] = [];
        const addedRun: RenderedMarkdownLine[] = [];
        while (
          lIdx < block.lines.length &&
          block.lines[lIdx]!.fenceMeta !== undefined &&
          (block.lines[lIdx]!.leftRange === null || block.lines[lIdx]!.rightRange === null) &&
          (block.lines[lIdx]!.listMeta?.depth ?? null) === fenceListDepth
        ) {
          const cur = block.lines[lIdx]!;
          if (cur.leftRange !== null) removedRun.push(cur);
          else if (cur.rightRange !== null) addedRun.push(cur);
          lIdx++;
        }
        const len = Math.max(removedRun.length, addedRun.length);
        for (let k = 0; k < len; k++) {
          const lLine = removedRun[k];
          const rLine = addedRun[k];
          rows.push({
            id: `split-row-${rowCounter++}`,
            blockId: block.id,
            blockKind: block.kind,
            left: lLine ? toLeftSideLine(lLine) : null,
            right: rLine ? toRightSideLine(rLine) : null,
            isTableGap: false,
          });
        }
        continue;
      }

      if (line.leftRange !== null && line.rightRange !== null) {
        rows.push({
          id: `split-row-${rowCounter++}`,
          blockId: block.id,
          blockKind: block.kind,
          left: toLeftSideLine(line),
          right: toRightSideLine(line),
          isTableGap: false,
        });
      } else if (line.leftRange !== null) {
        rows.push({
          id: `split-row-${rowCounter++}`,
          blockId: block.id,
          blockKind: block.kind,
          left: toLeftSideLine(line),
          right: null,
          isTableGap: block.kind === "table" || line.tableMeta !== undefined,
        });
      } else if (line.rightRange !== null) {
        rows.push({
          id: `split-row-${rowCounter++}`,
          blockId: block.id,
          blockKind: block.kind,
          left: null,
          right: toRightSideLine(line),
          isTableGap: block.kind === "table" || line.tableMeta !== undefined,
        });
      }
      lIdx++;
    }
    bIdx++;
  }

  // Recompute per-side table isFirstRow / isLastRow / isAfterGap across each tableId so each side's
  // first, post-gap, and last non-gap table row gets its own top/bottom border and scroller chrome.
  const leftTableRowsById = new Map<string, { line: RenderedMarkdownLine; afterGap: boolean }[]>();
  const rightTableRowsById = new Map<string, { line: RenderedMarkdownLine; afterGap: boolean }[]>();
  const leftSawGapByTable = new Map<string, boolean>();
  const rightSawGapByTable = new Map<string, boolean>();
  for (const r of rows) {
    const tid = r.left?.tableMeta?.tableId ?? r.right?.tableMeta?.tableId;
    if (!tid) continue;
    if (r.left?.tableMeta) {
      let list = leftTableRowsById.get(tid);
      if (!list) {
        list = [];
        leftTableRowsById.set(tid, list);
      }
      list.push({ line: r.left, afterGap: leftSawGapByTable.get(tid) ?? false });
      leftSawGapByTable.set(tid, false);
    } else if (r.isTableGap) {
      leftSawGapByTable.set(tid, true);
    }
    if (r.right?.tableMeta) {
      let list = rightTableRowsById.get(tid);
      if (!list) {
        list = [];
        rightTableRowsById.set(tid, list);
      }
      list.push({ line: r.right, afterGap: rightSawGapByTable.get(tid) ?? false });
      rightSawGapByTable.set(tid, false);
    } else if (r.isTableGap) {
      rightSawGapByTable.set(tid, true);
    }
  }
  for (const list of leftTableRowsById.values()) {
    list.forEach(({ line: l, afterGap }, idx) => {
      if (l.tableMeta) {
        l.tableMeta = {
          ...l.tableMeta,
          isFirstRow: idx === 0,
          isLastRow: idx === list.length - 1,
          isAfterGap: afterGap,
        };
      }
    });
  }
  for (const list of rightTableRowsById.values()) {
    list.forEach(({ line: l, afterGap }, idx) => {
      if (l.tableMeta) {
        l.tableMeta = {
          ...l.tableMeta,
          isFirstRow: idx === 0,
          isLastRow: idx === list.length - 1,
          isAfterGap: afterGap,
        };
      }
    });
  }

  // Recompute per-side fence isFirstLine / isLastLine across each fenceId so unequal-height
  // fences in Split view get their own top and bottom card borders per column.
  const leftFenceRowsById = new Map<string, RenderedMarkdownLine[]>();
  const rightFenceRowsById = new Map<string, RenderedMarkdownLine[]>();
  for (const r of rows) {
    if (r.left?.fenceMeta) {
      const fid = r.left.fenceMeta.fenceId;
      let list = leftFenceRowsById.get(fid);
      if (!list) {
        list = [];
        leftFenceRowsById.set(fid, list);
      }
      list.push(r.left);
    }
    if (r.right?.fenceMeta) {
      const fid = r.right.fenceMeta.fenceId;
      let list = rightFenceRowsById.get(fid);
      if (!list) {
        list = [];
        rightFenceRowsById.set(fid, list);
      }
      list.push(r.right);
    }
  }
  for (const list of leftFenceRowsById.values()) {
    list.forEach((l, idx) => {
      if (l.fenceMeta) {
        l.fenceMeta = {
          ...l.fenceMeta,
          isFirstLine: idx === 0,
          isLastLine: idx === list.length - 1,
        };
      }
    });
  }
  for (const list of rightFenceRowsById.values()) {
    list.forEach((l, idx) => {
      if (l.fenceMeta) {
        l.fenceMeta = {
          ...l.fenceMeta,
          isFirstLine: idx === 0,
          isLastLine: idx === list.length - 1,
        };
      }
    });
  }

  return rows;
};

export const buildSplitMarkdownRows = (model: MarkdownDiffModel): SplitMarkdownRow[] => [
  ...model.splitRows,
];

export const buildRenderedNavModel = (
  model: MarkdownDiffModel,
  options?: { splitView?: boolean },
): {
  readonly rows: readonly string[];
  readonly targets: (coverage: Coverage) => readonly string[];
  readonly unified: {
    readonly rows: readonly string[];
    readonly targets: (coverage: Coverage) => readonly string[];
  };
  readonly split: {
    readonly rows: readonly string[];
    readonly targets: (coverage: Coverage) => readonly string[];
  };
} => {
  const unifiedRows = model.lines.map((l) => `${l.primarySide}:${l.primaryLine}`);
  const unifiedTargets = (coverage: Coverage): readonly string[] => {
    const out: string[] = [];
    for (const line of model.lines) {
      if (line.changedLeftLines.length === 0 && line.changedRightLines.length === 0) continue;
      const fakeLines: DiffLine[] = [
        ...line.changedLeftLines.map((n): DiffLine => ({
          type: "del",
          oldNumber: n,
          newNumber: null,
          text: "",
        })),
        ...line.changedRightLines.map((n): DiffLine => ({
          type: "add",
          oldNumber: null,
          newNumber: n,
          text: "",
        })),
      ];
      if (fakeLines.some((dl) => !isLineCovered(dl, coverage))) {
        out.push(`${line.primarySide}:${line.primaryLine}`);
      }
    }
    return out;
  };

  const splitRowsModel = buildSplitMarkdownRows(model);
  const splitRows: string[] = [];
  for (const row of splitRowsModel) {
    if (row.left) splitRows.push(`LEFT:${row.left.primaryLine}`);
    if (row.right) splitRows.push(`RIGHT:${row.right.primaryLine}`);
  }
  const splitTargets = (coverage: Coverage): readonly string[] => {
    const out: string[] = [];
    for (const row of splitRowsModel) {
      if (
        row.left &&
        row.left.changedLeftLines.length > 0 &&
        row.left.changedLeftLines.some((n) => !coverage.coveredOld.has(n))
      ) {
        out.push(`LEFT:${row.left.primaryLine}`);
      }
      if (
        row.right &&
        row.right.changedRightLines.length > 0 &&
        row.right.changedRightLines.some((n) => !coverage.coveredNew.has(n))
      ) {
        out.push(`RIGHT:${row.right.primaryLine}`);
      }
    }
    return out;
  };

  const unified = { rows: unifiedRows, targets: unifiedTargets };
  const split = { rows: splitRows, targets: splitTargets };
  const active = options?.splitView ? split : unified;
  return {
    rows: active.rows,
    targets: active.targets,
    unified,
    split,
  };
};

export const buildRenderedFindModel = (
  model: MarkdownDiffModel,
): {
  readonly unified: {
    readonly cells: readonly (readonly { side: Side; line: number; text: string }[])[];
    readonly keys: ReadonlyMap<string, number>;
  };
  readonly split: {
    readonly cells: readonly (readonly { side: Side; line: number; text: string }[])[];
    readonly keys: ReadonlyMap<string, number>;
  };
} => {
  const unifiedCells: (readonly { side: Side; line: number; text: string }[])[] = [];
  const unifiedKeys = new Map<string, number>();

  model.lines.forEach((line, rowIdx) => {
    const key = `${line.primarySide}:${line.primaryLine}`;
    const text = line.tableMeta
      ? tableRowFindText(line.tableMeta.unifiedCells)
      : line.status === "edited"
        ? decodeHtmlText(line.unifiedHtml)
        : line.plainText;
    unifiedCells.push([{ side: line.primarySide, line: line.primaryLine, text }]);
    if (!unifiedKeys.has(key)) {
      unifiedKeys.set(key, rowIdx);
    }
    if (line.leftRange) {
      for (let ln = line.leftRange[0]; ln <= line.leftRange[1]; ln++) {
        const k = `LEFT:${ln}`;
        if (!unifiedKeys.has(k)) unifiedKeys.set(k, rowIdx);
      }
    }
    if (line.rightRange) {
      for (let ln = line.rightRange[0]; ln <= line.rightRange[1]; ln++) {
        const k = `RIGHT:${ln}`;
        if (!unifiedKeys.has(k)) unifiedKeys.set(k, rowIdx);
      }
    }
  });

  const splitRows = buildSplitMarkdownRows(model);
  const splitCells: (readonly { side: Side; line: number; text: string }[])[] = [];
  const splitKeys = new Map<string, number>();

  splitRows.forEach((row, rowIdx) => {
    const rowCells: { side: Side; line: number; text: string }[] = [];
    if (row.left) {
      const leftText = row.left.tableMeta
        ? tableRowFindText(row.left.tableMeta.leftCells ?? row.left.tableMeta.unifiedCells)
        : row.left.status === "edited" && row.left.leftHtml
          ? decodeHtmlText(row.left.leftHtml)
          : row.left.plainText;
      rowCells.push({ side: "LEFT", line: row.left.primaryLine, text: leftText });
      const primaryKey = `LEFT:${row.left.primaryLine}`;
      if (!splitKeys.has(primaryKey)) splitKeys.set(primaryKey, rowIdx);
      if (row.left.leftRange) {
        for (let ln = row.left.leftRange[0]; ln <= row.left.leftRange[1]; ln++) {
          const k = `LEFT:${ln}`;
          if (!splitKeys.has(k)) splitKeys.set(k, rowIdx);
        }
      }
    }
    if (row.right) {
      const rightText = row.right.tableMeta
        ? tableRowFindText(row.right.tableMeta.rightCells ?? row.right.tableMeta.unifiedCells)
        : row.right.status === "edited" && row.right.rightHtml
          ? decodeHtmlText(row.right.rightHtml)
          : row.right.plainText;
      rowCells.push({ side: "RIGHT", line: row.right.primaryLine, text: rightText });
      const primaryKey = `RIGHT:${row.right.primaryLine}`;
      if (!splitKeys.has(primaryKey)) splitKeys.set(primaryKey, rowIdx);
      if (row.right.rightRange) {
        for (let rn = row.right.rightRange[0]; rn <= row.right.rightRange[1]; rn++) {
          const k = `RIGHT:${rn}`;
          if (!splitKeys.has(k)) splitKeys.set(k, rowIdx);
        }
      }
    }
    splitCells.push(rowCells);
  });

  return {
    unified: { cells: unifiedCells, keys: unifiedKeys },
    split: { cells: splitCells, keys: splitKeys },
  };
};
