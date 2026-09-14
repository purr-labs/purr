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
  newUploadId,
  sanitizeAttachmentName,
  uploadingPlaceholder,
} from "./attachments.ts";

/** This upload's placeholder, for a given upload id. */
const ph = (id: string): string => uploadingPlaceholder("a.png", id);

describe("placeholder and markdown text", () => {
  it("matches GitHub's uploading placeholder text, ellipsis included", () => {
    expect(uploadingPlaceholder("shot.png", "purr-upload-7")).toBe(
      "![Uploading shot.png…](#purr-upload-7)",
    );
  });

  it("mints a distinct id per upload", () => {
    const first = newUploadId();
    const second = newUploadId();
    expect(first).not.toBe(second);
    expect(uploadingPlaceholder("image.png", first)).not.toBe(
      uploadingPlaceholder("image.png", second),
    );
  });

  it("renders image markdown for images", () => {
    expect(attachmentMarkdown("shot.png", "https://x.test/a", "image/png")).toBe(
      "![shot.png](https://x.test/a)",
    );
  });

  // A PDF or zip as `![…]()` is a guaranteed broken image, in purr and on
  // GitHub; GitHub links documents instead.
  it("renders link markdown for documents", () => {
    expect(attachmentMarkdown("spec.pdf", "https://x.test/a", "application/pdf")).toBe(
      "[spec.pdf](https://x.test/a)",
    );
    expect(attachmentMarkdown("logs.zip", "https://x.test/a", "application/zip")).toBe(
      "[logs.zip](https://x.test/a)",
    );
    expect(attachmentMarkdown("notes.txt", "https://x.test/a", "TEXT/PLAIN")).toBe(
      "[notes.txt](https://x.test/a)",
    );
  });
});

describe("sanitizeAttachmentName", () => {
  // The default macOS screenshot name. Brackets and parens in the alt text
  // produce markdown that renders as literal text, no image at all.
  it("defuses brackets and parens", () => {
    const safe = sanitizeAttachmentName("Screen [1] (final).png");
    expect(safe).toBe("Screen__1___final_.png");
    expect(safe).not.toMatch(/[[\]()]/);
  });

  /**
   * The SAME table is asserted server-side in test/attachments.test.ts. The two
   * implementations are deliberate mirrors (the server can't import this module
   * — it pulls in DOM types), so the contract lives in both suites: if either
   * side drifts, its own test fails.
   */
  it("matches the server's sanitizer contract", () => {
    const expected: [string, string][] = [
      ["../../etc/passwd", "etc_passwd"],
      ["-rf.png", "rf.png"],
      ["a b\tc.png", "a_b_c.png"],
      ["...", "attachment"],
      ["", "attachment"],
      ["Screen [1] (final).png", "Screen__1___final_.png"],
      ["shot-2.png", "shot-2.png"],
    ];
    for (const [input, want] of expected) {
      expect(sanitizeAttachmentName(input)).toBe(want);
    }
    expect(sanitizeAttachmentName("x".repeat(400))).toHaveLength(128);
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
    const result = replacePlaceholder(
      `before ${ph("u1")} after`,
      ph("u1"),
      attachmentMarkdown("a.png", "https://x.test/1", "image/png"),
    );
    expect(result?.value).toBe("before ![a.png](https://x.test/1) after");
  });

  it("removes the placeholder when the replacement is empty", () => {
    expect(replacePlaceholder(`x${ph("u1")}y`, ph("u1"), "")?.value).toBe("xy");
  });

  // The user keeps typing during an upload; if they deleted the placeholder,
  // their edit wins and nothing is spliced back in.
  it("returns null when the placeholder is gone", () => {
    expect(replacePlaceholder("user rewrote this", ph("u1"), "x")).toBeNull();
  });

  it("reports the placeholder's span in the original value", () => {
    const result = replacePlaceholder(`ab${ph("u1")}cd`, ph("u1"), "X");
    expect(result?.at).toBe(2);
    expect(result?.end).toBe(2 + ph("u1").length);
    expect(result?.caret).toBe(3);
  });

  // Two pasted screenshots are BOTH named `image.png`. Before each upload got
  // its own id, both placeholders were byte-identical and `indexOf` always hit
  // the first — so when the second upload resolved first, the two URLs were
  // written to each other's placeholder and silently transposed.
  it("targets its own placeholder when two same-named uploads are in flight", () => {
    const first = uploadingPlaceholder("image.png", "u1");
    const second = uploadingPlaceholder("image.png", "u2");
    const both = `${first}${second}`;
    // Out-of-order settle: the SECOND upload resolves first.
    const afterSecond = replacePlaceholder(both, second, "SECOND");
    expect(afterSecond?.value).toBe(`${first}SECOND`);
    const afterFirst = replacePlaceholder(afterSecond?.value ?? "", first, "FIRST");
    expect(afterFirst?.value).toBe("FIRSTSECOND");
  });

  // Someone documenting this very feature types placeholder-shaped prose. The
  // unique id means their text is never mistaken for a live placeholder, and
  // the real placeholder is still found.
  it("ignores placeholder-shaped text the user typed", () => {
    const typed = "![Uploading shot.png…]() <- literal text I am documenting";
    const live = uploadingPlaceholder("shot.png", "u9");
    const result = replacePlaceholder(`${typed}${live}`, live, "REAL");
    expect(result?.value).toBe(`${typed}REAL`);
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

  it("extracts files from transfer.items when transfer.files is empty", () => {
    const blob = new File([new Uint8Array([1, 2, 3])], "pasted.png", { type: "image/png" });
    // oxlint-disable-next-line no-unsafe-type-assertion -- test double for DataTransfer.items
    const mockTransfer = {
      files: [],
      items: [
        {
          kind: "file",
          type: "image/png",
          getAsFile: () => blob,
        },
      ],
    } as unknown as DataTransfer;
    const [file] = filesFromTransfer(mockTransfer);
    expect(file?.name).toBe("pasted.png");
    expect(file?.type).toBe("image/png");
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
