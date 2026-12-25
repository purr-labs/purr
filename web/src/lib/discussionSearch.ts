// A PR's written discussion as searchable rows: its description, conversation,
// review threads, private notes and unsent drafts, as the open views show them.
// Pure, and private text stays here: matching runs in this browser (textMatch.ts).
// Artifacts are searched by the server; their rows only share these types.
import type {
  ArtifactSearchMatch,
  ArtifactSummary,
  ConversationCommentPayload,
  NotePayload,
  ReviewCommentPayload,
  ReviewPayload,
  ReviewThreadPayload,
  SessionPayload,
} from "@purr/api-types";
import {
  excerptAround,
  splitLines,
  type ArtifactContext,
  type Excerpt,
  type MatchSpan,
  type SearchQuerySpec,
} from "@purr/search-query";

import {
  conversationDraftKey,
  editDraftKey,
  postingEditDraftKey,
  replyDraftKey,
  type ResolvedDraft,
} from "./drafts.ts";
import { overviewItem, overviewRows } from "./overviewRows.ts";
import { parseUnfinishedNoteKey, type UnfinishedNote, type UnfinishedPlace } from "../store.ts";
import { matchTexts } from "./textMatch.ts";
import { threadLocationLine } from "./threads.ts";

/** Where a result is listed, in the order the groups appear. */
export type DiscussionGroup =
  | "description"
  | "conversation"
  | "threads"
  | "artifacts"
  | "notes"
  | "drafts";

/** What opening a result goes to. */
export type DiscussionTarget =
  /** `item`: the `data-conversation-item` in the Conversation pane. */
  | { kind: "conversation"; item: string }
  | { kind: "thread"; thread: ReviewThreadPayload; commentId: string }
  | { kind: "note"; note: NotePayload }
  /** Text in a note form, neither saved nor dismissed. */
  | { kind: "unfinished-note"; on: UnfinishedPlace }
  | { kind: "draft"; draft: ResolvedDraft }
  | { kind: "review-body" }
  /** `span`: the match in its whole line. */
  | {
      kind: "artifact";
      key: string;
      fingerprint: string;
      line: number;
      span: MatchSpan;
      context: ArtifactContext;
    };

export type DiscussionBadge =
  | "draft"
  | "pending"
  | "resolved"
  | "outdated"
  | "queued"
  | "failed"
  | "private";

/** One written text of the PR. */
export interface DiscussionSource {
  /** Unique, and the same across refetches. */
  readonly id: string;
  readonly group: DiscussionGroup;
  /** As written, Markdown included. A note's name is its first line. */
  readonly body: string;
  readonly target: DiscussionTarget;
  readonly author: string | null;
  readonly at: string | null;
  /** `path:line`, or the path alone where there is no line. */
  readonly location: string | null;
  readonly badges: readonly DiscussionBadge[];
  /** The login a queued comment posts as, when that is another identity than the tab's. */
  readonly ownerLogin: string | null;
}

export interface DiscussionRow {
  /** The source's id, plus fingerprint and line for an artifact. The same match keeps its id across refetches. */
  readonly id: string;
  readonly source: DiscussionSource;
  /** Around the source's first match. */
  readonly excerpt: Excerpt;
  /** The first match's line in the body, from 1. */
  readonly line: number;
  /** How many matches the source has besides the first. */
  readonly more: number;
}

/** What most sources leave out. */
const BARE = { author: null, at: null, location: null, badges: [], ownerLogin: null } as const;

/** How a comment not yet on GitHub stands. One that may have been posted waits for the user, as a failed one does. */
export const queueBadges = (
  comment: ConversationCommentPayload | ReviewCommentPayload,
): readonly DiscussionBadge[] => {
  if (!comment.local) return [];
  return [comment.syncError || comment.indeterminate ? "failed" : "queued"];
};

const lineLocation = (path: string, line: number | null): string =>
  line === null ? path : `${path}:${line}`;

interface Place {
  readonly path: string | null;
  readonly line: number | null;
}

/** Compares places by the file list's order, then line. What has no line, file or known file goes last. */
const placeOrder = (
  files: readonly { readonly path: string }[],
): ((a: Place, b: Place) => number) => {
  const ranks = new Map(files.map(({ path }, index) => [path, index]));
  const rank = ({ path }: Place): number =>
    path === null ? files.length + 1 : (ranks.get(path) ?? files.length);
  return (a, b) => {
    const byFile = rank(a) - rank(b) || (a.path ?? "").localeCompare(b.path ?? "");
    if (byFile !== 0 || a.line === b.line) return byFile;
    if (a.line === null) return 1;
    return b.line === null ? -1 : a.line - b.line;
  };
};

