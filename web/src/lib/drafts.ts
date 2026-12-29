import type { ReviewPayload, Side } from "@purr/api-types";

import { withoutDeadUploads, type UploadSwap } from "./attachments.ts";
import { fileMapInScope } from "./files.ts";
import { scopeRevs, type SessionWithRanges } from "./scope.ts";
import {
  anchorKey,
  headPathOf,
  lineMapRequestsForAnchors,
  pathAtScopeCached,
  placeAnchor,
  placedRangeStart,
  type AnchorSession,
  type AnchorSource,
  type BlobRef,
  type DiffSides,
  type LineMapLookup,
  type Placement,
  type UnplacedReason,
} from "./threadPlacement.ts";
import { commentSnippet, sideLineLabel, threadAnchorLine } from "./threads.ts";

/**
 * The draft key for a line (or range) composer: its file plus its anchor, so two
 * composers on different lines — or on the same line of different files — keep
 * their own text, and reopening the same anchor finds it again.
 */
export const lineDraftKey = (
  path: string | null,
  side: Side,
  line: number,
  startLine?: number,
  startSide?: Side,
): string => {
  const crossSide =
    startLine !== undefined && startSide !== undefined && startSide !== side ? `:${startSide}` : "";
  return `line|${path ?? ""}|${side}:${startLine === undefined ? "" : `${startLine}-`}${line}${crossSide}`;
};

/**
 * The key a line composer's text is kept under: the draft it was opened with, or the one its
 * own anchor names. Two drafts can share an anchor, so a key is never rebuilt from it elsewhere.
 */
export const composerDraftKey = (target: {
  readonly path?: string | null;
  readonly side: Side;
  readonly line: number;
  readonly startLine?: number;
  readonly startSide?: Side;
  readonly draftKey?: string;
}): string =>
  target.draftKey ??
  lineDraftKey(target.path ?? null, target.side, target.line, target.startLine, target.startSide);

/**
 * A key of the same anchor that no draft uses: the line's digits, padded with zeros, which
 * `parseDraftKey` reads as the same line. For a second draft on one path and line whose rows
 * read differently in the two revisions.
 */
export const freeLineDraftKey = (key: string, drafts: Readonly<Record<string, string>>): string => {
  let free = key;
  while (drafts[free] !== undefined) free = free.replace(/(\d+)(:(?:LEFT|RIGHT))?$/, "0$1$2");
  return free;
};

/** The draft key for a whole-file comment composer. */
export const fileDraftKey = (path: string): string => `file|${path}`;

/** The draft key of a reply being written to one thread, from any surface. */
export const replyDraftKey = (threadId: string): string => `reply|${threadId}`;

/** The draft key of an edit to one comment (review or conversation), from any surface. */
export const editDraftKey = (commentId: string): string => `edit|${commentId}`;

/**
 * The draft key of an edit the server refused because its queued comment was being posted
 * (409 `outbox-sending`). Keyed apart from `editDraftKey` so it outlives the comment row: the
 * refresh that swaps `local:<id>` for the posted comment unmounts the editor and orphans the
 * `edit|` draft, but this one stays in the unsent-drafts list until it is saved or discarded.
 */
export const postingEditDraftKey = (commentId: string): string => `posting-edit|${commentId}`;

/** The draft key of a conversation comment. */
export const conversationDraftKey = (): string => "conversation";

/**
 * The draft key of a pending review's overall body that could not be saved,
 * per identity (`owner`, a user id; null when the PR had no known identity):
 * each identity has its own pending review, so its unsaved body is offered
 * back only while that identity acts for the PR. Not an unsent-draft row —
 * the review drawer shows it in place of the saved body.
 */
export const reviewBodyDraftKey = (owner: string | null): string => `review-body|${owner ?? ""}`;

/**
 * The overall review text the drawer shows `owner`, or null for none: their body that could not
 * be saved earlier, being what they last wrote, in place of the pending review's saved one.
 */
export const shownReviewBody = (
  drafts: Readonly<Record<string, string>>,
  owner: string | null,
  review: Pick<ReviewPayload, "pending"> | undefined,
): { readonly text: string; readonly saved: boolean } | null => {
  const draft = drafts[reviewBodyDraftKey(owner)];
  if (draft !== undefined) return { text: draft, saved: false };
  return review?.pending ? { text: review.pending.body, saved: true } : null;
};

const LINE_ANCHOR_RE = /^(LEFT|RIGHT):(?:(\d+)-)?(\d+)(?::(LEFT|RIGHT))?$/;

const isSide = (value: string | undefined): value is Side => value === "LEFT" || value === "RIGHT";

export interface DraftRevs {
  readonly left: string;
  readonly right: string;
  readonly leftCommit: string | null;
  /**
   * The file's path on the left side: a push can pair the file with another one, so the diff
   * shown later may name a different left file. Absent on drafts saved before it was recorded.
   */
  readonly leftPath?: string | null;
}

/**
 * Companion anchor metadata stored alongside `drafts[key]` in `draftMeta[key]`.
 * Captures the scope and exact git blob revisions a draft was authored against
 * so line numbers map faithfully across commits, renames, and upstream pushes.
 */
export interface DraftMeta {
  readonly scope?: string;
  readonly oldPath?: string | null;
  readonly rightStartLine?: number;
  readonly leftEndLine?: number;
  readonly revs?: DraftRevs;
  /**
   * Reply and edit drafts only: the user id of the identity the draft belongs
   * to, recorded the first time its target is seen editable (or visible) as
   * that identity. Its target is judged only against reviews read as that
   * identity; absent on drafts saved before identities were recorded.
   */
  readonly owner?: string;
}

export const EMPTY_DRAFT_META: Readonly<Record<string, DraftMeta>> = Object.freeze({});

