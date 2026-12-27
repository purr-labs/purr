import type { NotePayload, ReviewPayload, TimelineEventPayload } from "@purr/api-types";
import { matchSpans, parseSearchQuery, plainQuery, type SearchQuerySpec } from "@purr/search-query";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  makeComment,
  makeConversationComment,
  makeFile,
  makeFileThread,
  makeNote,
  makeReview,
  makeSession,
  makeThread,
  makeTimelineCommitsPushed,
  makeTimelineMerged,
  makeTimelineReview,
} from "../test/fixtures.tsx";
import {
  conversationDraftKey,
  editDraftKey,
  fileDraftKey,
  lineDraftKey,
  postingEditDraftKey,
  replyDraftKey,
  resolveDrafts,
  reviewBodyDraftKey,
  shownReviewBody,
} from "./drafts.ts";
import { discussionRows, discussionSources, type DiscussionSource } from "./discussionSearch.ts";
import { unfinishedNoteKey, type UnfinishedNote, type UnfinishedPlace } from "../store.ts";
import { CLIENT_REGEX_DEADLINE_MS } from "./textMatch.ts";
import type { TextMatchJob } from "./textMatchWorker.ts";

/** Matches as the real worker does (happy-dom has none), up to the first text that holds `hangsOn`. */
const stubWorker = (hangsOn?: string): TextMatchJob[] => {
  const jobs: TextMatchJob[] = [];
  vi.stubGlobal(
    "Worker",
    class extends EventTarget {
      postMessage(job: TextMatchJob): void {
        jobs.push(job);
        queueMicrotask(() => {
          const query = parseSearchQuery(job.query);
          for (const [index, text] of job.texts.entries()) {
            if (hangsOn !== undefined && text.includes(hangsOn)) return;
            const data = { index, spans: matchSpans(query, text) };
            this.dispatchEvent(new MessageEvent("message", { data }));
          }
          this.dispatchEvent(new MessageEvent("message", { data: { done: true } }));
        });
      }
      terminate(): void {}
    },
  );
  return jobs;
};

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const sessionWithBody = (body: string) => {
  const session = makeSession({
    headFiles: ["src/b.ts", "src/a.ts", "README.md"].map((path) => makeFile(path)),
  });
  return { ...session, pr: { ...session.pr, body } };
};

const sourcesOf = ({
  body = "",
  review = makeReview(),
  notes = [],
  unfinishedNotes = {},
  drafts = {},
  owner = "me",
}: {
  body?: string;
  review?: ReviewPayload | undefined;
  notes?: readonly NotePayload[];
  unfinishedNotes?: Readonly<Record<string, UnfinishedNote>>;
  drafts?: Readonly<Record<string, string>>;
  owner?: string;
}): DiscussionSource[] => {
  const session = sessionWithBody(body);
  return discussionSources({
    session,
    review,
    notes,
    unfinishedNotes,
    drafts: resolveDrafts(drafts, review, session, "head"),
    reviewBody: shownReviewBody(drafts, owner, review),
  });
};

const search = async (sources: readonly DiscussionSource[], query: string | SearchQuerySpec) =>
  (await discussionRows(sources, typeof query === "string" ? plainQuery(query) : query)).rows;

const commentSources = (body: string): DiscussionSource[] =>
  sourcesOf({ review: makeReview({ conversation: [makeConversationComment({ body })] }) });

const dismissed: TimelineEventPayload = {
  type: "review_dismissed",
  id: "RDE_1",
  at: "2026-08-30T02:00:00Z",
  actor: "maintainer",
  dismissalMessage: "retry: outdated",
};

