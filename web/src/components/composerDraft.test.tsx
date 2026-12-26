// The draft of any composer (`useComposerDraft`: comments, replies, edits): it
// outlives its box, and so does an upload begun in it.

import { fireEvent, screen, waitFor } from "@testing-library/react";
import { act, type ReactElement, type ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import * as actions from "../actions.ts";
import { discardDraft } from "../actions.ts";
import { asDrafts, conversationDraftKey, editDraftKey, replyDraftKey } from "../lib/drafts.ts";
import { useAttachmentPaste } from "../lib/useAttachmentPaste.ts";
import { saveDraft, useUi } from "../store.ts";
import { renderWithData, resetUi } from "../test/fixtures.tsx";
import { useComposerDraft } from "./DiffPane.tsx";
import { MarkdownEditor } from "./MarkdownEditor.tsx";
import { useMentionAutocomplete } from "./MentionAutocomplete.tsx";

const Box = ({ draftKey, baseline }: { draftKey: string; baseline?: string }): ReactNode => {
  const mention = useMentionAutocomplete();
  const draft = useComposerDraft(
    draftKey,
    mention.textareaRef,
    baseline === undefined ? undefined : { baseline },
  );
  const attach = useAttachmentPaste(mention.textareaRef, { onSettled: draft.onSettled });
  return (
    <>
      <MarkdownEditor
        aria-label="box"
        defaultValue={draft.initial || (baseline ?? "")}
        onBlur={draft.onBlur}
        mentionRef={mention.ref}
        {...attach.handlers}
      />
      <button type="button" onClick={draft.cancel}>
        Cancel
      </button>
      <span data-testid="busy">{String(attach.uploading)}</span>
    </>
  );
};

const box = (): HTMLTextAreaElement => screen.getByLabelText("box");
const type = (value: string): void => {
  fireEvent.change(box(), { target: { value } });
};
const paste = (): void => {
  const files = [new File(["x"], "a.png", { type: "image/png" })];
  fireEvent.paste(box(), { clipboardData: { files, types: ["Files"] } });
};
const drafts = (): Readonly<Record<string, string>> => useUi.getState().drafts;

beforeEach(() => resetUi());
afterEach(() => vi.restoreAllMocks());

describe.each([
  ["a conversation comment", conversationDraftKey(), undefined],
  ["a reply", replyDraftKey("t1"), undefined],
  ["an edit", editDraftKey("c1"), "as posted"],
])("%s", (_what, key, baseline) => {
  const at = (n: number): ReactElement => (
    <Box key={n} draftKey={key} {...(baseline === undefined ? {} : { baseline })} />
  );

  it.each([true, false])(
    "keeps its text when its box is replaced mid-upload (ends well: %s)",
    async (ok) => {
      const upload = Promise.withResolvers<string>();
      vi.spyOn(actions, "uploadAttachment").mockReturnValue(upload.promise);
      const view = renderWithData(at(1));
      type("words ");
      paste();
      view.rerender(at(2));
      expect(box().value).toMatch(/^words !\[Uploading/);
      expect(screen.getByTestId("busy").textContent).toBe("true");
      type(`${box().value}, more`);
      if (ok) upload.resolve("https://x.test/a");
      else upload.reject(new Error("refused"));
      const text = ok ? "words ![a.png](https://x.test/a), more" : "words , more";
      await waitFor(() => expect(box().value).toBe(text));
      expect(screen.getByTestId("busy").textContent).toBe("false");
      fireEvent.blur(box());
      expect(drafts()).toEqual({ [key]: text });
      // What the box holds now is its own text: cleared, it goes.
      type("");
      fireEvent.blur(box());
      expect(drafts()).toEqual({});
    },
  );

  it("cleared right after its upload ended in a box that took it over, it goes", async () => {
    const upload = Promise.withResolvers<string>();
    vi.spyOn(actions, "uploadAttachment").mockReturnValue(upload.promise);
    const view = renderWithData(at(1));
    type("words ");
    paste();
    view.rerender(at(2));
    upload.resolve("https://x.test/a");
    await waitFor(() => expect(box().value).toContain("https://x.test/a"));
    type("");
    fireEvent.blur(box());
    expect(drafts()).toEqual({});
  });

  it("cleared before its box is replaced, it does not come back", () => {
    saveDraft(key, "saved before");
    const view = renderWithData(at(1));
    expect(box().value).toBe("saved before");
    type("");
    view.rerender(at(2));
    expect(box().value).toBe(baseline ?? "");
    fireEvent.blur(box());
    expect(drafts()).toEqual({});
    fireEvent.click(screen.getByText("Cancel"));
    expect(drafts()).toEqual({});
  });
});

it("prose about a placeholder is kept", () => {
  const prose = "docs: `![Uploading shot.png…](#purr-upload-42)`";
  const key = conversationDraftKey();
  expect(asDrafts({ [key]: prose })).toEqual({ [key]: prose });
});

it("another box of the same draft waits for the upload too", async () => {
  const upload = Promise.withResolvers<string>();
  vi.spyOn(actions, "uploadAttachment").mockReturnValue(upload.promise);
  const key = conversationDraftKey();
  renderWithData(
    <>
      <Box draftKey={key} />
      <Box draftKey={key} />
    </>,
  );
  const [first, second] = screen.getAllByLabelText<HTMLTextAreaElement>("box");
  const busy = (): (string | null)[] =>
    screen.getAllByTestId("busy").map(({ textContent }) => textContent);
  const files = [new File(["x"], "a.png", { type: "image/png" })];
  fireEvent.paste(first!, { clipboardData: { files, types: ["Files"] } });
  act(() => first!.blur());
  expect(second!.value).toMatch(/^!\[Uploading/);
  await waitFor(() => expect(busy()).toEqual(["true", "true"]));
  upload.resolve("https://x.test/a");
  await waitFor(() => expect(second!.value).toBe("![a.png](https://x.test/a)"));
  await waitFor(() => expect(busy()).toEqual(["false", "false"]));
});

it("a placeholder whose upload a reload ended is not read back; one still in flight is", async () => {
  const key = conversationDraftKey();
  const upload = Promise.withResolvers<string>();
  vi.spyOn(actions, "uploadAttachment").mockReturnValue(upload.promise);
  const view = renderWithData(<Box draftKey={key} />);
  paste();
  const live = box().value;
  view.unmount();
  const dead = "![Uploading a.png…](#purr-upload-1700000000007)";
  const reply = replyDraftKey("t1");
  expect(asDrafts({ [key]: `a ${live} b ${dead}c`, [reply]: dead })).toEqual({
    [key]: `a ${live} b c`,
  });
  // Discarded meanwhile and undone after it ended: nothing would replace it any more.
  act(() => {
    saveDraft(key, `a ${live}`);
    discardDraft(key);
  });
  upload.resolve("https://x.test/a");
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 20));
  });
  act(() => void useUi.getState().toast?.action?.run());
  expect(drafts()).toEqual({ [key]: "a " });
});
