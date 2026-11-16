import type { ReactElement } from "react";
import { QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  act,
  fireEvent,
  render as rtlRender,
  waitFor,
  type RenderResult,
} from "@testing-library/react";
import type { AssigneePayload, PrChecksPayload } from "@purr/api-types";

import { emptyChecksPayload, fixtureRef, resetUi } from "../test/fixtures.tsx";
import * as actions from "../actions.ts";
import { checksKey, mentionableKey } from "../queries.ts";
import { queryClient } from "../queryClient.ts";
import { projectChecks } from "../queries/checksMutations.ts";
import { useUi } from "../store.ts";
import { AssigneeStrip } from "./AssigneeStrip.tsx";
import { iconText } from "../test/iconText.ts";

/** See ReviewStatusPill.test.tsx's identical helpers' doc — same reasoning,
 * same primitive (`useTooltip`), same regression: EACH native event gets its
 * OWN `act()` (adversarial review, C3), so a regressed `onPointerDown` guard
 * actually fails these tests instead of passing vacuously (a single `act()`
 * around the whole sequence lets React batch every state update from it
 * into one commit, hiding a `pointerdown`-only `setOpen(false)` behind
 * `.focus()`'s later `setOpen(true)` before either is ever observable). */
const dispatchInOwnAct = (element: HTMLElement, event: Event): void => {
  act(() => {
    element.dispatchEvent(event);
  });
};

const realClick = (element: HTMLElement): void => {
  const rect = element.getBoundingClientRect();
  const point = { clientX: rect.left + 1, clientY: rect.top + 1 };
  dispatchInOwnAct(
    element,
    new PointerEvent("pointerdown", {
      bubbles: true,
      cancelable: true,
      pointerType: "mouse",
      ...point,
    }),
  );
  dispatchInOwnAct(
    element,
    new MouseEvent("mousedown", { bubbles: true, cancelable: true, ...point }),
  );
  act(() => {
    element.focus();
  });
  dispatchInOwnAct(
    element,
    new PointerEvent("pointerup", {
      bubbles: true,
      cancelable: true,
      pointerType: "mouse",
      ...point,
    }),
  );
  dispatchInOwnAct(
    element,
    new MouseEvent("mouseup", { bubbles: true, cancelable: true, ...point }),
  );
  dispatchInOwnAct(element, new MouseEvent("click", { bubbles: true, cancelable: true, ...point }));
};

const realFocus = (element: HTMLElement): void => {
  act(() => {
    element.focus();
  });
};

/** Same QueryClientProvider-wrapping shim as ReviewStatusPill.test.tsx — `PersonPicker` reads react-query. */
const render = (ui: ReactElement): RenderResult =>
  rtlRender(ui, {
    wrapper: ({ children }) => (
      <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    ),
  });

/** See ReviewStatusPill.test.tsx's identical helper's doc (C2 pointermove
 * test): jsdom's `getBoundingClientRect` always returns an all-zero rect. */
const stubRect = (left: number, top: number, right: number, bottom: number): DOMRect => ({
  x: left,
  y: top,
  width: right - left,
  height: bottom - top,
  top,
  left,
  right,
  bottom,
  toJSON: () => ({}),
});

