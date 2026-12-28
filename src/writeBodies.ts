// The bodies of a change's writes (marks, checks, comments, replies, a review and its parts), as
// every provider's routes read them: a malformed one is refused before anything is written.

import type {
  CommentMode,
  DescriptionPatchBody,
  ItemWrite,
  MarkBatchRequest,
  MarkChange,
  MarkSingleRequest,
  MovedWrite,
  ReactionContent,
  Side,
  SubmitEvent,
  WhitespaceMode,
} from "@purr/api-types";
import {
  isRecord,
  MAX_LINE_NUMBER,
  optionalSide,
  optionalString,
  requireBoolean,
  requirePositiveInteger,
  requireRepoPath,
  requireSide,
  requireString,
  requireStringArray,
} from "./routeReads.ts";
import { BadRequest } from "./scope.ts";
import { isWhitespaceMode } from "./whitespaceMode.ts";

const optionalCommentMode = (value: unknown, field: string): CommentMode | undefined => {
  if (value === undefined) return undefined;
  if (value !== "single" && value !== "review") {
    throw new BadRequest(`${field} must be single or review`);
  }
  return value;
};

export interface ReviewedBody {
  path: string;
  commit?: string;
  reviewed: boolean;
  /** `MarkBatchRequest.moved`. */
  moved?: MovedWrite[];
  /** The scope's resolved head the client saw; a mismatch is a 400 and writes nothing. */
  expectedHead: string;
  mode: WhitespaceMode;
}

/** A file check's required `expectedHead`: a non-empty string. */
const requireExpectedHead = (value: unknown): string => {
  const head = requireString(value, "expectedHead");
  if (!head) throw new BadRequest("expectedHead must not be empty");
  return head;
};

const requireMode = (value: unknown): WhitespaceMode => {
  if (!isWhitespaceMode(value)) throw new BadRequest("mode must be 'shown' or 'hidden'");
  return value;
};

/** POST .../reviewed — exported for direct unit-testing of the validation. */
export const asReviewedBody = (body: unknown): ReviewedBody => {
  if (!isRecord(body)) throw new BadRequest("expected an object body");
  return {
    path: requireRepoPath(body.path, "path"),
    commit: optionalString(body.commit, "commit"),
    reviewed: requireBoolean(body.reviewed, "reviewed"),
    ...(body.moved === undefined ? {} : { moved: asMovedWrites(body.moved) }),
    expectedHead: requireExpectedHead(body.expectedHead),
    mode: requireMode(body.mode),
  };
};

interface ReviewedBulkBody {
  paths: string[];
  /** Of files checked with them that All changes no longer lists: what a push took from each. */
  items?: ItemWrite[];
  /** `MarkBatchRequest.moved`. */
  moved?: MovedWrite[];
  commit?: string;
  reviewed: boolean;
  /** As `ReviewedBody.expectedHead`. */
  expectedHead: string;
  mode: WhitespaceMode;
}

export const asReviewedBulkBody = (body: unknown): ReviewedBulkBody => {
  if (!isRecord(body)) throw new BadRequest("expected an object body");
  const reviewed = requireBoolean(body.reviewed, "reviewed");
  if (body.items !== undefined && !reviewed) throw new BadRequest("an uncheck names no items");
  return {
    paths: requireStringArray(body.paths, "paths").map((p) => requireRepoPath(p, "paths")),
    ...(body.items === undefined ? {} : { items: asItemWrites(body.items) }),
    ...(body.moved === undefined ? {} : { moved: asMovedWrites(body.moved) }),
    commit: optionalString(body.commit, "commit"),
    reviewed,
    expectedHead: requireExpectedHead(body.expectedHead),
    mode: requireMode(body.mode),
  };
};

/** POST .../review/undo — exported for direct unit-testing of the validation. */
export const asUndoBody = (body: unknown): { transactionId?: string; mode: WhitespaceMode } => {
  if (!isRecord(body)) throw new BadRequest("expected an object body");
  const mode = requireMode(body.mode);
  if (body.transactionId === undefined) return { mode };
  return { transactionId: requireString(body.transactionId, "transactionId"), mode };
};

