// Asking AI from the comment box: it stands beside commenting, and neither ever does the other.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import type { AiAskedPlace, AuthPayload } from "@purr/api-types";

import { explain } from "../ask.ts";
import { closeTab, placeOfComposer, useUi, type ComposerTarget } from "../store.ts";
import { DiffSurfaceContext } from "../lib/diffSurface.ts";
import { EMPTY_ASK } from "../lib/askDrafts.ts";
import { asDraftMetaMap, composerDraftKey, resolveDrafts } from "../lib/drafts.ts";
import { commentKey, runExclusive } from "../lib/inflight.ts";
import { publishReviewModel } from "../lib/reviewModels.ts";
import { AiReadyContext } from "../queries/ai.ts";
import { AccountsContext } from "../queries/hosts.ts";
import { aiConversationKey, diffKey } from "../queries/keys.ts";
import { queryClient } from "../queryClient.ts";
import {
  fakeAiServer,
  makeConversation,
  openedByPurr,
  type FakeAiServer,
} from "../test/aiFixtures.ts";
import { fixtureRef, makeAuth, makeSession, renderWithData, resetUi } from "../test/fixtures.tsx";
import { accountsWith } from "../test/hosts.ts";
import { Composer, DiffPane, openComposer } from "./DiffPane.tsx";
import { DraftSurfaceEditor } from "./DraftSurfaceEditor.tsx";

const PATH = "src/widget.ts";
const REVS = { left: "base-sha", right: "head-sha" };
const DIFF = {
  revs: REVS,
  whitespaceOnly: false,
  files: [
    {
      oldPath: PATH,
      path: PATH,
      displayPath: PATH,
      status: "modified" as const,
      binary: false,
      additions: 2,
      deletions: 1,
      hunks: [
        {
          header: "@@ -1,3 +1,4 @@",
          oldStart: 1,
          newStart: 1,
          lines: [
            { type: "context" as const, oldNumber: 1, newNumber: 1, text: "one" },
            { type: "del" as const, oldNumber: 2, newNumber: null, text: "two" },
            { type: "add" as const, oldNumber: null, newNumber: 2, text: "TWO" },
            { type: "add" as const, oldNumber: null, newNumber: 3, text: "and a half" },
            { type: "context" as const, oldNumber: 3, newNumber: 4, text: "three" },
          ],
        },
      ],
    },
  ],
};

const LINES: AiAskedPlace = { path: PATH, right: { from: 2, to: 3 }, revs: REVS };

let server: FakeAiServer;

beforeEach(() => {
  queryClient.clear();
  resetUi({
    pr: fixtureRef,
    scope: "head",
    path: PATH,
    booted: true,
    view: "unified",
    hideWhitespace: true,
  });
  openedByPurr();
  server = fakeAiServer();
});

afterEach(() => {
  vi.unstubAllGlobals();
  localStorage.clear();
  queryClient.clear();
});

const show = (isReady = true, auth: AuthPayload | null = null): void => {
  queryClient.setQueryData(diffKey(fixtureRef, "snap-1", "head", PATH, 3, true), DIFF);
  renderWithData(
    <AiReadyContext value={isReady}>
      <AccountsContext value={auth === null ? null : accountsWith(auth)}>
        <DiffPane />
      </AccountsContext>
    </AiReadyContext>,
    { client: queryClient, session: makeSession({ snapshotId: "snap-1" }) },
  );
};

/** Opens the box on lines 2 and 3, as dragging over them does. */
const openBox = async (text = ""): Promise<void> => {
  act(() => {
    useUi.setState({
      lineSelection: { path: PATH, side: "RIGHT", anchor: 2, head: 3, revs: REVS },
    });
    openComposer("RIGHT", 3);
  });
  await waitFor(() => expect(box()).toBeTruthy());
  if (text !== "") fireEvent.change(box()!, { target: { value: text } });
};

const box = (): HTMLTextAreaElement | null =>
  document.querySelector<HTMLTextAreaElement>("[data-comment-card] textarea");
const button = (name: string): HTMLButtonElement => screen.getByRole("button", { name });
/** Whether the "+" beside the line under the pointer is called `name`. */
const hasPlus = async (name: string): Promise<boolean> => {
  const host = document.querySelector<HTMLElement>('[data-action-host][data-action-line="2"]')!;
  fireEvent.pointerOver(host);
  await act(() => new Promise((resolve) => requestAnimationFrame(resolve)));
  return within(host).queryByRole("button", { name }) !== null;
};
const missing = (name: string): boolean => screen.queryByRole("button", { name }) === null;
const starts = () => server.of("POST", "conversations").map(({ body }) => body);
const urlOf = (input: RequestInfo | URL): string =>
  input instanceof Request ? input.url : input.toString();
