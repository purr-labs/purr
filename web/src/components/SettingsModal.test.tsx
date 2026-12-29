import type { ReactElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  fireEvent,
  render as rtlRender,
  screen,
  waitFor,
  within,
  type RenderResult,
} from "@testing-library/react";
import type { GcResult, StoragePayload, StorageRepoStatus } from "@purr/api-types";

import { resetDismissStackForTests } from "../lib/dismissStack.ts";
import { readGlobal, resetUiState } from "../lib/uiState.ts";
import { setColorVisionPref, useColorVision } from "../colorVision.ts";
import { setIntralineStylePref, useIntralineStyle } from "../intralineStyle.ts";
import { setThemePref } from "../theme.ts";
import { queryClient } from "../queryClient.ts";
import { closeActiveModal, openExclusiveModal, useUi } from "../store.ts";
import { resetAccountRevisionForTests } from "../test/hosts.ts";
import { SettingsModal } from "./SettingsModal.tsx";

/** Same shape DiffPane.test.tsx's own `FakeFetch` uses, so `vi.fn<FakeFetch>()` keeps every call typed without `as`. */
type FakeFetch = (
  url: string,
  init?: RequestInit,
) => Promise<{ ok: boolean; json: () => Promise<unknown> }>;
type FetchCall = Parameters<FakeFetch>;

const FIXTURE_PAYLOAD: StoragePayload = {
  cacheDir: "/home/user/.cache/purr",
  stateDir: "/home/user/.local/state/purr",
  repos: [
    {
      id: "id of cli/cli",
      host: "github.com",
      canDownload: true,
      repo: "cli/cli",
      bytes: 84 * 1024 * 1024,
      lastUsedAt: null,
      protected: false,
      evictable: "idle",
      history: "full",
      deepenPercent: null,
    },
    {
      id: "id of octo/purr",
      host: "github.com",
      canDownload: true,
      repo: "octo/purr",
      bytes: 2 * 1024 * 1024,
      lastUsedAt: null,
      protected: true,
      evictable: "no",
      history: "full",
      deepenPercent: null,
    },
  ],
  totalBytes: 86 * 1024 * 1024,
  state: { files: 7, bytes: 1024, outboxFiles: 0 },
  policy: { idleDays: 30, maxBytes: 2 * 1024 * 1024 * 1024, history: "after-open" },
  lastRun: { at: "2026-09-02T18:59:00.000Z", freedBytes: 83 * 1024 * 1024, evicted: ["cli/cli"] },
  lastSweepAt: "2026-09-02T18:59:00.000Z",
};

const jsonResponse = (payload: unknown): { ok: boolean; json: () => Promise<unknown> } => ({
  ok: true,
  json: () => Promise.resolve(payload),
});

/** Parses a fetch call's JSON body — sent via `JSON.stringify`, same convention as DiffPane.test.tsx's `jsonCommentBody`. */
const jsonBody = (init: RequestInit | undefined): unknown => {
  if (typeof init?.body !== "string") throw new Error("expected a JSON string body");
  return JSON.parse(init.body);
};

/** Whether a parsed gc-request body asked for a dry run. */
const isDryRunRequest = (body: unknown): boolean =>
  typeof body === "object" && body !== null && "dryRun" in body && body.dryRun === true;

/** Same QueryClientProvider-wrapping shim as AssigneeStrip.test.tsx — SettingsStorage reads react-query. */
const render = (ui: ReactElement): RenderResult =>
  rtlRender(ui, {
    wrapper: ({ children }) => (
      <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    ),
  });

