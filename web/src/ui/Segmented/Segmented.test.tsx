import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { Segmented } from "./Segmented.tsx";

describe("Segmented primitive", () => {
  const options = [
    { value: "tree", label: "Tree" },
    { value: "flat", label: "Flat" },
  ];

  it("renders options and reflects selection", () => {
    render(
      <Segmented value="tree" onValueChange={() => {}} options={options} aria-label="View mode" />,
    );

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

  it("renders mini size with mini class", () => {
    const { container } = render(
      <Segmented value="tree" onValueChange={() => {}} options={options} size="mini" />,
    );

    const group = container.querySelector('[role="group"]');
    expect(group?.classList.contains("mini")).toBe(true);
  });
});
