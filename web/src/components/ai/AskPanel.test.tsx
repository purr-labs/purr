import { act, cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { AiConversation } from "@purr/api-types";

import * as actions from "../../actions.ts";
import { explain, openQuestion } from "../../ask.ts";
import { AiReadyContext } from "../../queries/ai.ts";
import { queryClient } from "../../queryClient.ts";
import { useUi } from "../../store.ts";
import {
  BY_CLAUDE,
  fakeAiServer,
  makeConversation,
  openedByPurr,
  type FakeAiServer,
} from "../../test/aiFixtures.ts";
import { fixtureRef, makeSession, renderWithData, resetUi } from "../../test/fixtures.tsx";
import { AskPanel } from "./AskPanel.tsx";

const SUBJECT = { places: [{ path: "src/widget.ts", right: { from: 3, to: 5 } }] };

const PLACE = {
  text: "src/widget.ts:4",
  path: "src/widget.ts",
  line: 4,
  side: "RIGHT",
  rev: "head-sha",
} as const;

let server: FakeAiServer;

beforeEach(() => {
  queryClient.clear();
  resetUi({ pr: fixtureRef, booted: true, scope: "head" });
  openedByPurr();
  server = fakeAiServer();
});

afterEach(() => {
  vi.unstubAllGlobals();
  localStorage.clear();
  queryClient.clear();
});

const show = (isReady = true) =>
  renderWithData(
    <AiReadyContext value={isReady}>
      <AskPanel pr={fixtureRef} />
    </AiReadyContext>,
    { client: queryClient, session: makeSession({ snapshotId: "snap-1" }) },
  );

const button = (name: string): HTMLButtonElement => screen.getByRole("button", { name });

const panel = (): string => document.querySelector("[data-ask-panel]")?.textContent ?? "";

const asking = async (): Promise<void> => {
  show();
  act(() => explain(SUBJECT));
  await screen.findByText("Claude Code is answering…");
  await waitFor(() => expect(server.of("GET", "/stream")).toHaveLength(1));
};

/** Shows the tab with a question that was asked before. */
const showOpen = (id = "c1", isReady = true): void => {
  openQuestion(id);
  show(isReady);
};

const send = async (...parts: Parameters<FakeAiServer["send"]>): Promise<void> => {
  await act(async () => server.send(...parts));
};

describe("before anything is asked", () => {
  it("says how to ask", async () => {
    show();
    await waitFor(() => expect(panel()).toContain("Ask about the whole pull request below"));
  });
});

describe("an explanation", () => {
  it("is asked for once, on the view on screen", async () => {
    await asking();
    const [start, ...more] = server.of("POST", "conversations");
    expect(more).toEqual([]);
    expect(start?.path).toBe("conversations?snapshot=snap-1");
    expect(start?.body).toEqual({
      start: expect.any(String),
      feature: "ask",
      subject: SUBJECT,
      resolution: "head-identity",
    });
    expect(panel()).toContain("src/widget.ts:3-5");
  });

  it("says who answered, with the names it had then", async () => {
    await asking();
    await screen.findByText("Claude Code is answering…");
    const turn = server.conversation!.turns.at(-1)!;
    // It says which model only while it answers; the page reads that once it is over.
    turn.answeredBy = { ...BY_CLAUDE, modelName: "Sonnet 5.6", effortName: "High" };
    await send({ kind: "text", text: "It adds." }, { kind: "end", outcome: "done" });
    await screen.findByText("Claude Code · Sonnet 5.6 · High");
  });

  it("shows what is looked at, then the text as it is written, then all of it with its tokens", async () => {
    await asking();
    const read = { kind: "activity", tool: "read_file", label: "src/a.ts" } as const;
    await send({ ...read, id: "1", state: "running" });
    await screen.findByText("Read src/a.ts…");
    await send(
      { ...read, id: "1", state: "done" },
      { kind: "activity", id: "2", tool: "grep", label: '"x"', state: "failed" },
      { kind: "activity", id: "3", tool: "changed_files", label: "", state: "done" },
      { kind: "activity", id: "4", tool: "changed_files", label: "src", state: "done" },
      { kind: "activity", id: "5", tool: "read_diff", label: "src/a.ts", state: "done" },
      { kind: "activity", id: "6", tool: "read_pieces", label: "3", state: "done" },
      { kind: "activity", id: "7", tool: "read_pieces", label: "4-6", state: "done" },
      { kind: "activity", id: "8", tool: "list_unplaced", label: "", state: "done" },
      { kind: "text", text: "It adds a widget.\n\nIt is at `src/wid" },
    );
    await screen.findByText("It adds a widget.");
    expect(panel()).toContain("Looked at 8 places");
    expect(panel()).toContain('Searched for "x" · failed');
    expect(screen.getByText("Listed the changed files")).toBeTruthy();
    expect(screen.getByText("Listed the changed files in src")).toBeTruthy();
    expect(screen.getByText("Read the diff of src/a.ts")).toBeTruthy();
    expect(screen.getByText("Read part 3 of the diff")).toBeTruthy();
    expect(screen.getByText("Read parts 4-6 of the diff")).toBeTruthy();
    expect(screen.getByText("Checked which changes have no stop yet")).toBeTruthy();
    expect(screen.getByText("src/wid").tagName).toBe("CODE");
    await send(
      { kind: "text", text: "get.ts:4`, not at `src/gone.ts:9`." },
      { kind: "places", places: [PLACE] },
      { kind: "usage", inputTokens: 1200, cachedTokens: 0, outputTokens: 34 },
      { kind: "end", outcome: "done" },
    );
    await screen.findByText("Claude Code · 1,234 tokens");
    expect(screen.queryByRole("button", { name: "Stop" })).toBeNull();
    // Only what is there is a link, and it goes to the line.
    expect((await screen.findAllByRole("link")).map((link) => link.textContent)).toEqual([
      PLACE.text,
    ]);
    fireEvent.click(screen.getByRole("link"));
    await waitFor(() => expect(useUi.getState().path).toBe("src/widget.ts"));
  });

  it("says what was read of what people said", async () => {
    await asking();
    const read = [
      ["read_comments", "", "Read the comments"],
      ["read_review_threads", "", "Read the review comments"],
      ["read_review_threads", "src/a.ts", "Read the review comments on src/a.ts"],
      ["read_commits", "", "Read the commit messages"],
      ["read_stacked_pr", "", "Listed the stack"],
      ["read_stacked_pr", "#41", "Read #41 of the stack"],
      ["read_stacked_pr", "a.ts in #41", "Read a.ts in #41 of the stack"],
      ["read_artifact", "", "Listed the artifacts"],
      ["read_artifact", "The spec", "Read “The spec”"],
    ] as const;
    await send(
      ...read.map(([tool, label], index) => ({
        kind: "activity" as const,
        id: String(index),
        tool,
        label,
        state: "done" as const,
      })),
      { kind: "end", outcome: "done" },
    );
    await screen.findByText("Looked at 9 places");
    for (const [, , shown] of read) expect(screen.getByText(shown)).toBeTruthy();
  });

  it("has no link and asks for no colours in what is still being written", async () => {
    await asking();
    const highlights = () =>
      vi
        .mocked(fetch)
        .mock.calls.filter(([to]) => typeof to === "string" && to.includes("/highlight/snippets"))
        .length;
    await send({ kind: "text", text: "See [https://a.example/](https://b.example/gui" });
    await screen.findByText("https://a.example/");
    expect(screen.queryByRole("link")).toBeNull();
    await send({ kind: "text", text: "de).\n\n```ts\nconst a = 1;\n" });
    expect((await screen.findByRole("link")).getAttribute("href")).toBe("https://b.example/guide");
    await send({ kind: "text", text: "const b = 2;\n" });
    await screen.findByText(/const b = 2;/);
    expect(highlights()).toBe(0);
    await send({ kind: "text", text: "```\n" }, { kind: "end", outcome: "done" });
    await waitFor(() => expect(highlights()).toBe(1));
  });

  it("never takes what it still showed for all of it, as the last words come with the end", async () => {
    await asking();
    await send({ kind: "text", text: "See https://a.example/pr/1" });
    await screen.findByText("https://a.example/pr/1");
    const led: string[] = [];
    const watching = new MutationObserver(() => {
      for (const link of document.querySelectorAll("[data-ask-panel] a[href]")) {
        led.push(link.getAttribute("href") ?? "");
      }
    });
    watching.observe(document.body, { childList: true, subtree: true });
    await send({ kind: "text", text: "23" }, { kind: "end", outcome: "done" });
    await screen.findByRole("link");
    watching.disconnect();
    expect(new Set(led)).toEqual(new Set(["https://a.example/pr/123"]));
  });

  it("goes on after a lost connection from where it was, with nothing twice", async () => {
    await asking();
    await send({ kind: "text", text: "One.\n\n" }, { kind: "text", text: "Two.\n\nThr" });
    await screen.findByText("Two.");
    await act(async () => server.cut());
    await waitFor(() => expect(server.of("GET", "/stream")).toHaveLength(2), { timeout: 5000 });
    expect(server.of("GET", "/stream")[1]?.path).toMatch(/after=2$/);
    await send({ kind: "text", text: "ee." }, { kind: "end", outcome: "done" });
    await screen.findByText("Three.");
    expect(panel().match(/One\./g)).toHaveLength(1);
    expect(server.of("POST", "conversations")).toHaveLength(1);
  });

  it("goes on when a connection breaks, not only when it is closed", async () => {
    await asking();
    await send({ kind: "text", text: "One.\n\nTw" });
    await screen.findByText("One.");
    await act(async () => server.cut(new TypeError("network error")));
    await waitFor(() => expect(server.of("GET", "/stream")).toHaveLength(2), { timeout: 5000 });
    // It can be stopped all the while.
    expect(button("Stop").disabled).toBe(false);
    await send({ kind: "text", text: "o." }, { kind: "end", outcome: "done" });
    await screen.findByText("Two.");
  });

  it("is followed again from where it was when the tab is left and opened again", async () => {
    show();
    act(() => explain(SUBJECT));
    await screen.findByText("Claude Code is answering…");
    await waitFor(() => expect(server.of("GET", "/stream")).toHaveLength(1));
    await send({ kind: "text", text: "One.\n\nTw" });
    await screen.findByText("One.");
    cleanup();
    await send({ kind: "text", text: "o.\n\nThr" });
    show();
    await screen.findByText("Two.");
    await waitFor(() => expect(server.of("GET", "/stream")).toHaveLength(2));
    await send({ kind: "text", text: "ee." }, { kind: "end", outcome: "done" });
    await screen.findByText("Three.");
    expect(panel().match(/One\./g)).toHaveLength(1);
    // One that ended is not.
    cleanup();
    show();
    await screen.findByText("Three.");
    expect(server.of("GET", "/stream")).toHaveLength(2);
  });

  it("is there again on a page opened while it is written", async () => {
    server.conversation = makeConversation({
      turns: [
        {
          id: "t1",
          question: null,
          subject: SUBJECT,
          answeredBy: BY_CLAUDE,
          state: "running",
          records: [{ seq: 2, kind: "text", text: "One.\n\nTw" }],
          lastSeq: 2,
        },
      ],
    });
    showOpen();
    await screen.findByText("One.");
    await waitFor(() => expect(server.of("GET", "/stream")).toHaveLength(1));
    await send({ kind: "text", text: "o." }, { kind: "end", outcome: "done" });
    await screen.findByText("Two.");
    expect(server.of("POST", "conversations")).toEqual([]);
  });

  it("stops when asked to, and keeps what it said", async () => {
    await asking();
    await send({ kind: "text", text: "One.\n\nTw" });
    fireEvent.click(await screen.findByRole("button", { name: "Stop" }));
    await screen.findByText("Stopping…");
    expect(server.of("POST", "/turns/t1/stop")).toHaveLength(1);
    await send({ kind: "end", outcome: "stopped" });
    await screen.findByText("Stopped · Claude Code");
    expect(panel()).toContain("Tw");
  });

  it("shows why it failed", async () => {
    await asking();
    await send({ kind: "error", message: "Sign in first." }, { kind: "end", outcome: "failed" });
    expect((await screen.findByRole("alert")).textContent).toBe("Sign in first.");
  });
});

describe("what is shown of several", () => {
  it("is the one opened, also while the list cannot be read", async () => {
    server.conversations = ["c1", "c2"].map((id) => makeConversation({ id, over: `I am ${id}.` }));
    server.next("conversations", () => Response.json({ error: "No." }, { status: 400 }));
    showOpen();
    await screen.findByText("I am c1.");
    act(() => openQuestion("c2"));
    await screen.findByText("I am c2.");
    fireEvent.click(button("Back to questions"));
    await screen.findByRole("list", { name: "Questions" });
  });

  it("stays the one opened while another is asked for", async () => {
    server.conversation = makeConversation({ over: "I am c1." });
    show();
    await screen.findByRole("list", { name: "Questions" });
    const answer = Promise.withResolvers<Response>();
    server.next("conversations", () => answer.promise);
    act(() => explain(SUBJECT));
    await screen.findByText("Asking…");
    expect(button("Back to questions").disabled).toBe(true);
    act(() => openQuestion("c1"));
    await screen.findByText("I am c1.");
    await act(async () => answer.resolve(Response.json({ conversation: "c2", turn: "t1" })));
    await waitFor(() => expect(queryClient.isMutating()).toBe(0));
    expect(panel()).toContain("I am c1.");
  });

  it("a second click waits for the first one's answer, and asking once it is there is meant", async () => {
    show();
    await waitFor(() => expect(panel()).toContain("Ask about the whole"));
    const first = Promise.withResolvers<Response>();
    server.next("conversations", () => first.promise);
    act(() => explain(SUBJECT));
    await screen.findByText("Asking…");
    act(() => explain(SUBJECT));
    act(() => explain({ places: [{ path: "src/widget.ts", right: { from: 7, to: 7 } }] }));
    await waitFor(() => expect(server.of("POST", "conversations")).toHaveLength(2));
    const [one, other] = server.of("POST", "conversations").map(({ body }) => body.start);
    expect(other).not.toBe(one);
    await act(async () => first.resolve(Response.json({ conversation: "c1", turn: "t1" })));
    await waitFor(() => expect(queryClient.isMutating()).toBe(0));
    act(() => explain(SUBJECT));
    await waitFor(() => expect(server.of("POST", "conversations")).toHaveLength(3));
    expect(server.of("POST", "conversations")[2]?.body.start).not.toBe(one);
  });

  it("is shown for the second click too, also when another was opened between them", async () => {
    server.conversation = makeConversation({ id: "c0", over: "I am c0." });
    show();
    await screen.findByRole("list", { name: "Questions" });
    const answer = Promise.withResolvers<Response>();
    server.next("conversations", () => answer.promise);
    act(() => explain(SUBJECT));
    await screen.findByText("Asking…");
    act(() => openQuestion("c0"));
    act(() => explain(SUBJECT));
    server.conversations = [makeConversation({ id: "c1", over: "I am c1." })];
    await act(async () => answer.resolve(Response.json({ conversation: "c1", turn: "t1" })));
    await screen.findByText("I am c1.");
    expect(server.of("POST", "conversations")).toHaveLength(1);
  });

  it("whose answer is lost after two clicks is one failure, and trying again pays for nothing more", async () => {
    show();
    await waitFor(() => expect(panel()).toContain("Ask about the whole"));
    const answer = Promise.withResolvers<Response>();
    server.next("conversations", () => answer.promise);
    act(() => explain(SUBJECT));
    await screen.findByText("Asking…");
    act(() => explain(SUBJECT));
    await act(async () => answer.reject(new TypeError("offline")));
    fireEvent.click(await screen.findByRole("button", { name: "Try again" }));
    await screen.findByText("Claude Code is answering…");
    const starts = server.of("POST", "conversations").map(({ body }) => body.start);
    expect(starts).toHaveLength(2);
    expect(new Set(starts).size).toBe(1);
    // No failure is left behind that would ask it anew.
    expect(queryClient.getMutationCache().findAll({ status: "error" })).toEqual([]);
  });

  it("is the last one asked for, whichever is answered first", async () => {
    show();
    await waitFor(() => expect(panel()).toContain("Ask about the whole"));
    const first = Promise.withResolvers<Response>();
    server.next("conversations", () => first.promise);
    act(() => explain(SUBJECT));
    act(() => explain({ places: [{ path: "src/widget.ts", right: { from: 7, to: 7 } }] }));
    // Neither waits for the other.
    await waitFor(() => expect(server.of("POST", "conversations")).toHaveLength(2));
    await screen.findByText("Claude Code is answering…");
    expect(panel()).toContain("src/widget.ts:7");
    await act(async () => first.resolve(Response.json({ conversation: "c0", turn: "t0" })));
    await waitFor(() => expect(queryClient.isMutating()).toBe(0));
    expect(panel()).toContain("src/widget.ts:7");
  });
});

describe("a start that failed", () => {
  const starts = (): unknown[] => server.of("POST", "conversations").map(({ body }) => body.start);

  it.each([
    ["snapshot", { error: "Changed.", code: "snapshot-changed", snapshotId: "snap-2" }],
    ["scope", { error: "Moved on.", code: "ai-view-changed" }],
  ])("is not sent again once the %s is another: the lines are picked anew", async (_, refused) => {
    const refresh = vi.spyOn(actions, "refresh").mockResolvedValue(undefined);
    show();
    await waitFor(() => expect(panel()).toContain("Ask about the whole"));
    server.next("conversations", () => Response.json(refused, { status: 409 }));
    act(() => explain(SUBJECT));
    expect((await screen.findByRole("alert")).textContent).toContain("select the lines again");
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
    fireEvent.click(button("Refresh"));
    expect(refresh).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(panel()).toContain("Ask about the whole"));
    expect(starts()).toHaveLength(1);
    refresh.mockRestore();
  });

  it.each(["Dismiss", "Back to questions"])("%s leads back to the questions", async (name) => {
    show();
    await waitFor(() => expect(panel()).toContain("Ask about the whole"));
    server.next("conversations", () => Response.json({ error: "Busy." }, { status: 429 }));
    act(() => explain(SUBJECT));
    await screen.findByText("Busy.");
    fireEvent.click(button(name));
    await waitFor(() => expect(panel()).toContain("Ask about the whole"));
  });

  it("is sent again as it was when no answer came, so that it is paid once", async () => {
    server.next("conversations", () => Promise.reject(new TypeError("offline")));
    server.next("conversations", () => Promise.reject(new TypeError("offline")));
    show();
    act(() => explain(SUBJECT));
    fireEvent.click(await screen.findByRole("button", { name: "Try again" }));
    await waitFor(() => expect(starts().length).toBeGreaterThan(1));
    expect(new Set(starts()).size).toBe(1);
  });

  it("is the same one also after it was refused, and says why it was", async () => {
    show();
    await waitFor(() => expect(panel()).toContain("Ask about the whole"));
    server.next("conversations", () =>
      Response.json({ error: "Too much runs already.", code: "ai-busy" }, { status: 429 }),
    );
    act(() => explain(SUBJECT));
    expect((await screen.findByRole("alert")).textContent).toBe("Too much runs already.");
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    await screen.findByText("Claude Code is answering…");
    expect(starts()).toHaveLength(2);
    expect(new Set(starts()).size).toBe(1);
  });
});

