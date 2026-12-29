import { QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, renderHook, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AiAskedPlace, AiFollowed } from "@purr/api-types";

import {
  addToQuestion,
  askAbout,
  editDraft,
  openQuestion,
  useAskDraft,
  useOpenQuestion,
} from "../../ask.ts";
import { EMPTY_DRAFT, NEW_QUESTION } from "../../lib/askDrafts.ts";
import { flushUiState, restoreUiStateTransport, setUiStateTransport } from "../../lib/uiState.ts";
import { actingKey, adoptActing, installPrScope } from "../../queries/acting.ts";
import { AiReadyContext, rereadAiPlaces } from "../../queries/ai.ts";
import { queryClient } from "../../queryClient.ts";
import { closeTab, useUi } from "../../store.ts";
import {
  fakeAiServer,
  makeConversation,
  openedByPurr,
  type FakeAiServer,
} from "../../test/aiFixtures.ts";
import {
  fixtureRef,
  makeSession,
  renderWithData,
  resetUi,
  seedSession,
} from "../../test/fixtures.tsx";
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
    {
      client: queryClient,
      session: makeSession({ snapshotId: "snap-1", base: REVS.left, head: REVS.right, ...over }),
    },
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
    const chip = button("src/widget.ts:3-5");
    await waitFor(() => expect(chip.getAttribute("aria-disabled")).toBeNull());
    fireEvent.click(chip);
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

describe("lines whose place is not known", () => {
  it("lead nowhere until it is, but can be asked about", async () => {
    const answer = Promise.withResolvers<Response>();
    server.next("places", () => answer.promise);
    await show();
    add(RETRY, "Why?");
    await waitFor(() => expect(server.of("POST", "places")).toHaveLength(1));
    const chip = button("src/retry.ts:40-52");
    expect(chip.getAttribute("aria-disabled")).toBe("true");
    fireEvent.click(chip);
    expect(useUi.getState().path).not.toBe("src/retry.ts");
    expect(button("Ask").disabled).toBe(false);
    await act(async () =>
      answer.resolve(Response.json({ view: server.view, places: [{ place: RETRY }] })),
    );
    await waitFor(() => expect(chip.getAttribute("aria-disabled")).toBeNull());
  });

  it("say so when that failed, and are looked for again", async () => {
    server.next("places", () => Response.json({ error: "Git said no." }, { status: 400 }));
    await show();
    add(RETRY, "Why?");
    expect((await screen.findByRole("alert")).textContent).toBe(
      "Couldn’t look up where these lines are now. Git said no.",
    );
    expect(button("src/retry.ts:40-52").getAttribute("aria-disabled")).toBe("true");
    fireEvent.click(button("Try again"));
    await waitFor(() => expect(screen.queryByRole("alert")).toBeNull());
    expect(button("src/retry.ts:40-52").getAttribute("aria-disabled")).toBeNull();
    expect(server.of("POST", "places")).toHaveLength(2);
  });

  it("lead into the whole change once their commit left it", async () => {
    await show();
    add({ ...RETRY, path: "src/widget.ts" }, "Why?", "d".repeat(40));
    await waitFor(() => expect(server.of("POST", "places")).toHaveLength(1));
    expect(server.of("POST", "places")[0]?.body).toMatchObject({
      scope: "d".repeat(40),
      orWhole: true,
    });
    const chip = button("src/widget.ts:40-52");
    await waitFor(() => expect(chip.getAttribute("aria-disabled")).toBeNull());
    fireEvent.click(chip);
    await waitFor(() => expect(useUi.getState().path).toBe("src/widget.ts"));
    expect(useUi.getState().scope).toBe("head");
  });
});