const openPopover = (container: HTMLElement): HTMLElement => {
  const pill = container.querySelector<HTMLElement>("[data-assignee-pill]");
  if (!pill) throw new Error("no assignee pill rendered");
  fireEvent.focus(pill);
  const popover = container.querySelector<HTMLElement>("[data-assignee-popover]");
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
      expect(container.querySelector("[data-assignee-pill]")!.textContent).toBe("Assign");
    });

    it("shows the sole assignee's login", () => {
      const { container } = render(<AssigneeStrip assignees={[{ login: "octocat" }]} />);
      expect(container.querySelector("[data-assignee-pill]")!.textContent).toBe("octocat");
    });

    it("shows 'first + n' for several assignees", () => {
      const { container } = render(
        <AssigneeStrip assignees={[{ login: "octocat" }, { login: "alice" }, { login: "bob" }]} />,
      );
      expect(container.querySelector("[data-assignee-pill]")!.textContent).toBe("octocat + 2");
    });
  });

  describe("popover", () => {
    it("exposes a disclosure dialog, listing every assignee with a remove button", () => {
      const { container } = render(
        <AssigneeStrip assignees={[{ login: "octocat" }, { login: "alice" }]} />,
      );
      const pill = container.querySelector("[data-assignee-pill]")!;
      expect(pill.getAttribute("aria-haspopup")).toBe("dialog");
      fireEvent.focus(pill);
      const popover = container.querySelector("[data-assignee-popover]")!;
      expect(popover.getAttribute("role")).toBe("dialog");
      const rows = [...popover.querySelectorAll("[data-assignee-row]")];
      expect(rows).toHaveLength(2);
      expect(rows[0]!.textContent).toContain("octocat");
      expect(rows[0]!.querySelector('[data-assignee-action="remove"]')).toBeTruthy();
    });

    it("always shows an 'Add assignee…' input, even with zero assignees", () => {
      const { container } = render(<AssigneeStrip assignees={[]} />);
      const popover = openPopover(container);
      expect(popover.querySelector<HTMLInputElement>("[data-person-picker-input]")).toBeTruthy();
    });
  });

  describe("remove", () => {
    it("clicking remove calls removeAssignee with that login", async () => {
      const spy = vi.spyOn(actions, "removeAssignee").mockResolvedValue(undefined);
      const { container } = renderOpen([{ login: "octocat" }]);
      fireEvent.click(
        container.querySelector<HTMLButtonElement>('[data-assignee-action="remove"]')!,
      );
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
        container.querySelector<HTMLButtonElement>('[data-assignee-action="remove"]')!;
      fireEvent.click(button());
      fireEvent.click(button());
      await waitFor(() => expect(button().disabled).toBe(true));
      expect(spy.mock.calls.filter(([url]) => url.endsWith("/review/assignees"))).toHaveLength(1);
      unblock();
      await waitFor(() => expect(button().disabled).toBe(false));
    });

    it("shows a spinner (not the static X icon) while removing, with the aria-label unchanged", async () => {
      let unblock!: (value: { ok: boolean; json: () => Promise<unknown> }) => void;
      const held = new Promise<{ ok: boolean; json: () => Promise<unknown> }>((resolve) => {
        unblock = resolve;
      });
      vi.stubGlobal(
        "fetch",
        vi.fn((url: string) =>
          url.endsWith("/review/assignees")
            ? held
            : Promise.resolve({ ok: true, json: () => Promise.resolve(emptyChecksPayload) }),
        ),
      );
      const { container } = renderOpen([{ login: "octocat" }]);
      const button = (): HTMLButtonElement =>
        container.querySelector<HTMLButtonElement>('[data-assignee-action="remove"]')!;
      expect(button().querySelector("[data-spinner]")).toBeNull();
      expect(iconText(button())).toBe("[x]");
      fireEvent.click(button());
      await waitFor(() => expect(button().querySelector("[data-spinner]")).toBeTruthy());
      expect(iconText(button())).not.toContain("[x]");
      expect(button().getAttribute("aria-label")).toBe("Unassign octocat");

      // Reverting a genuine network failure (not the success path the other
      // test covers): the row survives the rollback, so the button goes
      // back to its static "×" once the mutation settles.
      unblock({ ok: false, json: () => Promise.resolve({ error: "boom" }) });
      await waitFor(() => expect(button().querySelector("[data-spinner]")).toBeNull());
      expect(iconText(button())).toBe("[x]");
      expect(button().getAttribute("aria-label")).toBe("Unassign octocat");
    });

    it("projects the refreshed assignees and toasts on success", async () => {
      const payload: PrChecksPayload = { ...emptyChecksPayload, assignees: [] };
      vi.stubGlobal(
        "fetch",
        vi.fn(() => Promise.resolve({ ok: true, json: () => Promise.resolve(payload) })),
      );
      const { container } = renderOpen([{ login: "octocat" }]);
      fireEvent.click(
        container.querySelector<HTMLButtonElement>('[data-assignee-action="remove"]')!,
      );
      await waitFor(() =>
        expect(
          projectChecks(queryClient, fixtureRef, queryClient.getQueryData(checksKey(fixtureRef))),
        ).toEqual(payload),
      );
      expect(useUi.getState().toast?.message).toBe("Unassigned octocat");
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
      const input = popover.querySelector<HTMLInputElement>("[data-person-picker-input]")!;
      fireEvent.focus(input);
      // Portaled to `document.body` (see PersonPicker.tsx's module doc) —
      // NOT a descendant of `popover` any more, which is exactly the fix:
      // escaping the popover's own `overflow: auto` row list so the
      // candidates aren't clipped/scrolled inside it.
      const option = await waitFor(() => {
        const found = document.body.querySelector<HTMLButtonElement>("[data-person-picker-option]");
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
      const input = popover.querySelector<HTMLInputElement>("[data-person-picker-input]")!;
      fireEvent.focus(input);
      // Portaled to `document.body` — see the test above for why this isn't
      // scoped to `popover` any more.
      const logins = [...document.body.querySelectorAll("[data-person-picker-login]")].map(
        (el) => el.textContent,
      );
      expect(logins).toEqual(["@dana"]);
    });

    describe("real event sequence — click doesn't close, overflow escapes the popover", () => {
      it("a REAL click on the Add assignee… input does not close the popover", () => {
        const { container } = render(<AssigneeStrip assignees={[]} />);
        const pill = container.querySelector<HTMLElement>("[data-assignee-pill]")!;
        realFocus(pill);
        expect(container.querySelector("[data-assignee-popover]")).toBeTruthy();

        const input = container.querySelector<HTMLInputElement>("[data-person-picker-input]")!;
        realClick(input);

        expect(container.querySelector("[data-assignee-popover]")).toBeTruthy();
        expect(document.activeElement).toBe(input);
      });

      it("a focus shift OUTSIDE the popover closes it", () => {
        const { container } = render(<AssigneeStrip assignees={[{ login: "octocat" }]} />);
        const pill = container.querySelector<HTMLElement>("[data-assignee-pill]")!;
        realFocus(pill);
        const input = container.querySelector<HTMLInputElement>("[data-person-picker-input]")!;
        realFocus(input);
        expect(container.querySelector("[data-assignee-popover]")).toBeTruthy();

        const outside = document.createElement("button");
        document.body.appendChild(outside);
        realFocus(outside);
        expect(container.querySelector("[data-assignee-popover]")).toBeNull();
        outside.remove();
      });

      it("the candidate list is NOT inside the popover's own overflow:auto row list — portaled to document.body", async () => {
        queryClient.setQueryData(mentionableKey(fixtureRef, ""), {
          users: [{ login: "dana", name: "Dana" }],
        });
        const { container } = render(<AssigneeStrip assignees={[]} />);
        const pill = container.querySelector<HTMLElement>("[data-assignee-pill]")!;
        realFocus(pill);
        const input = container.querySelector<HTMLInputElement>("[data-person-picker-input]")!;
        realClick(input);

        const list = await waitFor(() => {
          const found = document.body.querySelector<HTMLElement>("[data-person-picker-list]");
          if (!found) throw new Error("no candidate list yet");
          return found;
        });
        const popoverRowList = container.querySelector<HTMLElement>("[data-assignee-list]")!;
        expect(popoverRowList.contains(list)).toBe(false);
        expect(list.parentElement).toBe(document.body);
      });

      it("Escape closes the candidate list first, then the popover second", async () => {
        queryClient.setQueryData(mentionableKey(fixtureRef, ""), {
          users: [{ login: "dana", name: "Dana" }],
        });
        const { container } = render(<AssigneeStrip assignees={[]} />);
        const pill = container.querySelector<HTMLElement>("[data-assignee-pill]")!;
        realFocus(pill);
        const input = container.querySelector<HTMLInputElement>("[data-person-picker-input]")!;
        realClick(input);
        await waitFor(() => {
          if (!document.body.querySelector("[data-person-picker-list]")) {
            throw new Error("no candidate list yet");
          }
        });

        act(() => {
          document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", cancelable: true }));
        });
        expect(document.body.querySelector("[data-person-picker-list]")).toBeNull();
        expect(container.querySelector("[data-assignee-popover]")).toBeTruthy();

        act(() => {
          document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", cancelable: true }));
        });
        expect(container.querySelector("[data-assignee-popover]")).toBeNull();
      });

      it("typing, arrowing to a candidate, and Enter calls addAssignee for whichever candidate the arrow landed on — the popover stays open throughout", async () => {
        queryClient.setQueryData(mentionableKey(fixtureRef, ""), {
          users: [
            { login: "amanda", name: "Amanda" },
            { login: "amy", name: "Amy" },
          ],
        });
        const spy = vi.spyOn(actions, "addAssignee").mockResolvedValue(undefined);
        const { container } = render(<AssigneeStrip assignees={[]} />);
        const pill = container.querySelector<HTMLElement>("[data-assignee-pill]")!;
        realFocus(pill);
        const input = container.querySelector<HTMLInputElement>("[data-person-picker-input]")!;
        realClick(input);

        act(() => {
          Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")!.set!.call(
            input,
            "am",
          );
          input.dispatchEvent(new Event("input", { bubbles: true }));
        });
        const options = await waitFor(() => {
          const found = [
            ...document.body.querySelectorAll<HTMLElement>("[data-person-picker-option]"),
          ];
          if (found.length < 2) throw new Error("candidates not rendered yet");
          return found;
        });
        expect(container.querySelector("[data-assignee-popover]")).toBeTruthy();
        const secondOption = options[1];
        if (!secondOption) throw new Error("only one candidate rendered");
        const secondLoginEl = secondOption.querySelector("[data-person-picker-login]");
        if (!secondLoginEl) throw new Error("no login span in the second candidate");
        const secondLogin = (secondLoginEl.textContent ?? "").slice(1);

        act(() => {
          input.dispatchEvent(
            new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, cancelable: true }),
          );
        });
        act(() => {
          input.dispatchEvent(
            new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }),
          );
        });

        await waitFor(() => expect(spy).toHaveBeenCalledWith(secondLogin));
        // The candidate list stays open so another assignee can be picked.
        expect(document.body.querySelector("[data-person-picker-list]")).toBeTruthy();
        expect(container.querySelector("[data-assignee-popover]")).toBeTruthy();
      });

      it("a REAL pointerdown+click (mouse pick) on a PORTALED candidate keeps the popover open and calls addAssignee exactly once (C1)", async () => {
        queryClient.setQueryData(mentionableKey(fixtureRef, ""), {
          users: [{ login: "dana", name: "Dana" }],
        });
        const spy = vi.spyOn(actions, "addAssignee").mockResolvedValue(undefined);
        const { container } = render(<AssigneeStrip assignees={[]} />);
        const pill = container.querySelector<HTMLElement>("[data-assignee-pill]")!;
        realFocus(pill);
        const input = container.querySelector<HTMLInputElement>("[data-person-picker-input]")!;
        realClick(input);

        const option = await waitFor(() => {
          const found = document.body.querySelector<HTMLElement>("[data-person-picker-option]");
          if (!found) throw new Error("no candidate rendered yet");
          return found;
        });

        realClick(option);

        expect(container.querySelector("[data-assignee-popover]")).toBeTruthy();
        await waitFor(() => expect(spy).toHaveBeenCalledTimes(1));
        expect(spy).toHaveBeenCalledWith("dana");
      });

      it("moving the pointer over the PORTALED candidate list keeps the popover open (C2)", async () => {
        queryClient.setQueryData(mentionableKey(fixtureRef, ""), {
          users: [{ login: "dana", name: "Dana" }],
        });
        const { container } = render(<AssigneeStrip assignees={[]} />);
        const pill = container.querySelector<HTMLElement>("[data-assignee-pill]")!;
        realFocus(pill);
        const popover = container.querySelector<HTMLElement>("[data-assignee-popover]")!;
        vi.spyOn(popover, "getBoundingClientRect").mockReturnValue(stubRect(0, 0, 100, 40));
        const input = container.querySelector<HTMLInputElement>("[data-person-picker-input]")!;
        realClick(input);

        const list = await waitFor(() => {
          const found = document.body.querySelector<HTMLElement>("[data-person-picker-list]");
          if (!found) throw new Error("no candidate list rendered yet");
          return found;
        });
        vi.spyOn(list, "getBoundingClientRect").mockReturnValue(stubRect(500, 500, 600, 520));

        act(() => {
          document.dispatchEvent(
            new PointerEvent("pointermove", { bubbles: true, clientX: 505, clientY: 505 }),
          );
        });

        expect(container.querySelector("[data-assignee-popover]")).toBeTruthy();
      });

      it("a REAL pointerdown on the PILL itself, while its popover is open, closes it (C3)", () => {
        const { container } = render(<AssigneeStrip assignees={[{ login: "octocat" }]} />);
        const pill = container.querySelector<HTMLElement>("[data-assignee-pill]")!;
        realFocus(pill);
        expect(container.querySelector("[data-assignee-popover]")).toBeTruthy();

        realClick(pill);

        expect(container.querySelector("[data-assignee-popover]")).toBeNull();
      });

      it("clicking the remove (×) on a row calls removeAssignee exactly once and leaves the popover open (C4)", async () => {
        // C4: the "×" used to be wrapped in the portaled `<Tooltip>`
        // primitive, whose own `focus` opened a NESTED tooltip that closed
        // this ANCESTOR popover via `useTooltipNesting` before the click
        // that was supposed to land on the button ever fired.
        const spy = vi.spyOn(actions, "removeAssignee").mockResolvedValue(undefined);
        const { container } = render(<AssigneeStrip assignees={[{ login: "octocat" }]} />);
        const pill = container.querySelector<HTMLElement>("[data-assignee-pill]")!;
        realFocus(pill);
        const removeBtn = container.querySelector<HTMLButtonElement>(
          '[data-assignee-action="remove"]',
        )!;

        realClick(removeBtn);

        await waitFor(() => expect(spy).toHaveBeenCalledTimes(1));
        expect(spy).toHaveBeenCalledWith("octocat");
        expect(container.querySelector("[data-assignee-popover]")).toBeTruthy();
      });
    });

    it("the popover shows an 'Assignees' heading (#10 — what does this pill even mean)", () => {
      const { container } = render(<AssigneeStrip assignees={[]} />);
      const popover = openPopover(container);
      expect(popover.querySelector("[data-assignee-heading]")?.textContent).toBe("Assignees");
    });

    it("gives the pill itself a hover title, but only while its popover is closed", () => {
      const { container } = render(<AssigneeStrip assignees={[]} />);
      const pill = container.querySelector<HTMLElement>("[data-assignee-pill]")!;
      expect(pill.title).toBe("Assignees");
      realFocus(pill);
      expect(pill.title).toBe("");
    });
  });

  describe("locked — MERGED/CLOSED PR or an unknown viewer withholds add/remove", () => {
    it("shows no remove or Add-assignee affordance when locked, but keeps the rows read-only", () => {
      const { container } = render(
        <AssigneeStrip assignees={[{ login: "octocat" }, { login: "alice" }]} locked />,
      );
      const popover = openPopover(container);
      const rows = [...popover.querySelectorAll("[data-assignee-row]")];
      expect(rows).toHaveLength(2);
      expect(rows[0]!.textContent).toContain("octocat");
      expect(popover.querySelector('[data-assignee-action="remove"]')).toBeNull();
      expect(popover.querySelector("[data-person-picker-input]")).toBeNull();
    });

    it("still shows the normal actions when NOT locked, for contrast", () => {
      const { container } = render(<AssigneeStrip assignees={[{ login: "octocat" }]} />);
      const popover = openPopover(container);
      expect(popover.querySelector('[data-assignee-action="remove"]')).toBeTruthy();
      expect(popover.querySelector("[data-person-picker-input]")).toBeTruthy();
    });
  });
});
