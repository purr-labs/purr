import { act, cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AiAskedPlace, AiFollowed } from "@purr/api-types";

import { addToQuestion, openQuestion } from "../../ask.ts";
import { flushUiState, restoreUiStateTransport, setUiStateTransport } from "../../lib/uiState.ts";
import { actingKey, installPrScope } from "../../queries/acting.ts";
import { AiReadyContext } from "../../queries/ai.ts";
import { queryClient } from "../../queryClient.ts";
import { closeTab, useUi } from "../../store.ts";
import {
  fakeAiServer,
  makeConversation,
  openedByPurr,
  type FakeAiServer,
} from "../../test/aiFixtures.ts";
import { fixtureRef, makeSession, renderWithData, resetUi } from "../../test/fixtures.tsx";
import { AskPanel } from "./AskPanel.tsx";

const REVS = { left: "a".repeat(40), right: "b".repeat(40) };
const RETRY: AiAskedPlace = { path: "src/retry.ts", right: { from: 40, to: 52 }, revs: REVS };
const REMOVED: AiAskedPlace = { path: "src/old/queue.ts", left: { from: 8, to: 8 }, revs: REVS };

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

const show = async (over: Parameters<typeof makeSession>[0] = {}): Promise<void> => {
  renderWithData(
    <AiReadyContext value={true}>
      <AskPanel pr={fixtureRef} />
    </AiReadyContext>,
    { client: queryClient, session: makeSession({ snapshotId: "snap-1", ...over }) },
  );
  await screen.findByRole("textbox");
};

const NEW = "Ask AI a question";
const FOLLOW_UP = "Ask a follow-up question";

const box = (name = NEW): HTMLTextAreaElement =>
  screen.getByRole<HTMLTextAreaElement>("textbox", { name });
const button = (name: string | RegExp): HTMLButtonElement => screen.getByRole("button", { name });
const type = (text: string, name = NEW): void => {
  fireEvent.change(box(name), { target: { value: text } });
};
const starts = () => server.of("POST", "conversations").map(({ body }) => body);
const chips = (): string[] =>
  screen
    .queryAllByRole("listitem")
    .filter((one) => one.closest("[data-ask-list]") === null)
    .map((one) => one.textContent.trim());
const add = (place: AiAskedPlace, text = "", scope = "head"): string => {
  let answer = "";
  act(() => {
    answer = addToQuestion(place, scope, text);
  });
  return answer;
};

describe("a new question", () => {
  it("with nothing added it asks about the whole pull request", async () => {
    await show();
    expect(box().placeholder).toBe("Ask about this pull request…");
    expect(button("Ask").disabled).toBe(true);
    type("  ");
    expect(button("Ask").disabled).toBe(true);
    type(" What is risky here? ");
    fireEvent.click(button("Ask"));
    await screen.findByText("Claude Code is answering…");
    expect(starts()).toEqual([
      {
        start: expect.any(String),
        feature: "ask",
        subject: { places: [] },
        question: "What is risky here?",
        resolution: "head-identity",
      },
    ]);
    expect(screen.getByText("Whole pull request")).toBeTruthy();
    act(() => openQuestion(null));
    expect(box().value).toBe("");
  });

  it("places show as chips that lead to their lines and can be taken out", async () => {
    await show();
    expect(add(RETRY, "Is this safe?")).toBe("added");
    expect(add(REMOVED, "And this?")).toBe("added");
    expect(chips()).toEqual(["src/retry.ts:40-52", "src/old/queue.ts:8 (before the change)"]);
    expect(box().placeholder).toBe("Ask about these lines…");
    expect(box().value).toBe("Is this safe?\nAnd this?");
    // A long name is cut in its folder: the file and its lines are a part of their own.
    const name = button("src/old/queue.ts:8 (before the change)");
    expect([...name.children].map((part) => part.textContent)).toEqual([
      "src/old/",
      "queue.ts:8 (before the change)",
    ]);
    fireEvent.click(button("Remove src/retry.ts:40-52"));
    expect(chips()).toEqual(["src/old/queue.ts:8 (before the change)"]);
    await waitFor(() => expect(server.of("POST", "places")).toHaveLength(2));
    fireEvent.click(button("Ask"));
    await waitFor(() => expect(starts()).toHaveLength(1));
    expect(starts()[0]).toMatchObject({
      subject: { places: [REMOVED] },
      question: "Is this safe?\nAnd this?",
    });
  });

  it("a chip leads to its lines", async () => {
    await show();
    add({ path: "src/widget.ts", right: { from: 3, to: 5 }, revs: REVS });
    fireEvent.click(button("src/widget.ts:3-5"));
    await waitFor(() => expect(useUi.getState().path).toBe("src/widget.ts"));
  });

  it("lines alone are asked about without words", async () => {
    await show();
    add(RETRY);
    fireEvent.click(button("Ask"));
    await waitFor(() => expect(starts()).toHaveLength(1));
    expect(starts()[0]).toMatchObject({ subject: { places: [RETRY] } });
    expect(starts()[0]).not.toHaveProperty("question");
  });

  it("⏎ asks, ⇧⏎ makes a line, an IME's ⏎ does neither", async () => {
    await show();
    type("Why?");
    expect(fireEvent.keyDown(box(), { key: "Enter", shiftKey: true })).toBe(true);
    expect(fireEvent.keyDown(box(), { key: "Enter", isComposing: true })).toBe(true);
    expect(starts()).toEqual([]);
    expect(fireEvent.keyDown(box(), { key: "Enter" })).toBe(false);
    await waitFor(() => expect(starts()).toHaveLength(1));
  });
});

