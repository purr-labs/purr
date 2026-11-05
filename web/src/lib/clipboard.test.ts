import { afterEach, describe, expect, it, vi } from "vitest";
import { CopyError, copyTextWhenReady } from "./clipboard.ts";

describe("copyTextWhenReady", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    Reflect.deleteProperty(navigator, "clipboard");
  });

  it("calls clipboard.write synchronously during the user gesture before text resolves", async () => {
    let writeCalled = false;
    let writtenItem: unknown = null;

    const mockWrite = vi.fn((items: unknown[]) => {
      writeCalled = true;
      writtenItem = items[0];
      return Promise.resolve();
    });

    class MockClipboardItem {
      readonly representations: Record<string, Promise<Blob> | Blob>;
      constructor(items: Record<string, Promise<Blob> | Blob>) {
        this.representations = items;
      }
    }

    vi.stubGlobal("ClipboardItem", MockClipboardItem);
    Object.defineProperty(navigator, "clipboard", {
      value: { write: mockWrite },
      configurable: true,
    });

    const resolvers = Promise.withResolvers<string>();

    // Start the copy call
    const copyPromise = copyTextWhenReady(resolvers.promise);

    // Assert clipboard.write was invoked synchronously before resolvers.promise settled
    expect(writeCalled).toBe(true);
    expect(mockWrite).toHaveBeenCalledTimes(1);
    expect(writtenItem).toBeInstanceOf(MockClipboardItem);

    // Settle the promise
    resolvers.resolve("delayed text");
    const result = await copyPromise;
    expect(result).toBe(true);
  });

  it("re-throws CopyError when the text promise rejects with CopyError", async () => {
    class MockClipboardItem {
      readonly representations: Record<string, Promise<Blob> | Blob>;
      constructor(items: Record<string, Promise<Blob> | Blob>) {
        this.representations = items;
      }
    }

    const mockWrite = vi.fn(async (items: unknown[]) => {
      if (items[0] instanceof MockClipboardItem) {
        const blobPromise = items[0].representations["text/plain"];
        // Simulates WebKit reading the blob promise:
        await blobPromise;
      }
    });

    vi.stubGlobal("ClipboardItem", MockClipboardItem);
    Object.defineProperty(navigator, "clipboard", {
      value: { write: mockWrite },
      configurable: true,
    });

    const promise = (async () => {
      throw new CopyError("Binary file — cannot copy as text");
    })();
    await expect(copyTextWhenReady(promise)).rejects.toThrow("Binary file — cannot copy as text");
  });

  it("falls back to copyToClipboard when ClipboardItem is undefined", async () => {
    vi.stubGlobal("ClipboardItem", undefined);

    const mockWriteText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText: mockWriteText },
      configurable: true,
    });

    const result = await copyTextWhenReady(Promise.resolve("fallback text"));
    expect(result).toBe(true);
    expect(mockWriteText).toHaveBeenCalledWith("fallback text");
  });

  it("falls back to writeText when clipboard.write is refused", async () => {
    vi.stubGlobal(
      "ClipboardItem",
      class {
        constructor(readonly items: Record<string, Promise<Blob>>) {}
      },
    );
    const mockWrite = vi.fn().mockRejectedValue(new DOMException("denied", "NotAllowedError"));
    const mockWriteText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", {
      value: { write: mockWrite, writeText: mockWriteText },
      configurable: true,
    });

    const result = await copyTextWhenReady(Promise.resolve("refused text"));
    expect(result).toBe(true);
    expect(mockWrite).toHaveBeenCalledTimes(1);
    expect(mockWriteText).toHaveBeenCalledWith("refused text");
  });

  it("rejects with CopyError in fallback mode when text promise rejects", async () => {
    vi.stubGlobal("ClipboardItem", undefined);

    const promise = (async () => {
      throw new CopyError("File too large — cannot copy as text");
    })();
    await expect(copyTextWhenReady(promise)).rejects.toThrow(
      "File too large — cannot copy as text",
    );
  });
});
