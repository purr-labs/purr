import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { addComment, createNote } from "./actions.ts";
import { resetInflight } from "./lib/inflight.ts";
import { sessionKey } from "./queries.ts";
import { queryClient } from "./queryClient.ts";
import {
  dropUnfinishedNote,
  openTab,
  saveUnfinishedNote,
  unfinishedNoteKey,
  useUi,
  type UnfinishedNote,
  type UnfinishedPlace,
} from "./store.ts";
import { fixtureRef, makeReview, makeSession, resetUi, testRef } from "./test/fixtures.tsx";

const at = (content: string): UnfinishedPlace => ({
  path: "src/widget.ts",
  side: "RIGHT",
  line: 3,
  content,
});
const noteAt = (content: string): string => unfinishedNoteKey({ kind: "note", on: at(content) });
const commentAt = (content: string): string =>
  unfinishedNoteKey({ kind: "comment", on: at("leaf"), postsTo: at(content) });
const text = (name: string): UnfinishedNote => ({ name, body: "" });
const kept = (): string[] => Object.values(useUi.getState().unfinishedNotes).map((n) => n.name);

/** Answers every request once `respond` is called. */
const heldFetch = (): { calls: () => number; respond: (status: number, body: unknown) => void } => {
  let respond!: (response: Response) => void;
  const answer = new Promise<Response>((resolve) => {
    respond = resolve;
  });
  const fetchMock = vi.fn(async () => (await answer).clone());
  vi.stubGlobal("fetch", fetchMock);
  return {
    calls: () => fetchMock.mock.calls.length,
    respond: (status, body) =>
      respond(
        new Response(JSON.stringify(body), {
          status,
          headers: { "content-type": "application/json" },
        }),
      ),
  };
};

beforeEach(() => {
  resetInflight();
  resetUi({ pr: fixtureRef, path: "src/widget.ts", booted: true });
  queryClient.setQueryData(sessionKey(fixtureRef), makeSession());
});

afterEach(() => {
  vi.unstubAllGlobals();
  queryClient.clear();
  resetInflight();
});

/** Submits the text kept for `content`, as its form does. */
const submitNote = (content: string): Promise<unknown> => {
  const key = noteAt(content);
  const sent = useUi.getState().unfinishedNotes[key]!;
  return createNote("RIGHT", 3, sent.name, undefined, {
    path: "src/widget.ts",
    blobSha: content,
    onSaved: () => dropUnfinishedNote(fixtureRef, key, sent),
  });
};
const submitComment = (content: string): Promise<unknown> => {
  const key = commentAt(content);
  const sent = useUi.getState().unfinishedNotes[key]!;
  return addComment({
    path: "src/widget.ts",
    side: "RIGHT",
    line: 3,
    body: sent.name,
    onSaved: () => dropUnfinishedNote(fixtureRef, key, sent),
  });
};

describe.each([
  ["note", noteAt, submitNote, { entries: [] }],
  ["comment", commentAt, submitComment, makeReview()],
] as const)("an unfinished %s", (_kind, keyAt, submit, saved) => {
  it("goes with the request that sent it, not with one that only joined it", async () => {
    saveUnfinishedNote(fixtureRef, keyAt("one"), text("first"));
    saveUnfinishedNote(fixtureRef, keyAt("two"), text("second"));
    const server = heldFetch();
    const both = Promise.all([submit("one"), submit("two")]);
    await vi.waitFor(() => expect(server.calls()).toBe(1));
    server.respond(200, saved);
    await both;
    expect(server.calls()).toBe(1);
    expect(kept()).toEqual(["second"]);
  });

  it("stays when the request fails", async () => {
    saveUnfinishedNote(fixtureRef, keyAt("one"), text("first"));
    const server = heldFetch();
    const run = submit("one");
    server.respond(400, { error: "No" });
    await run;
    expect(kept()).toEqual(["first"]);
  });

  it("goes from the tab it was typed in when it saves after a switch", async () => {
    saveUnfinishedNote(fixtureRef, keyAt("one"), text("first"));
    const server = heldFetch();
    const run = submit("one");
    openTab(testRef(2));
    saveUnfinishedNote(testRef(2), keyAt("one"), text("first"));
    server.respond(200, saved);
    await run;
    expect(kept()).toEqual(["first"]);
    openTab(fixtureRef);
    expect(kept()).toEqual([]);
  });

  it("keeps what was typed after it was sent", async () => {
    saveUnfinishedNote(fixtureRef, keyAt("one"), text("first"));
    const server = heldFetch();
    const run = submit("one");
    saveUnfinishedNote(fixtureRef, keyAt("one"), text("first, and more"));
    server.respond(200, saved);
    await run;
    expect(kept()).toEqual(["first, and more"]);
  });
});