const comments = (): string[] =>
  vi
    .mocked(fetch)
    .mock.calls.map(([input]) => urlOf(input))
    .filter((url) => url.includes("/review/comments"));
const drafts = (): Record<string, string> => ({ ...useUi.getState().drafts });
const asked = () => useUi.getState().asks[fixtureRef.locator]?.[""];

describe("the box", () => {
  it("without AI is as it was", async () => {
    show(false);
    await openBox();
    expect(box()?.placeholder).toBe("Leave a comment…");
    expect(missing("Ask AI")).toBe(true);
    expect(missing("Add to question")).toBe(true);
    expect(await hasPlus("Comment on this line")).toBe(true);
  });

  it("with AI says what it takes, and so does the button that opens it", async () => {
    show();
    await openBox();
    expect(box()?.placeholder).toBe("Leave a comment, or ask AI about this…");
    expect(await hasPlus("Comment or ask AI")).toBe(true);
    // The buttons of a comment stay last, in their order.
    const names = [...document.querySelectorAll("[data-comment-card] button")]
      .map((one) => one.textContent.trim())
      .filter((name) => name !== "");
    expect(names.slice(-5)).toEqual([
      "Ask AI",
      "Add to question",
      "Cancel",
      "Add single comment",
      "Start a review",
    ]);
  });

  // A narrow box shows shorter names (a container query, which no test here can lay out). What a
  // screen reader says, and what a comment button is called without AI, stay whole.
  it.each([true, false])("keeps the full names of its buttons, with AI: %s", async (ready) => {
    show(ready);
    await openBox();
    const names = ["Cancel", "Add single comment", "Start a review"];
    for (const name of ready ? ["Ask AI", "Add to question", ...names] : names) {
      expect(button(name).textContent).toBe(name);
    }
  });

  // With AI it may take a line of its own; without, it wraps together with the buttons, as it did.
  it.each([true, false])("says which account comments, with AI: %s", async (ready) => {
    const [one] = makeAuth().identities ?? [];
    const other = { ...one!, identityKey: "2", login: "octocat-work" };
    show(ready, makeAuth({ identities: [one!, other] }));
    await openBox();
    const beside = button("Cancel").parentElement!;
    expect(screen.getByText("as @octocat")).toBeTruthy();
    expect(within(beside).queryByText("as @octocat") === null).toBe(ready);
  });

  it("does not ask in a commit's own tab, nor from a draft shown elsewhere", () => {
    const target: ComposerTarget = { path: PATH, side: "RIGHT", line: 2 };
    const options = { client: queryClient, session: makeSession({ snapshotId: "snap-1" }) };
    const { unmount } = renderWithData(
      <AiReadyContext value={true}>
        <DiffSurfaceContext.Provider
          value={{ kind: "commit", repoPath: "octo/purr", oid: "c1", scope: { kind: "global" } }}
        >
          <Composer target={target} />
        </DiffSurfaceContext.Provider>
      </AiReadyContext>,
      options,
    );
    expect(missing("Ask AI")).toBe(true);
    unmount();
    const [saved] = resolveDrafts(
      { [composerDraftKey(target)]: "Why?" },
      undefined,
      options.session,
      "head",
      {},
    );
    renderWithData(
      <AiReadyContext value={true}>
        <DraftSurfaceEditor resolved={saved!} onClose={() => {}} />
      </AiReadyContext>,
      options,
    );
    expect(box()?.placeholder).toBe("Leave a comment…");
    expect(missing("Ask AI")).toBe(true);
  });
});