export type ParsedDraftKey =
  | {
      readonly kind: "line";
      readonly key: string;
      readonly path: string;
      readonly side: Side;
      readonly line: number;
      readonly startLine?: number;
      readonly startSide?: Side;
    }
  | {
      readonly kind: "file";
      readonly key: string;
      readonly path: string;
    }
  | {
      readonly kind: "reply";
      readonly key: string;
      readonly threadId: string;
    }
  | {
      readonly kind: "edit";
      readonly key: string;
      readonly commentId: string;
    }
  | {
      readonly kind: "posting-edit";
      readonly key: string;
      readonly commentId: string;
    }
  | {
      readonly kind: "conversation";
      readonly key: string;
    }
  | {
      readonly kind: "review-body";
      readonly key: string;
      readonly owner: string | null;
    };

export type LineDraftEntry = Extract<ParsedDraftKey, { kind: "line" }> & {
  readonly text: string;
  readonly meta?: DraftMeta;
};

export type FileDraftEntry = Extract<ParsedDraftKey, { kind: "file" }> & {
  readonly text: string;
  readonly meta?: DraftMeta;
};

export type ReplyDraftEntry = Extract<ParsedDraftKey, { kind: "reply" }> & {
  readonly text: string;
};

export type EditDraftEntry = Extract<ParsedDraftKey, { kind: "edit" }> & {
  readonly text: string;
};

export type PostingEditDraftEntry = Extract<ParsedDraftKey, { kind: "posting-edit" }> & {
  readonly text: string;
};

export type ConversationDraftEntry = Extract<ParsedDraftKey, { kind: "conversation" }> & {
  readonly text: string;
};

export type DraftEntry =
  | LineDraftEntry
  | FileDraftEntry
  | ReplyDraftEntry
  | EditDraftEntry
  | PostingEditDraftEntry
  | ConversationDraftEntry;

export const parseDraftKey = (key: string): ParsedDraftKey | null => {
  if (key === "conversation") {
    return { kind: "conversation", key };
  }
  if (key.startsWith("line|")) {
    const rest = key.slice(5);
    const sep = rest.lastIndexOf("|");
    if (sep < 0) return null;
    const path = rest.slice(0, sep);
    const anchor = rest.slice(sep + 1);
    const match = LINE_ANCHOR_RE.exec(anchor);
    if (!match) return null;
    const side = match[1];
    const startRaw = match[2];
    const lineRaw = match[3];
    const startSideRaw = match[4];
    if (!isSide(side) || !lineRaw) return null;
    const line = Number.parseInt(lineRaw, 10);
    if (!Number.isSafeInteger(line) || line < 1) return null;
    const startLine = startRaw !== undefined ? Number.parseInt(startRaw, 10) : undefined;
    if (startLine !== undefined && (!Number.isSafeInteger(startLine) || startLine < 1)) {
      return null;
    }
    const startSide = isSide(startSideRaw) ? startSideRaw : undefined;
    return {
      kind: "line",
      key,
      path,
      side,
      line,
      ...(startLine !== undefined ? { startLine } : {}),
      ...(startSide !== undefined ? { startSide } : {}),
    };
  }
  if (key.startsWith("file|")) {
    const path = key.slice(5);
    if (!path) return null;
    return { kind: "file", key, path };
  }
  if (key.startsWith("reply|")) {
    const threadId = key.slice(6);
    if (!threadId) return null;
    return { kind: "reply", key, threadId };
  }
  if (key.startsWith("edit|")) {
    const commentId = key.slice(5);
    if (!commentId) return null;
    return { kind: "edit", key, commentId };
  }
  if (key.startsWith("posting-edit|")) {
    const commentId = key.slice(13);
    if (!commentId) return null;
    return { kind: "posting-edit", key, commentId };
  }
  if (key.startsWith("review-body|")) {
    const owner = key.slice(12);
    return { kind: "review-body", key, owner: owner === "" ? null : owner };
  }
  return null;
};

export const MAX_PERSISTED_DRAFTS = 500;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * Validates a persisted `PrUiState.drafts` map on read from disk: only keys
 * recognized by `parseDraftKey` with non-blank prose survive, preserving exact
 * user whitespace (leading indentation, trailing quote newlines).
 */
export const asDrafts = (value: unknown): Readonly<Record<string, string>> | undefined => {
  if (!isRecord(value)) return undefined;
  const out: Record<string, string> = {};
  let count = 0;
  for (const [key, raw] of Object.entries(value)) {
    if (count >= MAX_PERSISTED_DRAFTS) break;
    if (typeof raw !== "string") continue;
    // An upload a reload ended would leave its placeholder to be posted.
    const text = withoutDeadUploads(raw);
    if (text.trim().length === 0) continue;
    if (parseDraftKey(key) === null) continue;
    out[key] = text;
    count += 1;
  }
  return out;
};

const asDraftRevs = (value: unknown): DraftRevs | undefined => {
  if (!isRecord(value)) return undefined;
  const { left, right, leftCommit, leftPath } = value;
  if (typeof left !== "string" || typeof right !== "string") return undefined;
  if (leftCommit !== null && typeof leftCommit !== "string") return undefined;
  const named = leftPath === null || typeof leftPath === "string";
  return { left, right, leftCommit, ...(named ? { leftPath } : {}) };
};

const asLineNumber = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 1 ? value : undefined;

export const asDraftMetaMap = (
  value: unknown,
  validDrafts?: Readonly<Record<string, string>>,
): Readonly<Record<string, DraftMeta>> | undefined => {
  if (!isRecord(value)) return undefined;
  const out: Record<string, DraftMeta> = {};
  for (const [key, raw] of Object.entries(value)) {
    if (validDrafts && validDrafts[key] === undefined) continue;
    if (parseDraftKey(key) === null || !isRecord(raw)) continue;
    const scope = typeof raw.scope === "string" && raw.scope.length > 0 ? raw.scope : undefined;
    const oldPath =
      raw.oldPath === null || typeof raw.oldPath === "string" ? raw.oldPath : undefined;
    const rightStartLine = asLineNumber(raw.rightStartLine);
    const leftEndLine = asLineNumber(raw.leftEndLine);
    const revs = asDraftRevs(raw.revs);
    const owner = typeof raw.owner === "string" && raw.owner.length > 0 ? raw.owner : undefined;
    if (
      scope === undefined &&
      oldPath === undefined &&
      rightStartLine === undefined &&
      leftEndLine === undefined &&
      revs === undefined &&
      owner === undefined
    ) {
      continue;
    }
    out[key] = {
      ...(scope !== undefined ? { scope } : {}),
      ...(oldPath !== undefined ? { oldPath } : {}),
      ...(rightStartLine !== undefined ? { rightStartLine } : {}),
      ...(leftEndLine !== undefined ? { leftEndLine } : {}),
      ...(revs !== undefined ? { revs } : {}),
      ...(owner !== undefined ? { owner } : {}),
    };
  }
  return out;
};

