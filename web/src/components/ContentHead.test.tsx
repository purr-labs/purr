import { beforeEach, describe, expect, it } from "vitest";
import { fireEvent, screen } from "@testing-library/react";

import { renderWithData, resetUi } from "../test/fixtures.tsx";
import { useUi } from "../store.ts";
import { ContentHead } from "./ContentHead.tsx";

describe("ContentHead whitespace toggle", () => {
  beforeEach(() => {
    localStorage.clear();
    resetUi({ scope: "head", path: "src/widget.ts" });
  });

  it("is off by default and flips on click, persisting the choice", () => {
    renderWithData(<ContentHead />);
    const button = screen.getByTitle("Hide whitespace-only changes (w)");
    expect(button.getAttribute("aria-pressed")).toBe("false");

    fireEvent.click(button);
    expect(useUi.getState().hideWhitespace).toBe(true);
    expect(button.getAttribute("aria-pressed")).toBe("true");
    expect(localStorage.getItem("purr.whitespace")).toBe("1");

    fireEvent.click(button);
    expect(useUi.getState().hideWhitespace).toBe(false);
    expect(localStorage.getItem("purr.whitespace")).toBe("0");
  });
});