describe("after a push", () => {
  const found = (followed: AiFollowed): Response =>
    Response.json({
      view: { snapshotId: "snap-1", resolution: "r", scope: null },
      places: [followed],
    });

  it.each([
    ["changed", "changed"],
    ["unknown", "earlier version"],
  ] as const)(
    "lines that are %s are marked, and in the way until taken out",
    async (lost, said) => {
      server.next("places", () => found({ lost }));
      await show();
      add(RETRY, "Why?");
      await waitFor(() => expect(chips()).toEqual([`src/retry.ts:40-52${said}`]));
      expect(button("Ask").disabled).toBe(true);
      expect(button("src/retry.ts:40-52").getAttribute("aria-disabled")).toBe("true");
      fireEvent.keyDown(box(), { key: "Enter" });
      expect(starts()).toEqual([]);
      fireEvent.click(button("Remove src/retry.ts:40-52"));
      expect(button("Ask").disabled).toBe(false);
    },
  );

  it("lines that moved are named where they are now, and asked about as they were picked", async () => {
    const moved = { ...RETRY, right: { from: 43, to: 55 } };
    server.next("places", () => found({ place: moved }));
    await show();
    add(RETRY, "Why?");
    await waitFor(() => expect(chips()).toEqual(["src/retry.ts:43-55"]));
    fireEvent.click(button("Ask"));
    await waitFor(() => expect(starts()).toHaveLength(1));
    expect(starts()[0]).toMatchObject({ subject: { places: [RETRY] } });
  });
});

describe("a question that was not answered", () => {
  it.each([
    [
      "4 answers are in progress. Stop one or wait.",
      () =>
        Response.json(
          { error: "4 answers are in progress. Stop one or wait.", code: "ai-busy" },
          { status: 429 },
        ),
    ],
    [
      "The code changed since these lines were selected. Select them again.",
      () =>
        Response.json(
          {
            error: "The code changed since these lines were selected. Select them again.",
            code: "ai-lines-moved",
          },
          { status: 409 },
        ),
    ],
    ["The connection to purr was lost.", () => Promise.reject(new TypeError("offline"))],
  ])("says %j, and keeps its text, lines and start id", async (said, fail) => {
    await show();
    add(RETRY, "Why?");
    server.next("conversations", fail);
    fireEvent.click(button("Ask"));
    expect((await screen.findByRole("alert")).textContent).toBe(said);
    expect(box().value).toBe("Why?");
    expect(chips()).toEqual(["src/retry.ts:40-52"]);
    fireEvent.click(button("Ask"));
    await screen.findByText("Claude Code is answering…");
    expect(starts()).toHaveLength(2);
    expect(starts()[1]).toEqual(starts()[0]);
  });

  it("offers to refresh when the pull request moved on", async () => {
    await show();
    server.next("conversations", () =>
      Response.json({ error: "Moved on.", code: "ai-view-changed" }, { status: 409 }),
    );
    type("Why?");
    fireEvent.click(button("Ask"));
    expect((await screen.findByRole("alert")).textContent).toContain("refreshed meanwhile");
    expect(button("Refresh")).toBeTruthy();
    // Of another question that says nothing.
    type("Why not?");
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.queryByRole("button", { name: "Refresh" })).toBeNull();
  });
});

