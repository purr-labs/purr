// useAttachmentPaste (web/src/lib/useAttachmentPaste.ts): the paste/drag-drop
// upload choreography against an uncontrolled textarea — placeholder in at the
// caret immediately, swapped for the final markdown on success, removed plus a
// toast on failure.

import { useRef, type ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, screen, waitFor } from "@testing-library/react";

import { renderWithData, resetUi } from "../test/fixtures.tsx";
import { useAttachmentPaste } from "./useAttachmentPaste.ts";
import { useUi } from "../store.ts";
import * as actions from "../actions.ts";
import { MarkdownEditor } from "../components/MarkdownEditor.tsx";
import { useMentionAutocomplete } from "../components/MentionAutocomplete.tsx";

const Harness = ({ onSettled }: { onSettled?: (value: string) => void } = {}): ReactNode => {
  const ref = useRef<HTMLTextAreaElement | null>(null);
  const attach = useAttachmentPaste(ref, onSettled ? { onSettled } : {});
  return (
    <div>
      <textarea ref={ref} data-testid="composer" {...attach.handlers} />
      <span data-testid="uploading">{attach.uploading ? "busy" : "idle"}</span>
    </div>
  );
};

const png = (name = "shot.png"): File =>
  new File([new Uint8Array([137, 80, 78, 71])], name, { type: "image/png" });

/** A paste/drop payload — jsdom's DataTransfer can't carry files, so this stands in. */
const transfer = (...files: File[]): unknown => ({ files, types: ["Files"] });

interface Deferred {
  promise: Promise<string>;
  resolve: (url: string) => void;
}

/** An upload the test resolves by hand, to act on the in-flight window. */
const deferred = (): Deferred => {
  let resolve: (url: string) => void = noop;
  const promise = new Promise<string>((r) => {
    resolve = r;
  });
  return { promise, resolve: (url) => resolve(url) };
};

function noop(): void {
  // replaced synchronously by the Promise executor above
}

const composer = (): HTMLTextAreaElement => screen.getByTestId("composer");

/** The real production shape: MarkdownEditor owns the textarea and forwards the handlers. */
const EditorHarness = (): ReactNode => {
  const mention = useMentionAutocomplete();
  const attach = useAttachmentPaste(mention.textareaRef);
  return (
    <MarkdownEditor
      aria-label="composer"
      mentionRef={mention.ref}
      after={mention.popup}
      {...attach.handlers}
    />
  );
};

const editorTextarea = (): HTMLTextAreaElement => screen.getByLabelText("composer");

/**
 * Mirrors ReviewBar: unmountable, and records the blur value via `noteValue` so
 * a settle after unmount still knows what the skipped save should have written.
 */
const Unmountable = ({
  mounted,
  onSettled,
}: {
  mounted: boolean;
  onSettled: (value: string) => void;
}): ReactNode => {
  const ref = useRef<HTMLTextAreaElement | null>(null);
  const attach = useAttachmentPaste(ref, { onSettled });
  if (!mounted) return null;
  return (
    <textarea
      ref={ref}
      data-testid="composer"
      {...attach.handlers}
      onBlur={(event) => {
        if (attach.uploading) attach.noteValue(event.target.value);
      }}
    />
  );
};

const typeInto = (text: string): void => {
  const node = composer();
  node.value = text;
  node.selectionStart = text.length;
  node.selectionEnd = text.length;
};

