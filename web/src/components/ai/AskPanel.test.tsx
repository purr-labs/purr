import { act, cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import * as actions from "../../actions.ts";
import { askAbout } from "../../ask.ts";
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

const show = () =>
  renderWithData(<AskPanel pr={fixtureRef} />, {
    client: queryClient,
    session: makeSession({ snapshotId: "snap-1" }),
  });

const button = (name: string): HTMLButtonElement => screen.getByRole("button", { name });

const panel = (): string => document.querySelector("[data-ask-panel]")?.textContent ?? "";

const asking = async (): Promise<void> => {
  show();
  act(() => askAbout(SUBJECT));
  await screen.findByText("Claude Code is answering…");
  await waitFor(() => expect(server.of("GET", "/stream")).toHaveLength(1));
};

const send = async (...parts: Parameters<FakeAiServer["send"]>): Promise<void> => {
  await act(async () => server.send(...parts));
};

describe("before anything is asked", () => {
  it("a page purr did not open asks for nothing and says how to open one that may", () => {
    localStorage.clear();
    show();
    expect(panel()).toContain("open purr from the app, or at the link");
    expect(server.asked).toEqual([]);
  });

  it("says how to set AI up, and opens Settings there", async () => {
    server.provider = { provider: null };
    show();
    fireEvent.click(await screen.findByRole("button", { name: "Set up in Settings" }));
    expect(useUi.getState()).toMatchObject({ activeModal: "settings", settingsSection: "ai" });
  });

  it("says how to ask", async () => {
    show();
    await waitFor(() => expect(panel()).toContain("Select lines in the diff and press"));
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

  it("shows what is looked at, then finished paragraphs, then all of it with its tokens", async () => {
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
      { kind: "text", text: "It adds a widget.\n\nIt is at `src/wid" },
    );
    await screen.findByText("It adds a widget.");
    expect(panel()).toContain("Looked at 5 places");
    expect(panel()).toContain('Searched for "x" · failed');
    expect(screen.getByText("Listed the changed files")).toBeTruthy();
    expect(screen.getByText("Listed the changed files in src")).toBeTruthy();
    expect(screen.getByText("Read the diff of src/a.ts")).toBeTruthy();
    expect(panel()).not.toContain("It is at");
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
    act(() => askAbout(SUBJECT));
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
    show();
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
  const listed = (...ids: string[]): Response =>
    Response.json({ conversations: ids.map((id) => makeConversation({ id })) });

  it("is the one just asked for, also when the list was being read before it was", async () => {
    const list = Promise.withResolvers<Response>();
    server.next("conversations", () => list.promise);
    show();
    await waitFor(() => expect(server.of("GET", "conversations")).toHaveLength(1));
    act(() => askAbout(SUBJECT));
    await screen.findByText("Claude Code is answering…");
    await act(async () => list.resolve(listed()));
    // What was read before counts for nothing.
    await waitFor(() => expect(server.of("GET", "conversations")).toHaveLength(2));
    expect(panel()).toContain("Claude Code is answering…");
  });

  it("is the one just asked for, also when the list cannot be read again", async () => {
    show();
    await waitFor(() => expect(panel()).toContain("Select lines"));
    server.next("conversations", () => {
      // The next one is the list, asked for once this start is made.
      server.next("conversations", () => Response.json({ error: "No." }, { status: 400 }));
      server.conversation = makeConversation({ over: "The new one." });
      return Response.json({ conversation: "c1", turn: "t1" });
    });
    act(() => askAbout(SUBJECT));
    await screen.findByText("The new one.");
    expect(server.of("GET", "conversations")).toHaveLength(2);
  });

  it("is one asked for again, whatever was asked in between, while the list cannot be read", async () => {
    const [first, second] = ["c1", "c2"].map((id) => makeConversation({ id, over: `I am ${id}.` }));
    server.conversation = first!;
    server.next("conversations", () => listed("c1", "c2"));
    server.next("conversations/c2", () => Response.json(second));
    show();
    await screen.findByText("I am c2.");
    server.next("conversations", () => {
      server.next("conversations", () => Response.json({ error: "No." }, { status: 400 }));
      return Response.json({ conversation: "c1", turn: "t1" });
    });
    act(() => askAbout(SUBJECT));
    await screen.findByText("I am c1.");
    await waitFor(() => expect(server.of("GET", "conversations")).toHaveLength(2));
    expect(panel()).toContain("I am c1.");
  });

  it("a second click sends the same start, so that it is paid once however fast it is answered", async () => {
    show();
    await waitFor(() => expect(panel()).toContain("Select lines"));
    const first = Promise.withResolvers<Response>();
    server.next("conversations", () => first.promise);
    act(() => askAbout(SUBJECT));
    act(() => askAbout(SUBJECT));
    act(() => askAbout({ places: [{ path: "src/widget.ts", right: { from: 7, to: 7 } }] }));
    await act(async () => first.resolve(Response.json({ conversation: "c1", turn: "t1" })));
    await waitFor(() => expect(server.of("POST", "conversations")).toHaveLength(3));
    const [one, again, other] = server.of("POST", "conversations").map(({ body }) => body.start);
    expect(again).toBe(one);
    expect(other).not.toBe(one);
    // Once it was answered, asking again is meant.
    await waitFor(() => expect(queryClient.isMutating()).toBe(0));
    act(() => askAbout(SUBJECT));
    await waitFor(() => expect(server.of("POST", "conversations")).toHaveLength(4));
    expect(server.of("POST", "conversations")[3]?.body.start).not.toBe(one);
  });

  it("is the last one asked for: each is sent once the one before it was answered", async () => {
    show();
    await waitFor(() => expect(panel()).toContain("Select lines"));
    const first = Promise.withResolvers<Response>();
    server.next("conversations", () => first.promise);
    act(() => askAbout(SUBJECT));
    act(() => askAbout({ places: [{ path: "src/widget.ts", right: { from: 7, to: 7 } }] }));
    await waitFor(() => expect(panel()).toContain("src/widget.ts:7"));
    expect(server.of("POST", "conversations")).toHaveLength(1);
    await act(async () => first.resolve(Response.json({ conversation: "c0", turn: "t0" })));
    await waitFor(() => expect(server.of("POST", "conversations")).toHaveLength(2));
    await screen.findByText("Claude Code is answering…");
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
    server.conversation = makeConversation({ over: "The one before." });
    show();
    await screen.findByText("The one before.");
    server.next("conversations", () => Response.json(refused, { status: 409 }));
    act(() => askAbout(SUBJECT));
    expect((await screen.findByRole("alert")).textContent).toContain("select the lines again");
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
    fireEvent.click(button("Refresh"));
    expect(refresh).toHaveBeenCalledTimes(1);
    await screen.findByText("The one before.");
    expect(starts()).toHaveLength(1);
    refresh.mockRestore();
  });

  it("can be dismissed, which leads back to the conversation before it", async () => {
    server.conversation = makeConversation({ over: "The one before." });
    show();
    await screen.findByText("The one before.");
    server.next("conversations", () => Response.json({ error: "Busy." }, { status: 429 }));
    act(() => askAbout(SUBJECT));
    await screen.findByText("Busy.");
    fireEvent.click(button("Dismiss"));
    await screen.findByText("The one before.");
  });

  it("is sent again as it was when no answer came, so that it is paid once", async () => {
    server.next("conversations", () => Promise.reject(new TypeError("offline")));
    server.next("conversations", () => Promise.reject(new TypeError("offline")));
    show();
    act(() => askAbout(SUBJECT));
    fireEvent.click(await screen.findByRole("button", { name: "Try again" }));
    await waitFor(() => expect(starts().length).toBeGreaterThan(1));
    expect(new Set(starts()).size).toBe(1);
  });

  it("is the same one also after it was refused, and says why it was", async () => {
    show();
    await waitFor(() => expect(panel()).toContain("Select lines"));
    server.next("conversations", () =>
      Response.json({ error: "Too much runs already.", code: "ai-busy" }, { status: 429 }),
    );
    act(() => askAbout(SUBJECT));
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

  it("says why it takes no more, in place of the box", async () => {
    server.conversation = makeConversation({ over: "This was the last answer." });
    show();
    await screen.findByText("This was the last answer.");
    expect(screen.queryByRole("textbox")).toBeNull();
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
    show();
    await screen.findByText(/earlier version of the change/);
    expect(screen.getByRole<HTMLButtonElement>("button", { name: /widget/ }).disabled).toBe(true);
    expect(box()).toBeTruthy();
  });

  it("lines the change removed are named as they were", async () => {
    show();
    await waitFor(() => expect(panel()).toContain("Select lines"));
    act(() => askAbout({ places: [{ path: "src/widget.ts", left: { from: 8, to: 9 } }] }));
    await screen.findByRole("button", { name: "src/widget.ts:8-9 (before the change)" });
  });

  it("the lines asked about lead back to them", async () => {
    await answered();
    fireEvent.click(screen.getByRole("button", { name: "src/widget.ts:3-5" }));
    await waitFor(() => expect(useUi.getState().path).toBe("src/widget.ts"));
  });
});
