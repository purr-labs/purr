import type { DiffFile, DiffHunk, DiffLine, Side } from "@purr/api-types";

import { diffBlock, type Segment, type WhitespaceMarks } from "./blockDiff.ts";

export const CONTEXT_STEPS = [3, 12, 100000];
export const FULL_CONTEXT = CONTEXT_STEPS[CONTEXT_STEPS.length - 1] ?? 100_000;

export const contextLabel = (context: number): string =>
  context >= 100000 ? "full file" : `${context} lines`;

export const nextContext = (context: number): number =>
  CONTEXT_STEPS[(CONTEXT_STEPS.indexOf(context) + 1) % CONTEXT_STEPS.length] ?? context;

export interface LinePair {
  left: DiffLine | null;
  right: DiffLine | null;
}

/** A hunk's split-view rows, and each changed line's intraline marks. */
export interface HunkLayout {
  pairs: LinePair[];
  /** Marked segments per del/add line; a line with none is absent. */
  marks: Map<DiffLine, readonly Segment[]>;
}

/**
 * Which whitespace changes a file's intraline marks show, from how the
 * server says the reader's whitespace toggle treated it (`DiffFile.whitespace`):
 * none where every whitespace change was hidden, all but trailing where only
 * trailing whitespace was (indentation kept), all when whitespace is shown.
 * Marking what the toggle hid would contradict it.
 */
export const whitespaceMarks = (file: Pick<DiffFile, "whitespace">): WhitespaceMarks =>
  file.whitespace === "hidden"
    ? "none"
    : file.whitespace === "indentation"
      ? "except-trailing"
      : "all";

/** A row's text as `side` shows it: a context row's old side may differ (`DiffLine.oldText`). */
export const lineTextOn = (line: Pick<DiffLine, "text" | "oldText">, side: Side): string =>
  side === "LEFT" ? (line.oldText ?? line.text) : line.text;

/**
 * Per lines array and whitespace setting, with the length the array had:
 * thread placement builds merged hunks by pushing onto a fresh array, so a
 * length change means the layout is stale.
 */
const layouts: Record<
  WhitespaceMarks,
  WeakMap<readonly DiffLine[], { length: number; layout: HunkLayout }>
> = { all: new WeakMap(), "except-trailing": new WeakMap(), none: new WeakMap() };

/**
 * Lays out one hunk. Context lines pair with themselves; each change block
 * (a run of dels, then the adds right after it) goes through `diffBlock`,
 * which decides both which old line sits beside which new line and what gets
 * marked. Split view, unified view and the section height estimate all read
 * this one answer, and the cache hands every re-render the same pair and
 * marks references (the rows' memo props must stay stable).
 */
export const hunkLayout = (
  lines: readonly DiffLine[],
  whitespace: WhitespaceMarks = "all",
): HunkLayout => {
  const cache = layouts[whitespace];
  const cached = cache.get(lines);
  if (cached && cached.length === lines.length) return cached.layout;
  const pairs: LinePair[] = [];
  const marks = new Map<DiffLine, readonly Segment[]>();
  let index = 0;
  while (index < lines.length) {
    const line = lines[index]!;
    if (line.type === "context") {
      pairs.push({ left: line, right: line });
      index += 1;
      continue;
    }
    if (line.type === "meta") {
      index += 1;
      continue;
    }
    const dels: DiffLine[] = [];
    const adds: DiffLine[] = [];
    while (index < lines.length && lines[index]!.type === "del") dels.push(lines[index++]!);
    while (index < lines.length && lines[index]!.type === "add") adds.push(lines[index++]!);
    if (dels.length === 0 || adds.length === 0) {
      for (const del of dels) pairs.push({ left: del, right: null });
      for (const add of adds) pairs.push({ left: null, right: add });
      continue;
    }
    const block = diffBlock(
      dels.map((del) => del.text),
      adds.map((add) => add.text),
      { whitespace },
    );
    for (const [o, n] of block.rows) {
      pairs.push({ left: o === null ? null : dels[o]!, right: n === null ? null : adds[n]! });
    }
    block.oldMarks.forEach((segments, k) => {
      if (segments.length > 0) marks.set(dels[k]!, segments);
    });
    block.newMarks.forEach((segments, k) => {
      if (segments.length > 0) marks.set(adds[k]!, segments);
    });
  }
  const layout = { pairs, marks };
  cache.set(lines, { length: lines.length, layout });
  return layout;
};

/** Split view's rows for one hunk (see `hunkLayout`). */
export const splitPairs = (
  lines: readonly DiffLine[],
  whitespace: WhitespaceMarks = "all",
): LinePair[] => hunkLayout(lines, whitespace).pairs;

const IMAGE_EXTENSIONS = new Set([
  ".png",
  ".jpg",
  ".jpeg",
  ".gif",
  ".webp",
  ".svg",
  ".ico",
  ".bmp",
  ".avif",
  ".tif",
  ".tiff",
]);

/**
 * Returns true if the file path has a supported image extension.
 */