describe("going on with it", () => {
  const box = (): HTMLTextAreaElement =>
    screen.getByRole<HTMLTextAreaElement>("textbox", { name: "Ask a follow-up question" });

  const answered = async (): Promise<void> => {
    await asking();
    await send({ kind: "text", text: "One." }, { kind: "end", outcome: "done" });
    await screen.findByText("Claude Code");
  };

  it("Enter asks, Shift+Enter does not, and nothing can be asked while it answers", async () => {
    await answered();
    const scrolled = vi.spyOn(Element.prototype, "scrollIntoView").mockImplementation(() => {});
    fireEvent.change(box(), { target: { value: " Why? " } });
    fireEvent.keyDown(box(), { key: "Enter", shiftKey: true });
    expect(server.of("POST", "/turns")).toEqual([]);
    fireEvent.keyDown(box(), { key: "Enter" });
    await screen.findByText("Claude Code is answering…");
    expect(server.of("POST", "/turns")[0]?.body).toEqual({
      start: expect.any(String),
      text: "Why?",
    });
    expect(screen.getByText("Why?")).toBeTruthy();
    // Brought into view once; what streams in after it moves nothing.
    await send({ kind: "text", text: "Because.\n\nAnd" });
    expect(scrolled.mock.contexts).toHaveLength(1);
    expect(scrolled.mock.contexts[0]).toHaveProperty("textContent", expect.stringMatching(/^Why/));
    expect(box().value).toBe("");
    fireEvent.change(box(), { target: { value: "And?" } });
    fireEvent.keyDown(box(), { key: "Enter" });
    await send({ kind: "text", text: " more." }, { kind: "end", outcome: "done" });
    await screen.findByText("And more.");
    await waitFor(() => expect(button("Ask").disabled).toBe(false));
    expect(server.of("POST", "/turns")).toHaveLength(1);
    expect(scrolled.mock.contexts).toHaveLength(1);
    scrolled.mockRestore();
  });

  it("goes on once the answer is whole, whether or not the conversation can be read again", async () => {
    await asking();
    await waitFor(() => expect(server.of("GET", "conversations/c1")).toHaveLength(1));
    fireEvent.change(box(), { target: { value: "Why?" } });
    expect(button("Ask").disabled).toBe(true);
    server.next("conversations/c1", () => Response.json({ error: "Not now." }, { status: 400 }));
    await send({ kind: "text", text: "One." }, { kind: "end", outcome: "done" });
    await screen.findByText(/Not now\./);
    expect(button("Ask").disabled).toBe(false);
    fireEvent.click(button("Try again"));
    await waitFor(() => expect(screen.queryByText(/Not now\./)).toBeNull());
  });

  it("a question that failed stays, and is the same one until it is changed", async () => {
    await answered();
    const fail = () => Response.json({ error: "Busy." }, { status: 429 });
    server.next("conversations/c1/turns", fail);
    server.next("conversations/c1/turns", fail);
    fireEvent.change(box(), { target: { value: "Why?" } });
    for (const [text, count] of [
      ["Why?", 1],
      ["Why?", 2],
      ["Why not?", 3],
    ] as const) {
      fireEvent.change(box(), { target: { value: text } });
      await waitFor(() => expect(box().readOnly).toBe(false));
      fireEvent.keyDown(box(), { key: "Enter" });
      await waitFor(() => expect(server.of("POST", "/turns")).toHaveLength(count));
      if (count < 3) {
        expect((await screen.findByRole("alert")).textContent).toBe("Busy.");
        expect(box().value).toBe("Why?");
      }
    }
    const [first, second, third] = server.of("POST", "/turns").map(({ body }) => body.start);
    expect(second).toBe(first);
    expect(third).not.toBe(first);
  });

  it("an answer that reached a limit can go on, for as long as it is the last one", async () => {
    const TOO_LONG = "The answer took more than 100 steps, so it was stopped.";
    await asking();
    await send({ kind: "text", text: "So far." });
    expect(screen.queryByRole("button", { name: "Keep going" })).toBeNull();
    await send({ kind: "error", message: TOO_LONG }, { kind: "end", outcome: "limit" });
    await screen.findByText(TOO_LONG);
    await screen.findByText("It can go on without a limit on steps, time or tokens.");
    server.next("conversations/c1/turns", () =>
      Response.json({ error: "Too much runs already.", code: "ai-busy" }, { status: 429 }),
    );
    fireEvent.click(await screen.findByRole("button", { name: "Keep going" }));
    await screen.findByText("Too much runs already.");
    fireEvent.click(button("Keep going"));
    await screen.findByText("Claude Code is answering…");
    const [one, two] = server.of("POST", "/turns").map(({ body }) => body);
    expect(two).toEqual({ start: expect.any(String), goOn: "t1" });
    expect(two).toEqual(one);
    expect(screen.queryByRole("button", { name: "Keep going" })).toBeNull();
    // What it said stays, and nothing the reader did not write shows as theirs.
    expect(screen.getByText("So far.")).toBeTruthy();
    await send({ kind: "text", text: "The rest." }, { kind: "end", outcome: "done" });
    await screen.findByText("The rest.");
    expect(screen.queryByRole("button", { name: "Keep going" })).toBeNull();
  });

  it("a short explanation can be followed by more detail, once", async () => {
    await asking();
    await send({ kind: "text", text: "**Why:** it was slow." });
    expect(screen.queryByRole("button", { name: "More detail" })).toBeNull();
    await send({ kind: "end", outcome: "done" });
    server.next("conversations/c1/turns", () =>
      Response.json({ error: "Too much runs already.", code: "ai-busy" }, { status: 429 }),
    );
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "And th" } });
    fireEvent.click(await screen.findByRole("button", { name: "More detail" }));
    await screen.findByText("Too much runs already.");
    fireEvent.click(button("More detail"));
    await screen.findByText("Claude Code is answering…");
    const [one, two] = server.of("POST", "/turns").map(({ body }) => body);
    expect(two).toEqual({ start: expect.any(String), moreOn: "t1" });
    expect(two).toEqual(one);
    // What is being written in the box is another question.
    expect(screen.getByRole<HTMLTextAreaElement>("textbox").value).toBe("And th");
    await send({ kind: "text", text: "Its caller retries." }, { kind: "end", outcome: "done" });
    await screen.findByText("Its caller retries.");
    expect(screen.queryByRole("button", { name: "More detail" })).toBeNull();
  });

  it("more detail is offered when the server says so, and AI is on", async () => {
    const offered = async (canAskMore: boolean, isReady: boolean): Promise<boolean> => {
      cleanup();
      queryClient.clear();
      server.conversation = makeConversation({
        canAskMore,
        turns: [
          {
            id: "t1",
            question: null,
            subject: SUBJECT,
            answeredBy: BY_CLAUDE,
            state: "ended",
            records: [
              { seq: 1, kind: "text", text: "It adds." },
              { seq: 2, kind: "end", outcome: "done" },
            ],
            lastSeq: 2,
          },
        ],
      });
      showOpen("c1", isReady);
      await screen.findByText("It adds.");
      return screen.queryByRole("button", { name: "More detail" }) !== null;
    };
    expect(await offered(true, true)).toBe(true);
    expect(await offered(false, true)).toBe(false);
    expect(await offered(true, false)).toBe(false);
  });

  it("a click whose answer was lost is not repeated for a later explanation", async () => {
    await answered();
    server.next("conversations/c1/turns", () => Promise.reject(new TypeError("Lost.")));
    fireEvent.click(await screen.findByRole("button", { name: "More detail" }));
    await waitFor(() => expect(server.of("POST", "/turns")).toHaveLength(1));
    await screen.findByRole("alert");
    // The other lines were explained from another window.
    act(() => {
      const conversation = server.conversation!;
      conversation.turns = [...conversation.turns, { ...conversation.turns[0]!, id: "t2" }];
      void queryClient.invalidateQueries();
    });
    await waitFor(() => expect(screen.getAllByText("One.")).toHaveLength(2));
    fireEvent.click(button("More detail"));
    await waitFor(() => expect(server.of("POST", "/turns")).toHaveLength(2));
    const [one, two] = server.of("POST", "/turns").map(({ body }) => body);
    expect([one?.moreOn, two?.moreOn]).toEqual(["t1", "t2"]);
    expect(two?.start).not.toBe(one?.start);
  });

  it("an answer the reader stopped does not offer to go on", async () => {
    await asking();
    await send({ kind: "text", text: "One." }, { kind: "end", outcome: "stopped" });
    await screen.findByText(/^Stopped/);
    expect(screen.queryByRole("button", { name: "Keep going" })).toBeNull();
  });

  const limited = (over: Partial<AiConversation>): AiConversation =>
    makeConversation({
      last: "limit",
      turns: [
        {
          id: "t1",
          question: null,
          subject: null,
          answeredBy: BY_CLAUDE,
          state: "ended",
          records: [
            { seq: 1, kind: "error", message: "Too long." },
            { seq: 2, kind: "end", outcome: "limit" },
          ],
          lastSeq: 2,
        },
      ],
      ...over,
    });

  it("one that has its limits again says so where it can go on", async () => {
    server.conversation = limited({ canGoOn: true, goesOnUnlimited: false });
    showOpen();
    await screen.findByRole("button", { name: "Keep going" });
    screen.getByText("It goes on where it stopped, with the same limits.");
    expect(panel()).not.toContain("without a limit");
  });

  it("nor does one the server says cannot", async () => {
    server.conversation = limited({ canGoOn: false });
    showOpen();
    await screen.findByText("Too long.");
    expect(screen.queryByRole("button", { name: "Keep going" })).toBeNull();
  });

  it("says why it takes no more, in place of the box", async () => {
    server.conversation = makeConversation({
      over: "This was the last answer.",
      turns: [
        {
          id: "t1",
          question: null,
          subject: SUBJECT,
          answeredBy: BY_CLAUDE,
          state: "ended",
          records: [{ seq: 1, kind: "end", outcome: "done" }],
          lastSeq: 1,
        },
      ],
    });
    showOpen();
    await screen.findByText("This was the last answer.");
    expect(screen.queryByRole("textbox")).toBeNull();
    expect(screen.queryByRole("button", { name: "More detail" })).toBeNull();
  });

  it("says so once the change moved on, and leads to no line of another version", async () => {
    server.conversation = makeConversation({
      resolution: "older",
      turns: [
        {
          id: "t1",
          question: null,
          subject: SUBJECT,
          answeredBy: BY_CLAUDE,
          state: "ended",
          records: [{ seq: 1, kind: "end", outcome: "done" }],
          lastSeq: 1,
        },
      ],
    });
    showOpen();
    await screen.findByText(/earlier version of the change/);
    const place = screen.getByRole("button", { name: /widget/ });
    expect(place.getAttribute("aria-disabled")).toBe("true");
    const { path, focusLine } = useUi.getState();
    fireEvent.click(place);
    expect(useUi.getState()).toMatchObject({ path, focusLine });
    expect(box()).toBeTruthy();
  });

  it("lines the change removed are named as they were", async () => {
    show();
    await waitFor(() => expect(panel()).toContain("Ask about the whole"));
    act(() => explain({ places: [{ path: "src/widget.ts", left: { from: 8, to: 9 } }] }));
    await screen.findByRole("button", { name: "src/widget.ts:8-9 (before the change)" });
  });

  it("the lines asked about lead back to them", async () => {
    await answered();
    fireEvent.click(screen.getByRole("button", { name: "src/widget.ts:3-5" }));
    await waitFor(() => expect(useUi.getState().path).toBe("src/widget.ts"));
  });
});