describe("an answer to what was sent clears only what was sent", () => {
  /** Sends "Why?" about lines, and answers once `meanwhile` is over. */
  const during = async (meanwhile: () => void): Promise<void> => {
    await show();
    add(RETRY, "Why?");
    const answer = Promise.withResolvers<Response>();
    server.next("conversations", () => answer.promise);
    fireEvent.click(button("Ask"));
    await screen.findByRole("button", { name: "Asking…" });
    act(meanwhile);
    server.conversation = makeConversation({ over: "Answered." });
    await act(async () => answer.resolve(Response.json({ conversation: "c1", turn: "t1" })));
    await screen.findByText("Answered.");
    act(() => openQuestion(null));
  };

  it("all of it when nothing was changed", async () => {
    await during(() => {});
    expect(box().value).toBe("");
    expect(chips()).toEqual([]);
  });

  it("none of it when the text was", async () => {
    await during(() => type("Why? And how?"));
    expect(box().value).toBe("Why? And how?");
    expect(chips()).toEqual(["src/retry.ts:40-52"]);
  });

  it("none of it when lines were taken out", async () => {
    await during(() => fireEvent.click(button("Remove src/retry.ts:40-52")));
    expect(box().value).toBe("Why?");
  });

  it("that of its own tab when another one is shown by then", async () => {
    const other = { ...fixtureRef, number: 99, locator: `${fixtureRef.locator}9` };
    await show();
    type("Why?");
    const answer = Promise.withResolvers<Response>();
    server.next("conversations", () => answer.promise);
    fireEvent.click(button("Ask"));
    server.conversation = makeConversation();
    act(() => useUi.setState({ pr: other, tabs: [fixtureRef, other] }));
    await act(async () => answer.resolve(Response.json({ conversation: "c1", turn: "t1" })));
    await waitFor(() =>
      expect(useUi.getState().asks[fixtureRef.locator]?.[""]).toEqual({
        open: "c1",
        awaited: null,
        drafts: {},
      }),
    );
    expect(useUi.getState().asks[other.locator]).toBeUndefined();
  });
});

describe("where lines are added", () => {
  const older = "Added to a new question: the open one is about an earlier version.";
  const over = "Added to a new question: the open one takes no more.";
  const turns = [
    {
      id: "t1",
      question: "Why?",
      subject: null,
      answeredBy: makeConversation().answeredBy,
      state: "ended" as const,
      records: [{ seq: 1, kind: "end" as const, outcome: "done" as const }],
      lastSeq: 1,
    },
  ];

  it("to the open question, whose follow-up brings them", async () => {
    server.conversation = makeConversation({ turns });
    openQuestion("c1");
    await show();
    add(RETRY, "And here?");
    expect(useUi.getState().inspector).toEqual({ open: true, tab: "ask" });
    expect(box(FOLLOW_UP).value).toBe("And here?");
    fireEvent.click(button("Ask"));
    await waitFor(() => expect(server.of("POST", "/turns")).toHaveLength(1));
    expect(server.of("POST", "/turns")[0]?.body).toEqual({
      start: expect.any(String),
      text: "And here?",
      subject: { places: [RETRY] },
    });
    await waitFor(() => expect(box(FOLLOW_UP).value).toBe(""));
  });

  it("without words the follow-up asks what they do", async () => {
    server.conversation = makeConversation({ turns });
    openQuestion("c1");
    await show();
    add(RETRY);
    fireEvent.click(button("Ask"));
    await waitFor(() => expect(server.of("POST", "/turns")).toHaveLength(1));
    expect(server.of("POST", "/turns")[0]?.body.text).toBe("Explain these lines.");
  });

  it.each([
    ["is about an earlier version", { resolution: "older" }, older],
    ["takes no more", { over: "No more." }, over],
  ])("to a new one when the open one %s, and it says so", async (_, conversation, said) => {
    server.conversation = makeConversation({ turns, ...conversation });
    openQuestion("c1");
    renderWithData(
      <AiReadyContext value={true}>
        <AskPanel pr={fixtureRef} />
      </AiReadyContext>,
      { client: queryClient, session: makeSession({ snapshotId: "snap-1" }) },
    );
    await screen.findByText("Why?");
    add(RETRY);
    await screen.findByLabelText("Ask AI a question");
    expect(box().value).toBe("");
    expect(chips()).toEqual(["src/retry.ts:40-52"]);
    expect(screen.getByRole("status").textContent).toBe(said);
    fireEvent.click(button("Remove src/retry.ts:40-52"));
    expect(screen.queryByRole("status")).toBeNull();
  });

  it("nowhere once there are 20", async () => {
    await show();
    for (let line = 1; line <= 20; line += 1) add({ ...RETRY, right: { from: line, to: line } });
    expect(chips()).toHaveLength(20);
    expect(add(RETRY, "Lost?")).toBe("full");
    expect(chips()).toHaveLength(20);
    expect(box().value).toBe("");
  });
});