/* ------------------------------------------- native-review request bodies
 * Exported for direct unit-testing of the route validation.
 */

/**
 * POST review/comments — a new comment: either a (possibly multi-line) LINE
 * thread, or a whole-file FILE thread (`subjectType: "FILE"`, path only —
 * no line/side/startLine/startSide at all). `mode` mirrors GitHub's own
 * composer choice ("review", the default, joins the viewer's pending
 * review; "single" posts immediately as its own review, which GitHub only
 * allows while the viewer has no pending review — see `CommentMode`) and crosses freely with `subjectType`: a file-level
 * single comment is expressible too — REST's create-review-comment takes
 * `subject_type: file` with `line` omitted (verified via GitHub's REST API
 * docs), same shape `github.createSingleComment` now sends.
 */
export type ReviewCommentBody =
  | { path: string; subjectType: "FILE"; body: string; mode?: CommentMode }
  | {
      path: string;
      subjectType: "LINE";
      line: number;
      side?: Side;
      startLine?: number;
      startSide?: Side;
      body: string;
      mode?: CommentMode;
      /**
       * An earlier PR commit to anchor at, for content that does not survive
       * to head (see src/commitAnchor.ts): `line`/`side` are then numbered in
       * that commit's base...commit diff. A commit oid or `<oid>^`.
       */
      commit?: string;
    };

const optionalFileSubjectType = (value: unknown): "FILE" | undefined => {
  if (value === undefined) return undefined;
  if (value !== "FILE") throw new BadRequest("subjectType must be FILE");
  return "FILE";
};

export const asReviewCommentBody = (body: unknown): ReviewCommentBody => {
  if (!isRecord(body)) throw new BadRequest("expected an object body");
  const subjectType = optionalFileSubjectType(body.subjectType);
  const path = requireRepoPath(body.path, "path");
  const text = requireString(body.body, "body");
  const mode = optionalCommentMode(body.mode, "mode");
  if (subjectType === "FILE") {
    // File-level threads anchor to the whole file: line/side/startLine/
    // startSide have no meaning there, and GitHub's own mutation rejects
    // them alongside subjectType FILE — reject up front with a clearer
    // message instead of surfacing gh's error.
    if (
      body.line !== undefined ||
      body.side !== undefined ||
      body.startLine !== undefined ||
      body.startSide !== undefined ||
      body.commit !== undefined
    ) {
      throw new BadRequest(
        "a file-level comment may not include line, side, startLine, startSide, or commit",
      );
    }
    return { path, subjectType: "FILE", body: text, mode };
  }
  const parsed: {
    path: string;
    subjectType: "LINE";
    line: number;
    side?: Side;
    startLine?: number;
    startSide?: Side;
    body: string;
    mode?: CommentMode;
    commit?: string;
  } = {
    path,
    subjectType: "LINE",
    line: requirePositiveInteger(body.line, "line"),
    side: optionalSide(body.side, "side"),
    startSide: optionalSide(body.startSide, "startSide"),
    body: text,
    mode,
  };
  const commit = optionalString(body.commit, "commit");
  if (commit !== undefined) parsed.commit = commit;
  if (body.startLine !== undefined) {
    parsed.startLine = requirePositiveInteger(body.startLine, "startLine");
    // GitHub requires a strictly increasing range when start and end sit on the
    // same side; cross-side LEFT -> RIGHT ranges may have startLine >= line.
    const endSide = parsed.side ?? "RIGHT";
    const startSide = parsed.startSide ?? endSide;
    if (startSide === endSide && parsed.startLine >= parsed.line) {
      throw new BadRequest("startLine must be less than line");
    }
  }
  return parsed;
};

/** PATCH review/comments — edit one pending (or own) comment by node id. */
export interface CommentEditBody {
  id: string;
  body: string;
  /** The body the edit was made from; a comment that has changed since is refused. */
  base?: string;
}

export const asCommentEditBody = (body: unknown): CommentEditBody => {
  if (!isRecord(body)) throw new BadRequest("expected an object body");
  if (body.base !== undefined && typeof body.base !== "string") {
    throw new BadRequest("expected string property 'base'");
  }
  return {
    id: requireString(body.id, "id"),
    body: requireString(body.body, "body"),
    ...(body.base !== undefined ? { base: body.base } : {}),
  };
};