/* ------------------------------------------- canonical rename & path mapping */

/**
 * Resolves a draft's path to its canonical HEAD path across arbitrary commit
 * rename chains (`C1 -> C2 -> ... -> head`), using `headPathOf` from
 * `threadPlacement.ts` (`AGENTS.md` §5: one rename engine).
 */
export const draftHeadPath = (
  rawPath: string,
  meta: DraftMeta | undefined,
  session: AnchorSession | undefined,
): string => {
  if (!session || !rawPath) return rawPath;
  if (meta?.scope) {
    return headPathOf(session, meta.scope, rawPath);
  }
  if (session.headFiles.some((file) => file.path === rawPath)) {
    return rawPath;
  }
  for (let i = session.commits.length - 1; i >= 0; i--) {
    const commit = session.commits[i]!;
    if (commit.files?.some((file) => file.path === rawPath)) {
      return headPathOf(session, commit.oid, rawPath);
    }
    if (commit.files?.some((file) => file.oldPath === rawPath)) {
      const renamed = commit.files.find((file) => file.oldPath === rawPath)!;
      return headPathOf(session, commit.oid, renamed.path);
    }
  }
  return rawPath;
};

/**
 * Maps a draft's stored path (and optional authoring scope) into `viewingScope`'s
 * file namespace, handling forward renames (`C1 -> head`), backward renames
 * (`head -> C1`), and intermediate commits (`C1 -> C3` after a `C2` rename).
 */
export const resolveDraftScopePath = (
  rawPath: string,
  session: SessionWithRanges | undefined,
  viewingScope: string,
  meta?: DraftMeta,
): string => {
  if (!session || !rawPath) return rawPath;
  if (meta?.scope === viewingScope) return rawPath;
  const inScopeMap = fileMapInScope(session, viewingScope);
  const headPath = draftHeadPath(rawPath, meta, session);
  const mapped = pathAtScopeCached(session, viewingScope, headPath);
  if (inScopeMap.has(mapped)) return mapped;
  if (inScopeMap.has(rawPath)) return rawPath;
  return mapped;
};

/* ------------------------------------------- WeakMap-cached DraftIndex */

export const EMPTY_LINE_DRAFTS: readonly LineDraftEntry[] = Object.freeze([]);

export interface DraftIndex {
  readonly all: readonly DraftEntry[];
  readonly count: number;
  readonly lineDrafts: readonly LineDraftEntry[];
  readonly fileDrafts: readonly FileDraftEntry[];
  readonly replyByThreadId: ReadonlyMap<string, ReplyDraftEntry>;
  readonly editByCommentId: ReadonlyMap<string, EditDraftEntry>;
  readonly conversation: ConversationDraftEntry | null;
}

const EMPTY_DRAFT_INDEX: DraftIndex = Object.freeze({
  all: Object.freeze([]),
  count: 0,
  lineDrafts: EMPTY_LINE_DRAFTS,
  fileDrafts: Object.freeze([]),
  replyByThreadId: new Map(),
  editByCommentId: new Map(),
  conversation: null,
});

const indexCache = new WeakMap<
  Readonly<Record<string, string>>,
  WeakMap<Readonly<Record<string, DraftMeta>>, DraftIndex>
>();

export const draftIndex = (
  drafts: Readonly<Record<string, string>>,
  draftMeta: Readonly<Record<string, DraftMeta>> = EMPTY_DRAFT_META,
): DraftIndex => {
  let byMeta = indexCache.get(drafts);
  const cached = byMeta?.get(draftMeta);
  if (cached) return cached;

  const entries = Object.entries(drafts);
  if (entries.length === 0) {
    if (!byMeta) {
      byMeta = new WeakMap();
      indexCache.set(drafts, byMeta);
    }
    byMeta.set(draftMeta, EMPTY_DRAFT_INDEX);
    return EMPTY_DRAFT_INDEX;
  }

  const all: DraftEntry[] = [];
  const lineDrafts: LineDraftEntry[] = [];
  const fileDrafts: FileDraftEntry[] = [];
  const replyByThreadId = new Map<string, ReplyDraftEntry>();
  const editByCommentId = new Map<string, EditDraftEntry>();
  let conversation: ConversationDraftEntry | null = null;

  for (const [key, rawText] of entries) {
    if (rawText.trim().length === 0) continue;
    const parsed = parseDraftKey(key);
    if (!parsed) continue;
    const meta = draftMeta[key];
    switch (parsed.kind) {
      case "line": {
        const entry: LineDraftEntry = {
          ...parsed,
          text: rawText,
          ...(meta ? { meta } : {}),
        };
        all.push(entry);
        lineDrafts.push(entry);
        break;
      }
      case "file": {
        const entry: FileDraftEntry = {
          ...parsed,
          text: rawText,
          ...(meta ? { meta } : {}),
        };
        all.push(entry);
        fileDrafts.push(entry);
        break;
      }
      case "reply": {
        const entry: ReplyDraftEntry = { ...parsed, text: rawText };
        all.push(entry);
        replyByThreadId.set(entry.threadId, entry);
        break;
      }
      case "edit": {
        const entry: EditDraftEntry = { ...parsed, text: rawText };
        all.push(entry);
        editByCommentId.set(entry.commentId, entry);
        break;
      }
      case "posting-edit": {
        all.push({ ...parsed, text: rawText });
        break;
      }
      case "conversation": {
        const entry: ConversationDraftEntry = { ...parsed, text: rawText };
        all.push(entry);
        conversation = entry;
        break;
      }
    }
  }

  const built: DraftIndex =
    all.length === 0
      ? EMPTY_DRAFT_INDEX
      : {
          all,
          count: all.length,
          lineDrafts: lineDrafts.toSorted(
            (a, b) => a.line - b.line || a.side.localeCompare(b.side) || a.key.localeCompare(b.key),
          ),
          fileDrafts,
          replyByThreadId,
          editByCommentId,
          conversation,
        };

  if (!byMeta) {
    byMeta = new WeakMap();
    indexCache.set(drafts, byMeta);
  }
  byMeta.set(draftMeta, built);
  return built;
};

