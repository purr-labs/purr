import { act, cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import type { AiConversation, AiTurn } from "@purr/api-types";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import * as actions from "../../actions.ts";
import { addToQuestion, explain, openQuestion } from "../../ask.ts";
import { AiReadyContext, rereadAiConversations, rereadAiPlaces } from "../../queries/ai.ts";
import { queryClient } from "../../queryClient.ts";
import { setInspectorTab, useUi } from "../../store.ts";
import {
  BY_CLAUDE,
  fakeAiServer,
  makeConversation,
  NOBODY,
  openedByPurr,
  type FakeAiServer,
} from "../../test/aiFixtures.ts";
import { fixtureRef, makeSession, renderWithData, resetUi } from "../../test/fixtures.tsx";
import { Inspector } from "../Inspector.tsx";
import { AskPanel } from "./AskPanel.tsx";

const RETRY = { path: "src/retry.ts", right: { from: 40, to: 40 } };
const API = { path: "src/api.ts", right: { from: 12, to: 30 } };
const AUTH = { path: "src/auth.ts", left: { from: 88, to: 88 } };

let server: FakeAiServer;

beforeEach(() => {
  queryClient.clear();
  resetUi({ pr: fixtureRef, booted: true, scope: "head" });
  openedByPurr();
  server = fakeAiServer();
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  localStorage.clear();
  queryClient.clear();
});

const plain = makeSession({ snapshotId: "snap-1" });
const session = { ...plain, capabilities: { ...plain.capabilities, artifacts: false } };

const show = (isReady = true) =>
  renderWithData(
    <AiReadyContext value={isReady}>
      <AskPanel pr={fixtureRef} />
    </AiReadyContext>,
    { client: queryClient, session },
  );

const turn = (over: Partial<AiTurn> = {}): AiTurn => ({
  id: "t1",
  question: null,
  subject: null,
  answeredBy: BY_CLAUDE,
  state: "ended",
  records: [
    { kind: "text", text: "It retries.", seq: 1 },
    { kind: "end", outcome: "done", seq: 2 },
  ],
  lastSeq: 2,
  ...over,
});

const running = (): AiTurn => turn({ state: "running", records: [], lastSeq: 0 });

/** Saved questions c1, c2… in the order they were used. */
const having = (...them: Partial<AiConversation>[]): void => {
  server.conversations = them.map((one, index) =>
    makeConversation({ id: `c${String(index + 1)}`, turns: [turn()], ...one }),
  );
};

const panel = (): HTMLElement => document.querySelector<HTMLElement>("[data-ask-panel]")!;
const rows = async (): Promise<HTMLElement[]> =>
  within(await screen.findByRole("list", { name: "Questions" })).getAllByRole("listitem");
const row = (name: RegExp): Promise<HTMLElement> => screen.findByRole("button", { name });
const button = (name: string | RegExp): HTMLButtonElement => screen.getByRole("button", { name });
const reread = async (): Promise<void> => {
  await act(async () => rereadAiConversations());
};

const pick = async (menu: string | RegExp, item: string): Promise<void> => {
  fireEvent.click(await screen.findByRole("button", { name: menu }));
  fireEvent.click(await screen.findByRole("menuitem", { name: item }));
};

describe("the list of questions", () => {
  it("has the last used first, with what it is about and how it stands", async () => {
    having(
      { subject: { places: [] }, question: "Is this safe?", last: "stopped" },
      { subject: { places: [RETRY, API, AUTH] }, last: "failed" },
      { subject: { places: [AUTH] }, question: "why?", last: "cut" },
      { subject: { places: [API] }, last: "limit" },
      { subject: { places: [API] }, isNew: true },
      { subject: { places: [API] }, resolution: "of-before" },
      { subject: { places: [RETRY] }, question: "why twice?", last: null, turns: [running()] },
    );
    show();
    expect((await rows()).map((one) => one.textContent)).toEqual([
      "why twice?answeringsrc/retry.ts:40",
      "Explainsrc/api.ts:12-30 · earlier version",
      "Explainnew answersrc/api.ts:12-30",
      "Explainreached a limitsrc/api.ts:12-30",
      "why?cut offsrc/auth.ts:88 (before the change)",
      "Explainfailedsrc/retry.ts:40 and 2 more",
      "Is this safe?stoppedWhole pull request",
    ]);
  });

  it("says how to ask while there is none, and is read again when it could not be", async () => {
    server.next("conversations", () => Response.json({ error: "No." }, { status: 400 }));
    show();
    await screen.findByText("No.");
    // Asking needs no list.
    expect(screen.getByLabelText("Ask AI a question")).toBeTruthy();
    fireEvent.click(button("Try again"));
    await waitFor(() => expect(panel().textContent).toContain("Ask about the whole pull request"));
  });

  it("opens a question, and goes back to the same place in the list", async () => {
    having({ question: "one" }, { question: "two" });
    show();
    const two = await row(/^two/);
    const list = panel().querySelector<HTMLElement>("[data-ask-list]")!;
    list.scrollTop = 40;
    fireEvent.scroll(list);
    two.focus();
    fireEvent.click(two);
    await screen.findByText("It retries.");
    expect(document.activeElement).toBe(button("Back to questions"));
    fireEvent.click(button("Back to questions"));
    expect(document.activeElement).toBe(await row(/^two/));
    expect(panel().querySelector("[data-ask-list]")!.scrollTop).toBe(40);
  });

  it("keeps the keyboard where the question goes on, and takes it from nothing else", async () => {
    show();
    const box = await screen.findByLabelText("Ask AI a question");
    box.focus();
    fireEvent.change(box, { target: { value: "Why?" } });
    fireEvent.keyDown(box, { key: "Enter" });
    await waitFor(() =>
      expect(document.activeElement).toBe(screen.getByLabelText("Ask a follow-up question")),
    );
    fireEvent.click(button("Back to questions"));
    act(() => screen.getByRole("button", { name: /^Why/ }).blur());
    act(() => openQuestion("c1"));
    await screen.findByLabelText("Ask a follow-up question");
    expect(document.activeElement).toBe(document.body);
  });

  it("asking opens the new one at once, and each goes on while another is open", async () => {
    show();
    for (const name of ["one", "two", "three", "four"]) {
      const box = await screen.findByLabelText("Ask AI a question");
      fireEvent.change(box, { target: { value: name } });
      fireEvent.click(button("Ask"));
      await screen.findByText("Claude Code is answering…");
      expect(panel().textContent).toContain(name);
      fireEvent.click(button("Back to questions"));
    }
    await waitFor(async () => expect(await rows()).toHaveLength(4));
    fireEvent.click(await row(/^four/));
    server.sendTo("c1", { kind: "text", text: "First." }, { kind: "end", outcome: "done" });
    await reread();
    fireEvent.click(button("Back to questions"));
    expect((await row(/^one/)).textContent).toContain("new answer");
    expect((await row(/^two/)).textContent).toContain("answering");
    fireEvent.click(await row(/^one/));
    await screen.findByText("First.");
  });

  it("shows a question asked while the list was still being read", async () => {
    const list = Promise.withResolvers<Response>();
    server.next("conversations", () => list.promise);
    show();
    await waitFor(() => expect(server.of("GET", "conversations")).toHaveLength(1));
    act(() => explain({ places: [RETRY] }));
    await screen.findByText("Claude Code is answering…");
    fireEvent.click(button("Back to questions"));
    await act(async () => list.resolve(Response.json({ conversations: [], unread: [] })));
    expect((await rows()).map((one) => one.textContent)).toEqual([
      "Explainansweringsrc/retry.ts:40",
    ]);
  });

  it("follows a running question once, however often it is looked at", async () => {
    having({ last: null, turns: [running()] });
    show();
    fireEvent.click(await row(/^Explain/));
    await waitFor(() => expect(server.of("GET", "/stream")).toHaveLength(1));
    await reread();
    expect(server.of("GET", "/stream")).toHaveLength(1);
  });

  it("goes back to the list from a question that was deleted elsewhere", async () => {
    having({ question: "one" }, { question: "two" });
    openQuestion("c1");
    show();
    await screen.findByText("It retries.");
    server.conversations = server.conversations.slice(1);
    await reread();
    expect((await rows()).map((one) => one.textContent)).toHaveLength(1);
  });
});

it("a question deleted elsewhere closes in its own pull request only", async () => {
  having({ question: "one" });
  openQuestion("c1");
  show();
  await screen.findByText("It retries.");
  const other = { ...fixtureRef, number: 99, locator: `${fixtureRef.locator}9` };
  act(() => useUi.setState({ pr: other, tabs: [fixtureRef, other] }));
  act(() => openQuestion("theirs"));
  server.conversations = [];
  await reread();
  const opened = (locator: string) =>
    Object.values(useUi.getState().asks[locator] ?? {}).map(({ open }) => open);
  await waitFor(() => expect(opened(fixtureRef.locator)).toEqual([null]));
  expect(opened(other.locator)).toEqual(["theirs"]);
});

describe("stopping from the list", () => {
  it("stops that answer only, and says how it goes", async () => {
    having(
      { question: "one", last: null, turns: [running()] },
      { question: "two", last: null, turns: [running()] },
    );
    show();
    fireEvent.click(await screen.findByRole("button", { name: "Stop: one" }));
    await waitFor(async () => expect((await row(/^one/)).textContent).toContain("stopping"));
    expect(server.of("POST", "/stop").map(({ path }) => path)).toEqual([
      "conversations/c1/turns/t1/stop",
    ]);
    expect((await row(/^two/)).textContent).toContain("answering");
    server.sendTo("c1", { kind: "end", outcome: "stopped" });
    server.conversations[0]!.isNew = false;
    await reread();
    expect((await row(/^one/)).textContent).toContain("stopped");
    expect(screen.queryByRole("button", { name: "Stop: one" })).toBeNull();
  });

  it("says why it could not", async () => {
    const said = vi.spyOn(actions, "failureToast");
    having({ question: "one", last: null, turns: [running()] });
    show();
    server.next("conversations/c1/turns/t1/stop", () =>
      Response.json({ error: "No." }, { status: 400 }),
    );
    fireEvent.click(await screen.findByRole("button", { name: "Stop: one" }));
    await waitFor(() => expect(said).toHaveBeenCalledTimes(1));
    expect((await row(/^one/)).textContent).toContain("answering");
  });
});

it("what another feature asked is not a question of this tab", async () => {
  having({ question: "Mine" }, { feature: "walkthrough", question: "Not mine", isNew: true });
  renderWithData(
    <AiReadyContext value={true}>
      <Inspector />
    </AiReadyContext>,
    { client: queryClient, session },
  );
  act(() => setInspectorTab("ask"));
  await screen.findByText("Mine");
  expect(screen.queryByText("Not mine")).toBeNull();
  expect(screen.queryByLabelText("Ask AI, new answer")).toBeNull();
});

describe("a new answer", () => {
  const inspector = (isReady = true) =>
    renderWithData(
      <AiReadyContext value={isReady}>
        <Inspector width={320} />
      </AiReadyContext>,
      { client: queryClient, session },
    );
  const tab = (): HTMLElement | null => screen.queryByRole("tab", { name: /^Ask AI/ });

  it("is a dot on the tab until it is opened", async () => {
    having({ question: "one", isNew: true });
    inspector();
    await waitFor(() => expect(tab()?.getAttribute("aria-label")).toBe("Ask AI, new answer"));
    expect(tab()!.querySelector("[data-ask-dot]")).not.toBeNull();
    fireEvent.click(tab()!);
    fireEvent.click(await row(/^one/));
    await waitFor(() => expect(tab()?.getAttribute("aria-label")).toBe("Ask AI"));
    expect(tab()!.querySelector("[data-ask-dot]")).toBeNull();
    await waitFor(() =>
      expect(server.of("POST", "/seen").map(({ body }) => body)).toEqual([{ turn: "t1" }]),
    );
  });

  it("that ends while it is open is seen, and never was new", async () => {
    having({ question: "one", last: null, turns: [running()] });
    openQuestion("c1");
    act(() => setInspectorTab("ask"));
    inspector();
    await waitFor(() => expect(server.of("GET", "/stream")).toHaveLength(1));
    const seen = Promise.withResolvers<Response>();
    server.next("conversations/c1/seen", () => seen.promise);
    await act(async () => server.sendTo("c1", { kind: "end", outcome: "done" }));
    await waitFor(() => expect(server.of("POST", "/seen")).toHaveLength(1));
    await reread();
    expect(tab()!.getAttribute("aria-label")).toBe("Ask AI");
    // Another tab of the Inspector does not show it.
    act(() => setInspectorTab("notes"));
    expect(tab()!.getAttribute("aria-label")).toBe("Ask AI, new answer");
    await act(async () => seen.resolve(Response.json({})));
    expect(server.of("POST", "/seen")).toHaveLength(1);
  });

  it("the tab is there without AI while there are questions, and only then", async () => {
    server.provider = { ...NOBODY, hasSaved: true };
    inspector(false);
    await waitFor(() => expect(server.of("GET", "conversations")).toHaveLength(1));
    expect(tab()).toBeNull();
    having({ question: "one" });
    await reread();
    fireEvent.click(await screen.findByRole("tab", { name: "Ask AI" }));
    fireEvent.click(await row(/^one/));
    await screen.findByText("It retries.");
    expect(screen.queryByRole("textbox")).toBeNull();
    fireEvent.click(button("Back to questions"));
    await rows();
    expect(screen.queryByRole("textbox")).toBeNull();
  });

  it("goes with the last question when AI is off, leaving the conversation shown", async () => {
    server.provider = { ...NOBODY, hasSaved: true };
    const list = Promise.withResolvers<Response>();
    server.next("conversations", () => list.promise);
    act(() => setInspectorTab("ask"));
    inspector(false);
    await waitFor(() => expect(server.of("GET", "conversations")).toHaveLength(1));
    // Not known yet, nothing is taken away.
    expect(tab()?.getAttribute("aria-selected")).toBe("true");
    having({ question: "one" });
    await act(async () => list.resolve(Response.json({ conversations: [], unread: [] })));
    await waitFor(() => expect(tab()).toBeNull());
    const conversation = screen.getByRole("tab", { name: /^Conversation/ });
    expect(conversation.getAttribute("aria-selected")).toBe("true");
    await reread();
    await waitFor(() => expect(tab()?.getAttribute("aria-selected")).toBe("true"));
    await pick("More about: one", "Delete");
    await waitFor(() => expect(tab()).toBeNull());
  });

  it("someone who never set AI up sees nothing of it, and it reads nothing of theirs", async () => {
    server.provider = NOBODY;
    act(() => setInspectorTab("ask"));
    inspector(false);
    await waitFor(() => expect(tab()).toBeNull());
    expect(server.asked.map(({ path }) => path)).toEqual(["provider"]);
  });

  it("a page purr did not open asks for no questions", async () => {
    localStorage.clear();
    act(() => setInspectorTab("ask"));
    inspector(false);
    await act(async () => {});
    expect(server.asked).toEqual([]);
    expect(tab()).toBeNull();
  });

  it("the tab stays on the question it was on", async () => {
    having({ question: "one" }, { question: "two" });
    act(() => setInspectorTab("ask"));
    inspector();
    fireEvent.click(await row(/^one/));
    await screen.findByText("It retries.");
    fireEvent.click(screen.getByRole("tab", { name: /^Notes/ }));
    fireEvent.click(tab()!);
    expect(await screen.findByText("It retries.")).toBeTruthy();
    expect(button("Back to questions")).toBeTruthy();
  });
});

describe("deleting", () => {
  it("one from its row leaves the others, and the keyboard among them", async () => {
    having({ question: "one" }, { question: "two" });
    show();
    await pick("More about: one", "Delete");
    await waitFor(async () => expect(await rows()).toHaveLength(1));
    expect(server.of("DELETE", "conversations/c1")).toHaveLength(1);
    expect((await rows())[0]?.textContent).toContain("two");
    await waitFor(() => expect(panel().contains(document.activeElement)).toBe(true));
  });

  it("the open one goes back to the list", async () => {
    having({ question: "one" }, { question: "two" });
    openQuestion("c1");
    show();
    await pick("More about this question", "Delete");
    await waitFor(async () => expect(await rows()).toHaveLength(1));
    expect(server.of("DELETE", "conversations/c1")).toHaveLength(1);
  });

  it("says why it could not", async () => {
    const said = vi.spyOn(actions, "failureToast");
    having({ question: "one" });
    show();
    server.next("conversations/c1", () => Response.json({ error: "No." }, { status: 400 }));
    await pick("More about: one", "Delete");
    await waitFor(() => expect(said).toHaveBeenCalledTimes(1));
    expect(await rows()).toHaveLength(1);
  });

  it("all of this pull request asks first", async () => {
    having({ question: "one" }, { feature: "walkthrough" }, { question: "two" });
    show();
    await pick("More about these questions", "Delete all for this pull request");
    await screen.findByText("Delete these 2 questions and their answers?");
    fireEvent.click(button("Cancel"));
    expect(screen.queryByText(/^Delete these/)).toBeNull();
    expect(server.of("DELETE", "conversations")).toEqual([]);
    await pick("More about these questions", "Delete all for this pull request");
    fireEvent.click(await screen.findByRole("button", { name: "Delete all" }));
    await waitFor(() => expect(panel().textContent).toContain("Ask about the whole pull request"));
    expect(server.of("DELETE", "conversations")).toHaveLength(1);
    // The walkthrough of the change is no question of this tab, and stays.
    expect(server.conversations.map(({ feature }) => feature)).toEqual(["walkthrough"]);
  });
});

describe("how to ask about specific lines", () => {
  const HINT = "To ask about specific lines, click + or drag over them.";
  const hunk = { subject: { places: [RETRY], from: "hunk" } };

  it("is said under what a hunk's Explain answered, while nothing else was asked", async () => {
    having(hunk, hunk);
    openQuestion("c1");
    show();
    await screen.findByText(HINT);
    server.conversations.push(makeConversation({ id: "c3" }));
    await reread();
    expect(screen.queryByText(HINT)).toBeNull();
  });

  it("is not said before the answer is whole", async () => {
    having({ ...hunk, last: null, turns: [running()] });
    openQuestion("c1");
    show();
    await screen.findByText("Claude Code is answering…");
    expect(screen.queryByText(HINT)).toBeNull();
    await act(async () => server.sendTo("c1", { kind: "end", outcome: "done" }));
    await screen.findByText(HINT);
  });
});

describe("a question about an earlier version", () => {
  const OLDER = "This is about an earlier version of the change.";
  const AGAIN = "Ask again about the current code";
  const older = { resolution: "of-before", question: "why?" };
  const revs = { left: "l2", right: "r2" };

  const showOlder = async (over: Partial<AiConversation>): Promise<void> => {
    having({ ...older, ...over });
    openQuestion("c1");
    show();
    await screen.findByText(new RegExp(`^${OLDER}`));
  };

  it("can be asked again about where its code is now, naming what is left out", async () => {
    server.follow = (place) =>
      place.path === API.path
        ? { lost: "changed" }
        : { place: { ...place, right: { from: 50, to: 51 }, revs } };
    await showOlder({ subject: { places: [RETRY, API] } });
    await screen.findByText(/Without src\/api\.ts:12-30, which is no longer there\./);
    expect(screen.getByLabelText("Ask a follow-up question")).toBeTruthy();
    expect(server.of("POST", "places")[0]?.body).toEqual({
      places: [RETRY, API],
      how: "nearest",
      orWhole: true,
    });
    fireEvent.click(button(AGAIN));
    await screen.findByText("Claude Code is answering…");
    expect(server.of("POST", "conversations")[0]?.body).toMatchObject({
      question: "why?",
      subject: { places: [{ path: RETRY.path, right: { from: 50, to: 51 }, revs }] },
      resolution: "head-identity",
    });
    expect(panel().textContent).toContain("src/retry.ts:50-51");
    expect(server.conversations).toHaveLength(2);
  });

  it("keeps saying that a hunk's Explain asked", async () => {
    await showOlder({ question: null, subject: { places: [RETRY], from: "hunk" } });
    await waitFor(() => expect(button(AGAIN).disabled).toBe(false));
    fireEvent.click(button(AGAIN));
    await screen.findByText("Claude Code is answering…");
    const [start] = server.of("POST", "conversations");
    expect(start?.body.subject).toEqual({ places: [RETRY], from: "hunk" });
    expect(start?.body).not.toHaveProperty("question");
  });

  it("asks for lines instead when none of them is left", async () => {
    server.follow = () => ({ lost: "unknown" });
    await showOlder({});
    await screen.findByText(/Select the lines to ask about them again\./);
    expect(screen.queryByRole("button", { name: AGAIN })).toBeNull();
  });

  it("about the whole pull request is just asked again", async () => {
    await showOlder({ subject: { places: [] } });
    await waitFor(() => expect(button(AGAIN).disabled).toBe(false));
    fireEvent.click(button(AGAIN));
    await screen.findByText("Claude Code is answering…");
    expect(server.of("POST", "conversations")[0]?.body.subject).toEqual({ places: [] });
  });

  it("whose commit is gone is asked about the whole pull request", async () => {
    await showOlder({ scope: "d".repeat(40) });
    await waitFor(() => expect(button(AGAIN).disabled).toBe(false));
    expect(server.of("POST", "places")[0]?.body).toMatchObject({
      scope: "d".repeat(40),
      orWhole: true,
    });
    fireEvent.click(button(AGAIN));
    await screen.findByText("Claude Code is answering…");
    expect(server.of("POST", "conversations")[0]?.body).not.toHaveProperty("scope");
  });

  it("tells lines that changed from those whose version cannot be read", async () => {
    server.follow = (place) =>
      place.path === RETRY.path
        ? { place }
        : { lost: place.path === API.path ? "changed" : "unknown" };
    await showOlder({ subject: { places: [RETRY, API, AUTH] } });
    await screen.findByText(
      "Without src/api.ts:12-30, which is no longer there. Without src/auth.ts:88 (before the change), whose earlier version can no longer be read.",
    );
  });

  describe("of a range that is not loaded here", () => {
    const scope = `since:${"e".repeat(40)}`;

    it("is known to be one, and can be asked again", async () => {
      server.view = { snapshotId: "snap-1", resolution: "of-now", scope };
      await showOlder({ scope });
      await waitFor(() => expect(button(AGAIN).disabled).toBe(false));
      fireEvent.click(button(AGAIN));
      await screen.findByText("Claude Code is answering…");
      const [start] = server.of("POST", "conversations");
      expect(start?.body).toMatchObject({ resolution: "of-now", scope });
      fireEvent.click(button("Back to questions"));
      expect((await rows()).at(-1)?.textContent).toContain("earlier version");
    });

    it("is one too once its commits left the change", async () => {
      await showOlder({ scope });
      await waitFor(() => expect(button(AGAIN).disabled).toBe(false));
      fireEvent.click(button(AGAIN));
      await screen.findByText("Claude Code is answering…");
      expect(server.of("POST", "conversations")[0]?.body).not.toHaveProperty("scope");
    });

    it("is not one while it is what the range shows, and takes lines of a follow-up", async () => {
      server.view = { snapshotId: "snap-1", resolution: "of-before", scope };
      having({ ...older, scope });
      openQuestion("c1");
      show();
      const chip = await screen.findByRole("button", { name: "src/widget.ts:3-5" });
      await waitFor(() => expect(chip.getAttribute("aria-disabled")).toBeNull());
      expect(screen.queryByText(new RegExp(`^${OLDER}`))).toBeNull();
      act(() => void addToQuestion(RETRY, scope, ""));
      expect(Object.values(useUi.getState().asks)[0]?.[""]).toMatchObject({
        open: "c1",
        drafts: { c1: { places: [RETRY] } },
      });
      // Lines of a version it is not about are not.
      const other = { ...RETRY, revs: { left: "a".repeat(40), right: "c".repeat(40) } };
      act(() => void addToQuestion(other, scope, ""));
      expect(Object.values(useUi.getState().asks)[0]?.[""]).toMatchObject({
        open: null,
        drafts: { "": { places: [other], apart: "lines" } },
      });
    });

    /** Shows one that is what the range shows, until its baseline moves. */
    const showSame = async (): Promise<void> => {
      server.view = { snapshotId: "snap-1", resolution: "of-before", scope };
      having({ ...older, scope });
      openQuestion("c1");
      show();
      const chip = await screen.findByRole("button", { name: "src/widget.ts:3-5" });
      await waitFor(() => expect(chip.getAttribute("aria-disabled")).toBeNull());
    };

    it("is known to be one also when that moved while the tab was away", async () => {
      await showSame();
      cleanup();
      server.view = { snapshotId: "snap-1", resolution: "of-now", scope };
      await rereadAiPlaces(fixtureRef);
      show();
      await screen.findByText(new RegExp(`^${OLDER}`));
    });

    it("is not said to be what the range shows once looking again failed", async () => {
      await showSame();
      server.next("places", () => Response.json({ error: "Git said no." }, { status: 400 }));
      server.view = { snapshotId: "snap-1", resolution: "of-now", scope };
      await act(async () => rereadAiPlaces(fixtureRef));
      await screen.findByText(/^Couldn’t check whether this is about the current version/);
      const chip = screen.getByRole("button", { name: "src/widget.ts:3-5" });
      expect(chip.getAttribute("aria-disabled")).toBe("true");
      // Nor does a click take it for that.
      act(() => void addToQuestion(RETRY, scope, ""));
      const state = Object.values(useUi.getState().asks)[0]?.[""];
      expect(state).toMatchObject({ open: null, drafts: { "": { places: [RETRY] } } });
      act(() => openQuestion("c1"));
      fireEvent.click(await screen.findByRole("button", { name: "Try again" }));
      await screen.findByText(new RegExp(`^${OLDER}`));
    });

    it("says when that could not be looked up, and looks again", async () => {
      server.next("places", () => Response.json({ error: "Git said no." }, { status: 400 }));
      server.view = { snapshotId: "snap-1", resolution: "of-now", scope };
      having({ ...older, scope });
      openQuestion("c1");
      show();
      await screen.findByText(
        "Couldn’t check whether this is about the current version. Git said no.",
      );
      fireEvent.click(button("Try again"));
      await screen.findByText(new RegExp(`^${OLDER}`));
      expect(screen.queryByText(/Couldn’t check/)).toBeNull();
    });
  });

  it("says when its lines could not be looked up, and looks again", async () => {
    server.next("places", () => Response.json({ error: "Git said no." }, { status: 400 }));
    await showOlder({});
    await screen.findByText("Git said no.");
    fireEvent.click(button("Try again"));
    await waitFor(() => expect(button(AGAIN).disabled).toBe(false));
  });

  it("says why it was not asked", async () => {
    await showOlder({});
    await waitFor(() => expect(button(AGAIN).disabled).toBe(false));
    server.next("conversations", () => Response.json({ error: "Four are." }, { status: 429 }));
    fireEvent.click(button(AGAIN));
    await screen.findByText("Four are.");
    await waitFor(() => expect(button(AGAIN).disabled).toBe(false));
  });

  it("has no such button without AI", async () => {
    server.provider = NOBODY;
    having(older);
    openQuestion("c1");
    show(false);
    await screen.findByText(OLDER);
    expect(screen.queryByRole("button", { name: AGAIN })).toBeNull();
    expect(server.of("POST", "places")).toEqual([]);
  });
});

describe("a question whose AI is gone", () => {
  const over = "The Anthropic API key was removed.";

  it("says why, and can be asked again of the one chosen now", async () => {
    having({ over, question: "why?" });
    openQuestion("c1");
    show();
    await screen.findByText(over);
    expect(screen.queryByRole("textbox")).toBeNull();
    await waitFor(() => expect(button("Ask again").disabled).toBe(false));
    fireEvent.click(button("Ask again"));
    await screen.findByText("Claude Code is answering…");
    expect(server.of("POST", "conversations")[0]?.body).not.toHaveProperty("answerer");
  });

  it("only says why when none is set up", async () => {
    having({ over });
    openQuestion("c1");
    show(false);
    await screen.findByText(over);
    expect(screen.queryByRole("button", { name: "Ask again" })).toBeNull();
  });
});

it("keeps what was asked in the store, not in the panel", async () => {
  having({ question: "one" });
  const { unmount } = show();
  fireEvent.click(await row(/^one/));
  await screen.findByText("It retries.");
  unmount();
  expect(Object.values(useUi.getState().asks)).toHaveLength(1);
  show();
  await screen.findByText("It retries.");
});
