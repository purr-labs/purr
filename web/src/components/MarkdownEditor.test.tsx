import { useMemo, useState, type ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, screen } from "@testing-library/react";

import { queryClient } from "../queryClient.ts";
import { highlightSnippetKey } from "../queries/keys.ts";
import {
  clientOnOrigin,
  makeConversationComment,
  makeReview,
  renderWithData,
  resetUi,
} from "../test/fixtures.tsx";
import { useUi } from "../store.ts";
import { MarkdownEditor } from "./MarkdownEditor.tsx";
import { useMentionAutocomplete } from "./MentionAutocomplete.tsx";
import { SuggestionAnchorProvider } from "./SuggestionDiff.tsx";

afterEach(() => {
  vi.useRealTimers();
});

/** Five candidates — at the local-match threshold, so no debounced remote search ever fires. */
const CANDIDATES = {
  users: [{ login: "alice" }, { login: "octocat", name: "Mona Octocat" }],
};

/** Mirrors how every real composer wires the editor: mention autocomplete
 * composed in, the attachment hook's paste/drop surface, plus an escape hatch
 * to observe a ⌘↵-style submit. */
const Harness = ({
  onSubmit,
  onCancel,
  defaultValue,
  readOnly,
  suggestion,
  onPaste,
  onDrop,
}: {
  onSubmit?: (value: string) => void;
  /** Mirrors every real composer's Escape-cancel wiring. */
  onCancel?: () => void;
  defaultValue?: string;
  readOnly?: boolean;
  suggestion?: readonly string[];
  onPaste?: () => void;
  onDrop?: () => void;
}): ReactNode => {
  const mention = useMentionAutocomplete();
  const anchor = useMemo(
    () => (suggestion !== undefined ? { lines: suggestion, firstLine: 1 } : null),
    [suggestion],
  );
  return (
    <SuggestionAnchorProvider value={anchor}>
      <MarkdownEditor
        defaultValue={defaultValue}
        readOnly={readOnly}
        mentionRef={mention.ref}
        after={mention.popup}
        onPaste={onPaste}
        onDrop={onDrop}
        onKeyDown={(event) => {
          if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
            onSubmit?.(mention.textareaRef.current?.value ?? "");
          }
          if (event.key === "Escape") onCancel?.();
        }}
      />
    </SuggestionAnchorProvider>
  );
};

const getTextarea = (): HTMLTextAreaElement =>
  document.querySelector<HTMLTextAreaElement>("textarea")!;

const writeTab = (): HTMLElement => screen.getByRole("button", { name: "Write" });
const previewTab = (): HTMLElement => screen.getByRole("button", { name: "Preview" });

/** Wraps the harness in a sibling whose OWN state has nothing to do with the
 * editor — for proving Preview reflects a live re-render triggered by
 * something else entirely, not just its own tab-click. */
const RerenderWrapper = (): ReactNode => {
  const [tick, setTick] = useState(0);
  return (
    <div>
      <button onClick={() => setTick((t) => t + 1)}>bump {tick}</button>
      <Harness />
    </div>
  );
};

