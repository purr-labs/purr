// Pure attachment text transforms (web/src/lib/attachments.ts) — the
// placeholder/markdown choreography GitHub uses, and the caret arithmetic the
// uncontrolled textareas depend on.

import { describe, expect, it } from "vitest";

import {
  attachmentMarkdown,
  attachmentRejection,
  encodeBase64,
  filesFromTransfer,
  insertAtCursor,
  replacePlaceholder,
  uploadingPlaceholder,
} from "./attachments.ts";

describe("placeholder and markdown text", () => {
  it("matches GitHub's uploading placeholder, ellipsis included", () => {
    expect(uploadingPlaceholder("shot.png")).toBe("![Uploading shot.png…]()");
  });

  it("renders the final image markdown", () => {
    expect(attachmentMarkdown("shot.png", "https://x.test/a")).toBe(
      "![shot.png](https://x.test/a)",
    );
  });
});

describe("insertAtCursor", () => {
  it("inserts at a collapsed caret and reports the caret past the insertion", () => {
    const result = insertAtCursor("ab", 1, 1, "X");
    expect(result.value).toBe("aXb");
    expect(result.caret).toBe(2);
  });

  it("replaces a selection", () => {
    expect(insertAtCursor("hello world", 0, 5, "bye").value).toBe("bye world");
  });

  it("clamps out-of-range offsets instead of producing undefined slices", () => {
    expect(insertAtCursor("ab", 99, 99, "X").value).toBe("abX");
    expect(insertAtCursor("ab", -5, 1, "X").value).toBe("Xb");
    // An inverted range collapses rather than dropping text.
    expect(insertAtCursor("abc", 2, 1, "X").value).toBe("abXc");
  });
});

describe("replacePlaceholder", () => {
  it("swaps the placeholder for the final markdown", () => {
    const value = `before ${uploadingPlaceholder("a.png")} after`;
    const result = replacePlaceholder(
      value,
      uploadingPlaceholder("a.png"),
      attachmentMarkdown("a.png", "https://x.test/1"),
    );
    expect(result?.value).toBe("before ![a.png](https://x.test/1) after");
  });

  it("removes the placeholder when the replacement is empty", () => {
    const result = replacePlaceholder(
      `x${uploadingPlaceholder("a.png")}y`,
      uploadingPlaceholder("a.png"),
      "",
    );
    expect(result?.value).toBe("xy");
  });

  // The user keeps typing during an upload; if they deleted the placeholder,
  // their edit wins and nothing is spliced back in.
  it("returns null when the placeholder is gone", () => {
    expect(replacePlaceholder("user rewrote this", uploadingPlaceholder("a.png"), "x")).toBeNull();
  });

  it("only replaces the first occurrence, so two uploads of one name don't collide", () => {
    const p = uploadingPlaceholder("a.png");
    const result = replacePlaceholder(`${p}${p}`, p, "ONE");
    expect(result?.value).toBe(`ONE${p}`);
  });
});

describe("attachmentRejection", () => {
  it("accepts allowed images under the cap", () => {
    expect(attachmentRejection({ name: "a.png", type: "image/png", size: 1024 })).toBeNull();
    expect(attachmentRejection({ name: "a.PNG", type: "IMAGE/PNG", size: 1024 })).toBeNull();
  });

  it("rejects disallowed types, oversize and empty files", () => {
    expect(attachmentRejection({ name: "a.html", type: "text/html", size: 10 })).toMatch(
      /unsupported file type/,
    );
    expect(
      attachmentRejection({ name: "a.png", type: "image/png", size: 11 * 1024 * 1024 }),
    ).toMatch(/larger than 10MB/);
    expect(attachmentRejection({ name: "a.png", type: "image/png", size: 0 })).toMatch(/empty/);
  });
});

/**
 * A stand-in DataTransfer: jsdom's real one cannot carry files, and
 * `filesFromTransfer` only ever reads `.files`. The single cast in the suite.
 */
const transfer = (...files: File[]): DataTransfer =>
  // oxlint-disable-next-line no-unsafe-type-assertion -- test double for the one field read
  ({ files }) as unknown as DataTransfer;

describe("filesFromTransfer", () => {
  it("is empty for a transfer with no files (a plain text paste)", () => {
    expect(filesFromTransfer(null)).toEqual([]);
    expect(filesFromTransfer(transfer())).toEqual([]);
  });

  it("names an unnamed pasted screenshot after its type", () => {
    const blob = new File([new Uint8Array([1, 2, 3])], "", { type: "image/png" });
    const [file] = filesFromTransfer(transfer(blob));
    expect(file?.name).toBe("image.png");
    expect(file?.type).toBe("image/png");
  });

  it("keeps a real filename from a drop", () => {
    const blob = new File([new Uint8Array([1])], "diagram.gif", { type: "image/gif" });
    const [file] = filesFromTransfer(transfer(blob));
    expect(file?.name).toBe("diagram.gif");
  });

  it("maps svg+xml to a plain .svg name", () => {
    const blob = new File([new Uint8Array([1])], "", { type: "image/svg+xml" });
    expect(filesFromTransfer(transfer(blob))[0]?.name).toBe("image.svg");
  });
});

describe("encodeBase64", () => {
  it("round-trips bytes through the server's expected encoding", () => {
    const bytes = new Uint8Array([0, 1, 2, 253, 254, 255]);
    const encoded = encodeBase64(bytes.buffer);
    expect(encoded).toBe("AAEC/f7/");
    expect(Uint8Array.from(atob(encoded), (c) => c.charCodeAt(0))).toEqual(bytes);
  });

  it("handles payloads past the fromCharCode argument limit", () => {
    const big = new Uint8Array(200_000).fill(65);
    expect(atob(encodeBase64(big.buffer)).length).toBe(200_000);
  });
});