/** Returns the file-level draft for `scopePath` in `viewingScope` (across renames), or null. */
export const fileDraftForScopePath = (
  drafts: Readonly<Record<string, string>>,
  draftMeta: Readonly<Record<string, DraftMeta>>,
  session: SessionWithRanges | undefined,
  viewingScope: string,
  scopePath: string,
): FileDraftEntry | null => {
  const idx = draftIndex(drafts, draftMeta);
  if (idx.fileDrafts.length === 0 || !scopePath) return null;
  for (const entry of idx.fileDrafts) {
    if (
      entry.path === scopePath ||
      resolveDraftScopePath(entry.path, session, viewingScope, entry.meta) === scopePath
    ) {
      return entry;
    }
  }
  return null;
};

/** Returns all line drafts belonging to `scopePath` in `viewingScope` (across renames). */
export const lineDraftsForScopePath = (
  drafts: Readonly<Record<string, string>>,
  draftMeta: Readonly<Record<string, DraftMeta>>,
  session: SessionWithRanges | undefined,
  viewingScope: string,
  scopePath: string,
): readonly LineDraftEntry[] => {
  const idx = draftIndex(drafts, draftMeta);
  if (idx.lineDrafts.length === 0 || !scopePath) return EMPTY_LINE_DRAFTS;
  const matched = idx.lineDrafts.filter(
    (entry) =>
      entry.path === scopePath ||
      resolveDraftScopePath(entry.path, session, viewingScope, entry.meta) === scopePath,
  );
  return matched.length === 0 ? EMPTY_LINE_DRAFTS : matched;
};

/* ------------------------------------------- blob-aware line draft placement */

export interface PlacedLineDraft {
  readonly draft: LineDraftEntry;
  readonly side: Side;
  readonly line: number;
  readonly startLine: number | null;
  readonly startSide?: Side;
  readonly rightStartLine?: number;
  readonly leftEndLine?: number;
  readonly rangeLines: readonly number[];
}

export interface UnplacedLineDraft {
  readonly draft: LineDraftEntry;
  readonly reason: UnplacedReason;
}

export interface DraftPlacements {
  readonly groups: ReadonlyMap<string, readonly PlacedLineDraft[]>;
  readonly ranges: ReadonlySet<string>;
  readonly hidden: readonly Placement<LineDraftEntry>[];
  readonly unplaced: readonly UnplacedLineDraft[];
  readonly pending: readonly string[];
}

const EMPTY_GROUPS: ReadonlyMap<string, readonly PlacedLineDraft[]> = new Map();
const EMPTY_RANGES: ReadonlySet<string> = new Set();
const EMPTY_HIDDEN: readonly Placement<LineDraftEntry>[] = Object.freeze([]);
const EMPTY_UNPLACED: readonly UnplacedLineDraft[] = Object.freeze([]);
const EMPTY_PENDING: readonly string[] = Object.freeze([]);

export const NO_DRAFT_PLACEMENTS: DraftPlacements = Object.freeze({
  groups: EMPTY_GROUPS,
  ranges: EMPTY_RANGES,
  hidden: EMPTY_HIDDEN,
  unplaced: EMPTY_UNPLACED,
  pending: EMPTY_PENDING,
});

const isCrossSide = (entry: Pick<LineDraftEntry, "side" | "startLine" | "startSide">): boolean =>
  entry.startLine !== undefined && entry.startSide !== undefined && entry.startSide !== entry.side;

/**
 * Builds an `AnchorSource` for `entry` so `placeAnchor` / `lineMapRequestsForAnchors`
 * maps its line(s) from the blob it was authored on to the diff currently on screen.
 */
export const draftAnchorSource = (
  entry: LineDraftEntry,
  session: SessionWithRanges | undefined,
  sides: DiffSides,
): AnchorSource | null => {
  const meta = entry.meta;
  const cross = isCrossSide(entry);
  let sameSideStart: number | null = null;
  let endLine = entry.line;
  if (cross) {
    if (
      entry.side === "RIGHT" &&
      meta?.rightStartLine !== undefined &&
      meta.rightStartLine < entry.line
    ) {
      sameSideStart = meta.rightStartLine;
    }
  } else if (entry.startLine !== undefined && entry.startLine !== entry.line) {
    sameSideStart = Math.min(entry.startLine, entry.line);
    endLine = Math.max(entry.startLine, entry.line);
  }

  let sourceBlob: BlobRef | null = null;
  if (meta?.revs) {
    const rev = entry.side === "RIGHT" ? meta.revs.right : meta.revs.left;
    const blobPath = entry.side === "RIGHT" ? entry.path : (meta.oldPath ?? entry.path);
    if (rev && blobPath) sourceBlob = { rev, path: blobPath };
  } else if (meta?.scope && session) {
    const scoped = scopeRevs(session, meta.scope);
    const rev = entry.side === "RIGHT" ? scoped.head : scoped.base;
    const blobPath = entry.side === "RIGHT" ? entry.path : (meta.oldPath ?? entry.path);
    if (rev && blobPath) sourceBlob = { rev, path: blobPath };
  } else {
    sourceBlob = entry.side === "RIGHT" ? sides.right : sides.left;
  }

  if (!sourceBlob) return null;
  return {
    rev: sourceBlob.rev,
    path: sourceBlob.path,
    side: entry.side,
    line: endLine,
    startLine: sameSideStart,
    exactOnly: false,
  };
};

