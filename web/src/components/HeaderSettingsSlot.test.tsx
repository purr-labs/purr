import { QueryClient } from "@tanstack/react-query";
import { fireEvent, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it } from "vitest";
import type { AuthPayload } from "@purr/api-types";

import { RELEASES } from "../lib/discovery.ts";
import { authKey } from "../queries.ts";
import { useUi } from "../store.ts";
import { renderWithData, resetUi, GITHUB_CAPABILITIES } from "../test/fixtures.tsx";
import { HeaderSettingsSlot } from "./HeaderSettingsSlot.tsx";
import { Help } from "./Help.tsx";

const signedOutAuth: AuthPayload = {
  revision: "rev-1",
  capabilities: GITHUB_CAPABILITIES,
  state: "signed-out",
  reason: "user",
  source: null,
  host: "github.com",
  webOrigin: "https://github.com",
  login: null,
  credentialStorage: null,
  device: null,
  appAvailable: false,
  identities: [],
  confirmed: true,
};

describe("HeaderSettingsSlot", () => {
  beforeEach(() => resetUi());

  it("shows the calm Guide pill on first run, opens Help on Guide, and marks guideSeen", () => {
    resetUi({ guideSeen: false, seenReleaseIds: RELEASES.map((r) => r.id) });
    renderWithData(
      <>
        <HeaderSettingsSlot />
        <Help />
      </>,
    );

    const helpBtn = screen.getByRole("button", { name: "Keyboard shortcuts" });
    expect(helpBtn.hasAttribute("data-guide-pill")).toBe(true);
    expect(helpBtn.textContent).toContain("Guide");
    expect(document.querySelector("[data-whats-new-dot]")).toBeNull();

    fireEvent.click(helpBtn);
    expect(useUi.getState().activeModal).toBe("help");
    expect(useUi.getState().helpInitialTab).toBe("guide");
    expect(useUi.getState().guideSeen).toBe(true);
    expect(document.querySelector('[data-help-tab="guide"]')).toBeTruthy();

    // Guide pill transitions smoothly to the quiet icon button without unmounting.
    expect(helpBtn.hasAttribute("data-guide-pill")).toBe(false);
    expect(helpBtn.textContent).toBe("");
  });

  it("shows the unseen dot for returning users with unseen releases and opens What's new", () => {
    resetUi({ guideSeen: true, seenReleaseIds: [] });
    renderWithData(
      <>
        <HeaderSettingsSlot />
        <Help />
      </>,
    );

    const helpBtn = screen.getByRole("button", { name: "Keyboard shortcuts" });
    expect(helpBtn.hasAttribute("data-guide-pill")).toBe(false);
    expect(document.querySelector("[data-whats-new-dot]")).toBeTruthy();

    fireEvent.click(helpBtn);
    expect(useUi.getState().activeModal).toBe("help");
    expect(useUi.getState().helpInitialTab).toBe("whats-new");
    expect(document.querySelector('[data-help-tab="whats-new"]')).toBeTruthy();
    expect(useUi.getState().seenReleaseIds).toEqual(RELEASES.map((r) => r.id));
    expect(document.querySelector("[data-whats-new-dot]")).toBeNull();
  });

  it("renders the standard icon button in normal state and opens Shortcuts", () => {
    resetUi({ guideSeen: true, seenReleaseIds: RELEASES.map((r) => r.id) });
    renderWithData(
      <>
        <HeaderSettingsSlot />
        <Help />
      </>,
    );

    const helpBtn = screen.getByRole("button", { name: "Keyboard shortcuts" });
    expect(helpBtn.hasAttribute("data-guide-pill")).toBe(false);
    expect(document.querySelector("[data-whats-new-dot]")).toBeNull();

    fireEvent.click(helpBtn);
    expect(useUi.getState().activeModal).toBe("help");
    expect(useUi.getState().helpInitialTab).toBeNull();
    expect(document.querySelector('[data-help-tab="shortcuts"]')).toBeTruthy();
  });

  it("keeps signed-out state clean without Guide pill or unseen dot", () => {
    resetUi({ guideSeen: false, seenReleaseIds: [] });
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: Infinity, gcTime: Infinity } },
    });
    client.setQueryData(authKey(), signedOutAuth);

    renderWithData(<HeaderSettingsSlot />, { client });

    const helpBtn = screen.getByRole("button", { name: "Keyboard shortcuts" });
    expect(helpBtn.hasAttribute("data-guide-pill")).toBe(false);
    expect(helpBtn.textContent).toBe("");
    expect(document.querySelector("[data-whats-new-dot]")).toBeNull();
  });

  it("suppresses the first-run Guide pill when showDiscoveryHints is false", () => {
    resetUi({
      guideSeen: false,
      seenReleaseIds: RELEASES.map((r) => r.id),
      showDiscoveryHints: false,
    });
    renderWithData(<HeaderSettingsSlot />);

    const helpBtn = screen.getByRole("button", { name: "Keyboard shortcuts" });
    expect(helpBtn.hasAttribute("data-guide-pill")).toBe(false);
    expect(helpBtn.textContent).toBe("");
  });
});