describe("MarkdownEditor", () => {
  it("Write is active by default and Preview is not", () => {
    resetUi();
    renderWithData(<Harness />, { mentionable: CANDIDATES });
    expect(writeTab().getAttribute("aria-pressed")).toBe("true");
    expect(previewTab().getAttribute("aria-pressed")).toBe("false");
  });

  // #2: Write/Preview is a segmented button group — the SAME markup as the
  // file pane's Flat/Tree group (`.tree-toggle` wrapper, `role="group"`,
  // `.tree-toggle-btn.btn-toggle` buttons), not a bespoke pair of tabs — and
  // it shares one toolbar row with the formatting actions, split left/right.
  it("Write/Preview is a segmented button group, sharing one row with the formatting toolbar", () => {
    resetUi();
    renderWithData(<Harness />, { mentionable: CANDIDATES });
    const group = screen.getByRole("group", { name: "Write or preview" });
    expect(group.getAttribute("data-size")).toBe("default");
    expect(group.contains(writeTab())).toBe(true);
    expect(group.contains(previewTab())).toBe(true);
    const toolbar = screen.getByRole("toolbar", { name: "Formatting" });
    const row = group.closest("[data-md-editor-toolbar-row]");
    expect(row).not.toBeNull();
    expect(row?.contains(toolbar)).toBe(true);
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
    const preview = document.querySelector("[data-md-editor-preview]")!;
    expect(preview.querySelector("pre code")?.textContent).toContain("const x = 1;");
    const mentionLink = preview.querySelector("a.mention-link");
    expect(mentionLink?.textContent).toBe("@alice");
    expect(mentionLink?.getAttribute("href")).toBe("https://github.com/alice");
  });

  // Regression coverage for the `resolveMentionUrl` argument threaded into
  // `markdown()` here: `@alice` above is indistinguishable whether or not
  // that argument is wired (neither the well-known-bots list nor any
  // participant data mentions her, so the plain default wins either way).
  // `claude` is a REAL, distinct human account today, IN ADDITION to being a
  // well-known bot login (verified live) — with this PR's own confirmed
  // data (a `claude` comment authored by a real `User`, not a `Bot`) wired
  // through, her mention must link to her own profile, not the bot's
  // `apps/claude` page. Removing the `resolveMentionUrl` argument from
  // `MarkdownEditor.tsx`'s preview call would fall back to the well-known
  // static list alone and wrongly produce `apps/claude` here.
  it("the preview resolves a mention using THIS PR's own participant data, not just the well-known-bots list", () => {
    resetUi();
    renderWithData(<Harness />, {
      mentionable: CANDIDATES,
      review: makeReview({
        conversation: [makeConversationComment({ author: "claude", authorIsBot: false })],
      }),
    });
    const textarea = getTextarea();
    fireEvent.change(textarea, { target: { value: "cc @claude" } });
    fireEvent.click(previewTab());
    const preview = document.querySelector("[data-md-editor-preview]")!;
    const mentionLink = preview.querySelector("a.mention-link");
    expect(mentionLink?.textContent).toBe("@claude");
    expect(mentionLink?.getAttribute("href")).toBe("https://github.com/claude");
  });

  it("the preview builds mentions and references on the Enterprise origin, and renders them as text with none", () => {
    for (const [origin, hrefs] of [
      [
        "https://ghe.example:8443",
        ["https://ghe.example:8443/alice", "https://ghe.example:8443/cli/cli/issues/9"],
      ],
      [undefined, []],
    ] as const) {
      resetUi();
      const { unmount } = renderWithData(<Harness />, {
        mentionable: CANDIDATES,
        client: clientOnOrigin(origin),
      });
      fireEvent.change(getTextarea(), { target: { value: "hi @alice, see cli/cli#9" } });
      fireEvent.click(previewTab());
      const preview = document.querySelector("[data-md-editor-preview]")!;
      expect(preview.textContent).toContain("hi @alice, see cli/cli#9");
      expect([...preview.querySelectorAll("a")].map((a) => a.getAttribute("href"))).toEqual(hrefs);
      unmount();
    }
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

  // SHOULD-FIX 7: clicking Preview moves focus onto that tab button (the
  // textarea itself is `display: none` and thus unfocusable there), so a
  // keydown handler scoped to the textarea alone never sees "preview, then
  // ship it" — ⌘↵/Escape must keep working with the SAME focus the browser
  // actually leaves them in after that click, not just while the textarea
  // still happens to have it.
  it("⌘↵ still submits while Preview is showing (focus is on the Preview tab button, not the textarea)", () => {
    resetUi();
    const onSubmit = vi.fn();
    renderWithData(<Harness onSubmit={onSubmit} />, { mentionable: CANDIDATES });
    const textarea = getTextarea();
    fireEvent.change(textarea, { target: { value: "ship it" } });
    fireEvent.click(previewTab());
    // The textarea is `display: none` (unfocusable) while Preview is
    // showing, so a real browser leaves focus on the Preview button itself
    // — firing the keydown there (rather than on the now-hidden textarea)
    // is what makes this test actually exercise the fix.
    fireEvent.keyDown(previewTab(), { key: "Enter", metaKey: true });
    expect(onSubmit).toHaveBeenCalledWith("ship it");
  });

  it("Escape still cancels while Preview is showing", () => {
    resetUi();
    const onCancel = vi.fn();
    renderWithData(<Harness onCancel={onCancel} />, { mentionable: CANDIDATES });
    fireEvent.click(previewTab());
    fireEvent.keyDown(previewTab(), { key: "Escape" });
    expect(onCancel).toHaveBeenCalledTimes(1);
  });

  it("⌘↵ in Write mode fires the submit callback exactly once (no double-dispatch from the container handler)", () => {
    resetUi();
    const onSubmit = vi.fn();
    renderWithData(<Harness onSubmit={onSubmit} />, { mentionable: CANDIDATES });
    const textarea = getTextarea();
    fireEvent.change(textarea, { target: { value: "ship it" } });
    fireEvent.keyDown(textarea, { key: "Enter", metaKey: true });
    expect(onSubmit).toHaveBeenCalledTimes(1);
  });

  // SHOULD-FIX 14: the textarea is uncontrolled, and more than one thing
  // (the mention hook's `accept`, an attachment upload settling) mutates
  // `node.value` directly with no React event at all. Preview must read the
  // textarea's LIVE value on every render, not a copy that was only ever
  // refreshed by specific event callbacks (the old "resync on the Preview
  // button's onClick" special case): here, Preview is already open, the
  // value changes underneath it with no event, and the only thing that
  // fires afterwards is a re-render from state that has nothing to do with
  // this editor — the old mirror would never see the update; reading the
  // node directly always does.
  it("a re-render from unrelated state, while Preview is already open, still shows a direct node.value mutation", () => {
    resetUi();
    renderWithData(<RerenderWrapper />, { mentionable: CANDIDATES });
    const textarea = getTextarea();
    fireEvent.change(textarea, { target: { value: "before" } });
    fireEvent.click(previewTab());
    expect(document.querySelector("[data-md-editor-preview]")?.textContent).toContain("before");
    // Mutate directly, with no dispatched event — the same shape as the
    // mention hook's `accept` or the attachment hook's upload-settled swap.
    textarea.value = "after";
    // A re-render triggered by state that has nothing to do with this editor
    // — Preview stays on the whole time, never re-clicked.
    fireEvent.click(screen.getByText(/^bump/));
    expect(document.querySelector("[data-md-editor-preview]")?.textContent).toContain("after");
  });

  it("mention autocomplete still functions inside the editor", () => {
    resetUi();
    renderWithData(<Harness />, { mentionable: CANDIDATES });
    const textarea = getTextarea();
    textarea.value = "hi @oc";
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
    textarea.value = "hi @oc";
    textarea.selectionStart = 6;
    textarea.selectionEnd = 6;
    fireEvent.input(textarea);
    fireEvent.keyDown(textarea, { key: "Enter" }); // accepts via the mention hook, bypassing onChange
    fireEvent.click(previewTab());
    expect(document.querySelector("[data-md-editor-preview]")?.textContent).toContain("octocat");
  });
});

const suggestButton = (): HTMLElement => screen.getByRole("button", { name: "Suggest a change" });

describe("MarkdownEditor suggest-a-change", () => {
  it("offers no affordance when the composer knows no line range", () => {
    resetUi();
    renderWithData(<Harness />, { mentionable: CANDIDATES });
    expect(screen.queryByRole("button", { name: "Suggest a change" })).toBeNull();
    // Nor for a range purr couldn't resolve (an outdated thread, say).
    cleanup();
    renderWithData(<Harness suggestion={[]} />, { mentionable: CANDIDATES });
    expect(screen.queryByRole("button", { name: "Suggest a change" })).toBeNull();
  });

  it("prefills a fence with the range's exact current text and selects it", () => {
    resetUi();
    renderWithData(<Harness suggestion={["  const a = 1;"]} />, { mentionable: CANDIDATES });
    const textarea = getTextarea();
    textarea.setSelectionRange(0, 0);
    fireEvent.click(suggestButton());
    expect(textarea.value).toBe("```suggestion\n  const a = 1;\n```\n");
    // Caret inside the fence, on the prefilled content — typing edits the
    // suggestion, not the fence. Leading whitespace preserved verbatim.
    expect(textarea.value.slice(textarea.selectionStart, textarea.selectionEnd)).toBe(
      "  const a = 1;",
    );
  });

  it("prefills every line of a multi-line range", () => {
    resetUi();
    renderWithData(<Harness suggestion={["if (a) {", "  b();", "}"]} />, {
      mentionable: CANDIDATES,
    });
    const textarea = getTextarea();
    textarea.setSelectionRange(0, 0);
    fireEvent.click(suggestButton());
    expect(textarea.value).toBe("```suggestion\nif (a) {\n  b();\n}\n```\n");
    expect(textarea.value.slice(textarea.selectionStart, textarea.selectionEnd)).toBe(
      "if (a) {\n  b();\n}",
    );
  });

  it("keeps prose already typed, on its own line above the fence", () => {
    resetUi();
    renderWithData(<Harness suggestion={["x"]} />, { mentionable: CANDIDATES });
    const textarea = getTextarea();
    fireEvent.change(textarea, { target: { value: "nit:" } });
    textarea.setSelectionRange(4, 4);
    fireEvent.click(suggestButton());
    expect(textarea.value).toBe("nit:\n\n```suggestion\nx\n```\n");
  });

  it("previews the inserted fence as the mini diff, against the range's current text", () => {
    resetUi();
    renderWithData(<Harness suggestion={["const a = 1;"]} />, { mentionable: CANDIDATES });
    const textarea = getTextarea();
    textarea.setSelectionRange(0, 0);
    fireEvent.click(suggestButton());
    fireEvent.change(textarea, { target: { value: "```suggestion\nconst a = 2;\n```\n" } });
    fireEvent.click(previewTab());
    const preview = document.querySelector("[data-md-editor-preview]")!;
    expect(
      [...preview.querySelectorAll('tr[data-row-kind="del"] [data-excerpt-code]')].map(
        (c) => c.textContent,
      ),
    ).toEqual(["const a = 1;"]);
    expect(
      [...preview.querySelectorAll('tr[data-row-kind="add"] [data-excerpt-code]')].map(
        (c) => c.textContent,
      ),
    ).toEqual(["const a = 2;"]);
  });

  it("coexists with the attachment hook's paste/drop surface", () => {
    // The attachments layer spreads `{...attach.handlers}` onto this same
    // editor: the suggest button must not displace them, and inserting a fence
    // must not stop a paste (or a dragged-in image) from reaching the textarea.
    resetUi();
    const onPaste = vi.fn();
    const onDrop = vi.fn();
    renderWithData(<Harness suggestion={["x"]} onPaste={onPaste} onDrop={onDrop} />, {
      mentionable: CANDIDATES,
    });
    const textarea = getTextarea();
    textarea.setSelectionRange(0, 0);
    fireEvent.click(suggestButton());
    expect(textarea.value).toBe("```suggestion\nx\n```\n");
    fireEvent.paste(textarea);
    fireEvent.drop(textarea);
    expect(onPaste).toHaveBeenCalledTimes(1);
    expect(onDrop).toHaveBeenCalledTimes(1);
  });

  it("previews a plain code fence as a code block, not a suggestion", () => {
    resetUi();
    renderWithData(<Harness suggestion={["const a = 1;"]} />, { mentionable: CANDIDATES });
    fireEvent.change(getTextarea(), { target: { value: "```ts\nconst a = 2;\n```" } });
    fireEvent.click(previewTab());
    const preview = document.querySelector("[data-md-editor-preview]")!;
    expect(preview.querySelector("pre code")?.textContent).toContain("const a = 2;");
    expect(preview.querySelector("table[data-suggestion-diff]")).toBeNull();
  });

  describe("readOnly prop", () => {
    it("locks the textarea and disables toolbar and Write/Preview buttons", () => {
      resetUi();
      renderWithData(<Harness defaultValue="draft" readOnly />, { mentionable: CANDIDATES });
      const textarea = getTextarea();
      expect(textarea.readOnly).toBe(true);

      const write = screen.getByRole("button", { name: "Write" });
      const preview = screen.getByRole("button", { name: "Preview" });
      expect(write.hasAttribute("disabled")).toBe(true);
      expect(preview.hasAttribute("disabled")).toBe(true);

      const toolbarButtons = screen.getAllByRole("button", {
        name: /Bold|Italic|Code|Link|Quote|Bullet list/,
      });
      for (const btn of toolbarButtons) {
        expect(btn.hasAttribute("disabled")).toBe(true);
      }
    });

    it("ignores attachment paste and drop while readOnly", () => {
      resetUi();
      const onPaste = vi.fn();
      const onDrop = vi.fn();
      renderWithData(<Harness defaultValue="draft" readOnly onPaste={onPaste} onDrop={onDrop} />, {
        mentionable: CANDIDATES,
      });
      const textarea = getTextarea();
      fireEvent.paste(textarea);
      fireEvent.drop(textarea);
      expect(onPaste).not.toHaveBeenCalled();
      expect(onDrop).not.toHaveBeenCalled();
    });

    it("ignores toolbar keyboard shortcuts (⌘B) while readOnly", () => {
      resetUi();
      renderWithData(<Harness defaultValue="hello" readOnly />, { mentionable: CANDIDATES });
      const textarea = getTextarea();
      textarea.setSelectionRange(0, 5);
      fireEvent.keyDown(textarea, { key: "b", metaKey: true });
      expect(textarea.value).toBe("hello");
    });
  });

  describe("preview code fence highlighting", () => {
    it("requests missing fences only after text is unchanged for 500 ms, applies cached fences immediately, and aborts in-flight requests when moving on", async () => {
      vi.useFakeTimers();
      resetUi();

      queryClient.setQueryData(
        highlightSnippetKey("/api/pr/L1/highlight/snippets", "typescript", "const cached = 1;\n"),
        {
          status: "ok",
          lines: ['<span class="hl-keyword">const</span> cached = 1;'],
        },
      );

      const firstInFlight = Promise.withResolvers<Response>();
      const secondInFlight = Promise.withResolvers<Response>();
      const signals: AbortSignal[] = [];
      const requestedBodies: unknown[] = [];

      vi.stubGlobal(
        "fetch",
        vi.fn((url: string, init?: RequestInit) => {
          if (url.includes("/highlight/snippets")) {
            if (init?.signal) signals.push(init.signal);
            const body = typeof init?.body === "string" ? JSON.parse(init.body) : {};
            requestedBodies.push(body);
            if (signals.length === 1) return firstInFlight.promise;
            return secondInFlight.promise;
          }
          return Promise.resolve(new Response("{}"));
        }),
      );

      renderWithData(<Harness />, { mentionable: CANDIDATES, client: queryClient });
      const textarea = getTextarea();
      fireEvent.change(textarea, {
        target: {
          value: "```ts\nconst cached = 1;\n```\n\n```ts\nconst draft1 = 2;\n```",
        },
      });
      fireEvent.click(previewTab());

      const codes = [...document.querySelectorAll("[data-md-editor-preview] pre > code.hl-fence")];
      expect(codes).toHaveLength(2);
      // Cached fence applies synchronously on render (0ms)
      expect(codes[0]?.querySelector(".hl-keyword")?.textContent).toBe("const");
      // Missing fence is still escaped and has not been requested yet
      expect(codes[1]?.querySelector(".hl-keyword")).toBeNull();
      expect(requestedBodies).toHaveLength(0);

      // At 499ms: still not requested
      await act(async () => {
        await vi.advanceTimersByTimeAsync(499);
      });
      expect(requestedBodies).toHaveLength(0);

      // Edit before 500ms elapses: resets the 500ms debounce timer
      act(() => {
        fireEvent.click(writeTab());
        fireEvent.change(getTextarea(), {
          target: {
            value: "```ts\nconst cached = 1;\n```\n\n```ts\nconst draft2 = 3;\n```",
          },
        });
        fireEvent.click(previewTab());
      });

      // Cached fence is still applied immediately after the edit
      expect(
        document
          .querySelectorAll("[data-md-editor-preview] pre > code.hl-fence")[0]
          ?.querySelector(".hl-keyword")?.textContent,
      ).toBe("const");
      expect(requestedBodies).toHaveLength(0);

      // Wait 500ms after the new edit: now requests only the missing fence (draft2)
      await act(async () => {
        await vi.advanceTimersByTimeAsync(500);
      });
      expect(requestedBodies).toEqual([
        { snippets: [{ language: "typescript", text: "const draft2 = 3;\n" }] },
      ]);
      expect(signals[0]?.aborted).toBe(false);

      // Moving on while the request is in flight aborts its fetch via TanStack signal
      act(() => {
        fireEvent.click(writeTab());
        fireEvent.change(getTextarea(), {
          target: {
            value: "```ts\nconst cached = 1;\n```\n\n```ts\nconst draft3 = 4;\n```",
          },
        });
        fireEvent.click(previewTab());
      });
      expect(signals[0]?.aborted).toBe(true);

      // After another 500ms, draft3 is requested and resolves
      await act(async () => {
        await vi.advanceTimersByTimeAsync(500);
      });
      expect(requestedBodies).toHaveLength(2);
      expect(requestedBodies[1]).toEqual({
        snippets: [{ language: "typescript", text: "const draft3 = 4;\n" }],
      });

      await act(async () => {
        secondInFlight.resolve(
          new Response(
            JSON.stringify({
              snippets: [
                { status: "ok", lines: ['<span class="hl-keyword">const</span> draft3 = 4;'] },
              ],
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          ),
        );
        await secondInFlight.promise;
        await vi.advanceTimersByTimeAsync(0);
      });

      const finalCodes = [
        ...document.querySelectorAll("[data-md-editor-preview] pre > code.hl-fence"),
      ];
      expect(finalCodes[0]?.querySelector(".hl-keyword")?.textContent).toBe("const");
      expect(finalCodes[1]?.querySelector(".hl-keyword")?.textContent).toBe("const");
      expect(finalCodes[1]?.textContent).toBe("const draft3 = 4;\n");
    });
  });

  it("a footnote click in Preview stays in the preview: no hash change, the PR stays open", () => {
    resetUi();
    renderWithData(<Harness />, { mentionable: CANDIDATES });
    window.location.hash = "";
    fireEvent.change(getTextarea(), { target: { value: "see[^1]\n\n[^1]: the note" } });
    fireEvent.click(previewTab());
    const preview = document.querySelector("[data-md-editor-preview]")!;
    const before = useUi.getState();
    const ref = preview.querySelector("sup a")!;
    expect(fireEvent.click(ref)).toBe(false); // preventDefault was called
    expect(window.location.hash).toBe("");
    expect(useUi.getState()).toBe(before);
    expect(ref.getAttribute("href")?.startsWith("#user-content-fn-1-")).toBe(true);
  });
});
