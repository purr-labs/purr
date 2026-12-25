import { act, fireEvent, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { explainLines } from "../../explain.ts";
import { queryClient } from "../../queryClient.ts";
import { useUi } from "../../store.ts";
import {
  fakeAiServer,
  makeConversation,
  openedByPurr,
  type FakeAiServer,
} from "../../test/aiFixtures.ts";
import { fixtureRef, makeSession, renderWithData, resetUi } from "../../test/fixtures.tsx";
import { ExplainPanel } from "./ExplainPanel.tsx";

const SUBJECT = { path: "src/widget.ts", side: "RIGHT", from: 3, to: 5 } as const;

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
  renderWithData(<ExplainPanel pr={fixtureRef} />, {
    client: queryClient,
    session: makeSession({ snapshotId: "snap-1" }),
  });

const button = (name: string): HTMLButtonElement => screen.getByRole("button", { name });

const panel = (): string => document.querySelector("[data-explain-panel]")?.textContent ?? "";

const asking = async (): Promise<void> => {
  show();
  act(() => explainLines(SUBJECT));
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
      feature: "explain",
      subject: SUBJECT,
      resolution: "head-identity",
    });
    expect(panel()).toContain("src/widget.ts:3-5");
  });

  it("shows what is looked at, then finished paragraphs, then all of it with its tokens", async () => {
    await asking();
    const read = { kind: "activity", tool: "read_file", label: "src/a.ts" } as const;
    await send({ ...read, id: "1", state: "running" });
    await screen.findByText("Read src/a.ts…");
    await send(
      { ...read, id: "1", state: "done" },
      { kind: "activity", id: "2", tool: "grep", label: '"x"', state: "failed" },
      { kind: "text", text: "It adds a widget.\n\nIt is at `src/wid" },
    );
    await screen.findByText("It adds a widget.");
    expect(panel()).toContain("Looked at 2 places");
    expect(panel()).toContain('Searched for "x" · failed');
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

  it("is there again on a page opened while it is written", async () => {
    server.conversation = makeConversation({
      turns: [
        {
          id: "t1",
          question: null,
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

describe("a start that failed", () => {
  const starts = (): unknown[] => server.of("POST", "conversations").map(({ body }) => body.start);

  it("is sent again as it was when no answer came, so that it is paid once", async () => {
    server.next("conversations", () => Promise.reject(new TypeError("offline")));
    server.next("conversations", () => Promise.reject(new TypeError("offline")));
    show();
    act(() => explainLines(SUBJECT));
    fireEvent.click(await screen.findByRole("button", { name: "Try again" }));
    await waitFor(() => expect(starts().length).toBeGreaterThan(1));
    expect(new Set(starts()).size).toBe(1);
  });

  it("is asked anew when it was refused, and says why it was", async () => {
    show();
    await waitFor(() => expect(panel()).toContain("Select lines"));
    server.next("conversations", () =>
      Response.json({ error: "Too much runs already.", code: "ai-busy" }, { status: 429 }),
    );
    act(() => explainLines(SUBJECT));
    expect((await screen.findByRole("alert")).textContent).toBe("Too much runs already.");
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    await screen.findByText("Claude Code is answering…");
    expect(new Set(starts()).size).toBe(2);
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
    server.conversation = makeConversation({ resolution: "older" });
    show();
    await screen.findByText(/earlier version of the change/);
    expect(screen.getByRole<HTMLButtonElement>("button", { name: /widget/ }).disabled).toBe(true);
    expect(box()).toBeTruthy();
  });

  it("the lines asked about lead back to them", async () => {
    await answered();
    fireEvent.click(screen.getByRole("button", { name: "src/widget.ts:3-5" }));
    await waitFor(() => expect(useUi.getState().path).toBe("src/widget.ts"));
  });
});
