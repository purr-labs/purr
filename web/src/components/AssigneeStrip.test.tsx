import type { ReactElement } from "react";
import { QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render as rtlRender, waitFor, type RenderResult } from "@testing-library/react";
import type { AssigneePayload, PrChecksPayload } from "@purr/api-types";

import { emptyChecksPayload, fixtureRef, resetUi } from "../test/fixtures.tsx";
import * as actions from "../actions.ts";
import { checksKey, mentionableKey } from "../queries.ts";
import { queryClient } from "../queryClient.ts";
import { useUi } from "../store.ts";
import { AssigneeStrip } from "./AssigneeStrip.tsx";

/** Same QueryClientProvider-wrapping shim as ReviewStatusPill.test.tsx — `PersonPicker` reads react-query. */
const render = (ui: ReactElement): RenderResult =>
  rtlRender(ui, {
    wrapper: ({ children }) => (
      <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    ),
  });

const openPopover = (container: HTMLElement): HTMLElement => {
  const pill = container.querySelector<HTMLElement>(".assignee-pill");
  if (!pill) throw new Error("no assignee pill rendered");
  fireEvent.focus(pill);
  const popover = container.querySelector<HTMLElement>(".assignee-popover");
  if (!popover) throw new Error("popover did not open");
  return popover;
};

const renderOpen = (assignees: AssigneePayload[]): RenderResult => {
  const result = render(<AssigneeStrip assignees={assignees} />);
  openPopover(result.container);
  return result;
};

