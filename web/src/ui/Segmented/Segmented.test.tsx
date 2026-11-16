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
});