describe("a question about a range that is not loaded", () => {
  const RANGE = `since:${"e".repeat(40)}`;

  it("is asked about it as the server has it", async () => {
    server.view = { snapshotId: "snap-1", resolution: "of-the-range", scope: RANGE };
    await show();
    add(RETRY, "Why?", RANGE);
    fireEvent.click(button("Ask"));
    await waitFor(() => expect(starts()).toHaveLength(1));
    expect(starts()[0]).toMatchObject({ resolution: "of-the-range", scope: RANGE });
  });

  it("is about the whole change once its commits left that", async () => {
    await show();
    add(RETRY, "Why?", RANGE);
    fireEvent.click(button("Ask"));
    await waitFor(() => expect(starts()).toHaveLength(1));
    expect(starts()[0]).toMatchObject({ resolution: "head-identity" });
    expect(starts()[0]).not.toHaveProperty("scope");
  });

  it("leaves what was opened while the server was asked for it", async () => {
    server.conversation = makeConversation({ over: "I am c1." });
    await show();
    const view = Promise.withResolvers<Response>();
    server.next("places", () => view.promise);
    let asked: Promise<unknown> = Promise.resolve();
    act(() => void (asked = askAbout({ places: [] }, "Why?", RANGE)));
    act(() => openQuestion("c1"));
    await screen.findByText("I am c1.");
    server.next("conversations", () => Response.json({ conversation: "c2", turn: "t1" }));
    await act(async () => {
      view.resolve(Response.json({ view: server.view, places: [] }));
      await asked;
    });
    expect(starts()).toHaveLength(1);
    expect(useUi.getState().asks[fixtureRef.locator]?.[""]?.open).toBe("c1");
  });

  it("says why when the server could not tell, and stays in the box", async () => {
    await show();
    add(RETRY, "Why?", RANGE);
    await waitFor(() => expect(button("src/retry.ts:40-52").ariaDisabled).not.toBe("true"));
    server.next("places", () => Response.json({ error: "Git said no." }, { status: 400 }));
    fireEvent.click(button("Ask"));
    await waitFor(() => expect(useUi.getState().toast).toMatchObject({ message: "Git said no." }));
    expect(starts()).toEqual([]);
    expect(box().value).toBe("Why?");
  });
});

