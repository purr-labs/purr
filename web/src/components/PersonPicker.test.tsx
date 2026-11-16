import type { ReactElement } from "react";
import { QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render as rtlRender, type RenderResult } from "@testing-library/react";

import { fixtureRef, resetUi } from "../test/fixtures.tsx";
import { pushDismissible, resetDismissStackForTests } from "../lib/dismissStack.ts";
import { mentionableKey } from "../queries.ts";
import { queryClient } from "../queryClient.ts";
import { PersonPicker } from "./PersonPicker.tsx";

/** `PersonPicker` reads react-query (`useMentionable`) — needs a provider. */
const render = (ui: ReactElement): RenderResult =>
  rtlRender(ui, {
    wrapper: ({ children }) => (
      <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    ),
  });

/**
 * A REAL browser-shaped Escape: dispatched on `document`, so it travels
 * through `dismissStack`'s actual capture-phase listener — unlike
 * `fireEvent.keyDown(input, ...)`, which invokes React's synthetic handler
 * directly and never reproduces the capture-vs-bubble race this component's
 * bug lived in (see `PersonPicker.tsx`'s doc on why a LOCAL Escape handler on
 * the input was dead code).
 */
const escape = (): void => {
  // `act()`: this dispatch goes straight to `document`, bypassing React's
  // own event system entirely (same as `dismissStack.test.ts`'s own
  // `escape` helper) — the state update it triggers (`setOpen(false)`, via
  // `pushDismissible`'s registered callback) needs `act` to flush
  // synchronously before the assertions below read the DOM.
  act(() => {
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", cancelable: true }));
  });
};