export const isImageFilename = (path: string | null | undefined): boolean => {
  if (!path) return false;
  const clean = path.split("?")[0]?.split("#")[0] ?? "";
  const dot = clean.lastIndexOf(".");
  if (dot === -1) return false;
  return IMAGE_EXTENSIONS.has(clean.slice(dot).toLowerCase());
};

/**
 * Returns true if the file path has an SVG extension.
 */
export const isSvgFilename = (path: string | null | undefined): boolean => {
  if (!path) return false;
  const clean = path.split("?")[0]?.split("#")[0] ?? "";
  const dot = clean.lastIndexOf(".");
  if (dot === -1) return false;
  return clean.slice(dot).toLowerCase() === ".svg";
};

/**
 * Returns true if the file path has a Markdown extension (.md or .markdown, case-insensitive).
 */
export const isMarkdownFilename = (path: string | null | undefined): boolean => {
  if (!path) return false;
  const clean = path.split("?")[0]?.split("#")[0] ?? "";
  const dot = clean.lastIndexOf(".");
  if (dot === -1) return false;
  const ext = clean.slice(dot).toLowerCase();
  return ext === ".md" || ext === ".markdown";
};

/**
 * Returns true if the file path has a standalone Mermaid extension (.mmd or .mermaid, case-insensitive).
 */
export const isMermaidFilename = (path: string | null | undefined): boolean => {
  if (!path) return false;
  const clean = path.split("?")[0]?.split("#")[0] ?? "";
  const dot = clean.lastIndexOf(".");
  if (dot === -1) return false;
  const ext = clean.slice(dot).toLowerCase();
  return ext === ".mmd" || ext === ".mermaid";
};

/** Whether a file by this name can be shown rendered as well as by its lines. */
export const hasRenderedView = (path: string | null | undefined): boolean =>
  isMarkdownFilename(path) || isSvgFilename(path) || isMermaidFilename(path);

export type OneSided = "added" | "removed";

export interface OneSidedTarget {
  readonly hunks?: readonly DiffHunk[] | null;
  readonly regions?: readonly number[] | null;
  readonly binary?: boolean | null;
  readonly path?: string | null;
  readonly oldPath?: string | null;
  readonly displayPath?: string | null;
}

const oneSidedCache = new WeakMap<object, OneSided | null>();

const computeOneSided = (target: OneSidedTarget): OneSided | null => {
  if (target.binary) return null;
  const path = target.path ?? target.oldPath ?? target.displayPath;
  if (isImageFilename(path)) return null;

  if (target.hunks) {
    if (target.hunks.length === 0) return null;
    let hasAdd = false;
    let hasDel = false;
    for (const hunk of target.hunks) {
      // What a stop of a walkthrough leaves out counts too: the file is of one shape in all of them.
      for (const line of hunk.elsewhere?.rows ?? hunk.lines) {
        if (line.type === "context") return null;
        if (line.type === "add") hasAdd = true;
        else if (line.type === "del") hasDel = true;
      }
    }
    if (hasAdd && !hasDel) return "added";
    if (hasDel && !hasAdd) return "removed";
    return null;
  }

  if (target.regions && target.regions.length >= 4) {
    let allAdd = true;
    let allDel = true;
    for (let i = 0; i + 3 < target.regions.length; i += 4) {
      const oldStart = target.regions[i] ?? 0;
      const oldCount = target.regions[i + 1] ?? 0;
      const newStart = target.regions[i + 2] ?? 0;
      const newCount = target.regions[i + 3] ?? 0;
      if (oldStart !== 0 || oldCount !== 0 || newCount === 0) allAdd = false;
      if (newStart !== 0 || newCount !== 0 || oldCount === 0) allDel = false;
    }
    if (allAdd && !allDel) return "added";
    if (allDel && !allAdd) return "removed";
    return null;
  }

  return null;
};

/**
 * Returns "added" if every changed line in the shown diff is an addition,
 * "removed" if every changed line is a deletion, or null if the diff is
 * two-sided, empty, binary, image, or unchanged.
 */
export const isOneSided = (target: OneSidedTarget | null | undefined): OneSided | null => {
  if (!target || typeof target !== "object") return null;
  const cached = oneSidedCache.get(target);
  if (cached !== undefined) return cached;
  const result = computeOneSided(target);
  oneSidedCache.set(target, result);
  return result;
};

/**
 * The single active side for a one-sided file: RIGHT for an added file,
 * LEFT for a removed file, or null for two-sided / non-text files.
 */
export const oneSidedSide = (file: OneSidedTarget | null | undefined): Side | null => {
  const one = isOneSided(file);
  return one === "added" ? "RIGHT" : one === "removed" ? "LEFT" : null;
};

/**
 * Effective display view: split view renders as unified single-column for
 * one-sided files.
 */
export const effectiveView = (
  view: "unified" | "split",
  file: OneSidedTarget | null | undefined,
): "unified" | "split" => (view === "split" && isOneSided(file) ? "unified" : view);
