import { configure as configureTestingLibrary } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, screen, waitFor } from "@testing-library/react";

import { sessionKey } from "../queries.ts";
import { queryClient } from "../queryClient.ts";
import {
  emptyChurn,
  makeFile,
  makeNote,
  makeNotes,
  makeSession,
  renderWithData,
  resetUi,
} from "../test/fixtures.tsx";
import { useUi } from "../store.ts";
import { NotesPanel } from "./NotesPanel.tsx";

// Transient failures settle after the production quick-retry window.
configureTestingLibrary({ asyncUtilTimeout: 10_000 });
vi.setConfig({ testTimeout: 30_000 });

describe("NotesPanel", () => {
  beforeEach(() => {
    resetUi({ scope: "head", path: "src/widget.ts", booted: true, notesPanelOpen: true });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    queryClient.clear();
  });

  it("renders nothing when closed", () => {
    resetUi({ notesPanelOpen: false });
    renderWithData(<NotesPanel />, { notes: makeNotes([makeNote()]) });
    expect(screen.queryByText("Notes")).toBeNull();
  });

  it("lists every note with its resolved location", () => {
    renderWithData(<NotesPanel />, {
      notes: makeNotes([
        makeNote({ name: "revisit", resolved: { scope: "head", path: "src/widget.ts" } }),
      ]),
    });
    expect(screen.getByText("Notes")).toBeTruthy();
    expect(screen.getByText(/revisit/)).toBeTruthy();
    expect(screen.getByText(/src\/widget\.ts:3/)).toBeTruthy();
  });

  it("shows the empty-state copy when there are no notes", () => {
    renderWithData(<NotesPanel />, { notes: makeNotes([]) });
    expect(screen.getByText("No notes yet — note a line from the diff gutter.")).toBeTruthy();
  });

  it("shows an error message when the notes query fails", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(() => Promise.resolve({ ok: false, json: () => Promise.resolve({ error: "kaboom" }) })),
    );
    renderWithData(<NotesPanel />);
    expect(await screen.findByText("Could not load notes")).toBeTruthy();
  });

  it("shows a stale badge and disables the jump for an unresolved note", () => {
    renderWithData(<NotesPanel />, { notes: makeNotes([makeNote({ resolved: null })]) });
    expect(screen.getByText("stale")).toBeTruthy();
    const button = screen.getByRole("button", { name: /revisit/ });
    expect(button.hasAttribute("disabled")).toBe(true);
  });

  it("clicking a resolved note switches scope, selects the file, and focuses+flashes the line", () => {
    // The commit's blob for src/widget.ts genuinely differs from head's, so
    // the note — keyed to the commit's blob — is NOT visible at head and a
    // scope switch is the only way to reach it (unlike the "stays put"
    // test below, where the same blob is visible in both scopes).
    const session = makeSession({
      headFiles: [makeFile("src/widget.ts", { blob: "head-blob" })],
      commits: [
        {
          oid: "c1oid",
          short: "c1oid00",
          author: "octocat",
          date: "2026-08-30",
          subject: "add widget core",
          body: "",
          files: [makeFile("src/widget.ts", { blob: "commit-blob" })],
          reviewedCount: 0,
          fileCount: 1,
          mode: "shown" as const,
          checks: null,
          left: "parent",
          baseline: "exact" as const,
          resolution: "fixture-exact",
          churn: emptyChurn,
        },
      ],
    });
    // `jumpToNote` (actions.ts) reads the session off the actions module's
    // own query-client singleton for `expandAncestors`, independently of the
    // per-test client `renderWithData` seeds for the render tree.
    queryClient.setQueryData(sessionKey({ owner: "octo", repo: "purr", number: 7 }), session);
    const note = makeNote({
      name: "old spot",
      side: "LEFT",
      line: 5,
      blobSha: "commit-blob",
      resolved: { scope: "c1oid", path: "src/widget.ts" },
    });
    renderWithData(<NotesPanel />, { session, notes: makeNotes([note]) });
    fireEvent.click(screen.getByRole("button", { name: /old spot/ }));

    expect(useUi.getState().scope).toBe("c1oid");
    expect(useUi.getState().path).toBe("src/widget.ts");
    expect(useUi.getState().focusLine).toBe("LEFT:5");
    expect(useUi.getState().flashLine).toBe("LEFT:5");
    expect(useUi.getState().notesPanelOpen).toBe(false);
  });

  it("ctrl-clicking a resolved note opens it in a new split panel instead of the active one", () => {
    const session = makeSession({
      headFiles: [makeFile("src/widget.ts", { blob: "head-blob" }), makeFile("src/other.ts")],
    });
    queryClient.setQueryData(sessionKey({ owner: "octo", repo: "purr", number: 7 }), session);
    resetUi({
      scope: "head",
      path: "src/other.ts",
      booted: true,
      notesPanelOpen: true,
    });
    const note = makeNote({
      name: "split target",
      side: "RIGHT",
      line: 4,
      blobSha: "head-blob",
      resolved: { scope: "head", path: "src/widget.ts" },
    });
    renderWithData(<NotesPanel />, { session, notes: makeNotes([note]) });
    const before = useUi.getState().panels.panels.length;
    fireEvent.click(screen.getByRole("button", { name: /split target/ }), { ctrlKey: true });

    const state = useUi.getState();
    expect(state.panels.panels.length).toBe(before + 1);
    const active = state.panels.panels.find((panel) => panel.id === state.panels.active);
    expect(active?.path).toBe("src/widget.ts");
    expect(state.path).toBe("src/widget.ts");
    expect(state.focusLine).toBe("RIGHT:4");
    expect(state.flashLine).toBe("RIGHT:4");
  });

  it("middle-clicking a resolved note also opens it in a new split panel", () => {
    const session = makeSession({
      headFiles: [makeFile("src/widget.ts", { blob: "head-blob" }), makeFile("src/other.ts")],
    });
    queryClient.setQueryData(sessionKey({ owner: "octo", repo: "purr", number: 7 }), session);
    resetUi({
      scope: "head",
      path: "src/other.ts",
      booted: true,
      notesPanelOpen: true,
    });
    const note = makeNote({
      name: "middle target",
      side: "LEFT",
      line: 2,
      blobSha: "head-blob",
      resolved: { scope: "head", path: "src/widget.ts" },
    });
    renderWithData(<NotesPanel />, { session, notes: makeNotes([note]) });
    const before = useUi.getState().panels.panels.length;
    fireEvent(
      screen.getByRole("button", { name: /middle target/ }),
      new MouseEvent("auxclick", { bubbles: true, button: 1 }),
    );

    const state = useUi.getState();
    expect(state.panels.panels.length).toBe(before + 1);
    expect(state.path).toBe("src/widget.ts");
    expect(state.flashLine).toBe("LEFT:2");
  });

  it("a ctrl+right-click (auxclick, button 2) on a jump button does not open a split", () => {
    const session = makeSession({
      headFiles: [makeFile("src/widget.ts", { blob: "head-blob" }), makeFile("src/other.ts")],
    });
    queryClient.setQueryData(sessionKey({ owner: "octo", repo: "purr", number: 7 }), session);
    resetUi({ scope: "head", path: "src/other.ts", booted: true, notesPanelOpen: true });
    const note = makeNote({
      name: "context menu target",
      side: "LEFT",
      line: 2,
      blobSha: "head-blob",
      resolved: { scope: "head", path: "src/widget.ts" },
    });
    renderWithData(<NotesPanel />, { session, notes: makeNotes([note]) });
    const before = useUi.getState().panels.panels.length;
    fireEvent(
      screen.getByRole("button", { name: /context menu target/ }),
      new MouseEvent("auxclick", { bubbles: true, button: 2, ctrlKey: true }),
    );
    expect(useUi.getState().panels.panels.length).toBe(before);
    expect(useUi.getState().path).toBe("src/other.ts");
  });

  it("clicking a note whose blob is ALSO visible in the current scope stays put rather than switching scope", () => {
    // Same blob at both head and the commit — `resolved` (which prefers
    // head) says "head", but the panel is opened while a commit scope is
    // already active and showing that very blob; the jump must not yank the
    // user to head when the line they're looking at already has it.
    const session = makeSession({
      headFiles: [makeFile("src/widget.ts", { blob: "shared-blob" })],
      commits: [
        {
          oid: "c1oid",
          short: "c1oid00",
          author: "octocat",
          date: "2026-08-30",
          subject: "add widget core",
          body: "",
          files: [makeFile("src/widget.ts", { blob: "shared-blob" })],
          reviewedCount: 0,
          fileCount: 1,
          mode: "shown" as const,
          checks: null,
          left: "parent",
          baseline: "exact" as const,
          resolution: "fixture-exact",
          churn: emptyChurn,
        },
      ],
    });
    queryClient.setQueryData(sessionKey({ owner: "octo", repo: "purr", number: 7 }), session);
    resetUi({ scope: "c1oid", path: "src/widget.ts", booted: true, notesPanelOpen: true });
    const note = makeNote({
      name: "shared spot",
      side: "RIGHT",
      line: 8,
      blobSha: "shared-blob",
      resolved: { scope: "head", path: "src/widget.ts" },
    });
    renderWithData(<NotesPanel />, { session, notes: makeNotes([note]) });
    fireEvent.click(screen.getByRole("button", { name: /shared spot/ }));

    expect(useUi.getState().scope).toBe("c1oid");
    expect(useUi.getState().path).toBe("src/widget.ts");
    expect(useUi.getState().focusLine).toBe("RIGHT:8");
  });

  it("a stale note's jump button is disabled, so clicking it changes nothing", () => {
    const note = makeNote({ resolved: null });
    renderWithData(<NotesPanel />, { notes: makeNotes([note]) });
    const button = screen.getByRole("button", { name: /revisit/ });
    fireEvent.click(button);
    // Disabled buttons don't fire onClick in the DOM; state is untouched.
    expect(useUi.getState().notesPanelOpen).toBe(true);
  });

  it("deleting a note from the panel calls through to the DELETE route", async () => {
    const note = makeNote();
    const fetchSpy = vi.fn(() =>
      Promise.resolve({ ok: true, json: () => Promise.resolve(makeNotes([])) }),
    );
    vi.stubGlobal("fetch", fetchSpy);
    renderWithData(<NotesPanel />, { notes: makeNotes([note]) });
    fireEvent.click(screen.getByText("Delete"));
    await waitFor(() =>
      expect(fetchSpy).toHaveBeenCalledWith(
        expect.stringContaining(`/notes/${note.id}`),
        expect.objectContaining({ method: "DELETE" }),
      ),
    );
  });

  it("double-clicking Delete issues one DELETE, with both row actions pending", async () => {
    const note = makeNote();
    const fetchSpy = vi.fn(() => new Promise(() => {}));
    vi.stubGlobal("fetch", fetchSpy);
    renderWithData(<NotesPanel />, { notes: makeNotes([note]) });
    const remove = screen.getByText("Delete");
    fireEvent.click(remove);
    fireEvent.click(remove);
    // Rename and delete share this row's key, so Edit goes inert with it.
    await waitFor(() => expect(screen.getByText("Working…")).toBeTruthy());
    // The progressive button text lives in a `<span>` (`ButtonProgress`, see
    // components/Spinner.tsx) so the button's own `disabled` attribute is
    // one level up from the matched text node.
    expect(screen.getByText("Saving…").closest("button")?.hasAttribute("disabled")).toBe(true);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it("supports Enter to save and Escape to cancel inside NoteEditor without closing NotesPanel", async () => {
    const note = makeNote({ name: "initial", note: "old body" });
    const fetchSpy = vi.fn(() =>
      Promise.resolve({
        ok: true,
        json: () => Promise.resolve(makeNotes([{ ...note, name: "renamed" }])),
      }),
    );
    vi.stubGlobal("fetch", fetchSpy);
    renderWithData(<NotesPanel />, { notes: makeNotes([note]) });

    // Escape cancels editing while keeping NotesPanel open
    fireEvent.click(screen.getByText("Edit"));
    const nameInput = screen.getByPlaceholderText("Name");
    fireEvent.change(nameInput, { target: { value: "discarded" } });
    fireEvent.keyDown(nameInput, { key: "Escape" });
    expect(screen.queryByPlaceholderText("Name")).toBeNull();
    expect(useUi.getState().notesPanelOpen).toBe(true);
    expect(fetchSpy).not.toHaveBeenCalled();

    // Enter saves the edited note
    fireEvent.click(screen.getByText("Edit"));
    const nameInput2 = screen.getByPlaceholderText("Name");
    fireEvent.change(nameInput2, { target: { value: "renamed" } });
    fireEvent.keyDown(nameInput2, { key: "Enter" });
    await waitFor(() =>
      expect(fetchSpy).toHaveBeenCalledWith(
        expect.stringContaining(`/notes/${note.id}`),
        expect.objectContaining({ method: "PATCH" }),
      ),
    );
  });
});
