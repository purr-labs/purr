import type { ReactNode } from "react";
import { describe, expect, it, vi } from "vitest";
import { fireEvent, screen } from "@testing-library/react";

import { renderWithData, resetUi } from "../test/fixtures.tsx";
import { MarkdownEditor } from "./MarkdownEditor.tsx";
import { useMentionAutocomplete } from "./MentionAutocomplete.tsx";

/** Five candidates — at the local-match threshold, so no debounced remote search ever fires. */
const CANDIDATES = {
  users: [{ login: "alice" }, { login: "octocat", name: "Mona Octocat" }],
};

/** Mirrors how every real composer wires the editor: mention autocomplete
 * composed in, plus an escape hatch to observe a ⌘↵-style submit. */
const Harness = ({
  onSubmit,
  defaultValue,
}: {
  onSubmit?: (value: string) => void;
  defaultValue?: string;
}): ReactNode => {
  const mention = useMentionAutocomplete();
  return (
    <MarkdownEditor
      defaultValue={defaultValue}
      mentionRef={mention.ref}
      after={mention.popup}
      onKeyDown={(event) => {
        if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
          onSubmit?.(mention.textareaRef.current?.value ?? "");
        }
      }}
    />
  );
};

const getTextarea = (): HTMLTextAreaElement =>
  document.querySelector<HTMLTextAreaElement>("textarea")!;

const writeTab = (): HTMLElement => screen.getByRole("button", { name: "Write" });
const previewTab = (): HTMLElement => screen.getByRole("button", { name: "Preview" });

describe("MarkdownEditor", () => {
  it("Write is active by default and Preview is not", () => {
    resetUi();
    renderWithData(<Harness />, { mentionable: CANDIDATES });
    expect(writeTab().getAttribute("aria-pressed")).toBe("true");
    expect(previewTab().getAttribute("aria-pressed")).toBe("false");
  });

  it("switching to Preview and back preserves the draft", () => {
    resetUi();
    renderWithData(<Harness />, { mentionable: CANDIDATES });
    const textarea = getTextarea();
    fireEvent.change(textarea, { target: { value: "hello **world**" } });
    fireEvent.click(previewTab());
    expect(previewTab().getAttribute("aria-pressed")).toBe("true");
    fireEvent.click(writeTab());
    expect(getTextarea().value).toBe("hello **world**");
  });

  it("renders the preview through the real markdown pipeline (fence + mention)", () => {
    resetUi();
    renderWithData(<Harness />, { mentionable: CANDIDATES });
    const textarea = getTextarea();
    fireEvent.change(textarea, { target: { value: "```\nconst x = 1;\n```\nhi @alice" } });
    fireEvent.click(previewTab());
    const preview = document.querySelector(".md-editor-preview")!;
    expect(preview.querySelector("pre code")?.textContent).toContain("const x = 1;");
    const mentionLink = preview.querySelector("a.mention-link");
    expect(mentionLink?.textContent).toBe("@alice");
    expect(mentionLink?.getAttribute("href")).toBe("https://github.com/alice");
  });

  it("shows a placeholder when there is nothing to preview", () => {
    resetUi();
    renderWithData(<Harness />, { mentionable: CANDIDATES });
    fireEvent.click(previewTab());
    expect(screen.getByText("Nothing to preview")).toBeTruthy();
  });

  it("the Bold toolbar button wraps a real selection", () => {
    resetUi();
    renderWithData(<Harness />, { mentionable: CANDIDATES });
    const textarea = getTextarea();
    fireEvent.change(textarea, { target: { value: "hello world" } });
    textarea.setSelectionRange(6, 11);
    fireEvent.click(screen.getByRole("button", { name: /Bold/ }));
    expect(textarea.value).toBe("hello **world**");
    expect(textarea.selectionStart).toBe(8);
    expect(textarea.selectionEnd).toBe(13);
  });

  it("the Bold toolbar button inserts a placeholder when nothing is selected", () => {
    resetUi();
    renderWithData(<Harness />, { mentionable: CANDIDATES });
    const textarea = getTextarea();
    textarea.setSelectionRange(0, 0);
    fireEvent.click(screen.getByRole("button", { name: /Bold/ }));
    expect(textarea.value).toBe("**bold text**");
    expect(textarea.value.slice(textarea.selectionStart, textarea.selectionEnd)).toBe("bold text");
  });

  it("the Link toolbar button wraps a selection and selects the url placeholder", () => {
    resetUi();
    renderWithData(<Harness />, { mentionable: CANDIDATES });
    const textarea = getTextarea();
    fireEvent.change(textarea, { target: { value: "see docs" } });
    textarea.setSelectionRange(4, 8);
    fireEvent.click(screen.getByRole("button", { name: /Link/ }));
    expect(textarea.value).toBe("see [docs](url)");
    expect(textarea.value.slice(textarea.selectionStart, textarea.selectionEnd)).toBe("url");
  });

  it("⌘B inside the textarea applies bold", () => {
    resetUi();
    renderWithData(<Harness />, { mentionable: CANDIDATES });
    const textarea = getTextarea();
    fireEvent.change(textarea, { target: { value: "hello world" } });
    textarea.setSelectionRange(6, 11);
    fireEvent.keyDown(textarea, { key: "b", metaKey: true });
    expect(textarea.value).toBe("hello **world**");
  });

  it("⌘B outside the textarea does nothing (shortcuts are scoped to the textarea, not the document)", () => {
    resetUi();
    renderWithData(<Harness />, { mentionable: CANDIDATES });
    const textarea = getTextarea();
    fireEvent.change(textarea, { target: { value: "hello world" } });
    fireEvent.keyDown(document.body, { key: "b", metaKey: true });
    expect(textarea.value).toBe("hello world");
  });

  it("⌘↵ still submits (the caller's onKeyDown keeps firing)", () => {
    resetUi();
    const onSubmit = vi.fn();
    renderWithData(<Harness onSubmit={onSubmit} />, { mentionable: CANDIDATES });
    const textarea = getTextarea();
    fireEvent.change(textarea, { target: { value: "ship it" } });
    fireEvent.keyDown(textarea, { key: "Enter", metaKey: true });
    expect(onSubmit).toHaveBeenCalledWith("ship it");
  });

  it("mention autocomplete still functions inside the editor", () => {
    resetUi();
    renderWithData(<Harness />, { mentionable: CANDIDATES });
    const textarea = getTextarea();
    textarea.value = "hi @om";
    textarea.selectionStart = 6;
    textarea.selectionEnd = 6;
    fireEvent.input(textarea);
    expect(screen.getByRole("option", { name: /octocat/ })).toBeTruthy();
    fireEvent.keyDown(textarea, { key: "Enter" });
    expect(textarea.value).toBe("hi @octocat ");
  });

  it("preserves the draft across a mention pick even without a subsequent keystroke before opening Preview", () => {
    resetUi();
    renderWithData(<Harness />, { mentionable: CANDIDATES });
    const textarea = getTextarea();
    textarea.value = "hi @om";
    textarea.selectionStart = 6;
    textarea.selectionEnd = 6;
    fireEvent.input(textarea);
    fireEvent.keyDown(textarea, { key: "Enter" }); // accepts via the mention hook, bypassing onChange
    fireEvent.click(previewTab());
    expect(document.querySelector(".md-editor-preview")?.textContent).toContain("octocat");
  });
});