describe("a note still being typed", () => {
  const on = (path: string, line: number): UnfinishedPlace => ({
    path,
    side: "RIGHT",
    line,
    content: "blob",
  });
  const key = (path: string, line: number): string =>
    unfinishedNoteKey({ kind: "note", on: on(path, line) });

  it("is a private draft among the notes, in the files' order", async () => {
    const at = (id: string, line: number): NotePayload =>
      makeNote({ id, line, name: "retry saved", resolved: { scope: "head", path: "src/a.ts" } });
    const rows = await search(
      sourcesOf({
        notes: [at("n9", 9), at("n4", 4)],
        unfinishedNotes: {
          [key("src/a.ts", 4)]: { name: "look here", body: "retry typed" },
          [key("src/b.ts", 7)]: { name: "", body: "retry unnamed" },
        },
      }),
      "retry",
    );
    expect(
      rows.map(({ id, source, line }) => [id, source.group, source.location, source.badges, line]),
    ).toEqual([
      [`unfinished:${key("src/b.ts", 7)}`, "notes", "src/b.ts:7", ["draft", "private"], 1],
      ["note:n4", "notes", "src/a.ts:4", ["private"], 1],
      [`unfinished:${key("src/a.ts", 4)}`, "notes", "src/a.ts:4", ["draft", "private"], 2],
      ["note:n9", "notes", "src/a.ts:9", ["private"], 1],
    ]);
    expect(rows[2]!.source.body).toBe("look here\nretry typed");
    expect(rows[2]!.source.target).toEqual({ kind: "unfinished-note", on: on("src/a.ts", 4) });
  });

  it("isn't listed while blank, nor is the trace's comment", () => {
    const comment = unfinishedNoteKey({
      kind: "comment",
      on: on("src/a.ts", 4),
      postsTo: on("src/b.ts", 1),
    });
    expect(
      sourcesOf({
        unfinishedNotes: {
          [key("src/a.ts", 4)]: { name: " ", body: "\t" },
          [comment]: { name: "", body: "retry comment" },
        },
      }),
    ).toEqual([]);
  });

  it("keeps its row while it is typed on", async () => {
    const idOf = async (name: string): Promise<string[]> => {
      const unfinishedNotes = { [key("src/a.ts", 4)]: { name, body: "" } };
      return (await search(sourcesOf({ unfinishedNotes }), "retry")).map(({ id }) => id);
    };
    const [id] = await idOf("retry");
    expect(id).toBeDefined();
    expect(await idOf("retry, and more")).toEqual([id]);
  });
});