describe("Ask AI", () => {
  it("asks what is typed, and nothing goes to GitHub", async () => {
    show();
    await openBox("Is this safe?");
    fireEvent.click(button("Ask AI"));
    await waitFor(() => expect(box()).toBeNull());
    expect(starts()).toEqual([
      {
        start: expect.any(String),
        feature: "ask",
        subject: { places: [LINES] },
        question: "Is this safe?",
        resolution: "head-identity",
      },
    ]);
    expect(comments()).toEqual([]);
    expect(drafts()).toEqual({});
    expect(useUi.getState().inspector).toEqual({ open: true, tab: "ask" });
    expect(asked()?.open).toBe("c1");
  });

  it("with nothing typed explains the lines", async () => {
    show();
    await openBox();
    fireEvent.click(button("Ask AI"));
    await waitFor(() => expect(box()).toBeNull());
    expect(starts()[0]).toMatchObject({ subject: { places: [LINES] } });
    expect(starts()[0]).not.toHaveProperty("question");
  });

  it("⌘↵ still comments", async () => {
    show();
    await openBox("A comment");
    fireEvent.keyDown(box()!, { key: "Enter", metaKey: true });
    await waitFor(() => expect(comments()).toHaveLength(1));
    expect(starts()).toEqual([]);
  });

  it.each([
    [
      "4 answers are in progress. Stop one or wait.",
      { error: "4 answers are in progress. Stop one or wait.", code: "ai-busy" },
    ],
    [
      "The code changed since these lines were selected. Select them again.",
      {
        error: "The code changed since these lines were selected. Select them again.",
        code: "ai-lines-moved",
      },
    ],
    [
      "The pull request was refreshed meanwhile, so nothing was asked. Refresh, then ask again.",
      { error: "Moved on.", code: "ai-view-changed" },
    ],
  ])("refused, the box keeps the text and says %j", async (said, refusal) => {
    show();
    await openBox("Why?");
    server.next("conversations", () => Response.json(refusal, { status: 409 }));
    fireEvent.click(button("Ask AI"));
    expect((await screen.findByRole("alert")).textContent).toBe(said);
    expect(box()?.value).toBe("Why?");
    expect(useUi.getState().inspector.open).toBe(false);
    fireEvent.click(button("Ask AI"));
    await waitFor(() => expect(box()).toBeNull());
    expect(starts()[1]?.start).toBe(starts()[0]?.start);
  });

  it("a second click while it is asked sends nothing more, nor does a comment", async () => {
    show();
    await openBox("Why?");
    const answer = Promise.withResolvers<Response>();
    server.next("conversations", () => answer.promise);
    fireEvent.click(button("Ask AI"));
    await screen.findByRole("button", { name: "Asking…" });
    expect(box()?.readOnly).toBe(true);
    for (const name of ["Asking…", "Add to question", "Start a review", "Cancel"]) {
      expect(button(name).disabled).toBe(true);
    }
    fireEvent.click(button("Asking…"));
    fireEvent.keyDown(box()!, { key: "Enter", metaKey: true });
    await act(async () => answer.resolve(Response.json({ conversation: "c1", turn: "t1" })));
    await waitFor(() => expect(box()).toBeNull());
    expect(starts()).toHaveLength(1);
    expect(comments()).toEqual([]);
  });

  it("only the box that was asked from closes", async () => {
    show();
    await openBox("Why?");
    const answer = Promise.withResolvers<Response>();
    server.next("conversations", () => answer.promise);
    fireEvent.click(button("Ask AI"));
    await waitFor(() => expect(starts()).toHaveLength(1));
    act(() => {
      useUi.setState({ lineSelection: null });
      openComposer("RIGHT", 1);
    });
    fireEvent.change(box()!, { target: { value: "Something else" } });
    await act(async () => answer.resolve(Response.json({ conversation: "c1", turn: "t1" })));
    await waitFor(() => expect(asked()?.open).toBe("c1"));
    expect(useUi.getState().composer).toMatchObject({ line: 1 });
    expect(box()?.value).toBe("Something else");
    fireEvent.blur(box()!);
    expect(Object.values(drafts())).toEqual(["Something else"]);
  });

  it("the box is not held by another question, nor by the pull request being closed", async () => {
    const other = { ...fixtureRef, number: 99, locator: `${fixtureRef.locator}9` };
    show();
    const answers = [Promise.withResolvers<Response>(), Promise.withResolvers<Response>()];
    for (const { promise } of answers) server.next("conversations", () => promise);
    act(() => explain({ places: [LINES] }));
    await waitFor(() => expect(starts()).toHaveLength(1));
    await openBox("Why?");
    const key = commentKey(fixtureRef, PATH, "RIGHT", 3);
    fireEvent.click(button("Ask AI"));
    await waitFor(() => expect(starts()).toHaveLength(2));
    act(() => {
      useUi.setState({ tabs: [fixtureRef, other] });
      closeTab(fixtureRef);
    });
    await act(async () => {
      for (const { resolve } of answers) resolve(Response.json({ conversation: "c1", turn: "t1" }));
    });
    // What is sent from there next does not wait for ever.
    const next = vi.fn(async () => {});
    await runExclusive(key, next);
    expect(next).toHaveBeenCalledTimes(1);
  });

  it("text written over it meanwhile stays", async () => {
    show();
    await openBox("Why?");
    const key = composerDraftKey(useUi.getState().composer!);
    const answer = Promise.withResolvers<Response>();
    server.next("conversations", () => answer.promise);
    fireEvent.click(button("Ask AI"));
    await waitFor(() => expect(starts()).toHaveLength(1));
    // In the draft's other editor.
    act(() => useUi.setState({ drafts: { [key]: "Why not?" } }));
    await act(async () => answer.resolve(Response.json({ conversation: "c1", turn: "t1" })));
    await waitFor(() => expect(asked()?.open).toBe("c1"));
    expect(drafts()).toEqual({ [key]: "Why not?" });
    expect(useUi.getState().composer).not.toBeNull();
  });

  it("works where a comment cannot be posted", async () => {
    const others = vi.mocked(fetch).getMockImplementation()!;
    vi.mocked(fetch).mockImplementation((url, init) =>
      urlOf(url).includes("/linemap")
        ? Promise.resolve(Response.json({ status: "absent", hunks: [] }))
        : others(url, init),
    );
    show();
    act(() =>
      useUi.setState({
        composer: {
          path: PATH,
          side: "RIGHT",
          line: 2,
          revs: { left: "x", right: "gone", leftCommit: null },
        },
      }),
    );
    await waitFor(() => expect(box()).toBeTruthy());
    fireEvent.change(box()!, { target: { value: "Why?" } });
    await waitFor(() => expect(button("Start a review").disabled).toBe(true));
    fireEvent.click(button("Ask AI"));
    await waitFor(() => expect(starts()).toHaveLength(1));
    // About the version the box was opened on; the server finds the lines or says no.
    expect(starts()[0]).toMatchObject({
      subject: { places: [{ revs: { left: "x", right: "gone" } }] },
    });
  });

  it("asks about lines as they were selected, when rows of a later version are shown by then", async () => {
    show();
    act(() => {
      useUi.setState({
        lineSelection: {
          path: PATH,
          side: "RIGHT",
          anchor: 3,
          head: 2,
          revs: { left: "old-base", right: "old-head" },
        },
      });
      openComposer("RIGHT", 3);
    });
    fireEvent.click(await screen.findByRole("button", { name: "Ask AI" }));
    await waitFor(() => expect(starts()).toHaveLength(1));
    expect(starts()[0]).toMatchObject({
      subject: { places: [{ ...LINES, revs: { left: "old-base", right: "old-head" } }] },
    });
  });
});