export type DescriptionBody = DescriptionPatchBody;

export const asDescriptionBody = (body: unknown): DescriptionBody => {
  if (!isRecord(body)) throw new BadRequest("expected an object body");
  if (typeof body.body !== "string") throw new BadRequest("expected string property 'body'");
  if (body.base !== undefined && typeof body.base !== "string") {
    throw new BadRequest("expected string property 'base'");
  }
  return { body: body.body, ...(body.base !== undefined ? { base: body.base } : {}) };
};

/** DELETE review/comments — delete one comment by node id. */
export interface CommentDeleteBody {
  id: string;
}

export const asCommentDeleteBody = (body: unknown): CommentDeleteBody => {
  if (!isRecord(body)) throw new BadRequest("expected an object body");
  return { id: requireString(body.id, "id") };
};

/** POST review/replies — reply to a thread by node id. */
export interface ThreadReplyBody {
  threadId: string;
  body: string;
}

export const asThreadReplyBody = (body: unknown): ThreadReplyBody => {
  if (!isRecord(body)) throw new BadRequest("expected an object body");
  return {
    threadId: requireString(body.threadId, "threadId"),
    body: requireString(body.body, "body"),
  };
};

/** POST review/resolve and review/unresolve. */
export interface ThreadBody {
  threadId: string;
}

export const asThreadBody = (body: unknown): ThreadBody => {
  if (!isRecord(body)) throw new BadRequest("expected an object body");
  return { threadId: requireString(body.threadId, "threadId") };
};

const REACTION_CONTENTS: readonly ReactionContent[] = [
  "THUMBS_UP",
  "THUMBS_DOWN",
  "LAUGH",
  "HOORAY",
  "CONFUSED",
  "HEART",
  "ROCKET",
  "EYES",
];

const requireReaction = (value: unknown, field: string): ReactionContent => {
  const found = REACTION_CONTENTS.find((content) => content === value);
  if (found) return found;
  throw new BadRequest(`${field} must be one of ${REACTION_CONTENTS.join(", ")}`);
};

/** POST review/reactions — toggle a reaction on any comment by node id. */
export interface ReactionBody {
  subjectId: string;
  content: ReactionContent;
  remove: boolean;
}

export const asReactionBody = (body: unknown): ReactionBody => {
  if (!isRecord(body)) throw new BadRequest("expected an object body");
  return {
    subjectId: requireString(body.subjectId, "subjectId"),
    content: requireReaction(body.content, "content"),
    remove: body.remove === undefined ? false : requireBoolean(body.remove, "remove"),
  };
};

/** POST review/body — the pending review's overall body. */
export interface ReviewBodyBody {
  body?: string;
}

export const asReviewBodyBody = (body: unknown): ReviewBodyBody => {
  if (!isRecord(body)) throw new BadRequest("expected an object body");
  return { body: optionalString(body.body, "body") };
};

/** POST review/conversation — a top-level PR conversation comment. */
export interface ConversationBody {
  body: string;
}

export const asConversationBody = (body: unknown): ConversationBody => {
  if (!isRecord(body)) throw new BadRequest("expected an object body");
  return { body: requireString(body.body, "body") };
};

export interface SubmitBody {
  event: SubmitEvent;
  body?: string;
}

const requireSubmitEvent = (value: unknown, field: string): SubmitEvent => {
  if (value !== "COMMENT" && value !== "APPROVE" && value !== "REQUEST_CHANGES") {
    throw new BadRequest(`${field} must be one of COMMENT, APPROVE, REQUEST_CHANGES`);
  }
  return value;
};

export const asSubmitBody = (body: unknown): SubmitBody => {
  if (!isRecord(body)) throw new BadRequest("expected an object body");
  return {
    event: requireSubmitEvent(body.event, "event"),
    body: optionalString(body.body, "body"),
  };
};

const MAX_MARK_CHANGES = 1000;
/** A limit of its own: one hunk shown in full can own more removals than a batch has changes. */
const MAX_ITEM_WRITES = 20_000;

