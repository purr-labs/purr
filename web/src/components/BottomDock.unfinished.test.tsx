import { QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { RabbitHoleAppearance, RabbitHolePayload } from "@purr/api-types";
import { plainQuery } from "@purr/search-query";

import * as actions from "../actions.ts";
import { resetDismissStackForTests } from "../lib/dismissStack.ts";
import { resolveDrafts } from "../lib/drafts.ts";
import { resetUiState } from "../lib/uiState.ts";
import { WebOriginContext } from "../queries/auth.ts";
import { diffKey, sessionKey } from "../queries.ts";
import { lineMapKey, rabbitHoleKey, searchKey } from "../queries/keys.ts";
import { queryClient } from "../queryClient.ts";
import {
  closeSearch,
  openLineComposer,
  openNoteForm,
  openRabbitHole,
  openSearch,
  openTab,
  updateSearch,
  useUi,
} from "../store.ts";
import {
  fixtureRef,
  makeCommit,
  makeFile,
  makeSearchResponse,
  makeSearchResult,
  makeSession,
  resetUi,
  testRef,
} from "../test/fixtures.tsx";
import {
  BASE_SEED,
  OFFLINE_INDICATOR_DIFF,
  ROOT_PARAMS,
  ROOT_PAYLOAD,
  seedQueryData,
  TOAST_PARAMS_FROM_162,
  TOAST_PAYLOAD,
} from "../test/rabbitHoleFixture.ts";
import { BottomDock } from "./BottomDock.tsx";
import { DraftSurfaceEditor } from "./DraftSurfaceEditor.tsx";

const CHANGED = "src/components/OfflineIndicator.tsx";
/** A commit whose files read as they do at head, one where they don't, and one with no blob ids. */
const SAME = "c1oid";
const OTHER = "c2oid";
const UNKNOWN = "c3oid";
const NEXT_HEAD = "head-sha-333";
const COMMENT_KEPT = `Unfinished comment on ${CHANGED}:159 kept in your unsent drafts`;

const headFiles = [makeFile(CHANGED, { status: "modified", blob: "verify-blob-111" })];
const session = (head = "head-sha-222"): ReturnType<typeof makeSession> =>
  makeSession({
    base: "base-sha-111",
    head,
    headFiles,
    commits: [SAME, OTHER, UNKNOWN].map((oid) =>
      makeCommit({
        oid,
        left: "base-sha-111",
        files:
          oid === OTHER
            ? [makeFile(CHANGED, { status: "modified", blob: "verify-blob-111-other" })]
            : headFiles,
      }),
    ),
  });

/** What the trace reads at another revision: the same rows, in the blobs `blob` names. */
const seedRevision = (
  scope: string,
  commit: string,
  blob: (at: string) => string | null = (at) => at,
): void => {
  const at = { commit, scope };
  const rabbit = (params: typeof ROOT_PARAMS, payload: RabbitHolePayload): void => {
    queryClient.setQueryData(rabbitHoleKey(fixtureRef, "unbound", { ...params, ...at }), {
      ...payload,
      blob: payload.blob === null ? null : blob(payload.blob),
    });
  };
  rabbit(ROOT_PARAMS, ROOT_PAYLOAD);
  rabbit(TOAST_PARAMS_FROM_162, TOAST_PAYLOAD);
  queryClient.setQueryData(diffKey(fixtureRef, "unbound", scope, CHANGED, 3, false), {
    ...OFFLINE_INDICATOR_DIFF,
    revs: { left: "base-sha-111", right: commit },
    files: OFFLINE_INDICATOR_DIFF.files.map((file) => ({
      ...file,
      newBlob: blob("verify-blob-111") ?? undefined,
    })),
  });
};

const tree = (): HTMLElement => screen.getByRole("tree", { name: "Value flow tree" });
const row = (key: string): HTMLElement =>
  document.querySelector<HTMLElement>(`[data-rabbit-appearance="${key}"]`)!;
const noteName = (): HTMLInputElement =>
  document.querySelector<HTMLInputElement>(
    '[data-rabbit-note-form] input, [data-note-form] input[placeholder^="Name"]',
  )!;
const ancestorDraft = (): HTMLTextAreaElement =>
  screen.getByRole<HTMLTextAreaElement>("textbox", { name: "Comment on changed PR ancestor" });
const ancestorSelect = (): HTMLSelectElement =>
  screen.getByRole<HTMLSelectElement>("combobox", { name: "Changed PR ancestor" });
const lineDraft = (): HTMLTextAreaElement =>
  document.querySelector<HTMLTextAreaElement>("[data-diff-slice] [data-comment-card] textarea")!;
const type = (field: HTMLElement, value: string): void => {
  act(() => field.focus());
  fireEvent.change(field, { target: { value } });
};
const pressOnTree = (key: string): void => void fireEvent.keyDown(tree(), { key });
const toScope = (scope: string): void => act(() => actions.switchScope(scope));

const selectChanged = async (): Promise<void> => {
  await waitFor(() => expect(row("app-159-1")).not.toBeNull());
  fireEvent.click(row("app-159-1"));
  await waitFor(() => expect(document.querySelector("[data-diff-slice]")).not.toBeNull());
};
const selectUntouched = async (): Promise<void> => {
  await waitFor(() => expect(row("app-162-1")).not.toBeNull());
  fireEvent.click(within(row("app-162-1")).getByRole("button", { name: "Expand hop" }));
  await waitFor(() => expect(row("toast-use")).not.toBeNull());
  fireEvent.click(row("toast-use"));
};
const openNote = async (select: () => Promise<void>): Promise<void> => {
  await select();
  pressOnTree("m");
  await waitFor(() => expect(noteName()).not.toBeNull());
};

let toasts: string[];
let stopToasts: () => void;

const renderTrace = async (): Promise<void> => {
  openRabbitHole(BASE_SEED);
  render(
    <QueryClientProvider client={queryClient}>
      <WebOriginContext.Provider value="https://github.com">
        <BottomDock />
      </WebOriginContext.Provider>
    </QueryClientProvider>,
  );
  await screen.findByRole("tree", { name: "Value flow tree" });
};

// The dock loads the trace lazily: loaded here, no test waits for the import.
beforeAll(async () => {
  await import("./RabbitHole.tsx");
});

beforeEach(() => {
  resetUiState();
  resetDismissStackForTests();
  queryClient.clear();
  resetUi({
    pr: fixtureRef,
    scope: "head",
    path: CHANGED,
    booted: true,
    rabbitHolePlacement: "dock",
    searchMode: "diff",
  });
  seedQueryData();
  queryClient.setQueryData(sessionKey(fixtureRef), session());
  seedRevision(SAME, SAME);
  seedRevision(OTHER, OTHER, (at) => `${at}-other`);
  seedRevision(UNKNOWN, UNKNOWN, () => null);
  seedRevision("head", NEXT_HEAD);
  toasts = [];
  stopToasts = useUi.subscribe((state, prev) => {
    if (state.toast !== null && state.toast !== prev.toast) toasts.push(state.toast.message);
  });
});

afterEach(() => {
  stopToasts();
  vi.restoreAllMocks();
  queryClient.clear();
});

describe.each([
  ["a row of the diff", selectChanged, `${CHANGED}:159`],
  ["a row of an untouched file", selectUntouched, "src/store.ts:3128"],
] as const)("a note typed on %s", (_name, select, place) => {
  it("comes back in every revision where the row reads the same, and only there", async () => {
    await renderTrace();
    await openNote(select);
    type(noteName(), "Check the banner");

    // Off to another revision by a search result, with the trace covered.
    queryClient.setQueryData(
      searchKey(fixtureRef, "unbound", {
        query: plainQuery("needle"),
        mode: "diff",
        ctx: 3,
        scope: SAME,
        include: "",
        exclude: "",
        hideWhitespace: false,
      }),
      makeSearchResponse([makeSearchResult({ path: CHANGED, line: 159, text: "needle" })]),
    );
    act(() => {
      openSearch();
      updateSearch({ query: "needle", scope: SAME, include: "" });
    });
    await waitFor(() => expect(document.querySelector("[data-search-result-text]")).not.toBeNull());
    fireEvent.keyDown(screen.getByPlaceholderText("Search…"), { key: "Enter" });
    await waitFor(() => expect(useUi.getState().scope).toBe(SAME));
    act(() => closeSearch());

    await waitFor(() => expect(row("app-159-2").getAttribute("aria-selected")).toBe("true"));
    expect(noteName()).toBeNull();
    expect(toasts.filter((text) => text.startsWith("Unfinished"))).toEqual([
      `Unfinished note kept on ${place}`,
    ]);

    await openNote(select);
    expect(noteName().value).toBe("Check the banner");
    for (const scope of [OTHER, UNKNOWN]) {
      toScope(scope);
      await openNote(select);
      expect([scope, noteName().value]).toEqual([scope, ""]);
    }
    toScope("head");
    await openNote(select);
    expect(noteName().value).toBe("Check the banner");
  });

  it("comes back after a refresh to a new head", async () => {
    await renderTrace();
    await openNote(select);
    type(noteName(), "Check the banner");
    act(() => void queryClient.setQueryData(sessionKey(fixtureRef), session(NEXT_HEAD)));
    await waitFor(() => expect(noteName()).toBeNull());
    expect(toasts).toEqual([`Unfinished note kept on ${place}`]);
    await openNote(select);
    expect(noteName().value).toBe("Check the banner");
  });

  it("is dropped by Escape and by Cancel, and says nothing", async () => {
    await renderTrace();
    await openNote(select);
    type(noteName(), "Check the banner");
    fireEvent.keyDown(noteName(), { key: "Escape" });
    expect(noteName()).toBeNull();
    pressOnTree("m");
    await waitFor(() => expect(noteName()).not.toBeNull());
    expect(noteName().value).toBe("");
    type(noteName(), "Check the banner");
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(useUi.getState().unfinishedNotes).toEqual({});
    toScope(SAME);
    expect(toasts).toEqual([]);
  });

  it("goes once it is saved, and stays when saving fails", async () => {
    const create = vi.spyOn(actions, "createNote").mockResolvedValue(undefined);
    await renderTrace();
    await openNote(select);
    type(noteName(), "Check the banner");
    fireEvent.click(screen.getByRole("button", { name: /^(Save|Add) note$/ }));
    expect(create.mock.calls[0]?.[2]).toBe("Check the banner");
    // Not saved yet, or never: the text is still there.
    expect(Object.values(useUi.getState().unfinishedNotes)).toEqual([
      { name: "Check the banner", body: "" },
    ]);
    act(() => create.mock.calls[0]?.[4]?.onSaved?.());
    expect(useUi.getState().unfinishedNotes).toEqual({});
  });
});

describe("a trace's forms", () => {
  it("keeps a note's text when another note opens in the diff", async () => {
    await renderTrace();
    await openNote(selectChanged);
    type(noteName(), "Check the banner");
    act(() => openNoteForm("RIGHT", 1, "src/other.ts"));
    act(() => useUi.setState({ noteForm: null }));
    pressOnTree("m");
    await waitFor(() => expect(noteName()).not.toBeNull());
    expect(noteName().value).toBe("Check the banner");
    expect(toasts).toEqual([]);
  });

  it("drops a saved note from the tab it was typed in, and only the text that was sent", async () => {
    const create = vi.spyOn(actions, "createNote").mockResolvedValue(undefined);
    await renderTrace();
    await openNote(selectUntouched);
    type(noteName(), "Check the banner");
    fireEvent.click(screen.getByRole("button", { name: "Save note" }));
    const saved = create.mock.calls[0]?.[4]?.onSaved;
    pressOnTree("m");
    type(noteName(), "Check the banner twice");
    act(() => saved?.());
    expect(noteName().value).toBe("Check the banner twice");

    fireEvent.click(screen.getByRole("button", { name: "Save note" }));
    act(() => openTab(testRef(2)));
    act(() => create.mock.calls[1]?.[4]?.onSaved?.());
    act(() => openTab(fixtureRef));
    expect(useUi.getState().unfinishedNotes).toEqual({});
  });

  it("opens a line comment only on the content it was typed on", async () => {
    await renderTrace();
    await selectChanged();
    pressOnTree("c");
    await waitFor(() => expect(lineDraft()).not.toBeNull());
    type(lineDraft(), "Why drop the old check?");
    toScope(OTHER);
    await selectChanged();
    expect(useUi.getState().composer).toBeNull();
    pressOnTree("c");
    await waitFor(() => expect(lineDraft()).not.toBeNull());
    expect(lineDraft().value).toBe("");
    expect(Object.values(useUi.getState().drafts)).toEqual(["Why drop the old check?"]);
    expect(toasts).toEqual([COMMENT_KEPT]);

    type(lineDraft(), "Another one here");
    act(() => lineDraft().blur());
    expect(Object.values(useUi.getState().drafts).toSorted()).toEqual([
      "Another one here",
      "Why drop the old check?",
    ]);

    toScope("head");
    await selectChanged();
    pressOnTree("c");
    await waitFor(() => expect(lineDraft()).not.toBeNull());
    expect(lineDraft().value).toBe("Why drop the old check?");
  });

  it("closes a line comment on a refresh to a new head, its text a draft", async () => {
    await renderTrace();
    await selectChanged();
    pressOnTree("c");
    await waitFor(() => expect(lineDraft()).not.toBeNull());
    type(lineDraft(), "Why drop the old check?");
    act(() => void queryClient.setQueryData(sessionKey(fixtureRef), session(NEXT_HEAD)));
    await waitFor(() => expect(useUi.getState().composer).toBeNull());
    expect(Object.values(useUi.getState().drafts)).toEqual(["Why drop the old check?"]);
    expect(toasts).toEqual([COMMENT_KEPT]);
  });

  it("says nothing of a line comment that had no text", async () => {
    await renderTrace();
    await selectChanged();
    pressOnTree("c");
    await waitFor(() => expect(lineDraft()).not.toBeNull());
    toScope(OTHER);
    expect(useUi.getState().composer).toBeNull();
    expect(toasts).toEqual([]);
  });

  it.each([
    ["left as it was", null],
    ["edited", "Why drop the old check? It guards the first sync."],
  ])("keeps a draft on its row when it is opened on another line and %s", async (_name, edit) => {
    seedRevision("head", "head-sha-222");
    // The other revision has three more lines above the row, so it reads as line 162 there.
    queryClient.setQueryData(
      lineMapKey(
        fixtureRef,
        "unbound",
        { rev: "head-sha-222", path: CHANGED },
        { rev: OTHER, path: CHANGED },
      ),
      {
        status: "mapped",
        hunks: [{ fromStart: 158, fromCount: 0, toStart: 159, toCount: 3 }],
      },
    );
    await renderTrace();
    await selectChanged();
    pressOnTree("c");
    await waitFor(() => expect(lineDraft()).not.toBeNull());
    type(lineDraft(), "Why drop the old check?");
    toScope(OTHER);
    const { drafts, draftMeta } = useUi.getState();
    const key = `line|${CHANGED}|RIGHT:159`;
    expect(draftMeta[key]?.revs?.right).toBe("head-sha-222");

    await waitFor(() => expect(row("app-162-1")).not.toBeNull());
    fireEvent.click(row("app-162-1"));
    await waitFor(() => expect(document.querySelector("[data-diff-slice]")).not.toBeNull());
    pressOnTree("c");
    await waitFor(() => expect(lineDraft()).not.toBeNull());
    expect(useUi.getState().composer).toMatchObject({ line: 162, draftKey: key });
    expect(lineDraft().value).toBe("Why drop the old check?");
    if (edit !== null) type(lineDraft(), edit);
    fireEvent.blur(lineDraft());
    act(() => useUi.setState({ composer: null }));
    const text = edit ?? "Why drop the old check?";
    expect(useUi.getState().drafts).toEqual({ ...drafts, [key]: text });
    expect(useUi.getState().draftMeta).toEqual(draftMeta);

    // On its row in both revisions, and nowhere else.
    pressOnTree("c");
    await waitFor(() => expect(lineDraft()).not.toBeNull());
    expect(lineDraft().value).toBe(text);
    await selectChanged();
    pressOnTree("c");
    await waitFor(() => expect(useUi.getState().composer?.line).toBe(159));
    expect(lineDraft().value).toBe("");
    toScope("head");
    await selectChanged();
    pressOnTree("c");
    await waitFor(() => expect(lineDraft()).not.toBeNull());
    expect(lineDraft().value).toBe(text);

    // From the drafts drawer, whatever the scope on screen.
    act(() => useUi.setState({ composer: null }));
    toScope(OTHER);
    const post = vi
      .spyOn(actions, "addCommentAt")
      .mockResolvedValue({ posted: true, closes: true });
    const ui = useUi.getState();
    const resolved = resolveDrafts(ui.drafts, undefined, session(), ui.scope, ui.draftMeta);
    expect(resolved).toHaveLength(1);
    const drawer = render(
      <QueryClientProvider client={queryClient}>
        <DraftSurfaceEditor resolved={resolved[0]!} onClose={() => {}} />
      </QueryClientProvider>,
    );
    fireEvent.click(drawer.getByRole("button", { name: "Add single comment" }));
    expect(post.mock.calls[0]).toEqual([
      expect.anything(),
      expect.objectContaining({
        path: CHANGED,
        side: "RIGHT",
        line: 159,
        revs: expect.objectContaining({ right: "head-sha-222" }),
      }),
      text,
      "single",
      "head",
    ]);
  });

  it("closes a line comment on a scope switch made while the trace isn't on screen", () => {
    openRabbitHole(BASE_SEED);
    openLineComposer("RIGHT", 159, CHANGED, "rabbit-hole");
    useUi.setState({ drafts: { [`line|${CHANGED}|RIGHT:159`]: "mine" } });
    toScope(OTHER);
    expect(useUi.getState().composer).toBeNull();
    expect(toasts).toEqual([COMMENT_KEPT]);
  });

  it("opens the row's comment button on the same draft its shortcut does", async () => {
    await renderTrace();
    await selectChanged();
    pressOnTree("c");
    await waitFor(() => expect(lineDraft()).not.toBeNull());
    type(lineDraft(), "Why drop the old check?");
    toScope(OTHER);
    await selectChanged();
    const host = document.querySelector(
      '[data-diff-slice] [data-action-host][data-action-side="RIGHT"][data-action-line="159"]',
    )!;
    fireEvent.pointerOver(host);
    fireEvent.click(await screen.findByRole("button", { name: "Comment on this line" }));
    await waitFor(() => expect(lineDraft()).not.toBeNull());
    expect(lineDraft().value).toBe("");
  });

  it("leaves the diff's own composer to the scope switch", async () => {
    await renderTrace();
    act(() => {
      openLineComposer("RIGHT", 159, CHANGED);
      useUi.setState({ drafts: { [`line|${CHANGED}|RIGHT:159`]: "mine" } });
    });
    toScope(OTHER);
    await selectChanged();
    expect(useUi.getState().composer).toMatchObject({ path: CHANGED, line: 159 });
  });
});

describe("a comment on a changed ancestor", () => {
  const changedApp = ROOT_PAYLOAD.appearances.find((app) => app.key === "app-162-1")!;
  const midApp = (footprint: RabbitHoleAppearance["diff"]["footprint"]): RabbitHoleAppearance => ({
    ...changedApp,
    key: "mid",
    line: 42,
    diff: { state: footprint.length > 0 ? "added" : "context", footprint },
    edges: [
      {
        ...changedApp.edges[0]!,
        id: "mid-leaf",
        destinationKey: "leaf",
        cursor: { path: "src/leaf.ts", line: 5, column: 1 },
      },
    ],
  });
  const MID: RabbitHolePayload = {
    ...ROOT_PAYLOAD,
    scopeKey: "mid",
    path: "src/sync/state.ts",
    blob: "mid-blob",
    appearances: [midApp([{ side: "RIGHT", start: 42, end: 42 }])],
    initialAppearanceIndex: 0,
  };
  const LEAF: RabbitHolePayload = {
    ...TOAST_PAYLOAD,
    scopeKey: "leaf",
    path: "src/leaf.ts",
    blob: "leaf-blob",
    appearances: [{ ...TOAST_PAYLOAD.appearances[0]!, key: "leaf", line: 5, edges: [] }],
    initialAppearanceIndex: 0,
  };
  const seedMid = (payload: RabbitHolePayload): void =>
    void queryClient.setQueryData(
      rabbitHoleKey(fixtureRef, "unbound", TOAST_PARAMS_FROM_162),
      payload,
    );

  const openOnLeaf = async (): Promise<void> => {
    fireEvent.click(row("leaf"));
    pressOnTree("c");
    await waitFor(() => expect(ancestorDraft()).not.toBeNull());
  };

  beforeEach(async () => {
    seedMid(MID);
    queryClient.setQueryData(
      rabbitHoleKey(fixtureRef, "unbound", {
        ...ROOT_PARAMS,
        path: "src/leaf.ts",
        line: 5,
        column: 1,
      }),
      LEAF,
    );
    await renderTrace();
    fireEvent.click(within(row("app-162-1")).getByRole("button", { name: "Expand hop" }));
    await waitFor(() => expect(row("mid")).not.toBeNull());
    fireEvent.click(within(row("mid")).getByRole("button", { name: "Expand hop" }));
    await waitFor(() => expect(row("leaf")).not.toBeNull());
  });

  it("comes back on the ancestor it was typed for, and only there", async () => {
    await openOnLeaf();
    const template = ancestorDraft().value;
    fireEvent.change(ancestorSelect(), { target: { value: "1" } });
    type(ancestorDraft(), "For the root");
    fireEvent.click(row("mid"));
    await openOnLeaf();
    expect(ancestorSelect().value).toBe("1");
    expect(ancestorDraft().value).toBe("For the root");
    fireEvent.change(ancestorSelect(), { target: { value: "0" } });
    expect(ancestorDraft().value).toBe(template);

    // Its ancestor leaves the trace: nothing offers the text on the other one.
    fireEvent.click(row("mid"));
    act(() => {
      queryClient.setQueryData(rabbitHoleKey(fixtureRef, "unbound", ROOT_PARAMS), {
        ...ROOT_PAYLOAD,
        appearances: ROOT_PAYLOAD.appearances.map((app) =>
          app.key === "app-162-1" ? { ...app, diff: { ...app.diff, footprint: [] } } : app,
        ),
      });
    });
    await openOnLeaf();
    expect(screen.queryByRole("combobox")).toBeNull();
    expect(ancestorDraft().value).toBe(template);
  });

  it("stays on the ancestor it is being written for while its text is cleared", async () => {
    await openOnLeaf();
    type(ancestorDraft(), "For the middle");
    fireEvent.change(ancestorSelect(), { target: { value: "1" } });
    type(ancestorDraft(), "For the root");
    fireEvent.change(ancestorSelect(), { target: { value: "0" } });
    type(ancestorDraft(), "");
    expect(ancestorSelect().value).toBe("0");
    expect(ancestorDraft().value).toBe("");
  });

  it("isn't unfinished while it is still the template", async () => {
    await openOnLeaf();
    const template = ancestorDraft().value;
    type(ancestorDraft(), `${template}x`);
    type(ancestorDraft(), template);
    expect(useUi.getState().unfinishedNotes).toEqual({});
  });

  it("says a comment was kept when the trace moves to another revision", async () => {
    await openOnLeaf();
    type(ancestorDraft(), "For the middle");
    toScope(SAME);
    expect(toasts).toEqual(["Unfinished comment kept on src/leaf.ts:5"]);
  });

  it("is dropped by Cancel, and once it is posted", async () => {
    const post = Promise.withResolvers<actions.CommentOutcome>();
    vi.spyOn(actions, "addCommentAt").mockReturnValue(post.promise);
    await openOnLeaf();
    type(ancestorDraft(), "For the middle");
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(useUi.getState().unfinishedNotes).toEqual({});

    await openOnLeaf();
    type(ancestorDraft(), "For the middle");
    fireEvent.click(screen.getByRole("button", { name: "Comment on state.ts:42" }));
    expect(Object.values(useUi.getState().unfinishedNotes)).toHaveLength(1);
    await act(async () => post.resolve({ posted: true, closes: true }));
    expect(useUi.getState().unfinishedNotes).toEqual({});
  });
});