/** A note's text, its name first. */
const noteText = (name: string, body: string | undefined): string =>
  [name, body].filter(Boolean).join("\n");

const draftPlace = ({ entry, scopePath }: ResolvedDraft): Place => ({
  path: scopePath,
  line: entry.kind === "line" ? entry.line : null,
});

/**
 * Every written text of the PR, in the order search lists it. A source still loading is
 * `undefined` and lists nothing. `reviewBody` is `shownReviewBody`'s answer.
 */
export const discussionSources = ({
  session,
  review,
  notes,
  unfinishedNotes,
  drafts,
  reviewBody,
}: {
  readonly session: Pick<SessionPayload, "pr" | "headFiles"> | undefined;
  readonly review: ReviewPayload | undefined;
  readonly notes: readonly NotePayload[] | undefined;
  /** The store's, by `unfinishedNoteKey`. */
  readonly unfinishedNotes: Readonly<Record<string, UnfinishedNote>>;
  readonly drafts: readonly ResolvedDraft[];
  readonly reviewBody: { readonly text: string; readonly saved: boolean } | null;
}): DiscussionSource[] => {
  const sources: DiscussionSource[] = [];
  const byPlace = placeOrder(session?.headFiles ?? []);

  // A draft leaves this map when it is listed beside its item, so none is lost or listed twice.
  const unlisted = new Map(drafts.map((draft) => [draft.key, draft]));
  const addDraft = (
    draft: ResolvedDraft,
    group: DiscussionGroup,
    location: string | null,
    badges: readonly DiscussionBadge[] = [],
  ): void => {
    unlisted.delete(draft.key);
    sources.push({
      ...BARE,
      id: `draft:${draft.key}`,
      group,
      body: draft.entry.text,
      target: { kind: "draft", draft },
      location,
      badges: ["draft", ...badges],
    });
  };
  const addDraftsAt = (
    keys: readonly string[],
    ...where: [DiscussionGroup, string | null, (readonly DiscussionBadge[])?]
  ): void => {
    for (const key of keys) {
      const draft = unlisted.get(key);
      if (draft) addDraft(draft, ...where);
    }
  };
  const editKeys = (commentId: string): string[] => [
    editDraftKey(commentId),
    postingEditDraftKey(commentId),
  ];

  if (session?.pr.body) {
    sources.push({
      ...BARE,
      id: "description",
      group: "description",
      body: session.pr.body,
      target: { kind: "conversation", item: "description" },
      author: session.pr.author ?? null,
    });
  }

  for (const row of overviewRows(review?.conversation ?? [], review?.timeline ?? [])) {
    const item = overviewItem(row);
    const shared = {
      ...BARE,
      id: item,
      group: "conversation",
      target: { kind: "conversation", item },
    } as const;
    if (row.kind === "comment") {
      const { comment } = row;
      sources.push({
        ...shared,
        body: comment.body,
        author: comment.author ?? null,
        at: comment.createdAt,
        badges: queueBadges(comment),
        ownerLogin: comment.ownerLogin ?? null,
      });
      addDraftsAt(editKeys(comment.id), "conversation", null);
      continue;
    }
    const { event } = row;
    const body =
      event.type === "review"
        ? event.body
        : event.type === "review_dismissed"
          ? event.dismissalMessage
          : null;
    if (body) sources.push({ ...shared, body, author: event.actor ?? null, at: event.at });
    addDraftsAt(editKeys(event.id), "conversation", null);
  }
  addDraftsAt([conversationDraftKey()], "conversation", null);
  if (reviewBody?.text) {
    sources.push({
      ...BARE,
      id: "review-body",
      group: "conversation",
      body: reviewBody.text,
      target: { kind: "review-body" },
      badges: [reviewBody.saved ? "pending" : "draft"],
    });
  }

  const threads = (review?.threads ?? [])
    .map((thread) => ({ thread, path: thread.path, line: threadLocationLine(thread) }))
    .toSorted(byPlace);
  for (const { thread, path, line } of threads) {
    const location = lineLocation(path, line);
    const state: DiscussionBadge[] = [];
    if (thread.isResolved) state.push("resolved");
    if (thread.isOutdated) state.push("outdated");
    for (const comment of thread.comments) {
      sources.push({
        id: `thread-comment:${comment.id}`,
        group: "threads",
        body: comment.body,
        target: { kind: "thread", thread, commentId: comment.id },
        author: comment.author ?? null,
        at: comment.createdAt,
        location,
        badges: [
          ...(comment.pending ? (["pending"] as const) : []),
          ...state,
          ...queueBadges(comment),
        ],
        ownerLogin: comment.ownerLogin ?? null,
      });
      addDraftsAt(editKeys(comment.id), "threads", location, state);
    }
    addDraftsAt([replyDraftKey(thread.id)], "threads", location, state);
  }

  const savedNotes = (notes ?? []).map((note) => ({
    id: `note:${note.id}`,
    body: noteText(note.name, note.note),
    target: { kind: "note", note } as const,
    path: note.resolved?.path ?? null,
    line: note.line,
    badges: ["private"] as const,
  }));
  const typedNotes = Object.entries(unfinishedNotes).flatMap(([key, { name, body }]) => {
    const { kind, on } = parseUnfinishedNoteKey(key);
    if (kind !== "note" || (name.trim() === "" && body.trim() === "")) return [];
    return {
      id: `unfinished:${key}`,
      body: noteText(name, body),
      target: { kind: "unfinished-note", on } as const,
      path: on.path,
      line: on.line,
      badges: ["draft", "private"] as const,
    };
  });
  for (const { path, line, ...note } of [...savedNotes, ...typedNotes].toSorted(byPlace)) {
    sources.push({
      ...BARE,
      ...note,
      group: "notes",
      location: path === null ? `line ${line}` : lineLocation(path, line),
    });
  }

  // New lines and files, and drafts whose item isn't here: a refused edit's posted comment, or
  // a thread an offline review lacks.
  const rest = [...unlisted.values()].toSorted((a, b) => byPlace(draftPlace(a), draftPlace(b)));
  for (const draft of rest) {
    addDraft(draft, "drafts", draft.entry.kind === "line" ? draft.locationLabel : draft.scopePath);
  }
  return sources;
};