describe("SettingsModal", () => {
  let fetchSpy: ReturnType<typeof vi.fn<FakeFetch>>;

  beforeEach(() => {
    localStorage.clear();
    resetUiState();
    resetDismissStackForTests();
    setThemePref("system");
    setColorVisionPref("default");
    setIntralineStylePref("background");
    useUi.setState({
      activeModal: null,
      showKeybar: true,
      showDiscoveryHints: true,
      dismissedHints: [],
    });
    queryClient.clear();
    resetAccountRevisionForTests();
    fetchSpy = vi.fn<FakeFetch>((url) =>
      Promise.resolve(jsonResponse(url.endsWith("/api/storage") ? FIXTURE_PAYLOAD : {})),
    );
    vi.stubGlobal("fetch", fetchSpy);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("renders nothing when closed", () => {
    render(<SettingsModal />);
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("is a labelled, modal dialog when open", () => {
    useUi.setState({ activeModal: "settings" });
    render(<SettingsModal />);
    // `getByRole` with a `name` matches on the accessible name computed from
    // `aria-labelledby` — this fails to find anything if the dialog isn't
    // actually wired up to its heading.
    const dialog = screen.getByRole("dialog", { name: "Settings" });
    expect(dialog.getAttribute("aria-modal")).toBe("true");
    const versionRow = dialog.querySelector("[data-settings-version]");
    expect(versionRow?.textContent).toMatch(/^purr v\d+\.\d+\.\d+/);
  });

  it("moves focus into the dialog on open and restores it to the trigger on close", () => {
    // The opener is the STORE's job now (F1, third review pass:
    // `closeActiveModal`/`openExclusiveModal`, not a per-component
    // `document.activeElement` capture) — `openExclusiveModal` is what
    // records `trigger` as `modalOpener`, and `closeActiveModal` is what
    // restores it; a bare unmount (the OLD mechanism) no longer does.
    const trigger = document.createElement("button");
    trigger.textContent = "open settings";
    document.body.append(trigger);
    trigger.focus();
    expect(document.activeElement).toBe(trigger);

    openExclusiveModal("settings");
    render(<SettingsModal />);
    // Focus lands inside the dialog (its first focusable — the close button).
    expect(screen.getByRole("dialog").contains(document.activeElement)).toBe(true);

    closeActiveModal();
    expect(document.activeElement).toBe(trigger);
    trigger.remove();
  });

  it("traps Tab within the dialog, covering the Storage section's controls once they've loaded", async () => {
    useUi.setState({ activeModal: "settings" });
    render(<SettingsModal />);
    const dialog = screen.getByRole("dialog");
    // Wait for the Storage section's async payload so the trap's own walk of
    // focusable elements (below) actually includes its policy buttons and
    // "Clean up now" — not just Theme/Color vision, which render synchronously.
    await screen.findByText("Clean up now");
    const buttons = [...dialog.querySelectorAll("button")];
    expect(buttons.length).toBeGreaterThan(1);
    expect(buttons[buttons.length - 1]!.textContent).toBe("Never automatically");
    expect(buttons.some((button) => button.textContent === "Clean up now")).toBe(true);
    // …and the new policy row IS part of the walk.
    expect(buttons.some((button) => button.textContent === "After opening")).toBe(true);

    const first = within(dialog).getByRole("button", { name: "Close settings" });
    const last = within(dialog).getByRole("link", { name: "Third-party notices" });

    first.focus();
    fireEvent.keyDown(dialog, { key: "Tab", shiftKey: true });
    expect(document.activeElement).toBe(last);

    last.focus();
    fireEvent.keyDown(dialog, { key: "Tab" });
    expect(document.activeElement).toBe(first);
  });

  it("closes on Escape via the shared dismiss stack", () => {
    useUi.setState({ activeModal: "settings" });
    render(<SettingsModal />);
    expect(screen.getByRole("dialog")).toBeTruthy();
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", cancelable: true }));
    expect(useUi.getState().activeModal).toBeNull();
  });

  it("closes on the close button and on outside press", () => {
    useUi.setState({ activeModal: "settings" });
    const view = render(<SettingsModal />);
    fireEvent.click(
      within(screen.getByRole("dialog")).getByRole("button", { name: "Close settings" }),
    );
    expect(useUi.getState().activeModal).toBeNull();

    // No backdrop element exists (non-modal sheet); pressing outside the
    // popup dismisses via the dialog's outside-press handling instead.
    useUi.setState({ activeModal: "settings" });
    view.rerender(<SettingsModal />);
    expect(document.querySelector("[data-sheet-backdrop]")).toBeNull();
    fireEvent.pointerDown(document.body);
    fireEvent.click(document.body);
    expect(useUi.getState().activeModal).toBeNull();
  });

  it("holds the theme control (reusing ThemeToggle), the color-vision control, and the changed-words control", () => {
    useUi.setState({ activeModal: "settings" });
    render(<SettingsModal />);
    fireEvent.click(screen.getByLabelText("Dark"));
    expect(localStorage.getItem("purr.theme")).toBe("dark");

    const colorBlindBtn = screen.getByRole("button", { name: "Color blind" });
    expect(colorBlindBtn.getAttribute("aria-pressed")).toBe("false");
    fireEvent.click(colorBlindBtn);
    expect(useColorVision.getState().pref).toBe("colorblind");
    expect(colorBlindBtn.getAttribute("aria-pressed")).toBe("true");
    expect(screen.getByRole("button", { name: "Default" }).getAttribute("aria-pressed")).toBe(
      "false",
    );

    const outlineBtn = screen.getByRole("button", { name: "Outline" });
    const bgBtn = screen.getByRole("button", { name: "Background" });
    expect(bgBtn.getAttribute("aria-pressed")).toBe("true");
    expect(outlineBtn.getAttribute("aria-pressed")).toBe("false");
    fireEvent.click(outlineBtn);
    expect(useIntralineStyle.getState().pref).toBe("outline");
    expect(document.documentElement.dataset.intraline).toBe("outline");
    expect(outlineBtn.getAttribute("aria-pressed")).toBe("true");
    expect(bgBtn.getAttribute("aria-pressed")).toBe("false");
  });

  it("holds the theme family picker — both the light and dark swatch groups — below ThemeToggle", () => {
    useUi.setState({ activeModal: "settings" });
    render(<SettingsModal />);
    expect(screen.getByRole("group", { name: "Light theme" })).toBeTruthy();
    expect(screen.getByRole("group", { name: "Dark theme" })).toBeTruthy();
  });

  // #4: the Theme and Color vision segmented groups stretched to the
  // dialog's full width, their border running past the last button — each
  // group is now wrapped in a `.settings-toggle-row` flex row so the
  // group itself (a row child) sizes to its buttons, not the section's
  // full column width. See `styles.test.ts` for the CSS-side pin.
  it("wraps the theme, color-vision, and changed-words groups each in their own flex row", () => {
    useUi.setState({ activeModal: "settings" });
    render(<SettingsModal />);
    const dialog = screen.getByRole("dialog");
    const rows = dialog.querySelectorAll<HTMLElement>("[data-settings-toggle-row]");
    expect(rows).toHaveLength(3);
    expect(within(rows[0]!).getByRole("group", { name: "Theme" })).toBeTruthy();
    expect(within(rows[1]!).getByRole("group", { name: "Color vision" })).toBeTruthy();
    expect(within(rows[2]!).getByRole("group", { name: "Changed words" })).toBeTruthy();
    // The family picker's swatch grids are deliberately outside both rows.
    expect(dialog.querySelector("[data-settings-toggle-row] [data-theme-picker]")).toBeNull();
  });

  describe("Tab grouping section", () => {
    it("renders the auto-group by branch toggle and toggles state when clicked", () => {
      useUi.setState({ activeModal: "settings", autoGroupByBranch: true });
      render(<SettingsModal />);
      const toggle = screen.getByRole("button", {
        name: "Auto-group open PRs that share a branch",
      });
      expect(toggle.getAttribute("aria-pressed")).toBe("true");

      fireEvent.click(toggle);
      expect(useUi.getState().autoGroupByBranch).toBe(false);
      expect(toggle.getAttribute("aria-pressed")).toBe("false");
    });

    it("renders the auto-group by PR title toggle and toggles state when clicked", () => {
      useUi.setState({ activeModal: "settings", autoGroupByTitle: true });
      render(<SettingsModal />);
      const toggle = screen.getByRole("button", {
        name: "Auto-group open PRs that share a title",
      });
      expect(toggle.getAttribute("aria-pressed")).toBe("true");

      fireEvent.click(toggle);
      expect(useUi.getState().autoGroupByTitle).toBe(false);
      expect(toggle.getAttribute("aria-pressed")).toBe("false");
    });
  });

  describe("Keyboard & hints section", () => {
    it("renders the shortcut hint bar toggle and toggles showKeybar state and persistence", () => {
      useUi.setState({ activeModal: "settings", showKeybar: true });
      render(<SettingsModal />);
      const toggle = screen.getByRole("button", { name: "Show shortcut hint bar" });
      expect(toggle.getAttribute("aria-pressed")).toBe("true");

      fireEvent.click(toggle);
      expect(useUi.getState().showKeybar).toBe(false);
      expect(readGlobal().showKeybar).toBe(false);
      expect(toggle.getAttribute("aria-pressed")).toBe("false");

      fireEvent.click(toggle);
      expect(useUi.getState().showKeybar).toBe(true);
      expect(readGlobal().showKeybar).toBe(true);
      expect(toggle.getAttribute("aria-pressed")).toBe("true");
    });

    it("renders contextual workflow hints toggle and resets dismissed hints when clicked", () => {
      useUi.setState({
        activeModal: "settings",
        showDiscoveryHints: true,
        dismissedHints: ["commit-stepping", "inbox-queue"],
      });
      render(<SettingsModal />);

      expect(screen.getByRole("heading", { level: 3, name: "Keyboard & hints" })).toBeTruthy();

      const hintsToggle = screen.getByRole("button", { name: "Show contextual workflow hints" });
      expect(hintsToggle.getAttribute("aria-pressed")).toBe("true");

      const resetBtn = screen.getByRole("button", { name: "Reset dismissed hints" });
      fireEvent.click(resetBtn);
      expect(useUi.getState().dismissedHints).toEqual([]);
      expect(readGlobal().dismissedHints).toEqual([]);
      expect(screen.queryByRole("button", { name: "Reset dismissed hints" })).toBeNull();

      // Re-seed dismissed hints and verify turning off showDiscoveryHints hides reset button and persists
      act(() => {
        useUi.setState({ dismissedHints: ["rebase-carryover"] });
      });
      expect(screen.getByRole("button", { name: "Reset dismissed hints" })).toBeTruthy();

      fireEvent.click(hintsToggle);
      expect(useUi.getState().showDiscoveryHints).toBe(false);
      expect(readGlobal().showDiscoveryHints).toBe(false);
      expect(hintsToggle.getAttribute("aria-pressed")).toBe("false");
      expect(screen.queryByRole("button", { name: "Reset dismissed hints" })).toBeNull();

      fireEvent.click(hintsToggle);
      expect(useUi.getState().showDiscoveryHints).toBe(true);
      expect(readGlobal().showDiscoveryHints).toBe(true);
      expect(hintsToggle.getAttribute("aria-pressed")).toBe("true");
      expect(screen.getByRole("button", { name: "Reset dismissed hints" })).toBeTruthy();
    });
  });

  describe("Storage section", () => {
    it("renders the inventory line and the review-state line from the fetched payload", async () => {
      useUi.setState({ activeModal: "settings" });
      render(<SettingsModal />);
      await screen.findByText(/2 cached repositories · 86\.0 MB/);
      expect(screen.getByText(/\/home\/user\/\.cache\/purr/)).toBeTruthy();
      expect(screen.getByText(/last cleaned/)).toBeTruthy();
      expect(screen.getByText(/7 PRs · 1\.0 KB/)).toBeTruthy();
      expect(screen.getByText(/Cache cleanup deletes only cached repositories/)).toBeTruthy();
    });

    it("choosing an idle-days TTL PUTs the whole policy exactly once", async () => {
      useUi.setState({ activeModal: "settings" });
      render(<SettingsModal />);
      await screen.findByRole("group", { name: "Remove unused cached repositories after" });

      const putCalls = (): FetchCall[] =>
        fetchSpy.mock.calls.filter(([, init]) => init?.method === "PUT");

      fireEvent.click(screen.getByRole("button", { name: "90 days" }));
      await waitFor(() => expect(putCalls()).toHaveLength(1));
      const [url, init] = putCalls()[0]!;
      expect(url).toContain("/api/storage/policy");
      expect(jsonBody(init)).toEqual({
        idleDays: 90,
        maxBytes: 2 * 1024 * 1024 * 1024,
        history: "after-open",
      });
    });

    it("Clean up now issues a dry-run first, confirms, then applies", async () => {
      const dryRunResult: GcResult = {
        dryRun: true,
        evicted: [
          { id: "id of cli/cli", repo: "cli/cli", bytes: 84 * 1024 * 1024, reason: "idle" },
        ],
        kept: [],
        failed: [],
        freedBytes: 84 * 1024 * 1024,
      };
      const gcFetchSpy = vi.fn<FakeFetch>((url, init) => {
        if (url.endsWith("/api/storage/cleanup")) {
          const dryRun = isDryRunRequest(jsonBody(init));
          return Promise.resolve(
            jsonResponse(dryRun ? dryRunResult : { ...dryRunResult, dryRun: false }),
          );
        }
        return Promise.resolve(jsonResponse(url.endsWith("/api/storage") ? FIXTURE_PAYLOAD : {}));
      });
      vi.stubGlobal("fetch", gcFetchSpy);
      vi.stubGlobal(
        "confirm",
        vi.fn(() => true),
      );

      useUi.setState({ activeModal: "settings" });
      render(<SettingsModal />);
      const cleanUpButton = await screen.findByRole("button", { name: "Clean up now" });
      fireEvent.click(cleanUpButton);

      const gcCalls = (): FetchCall[] =>
        gcFetchSpy.mock.calls.filter(([url]) => url.endsWith("/api/storage/cleanup"));
      await waitFor(() => expect(gcCalls()).toHaveLength(2));
      const [, firstInit] = gcCalls()[0]!;
      const [, secondInit] = gcCalls()[1]!;
      expect(jsonBody(firstInit)).toEqual({ dryRun: true });
      // The apply call is explicit about dryRun (never a bare `{}` — a
      // missing body would be a silent real apply server-side) and passes
      // back exactly the confirmed repos from the FIRST call's own result,
      // never re-deriving them from a fresh plan the user never saw.
      expect(jsonBody(secondInit)).toEqual({ dryRun: false, ids: ["id of cli/cli"] });
      expect(confirm).toHaveBeenCalledWith(expect.stringContaining("cli/cli"));
    });

    it("Clean up now surfaces a partial failure — some removed, some not", async () => {
      const dryRunResult: GcResult = {
        dryRun: true,
        evicted: [
          { id: "id of cli/cli", repo: "cli/cli", bytes: 84 * 1024 * 1024, reason: "idle" },
          { id: "id of octo/busy", repo: "octo/busy", bytes: 1024, reason: "idle" },
        ],
        kept: [],
        failed: [],
        freedBytes: 84 * 1024 * 1024 + 1024,
      };
      const appliedResult: GcResult = {
        dryRun: false,
        evicted: [
          { id: "id of cli/cli", repo: "cli/cli", bytes: 84 * 1024 * 1024, reason: "idle" },
        ],
        kept: [],
        failed: [{ repo: "octo/busy", error: "EBUSY: resource busy", reason: "apply" }],
        freedBytes: 84 * 1024 * 1024,
      };
      const gcFetchSpy = vi.fn<FakeFetch>((url, init) => {
        if (url.endsWith("/api/storage/cleanup")) {
          const dryRun = isDryRunRequest(jsonBody(init));
          return Promise.resolve(jsonResponse(dryRun ? dryRunResult : appliedResult));
        }
        return Promise.resolve(jsonResponse(url.endsWith("/api/storage") ? FIXTURE_PAYLOAD : {}));
      });
      vi.stubGlobal("fetch", gcFetchSpy);
      vi.stubGlobal(
        "confirm",
        vi.fn(() => true),
      );
      const alertSpy = vi.fn();
      vi.stubGlobal("alert", alertSpy);

      useUi.setState({ activeModal: "settings" });
      render(<SettingsModal />);
      const cleanUpButton = await screen.findByRole("button", { name: "Clean up now" });
      fireEvent.click(cleanUpButton);

      await waitFor(() => expect(alertSpy).toHaveBeenCalled());
      expect(alertSpy).toHaveBeenCalledWith(expect.stringContaining("octo/busy"));
    });

    it("Clean up now never applies when the dry-run plan is declined", async () => {
      const dryRunResult: GcResult = {
        dryRun: true,
        evicted: [
          { id: "id of cli/cli", repo: "cli/cli", bytes: 84 * 1024 * 1024, reason: "idle" },
        ],
        kept: [],
        failed: [],
        freedBytes: 84 * 1024 * 1024,
      };
      const gcFetchSpy = vi.fn<FakeFetch>((url) =>
        Promise.resolve(
          jsonResponse(
            url.endsWith("/api/storage/cleanup")
              ? dryRunResult
              : url.endsWith("/api/storage")
                ? FIXTURE_PAYLOAD
                : {},
          ),
        ),
      );
      vi.stubGlobal("fetch", gcFetchSpy);
      vi.stubGlobal(
        "confirm",
        vi.fn(() => false),
      );

      useUi.setState({ activeModal: "settings" });
      render(<SettingsModal />);
      const cleanUpButton = await screen.findByRole("button", { name: "Clean up now" });
      fireEvent.click(cleanUpButton);

      await waitFor(() => expect(confirm).toHaveBeenCalled());
      const gcCalls = gcFetchSpy.mock.calls.filter(([url]) => url.endsWith("/api/storage/cleanup"));
      expect(gcCalls).toHaveLength(1); // declining the plan must never fire the real gc
    });
  });

  describe("Storage section: the Full history policy row and the per-repo list", () => {
    const shallowPayload = (overrides: Partial<StorageRepoStatus> = {}): StoragePayload => ({
      ...FIXTURE_PAYLOAD,
      repos: [
        {
          id: "id of acme/legacy",
          host: "github.com",
          canDownload: true,
          repo: "acme/legacy",
          bytes: 15 * 1024 * 1024,
          lastUsedAt: null,
          protected: false,
          evictable: "no",
          history: "shallow",
          deepenPercent: null,
          ...overrides,
        },
      ],
    });

    const serve = (payload: StoragePayload): void => {
      fetchSpy = vi.fn<FakeFetch>((url) =>
        Promise.resolve(jsonResponse(url.endsWith("/api/storage") ? payload : {})),
      );
      vi.stubGlobal("fetch", fetchSpy);
    };

    it("PUTs the whole policy with the chosen history mode, exactly once per click", async () => {
      useUi.setState({ activeModal: "settings" });
      render(<SettingsModal />);
      const putCalls = (): FetchCall[] =>
        fetchSpy.mock.calls.filter(([, init]) => init?.method === "PUT");
      const row = within(await screen.findByRole("group", { name: "Repository history" }));
      // The saved value is reflected, not guessed.
      expect(row.getByRole("button", { name: "After opening" }).getAttribute("aria-pressed")).toBe(
        "true",
      );
      fireEvent.click(row.getByRole("button", { name: "When needed" }));

      await waitFor(() => expect(putCalls().length).toBe(1));
      const [url, init] = putCalls()[0]!;
      expect(url).toContain("/api/storage/policy");
      expect(jsonBody(init)).toEqual({
        idleDays: 30,
        maxBytes: 2 * 1024 * 1024 * 1024,
        history: "on-demand",
      });
    });

    it("shows a downloading row with its percentage and refetches every 2s while the modal is open", async () => {
      vi.useFakeTimers();
      try {
        serve(shallowPayload({ history: "deepening", deepenPercent: 43 }));
        useUi.setState({ activeModal: "settings" });
        const view = render(<SettingsModal />);
        await vi.waitFor(() => expect(screen.getByText(/Downloading history/)).toBeTruthy());
        expect(screen.getByText(/· 43%/)).toBeTruthy();
        const inventoryCalls = (): number =>
          fetchSpy.mock.calls.filter(([url]) => url.endsWith("/api/storage")).length;
        const before = inventoryCalls();

        await vi.advanceTimersByTimeAsync(2_100);
        expect(inventoryCalls()).toBeGreaterThan(before);
        const afterOnePoll = inventoryCalls();

        // Closed, the whole section unmounts — so the poll stops with it.
        view.unmount();
        await vi.advanceTimersByTimeAsync(6_000);
        expect(inventoryCalls()).toBe(afterOnePoll);
      } finally {
        vi.useRealTimers();
      }
    });

    it("a shallow row's Download now POSTs the clone route and refetches the inventory", async () => {
      serve(shallowPayload());
      useUi.setState({ activeModal: "settings" });
      render(<SettingsModal />);
      await screen.findByText("acme/legacy");
      fireEvent.click(screen.getByText("PR commits only"));
      const button = await screen.findByRole("button", {
        name: "Download full history for acme/legacy",
      });
      fireEvent.click(button);
      await waitFor(() =>
        expect(
          fetchSpy.mock.calls.filter(
            ([url, init]) =>
              url === "/api/hosts/github.com/storage/clones/id%20of%20acme%2Flegacy/deepen" &&
              init?.method === "POST",
          ).length,
        ).toBe(1),
      );
      // The row is re-read after the action, so the state it shows is the
      // server's, never an optimistic guess.
      await waitFor(() =>
        expect(
          fetchSpy.mock.calls.filter(([url]) => url.endsWith("/api/storage")).length,
        ).toBeGreaterThan(1),
      );
    });

    it("a failed row offers Retry — the same request, under a different name", async () => {
      serve(shallowPayload({ history: "failed" }));
      useUi.setState({ activeModal: "settings" });
      render(<SettingsModal />);
      expect(await screen.findByText(/History download failed/)).toBeTruthy();
      fireEvent.click(screen.getByText("History download failed"));
      const button = await screen.findByRole("button", {
        name: "Retry history download for acme/legacy",
      });
      fireEvent.click(button);
      await waitFor(() =>
        expect(
          fetchSpy.mock.calls.some(
            ([url]) =>
              url === "/api/hosts/github.com/storage/clones/id%20of%20acme%2Flegacy/deepen",
          ),
        ).toBe(true),
      );
    });

    it("a rejected Download now is toasted, not swallowed", async () => {
      // `POST …/deepen` has real rejections: a cache slot that is not a clone
      // purr created (409), a clone evicted since the row was rendered (404), a
      // server with no downloads wired in (503). With no catch, the button just
      // stopped being busy and the row stayed as it was, which is
      // indistinguishable from a click that did nothing.
      serve(shallowPayload());
      fetchSpy = vi.fn<FakeFetch>((url, init) => {
        if (init?.method === "POST") {
          return Promise.resolve({
            ok: false,
            json: () =>
              Promise.resolve({
                error: "acme/legacy's cache slot is not a clone purr made",
                code: "clone_unmanaged",
              }),
          });
        }
        return Promise.resolve(jsonResponse(url.endsWith("/api/storage") ? shallowPayload() : {}));
      });
      vi.stubGlobal("fetch", fetchSpy);
      useUi.setState({ activeModal: "settings" });
      render(<SettingsModal />);
      await screen.findByText("acme/legacy");
      fireEvent.click(screen.getByText("PR commits only"));
      const downloadBtn = await screen.findByRole("button", {
        name: "Download full history for acme/legacy",
      });
      fireEvent.click(downloadBtn);
      await waitFor(() =>
        expect(useUi.getState().toast?.message).toMatch(
          /Couldn't start the download: .*not a clone purr/,
        ),
      );
      // And the button is usable again, rather than stuck busy.
      await waitFor(() => expect(downloadBtn.hasAttribute("disabled")).toBe(false));
    });

    it("says nothing about shallow-first against a server that has no history policy", async () => {
      // A new `web/dist` served by an OLD purr binary is a real pairing: that
      // server's saved policy has no `history` field at all, it clones the whole
      // repo up front, and both the toggle (nothing pressed) and the sentence
      // under it would be describing a different program.
      const oldServer = shallowPayload();
      // oxlint-disable-next-line no-unsafe-type-assertion -- deliberately models an OLD server's payload, which the wire type cannot express
      oldServer.policy = { idleDays: 30, maxBytes: 0 } as StoragePayload["policy"];
      serve(oldServer);
      useUi.setState({ activeModal: "settings" });
      render(<SettingsModal />);
      await screen.findByText("acme/legacy");
      expect(screen.queryByRole("group", { name: "Repository history" })).toBeNull();
      expect(screen.queryByText(/Full repository history is downloaded up front/)).toBeNull();
      // The knobs that server DOES have are untouched.
      expect(screen.getByRole("group", { name: "Cache size target" })).toBeTruthy();
    });

    it("a complete row offers no download action at all", async () => {
      serve(shallowPayload({ history: "full" }));
      useUi.setState({ activeModal: "settings" });
      render(<SettingsModal />);
      await screen.findByText("acme/legacy");
      fireEvent.click(screen.getByText("Full history available"));
      expect(screen.queryByRole("button", { name: /Download full history/ })).toBeNull();
      expect(screen.queryByRole("button", { name: /Retry history download/ })).toBeNull();
    });

    it("renders all five history states with informative summary copy", async () => {
      serve({
        ...FIXTURE_PAYLOAD,
        repos: [
          {
            ...shallowPayload().repos[0]!,
            id: "shallow",
            repo: "repo/shallow",
            history: "shallow",
          },
          { ...shallowPayload().repos[0]!, id: "full", repo: "repo/full", history: "full" },
          {
            ...shallowPayload().repos[0]!,
            id: "deepening",
            repo: "repo/deepening",
            history: "deepening",
            deepenPercent: 43,
          },
          { ...shallowPayload().repos[0]!, id: "failed", repo: "repo/failed", history: "failed" },
          { ...shallowPayload().repos[0]!, id: "large", repo: "repo/large", history: "large" },
        ],
      });
      useUi.setState({ activeModal: "settings" });
      render(<SettingsModal />);

      expect(await screen.findByText("PR commits only")).toBeTruthy();
      expect(screen.getByText("Full history available")).toBeTruthy();
      expect(screen.getByText(/Downloading history · 43%/)).toBeTruthy();
      expect(screen.getByText("History download failed")).toBeTruthy();
      expect(screen.getByText("Full history not downloaded · large repository")).toBeTruthy();
    });

    it("handles indeterminate download percentage when deepenPercent is null", async () => {
      serve(shallowPayload({ history: "deepening", deepenPercent: null }));
      useUi.setState({ activeModal: "settings" });
      render(<SettingsModal />);
      const text = await screen.findByText("Downloading history");
      expect(text).toBeTruthy();
      expect(screen.queryByText(/· %/)).toBeNull();
    });

    it("exposes Stop history download button outside collapsed disclosure with working cancel endpoint", async () => {
      serve(shallowPayload({ history: "deepening", deepenPercent: 25 }));
      useUi.setState({ activeModal: "settings" });
      render(<SettingsModal />);

      // Button is visible and outside the <details> summary
      const stopBtn = await screen.findByRole("button", {
        name: "Stop history download for acme/legacy",
      });
      expect(stopBtn).toBeTruthy();

      fireEvent.click(stopBtn);
      await waitFor(() =>
        expect(
          fetchSpy.mock.calls.some(
            ([url]) =>
              url === "/api/hosts/github.com/storage/clones/id%20of%20acme%2Flegacy/cancel",
          ),
        ).toBe(true),
      );
    });

    it("toasts an error when Stop history download fails", async () => {
      serve(shallowPayload({ history: "deepening", deepenPercent: 25 }));
      fetchSpy = vi.fn<FakeFetch>((url, init) => {
        if (init?.method === "POST" && url.endsWith("/cancel")) {
          return Promise.resolve({
            ok: false,
            json: () => Promise.resolve({ error: "Cannot stop download", code: "cancel_failed" }),
          });
        }
        return Promise.resolve(
          jsonResponse(
            url.endsWith("/api/storage")
              ? shallowPayload({ history: "deepening", deepenPercent: 25 })
              : {},
          ),
        );
      });
      vi.stubGlobal("fetch", fetchSpy);
      useUi.setState({ activeModal: "settings" });
      render(<SettingsModal />);

      const stopBtn = await screen.findByRole("button", {
        name: "Stop history download for acme/legacy",
      });
      fireEvent.click(stopBtn);
      await waitFor(() => expect(useUi.getState().toast?.message).toMatch(/Couldn't stop it/));
    });

    it("expanding and collapsing details never issues a fetch or download request", async () => {
      serve(shallowPayload());
      useUi.setState({ activeModal: "settings" });
      render(<SettingsModal />);
      await screen.findByText("acme/legacy");
      const initialFetchCount = fetchSpy.mock.calls.length;

      // Expand disclosure
      const summary = screen.getByText("PR commits only");
      fireEvent.click(summary);
      expect(fetchSpy.mock.calls.length).toBe(initialFetchCount);

      // Collapse disclosure
      fireEvent.click(summary);
      expect(fetchSpy.mock.calls.length).toBe(initialFetchCount);
    });

    it("displays 'Last use unknown' when lastUsedAt is null", async () => {
      serve(shallowPayload({ lastUsedAt: null }));
      useUi.setState({ activeModal: "settings" });
      render(<SettingsModal />);
      expect(await screen.findByText(/Last use unknown/)).toBeTruthy();
    });

    it("gives protected status precedence over evictable verdicts", async () => {
      serve(
        shallowPayload({
          protected: true,
          evictable: "idle",
        }),
      );
      useUi.setState({ activeModal: "settings" });
      render(<SettingsModal />);
      expect(await screen.findByText(/In use · kept/)).toBeTruthy();
    });

    it("displays server verdicts for evictable states accurately", async () => {
      serve({
        ...FIXTURE_PAYLOAD,
        repos: [
          {
            ...shallowPayload().repos[0]!,
            repo: "repo/idle",
            protected: false,
            evictable: "idle",
          },
          {
            ...shallowPayload().repos[0]!,
            repo: "repo/cap",
            protected: false,
            evictable: "over-cap",
          },
          { ...shallowPayload().repos[0]!, repo: "repo/all", protected: false, evictable: "all" },
          { ...shallowPayload().repos[0]!, repo: "repo/no", protected: false, evictable: "no" },
        ],
      });
      useUi.setState({ activeModal: "settings" });
      render(<SettingsModal />);

      expect(await screen.findByText(/Eligible for cleanup: idle/)).toBeTruthy();
      expect(screen.getByText(/Eligible for cleanup: over size target/)).toBeTruthy();
      expect(screen.getByText(/Eligible for cleanup$/)).toBeTruthy();
      expect(screen.getByText(/Kept under current policy/)).toBeTruthy();
    });

    it("displays 'No cached repositories.' when cache is empty", async () => {
      serve({
        ...FIXTURE_PAYLOAD,
        repos: [],
      });
      useUi.setState({ activeModal: "settings" });
      render(<SettingsModal />);
      expect(await screen.findByText("No cached repositories.")).toBeTruthy();
    });

    it("displays accurate explanations for all four history policy values", async () => {
      for (const policy of ["eager", "after-open", "on-demand", "never"] as const) {
        const payload = shallowPayload();
        payload.policy.history = policy;
        serve(payload);
        useUi.setState({ activeModal: "settings" });
        const { unmount } = render(<SettingsModal />);
        if (policy === "eager") {
          expect(
            await screen.findByText(/Full repository history is downloaded up front/),
          ).toBeTruthy();
        } else if (policy === "after-open") {
          expect(await screen.findByText(/downloads in the background afterwards/)).toBeTruthy();
        } else if (policy === "on-demand") {
          expect(
            await screen.findByText(/downloads when needed for blame or file history/),
          ).toBeTruthy();
        } else if (policy === "never") {
          expect(await screen.findByText(/History is never downloaded automatically/)).toBeTruthy();
        }
        unmount();
      }
    });
  });
});
