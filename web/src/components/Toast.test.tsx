import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ACTION_TOAST_MS, TOAST_MS, toast, useUi } from "../store.ts";
import { resetUi } from "../test/fixtures.tsx";
import { Toast } from "./Toast.tsx";

describe("Toast", () => {
  beforeEach(() => {
    resetUi();
    vi.useFakeTimers();
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
  });

  // `#root` is `isolation: isolate`, and sheets portal to <body> — a toast
  // left inside the app's tree paints under any open sheet whatever its
  // z-index, so a failure reported from inside one ("Submit failed: …")
  // looked like nothing happened.
  it("renders at the body level, outside the app's isolated root", () => {
    const { container } = render(<Toast />);
    act(() => {
      toast("Submit failed");
    });
    const node = screen.getByText("Submit failed");
    expect(container.contains(node)).toBe(false);
    expect(node.parentElement).toBe(document.body);
  });

  it("shows a plain message with no button and clears it after the short delay", () => {
    render(<Toast />);
    act(() => {
      toast("Saved");
    });
    expect(screen.getByText("Saved")).toBeTruthy();
    expect(screen.queryByRole("button")).toBeNull();
    act(() => {
      vi.advanceTimersByTime(TOAST_MS);
    });
    expect(useUi.getState().toast).toBeNull();
  });

  it("renders an action as a button that runs it and dismisses the toast", () => {
    const run = vi.fn();
    render(<Toast />);
    act(() => {
      toast("Marked unreviewed", { label: "Undo", run });
    });
    fireEvent.click(screen.getByRole("button", { name: "Undo" }));
    expect(run).toHaveBeenCalledTimes(1);
    expect(useUi.getState().toast).toBeNull();
    expect(screen.queryByText("Marked unreviewed")).toBeNull();
  });

  it("keeps a toast with an action up longer, so it can be reached", () => {
    render(<Toast />);
    act(() => {
      toast("Marked unreviewed", { label: "Undo", run: () => {} });
    });
    act(() => {
      vi.advanceTimersByTime(TOAST_MS);
    });
    expect(screen.getByRole("button", { name: "Undo" })).toBeTruthy();
    act(() => {
      vi.advanceTimersByTime(ACTION_TOAST_MS - TOAST_MS);
    });
    expect(useUi.getState().toast).toBeNull();
  });

  it("a later toast withdraws an earlier one's action", () => {
    render(<Toast />);
    act(() => {
      toast("Marked unreviewed", { label: "Undo", run: () => {} });
    });
    act(() => {
      toast("Note deleted");
    });
    expect(screen.queryByRole("button", { name: "Undo" })).toBeNull();
  });
});