/**
 * One row per source that matches, in the sources' order, each line matched on its own.
 * `timedOut`: a regex ran out of time, and `rows` holds what it had found. Rejects as
 * `matchTexts` does.
 */
export const discussionRows = async (
  sources: readonly DiscussionSource[],
  spec: SearchQuerySpec,
  signal?: AbortSignal,
): Promise<{ rows: DiscussionRow[]; timedOut: boolean }> => {
  // Every source's lines go in one call, as each call to `matchTexts` may start a worker.
  // Nothing matches in an empty line.
  const lines = sources.flatMap((source) =>
    splitLines(source.body).flatMap((text, index) =>
      text === "" ? [] : [{ source, text, line: index + 1 }],
    ),
  );
  const { spans, timedOut } = await matchTexts(
    spec,
    lines.map(({ text }) => text),
    signal ? { signal } : {},
  );
  // Plain text is matched at once, so nothing noticed the signal.
  signal?.throwIfAborted();
  const rows: DiscussionRow[] = [];
  for (let at = 0; at < lines.length;) {
    const { source } = lines[at]!;
    let first: Pick<DiscussionRow, "excerpt" | "line"> | null = null;
    let matches = 0;
    for (; lines[at]?.source === source; at++) {
      const found = spans[at] ?? [];
      const { text, line } = lines[at]!;
      if (found[0]) first ??= { excerpt: excerptAround(text, found[0]), line };
      matches += found.length;
    }
    if (first) rows.push({ id: source.id, source, ...first, more: matches - 1 });
  }
  return { rows, timedOut };
};

/** The server's artifact matches as rows, one per line. `artifacts` is the list that was searched. */
export const artifactRows = (
  matches: readonly ArtifactSearchMatch[],
  artifacts: readonly ArtifactSummary[],
): DiscussionRow[] => {
  const newest = new Map(artifacts.map((artifact) => [artifact.key, artifact.newest]));
  return matches.map(({ key, fingerprint, line, span, excerpt, context }) => {
    const version = newest.get(key);
    const actor = version?.updatedBy ?? version?.createdBy;
    const source: DiscussionSource = {
      ...BARE,
      id: `artifact:${key}`,
      group: "artifacts",
      body: excerpt.text,
      target: { kind: "artifact", key, fingerprint, line, span, context },
      author: actor?.login ?? null,
      at: version?.updatedAt ?? version?.createdAt ?? null,
      location: `${version?.title ?? key}:${line}`,
    };
    return { id: `${source.id}:${fingerprint}:${line}`, source, excerpt, line, more: 0 };
  });
};