describe("AssigneeStrip", () => {
  beforeEach(() => {
    resetUi({ pr: fixtureRef });
    queryClient.clear();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  describe("pill wording — always exactly one pill, even with none assigned", () => {
    it("invites assignment when there are no assignees yet", () => {
      const { container } = render(<AssigneeStrip assignees={[]} />);
      expect(container.querySelector(".assignee-pill")!.textContent).toBe("Assign");
    });

    it("shows the sole assignee's login", () => {
      const { container } = render(<AssigneeStrip assignees={[{ login: "octocat" }]} />);
      expect(container.querySelector(".assignee-pill")!.textContent).toBe("octocat");
    });

    it("shows 'first + n' for several assignees", () => {
      const { container } = render(
        <AssigneeStrip assignees={[{ login: "octocat" }, { login: "alice" }, { login: "bob" }]} />,
      );
      expect(container.querySelector(".assignee-pill")!.textContent).toBe("octocat + 2");
    });
  });

  describe("popover", () => {
    it("exposes a disclosure dialog, listing every assignee with a remove button", () => {
      const { container } = render(
        <AssigneeStrip assignees={[{ login: "octocat" }, { login: "alice" }]} />,
      );
      const pill = container.querySelector(".assignee-pill")!;
      expect(pill.getAttribute("aria-haspopup")).toBe("dialog");
      fireEvent.focus(pill);
      const popover = container.querySelector(".assignee-popover")!;
      expect(popover.getAttribute("role")).toBe("dialog");
      const rows = [...popover.querySelectorAll(".assignee-row")];
      expect(rows).toHaveLength(2);
      expect(rows[0]!.textContent).toContain("octocat");
      expect(rows[0]!.querySelector(".reviewer-remove-btn")).toBeTruthy();
    });

    it("always shows an 'Add assignee…' input, even with zero assignees", () => {
      const { container } = render(<AssigneeStrip assignees={[]} />);
      const popover = openPopover(container);
      expect(popover.querySelector<HTMLInputElement>(".person-picker-input")).toBeTruthy();
    });
  });

  describe("remove", () => {
    it("clicking remove calls removeAssignee with that login", async () => {
      const spy = vi.spyOn(actions, "removeAssignee").mockResolvedValue(undefined);
      const { container } = renderOpen([{ login: "octocat" }]);
      fireEvent.click(container.querySelector<HTMLButtonElement>(".reviewer-remove-btn")!);
      await waitFor(() => expect(spy).toHaveBeenCalledWith("octocat"));
    });

    it("disables the remove button while in flight, and a second click is single-flighted", async () => {
      let unblock!: () => void;
      const held = new Promise<void>((resolve) => {
        unblock = resolve;
      });
      const payload: PrChecksPayload = { ...emptyChecksPayload, assignees: [] };
      const spy = vi.fn((url: string) =>
        url.endsWith("/review/assignees")
          ? held.then(() => ({ ok: true, json: () => Promise.resolve(payload) }))
          : Promise.resolve({ ok: true, json: () => Promise.resolve(payload) }),
      );
      vi.stubGlobal("fetch", spy);
      const { container } = renderOpen([{ login: "octocat" }]);
      // Re-queried on each read rather than held across the async
      // transition: wrapping the trigger in `<Tooltip>` (see AssigneeRow)
      // clones the element on every render, and a stale reference to an
      // earlier render's node can silently stop reflecting live DOM state.
      const button = (): HTMLButtonElement =>
        container.querySelector<HTMLButtonElement>(".reviewer-remove-btn")!;
      fireEvent.click(button());
      fireEvent.click(button());
      await waitFor(() => expect(button().disabled).toBe(true));
      expect(spy.mock.calls.filter(([url]) => url.endsWith("/review/assignees"))).toHaveLength(1);
      unblock();
      await waitFor(() => expect(button().disabled).toBe(false));
    });

    it("writes the refreshed assignees into the checks cache and toasts on success", async () => {
      const payload: PrChecksPayload = { ...emptyChecksPayload, assignees: [] };
      vi.stubGlobal(
        "fetch",
        vi.fn(() => Promise.resolve({ ok: true, json: () => Promise.resolve(payload) })),
      );
      const { container } = renderOpen([{ login: "octocat" }]);
      fireEvent.click(container.querySelector<HTMLButtonElement>(".reviewer-remove-btn")!);
      await waitFor(() => expect(queryClient.getQueryData(checksKey(fixtureRef))).toEqual(payload));
      expect(useUi.getState().toast).toBe("Unassigned octocat");
    });
  });

  describe("add — typeahead over the repo's mentionable users", () => {
    it("picking a candidate calls addAssignee with the picked login", async () => {
      queryClient.setQueryData(mentionableKey(fixtureRef, ""), {
        users: [{ login: "dana", name: "Dana" }],
      });
      const spy = vi.spyOn(actions, "addAssignee").mockResolvedValue(undefined);
      const { container } = render(<AssigneeStrip assignees={[]} />);
      const popover = openPopover(container);
      const input = popover.querySelector<HTMLInputElement>(".person-picker-input")!;
      fireEvent.focus(input);
      const option = await waitFor(() => {
        const found = popover.querySelector<HTMLButtonElement>(".person-picker-option");
        if (!found) throw new Error("no candidate rendered yet");
        return found;
      });
      fireEvent.mouseDown(option);
      await waitFor(() => expect(spy).toHaveBeenCalledWith("dana"));
    });

    it("never offers an already-assigned login as a candidate", () => {
      queryClient.setQueryData(mentionableKey(fixtureRef, ""), {
        users: [
          { login: "octocat", name: "Octocat" },
          { login: "dana", name: "Dana" },
        ],
      });
      const { container } = render(<AssigneeStrip assignees={[{ login: "octocat" }]} />);
      const popover = openPopover(container);
      const input = popover.querySelector<HTMLInputElement>(".person-picker-input")!;
      fireEvent.focus(input);
      const logins = [...popover.querySelectorAll(".person-picker-login")].map(
        (el) => el.textContent,
      );
      expect(logins).toEqual(["@dana"]);
    });
  });

  describe("locked — MERGED/CLOSED PR or an unknown viewer withholds add/remove", () => {
    it("shows no remove or Add-assignee affordance when locked, but keeps the rows read-only", () => {
      const { container } = render(
        <AssigneeStrip assignees={[{ login: "octocat" }, { login: "alice" }]} locked />,
      );
      const popover = openPopover(container);
      const rows = [...popover.querySelectorAll(".assignee-row")];
      expect(rows).toHaveLength(2);
      expect(rows[0]!.textContent).toContain("octocat");
      expect(popover.querySelector(".reviewer-remove-btn")).toBeNull();
      expect(popover.querySelector(".person-picker-input")).toBeNull();
    });

    it("still shows the normal actions when NOT locked, for contrast", () => {
      const { container } = render(<AssigneeStrip assignees={[{ login: "octocat" }]} />);
      const popover = openPopover(container);
      expect(popover.querySelector(".reviewer-remove-btn")).toBeTruthy();
      expect(popover.querySelector(".person-picker-input")).toBeTruthy();
    });
  });
});
