import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, screen } from "@testing-library/react";
import { QueryClient } from "@tanstack/react-query";

import {
  fixtureRef,
  makeCommit,
  makeFile,
  makeRangeView,
  makeSession,
  renderWithData,
  resetUi,
  seedRangeView,
} from "../test/fixtures.tsx";
import { queryClient } from "../queryClient.ts";
import { installPrScope } from "../queries/acting.ts";
import { useUi } from "../store.ts";
import { CopyFileMenu } from "./CopyFileMenu.tsx";

describe("CopyFileMenu", () => {
  let writeText: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    queryClient.clear();
    resetUi({ pr: fixtureRef, scope: "head", path: "src/widget.ts" });
    writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText },
      configurable: true,
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    Reflect.deleteProperty(navigator, "clipboard");
    queryClient.clear();
  });

  describe("items shown and hidden per file status", () => {
    it("shows Copy path, Copy new version, Copy patch for added file (no Copy old version)", async () => {
      const file = makeFile("src/added.ts", { status: "added" });
      renderWithData(<CopyFileMenu file={file} path="src/added.ts" />);

      fireEvent.click(screen.getByRole("button", { name: "Copy…" }));

      expect(await screen.findByRole("menuitem", { name: "Copy path" })).toBeDefined();
      expect(screen.getByRole("menuitem", { name: "Copy new version" })).toBeDefined();
      expect(screen.getByRole("menuitem", { name: "Copy patch" })).toBeDefined();
      expect(screen.queryByRole("menuitem", { name: "Copy old version" })).toBeNull();
    });

    it("shows Copy path, Copy old version, Copy patch for removed file (no Copy new version)", async () => {
      const file = makeFile("src/removed.ts", { status: "removed" });
      renderWithData(<CopyFileMenu file={file} path="src/removed.ts" />);

      fireEvent.click(screen.getByRole("button", { name: "Copy…" }));

      expect(await screen.findByRole("menuitem", { name: "Copy path" })).toBeDefined();
      expect(screen.getByRole("menuitem", { name: "Copy old version" })).toBeDefined();
      expect(screen.getByRole("menuitem", { name: "Copy patch" })).toBeDefined();
      expect(screen.queryByRole("menuitem", { name: "Copy new version" })).toBeNull();
    });

    it("shows all copy options for modified file", async () => {
      const file = makeFile("src/modified.ts", { status: "modified" });
      renderWithData(<CopyFileMenu file={file} path="src/modified.ts" />);

      fireEvent.click(screen.getByRole("button", { name: "Copy…" }));

      expect(await screen.findByRole("menuitem", { name: "Copy path" })).toBeDefined();
      expect(screen.getByRole("menuitem", { name: "Copy new version" })).toBeDefined();
      expect(screen.getByRole("menuitem", { name: "Copy old version" })).toBeDefined();
      expect(screen.getByRole("menuitem", { name: "Copy patch" })).toBeDefined();
    });

    it("shows all copy options for renamed file", async () => {
      const file = makeFile("src/new.ts", {
        status: "renamed",
        oldPath: "src/old.ts",
        path: "src/new.ts",
      });
      renderWithData(<CopyFileMenu file={file} path="src/new.ts" />);

      fireEvent.click(screen.getByRole("button", { name: "Copy…" }));

      expect(await screen.findByRole("menuitem", { name: "Copy path" })).toBeDefined();
      expect(screen.getByRole("menuitem", { name: "Copy new version" })).toBeDefined();
      expect(screen.getByRole("menuitem", { name: "Copy old version" })).toBeDefined();
      expect(screen.getByRole("menuitem", { name: "Copy patch" })).toBeDefined();
    });

    it("hides Copy old version for copied file (status: 'copied')", async () => {
      const file = makeFile("src/copied.ts", { status: "copied" });
      renderWithData(<CopyFileMenu file={file} path="src/copied.ts" />);

      fireEvent.click(screen.getByRole("button", { name: "Copy…" }));

      expect(await screen.findByRole("menuitem", { name: "Copy path" })).toBeDefined();
      expect(screen.getByRole("menuitem", { name: "Copy new version" })).toBeDefined();
      expect(screen.getByRole("menuitem", { name: "Copy patch" })).toBeDefined();
      expect(screen.queryByRole("menuitem", { name: "Copy old version" })).toBeNull();
    });

    it("hides Copy patch and Copy new/old version when file is null (keeps Copy path)", async () => {
      renderWithData(<CopyFileMenu file={null} path="src/unknown.ts" />);

      fireEvent.click(screen.getByRole("button", { name: "Copy…" }));

      expect(await screen.findByRole("menuitem", { name: "Copy path" })).toBeDefined();
      expect(screen.queryByRole("menuitem", { name: "Copy new version" })).toBeNull();
      expect(screen.queryByRole("menuitem", { name: "Copy old version" })).toBeNull();
      expect(screen.queryByRole("menuitem", { name: "Copy patch" })).toBeNull();
    });
  });

  describe("copying file path", () => {
    it("copies path to clipboard and toasts", async () => {
      const file = makeFile("src/widget.ts");
      renderWithData(<CopyFileMenu file={file} path="src/widget.ts" />);

      fireEvent.click(screen.getByRole("button", { name: "Copy…" }));
      fireEvent.click(await screen.findByRole("menuitem", { name: "Copy path" }));

      await vi.waitFor(() => expect(useUi.getState().toast?.message).toBe("Path copied"));
      expect(writeText).toHaveBeenCalledWith("src/widget.ts");
    });
  });

  describe("copying raw versions", () => {
    it("copies new version with head revision", async () => {
      const session = makeSession({
        head: "head-sha-123",
        base: "base-sha-456",
      });
      const file = makeFile("src/widget.ts", { status: "modified" });

      const fetchSpy = vi.fn((url: string) => {
        if (url.includes("/raw?")) {
          expect(url).toContain("path=src%2Fwidget.ts");
          expect(url).toContain("rev=head-sha-123");
          return Promise.resolve(new Response(new TextEncoder().encode("new content")));
        }
        return Promise.resolve(new Response(JSON.stringify({})));
      });
      vi.stubGlobal("fetch", fetchSpy);

      renderWithData(<CopyFileMenu file={file} path="src/widget.ts" />, {
        session,
      });

      fireEvent.click(screen.getByRole("button", { name: "Copy…" }));
      fireEvent.click(await screen.findByRole("menuitem", { name: "Copy new version" }));

      await vi.waitFor(() => expect(useUi.getState().toast?.message).toBe("New version copied"));
      expect(writeText).toHaveBeenCalledWith("new content");
    });

    it("copies a local change's new version from its own repository, with no binding", async () => {
      const local = {
        locator: "testlocal:octo/purr#9",
        repoPath: "octo/purr",
        repoName: "purr",
        repoOwner: "octo",
        number: 9,
        needsAccount: false,
      };
      const uninstall = installPrScope();
      try {
        resetUi({ pr: local, tabs: [local], scope: "head", path: "src/widget.ts" });
        const asked: string[] = [];
        vi.stubGlobal(
          "fetch",
          vi.fn((url: string) => {
            asked.push(url);
            return Promise.resolve(
              url.includes("/raw?")
                ? new Response(new TextEncoder().encode("local content"))
                : new Response(JSON.stringify({})),
            );
          }),
        );
        renderWithData(<CopyFileMenu file={makeFile("src/widget.ts")} path="src/widget.ts" />, {
          session: makeSession({ head: "head-sha-123", base: "base-sha-456" }),
        });
        fireEvent.click(screen.getByRole("button", { name: "Copy…" }));
        fireEvent.click(await screen.findByRole("menuitem", { name: "Copy new version" }));
        await vi.waitFor(() => expect(useUi.getState().toast?.message).toBe("New version copied"));
        expect(writeText).toHaveBeenCalledWith("local content");
        expect(asked.filter((url) => url.includes("/raw?"))).toEqual([
          "/api/pr/testlocal%3Aocto%2Fpurr%239/repo/octo/purr/raw?path=src%2Fwidget.ts&rev=head-sha-123",
        ]);
      } finally {
        uninstall();
      }
    });

    it("copies old version with base revision", async () => {
      const session = makeSession({
        head: "head-sha-123",
        base: "base-sha-456",
      });
      const file = makeFile("src/widget.ts", { status: "modified" });

      const fetchSpy = vi.fn((url: string) => {
        if (url.includes("/raw?")) {
          expect(url).toContain("path=src%2Fwidget.ts");
          expect(url).toContain("rev=base-sha-456");
          return Promise.resolve(new Response(new TextEncoder().encode("old content")));
        }
        return Promise.resolve(new Response(JSON.stringify({})));
      });
      vi.stubGlobal("fetch", fetchSpy);

      renderWithData(<CopyFileMenu file={file} path="src/widget.ts" />, {
        session,
      });

      fireEvent.click(screen.getByRole("button", { name: "Copy…" }));
      fireEvent.click(await screen.findByRole("menuitem", { name: "Copy old version" }));

      await vi.waitFor(() => expect(useUi.getState().toast?.message).toBe("Old version copied"));
      expect(writeText).toHaveBeenCalledWith("old content");
    });

    it("uses oldPath when copying old version of a renamed file", async () => {
      const session = makeSession({
        head: "head-sha-123",
        base: "base-sha-456",
      });
      const file = makeFile("src/new.ts", {
        status: "renamed",
        oldPath: "src/old.ts",
        path: "src/new.ts",
      });

      const fetchSpy = vi.fn((url: string) => {
        if (url.includes("/raw?")) {
          expect(url).toContain("path=src%2Fold.ts");
          expect(url).toContain("rev=base-sha-456");
          return Promise.resolve(new Response(new TextEncoder().encode("renamed old content")));
        }
        return Promise.resolve(new Response(JSON.stringify({})));
      });
      vi.stubGlobal("fetch", fetchSpy);

      renderWithData(<CopyFileMenu file={file} path="src/new.ts" />, {
        session,
      });

      fireEvent.click(screen.getByRole("button", { name: "Copy…" }));
      fireEvent.click(await screen.findByRole("menuitem", { name: "Copy old version" }));

      await vi.waitFor(() => expect(useUi.getState().toast?.message).toBe("Old version copied"));
      expect(writeText).toHaveBeenCalledWith("renamed old content");
    });

    it("toasts when binary file contains NUL bytes", async () => {
      const session = makeSession();
      const file = makeFile("src/binary.bin");

      const binaryData = new Uint8Array([0x48, 0x65, 0x6c, 0x00, 0x6f]);
      const fetchSpy = vi.fn((url: string) => {
        if (url.includes("/raw?")) {
          return Promise.resolve(new Response(binaryData));
        }
        return Promise.resolve(new Response(JSON.stringify({})));
      });
      vi.stubGlobal("fetch", fetchSpy);

      renderWithData(<CopyFileMenu file={file} path="src/binary.bin" />, {
        session,
      });

      fireEvent.click(screen.getByRole("button", { name: "Copy…" }));
      fireEvent.click(await screen.findByRole("menuitem", { name: "Copy new version" }));

      await vi.waitFor(() =>
        expect(useUi.getState().toast?.message).toBe("Binary file — cannot copy as text"),
      );
      expect(writeText).not.toHaveBeenCalled();
    });

    it("toasts when file is larger than 5 MB via content-length before reading", async () => {
      const session = makeSession();
      const file = makeFile("src/large.txt");

      const fetchSpy = vi.fn((url: string) => {
        if (url.includes("/raw?")) {
          return Promise.resolve(
            new Response("small", {
              headers: { "content-length": String(6 * 1024 * 1024) },
            }),
          );
        }
        return Promise.resolve(new Response(JSON.stringify({})));
      });
      vi.stubGlobal("fetch", fetchSpy);

      renderWithData(<CopyFileMenu file={file} path="src/large.txt" />, {
        session,
      });

      fireEvent.click(screen.getByRole("button", { name: "Copy…" }));
      fireEvent.click(await screen.findByRole("menuitem", { name: "Copy new version" }));

      await vi.waitFor(() =>
        expect(useUi.getState().toast?.message).toBe("File too large — cannot copy as text"),
      );
      expect(writeText).not.toHaveBeenCalled();
    });

    it("toasts when text decoder fails fatal UTF-8 decoding", async () => {
      const session = makeSession();
      const file = makeFile("src/non-utf8.txt");

      // Invalid UTF-8 sequence
      const invalidUtf8 = new Uint8Array([0xff, 0xfe, 0xfd]);
      const fetchSpy = vi.fn((url: string) => {
        if (url.includes("/raw?")) {
          return Promise.resolve(new Response(invalidUtf8));
        }
        return Promise.resolve(new Response(JSON.stringify({})));
      });
      vi.stubGlobal("fetch", fetchSpy);

      renderWithData(<CopyFileMenu file={file} path="src/non-utf8.txt" />, {
        session,
      });

      fireEvent.click(screen.getByRole("button", { name: "Copy…" }));
      fireEvent.click(await screen.findByRole("menuitem", { name: "Copy new version" }));

      await vi.waitFor(() =>
        expect(useUi.getState().toast?.message).toBe("Not UTF-8 text — cannot copy"),
      );
      expect(writeText).not.toHaveBeenCalled();
    });
  });

  describe("scope awareness", () => {
    it("in commit scope asserts raw rev=commit's left / commit oid and patch commit=oid", async () => {
      const file = makeFile("src/widget.ts", { status: "modified" });
      const session = makeSession({
        head: "pr-head-sha",
        base: "pr-base-sha",
        commits: [makeCommit({ oid: "c1-sha", left: "c0-sha", files: [file] })],
      });

      resetUi({ pr: fixtureRef, scope: "c1-sha", path: "src/widget.ts" });

      const rawUrls: string[] = [];
      let patchUrlCalled = "";

      const fetchSpy = vi.fn((url: string) => {
        if (url.includes("/raw?")) {
          rawUrls.push(url);
          return Promise.resolve(new Response(new TextEncoder().encode("content")));
        }
        if (url.includes("/patch?")) {
          patchUrlCalled = url;
          return Promise.resolve(
            new Response(JSON.stringify({ patch: "diff content", binary: false }), {
              headers: { "content-type": "application/json" },
            }),
          );
        }
        return Promise.resolve(new Response(JSON.stringify({})));
      });
      vi.stubGlobal("fetch", fetchSpy);

      renderWithData(<CopyFileMenu file={file} path="src/widget.ts" />, { session });

      // 1. Copy new version in commit scope -> rev must be the commit's oid (c1-sha), NOT session.head
      fireEvent.click(screen.getByRole("button", { name: "Copy…" }));
      fireEvent.click(await screen.findByRole("menuitem", { name: "Copy new version" }));
      await vi.waitFor(() => expect(useUi.getState().toast?.message).toBe("New version copied"));
      expect(rawUrls.at(-1)).toContain("rev=c1-sha");

      // 2. Copy old version in commit scope -> rev must be the commit's left (c0-sha), NOT session.base
      fireEvent.click(screen.getByRole("button", { name: "Copy…" }));
      fireEvent.click(await screen.findByRole("menuitem", { name: "Copy old version" }));
      await vi.waitFor(() => expect(useUi.getState().toast?.message).toBe("Old version copied"));
      expect(rawUrls.at(-1)).toContain("rev=c0-sha");

      // 3. Copy patch in commit scope -> URL must have commit=c1-sha
      fireEvent.click(screen.getByRole("button", { name: "Copy…" }));
      fireEvent.click(await screen.findByRole("menuitem", { name: "Copy patch" }));
      await vi.waitFor(() => expect(useUi.getState().toast?.message).toBe("Patch copied"));
      expect(patchUrlCalled).toContain("commit=c1-sha");
    });

    it("in since-review scope asserts base is range's left", async () => {
      const file = makeFile("src/widget.ts", { status: "modified" });
      const session = makeSession({
        head: "pr-head-sha",
        base: "pr-base-sha",
      });

      resetUi({ pr: fixtureRef, scope: "since:abcd", path: "src/widget.ts" });

      let rawUrlCalled = "";
      const fetchSpy = vi.fn((url: string) => {
        if (url.includes("/raw?")) {
          rawUrlCalled = url;
          return Promise.resolve(new Response(new TextEncoder().encode("since content")));
        }
        return Promise.resolve(new Response(JSON.stringify({})));
      });
      vi.stubGlobal("fetch", fetchSpy);

      const client = new QueryClient();
      seedRangeView(
        client,
        fixtureRef,
        "since:abcd",
        makeRangeView({ left: "baseline-T-sha", to: "pr-head-sha" }),
        session.snapshotId,
      );

      renderWithData(<CopyFileMenu file={file} path="src/widget.ts" />, { client, session });

      fireEvent.click(screen.getByRole("button", { name: "Copy…" }));
      fireEvent.click(await screen.findByRole("menuitem", { name: "Copy old version" }));
      await vi.waitFor(() => expect(useUi.getState().toast?.message).toBe("Old version copied"));
      expect(rawUrlCalled).toContain("rev=baseline-T-sha");
    });

    it("in since-review scope toasts without fetching when range left is null", async () => {
      const file = makeFile("src/widget.ts", { status: "modified" });
      const session = makeSession({
        head: "pr-head-sha",
        base: "pr-base-sha",
      });

      // Range view is not loaded for since:abcd, so scopeRevs returns base: null
      resetUi({ pr: fixtureRef, scope: "since:abcd", path: "src/widget.ts" });

      const fetchSpy = vi.fn((url: string) => {
        if (url.includes("/raw?")) {
          throw new Error("should not fetch raw when left is null");
        }
        return Promise.resolve(new Response(JSON.stringify({})));
      });
      vi.stubGlobal("fetch", fetchSpy);

      renderWithData(<CopyFileMenu file={file} path="src/widget.ts" />, { session });

      fireEvent.click(screen.getByRole("button", { name: "Copy…" }));
      fireEvent.click(await screen.findByRole("menuitem", { name: "Copy old version" }));
      await vi.waitFor(() => expect(useUi.getState().toast?.message).toBe("Could not copy"));
      expect(fetchSpy).not.toHaveBeenCalledWith(expect.stringContaining("/raw?"));
    });
  });

  describe("copying patch", () => {
    it("fetches patch and copies to clipboard", async () => {
      const session = makeSession();
      const file = makeFile("src/widget.ts");

      const patchText = "diff --git a/src/widget.ts b/src/widget.ts\n@@ -1 +1 @@\n-old\n+new\n";
      const fetchSpy = vi.fn((url: string) => {
        if (url.includes("/patch?")) {
          expect(url).toContain("path=src%2Fwidget.ts");
          return Promise.resolve(
            new Response(JSON.stringify({ patch: patchText, binary: false }), {
              status: 200,
              headers: { "content-type": "application/json" },
            }),
          );
        }
        return Promise.resolve(new Response(JSON.stringify({})));
      });
      vi.stubGlobal("fetch", fetchSpy);

      renderWithData(<CopyFileMenu file={file} path="src/widget.ts" />, {
        session,
      });

      fireEvent.click(screen.getByRole("button", { name: "Copy…" }));
      fireEvent.click(await screen.findByRole("menuitem", { name: "Copy patch" }));

      await vi.waitFor(() => expect(useUi.getState().toast?.message).toBe("Patch copied"));
      expect(writeText).toHaveBeenCalledWith(patchText);
    });

    it("toasts when git reports a binary diff patch", async () => {
      const session = makeSession();
      const file = makeFile("src/image.png");

      const fetchSpy = vi.fn((url: string) => {
        if (url.includes("/patch?")) {
          return Promise.resolve(
            new Response(JSON.stringify({ patch: "", binary: true }), {
              status: 200,
              headers: { "content-type": "application/json" },
            }),
          );
        }
        return Promise.resolve(new Response(JSON.stringify({})));
      });
      vi.stubGlobal("fetch", fetchSpy);

      renderWithData(<CopyFileMenu file={file} path="src/image.png" />, {
        session,
      });

      fireEvent.click(screen.getByRole("button", { name: "Copy…" }));
      fireEvent.click(await screen.findByRole("menuitem", { name: "Copy patch" }));

      await vi.waitFor(() =>
        expect(useUi.getState().toast?.message).toBe("Binary file — no text patch"),
      );
      expect(writeText).not.toHaveBeenCalled();
    });

    it("toasts when patch is empty (patch: null)", async () => {
      const session = makeSession();
      const file = makeFile("src/widget.ts");

      const fetchSpy = vi.fn((url: string) => {
        if (url.includes("/patch?")) {
          return Promise.resolve(
            new Response(JSON.stringify({ patch: null, binary: false }), {
              status: 200,
              headers: { "content-type": "application/json" },
            }),
          );
        }
        return Promise.resolve(new Response(JSON.stringify({})));
      });
      vi.stubGlobal("fetch", fetchSpy);

      renderWithData(<CopyFileMenu file={file} path="src/widget.ts" />, {
        session,
      });

      fireEvent.click(screen.getByRole("button", { name: "Copy…" }));
      fireEvent.click(await screen.findByRole("menuitem", { name: "Copy patch" }));

      await vi.waitFor(() =>
        expect(useUi.getState().toast?.message).toBe("No changes to this file in this view"),
      );
      expect(writeText).not.toHaveBeenCalled();
    });
  });
});
