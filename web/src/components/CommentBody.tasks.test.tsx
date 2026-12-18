// Task checkboxes in a rendered body: clickable only with `onToggleTask`, and every checkbox
// in the body disabled while one tick saves.

import { act, fireEvent, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CommentBody } from "./DiffPane.tsx";
import { renderWithData, resetUi } from "../test/fixtures.tsx";
import { queryClient } from "../queryClient.ts";

const TEXT = "- [ ] a\n- [ ] b";

const boxes = (): HTMLInputElement[] => [
  ...document.querySelectorAll<HTMLInputElement>("input[data-task-line]"),
];

afterEach(() => {
  resetUi();
  queryClient.clear();
});

describe("CommentBody task checkboxes", () => {
  it("stay disabled without onToggleTask", async () => {
    renderWithData(<CommentBody source="published" text={TEXT} incarnation={null} />);
    await waitFor(() => expect(boxes()).toHaveLength(2));
    expect(boxes().every((box) => box.disabled)).toBe(true);
  });

  it("tick through onToggleTask, all disabled while it saves", async () => {
    const save = Promise.withResolvers<boolean>();
    const onToggleTask = vi.fn((_next: string) => save.promise);
    renderWithData(
      <CommentBody source="published" text={TEXT} incarnation={null} onToggleTask={onToggleTask} />,
    );
    await waitFor(() => expect(boxes().every((box) => !box.disabled)).toBe(true));
    fireEvent.click(boxes()[1]!);
    expect(onToggleTask).toHaveBeenCalledWith("- [ ] a\n- [x] b");
    await waitFor(() => expect(boxes().every((box) => box.disabled)).toBe(true));
    await act(async () => {
      save.resolve(true);
      await save.promise;
    });
    await waitFor(() => expect(boxes().every((box) => !box.disabled)).toBe(true));
    expect(onToggleTask).toHaveBeenCalledTimes(1);
  });

  it("revert the tick and re-enable when the save fails", async () => {
    const onToggleTask = vi.fn(() => Promise.resolve(false));
    renderWithData(
      <CommentBody source="published" text={TEXT} incarnation={null} onToggleTask={onToggleTask} />,
    );
    await waitFor(() => expect(boxes().every((box) => !box.disabled)).toBe(true));
    fireEvent.click(boxes()[0]!);
    await waitFor(() => expect(boxes().every((box) => !box.disabled)).toBe(true));
    expect(boxes()[0]!.checked).toBe(false);
  });

  it("revert the tick when the save throws", async () => {
    const onToggleTask = vi.fn(() => Promise.reject(new Error("offline")));
    renderWithData(
      <CommentBody source="published" text={TEXT} incarnation={null} onToggleTask={onToggleTask} />,
    );
    await waitFor(() => expect(boxes().every((box) => !box.disabled)).toBe(true));
    fireEvent.click(boxes()[0]!);
    await waitFor(() => expect(boxes().every((box) => !box.disabled)).toBe(true));
    expect(boxes()[0]!.checked).toBe(false);
  });
});
