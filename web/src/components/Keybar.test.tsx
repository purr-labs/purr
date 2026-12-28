import type { ReactElement } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render as rtlRender, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { AuthPayload } from "@purr/api-types";

import { undoLastReview } from "../actions.ts";
import { removedLineKey } from "../lib/removals.ts";
import { keybarItems, shortcutText } from "../lib/shortcuts.ts";
import { readGlobal, resetUiState } from "../lib/uiState.ts";
import { resetUndoStack } from "../lib/undoStack.ts";
import { resetUndoIntentToken } from "../lib/undoToken.ts";
import { authKey } from "../queries.ts";
import { useUi } from "../store.ts";
import { fixtureRef, resetUi, GITHUB_CAPABILITIES } from "../test/fixtures.tsx";
import { Keybar } from "./Keybar.tsx";
import { Toast } from "./Toast.tsx";

const SIGNED_IN_AUTH: AuthPayload = {
  revision: "rev-1",
  capabilities: GITHUB_CAPABILITIES,
  state: "signed-in",
  reason: null,
  source: "app",
  host: "github.com",
  webOrigin: "https://github.com",
  login: "octocat",
  credentialStorage: null,
  device: null,
  appAvailable: true,
  identities: [],
  confirmed: true,
};

const SIGNED_OUT_AUTH: AuthPayload = {
  revision: "rev-1",
  capabilities: GITHUB_CAPABILITIES,
  state: "signed-out",
  reason: "none",
  source: null,
  host: "github.com",
  webOrigin: "https://github.com",
  login: null,
  credentialStorage: null,
  device: null,
  appAvailable: true,
  identities: [],
  confirmed: true,
};

const makeClient = (auth: AuthPayload = SIGNED_IN_AUTH): QueryClient => {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity, gcTime: Infinity } },
  });
  client.setQueryData(authKey(), auth);
  return client;
};

const renderWithClient = (
  ui: ReactElement,
  client: QueryClient = makeClient(),
): ReturnType<typeof rtlRender> =>
  rtlRender(<QueryClientProvider client={client}>{ui}</QueryClientProvider>);

const getKeybar = (): HTMLElement => screen.getByLabelText("Keyboard shortcut hints");

