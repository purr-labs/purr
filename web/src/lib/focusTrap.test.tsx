import { describe, expect, it } from "vitest";
import { fireEvent, render } from "@testing-library/react";
import { useRef } from "react";

import { focusableIn, useFocusTrap } from "./focusTrap.ts";

const TrapHarness = ({ active }: { active: boolean }) => {
  const ref = useRef<HTMLDivElement | null>(null);
  useFocusTrap(ref, active);

  return (
    <div>
      <button type="button" data-testid="outside-before">
        Outside Before
      </button>
      <div ref={ref} data-testid="trap-container">
        <button type="button" data-testid="inside-first">
          First
        </button>
        <button type="button" disabled data-testid="inside-disabled">
          Disabled
        </button>
        <input data-testid="inside-second" />
        <a href="#test" data-testid="inside-third">
          Link
        </a>
        <button type="button" data-testid="inside-last">
          Last
        </button>
      </div>
      <button type="button" data-testid="outside-after">
        Outside After
      </button>
    </div>
  );
};

describe("focusTrap", () => {
  it("focusableIn finds enabled interactive elements and excludes disabled ones", () => {
    const { getByTestId } = render(<TrapHarness active={true} />);
    const container = getByTestId("trap-container");
    const elements = focusableIn(container);

    expect(elements).toHaveLength(4);
    expect(elements[0]?.getAttribute("data-testid")).toBe("inside-first");
    expect(elements[1]?.getAttribute("data-testid")).toBe("inside-second");
    expect(elements[2]?.getAttribute("data-testid")).toBe("inside-third");
    expect(elements[3]?.getAttribute("data-testid")).toBe("inside-last");
  });

  it("traps Tab to cycle from last to first element", () => {
    const { getByTestId } = render(<TrapHarness active={true} />);
    const first = getByTestId("inside-first");
    const last = getByTestId("inside-last");

    last.focus();
    expect(document.activeElement).toBe(last);

    fireEvent.keyDown(document, { key: "Tab" });
    expect(document.activeElement).toBe(first);
  });

  it("traps Shift+Tab to cycle from first to last element", () => {
    const { getByTestId } = render(<TrapHarness active={true} />);
    const first = getByTestId("inside-first");
    const last = getByTestId("inside-last");

    first.focus();
    expect(document.activeElement).toBe(first);

    fireEvent.keyDown(document, { key: "Tab", shiftKey: true });
    expect(document.activeElement).toBe(last);
  });

  it("moves focus into trap container when Tab is pressed from outside", () => {
    const { getByTestId } = render(<TrapHarness active={true} />);
    const outside = getByTestId("outside-before");
    const first = getByTestId("inside-first");

    outside.focus();
    expect(document.activeElement).toBe(outside);

    fireEvent.keyDown(document, { key: "Tab" });
    expect(document.activeElement).toBe(first);
  });

  it("moves focus into trap container to last element when Shift+Tab is pressed from outside", () => {
    const { getByTestId } = render(<TrapHarness active={true} />);
    const outside = getByTestId("outside-after");
    const last = getByTestId("inside-last");

    outside.focus();
    expect(document.activeElement).toBe(outside);

    fireEvent.keyDown(document, { key: "Tab", shiftKey: true });
    expect(document.activeElement).toBe(last);
  });

  it("does not trap Tab when inactive", () => {
    const { getByTestId } = render(<TrapHarness active={false} />);
    const last = getByTestId("inside-last");

    last.focus();
    const event = fireEvent.keyDown(document, { key: "Tab" });
    // Default was not prevented
    expect(event).toBe(true);
  });
});
