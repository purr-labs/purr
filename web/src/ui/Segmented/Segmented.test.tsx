import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { Segmented } from "./Segmented.tsx";

describe("Segmented primitive", () => {
  const options = [
    { value: "tree", label: "Tree" },
    { value: "flat", label: "Flat" },
  ];

  it("renders options and reflects selection", () => {
    const { container } = render(
      <Segmented value="tree" onValueChange={() => {}} options={options} aria-label="View mode" />,
    );

    const group = container.querySelector('[role="group"]');
    expect(group?.getAttribute("data-size")).toBe("default");

    const treeBtn = screen.getByRole("radio", { name: "Tree" });
    const flatBtn = screen.getByRole("radio", { name: "Flat" });

    expect(treeBtn.getAttribute("aria-checked")).toBe("true");
    expect(treeBtn.getAttribute("aria-pressed")).toBe("true");
    expect(flatBtn.getAttribute("aria-checked")).toBe("false");
    expect(flatBtn.getAttribute("aria-pressed")).toBe("false");
  });

  it("invokes onValueChange when clicking an option", () => {
    const handleValueChange = vi.fn();
    render(<Segmented value="tree" onValueChange={handleValueChange} options={options} />);

    fireEvent.click(screen.getByRole("radio", { name: "Flat" }));
    expect(handleValueChange).toHaveBeenCalledWith("flat");
  });

  it("renders mini size with data-size='mini'", () => {
    const { container } = render(
      <Segmented value="tree" onValueChange={() => {}} options={options} size="mini" />,
    );

    const group = container.querySelector('[role="group"]');
    expect(group?.getAttribute("data-size")).toBe("mini");
    expect(group?.className.length).toBeGreaterThan(0);
  });

  it("supports itemRole='button'", () => {
    render(<Segmented value="tree" onValueChange={() => {}} options={options} itemRole="button" />);

    const treeBtn = screen.getByRole("button", { name: "Tree" });
    expect(treeBtn.getAttribute("aria-pressed")).toBe("true");
    expect(treeBtn.hasAttribute("aria-checked")).toBe(false);
  });

  it("supports fullWidth prop stretching root and items", () => {
    const { container } = render(
      <Segmented value="tree" onValueChange={() => {}} options={options} fullWidth />,
    );

    const group = container.querySelector('[role="group"]');
    expect(group?.hasAttribute("data-full-width")).toBe(true);
    expect(group?.classList.contains("d_flex")).toBe(true);
    expect(group?.classList.contains("w_full")).toBe(true);
    const treeBtn = screen.getByRole("radio", { name: "Tree" });
    expect(treeBtn.classList.contains("flex_1")).toBe(true);
  });
  describe("an icon-only option", () => {
    const icons = [
      { value: "source", label: "Source", icon: <svg data-testid="code-icon" /> },
      { value: "preview", label: "Preview", icon: <svg data-testid="eye-icon" /> },
    ] as const;

    it("shows only its icon, is named by its label, and says it on hover", () => {
      render(<Segmented value="source" onValueChange={() => {}} options={icons} />);
      const source = screen.getByRole("radio", { name: "Source" });
      expect(source.textContent).toBe("");
      expect(source.querySelector('[data-testid="code-icon"]')).not.toBeNull();
      expect(source.getAttribute("aria-checked")).toBe("true");
      expect(source.getAttribute("aria-label")).toBe("Source");
      expect(source.getAttribute("title")).toBe("Source");
      expect(screen.getByRole("radio", { name: "Preview" }).getAttribute("aria-checked")).toBe(
        "false",
      );
    });

    it("is a square-ish thumb: its own inline padding, from the recipe", () => {
      render(<Segmented value="source" onValueChange={() => {}} options={icons} />);
      const source = screen.getByRole("radio", { name: "Source" });
      expect(source.hasAttribute("data-icon-only")).toBe(true);
      expect([...source.classList].some((c) => c.includes("icon-only") && c.includes("px_"))).toBe(
        true,
      );
      // A text option is not marked.
      render(<Segmented value="tree" onValueChange={() => {}} options={options} />);
      expect(screen.getByRole("radio", { name: "Tree" }).hasAttribute("data-icon-only")).toBe(
        false,
      );
    });

    it("a disabled icon option's reason is still its title", () => {
      render(
        <Segmented
          value="source"
          onValueChange={() => {}}
          options={[
            icons[0],
            { ...icons[1], disabled: true, focusableWhenDisabled: true, tooltip: "No preview" },
          ]}
        />,
      );
      const preview = screen.getByRole("radio", { name: "Preview" });
      expect(preview.getAttribute("title")).toBe("No preview");
    });
  });
  describe("an option disabled but focusable (aria-disabled)", () => {
    const inert = [
      { value: "tree", label: "Tree" },
      {
        value: "flat",
        label: "Flat",
        disabled: true,
        focusableWhenDisabled: true,
        tooltip: "Flat needs a folder",
      },
    ];

    it("stays focusable, says it is disabled, and its reason is its description", () => {
      render(<Segmented value="tree" onValueChange={() => {}} options={inert} />);
      const flat = screen.getByRole("radio", { name: "Flat" });
      expect(flat.hasAttribute("disabled")).toBe(false);
      expect(flat.getAttribute("aria-disabled")).toBe("true");
      flat.focus();
      expect(document.activeElement).toBe(flat);
      // Named by its label, so its title is its accessible description (HTML-AAM).
      expect(flat.getAttribute("title")).toBe("Flat needs a folder");
    });

    it("does nothing when activated", () => {
      const handleValueChange = vi.fn();
      render(<Segmented value="tree" onValueChange={handleValueChange} options={inert} />);
      fireEvent.click(screen.getByRole("radio", { name: "Flat" }));
      expect(handleValueChange).not.toHaveBeenCalled();
    });

    it("is dimmed exactly as a disabled option is", () => {
      render(<Segmented value="tree" onValueChange={() => {}} options={inert} />);
      // Items share one class list; the dimmed rule names both states in one selector.
      const classes = [...screen.getByRole("radio", { name: "Flat" }).classList];
      const dimmed = classes.filter((c) => c.includes(":op_"));
      expect(dimmed.some((c) => c.includes(":disabled") && c.includes("aria-disabled"))).toBe(true);
    });

    it("a plain disabled option stays natively disabled", () => {
      render(
        <Segmented
          value="tree"
          onValueChange={() => {}}
          options={[options[0]!, { value: "flat", label: "Flat", disabled: true }]}
        />,
      );
      const flat = screen.getByRole("radio", { name: "Flat" });
      expect(flat.hasAttribute("disabled")).toBe(true);
      expect(flat.hasAttribute("aria-disabled")).toBe(false);
    });
  });
});