describe("discussionSources", () => {
  it("gives a row for each place a word is written, in group order", async () => {
    const lineKey = lineDraftKey("src/a.ts", "RIGHT", 4);
    const rows = await search(
      sourcesOf({
        body: "retry: description",
        review: makeReview({
          conversation: [
            makeConversationComment({
              id: "IC_1",
              body: "retry: comment",
              createdAt: "2026-08-30T03:00:00Z",
            }),
          ],
          timeline: [
            makeTimelineReview({ id: "PRR_1", body: "retry: review", at: "2026-08-30T01:00:00Z" }),
            dismissed,
          ],
          threads: [
            makeThread({
              id: "T_outdated",
              path: "src/a.ts",
              line: null,
              originalLine: 9,
              isOutdated: true,
              comments: [makeComment({ id: "C_outdated", body: "retry: outdated" })],
            }),
            makeThread({
              id: "T_resolved",
              path: "src/b.ts",
              line: 3,
              isResolved: true,
              comments: [makeComment({ id: "C_resolved", body: "retry: resolved" })],
            }),
          ],
        }),
        notes: [
          makeNote({ id: "n1", name: "retry", resolved: { scope: "head", path: "src/b.ts" } }),
          makeNote({ id: "n2", name: "look", note: "retry: note", resolved: null }),
        ],
        drafts: {
          [lineKey]: "retry: new line",
          [replyDraftKey("T_resolved")]: "retry: reply",
        },
      }),
      "retry",
    );
    expect(
      rows.map(({ id, source }) => [id, source.group, source.location, source.badges]),
    ).toEqual([
      ["description", "description", null, []],
      ["event:PRR_1", "conversation", null, []],
      ["event:RDE_1", "conversation", null, []],
      ["comment:IC_1", "conversation", null, []],
      ["thread-comment:C_resolved", "threads", "src/b.ts:3", ["resolved"]],
      ["draft:reply|T_resolved", "threads", "src/b.ts:3", ["draft", "resolved"]],
      ["thread-comment:C_outdated", "threads", "src/a.ts:9", ["outdated"]],
      ["note:n1", "notes", "src/b.ts:3", ["private"]],
      ["note:n2", "notes", "line 3", ["private"]],
      [`draft:${lineKey}`, "drafts", "src/a.ts:4", ["draft"]],
    ]);
    expect(rows.map(({ source }) => source.author)).toEqual([
      "octocat",
      "reviewer1",
      "maintainer",
      "octocat",
      "octocat",
      null,
      "octocat",
      null,
      null,
      null,
    ]);
    expect(rows[1]!.source).toMatchObject({
      at: "2026-08-30T01:00:00Z",
      target: { kind: "conversation", item: "event:PRR_1" },
    });
  });

  it("points each source at what Enter opens", () => {
    const thread = makeThread({ comments: [makeComment({ id: "C_1" })] });
    const note = makeNote();
    const drafts = { [conversationDraftKey()]: "typed", [reviewBodyDraftKey("me")]: "overall" };
    const sources = sourcesOf({
      body: "text",
      review: makeReview({ threads: [thread], conversation: [makeConversationComment()] }),
      notes: [note],
      drafts,
    });
    expect(sources.map(({ target }) => target)).toEqual([
      { kind: "conversation", item: "description" },
      { kind: "conversation", item: "comment:IC_1" },
      { kind: "draft", draft: expect.objectContaining({ key: "conversation" }) },
      { kind: "review-body" },
      { kind: "thread", thread, commentId: "C_1" },
      { kind: "note", note },
    ]);
  });

  it("lists the overall review text once: the local draft, else the saved one", async () => {
    const saved = makeReview({ pending: { id: "PRR_p", body: "retry: saved" } });
    const local = { [reviewBodyDraftKey("me")]: "retry: local" };
    const shown = async (review: ReviewPayload, drafts: Readonly<Record<string, string>>) =>
      (await search(sourcesOf({ review, drafts }), "retry")).map(({ source }) => [
        source.group,
        source.body,
        source.badges,
      ]);
    expect(await shown(makeReview(), local)).toEqual([["conversation", "retry: local", ["draft"]]]);
    expect(await shown(saved, {})).toEqual([["conversation", "retry: saved", ["pending"]]]);
    expect(await shown(saved, local)).toEqual([["conversation", "retry: local", ["draft"]]]);
    expect(await shown(makeReview(), {})).toEqual([]);
    // Another identity's draft is not the acting one's.
    expect(await shown(saved, { [reviewBodyDraftKey("other")]: "retry: theirs" })).toEqual([
      ["conversation", "retry: saved", ["pending"]],
    ]);
  });

  it("lists every kind of draft beside its item, and in Drafts when it has none", () => {
    const local = "local:posting";
    const review = makeReview({
      offline: true,
      conversation: [
        makeConversationComment({ id: "IC_1", createdAt: "2026-08-30T00:00:00Z" }),
        makeConversationComment({
          id: local,
          createdAt: "2026-08-30T01:00:00Z",
          local: true,
          viewerCanUpdate: true,
        }),
        makeConversationComment({ id: "IC_2", createdAt: "2026-08-30T02:00:00Z" }),
      ],
      // Its body was emptied elsewhere: the edit still has to be found.
      timeline: [makeTimelineReview({ id: "PRR_1", body: "", at: "2026-08-30T03:00:00Z" })],
      threads: [
        makeThread({
          id: "T_1",
          comments: [makeComment({ id: "C_1" }), makeComment({ id: "C_2" })],
        }),
      ],
    });
    const drafts = {
      [lineDraftKey("src/a.ts", "RIGHT", 8)]: "x",
      [lineDraftKey("src/a.ts", "RIGHT", 2)]: "x",
      [fileDraftKey("src/b.ts")]: "x",
      [replyDraftKey("T_1")]: "x",
      [replyDraftKey("T_gone")]: "x",
      [editDraftKey("IC_1")]: "x",
      [editDraftKey("PRR_1")]: "x",
      [editDraftKey("C_1")]: "x",
      [editDraftKey("C_gone")]: "x",
      [postingEditDraftKey(local)]: "x",
      [postingEditDraftKey("local:posted")]: "x",
      [conversationDraftKey()]: "x",
    };
    const sources = sourcesOf({ review, drafts });
    expect(sources.map(({ id, group, location }) => [group, id, location])).toEqual([
      ["conversation", "comment:IC_1", null],
      ["conversation", "draft:edit|IC_1", null],
      ["conversation", `comment:${local}`, null],
      ["conversation", `draft:posting-edit|${local}`, null],
      ["conversation", "comment:IC_2", null],
      ["conversation", "draft:edit|PRR_1", null],
      ["conversation", "draft:conversation", null],
      ["threads", "thread-comment:C_1", "src/widget.ts:3"],
      ["threads", "draft:edit|C_1", "src/widget.ts:3"],
      ["threads", "thread-comment:C_2", "src/widget.ts:3"],
      ["threads", "draft:reply|T_1", "src/widget.ts:3"],
      ["drafts", "draft:file|src/b.ts", "src/b.ts"],
      ["drafts", "draft:line|src/a.ts|RIGHT:2", "src/a.ts:2"],
      ["drafts", "draft:line|src/a.ts|RIGHT:8", "src/a.ts:8"],
      ["drafts", "draft:reply|T_gone", null],
      ["drafts", "draft:edit|C_gone", null],
      ["drafts", "draft:posting-edit|local:posted", null],
    ]);
    const listed = sources.filter(({ target }) => target.kind === "draft");
    expect(listed).toHaveLength(Object.keys(drafts).length);
  });

  it("searches written text only: no authors, paths, pushes, renames or merges", async () => {
    const event = { at: "2026-08-30T02:00:00Z", actor: "zebra" };
    const sources = sourcesOf({
      review: makeReview({
        conversation: [makeConversationComment({ author: "zebra" })],
        timeline: [
          makeTimelineCommitsPushed({
            commits: [
              {
                oid: "z",
                short: "z",
                messageHeadline: "zebra",
                committedDate: "2026-08-30T02:00:00Z",
              },
            ],
          }),
          { ...event, id: "e1", type: "renamed_title", previousTitle: "zebra", currentTitle: "z" },
          makeTimelineMerged({ id: "e2", mergeRefName: "zebra" }),
          { ...event, id: "e3", type: "review_dismissed", dismissalMessage: null },
        ],
        threads: [makeThread({ path: "zebra.ts" })],
      }),
      notes: [makeNote({ resolved: { scope: "head", path: "zebra.ts" } })],
      drafts: { [fileDraftKey("zebra.ts")]: "typed" },
    });
    expect(sources).toHaveLength(4);
    expect(await search(sources, "zebra")).toEqual([]);
  });

  it("follows the file list's order, with lineless places last in their file", () => {
    const at = (id: string, path: string, line: number | null) =>
      makeThread({ id, path, line, originalLine: null, comments: [makeComment({ id })] });
    const sources = sourcesOf({
      review: makeReview({
        threads: [
          at("gone", "zz.ts", 1),
          at("a9", "src/a.ts", 9),
          makeFileThread({ id: "b", path: "src/b.ts", comments: [makeComment({ id: "b-file" })] }),
          at("a-none", "src/a.ts", null),
          at("a2", "src/a.ts", 2),
          at("b7", "src/b.ts", 7),
        ],
      }),
    });
    expect(sources.map(({ id, location }) => [id, location])).toEqual([
      ["thread-comment:b7", "src/b.ts:7"],
      ["thread-comment:b-file", "src/b.ts"],
      ["thread-comment:a2", "src/a.ts:2"],
      ["thread-comment:a9", "src/a.ts:9"],
      ["thread-comment:a-none", "src/a.ts"],
      ["thread-comment:gone", "zz.ts:1"],
    ]);
  });

  it("gives a file thread its path alone, though GitHub may number it", () => {
    const review = makeReview({ threads: [makeFileThread({ path: "src/a.ts", line: 1 })] });
    expect(sourcesOf({ review })[0]!.location).toBe("src/a.ts");
  });

  it("marks queued, failed and pending comments, and names another owner", () => {
    const sources = sourcesOf({
      review: makeReview({
        conversation: [
          makeConversationComment({ id: "1", local: true, ownerLogin: "other" }),
          makeConversationComment({ id: "2", local: true, syncError: "no" }),
          makeConversationComment({ id: "3", local: true, indeterminate: true }),
        ],
        threads: [makeThread({ comments: [makeComment({ pending: true, local: true })] })],
      }),
    });
    expect(sources.map(({ badges, ownerLogin }) => [badges, ownerLogin])).toEqual([
      [["queued"], "other"],
      [["failed"], null],
      [["failed"], null],
      [["pending", "queued"], null],
    ]);
  });

  it("lists what has loaded while the rest hasn't", () => {
    const sources = discussionSources({
      session: undefined,
      review: undefined,
      notes: [makeNote()],
      unfinishedNotes: {},
      drafts: [],
      reviewBody: null,
    });
    expect(sources.map(({ id }) => id)).toEqual(["note:note-1"]);
  });
});

