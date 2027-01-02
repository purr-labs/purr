// Checks blocks read back from the disk cache before they are trusted.
import type { BlockKind, CodeBlock } from "@purr/api-types";

/** A record, so that a kind added to the type cannot be left out here. */
const KINDS: Record<BlockKind, true> = {
  function: true,
  method: true,
  callback: true,
  if: true,
  else: true,
  loop: true,
  try: true,
  catch: true,
  finally: true,
  switch: true,
  case: true,
  class: true,
  namespace: true,
  object: true,
  array: true,
  element: true,
  block: true,
  scope: true,
  entry: true,
};

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const isCount = (value: unknown, min: number): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= min;

const isPosition = (value: unknown): value is Record<string, unknown> & CodeBlock["start"] =>
  isObject(value) && isCount(value.line, 1) && isCount(value.column, 0);

const isMark = (value: unknown): boolean => isPosition(value) && isCount(value.length, 1);

const isBefore = (a: CodeBlock["start"], b: CodeBlock["start"]): boolean =>
  a.line < b.line || (a.line === b.line && a.column < b.column);

type Opener = Pick<CodeBlock, "start" | "openerEnd" | "joinTo">;

const isOpener = (value: unknown): value is Record<string, unknown> & Opener =>
  isObject(value) &&
  isPosition(value.start) &&
  isPosition(value.openerEnd) &&
  !isBefore(value.openerEnd, value.start) &&
  (value.joinTo === undefined ||
    (isCount(value.joinTo, value.start.line) && value.joinTo < value.openerEnd.line));

/** Openers in source order, all before `block`. */
const areOpenersBefore = (value: unknown, block: Opener): boolean =>
  Array.isArray(value) &&
  value.length > 0 &&
  value.every(isOpener) &&
  value.every((past, i) => !isBefore((value[i + 1] ?? block).start, past.openerEnd));

/** An earlier block: a parent and the branch an `else` follows both come first. */
const isEarlier = (value: unknown, index: number): boolean => isCount(value, 0) && value < index;

const isBlock = (value: unknown, index: number): boolean =>
  isOpener(value) &&
  typeof value.kind === "string" &&
  Object.hasOwn(KINDS, value.kind) &&
  isCount(value.close, value.start.line) &&
  (value.parent === null || isEarlier(value.parent, index)) &&
  (value.named === undefined || value.named === true) &&
  (value.elseOf === undefined || isEarlier(value.elseOf, index)) &&
  (value.elsePast === undefined || areOpenersBefore(value.elsePast, value)) &&
  (value.elseCut === undefined || value.elseCut === true) &&
  (value.marks === undefined ||
    (Array.isArray(value.marks) && value.marks.length === 2 && value.marks.every(isMark)));

const isBlocks = (value: unknown): value is CodeBlock[] =>
  Array.isArray(value) && value.every(isBlock);

export const decodeBlocks = (parsed: unknown): CodeBlock[] | null | undefined =>
  parsed === null || isBlocks(parsed) ? parsed : undefined;