describe("PersonPicker", () => {
  beforeEach(() => {
    resetUi({ pr: fixtureRef });
    queryClient.clear();
    resetDismissStackForTests();
    queryClient.setQueryData(mentionableKey(fixtureRef, ""), {
      users: [{ login: "dana", name: "Dana" }],
    });
  });

  afterEach(() => {
    resetDismissStackForTests();
  });

  it("shows candidates on focus", () => {
    const { container } = render(
      <PersonPicker
        placeholder="Add reviewer…"
        exclude={new Set()}
        pending={false}
        onPick={() => {}}
      />,
    );
    const input = container.querySelector<HTMLInputElement>("[data-person-picker-input]")!;
    // Portaled to `document.body` (see PersonPicker.tsx's module doc) — the
    // whole point of the fix is that it's NOT a descendant of `container`
    // any more (that's what let an ancestor `overflow: auto` popover clip
    // it), so these assertions read from `document.body` instead.
    expect(document.body.querySelector("[data-person-picker-list]")).toBeNull();
    fireEvent.focus(input);
    expect(document.body.querySelector("[data-person-picker-list]")).toBeTruthy();
    expect(document.body.querySelector("[data-person-picker-login]")!.textContent).toBe("@dana");
  });

  it("Enter picks the top candidate", () => {
    const onPick = vi.fn();
    const { container } = render(
      <PersonPicker
        placeholder="Add reviewer…"
        exclude={new Set()}
        pending={false}
        onPick={onPick}
      />,
    );
    const input = container.querySelector<HTMLInputElement>("[data-person-picker-input]")!;
    fireEvent.focus(input);
    fireEvent.keyDown(input, { key: "Enter" });
    expect(onPick).toHaveBeenCalledWith("dana");
  });

  it("a real Escape closes only the candidate list, leaving an ancestor popover open — a second Escape is needed for that", () => {
    // Simulates the reviewer/assignee popover this input normally lives
    // inside: its own `close` is already on the dismiss stack, registered
    // BEFORE the picker's input is ever focused — exactly the order
    // `useTooltip`'s effect and a user's click/focus produce in the real UI
    // (the popover opens first; its "Add…" row's input is focused after).
    const closePopover = vi.fn();
    pushDismissible(closePopover);

    const { container } = render(
      <PersonPicker
        placeholder="Add reviewer…"
        exclude={new Set()}
        pending={false}
        onPick={() => {}}
      />,
    );
    const input = container.querySelector<HTMLInputElement>("[data-person-picker-input]")!;
    fireEvent.focus(input);
    // Portaled to `document.body` — see "shows candidates on focus" above.
    expect(document.body.querySelector("[data-person-picker-list]")).toBeTruthy();

    escape();

    // The candidate list closed — NOT the ancestor popover. This is the
    // regression: before the fix, `dismissStack`'s capture-phase listener on
    // `document` ran (and stopped the event) before it ever reached this
    // input's own (bubble-phase, React-delegated) onKeyDown, so the ONLY
    // thing that could react to the very first Escape was whatever was
    // ALREADY on the stack — the popover — closing it in one press instead
    // of peeling the list off first.
    expect(document.body.querySelector("[data-person-picker-list]")).toBeNull();
    expect(closePopover).not.toHaveBeenCalled();

    // The picker unregistered itself when its list closed — a second
    // Escape now reaches (and closes) the ancestor popover.
    escape();
    expect(closePopover).toHaveBeenCalledOnce();
  });

  it("registers with the dismiss stack only while the list is actually visible — an Escape with the input focused but no candidates shown reaches the ancestor popover on the FIRST press", () => {
    const closePopover = vi.fn();
    pushDismissible(closePopover);

    // Every candidate excluded — the input is open/focused, but nothing
    // renders (`open && candidates.length > 0` is false).
    const { container } = render(
      <PersonPicker
        placeholder="Add reviewer…"
        exclude={new Set(["dana"])}
        pending={false}
        onPick={() => {}}
      />,
    );
    const input = container.querySelector<HTMLInputElement>("[data-person-picker-input]")!;
    fireEvent.focus(input);
    expect(container.querySelector("[data-person-picker-list]")).toBeNull();

    escape();
    expect(closePopover).toHaveBeenCalledOnce();
  });

  it("Enter keeps the list open and clears the query, so another person can be picked", () => {
    queryClient.setQueryData(mentionableKey(fixtureRef, ""), {
      users: [
        { login: "dana", name: "Dana" },
        { login: "eli", name: "Eli" },
      ],
    });
    const onPick = vi.fn();
    const { container, rerender } = render(
      <PersonPicker
        placeholder="Add reviewer…"
        exclude={new Set()}
        pending={false}
        onPick={onPick}
      />,
    );
    const input = container.querySelector<HTMLInputElement>("[data-person-picker-input]")!;
    fireEvent.focus(input);
    fireEvent.change(input, { target: { value: "da" } });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(onPick).toHaveBeenCalledWith("dana");
    expect(input.value).toBe("");
    expect(document.body.querySelector("[data-person-picker-list]")).toBeTruthy();

    rerender(
      <PersonPicker
        placeholder="Add reviewer…"
        exclude={new Set(["dana"])}
        pending={false}
        onPick={onPick}
      />,
    );
    const logins = Array.from(document.body.querySelectorAll("[data-person-picker-login]")).map(
      (el) => el.textContent,
    );
    expect(logins).toEqual(["@eli"]);
  });

  it("a mouse pick keeps the list open", () => {
    queryClient.setQueryData(mentionableKey(fixtureRef, ""), {
      users: [
        { login: "dana", name: "Dana" },
        { login: "eli", name: "Eli" },
      ],
    });
    const onPick = vi.fn();
    const { container } = render(
      <PersonPicker
        placeholder="Add reviewer…"
        exclude={new Set()}
        pending={false}
        onPick={onPick}
      />,
    );
    const input = container.querySelector<HTMLInputElement>("[data-person-picker-input]")!;
    fireEvent.focus(input);
    const option = document.body.querySelector<HTMLButtonElement>("[data-person-picker-option]")!;
    fireEvent.mouseDown(option);
    expect(onPick).toHaveBeenCalledWith("dana");
    expect(document.body.querySelector("[data-person-picker-list]")).toBeTruthy();
  });

  it("the input stays enabled while a pick is pending", () => {
    queryClient.setQueryData(mentionableKey(fixtureRef, ""), {
      users: [
        { login: "dana", name: "Dana" },
        { login: "eli", name: "Eli" },
      ],
    });
    const { container } = render(
      <PersonPicker
        placeholder="Add reviewer…"
        exclude={new Set()}
        pending={true}
        onPick={() => {}}
      />,
    );
    const input = container.querySelector<HTMLInputElement>("[data-person-picker-input]")!;
    expect(input.disabled).toBe(false);
    expect(input.getAttribute("aria-busy")).toBe("true");
  });
});
