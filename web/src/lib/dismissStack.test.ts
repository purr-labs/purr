import { afterEach, describe, expect, it, vi } from "vitest";

import { pushDismissible, resetDismissStackForTests } from "./dismissStack.ts";

const escape = (): void => {
  document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", cancelable: true }));
};

describe("dismissStack", () => {
  afterEach(() => {
    resetDismissStackForTests();
  });

  it("closes only the topmost (last-registered) dismissible on Escape", () => {
    const closeFirst = vi.fn();
    const closeSecond = vi.fn();
    pushDismissible(closeFirst);
    pushDismissible(closeSecond);

    escape();

    expect(closeSecond).toHaveBeenCalledOnce();
    expect(closeFirst).not.toHaveBeenCalled();
  });

  it("peels off one layer per Escape — a tooltip over a hovercard needs two presses", () => {
    const closeHovercard = vi.fn();
    pushDismissible(closeHovercard);
    const closeTooltip = vi.fn();
    const unregisterTooltip = pushDismissible(closeTooltip);

    escape();
    expect(closeTooltip).toHaveBeenCalledOnce();
    expect(closeHovercard).not.toHaveBeenCalled();

    // The tooltip's own effect unregisters on close, in the real hook
    // (`useTooltip`'s cleanup) — done explicitly here since this test
    // drives the stack module directly, without a component around it.
    unregisterTooltip();
    escape();
    expect(closeHovercard).toHaveBeenCalledOnce();
  });

  it("does nothing on Escape when nothing is registered", () => {
    expect(() => escape()).not.toThrow();
  });

  it("un-registering removes exactly that entry, not everything with the same stack depth", () => {
    const closeA = vi.fn();
    const closeB = vi.fn();
    pushDismissible(closeA);
    const unregisterB = pushDismissible(closeB);

    unregisterB();
    escape();

    expect(closeA).toHaveBeenCalledOnce();
    expect(closeB).not.toHaveBeenCalled();
  });

  it("consumes the event — preventDefault and stopPropagation — so a bubble-phase global handler never also reacts", () => {
    pushDismissible(vi.fn());
    const event = new KeyboardEvent("keydown", { key: "Escape", cancelable: true });
    const stopPropagation = vi.spyOn(event, "stopPropagation");
    document.dispatchEvent(event);
    expect(event.defaultPrevented).toBe(true);
    expect(stopPropagation).toHaveBeenCalledOnce();
  });

  it("ignores non-Escape keys", () => {
    const close = vi.fn();
    pushDismissible(close);
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter" }));
    expect(close).not.toHaveBeenCalled();
  });

  it("leaves an IME composition's Escape to the composition", () => {
    const close = vi.fn();
    pushDismissible(close);
    document.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Escape", cancelable: true, isComposing: true }),
    );
    expect(close).not.toHaveBeenCalled();
    escape();
    expect(close).toHaveBeenCalledOnce();
  });
});