describe("lines selected in two versions, or in one that is not on screen any more", () => {
  const GONE = "Those lines have changed or are not shown. Select them again";

  it("are not asked about, nor added, and can still be commented on", async () => {
    show();
    act(() => {
      // Begun before a push and gone on with after it (`extendSelection`).
      useUi.setState({ lineSelection: { path: PATH, side: "RIGHT", anchor: 2, head: 3 } });
      openComposer("RIGHT", 3);
    });
    await waitFor(() => expect(box()).toBeTruthy());
    fireEvent.change(box()!, { target: { value: "Why?" } });
    for (const name of ["Ask AI", "Add to question"]) {
      fireEvent.click(button(name));
      expect((await screen.findByRole("alert")).textContent).toBe(GONE);
      await waitFor(() => expect(button(name).disabled).toBe(false));
    }
    expect(box()?.value).toBe("Why?");
    expect(starts()).toEqual([]);
    expect(asked()).toBeUndefined();
    fireEvent.click(button("Add single comment"));
    await waitFor(() => expect(comments()).toHaveLength(1));
  });

  it.each([
    ["the rows that say where they are", REVS, { ...LINES, right: { from: 1, to: 4 } }],
    ["rows of the version before", { left: "old-base", right: "old-head" }, null],
  ])("in rendered Markdown, by %s", (_, revs, place) => {
    const path = "docs/guide.md";
    const unpublish = publishReviewModel("main", {
      path,
      revs: REVS,
      hunks: [],
      coverage: { state: "mismatch" },
      titlesNew: new Map(),
      titlesOld: new Map(),
      commentTarget: () => ({ side: "RIGHT", line: 4, startLine: 1 }),
    });
    const panels = { panels: [{ id: "main", path, dir: null }], active: "main" };
    useUi.setState({
      path,
      panels,
      lineSelection: { path, side: "RIGHT", anchor: 2, head: 3, revs },
    });
    openComposer("RIGHT", 3);
    expect(placeOfComposer(useUi.getState().composer!)).toEqual(place && { ...place, path });
    unpublish();
  });
});