export const asMarkChange = (item: unknown, index?: number): MarkChange => {
  const prefix = index !== undefined ? `changes[${index}].` : "";
  if (!isRecord(item)) throw new BadRequest(`${prefix}must be an object`);
  const path = requireRepoPath(item.path, `${prefix}path`);
  const side = requireSide(item.side, `${prefix}side`);
  const start = requirePositiveInteger(item.start, `${prefix}start`);
  const end = requirePositiveInteger(item.end, `${prefix}end`);
  if (start > MAX_LINE_NUMBER || end > MAX_LINE_NUMBER) {
    throw new BadRequest(`${prefix}start and end must be ${MAX_LINE_NUMBER} or less`);
  }
  if (start > end) {
    throw new BadRequest(`${prefix}start must be <= end`);
  }
  const on = requireBoolean(item.on, `${prefix}on`);
  return { path, side, start, end, on };
};

const asItemWrite = (item: unknown, index: number): ItemWrite => {
  const prefix = `items[${String(index)}]`;
  if (!isRecord(item)) throw new BadRequest(`${prefix} must be an object`);
  const nameOf = (field: "fileId" | "id" | "version" | "at"): string => {
    const value = requireString(item[field], `${prefix}.${field}`);
    if (!value) throw new BadRequest(`${prefix}.${field} must not be empty`);
    return value;
  };
  const rangesOf = (field: "done" | "lines"): [number, number][] => {
    const value = item[field];
    if (!Array.isArray(value)) throw new BadRequest(`${prefix}.${field} must be an array`);
    return value.map((range: unknown): [number, number] => {
      if (!Array.isArray(range) || range.length !== 2) {
        throw new BadRequest(`${prefix}.${field} must hold [start, end] pairs`);
      }
      const start = requirePositiveInteger(range[0], `${prefix}.${field} start`);
      const end = requirePositiveInteger(range[1], `${prefix}.${field} end`);
      if (start > end) throw new BadRequest(`${prefix}.${field} start must be <= end`);
      return [start, end];
    });
  };
  const shown = {
    fileId: nameOf("fileId"),
    id: nameOf("id"),
    version: nameOf("version"),
    done: rangesOf("done"),
  };
  if (item.at !== undefined) {
    if (item.lines !== undefined)
      throw new BadRequest(`${prefix} names a place or lines, not both`);
    return { ...shown, at: nameOf("at") };
  }
  if (item.lines === undefined) return shown;
  const lines = rangesOf("lines");
  if (lines.length === 0) throw new BadRequest(`${prefix}.lines must not be empty`);
  return { ...shown, lines };
};

const asItemWrites = (value: unknown): ItemWrite[] => {
  if (!Array.isArray(value)) throw new BadRequest("items must be an array");
  if (value.length > MAX_ITEM_WRITES) {
    throw new BadRequest(`items must not exceed ${String(MAX_ITEM_WRITES)} entries`);
  }
  return value.map(asItemWrite);
};

const asMovedWrites = (value: unknown): MovedWrite[] => {
  if (!Array.isArray(value)) throw new BadRequest("moved must be an array");
  let count = 0;
  return value.map((item: unknown, i) => {
    const prefix = `moved[${String(i)}]`;
    if (!isRecord(item)) throw new BadRequest(`${prefix} must be an object`);
    const id = requireString(item.id, `${prefix}.id`);
    if (!id) throw new BadRequest(`${prefix}.id must not be empty`);
    if (!Array.isArray(item.items) || item.items.length === 0) {
      throw new BadRequest(`${prefix}.items must name at least one item`);
    }
    const items = item.items.map(asItemWrite);
    if (items.some(({ at, lines }) => at !== undefined || lines !== undefined)) {
      throw new BadRequest(`${prefix}.items are whole removed items`);
    }
    count += items.length;
    if (count > MAX_ITEM_WRITES) {
      throw new BadRequest(`moved must not name more than ${String(MAX_ITEM_WRITES)} items`);
    }
    return { id, items };
  });
};