describe("discussionRows", () => {
  it("rejects when cancelled while plain text was being matched", async () => {
    const cancelled = new AbortController();
    const answer = discussionRows(commentSources("retry"), plainQuery("retry"), cancelled.signal);
    cancelled.abort(new Error("another query"));
    await expect(answer).rejects.toThrow("another query");
  });

  it("gives a comment one row, at its first match, however often it matches", async () => {
    const rows = await search(commentSources("intro\nretry\n\nretry\nthen retry"), "retry");
    expect(rows).toMatchObject([
      { line: 2, more: 2, excerpt: { text: "retry", start: 0, end: 5 } },
    ]);
    const twice = await search(commentSources("retry and retry"), "retry");
    expect(twice).toMatchObject([{ line: 1, more: 1 }]);
  });

  it("matches a line at a time, without the \\r of a \\r\\n body", async () => {
    stubWorker();
    const sources = commentSources("a\r\nretry\r\n");
    const rows = await search(sources, "/retry$/");
    expect(rows).toMatchObject([{ line: 2, more: 0, excerpt: { text: "retry" } }]);
    expect(await search(sources, "/a\\s+retry/")).toEqual([]);
  });

  it("cuts a very long line around the match, between code points", async () => {
    const half = "😀".repeat(250_000);
    const [row] = await search(commentSources(`${half}retry${half}`), "retry");
    const { text, start, end, partial } = row!.excerpt;
    expect(text.length).toBeLessThanOrEqual(240);
    expect(text.slice(start, end)).toBe("retry");
    expect(text.isWellFormed()).toBe(true);
    expect(partial).toBe(false);
  });

  it("shows the beginning of a match longer than the excerpt", async () => {
    stubWorker();
    const [row] = await search(commentSources(`x${"m".repeat(1000)}x`), "/m+/");
    expect(row!.excerpt).toEqual({ text: "m".repeat(240), start: 0, end: 240, partial: true });
  });

  it("keeps unique ids, unchanged when another comment arrives", async () => {
    const first = makeConversationComment({ id: "X", body: "retry" });
    const review = makeReview({
      conversation: [first],
      timeline: [makeTimelineReview({ id: "X", body: "retry" })],
      threads: [makeThread({ id: "X", comments: [makeComment({ id: "X", body: "retry" })] })],
    });
    const notes = [makeNote({ id: "X", name: "retry" })];
    const drafts = { [replyDraftKey("X")]: "retry", [editDraftKey("X")]: "retry" };
    const idsOf = async (from: ReviewPayload): Promise<string[]> =>
      (await search(sourcesOf({ review: from, notes, drafts }), "retry")).map(({ id }) => id);
    const before = await idsOf(review);
    expect(before).toHaveLength(6);
    expect(new Set(before).size).toBe(6);
    const earlier = makeConversationComment({
      id: "Y",
      body: "retry",
      createdAt: "2026-08-29T00:00:00Z",
    });
    const after = await idsOf({ ...review, conversation: [first, earlier] });
    expect(after.filter((id) => id !== "comment:Y")).toEqual(before);
    expect(after).toHaveLength(7);
  });

  it("keeps the rows found before a regex runs out of time, and says so", async () => {
    vi.useFakeTimers();
    stubWorker("slow");
    const review = makeReview({
      conversation: [
        makeConversationComment({ id: "1", body: "retry" }),
        makeConversationComment({ id: "2", body: "slow retry" }),
      ],
    });
    const result = discussionRows(sourcesOf({ review }), plainQuery("/retry/"));
    await vi.advanceTimersByTimeAsync(CLIENT_REGEX_DEADLINE_MS);
    const { rows, timedOut } = await result;
    expect(rows.map(({ id }) => id)).toEqual(["comment:1"]);
    expect(timedOut).toBe(true);
  });

  it("stops when its signal aborts", async () => {
    const jobs = stubWorker("retry");
    const controller = new AbortController();
    const result = discussionRows(
      commentSources("retry"),
      plainQuery("/retry/"),
      controller.signal,
    );
    controller.abort(new Error("superseded"));
    await expect(result).rejects.toThrow("superseded");
    expect(jobs).toHaveLength(1);
  });
});
