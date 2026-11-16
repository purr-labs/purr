import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { Text } from "./Text.tsx";

describe("Text primitive", () => {
  it("renders span with default size='body' and tone='default'", () => {
    render(<Text data-testid="text">Hello</Text>);
    const el = screen.getByTestId("text");
    expect(el.tagName.toLowerCase()).toBe("span");
    expect(el.getAttribute("data-size")).toBe("body");
    expect(el.getAttribute("data-tone")).toBe("default");
    expect(el.className.length).toBeGreaterThan(0);
  });

  it("supports custom element via `as`", () => {
    const { rerender } = render(
      <Text as="p" data-testid="text">
        Paragraph
      </Text>,
    );
    expect(screen.getByTestId("text").tagName.toLowerCase()).toBe("p");

    rerender(
      <Text as="label" htmlFor="field-id" data-testid="text">
        Label
      </Text>,
    );
    const label = screen.getByTestId("text");
    expect(label.tagName.toLowerCase()).toBe("label");
    expect(label.getAttribute("for")).toBe("field-id");

    rerender(
      <Text as="code" mono data-testid="text">
        const x = 1
      </Text>,
    );
    const code = screen.getByTestId("text");
    expect(code.tagName.toLowerCase()).toBe("code");
    expect(code.hasAttribute("data-mono")).toBe(true);
  });

  it("applies size, weight, tone, truncate, and tabular variants", () => {
    const { rerender } = render(
      <Text size="small" weight="semibold" tone="danger" truncate tabular data-testid="text">
        42 errors
      </Text>,
    );
    const el = screen.getByTestId("text");
    expect(el.getAttribute("data-size")).toBe("small");
    expect(el.getAttribute("data-weight")).toBe("semibold");
    expect(el.getAttribute("data-tone")).toBe("danger");
    expect(el.hasAttribute("data-truncate")).toBe(true);
    expect(el.hasAttribute("data-tabular")).toBe(true);
    const firstClass = el.className;

    rerender(
      <Text size="caption" weight="medium" tone="done" data-testid="text">
        Merged
      </Text>,
    );
    const nextEl = screen.getByTestId("text");
    expect(nextEl.getAttribute("data-size")).toBe("caption");
    expect(nextEl.getAttribute("data-weight")).toBe("medium");
    expect(nextEl.getAttribute("data-tone")).toBe("done");
    expect(nextEl.className).not.toBe(firstClass);
  });
});