export const asMarkBatchBody = (body: unknown): MarkBatchRequest => {
  if (!isRecord(body)) throw new BadRequest("expected an object body");
  const expectedBase = requireString(body.expectedBase, "expectedBase");
  const expectedHead = requireString(body.expectedHead, "expectedHead");
  if (!expectedBase || !expectedHead) {
    throw new BadRequest("expectedBase and expectedHead must not be empty");
  }
  const scope = optionalString(body.scope, "scope");
  const mode = requireMode(body.mode);

  const hasChanges = "changes" in body;
  const hasFiles = "files" in body;
  const hasNames = "names" in body;
  const hasItems = "items" in body;

  if (!hasChanges && !hasFiles && !hasNames && !hasItems) {
    throw new BadRequest("batch must name at least one of changes, files, names, items");
  }

  let changes: MarkChange[] | undefined;
  if (hasChanges) {
    if (!Array.isArray(body.changes)) {
      throw new BadRequest("changes must be an array");
    }
    if (!hasFiles && !hasNames && !hasItems && body.changes.length === 0) {
      throw new BadRequest("changes must not be empty");
    }
    if (body.changes.length > MAX_MARK_CHANGES) {
      throw new BadRequest(`changes must not exceed ${MAX_MARK_CHANGES} entries`);
    }

    changes = [];
    for (let i = 0; i < body.changes.length; i++) {
      changes.push(asMarkChange(body.changes[i], i));
    }

    // Reject contradictory overlapping on/off operations in one batch
    for (let i = 0; i < changes.length; i++) {
      for (let j = i + 1; j < changes.length; j++) {
        const c1 = changes[i]!;
        const c2 = changes[j]!;
        if (c1.path === c2.path && c1.side === c2.side) {
          const overlaps = Math.max(c1.start, c2.start) <= Math.min(c1.end, c2.end);
          if (overlaps && c1.on !== c2.on) {
            throw new BadRequest(
              `changes contain contradictory overlapping operations on ${c1.path} (${c1.side}:${c1.start}..${c1.end})`,
            );
          }
        }
      }
    }
  }

  let files: { path: string; reviewed: boolean }[] | undefined;
  if (hasFiles) {
    if (!Array.isArray(body.files)) {
      throw new BadRequest("files must be an array");
    }
    files = [];
    for (let i = 0; i < body.files.length; i++) {
      const item = body.files[i];
      if (!isRecord(item)) throw new BadRequest(`files[${i}] must be an object`);
      const path = requireRepoPath(item.path, `files[${i}].path`);
      const reviewed = requireBoolean(item.reviewed, `files[${i}].reviewed`);
      files.push({ path, reviewed });
    }
  }

  let names: { path: string }[] | undefined;
  if (hasNames) {
    if (!Array.isArray(body.names)) {
      throw new BadRequest("names must be an array");
    }
    names = [];
    for (let i = 0; i < body.names.length; i++) {
      const item = body.names[i];
      if (!isRecord(item)) throw new BadRequest(`names[${i}] must be an object`);
      const path = requireRepoPath(item.path, `names[${i}].path`);
      names.push({ path });
    }
  }

  const items = hasItems ? asItemWrites(body.items) : undefined;
  const moved = body.moved === undefined ? undefined : asMovedWrites(body.moved);
  const withRemovals =
    body.withRemovals !== undefined && requireBoolean(body.withRemovals, "withRemovals");

  return {
    expectedBase,
    expectedHead,
    ...(scope ? { scope } : {}),
    changes: changes ?? [],
    ...(files ? { files } : {}),
    ...(names ? { names } : {}),
    ...(items ? { items } : {}),
    ...(moved ? { moved } : {}),
    ...(withRemovals ? { withRemovals } : {}),
    mode,
  };
};

export const asMarkBody = (body: unknown): MarkSingleRequest => {
  if (!isRecord(body)) throw new BadRequest("expected an object body");
  const expectedBase = requireString(body.expectedBase, "expectedBase");
  const expectedHead = requireString(body.expectedHead, "expectedHead");
  if (!expectedBase || !expectedHead) {
    throw new BadRequest("expectedBase and expectedHead must not be empty");
  }
  const scope = optionalString(body.scope, "scope");
  const mode = requireMode(body.mode);
  const change = asMarkChange(body);

  return {
    expectedBase,
    expectedHead,
    ...(scope ? { scope } : {}),
    ...change,
    mode,
  };
};