it("both wait for an image being uploaded", async () => {
  const upload = Promise.withResolvers<Response>();
  const others = vi.mocked(fetch).getMockImplementation()!;
  vi.mocked(fetch).mockImplementation((url, init) =>
    urlOf(url).includes("/attachments") ? upload.promise : others(url, init),
  );
  show();
  await openBox("Why?");
  const file = new File(["x"], "s.png", { type: "image/png" });
  fireEvent.paste(box()!, { clipboardData: { files: [file], types: ["Files"] } });
  await waitFor(() => expect(button("Ask AI").disabled).toBe(true));
  expect(button("Add to question").disabled).toBe(true);
  await act(async () => upload.resolve(Response.json({ error: "No." }, { status: 400 })));
  await waitFor(() => expect(button("Ask AI").disabled).toBe(false));
});

describe("Add to question", () => {
  it("moves the lines and text to the tab, and sends nothing", async () => {
    show();
    await openBox(" Is this safe? ");
    fireEvent.click(button("Add to question"));
    expect(box()).toBeNull();
    expect(drafts()).toEqual({});
    expect(asked()).toMatchObject({
      open: null,
      drafts: { "": { text: "Is this safe?", places: [LINES], scope: "head" } },
    });
    expect(useUi.getState().inspector).toEqual({ open: true, tab: "ask" });
    expect(starts()).toEqual([]);
    expect(comments()).toEqual([]);
  });

  it("with a question open they go to its follow-up", async () => {
    const open = makeConversation({ revs: REVS });
    queryClient.setQueryData(aiConversationKey(fixtureRef, null, "c1"), open);
    useUi.setState({
      asks: { [fixtureRef.locator]: { "": { ...EMPTY_ASK, open: "c1" } } },
    });
    show();
    await openBox();
    fireEvent.click(button("Add to question"));
    expect(asked()).toMatchObject({ open: "c1", drafts: { c1: { places: [LINES] } } });
  });

  it("a full question takes nothing, and the box stays", async () => {
    const places = Array.from({ length: 20 }, (_, at) => ({
      ...LINES,
      right: { from: at + 10, to: at + 10 },
    }));
    const full = { ...EMPTY_ASK, drafts: { "": { text: "", places, scope: "head" } } };
    useUi.setState({ asks: { [fixtureRef.locator]: { "": full } } });
    show();
    await openBox("Why?");
    fireEvent.click(button("Add to question"));
    expect((await screen.findByRole("alert")).textContent).toBe(
      "A question can have 20 places at most.",
    );
    expect(box()?.value).toBe("Why?");
    expect(asked()).toBe(full);
  });
});

describe("a range over removed and added markdown", () => {
  const target: ComposerTarget = {
    path: PATH,
    side: "RIGHT",
    line: 9,
    startLine: 4,
    startSide: "LEFT",
    rightStartLine: 7,
    leftEndLine: 6,
  };

  it("asks about both, whole", () => {
    expect(placeOfComposer({ ...target, revs: { ...REVS, leftCommit: null } })).toEqual({
      path: PATH,
      left: { from: 4, to: 6 },
      right: { from: 7, to: 9 },
      revs: REVS,
    });
    // One removed line, and one added.
    const { leftEndLine: _, rightStartLine: __, ...one } = target;
    expect(placeOfComposer(one)).toEqual({
      path: PATH,
      left: { from: 4, to: 4 },
      right: { from: 9, to: 9 },
    });
  });

  it("also from a draft of it that is opened again", async () => {
    const both = { ...target, line: 3, startLine: 1, rightStartLine: 2, leftEndLine: 2 };
    show();
    act(() => useUi.setState({ composer: both }));
    await waitFor(() => expect(box()).toBeTruthy());
    fireEvent.change(box()!, { target: { value: "Why?" } });
    fireEvent.blur(box()!);
    act(() => useUi.setState({ composer: null }));
    // As it is read after a reload.
    const { draftMeta, drafts: saved } = useUi.getState();
    act(() =>
      useUi.setState({
        draftMeta: asDraftMetaMap(JSON.parse(JSON.stringify(draftMeta)), saved) ?? {},
      }),
    );
    fireEvent.click(await screen.findByRole("button", { name: /Resume|Why\?/ }));
    fireEvent.click(await screen.findByRole("button", { name: "Ask AI" }));
    await waitFor(() => expect(starts()).toHaveLength(1));
    expect(starts()[0]).toMatchObject({
      question: "Why?",
      subject: {
        places: [{ path: PATH, left: { from: 1, to: 2 }, right: { from: 2, to: 3 }, revs: REVS }],
      },
    });
  });

  it("one on one side is about that side", () => {
    expect(placeOfComposer({ path: PATH, side: "LEFT", line: 3 })).toEqual({
      path: PATH,
      left: { from: 3, to: 3 },
    });
    expect(placeOfComposer({ path: PATH, side: "RIGHT", line: 5, startLine: 2 })).toEqual({
      path: PATH,
      right: { from: 2, to: 5 },
    });
  });
});