export const draftLineMapRequests = (
  entries: readonly LineDraftEntry[],
  session: SessionWithRanges,
  sides: DiffSides,
): { from: BlobRef; to: BlobRef }[] => {
  if (entries.length === 0) return [];
  const anchors: AnchorSource[] = [];
  for (const entry of entries) {
    const src = draftAnchorSource(entry, session, sides);
    if (src) anchors.push(src);
  }
  return anchors.length === 0 ? [] : lineMapRequestsForAnchors(anchors, session, sides);
};

export const placeLineDrafts = (
  entries: readonly LineDraftEntry[],
  session: SessionWithRanges | undefined,
  sides: DiffSides | null,
  lookup: LineMapLookup,
  present: ReadonlySet<string>,
): DraftPlacements => {
  if (entries.length === 0) return NO_DRAFT_PLACEMENTS;

  const groups = new Map<string, PlacedLineDraft[]>();
  const ranges = new Set<string>();
  const hidden: Placement<LineDraftEntry>[] = [];
  const unplaced: UnplacedLineDraft[] = [];
  const pending: string[] = [];

  for (const entry of entries) {
    if (!session || !sides) {
      // Fallback when session/revs are absent: exact match only against `present`.
      const cross = isCrossSide(entry);
      const lo = cross ? entry.line : Math.min(entry.startLine ?? entry.line, entry.line);
      const hi = cross ? entry.line : Math.max(entry.startLine ?? entry.line, entry.line);
      const key = anchorKey(entry.side, hi);
      if (!present.has(key)) {
        unplaced.push({ draft: entry, reason: "no-row" });
        continue;
      }
      const rangeLines: number[] = [];
      for (let n = lo; n <= hi; n++) {
        rangeLines.push(n);
        ranges.add(anchorKey(entry.side, n));
      }
      const placedItem: PlacedLineDraft = {
        draft: entry,
        side: entry.side,
        line: hi,
        startLine: lo < hi ? lo : null,
        ...(entry.startSide ? { startSide: entry.startSide } : {}),
        ...(entry.meta?.rightStartLine !== undefined
          ? { rightStartLine: entry.meta.rightStartLine }
          : {}),
        ...(entry.meta?.leftEndLine !== undefined ? { leftEndLine: entry.meta.leftEndLine } : {}),
        rangeLines,
      };
      const bucket = groups.get(key);
      if (bucket) bucket.push(placedItem);
      else groups.set(key, [placedItem]);
      continue;
    }

    const source = draftAnchorSource(entry, session, sides);
    if (!source) {
      unplaced.push({ draft: entry, reason: "not-in-blob" });
      continue;
    }
    const placed = placeAnchor(entry, source, sides, session, lookup);
    if (placed === "pending") {
      pending.push(entry.key);
      continue;
    }
    if (placed === "failed") {
      unplaced.push({ draft: entry, reason: "map-failed" });
      continue;
    }
    if (typeof placed === "string") {
      unplaced.push({ draft: entry, reason: placed });
      continue;
    }
    const endKey = anchorKey(placed.side, placed.line);
    const missingAnyRangeRow = placed.rangeLines.some(
      (row) => !present.has(anchorKey(placed.side, row)),
    );
    if (!present.has(endKey) || missingAnyRangeRow) {
      hidden.push(placed);
      continue;
    }
    const cross = isCrossSide(entry);
    const exactLeftMatches =
      cross &&
      entry.startSide === "LEFT" &&
      entry.startLine !== undefined &&
      (!entry.meta?.revs || entry.meta.revs.left === sides.left?.rev);
    const placedStart = cross
      ? exactLeftMatches
        ? (entry.startLine ?? null)
        : placedRangeStart(placed)
      : placedRangeStart(placed);
    const placedStartSide = cross && exactLeftMatches ? ("LEFT" as const) : undefined;
    const placedRightStart =
      cross && placed.side === "RIGHT" && placed.rangeLines.length > 1
        ? Math.min(...placed.rangeLines)
        : undefined;

    const placedItem: PlacedLineDraft = {
      draft: entry,
      side: placed.side,
      line: placed.line,
      startLine: placedStart ?? null,
      ...(placedStartSide ? { startSide: placedStartSide } : {}),
      ...(placedRightStart !== undefined ? { rightStartLine: placedRightStart } : {}),
      ...(placedStartSide && entry.meta?.leftEndLine !== undefined
        ? { leftEndLine: entry.meta.leftEndLine }
        : {}),
      rangeLines: placed.rangeLines,
    };
    const bucket = groups.get(endKey);
    if (bucket) bucket.push(placedItem);
    else groups.set(endKey, [placedItem]);

    for (const row of placed.rangeLines) {
      ranges.add(anchorKey(placed.side, row));
    }
    if (exactLeftMatches && entry.startLine !== undefined) {
      const leftKey = anchorKey("LEFT", entry.startLine);
      if (present.has(leftKey)) ranges.add(leftKey);
    }
  }

  return { groups, ranges, hidden, unplaced, pending };
};

