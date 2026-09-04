import type { ReactElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { QueryClientProvider } from "@tanstack/react-query";
import {
  fireEvent,
  render as rtlRender,
  screen,
  waitFor,
  within,
  type RenderResult,
} from "@testing-library/react";
import type { GcResult, StoragePayload } from "@purr/api-types";

import { resetDismissStackForTests } from "../lib/dismissStack.ts";
import { setColorVisionPref, useColorVision } from "../colorVision.ts";
import { setThemePref } from "../theme.ts";
import { queryClient } from "../queryClient.ts";
import { closeActiveModal, openExclusiveModal, useUi } from "../store.ts";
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
      repo: "cli/cli",
      bytes: 84 * 1024 * 1024,
      lastUsedAt: null,
      protected: false,
      evictable: "idle",
    },
    {
      repo: "octo/purr",
      bytes: 2 * 1024 * 1024,
      lastUsedAt: null,
      protected: true,
      evictable: "no",
    },
  ],
  totalBytes: 86 * 1024 * 1024,
  state: { files: 7, bytes: 1024, outboxFiles: 0 },
  policy: { idleDays: 30, maxBytes: 2 * 1024 * 1024 * 1024 },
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
    resetDismissStackForTests();
    setThemePref("system");
    setColorVisionPref("default");
    useUi.setState({ activeModal: null });
    queryClient.clear();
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
    const focusables = [...dialog.querySelectorAll("button")];
    expect(focusables.length).toBeGreaterThan(1);
    const first = focusables[0]!;
    const last = focusables[focusables.length - 1]!;
    expect(last.textContent).toBe("Clean up now");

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

  it("closes on the close button and on clicking the backdrop", () => {
    useUi.setState({ activeModal: "settings" });
    const view = render(<SettingsModal />);
    fireEvent.click(
      within(screen.getByRole("dialog")).getByRole("button", { name: "Close settings" }),
    );
    expect(useUi.getState().activeModal).toBeNull();

    useUi.setState({ activeModal: "settings" });
    view.rerender(<SettingsModal />);
    fireEvent.click(document.querySelector(".settings-backdrop")!);
    expect(useUi.getState().activeModal).toBeNull();
  });

  it("holds the theme control (reusing ThemeToggle) and the color-vision control", () => {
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
  it("wraps the theme and color-vision groups each in their own flex row", () => {
    useUi.setState({ activeModal: "settings" });
    render(<SettingsModal />);
    const dialog = screen.getByRole("dialog");
    const rows = dialog.querySelectorAll(".settings-toggle-row");
    expect(rows).toHaveLength(2);
    expect(rows[0]?.querySelector(".theme-toggle")).toBeTruthy();
    expect(rows[1]?.querySelector(".tree-toggle")).toBeTruthy();
    // The family picker's swatch grids are deliberately outside both rows.
    expect(dialog.querySelector(".settings-toggle-row .theme-picker")).toBeNull();
  });

  describe("Storage section", () => {
    it("renders the inventory line and the review-state line from the fetched payload", async () => {
      useUi.setState({ activeModal: "settings" });
      render(<SettingsModal />);
      await screen.findByText(/2 repos · 86\.0 MB in \/home\/user\/\.cache\/purr/);
      expect(screen.getByText(/last cleaned/)).toBeTruthy();
      expect(screen.getByText(/Review state: 7 PRs · 1\.0 KB — kept forever/)).toBeTruthy();
    });

    it("choosing an idle-days TTL PUTs the whole policy exactly once", async () => {
      useUi.setState({ activeModal: "settings" });
      render(<SettingsModal />);
      await screen.findByRole("group", { name: "Remove unused repos after" });

      const putCalls = (): FetchCall[] =>
        fetchSpy.mock.calls.filter(([, init]) => init?.method === "PUT");

      fireEvent.click(screen.getByRole("button", { name: "90" }));
      await waitFor(() => expect(putCalls()).toHaveLength(1));
      const [url, init] = putCalls()[0]!;
      expect(url).toContain("/api/storage/policy");
      expect(jsonBody(init)).toEqual({ idleDays: 90, maxBytes: 2 * 1024 * 1024 * 1024 });
    });

    it("Clean up now issues a dry-run first, confirms, then applies", async () => {
      const dryRunResult: GcResult = {
        dryRun: true,
        evicted: [{ repo: "cli/cli", bytes: 84 * 1024 * 1024, reason: "idle" }],
        kept: [],
        failed: [],
        freedBytes: 84 * 1024 * 1024,
      };
      const gcFetchSpy = vi.fn<FakeFetch>((url, init) => {
        if (url.endsWith("/api/storage/gc")) {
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
        gcFetchSpy.mock.calls.filter(([url]) => url.endsWith("/api/storage/gc"));
      await waitFor(() => expect(gcCalls()).toHaveLength(2));
      const [, firstInit] = gcCalls()[0]!;
      const [, secondInit] = gcCalls()[1]!;
      expect(jsonBody(firstInit)).toEqual({ dryRun: true });
      // The apply call is explicit about dryRun (never a bare `{}` — a
      // missing body would be a silent real apply server-side) and passes
      // back exactly the confirmed repos from the FIRST call's own result,
      // never re-deriving them from a fresh plan the user never saw.
      expect(jsonBody(secondInit)).toEqual({ dryRun: false, repos: ["cli/cli"] });
      expect(confirm).toHaveBeenCalledWith(expect.stringContaining("cli/cli"));
    });

    it("Clean up now surfaces a partial failure — some removed, some not", async () => {
      const dryRunResult: GcResult = {
        dryRun: true,
        evicted: [
          { repo: "cli/cli", bytes: 84 * 1024 * 1024, reason: "idle" },
          { repo: "octo/busy", bytes: 1024, reason: "idle" },
        ],
        kept: [],
        failed: [],
        freedBytes: 84 * 1024 * 1024 + 1024,
      };
      const appliedResult: GcResult = {
        dryRun: false,
        evicted: [{ repo: "cli/cli", bytes: 84 * 1024 * 1024, reason: "idle" }],
        kept: [],
        failed: [{ repo: "octo/busy", error: "EBUSY: resource busy", reason: "apply" }],
        freedBytes: 84 * 1024 * 1024,
      };
      const gcFetchSpy = vi.fn<FakeFetch>((url, init) => {
        if (url.endsWith("/api/storage/gc")) {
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
        evicted: [{ repo: "cli/cli", bytes: 84 * 1024 * 1024, reason: "idle" }],
        kept: [],
        failed: [],
        freedBytes: 84 * 1024 * 1024,
      };
      const gcFetchSpy = vi.fn<FakeFetch>((url) =>
        Promise.resolve(
          jsonResponse(
            url.endsWith("/api/storage/gc")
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
      const gcCalls = gcFetchSpy.mock.calls.filter(([url]) => url.endsWith("/api/storage/gc"));
      expect(gcCalls).toHaveLength(1); // declining the plan must never fire the real gc
    });
  });
});