beforeEach(() => {
  resetUi();
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("paste", () => {
  it("inserts the uploading placeholder at the caret, then swaps in the markdown", async () => {
    const upload = vi
      .spyOn(actions, "uploadAttachment")
      .mockResolvedValue("https://github.test/user-attachments/assets/u-1");
    renderWithData(<Harness />);
    typeInto("see ");

    fireEvent.paste(composer(), { clipboardData: transfer(png()) });

    // The placeholder is synchronous — the user sees it before the upload lands.
    // The id is minted per upload, so match the shape rather than a fixed value.
    expect(composer().value).toMatch(/^see !\[Uploading shot\.png…\]\(#purr-upload-\d+\)$/);
    expect(screen.getByTestId("uploading").textContent).toBe("busy");

    await waitFor(() => {
      expect(composer().value).toBe(
        "see ![shot.png](https://github.test/user-attachments/assets/u-1)",
      );
    });
    expect(screen.getByTestId("uploading").textContent).toBe("idle");
    expect(upload).toHaveBeenCalledTimes(1);
  });

  it("leaves the caret after the inserted markdown", async () => {
    vi.spyOn(actions, "uploadAttachment").mockResolvedValue("https://x.test/a");
    renderWithData(<Harness />);
    typeInto("");
    fireEvent.paste(composer(), { clipboardData: transfer(png()) });
    await waitFor(() => {
      expect(composer().value).toBe("![shot.png](https://x.test/a)");
    });
    expect(composer().selectionStart).toBe("![shot.png](https://x.test/a)".length);
  });

  // A normal text paste must still paste text: the hook only claims the event
  // when the clipboard actually carries files.
  it("ignores a paste with no files", () => {
    const upload = vi.spyOn(actions, "uploadAttachment");
    renderWithData(<Harness />);
    const event = new Event("paste", { bubbles: true, cancelable: true });
    Object.defineProperty(event, "clipboardData", { value: { files: [], types: ["text/plain"] } });
    fireEvent(composer(), event);
    expect(event.defaultPrevented).toBe(false);
    expect(upload).not.toHaveBeenCalled();
  });

  it("preserves text typed while the upload was in flight", async () => {
    const upload = deferred();
    vi.spyOn(actions, "uploadAttachment").mockReturnValue(upload.promise);
    renderWithData(<Harness />);
    typeInto("");
    fireEvent.paste(composer(), { clipboardData: transfer(png()) });
    // The user keeps typing around the placeholder.
    composer().value = `${composer().value} and more`;
    upload.resolve("https://x.test/a");
    await waitFor(() => {
      expect(composer().value).toBe("![shot.png](https://x.test/a) and more");
    });
  });

  it("does nothing if the user deleted the placeholder before the upload landed", async () => {
    const upload = deferred();
    vi.spyOn(actions, "uploadAttachment").mockReturnValue(upload.promise);
    renderWithData(<Harness />);
    fireEvent.paste(composer(), { clipboardData: transfer(png()) });
    typeInto("never mind");
    upload.resolve("https://x.test/a");
    await waitFor(() => {
      expect(screen.getByTestId("uploading").textContent).toBe("idle");
    });
    expect(composer().value).toBe("never mind");
  });
});

describe("failure", () => {
  it("removes the placeholder and toasts", async () => {
    vi.spyOn(actions, "uploadAttachment").mockRejectedValue(new Error("boom"));
    renderWithData(<Harness />);
    typeInto("keep ");

    fireEvent.paste(composer(), { clipboardData: transfer(png()) });
    expect(composer().value).toMatch(/^keep !\[Uploading shot\.png…\]\(#purr-upload-\d+\)$/);

    await waitFor(() => {
      // The placeholder must not survive — it would post as a broken image.
      expect(composer().value).toBe("keep ");
    });
    expect(useUi.getState().toast?.message).toMatch(/Couldn't attach shot\.png/);
    expect(useUi.getState().toast?.message).toMatch(/boom/);
  });

  it("reports an offline upload with the standard offline toast", async () => {
    const { OfflineError } = await import("../api.ts");
    vi.spyOn(actions, "uploadAttachment").mockRejectedValue(new OfflineError("offline"));
    renderWithData(<Harness />);
    fireEvent.paste(composer(), { clipboardData: transfer(png()) });
    await waitFor(() => {
      expect(useUi.getState().toast?.message).toBe(actions.OFFLINE_TOAST);
    });
    expect(composer().value).toBe("");
  });

  it("rejects an unsupported type locally, without uploading", () => {
    const upload = vi.spyOn(actions, "uploadAttachment");
    renderWithData(<Harness />);
    const bad = new File([new Uint8Array([1])], "evil.html", { type: "text/html" });
    fireEvent.paste(composer(), { clipboardData: transfer(bad) });
    expect(upload).not.toHaveBeenCalled();
    expect(composer().value).toBe("");
    expect(useUi.getState().toast?.message).toMatch(/unsupported file type/);
  });
});

describe("drag and drop", () => {
  it("uploads a dropped file the same way a pasted one goes", async () => {
    vi.spyOn(actions, "uploadAttachment").mockResolvedValue("https://x.test/dropped");
    renderWithData(<Harness />);
    fireEvent.drop(composer(), { dataTransfer: transfer(png("diagram.gif")) });
    await waitFor(() => {
      expect(composer().value).toBe("![diagram.gif](https://x.test/dropped)");
    });
  });

  it("claims dragover for a file drag so the browser doesn't navigate away", () => {
    renderWithData(<Harness />);
    const over = new Event("dragover", { bubbles: true, cancelable: true });
    Object.defineProperty(over, "dataTransfer", { value: { types: ["Files"], files: [] } });
    fireEvent(composer(), over);
    expect(over.defaultPrevented).toBe(true);
  });

  it("leaves a text drag alone", () => {
    renderWithData(<Harness />);
    const over = new Event("dragover", { bubbles: true, cancelable: true });
    Object.defineProperty(over, "dataTransfer", { value: { types: ["text/plain"], files: [] } });
    fireEvent(composer(), over);
    expect(over.defaultPrevented).toBe(false);
  });

  it("binds every dropped file's upload at the drop, each queued inside its upload", () => {
    const upload = deferred();
    const spy = vi.spyOn(actions, "uploadAttachment").mockReturnValue(upload.promise);
    renderWithData(<Harness />);
    fireEvent.drop(composer(), { dataTransfer: transfer(png("a.png"), png("b.png")) });
    // Both started in the drop's own tick, the second not waiting behind the first.
    expect(spy.mock.calls.map((call) => [call[0].name, typeof call[2]])).toEqual([
      ["a.png", "function"],
      ["b.png", "function"],
    ]);
    upload.resolve("https://x.test/a");
  });

  it("handles a multi-file drop, settling the busy flag exactly once", async () => {
    vi.spyOn(actions, "uploadAttachment").mockImplementation((file: File) =>
      Promise.resolve(`https://x.test/${file.name}`),
    );
    renderWithData(<Harness />);
    fireEvent.drop(composer(), { dataTransfer: transfer(png("a.png"), png("b.png")) });
    await waitFor(() => {
      expect(composer().value).toBe("![a.png](https://x.test/a.png)![b.png](https://x.test/b.png)");
    });
    expect(screen.getByTestId("uploading").textContent).toBe("idle");
  });
});

// Every real composer renders through MarkdownEditor, which OWNS the textarea
// and forwards onPaste/onDrop/onDragOver. These pin that pass-through, so a
// future prop-surface change can't silently unwire attachments app-wide.
describe("through MarkdownEditor", () => {
  it("uploads a pasted image and inserts the markdown", async () => {
    vi.spyOn(actions, "uploadAttachment").mockResolvedValue("https://x.test/via-editor");
    renderWithData(<EditorHarness />);
    fireEvent.paste(editorTextarea(), { clipboardData: transfer(png()) });
    expect(editorTextarea().value).toMatch(/^!\[Uploading shot\.png…\]\(#purr-upload-\d+\)$/);
    await waitFor(() => {
      expect(editorTextarea().value).toBe("![shot.png](https://x.test/via-editor)");
    });
  });

  it("uploads a dropped image, and claims dragover", async () => {
    vi.spyOn(actions, "uploadAttachment").mockResolvedValue("https://x.test/dropped");
    renderWithData(<EditorHarness />);
    const over = new Event("dragover", { bubbles: true, cancelable: true });
    Object.defineProperty(over, "dataTransfer", { value: { types: ["Files"], files: [] } });
    fireEvent(editorTextarea(), over);
    expect(over.defaultPrevented).toBe(true);

    fireEvent.drop(editorTextarea(), { dataTransfer: transfer(png()) });
    await waitFor(() => {
      expect(editorTextarea().value).toBe("![shot.png](https://x.test/dropped)");
    });
  });

  // The editor mirrors the textarea into state for Preview, and re-reads the
  // live node when Preview opens (the mention hook writes `value` directly
  // too) — so an attachment inserted by direct mutation must still preview.
  it("previews an inserted attachment once the server lets it load", async () => {
    vi.spyOn(actions, "uploadAttachment").mockResolvedValue("https://x.test/p.png");
    const asked: string[][] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation((_input, init) => {
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the client's own body
      const { urls } = JSON.parse(typeof init?.body === "string" ? init.body : "{}") as {
        urls: string[];
      };
      asked.push(urls);
      const text = JSON.stringify({ urls: urls.map(() => ({ kind: "direct" })) });
      const response = new Response(text, { headers: { "content-type": "application/json" } });
      response.json = () => Promise.resolve(JSON.parse(text));
      return Promise.resolve(response);
    });
    renderWithData(<EditorHarness />);
    fireEvent.paste(editorTextarea(), { clipboardData: transfer(png()) });
    await waitFor(() => {
      expect(editorTextarea().value).toBe("![shot.png](https://x.test/p.png)");
    });
    fireEvent.click(screen.getByRole("button", { name: "Preview" }));
    await waitFor(() => {
      expect(document.querySelector("[data-md-editor-preview] img")?.getAttribute("src")).toBe(
        "https://x.test/p.png",
      );
    });
    expect(asked).toEqual([["https://x.test/p.png"]]);
  });
});

// BLOCKER 2's core: a composer that skips its blur save while uploading must
// get the settle callback on EVERY path, or that save is lost forever.
describe("settle always reports", () => {
  it("reports the swapped value after the textarea unmounts mid-upload", async () => {
    const upload = deferred();
    vi.spyOn(actions, "uploadAttachment").mockReturnValue(upload.promise);
    const onSettled = vi.fn();
    const view = renderWithData(<Unmountable mounted onSettled={onSettled} />);

    typeInto("my review body ");
    fireEvent.paste(composer(), { clipboardData: transfer(png()) });
    // Blur while uploading: the save is skipped, so noteValue is the only record.
    fireEvent.blur(composer());
    // The drawer closes — the textarea is gone before the upload lands.
    view.rerender(<Unmountable mounted={false} onSettled={onSettled} />);
    upload.resolve("https://x.test/a");

    await waitFor(() => {
      expect(onSettled).toHaveBeenCalledWith(
        "my review body ![shot.png](https://x.test/a)",
        expect.anything(),
        expect.objectContaining({ placeholder: expect.stringContaining("#purr-upload-") }),
      );
    });
  });

  it("reports even when the user deleted the placeholder mid-upload", async () => {
    const upload = deferred();
    vi.spyOn(actions, "uploadAttachment").mockReturnValue(upload.promise);
    const onSettled = vi.fn();
    renderWithData(<Unmountable mounted onSettled={onSettled} />);
    fireEvent.paste(composer(), { clipboardData: transfer(png()) });
    typeInto("never mind");
    upload.resolve("https://x.test/a");
    // The skipped blur still has to be replayed, with the user's text intact.
    await waitFor(() => {
      expect(onSettled).toHaveBeenCalledWith(
        "never mind",
        expect.anything(),
        expect.objectContaining({ placeholder: expect.stringContaining("#purr-upload-") }),
      );
    });
  });

  it("reports on failure too", async () => {
    vi.spyOn(actions, "uploadAttachment").mockRejectedValue(new Error("boom"));
    const onSettled = vi.fn();
    renderWithData(<Unmountable mounted onSettled={onSettled} />);
    typeInto("keep ");
    fireEvent.paste(composer(), { clipboardData: transfer(png()) });
    await waitFor(() => {
      expect(onSettled).toHaveBeenCalledWith(
        "keep ",
        expect.anything(),
        expect.objectContaining({ placeholder: expect.stringContaining("#purr-upload-") }),
      );
    });
  });
});

// SHOULD-FIX 6: the old guard (`caret >= indexOf(placeholder)`) was true for a
// caret anywhere at or after the placeholder, so it yanked the caret backwards
// whenever an upload settled while the user was typing past it.
describe("caret handling on settle", () => {
  it("leaves the caret where the user is typing, shifted by the length change", async () => {
    const upload = deferred();
    vi.spyOn(actions, "uploadAttachment").mockReturnValue(upload.promise);
    renderWithData(<Harness />);
    typeInto("");
    fireEvent.paste(composer(), { clipboardData: transfer(png()) });
    const placeholderLength = composer().value.length;

    // The user keeps typing AFTER the placeholder.
    const typed = " and then some more words";
    composer().value = `${composer().value}${typed}`;
    const caret = composer().value.length;
    composer().selectionStart = caret;
    composer().selectionEnd = caret;

    upload.resolve("https://x.test/a");
    await waitFor(() => {
      expect(composer().value).toBe(`![shot.png](https://x.test/a)${typed}`);
    });
    // Still at the end of what they typed, not dragged back to the image.
    const markdownLength = "![shot.png](https://x.test/a)".length;
    expect(composer().selectionStart).toBe(caret + (markdownLength - placeholderLength));
    expect(composer().value.slice(composer().selectionStart)).toBe("");
  });

  it("follows the replacement when the caret sat inside the placeholder", async () => {
    vi.spyOn(actions, "uploadAttachment").mockResolvedValue("https://x.test/a");
    renderWithData(<Harness />);
    typeInto("");
    fireEvent.paste(composer(), { clipboardData: transfer(png()) });
    await waitFor(() => {
      expect(composer().value).toBe("![shot.png](https://x.test/a)");
    });
    expect(composer().selectionStart).toBe("![shot.png](https://x.test/a)".length);
  });

  it("leaves a caret before the placeholder untouched", async () => {
    const upload = deferred();
    vi.spyOn(actions, "uploadAttachment").mockReturnValue(upload.promise);
    renderWithData(<Harness />);
    typeInto("prefix ");
    fireEvent.paste(composer(), { clipboardData: transfer(png()) });
    composer().selectionStart = 3;
    composer().selectionEnd = 3;
    upload.resolve("https://x.test/a");
    await waitFor(() => {
      expect(composer().value).toBe("prefix ![shot.png](https://x.test/a)");
    });
    expect(composer().selectionStart).toBe(3);
  });
});

describe("document attachments", () => {
  // SHOULD-FIX 8: `![spec.pdf](…)` is a guaranteed broken image.
  it("inserts a plain link for a PDF, not image markdown", async () => {
    vi.spyOn(actions, "uploadAttachment").mockResolvedValue("https://x.test/spec");
    renderWithData(<Harness />);
    const pdf = new File([new Uint8Array([37, 80])], "spec.pdf", { type: "application/pdf" });
    fireEvent.paste(composer(), { clipboardData: transfer(pdf) });
    await waitFor(() => {
      expect(composer().value).toBe("[spec.pdf](https://x.test/spec)");
    });
  });
});

describe("filenames", () => {
  // SHOULD-FIX 9: the alt text and the uploaded name have to agree, and
  // brackets/parens in either produce markdown that never renders.
  it("uses the sanitized name for both the placeholder and the markdown", async () => {
    const upload = deferred();
    const spy = vi.spyOn(actions, "uploadAttachment").mockReturnValue(upload.promise);
    renderWithData(<Harness />);
    fireEvent.paste(composer(), { clipboardData: transfer(png("Screen [1] (final).png")) });
    expect(composer().value).toContain("Uploading Screen__1___final_.png…");
    expect(composer().value).not.toMatch(/[[\]]Screen/);

    upload.resolve("https://x.test/a");
    await waitFor(() => {
      expect(composer().value).toBe("![Screen__1___final_.png](https://x.test/a)");
    });
    // The server sanitizes the name it uploads under identically, so the two agree.
    expect(spy.mock.calls[0]?.[0].name).toBe("Screen [1] (final).png");
  });
});

describe("onSettled", () => {
  // The ReviewBar body persists on blur; an upload that lands afterwards must
  // still push the swapped markdown through the save path.
  it("reports the settled value for blur-persisted composers", async () => {
    vi.spyOn(actions, "uploadAttachment").mockResolvedValue("https://x.test/a");
    const onSettled = vi.fn();
    renderWithData(<Harness onSettled={onSettled} />);
    fireEvent.paste(composer(), { clipboardData: transfer(png()) });
    await waitFor(() => {
      expect(onSettled).toHaveBeenCalledWith(
        "![shot.png](https://x.test/a)",
        expect.anything(),
        expect.objectContaining({ placeholder: expect.stringContaining("#purr-upload-") }),
      );
    });
  });
});