export const settleHiddenDrafts = (
  placements: DraftPlacements,
  present: ReadonlySet<string>,
  reasonFor: (placement: Placement<LineDraftEntry>) => UnplacedReason | "pending" = () => "no-row",
): DraftPlacements => {
  if (placements.hidden.length === 0) return placements;
  const groups = new Map(placements.groups);
  const ranges = new Set(placements.ranges);
  const unplaced = [...placements.unplaced];
  const pending = [...placements.pending];

  for (const placed of placements.hidden) {
    const endKey = anchorKey(placed.side, placed.line);
    if (present.has(endKey)) {
      const entry = placed.item;
      const cross = isCrossSide(entry);
      const placedStart = placedRangeStart(placed);
      const placedItem: PlacedLineDraft = {
        draft: entry,
        side: placed.side,
        line: placed.line,
        startLine: placedStart,
        ...(cross && placed.side === "RIGHT" && placed.rangeLines.length > 1
          ? { rightStartLine: Math.min(...placed.rangeLines) }
          : {}),
        rangeLines: placed.rangeLines,
      };
      const existing = groups.get(endKey);
      if (existing) groups.set(endKey, [...existing, placedItem]);
      else groups.set(endKey, [placedItem]);
      for (const row of placed.rangeLines) {
        if (present.has(anchorKey(placed.side, row))) {
          ranges.add(anchorKey(placed.side, row));
        }
      }
      continue;
    }
    const reason = reasonFor(placed);
    if (reason === "pending") {
      pending.push(placed.item.key);
      continue;
    }
    unplaced.push({ draft: placed.item, reason });
  }

  return { groups, ranges, hidden: EMPTY_HIDDEN, unplaced, pending };
};

/* ------------------------------------------- multi-surface textarea coordination */

export interface DraftInstanceHandlers {
  readonly isFocused: () => boolean;
  /** Focuses the textarea, at its end, if it is inside `within`; false if it didn't take it. */
  readonly focus: (within: string) => boolean;
  readonly shouldFlush: () => boolean;
  readonly flush: () => void;
  /** Clears the textarea; given `sent`, only while it holds that text (or nothing). */
  readonly clearDom: (sent?: string) => void;
  readonly restoreDom: (text: string) => void;
  /** An upload whose placeholder came here with the draft has ended. */
  readonly swapUpload: (swap: UploadSwap) => void;
}

const instanceSlotKey = (prTab: string | null, draftKey: string): string =>
  `${prTab ?? ""}\0${draftKey}`;

const activeInstances = new Map<string, Set<DraftInstanceHandlers>>();

export const registerDraftInstance = (
  prTab: string | null,
  key: string,
  handlers: DraftInstanceHandlers,
): (() => void) => {
  const slot = instanceSlotKey(prTab, key);
  let set = activeInstances.get(slot);
  if (!set) {
    set = new Set();
    activeInstances.set(slot, set);
  }
  set.add(handlers);
  return () => {
    const current = activeInstances.get(slot);
    if (!current) return;
    current.delete(handlers);
    if (current.size === 0) activeInstances.delete(slot);
  };
};

/**
 * Flushes only mounted composer instances whose textarea currently holds focus
 * or has diverged from its mounted initial value — so an untouched sibling
 * surface never overwrites edits made in another surface for the same key.
 */
export const flushActiveDrafts = (): void => {
  if (activeInstances.size === 0) return;
  for (const set of activeInstances.values()) {
    for (const instance of set) {
      if (instance.shouldFlush()) instance.flush();
    }
  }
};

/**
 * Marks `done` and wipes `textarea.value` across EVERY mounted surface for
 * `(prTab, key)` so saving/cancelling/discarding in one surface never gets
 * resurrected when a sibling surface unmounts. Given `sent`, a write gesture's cleanup, a
 * surface whose text was written over since is left as it is.
 */
export const clearMountedDraftDom = (key: string, prTab?: string | null, sent?: string): void => {
  if (prTab !== undefined) {
    const set = activeInstances.get(instanceSlotKey(prTab, key));
    if (set) {
      for (const instance of set) instance.clearDom(sent);
    }
    return;
  }
  const suffix = `\0${key}`;
  for (const [slot, set] of activeInstances) {
    if (slot.endsWith(suffix)) {
      for (const instance of set) instance.clearDom(sent);
    }
  }
};

/** Applies `swap` in every textarea mounted for `(prTab, key)`, to what each holds. */
export const swapMountedUploads = (prTab: string | null, key: string, swap: UploadSwap): void => {
  for (const instance of activeInstances.get(instanceSlotKey(prTab, key)) ?? []) {
    instance.swapUpload(swap);
  }
};

/**
 * Focuses the editor of `(prTab, key)` shown inside `within`, a selector: the same draft can be
 * open in another panel, the inbox or the drawer. False if none is.
 */
export const focusMountedDraft = (key: string, prTab: string | null, within: string): boolean =>
  [...(activeInstances.get(instanceSlotKey(prTab, key)) ?? [])].some((instance) =>
    instance.focus(within),
  );

/** Writes `text` back into any mounted textarea for `(prTab, key)` (e.g. Undo after Discard). */
export const restoreMountedDraftDom = (key: string, text: string, prTab?: string | null): void => {
  if (prTab !== undefined) {
    const set = activeInstances.get(instanceSlotKey(prTab, key));
    if (set) {
      for (const instance of set) instance.restoreDom(text);
    }
    return;
  }
  const suffix = `\0${key}`;
  for (const [slot, set] of activeInstances) {
    if (slot.endsWith(suffix)) {
      for (const instance of set) instance.restoreDom(text);
    }
  }
};

/**
 * Keeps any non-focused sibling surface's textarea in sync when a draft is
 * edited and saved from another surface (`ReviewBar` or `InboxPanel` while
 * `DiffPane`'s composer for the same key is also mounted).
 */
export const syncSiblingDraftDom = (
  key: string,
  text: string,
  prTab: string | null,
  source?: DraftInstanceHandlers | null,
): void => {
  const set = activeInstances.get(instanceSlotKey(prTab, key));
  if (!set || set.size <= 1) return;
  for (const instance of set) {
    if (instance === source || instance.isFocused()) continue;
    instance.restoreDom(text);
  }
};

/* ------------------------------------------- resolved view-model & orphan pruning */

export interface ResolvedDraft {
  readonly entry: DraftEntry;
  readonly key: string;
  /** Path in the current scope when this draft belongs to a file; null for PR conversation. */
  readonly scopePath: string | null;
  /** Short badge/anchor label for compact UI (e.g. `lines R40–R42`, `file`, `reply · R12`). */
  readonly shortAnchor: string;
  /** Location string for ReviewBar rows (e.g. `src/widget.ts:40–42`, `Conversation`). */
  readonly locationLabel: string;
  /** One-line truncated body preview. */
  readonly snippet: string;
  /**
   * A `posting-edit` draft whose comment is no longer in the review as editable (it was
   * posted): the text is offered to copy onto the posted comment, never saved by purr.
   */
  readonly posted?: boolean;
}