it("typing is only the box's: what else reads the questions does not hear of it", () => {
  let read = 0;
  const other = { ...EMPTY_DRAFT, text: "Mine" };
  editDraft("c2", () => other);
  const { result } = renderHook(
    () => {
      read += 1;
      return [useOpenQuestion(fixtureRef), useAskDraft(fixtureRef, "c2")];
    },
    {
      wrapper: ({ children }) => (
        <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
      ),
    },
  );
  act(() => editDraft(NEW_QUESTION, (draft) => ({ ...draft, text: "Why?" })));
  expect(read).toBe(1);
  expect(result.current).toEqual([null, other]);
  act(() => openQuestion("c1"));
  expect(result.current).toEqual(["c1", other]);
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

  it("where lines are is not known any more once looking again failed", async () => {
    await show();
    add(RETRY, "Why?");
    await waitFor(() => expect(button("src/retry.ts:40-52").ariaDisabled).not.toBe("true"));
    server.next("places", () => Response.json({ error: "Git said no." }, { status: 400 }));
    await act(async () => rereadAiPlaces(fixtureRef));
    await screen.findByText(/^Couldn’t look up where these lines are now\. Git said no\./);
    expect(button("src/retry.ts:40-52").getAttribute("aria-disabled")).toBe("true");
    fireEvent.click(button("Try again"));
    await waitFor(() => expect(screen.queryByText(/^Couldn’t look up/)).toBeNull());
  });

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
        sent: {},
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

  it("to a new one when they are of another version than the open one, and it says so", async () => {
    server.conversation = makeConversation({ turns });
    openQuestion("c1");
    await show();
    await screen.findByRole("textbox", { name: FOLLOW_UP });
    // The rows on screen are of before the last push.
    add({ ...RETRY, revs: { ...REVS, right: "c".repeat(40) } });
    await screen.findByRole("textbox", { name: NEW });
    expect(screen.getByRole("status").textContent).toBe(
      "Added to a new question: these lines are of another version than the open one.",
    );
    // Of the side they are not on, the version does not matter.
    act(() => openQuestion("c1"));
    await screen.findByRole("textbox", { name: FOLLOW_UP });
    add({ ...RETRY, revs: { ...REVS, left: "c".repeat(40) } });
    expect(useUi.getState().asks[fixtureRef.locator]?.[""]?.open).toBe("c1");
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

/** Has the pull request read as `identityKey`, as when the reader switches its account. */
const readAs = (identityKey: string): void => {
  const answer = adoptActing(fixtureRef, {
    identityKey,
    login: identityKey,
    revision: identityKey,
    notice: null,
    choices: [],
    scopes: {
      repo: { key: "octo/purr", label: "octo/purr" },
      owner: { key: "octo", label: "octo" },
    },
  });
  queryClient.setQueryData(actingKey(fixtureRef), answer);
};

describe("a question whose answer was lost, asked again after the account was another one for a while", () => {
  const uninstalls: (() => void)[] = [];
  beforeEach(() => void uninstalls.push(installPrScope()));
  afterEach(() => uninstalls.pop()?.());

  const lose = async (path: string, name: string): Promise<void> => {
    // purr took it, and its first answer is long over by the time it is asked again.
    server.next(path, () => Promise.reject(new TypeError("offline")));
    fireEvent.click(button("Ask"));
    await screen.findByRole("alert");
    act(() => readAs("ben"));
    await waitFor(() => expect(box().value).toBe(""));
    act(() => readAs("anna"));
    await waitFor(() => expect(box(name).value).toBe("Why?"));
    // Of what the page knew of the first request nothing is left.
    expect(queryClient.getMutationCache().getAll()).toEqual([]);
  };

  it("is sent as the same start, so that it is paid once", async () => {
    act(() => readAs("anna"));
    await show();
    add(RETRY, "Why?");
    await lose("conversations", NEW);
    // Nor is it another one after a refresh that shows the same.
    act(() => seedSession(queryClient, fixtureRef, makeSession({ snapshotId: "snap-2" })));
    fireEvent.click(button("Ask"));
    await waitFor(() => expect(starts()).toHaveLength(2));
    expect(server.of("POST", "conversations").map(({ path }) => path)).toEqual([
      "conversations?snapshot=snap-1",
      "conversations?snapshot=snap-2",
    ]);
    expect(starts()[1]?.start).toBe(starts()[0]?.start);
    // Asked, it is over: the same question is another one from here on.
    await screen.findByText("Claude Code is answering…");
    act(() => openQuestion(null));
    add(RETRY, "Why?");
    fireEvent.click(button("Ask"));
    await waitFor(() => expect(starts()).toHaveLength(3));
    expect(starts()[2]?.start).not.toBe(starts()[0]?.start);
  });

  it("is, as a follow-up, the same one too", async () => {
    act(() => readAs("anna"));
    server.conversation = makeConversation({
      turns: [
        {
          id: "t1",
          question: "First?",
          subject: null,
          answeredBy: makeConversation().answeredBy,
          state: "ended",
          records: [{ seq: 1, kind: "end", outcome: "done" }],
          lastSeq: 1,
        },
      ],
    });
    openQuestion("c1");
    await show();
    await screen.findByRole("textbox", { name: FOLLOW_UP });
    type("Why?", FOLLOW_UP);
    await lose("conversations/c1/turns", FOLLOW_UP);
    fireEvent.click(button("Ask"));
    await waitFor(() => expect(server.of("POST", "/turns")).toHaveLength(2));
    const [one, two] = server.of("POST", "/turns").map(({ body }) => body.start);
    expect(two).toBe(one);
  });

  it.each(["ai-conversation-gone", "ai-start-reused"])(
    "is another one once purr refused it for good (%s)",
    async (code) => {
      act(() => readAs("anna"));
      await show();
      type("Why?");
      server.next("conversations", () => Response.json({ error: "No.", code }, { status: 409 }));
      fireEvent.click(button("Ask"));
      await screen.findByText("No.");
      fireEvent.click(button("Ask"));
      await screen.findByText("Claude Code is answering…");
      expect(starts()).toHaveLength(2);
      expect(starts()[1]?.start).not.toBe(starts()[0]?.start);
      // Nor does the refusal come back.
      act(() => openQuestion(null));
      type("Why?");
      expect(screen.queryByRole("alert")).toBeNull();
    },
  );
});

it("another account does not see what was being written, nor which question was open", async () => {
  const uninstall = installPrScope();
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
