import { createRef } from "react";
import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { PictureButton, PictureText } from "./PictureMark.tsx";

describe("PictureMark primitives", () => {
  it("renders a button of its own type, with its ref, name and click", () => {
    const ref = createRef<HTMLButtonElement>();
    const onClick = vi.fn();
    render(
      <PictureButton
        ref={ref}
        shape="box"
        text="takes the lock"
        state="none"
        aria-label="Worker: takes the lock"
        onClick={onClick}
      />,
    );
    const button = screen.getByRole("button", { name: "Worker: takes the lock" });
    expect(button.getAttribute("type")).toBe("button");
    expect(ref.current).toBe(button);
    fireEvent.click(button);
    expect(onClick).toHaveBeenCalledOnce();
  });

  it("marks where the reader is, and what is done", () => {
    const at = (state: "here" | "done" | "none") => (
      <PictureButton shape="chip" text="x" state={state} aria-label="x" />
    );
    const { rerender } = render(at("here"));
    const button = screen.getByRole("button");
    expect(button.getAttribute("aria-current")).toBe("true");
    expect(button.textContent).toBe("xyou are here");
    rerender(at("done"));
    expect(button.hasAttribute("aria-current")).toBe(false);
    expect(button.querySelector("[data-flag] svg")).not.toBeNull();
    rerender(at("none"));
    expect(button.querySelector("[data-flag]")).toBeNull();
  });

  it("keeps the sign with no more than the first piece that cannot break", () => {
    render(<PictureText shape="box" tone="good" text="停止します" />);
    const sign = document.querySelector("[data-words] svg")!;
    expect(sign.parentElement!.textContent).toBe(" 停");
    expect(document.querySelector("[data-words]")!.textContent).toBe(" 停止します");
  });

  it("is no button when it opens nothing, and says what is only to be seen", () => {
    render(
      <PictureText shape="box" text="polls" before="Worker: " after=", good" notes={["4 bytes"]} />,
    );
    expect(screen.queryByRole("button")).toBeNull();
    const mark = document.querySelector("[data-mark]")!;
    expect(mark.textContent).toBe("Worker: polls4 bytes, good");
    expect(screen.getByText("4 bytes").getAttribute("aria-hidden")).toBe("true");
  });
});