export const lineDraftShortAnchor = (
  draft: Pick<LineDraftEntry, "side" | "line" | "startLine" | "startSide">,
): string => sideLineLabel(draft.side, draft.line, draft.startLine ?? null, draft.startSide);

export type EditableCommentTarget =
  | {
      readonly kind: "thread";
      readonly threadId: string;
      readonly body: string;
      readonly scopePath: string;
      readonly line: number | null;
      readonly side: Side;
      readonly viewerCanUpdate: boolean;
    }
  | {
      readonly kind: "conversation";
      readonly body: string;
      readonly viewerCanUpdate: boolean;
    }
  | {
      readonly kind: "review";
      readonly body: string;
      readonly viewerCanUpdate: boolean;
    };

export const findEditableCommentTarget = (
  commentId: string,
  review: ReviewPayload,
  session: SessionWithRanges | undefined,
  scope: string,
): EditableCommentTarget | null => {
  for (const thread of review.threads) {
    const comment = thread.comments.find((c) => c.id === commentId);
    if (comment) {
      return {
        kind: "thread",
        threadId: thread.id,
        body: comment.body,
        scopePath: resolveDraftScopePath(thread.path, session, scope, { scope: "head" }),
        line: threadAnchorLine(thread),
        side: thread.side,
        viewerCanUpdate: comment.viewerCanUpdate,
      };
    }
  }
  const convo = review.conversation.find((c) => c.id === commentId);
  if (convo) {
    return { kind: "conversation", body: convo.body, viewerCanUpdate: convo.viewerCanUpdate };
  }
  const timelineReview = review.timeline?.find(
    (event) => event.type === "review" && event.id === commentId,
  );
  if (timelineReview && timelineReview.type === "review") {
    return {
      kind: "review",
      body: timelineReview.body,
      viewerCanUpdate: Boolean(timelineReview.viewerCanUpdate),
    };
  }
  return null;
};

/** What `draftUpkeep` found for the reply and edit drafts. */
export interface DraftUpkeep {
  /** Drafts of the acting identity whose target is gone for it. */
  readonly orphaned: readonly string[];
  /** Drafts with no recorded identity whose target the acting identity can reach. */
  readonly unowned: readonly string[];
}

const NO_UPKEEP: DraftUpkeep = Object.freeze({ orphaned: [], unowned: [] });

/**
 * Checks `reply|<threadId>` and `edit|<commentId>` drafts against a settled
 * `ReviewPayload` read as `actingIdentityKey`, so a comment, review or thread deleted
 * on GitHub never leaves a permanent ghost draft blocking review submission.
 *
 * Which comments are editable and which threads exist differ per identity
 * (pending threads and edit rights belong to the viewer), so a draft is only
 * ever judged by its own identity: `orphaned` holds the acting identity's drafts
 * whose target is gone for it. A draft with no recorded identity is never
 * orphaned; it lands in `unowned` once its target is reachable, for the caller
 * to record the acting identity on it. Drafts of another identity are left
 * alone. With no known acting identity nothing is judged.
 */
export const draftUpkeep = (
  drafts: Readonly<Record<string, string>>,
  draftMeta: Readonly<Record<string, DraftMeta>>,
  review: ReviewPayload | undefined,
  actingIdentityKey: string | null,
): DraftUpkeep => {
  if (actingIdentityKey === null || !review || review.offline || review.writeUnconfirmed) {
    return NO_UPKEEP;
  }
  const idx = draftIndex(drafts);
  if (idx.replyByThreadId.size === 0 && idx.editByCommentId.size === 0) return NO_UPKEEP;
  const threadIds = new Set(review.threads.map((t) => t.id));
  const orphaned: string[] = [];
  const unowned: string[] = [];
  /** `actionable`: the acting identity can act on the target; `gone`: the target no longer exists. */
  const judge = (key: string, actionable: boolean, gone: boolean): void => {
    const owner = draftMeta[key]?.owner;
    if (owner === undefined) {
      if (actionable) unowned.push(key);
    } else if (owner === actingIdentityKey && gone) {
      orphaned.push(key);
    }
  };
  for (const [threadId, entry] of idx.replyByThreadId) {
    const exists = threadIds.has(threadId);
    judge(entry.key, exists, !exists);
  }
  for (const [commentId, entry] of idx.editByCommentId) {
    // A comment the viewer can no longer edit still stands: its draft is kept, locked, to copy or
    // discard (its editor saves nothing). Only a gone target orphans it.
    const target = findEditableCommentTarget(commentId, review, undefined, "head");
    judge(entry.key, target !== null && target.viewerCanUpdate, target === null);
  }
  return orphaned.length === 0 && unowned.length === 0 ? NO_UPKEEP : { orphaned, unowned };
};

const EMPTY_RESOLVED_DRAFTS: readonly ResolvedDraft[] = Object.freeze([]);
const EMPTY_BY_PATH_MAP: ReadonlyMap<string, readonly ResolvedDraft[]> = new Map();