it("what was typed in one question is there after looking at another, and is told to nobody", async () => {
  const saved: string[] = [];
  setUiStateTransport(async (_, patch) => {
    saved.push(patch);
    return Response.json({});
  });
  const answered = {
    id: "t1",
    question: "First?",
    subject: null,
    answeredBy: makeConversation().answeredBy,
    state: "ended" as const,
    records: [{ seq: 1, kind: "end" as const, outcome: "done" as const }],
    lastSeq: 1,
  };
  server.conversations = ["c1", "c2"].map((id) => makeConversation({ id, turns: [answered] }));
  await show();
  add(RETRY, "SECRET new");
  act(() => openQuestion("c1"));
  await screen.findByRole("textbox", { name: FOLLOW_UP });
  expect(box(FOLLOW_UP).value).toBe("");
  type("SECRET one", FOLLOW_UP);
  act(() => openQuestion("c2"));
  await waitFor(() => expect(box(FOLLOW_UP).value).toBe(""));
  act(() => openQuestion("c1"));
  await waitFor(() => expect(box(FOLLOW_UP).value).toBe("SECRET one"));
  cleanup();
  await show();
  expect(box(FOLLOW_UP).value).toBe("SECRET one");
  fireEvent.click(button("Back to questions"));
  expect((await screen.findByRole<HTMLTextAreaElement>("textbox", { name: NEW })).value).toBe(
    "SECRET new",
  );
  await flushUiState();
  restoreUiStateTransport();
  // That the tab was shown is saved.
  expect(saved).not.toEqual([]);
  expect(JSON.stringify([saved, server.asked])).not.toContain("SECRET");
  // Nor is it there once the tab is closed.
  act(() => closeTab(fixtureRef));
  expect(useUi.getState().asks).toEqual({});
});

it("another account does not see what was being written, nor which question was open", async () => {
  const uninstall = installPrScope();
  const readAs = (identityKey: string): void => {
    const answer = {
      identityKey,
      login: identityKey,
      revision: "one",
      incarnation: "i",
      notice: null,
      choices: [],
      scopes: {
        repo: { key: "octo/purr", label: "octo/purr" },
        owner: { key: "octo", label: "octo" },
      },
    };
    queryClient.setQueryData(actingKey(fixtureRef), answer);
  };
  try {
    readAs("anna");
    server.conversation = makeConversation({ over: "Asked by anna." });
    await show();
    type("Written by anna");
    act(() => openQuestion("c1"));
    await screen.findByText("Asked by anna.");
    act(() => readAs("ben"));
    await waitFor(() => expect(box().value).toBe(""));
    expect(screen.queryByText("Asked by anna.")).toBeNull();
    type("Written by ben");
    act(() => readAs("anna"));
    await screen.findByText("Asked by anna.");
    act(() => openQuestion(null));
    await waitFor(() => expect(box().value).toBe("Written by anna"));
  } finally {
    uninstall();
  }
});
