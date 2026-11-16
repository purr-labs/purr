import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, screen, waitFor } from "@testing-library/react";

import { deleteCommentKey, editCommentKey, replyKey, runExclusive } from "../lib/inflight.ts";
import { queryClient } from "../queryClient.ts";
import { useUi } from "../store.ts";
import {
  makeCommit,
  makeFile,
  makeSession,
  makeThread,
  renderWithData,
  resetUi,
} from "../test/fixtures.tsx";
import { Sheet } from "../ui/Sheet/Sheet.tsx";
import { CommentControls, ThreadActions, commentControlsRecipe } from "./CommentControls.tsx";

const noop = (): void => {};

const holdInflight = (key: string): (() => void) => {
  let release = noop;
  void runExclusive(
    key,
    () =>
      new Promise<void>((resolve) => {
        release = resolve;
      }),
  );
  return release;
};

describe("CommentControls", () => {
  let writeText: ReturnType<typeof vi.fn>;
  let originalWindowOpen: typeof window.open;
  const cleanups: Array<() => void> = [];

  beforeEach(() => {
    queryClient.clear();
    resetUi({ booted: true });
    writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText },
      configurable: true,
    });
    originalWindowOpen = window.open;
    window.open = vi.fn();
  });

  afterEach(() => {
    while (cleanups.length > 0) cleanups.pop()?.();
    window.open = originalWindowOpen;
    vi.unstubAllGlobals();
    Reflect.deleteProperty(navigator, "clipboard");
    queryClient.clear();
  });

  it("renders only the quiet overflow button on read-only comments, with Copy link, Copy markdown, Quote reply, and Open on GitHub", async () => {
    const onQuoteReply = vi.fn();
    renderWithData(
      <CommentControls
        id="c_read"
        body="check **this** out"
        url="https://github.com/octo/purr/pull/7#discussion_r1"
        onQuoteReply={onQuoteReply}
      />,
    );

    expect(screen.queryByRole("button", { name: "Edit" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Comment actions" }));

    fireEvent.click(await screen.findByRole("menuitem", { name: "Copy markdown" }));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith("check **this** out"));
    await waitFor(() => expect(useUi.getState().toast?.message).toBe("Comment copied"));

    fireEvent.click(screen.getByRole("button", { name: "Comment actions" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "Quote reply" }));
    expect(onQuoteReply).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole("button", { name: "Comment actions" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "Open on GitHub" }));
    expect(window.open).toHaveBeenCalledWith(
      "https://github.com/octo/purr/pull/7#discussion_r1",
      "_blank",
      "noopener,noreferrer",
    );
  });

  it("disables Edit and shows Saving… when an edit for the same comment id is in flight on another surface", async () => {
    cleanups.push(holdInflight(editCommentKey("c_shared")));
    renderWithData(
      <CommentControls
        id="c_shared"
        body="draft body"
        url="https://github.com/octo/purr/pull/7#discussion_r2"
        viewerCanUpdate
        onEdit={() => {}}
      />,
    );

    const editBtn = await screen.findByRole("button", { name: "Saving…" });
    expect(editBtn.hasAttribute("disabled")).toBe(true);
  });

  it("pressing Escape inside a Sheet while the comment menu is open closes only the menu, not the Sheet", async () => {
    const onSheetOpenChange = vi.fn();
    renderWithData(
      <Sheet open onOpenChange={onSheetOpenChange} dismiss="stack" aria-label="Test sheet">
        <CommentControls
          id="c_sheet"
          body="inside sheet"
          url="https://github.com/octo/purr/pull/7#discussion_r3"
          viewerCanDelete
          onDelete={() => {}}
        />
      </Sheet>,
    );

    fireEvent.click(screen.getByRole("button", { name: "Comment actions" }));
    expect(await screen.findByRole("menuitem", { name: "Delete" })).toBeTruthy();

    fireEvent.keyDown(document, { key: "Escape" });
    expect(onSheetOpenChange).not.toHaveBeenCalled();
    await waitFor(() => expect(screen.queryByRole("menuitem", { name: "Delete" })).toBeNull());
  });

  it("shows Deleting… inline when a delete for the same comment id is already in flight", async () => {
    cleanups.push(holdInflight(deleteCommentKey("c_del")));
    renderWithData(
      <CommentControls
        id="c_del"
        body="going away"
        url={null}
        viewerCanDelete
        onDelete={() => {}}
      />,
    );

    const deletingBtn = await screen.findByRole("button", { name: "Deleting…" });
    expect(deletingBtn.hasAttribute("disabled")).toBe(true);
  });

  it("lifts comment-controls menu positioner to --z-popover-layer so menus open above Sheet and InboxPanel", () => {
    const raw = commentControlsRecipe.raw();
    expect(raw.menuLayer).toMatchObject({ zIndex: "popoverLayer" });
  });
});

describe("ThreadActions", () => {
  const cleanups: Array<() => void> = [];

  beforeEach(() => {
    queryClient.clear();
    resetUi({ booted: true });
  });

  afterEach(() => {
    while (cleanups.length > 0) cleanups.pop()?.();
    queryClient.clear();
  });

  it("disables Reply and Done while a reply for the thread is in flight, and offers outdated commit buttons", async () => {
    cleanups.push(holdInflight(replyKey("T_busy")));
    const session = makeSession({
      commits: [
        makeCommit({
          oid: "c1oid00000000000000000000000000000000000",
          short: "c1oid00",
          files: [makeFile("src/widget.ts")],
        }),
      ],
    });
    const thread = makeThread({
      id: "T_busy",
      path: "src/widget.ts",
      isOutdated: true,
      originalCommit: "c1oid00000000000000000000000000000000000",
      viewerCanResolve: true,
      isResolved: false,
    });

    renderWithData(
      <ThreadActions
        thread={thread}
        session={session}
        onOpenReply={() => {}}
        onDone={() => {}}
        onResolve={() => {}}
        onUnresolve={() => {}}
      />,
    );

    const replyingBtn = await screen.findByRole("button", { name: "Replying…" });
    const doneBtn = screen.getByRole("button", { name: "Sending…" });
    expect(replyingBtn.hasAttribute("disabled")).toBe(true);
    expect(doneBtn.hasAttribute("disabled")).toBe(true);
    expect(screen.getByRole("button", { name: "Changes since c1oid00" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "View commit c1oid00" })).toBeTruthy();
  });
});