export const resolveDrafts = (
  drafts: Readonly<Record<string, string>>,
  review: ReviewPayload | undefined,
  session: SessionWithRanges | undefined,
  scope: string,
  draftMeta: Readonly<Record<string, DraftMeta>> = EMPTY_DRAFT_META,
): readonly ResolvedDraft[] => {
  const idx = draftIndex(drafts, draftMeta);
  if (idx.count === 0) return EMPTY_RESOLVED_DRAFTS;

  const canValidateAgainstReview = Boolean(review && !review.offline && !review.writeUnconfirmed);
  const out: ResolvedDraft[] = [];
  for (const entry of idx.all) {
    const snippet = commentSnippet(entry.text);
    switch (entry.kind) {
      case "line": {
        const scopePath = resolveDraftScopePath(entry.path, session, scope, entry.meta);
        const shortAnchor = lineDraftShortAnchor(entry);
        const cross = isCrossSide(entry);
        const linePart = cross
          ? `${entry.startSide === "LEFT" ? "L" : "R"}${entry.startLine}–${entry.side === "LEFT" ? "L" : "R"}${entry.line}`
          : entry.startLine !== undefined && entry.startLine !== entry.line
            ? `${Math.min(entry.startLine, entry.line)}–${Math.max(entry.startLine, entry.line)}`
            : `${entry.line}`;
        out.push({
          entry,
          key: entry.key,
          scopePath,
          shortAnchor,
          locationLabel: scopePath ? `${scopePath}:${linePart}` : shortAnchor,
          snippet,
        });
        break;
      }
      case "file": {
        const scopePath = resolveDraftScopePath(entry.path, session, scope, entry.meta);
        out.push({
          entry,
          key: entry.key,
          scopePath,
          shortAnchor: "file",
          locationLabel: `${scopePath} (file)`,
          snippet,
        });
        break;
      }
      case "reply": {
        const thread = review?.threads.find((t) => t.id === entry.threadId);
        if (!thread && canValidateAgainstReview) break;
        const scopePath = thread
          ? resolveDraftScopePath(thread.path, session, scope, { scope: "head" })
          : null;
        const anchorLine = thread ? threadAnchorLine(thread) : null;
        const shortAnchor =
          thread && anchorLine !== null
            ? `reply · ${thread.side === "LEFT" ? "L" : "R"}${anchorLine}`
            : "reply";
        const locationLabel = scopePath
          ? anchorLine !== null
            ? `Reply · ${scopePath}:${anchorLine}`
            : `Reply · ${scopePath}`
          : "Reply to thread";
        out.push({
          entry,
          key: entry.key,
          scopePath,
          shortAnchor,
          locationLabel,
          snippet,
        });
        break;
      }
      case "edit": {
        const target = review
          ? findEditableCommentTarget(entry.commentId, review, session, scope)
          : null;
        // A target gone is dropped; one the viewer can no longer edit keeps its draft to copy or
        // discard, and its editor saves nothing.
        if (canValidateAgainstReview && !target) break;
        const foundThreadPath = target?.kind === "thread" ? target.scopePath : null;
        const foundLine = target?.kind === "thread" ? target.line : null;
        const foundSide: Side = target?.kind === "thread" ? target.side : "RIGHT";
        const shortAnchor =
          foundThreadPath !== null
            ? foundLine !== null
              ? `edit · ${foundSide === "LEFT" ? "L" : "R"}${foundLine}`
              : "edit"
            : "edit";
        const locationLabel =
          foundThreadPath !== null
            ? foundLine !== null
              ? `Edit · ${foundThreadPath}:${foundLine}`
              : `Edit · ${foundThreadPath}`
            : target?.kind === "conversation" || target?.kind === "review"
              ? "Edit · Conversation"
              : "Edit comment";
        out.push({
          entry,
          key: entry.key,
          scopePath: foundThreadPath,
          shortAnchor,
          locationLabel,
          snippet,
        });
        break;
      }
      case "posting-edit": {
        // While an edit of the same comment is open, that editor carries this text.
        if (idx.editByCommentId.has(entry.commentId)) break;
        const target = review
          ? findEditableCommentTarget(entry.commentId, review, session, scope)
          : null;
        const queued = target !== null && target.viewerCanUpdate;
        const threadPath = queued && target.kind === "thread" ? target.scopePath : null;
        const line = queued && target.kind === "thread" ? target.line : null;
        out.push({
          entry,
          key: entry.key,
          scopePath: threadPath,
          shortAnchor: "edit",
          locationLabel: !queued
            ? "Edit · posted comment"
            : threadPath === null
              ? "Edit · Conversation"
              : line === null
                ? `Edit · ${threadPath}`
                : `Edit · ${threadPath}:${line}`,
          snippet,
          ...(queued ? {} : { posted: true }),
        });
        break;
      }
      case "conversation": {
        out.push({
          entry,
          key: entry.key,
          scopePath: null,
          shortAnchor: "conversation",
          locationLabel: "Conversation",
          snippet,
        });
        break;
      }
    }
  }
  return out.length === 0 ? EMPTY_RESOLVED_DRAFTS : out;
};

export const groupResolvedDraftsByPath = (
  resolved: readonly ResolvedDraft[],
): ReadonlyMap<string, readonly ResolvedDraft[]> => {
  if (resolved.length === 0) return EMPTY_BY_PATH_MAP;
  const map = new Map<string, ResolvedDraft[]>();
  for (const item of resolved) {
    if (!item.scopePath) continue;
    const bucket = map.get(item.scopePath);
    if (bucket) bucket.push(item);
    else map.set(item.scopePath, [item]);
  }
  return map.size === 0 ? EMPTY_BY_PATH_MAP : map;
};

/**
 * Single source of truth for file paths in `scope` that hold unsent drafts and
 * must stay visible even when `Hide reviewed` is enabled (`FilePane`,
 * `FolderDiff` `sectionOrder`, `expandAncestors`, and `j`/`k`).
 */
export const pinnedDraftPathsInScope = (
  drafts: Readonly<Record<string, string>>,
  draftMeta: Readonly<Record<string, DraftMeta>>,
  review: ReviewPayload | undefined,
  session: SessionWithRanges | undefined,
  scope: string,
): ReadonlySet<string> | undefined => {
  const idx = draftIndex(drafts, draftMeta);
  if (idx.count === 0) return undefined;
  const resolved = resolveDrafts(drafts, review, session, scope, draftMeta);
  if (resolved.length === 0) return undefined;
  const paths = new Set<string>();
  for (const item of resolved) {
    if (item.scopePath) paths.add(item.scopePath);
  }
  return paths.size > 0 ? paths : undefined;
};
