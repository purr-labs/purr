import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { MenuRoot, MenuTrigger } from "../Menu/Menu.tsx";
import { Button, IconButton } from "./Button.tsx";

describe("Button primitive (Panda recipe, sealed API)", () => {
  it("renders standard button with default variant and type='button'", () => {
    render(<Button>Click me</Button>);
    const btn = screen.getByRole("button", { name: "Click me" });
    expect(btn.getAttribute("type")).toBe("button");
    expect(btn.getAttribute("data-variant")).toBe("default");
    expect(btn.getAttribute("data-size")).toBe("md");
    expect(btn.classList.contains("ui-btn")).toBe(true);
  });

  it("applies all typed recipe variants (primary, ghost, quiet, verdict, danger)", () => {
    const { rerender } = render(<Button variant="primary">Primary</Button>);
    let btn = screen.getByRole("button", { name: "Primary" });
    expect(btn.getAttribute("data-variant")).toBe("primary");
    expect(btn.className).toContain("ui-btn--variant_primary");

    rerender(<Button variant="ghost">Ghost</Button>);
    btn = screen.getByRole("button", { name: "Ghost" });
    expect(btn.getAttribute("data-variant")).toBe("ghost");
    expect(btn.className).toContain("ui-btn--variant_ghost");

    rerender(<Button variant="quiet">Quiet</Button>);
    btn = screen.getByRole("button", { name: "Quiet" });
    expect(btn.getAttribute("data-variant")).toBe("quiet");
    expect(btn.className).toContain("ui-btn--variant_quiet");

    rerender(<Button variant="verdict">Verdict</Button>);
    btn = screen.getByRole("button", { name: "Verdict" });
    expect(btn.getAttribute("data-variant")).toBe("verdict");
    expect(btn.className).toContain("ui-btn--variant_verdict");

    rerender(<Button variant="danger">Danger</Button>);
    btn = screen.getByRole("button", { name: "Danger" });
    expect(btn.getAttribute("data-variant")).toBe("danger");
    expect(btn.className).toContain("ui-btn--variant_danger");
  });

  it("renders IconButton with aria-label and icon slot", () => {
    render(<IconButton aria-label="Settings" icon={<span data-testid="icon-svg">⚙</span>} />);

    const btn = screen.getByRole("button", { name: "Settings" });
    expect(btn.className).toContain("ui-btn--icon_true");
    expect(btn.querySelector("[data-button-icon]")).not.toBeNull();
    expect(screen.getByTestId("icon-svg")).toBeDefined();
  });

  it("handles pressed state via aria-pressed", () => {
    render(<Button pressed>Toggle</Button>);
    const btn = screen.getByRole("button", { name: "Toggle" });
    expect(btn.getAttribute("aria-pressed")).toBe("true");
  });

  it("supports the sm text size and the xs icon square", () => {
    const { rerender } = render(<Button size="sm">Small</Button>);
    let btn = screen.getByRole("button", { name: "Small" });
    expect(btn.getAttribute("data-size")).toBe("sm");
    expect(btn.className).toContain("ui-btn--size_sm");

    rerender(<IconButton variant="ghost" size="xs" aria-label="Close" icon={<span>x</span>} />);
    btn = screen.getByRole("button", { name: "Close" });
    expect(btn.getAttribute("data-size")).toBe("xs");
    expect(btn.className).toContain("ui-btn--size_xs");

    // The search panel's `?` help: a glyph icon in the round xs square.
    rerender(<IconButton variant="ghost" size="xs" shape="pill" aria-label="Help" icon="?" />);
    btn = screen.getByRole("button", { name: "Help" });
    expect(btn.getAttribute("data-size")).toBe("xs");
    expect(btn.className).toContain("ui-btn--size_xs");
    expect(btn.className).toContain("ui-btn--shape_pill");
    expect(btn.querySelector("[data-button-icon]")?.textContent).toBe("?");
  });

  // `xs` is the fixed 22px icon square with no padding: text in it overflows its box. These are
  // compile-time checks (`bun run typecheck` covers this file); each line must stay an error.
  it("xs takes no text: a type error on every path that could put text in it", () => {
    const icon = <span>x</span>;
    // Each directive sits on the line of the prop it rejects, so formatting cannot move it.
    const typeErrors = [
      <Button
        // @ts-expect-error -- a text Button has no xs.
        size="xs"
      >
        Open
      </Button>,
      <Button
        // @ts-expect-error -- not even with a label: the text still overflows.
        size="xs"
        aria-label="Help"
      >
        ?
      </Button>,
      // @ts-expect-error -- an icon-only xs needs its aria-label.
      <IconButton size="xs" icon={icon} />,
      // @ts-expect-error -- and takes no children beside its icon.
      <IconButton size="xs" aria-label="Close" icon={icon}>
        Close
      </IconButton>,
      // A menu trigger's `render` element, the text inside it.
      <MenuRoot>
        <MenuTrigger
          render={
            <Button
              // @ts-expect-error -- the element is a text Button, which has no xs.
              size="xs"
              aria-label="Author: all"
            >
              Any author
            </Button>
          }
        />
      </MenuRoot>,
      // A menu trigger's `render` element, the text as the trigger's own children.
      <MenuRoot>
        <MenuTrigger
          render={
            <Button
              // @ts-expect-error -- the same element with the text outside it.
              size="xs"
            />
          }
        >
          Any author
        </MenuTrigger>
      </MenuRoot>,
      // A menu trigger's `render` function.
      <MenuRoot>
        <MenuTrigger
          render={(props) => (
            <Button
              {...props}
              // @ts-expect-error -- the function's Button is a text Button too.
              size="xs"
            />
          )}
        >
          Any author
        </MenuTrigger>
      </MenuRoot>,
    ];
    const allowed = [
      <Button size="sm">Open</Button>,
      <IconButton size="xs" aria-label="Close" icon={icon} />,
      <MenuRoot>
        <MenuTrigger render={<IconButton size="xs" aria-label="More" icon={icon} />} />
      </MenuRoot>,
    ];
    expect(typeErrors).toHaveLength(7);
    expect(allowed).toHaveLength(3);
  });
});