describe("Keybar", () => {
  beforeEach(() => {
    resetUiState();
    resetUndoStack();
    resetUndoIntentToken();
    resetUi({
      pr: null,
      activeCommit: null,
      activeModal: null,
      showKeybar: true,
      guideSeen: false,
      lineSelection: null,
      inspector: { open: false, tab: "convo" },
      toast: null,
    });
  });

  afterEach(() => {
    resetUndoStack();
    resetUndoIntentToken();
  });

  it("renders Dashboard items on Landing", () => {
    renderWithClient(<Keybar />);
    const bar = getKeybar();
    expect(bar.querySelector("[data-keybar-context]")?.textContent).toBe("Dashboard");

    for (const item of keybarItems("browse")) {
      expect(within(bar).getByText(item.label)).toBeTruthy();
      for (const key of item.keys) {
        expect(within(bar).getAllByText(key).length).toBeGreaterThan(0);
      }
    }
  });

  it("renders Diff items on an open PR", () => {
    resetUi({
      pr: fixtureRef,
      activeCommit: null,
      activeModal: null,
      lineSelection: null,
      inspector: { open: false, tab: "convo" },
      showKeybar: true,
    });
    renderWithClient(<Keybar />);
    const bar = getKeybar();
    expect(bar.querySelector("[data-keybar-context]")?.textContent).toBe("Diff");

    for (const item of keybarItems("diff")) {
      expect(within(bar).getByText(item.label)).toBeTruthy();
    }
  });

  it("renders Selection items when lineSelection is set", () => {
    resetUi({
      pr: fixtureRef,
      activeCommit: null,
      activeModal: null,
      lineSelection: { path: "src/widget.ts", side: "RIGHT", anchor: 3, head: 6 },
      inspector: { open: false, tab: "convo" },
      showKeybar: true,
    });
    renderWithClient(<Keybar />);
    const bar = getKeybar();
    expect(bar.querySelector("[data-keybar-context]")?.textContent).toBe("Selection");

    for (const item of keybarItems("diffSelection")) {
      expect(within(bar).getByText(item.label)).toBeTruthy();
    }
  });

  it("says that the hunk key marks the removal the reader is on", () => {
    resetUi({
      pr: fixtureRef,
      path: "src/widget.ts",
      focusLine: removedLineKey("r1", "RIGHT:3", 1),
      lineSelection: null,
      inspector: { open: false, tab: "convo" },
      showKeybar: true,
    });
    renderWithClient(<Keybar />);
    const bar = getKeybar();
    expect(bar.textContent).toContain("Mark file");
    expect(bar.textContent).toContain("removal");
    expect(bar.textContent).not.toContain("hunk");
    act(() => useUi.setState({ focusLine: "RIGHT:3" }));
    expect(bar.textContent).toContain("hunk");
    expect(bar.textContent).not.toContain("removal");
  });

  it("offers no comment or note on a selection of removed lines", () => {
    resetUi({
      pr: fixtureRef,
      activeCommit: null,
      activeModal: null,
      lineSelection: {
        path: "src/widget.ts",
        side: "RIGHT",
        anchor: 3,
        head: 6,
        removal: { id: "r1", version: "1" },
      },
      focusLine: removedLineKey("r1", "RIGHT:3", 6),
      inspector: { open: false, tab: "convo" },
      showKeybar: true,
    });
    renderWithClient(<Keybar />);
    const bar = getKeybar();
    expect(bar.querySelector("[data-keybar-context]")?.textContent).toBe("Selection");
    expect(within(bar).getByText("Mark range")).toBeTruthy();
    expect(within(bar).queryByText("Comment")).toBeNull();
    expect(within(bar).queryByText("Note")).toBeNull();
  });

  it("renders Inbox items when Inbox tab is active or [data-inbox-panel] has focus", () => {
    resetUi({
      pr: fixtureRef,
      activeCommit: null,
      activeModal: null,
      inspector: { open: true, tab: "inbox" },
      showKeybar: true,
    });
    renderWithClient(<Keybar />);
    const bar = getKeybar();
    expect(bar.querySelector("[data-keybar-context]")?.textContent).toBe("Inbox");

    for (const item of keybarItems("inbox")) {
      expect(within(bar).getByText(item.label)).toBeTruthy();
    }

    // Also tracks focus entering/leaving [data-inbox-panel] when inspector is open on another tab
    act(() => {
      useUi.setState({ inspector: { open: true, tab: "convo" } });
    });
    expect(bar.querySelector("[data-keybar-context]")?.textContent).toBe("Diff");

    const inboxPanel = document.createElement("div");
    inboxPanel.setAttribute("data-inbox-panel", "");
    const inboxButton = document.createElement("button");
    inboxButton.textContent = "thread";
    inboxPanel.appendChild(inboxButton);
    document.body.appendChild(inboxPanel);

    try {
      act(() => {
        inboxButton.focus();
        inboxButton.dispatchEvent(new FocusEvent("focusin", { bubbles: true }));
      });
      expect(bar.querySelector("[data-keybar-context]")?.textContent).toBe("Inbox");

      act(() => {
        document.body.dispatchEvent(new FocusEvent("focusin", { bubbles: true }));
      });
      expect(bar.querySelector("[data-keybar-context]")?.textContent).toBe("Diff");
    } finally {
      inboxPanel.remove();
    }
  });

  it("renders Commit items when activeCommit is set", () => {
    resetUi({
      pr: fixtureRef,
      activeCommit: { repoPath: "octo/purr", oid: "abc1234", tab: "tab-1" },
      activeModal: null,
      showKeybar: true,
    });
    renderWithClient(<Keybar />);
    const bar = getKeybar();
    expect(bar.querySelector("[data-keybar-context]")?.textContent).toBe("Commit");

    for (const item of keybarItems("commit")) {
      expect(within(bar).getByText(item.label)).toBeTruthy();
    }
  });

  it("renders Help items when activeModal is help", () => {
    resetUi({
      pr: fixtureRef,
      activeModal: "help",
      showKeybar: true,
    });
    renderWithClient(<Keybar />);
    const bar = getKeybar();
    expect(bar.querySelector("[data-keybar-context]")?.textContent).toBe("Help");

    for (const item of keybarItems("help")) {
      expect(within(bar).getByText(item.label)).toBeTruthy();
    }
  });

  it("is hidden when showKeybar is false or when signed out", () => {
    const view = renderWithClient(<Keybar />);
    expect(document.querySelector("[data-keybar]")).not.toBeNull();

    act(() => {
      useUi.setState({ showKeybar: false });
    });
    expect(document.querySelector("[data-keybar]")).toBeNull();

    act(() => {
      useUi.setState({ showKeybar: true });
    });
    expect(document.querySelector("[data-keybar]")).not.toBeNull();

    view.unmount();
    renderWithClient(<Keybar />, makeClient(SIGNED_OUT_AUTH));
    expect(document.querySelector("[data-keybar]")).toBeNull();
  });

  it("clicking Commands opens the Command Palette and clicking Filter focuses the dashboard filter", () => {
    const filterInput = document.createElement("input");
    filterInput.setAttribute("aria-label", "Filter visible pull requests");
    document.body.appendChild(filterInput);

    try {
      renderWithClient(<Keybar />);
      fireEvent.click(screen.getByRole("button", { name: "Filter" }));
      expect(document.activeElement).toBe(filterInput);

      fireEvent.click(screen.getByRole("button", { name: "Commands" }));
      expect(useUi.getState().activeModal).toBe("selector");
      expect(useUi.getState().selectorInitialQuery).toBe("> ");
    } finally {
      filterInput.remove();
    }
  });

  it("clicking Guide & keys opens Help on the guide tab for first-run users, or Help directly once seen", () => {
    renderWithClient(<Keybar />);
    const guideBtn = screen.getByRole("button", { name: "Guide & keys" });
    expect(guideBtn.textContent).toContain(shortcutText("global.help"));

    fireEvent.click(guideBtn);
    expect(useUi.getState().activeModal).toBe("help");
    expect(useUi.getState().helpInitialTab).toBe("guide");

    act(() => {
      useUi.setState({ activeModal: null, helpInitialTab: null, guideSeen: true });
    });
    fireEvent.click(screen.getByRole("button", { name: "Guide & keys" }));
    expect(useUi.getState().activeModal).toBe("help");
    expect(useUi.getState().helpInitialTab).toBeNull();
  });

  it("prevents mousedown from stealing focus from the workspace onto Keybar buttons", () => {
    const paneFocus = document.createElement("div");
    paneFocus.tabIndex = 0;
    document.body.appendChild(paneFocus);
    try {
      paneFocus.focus();
      expect(document.activeElement).toBe(paneFocus);

      resetUi({
        pr: fixtureRef,
        activeCommit: null,
        activeModal: null,
        showKeybar: true,
      });
      renderWithClient(<Keybar />);

      const markBtn = screen.getByRole("button", { name: "Mark file" });
      const ev = new MouseEvent("mousedown", { bubbles: true, cancelable: true });
      markBtn.dispatchEvent(ev);
      expect(ev.defaultPrevented).toBe(true);
      expect(document.activeElement).toBe(paneFocus);
    } finally {
      paneFocus.remove();
    }
  });

  it("hides the Keybar on dismiss, persists showKeybar=false, and offers Undo via toast and u", async () => {
    renderWithClient(
      <>
        <Keybar />
        <Toast />
      </>,
    );

    fireEvent.click(screen.getByRole("button", { name: "Hide shortcut bar" }));

    expect(useUi.getState().showKeybar).toBe(false);
    expect(readGlobal().showKeybar).toBe(false);
    expect(document.querySelector("[data-keybar]")).toBeNull();

    const status = screen.getByRole("status");
    expect(status.textContent).toContain("Shortcut bar hidden — re-enable in Settings");
    const undoBtn = within(status).getByRole("button", { name: "Undo" });
    fireEvent.click(undoBtn);

    expect(useUi.getState().showKeybar).toBe(true);
    expect(readGlobal().showKeybar).toBe(true);
    expect(document.querySelector("[data-keybar]")).not.toBeNull();

    // Also works via the universal u undo stack when inside a PR
    act(() => {
      useUi.setState({ pr: fixtureRef });
    });
    fireEvent.click(screen.getByRole("button", { name: "Hide shortcut bar" }));
    expect(useUi.getState().showKeybar).toBe(false);

    await act(async () => {
      await undoLastReview();
    });
    expect(useUi.getState().showKeybar).toBe(true);
    expect(document.querySelector("[data-keybar]")).not.toBeNull();
  });
});
