import { describe, expect, it } from "vitest";
import { QueryClient } from "@tanstack/react-query";
import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";

import {
  fixtureRef,
  makeComment,
  makeFileThread,
  makeReview,
  makeSession,
  makeThread,
  renderWithData,
  resetUi,
  setSeededReview,
} from "../test/fixtures.tsx";
import { reviewKey, sessionKey } from "../queries.ts";
import { useUi } from "../store.ts";
import { FileThreadsBlock } from "./DiffPane.tsx";
import { InboxPanel } from "./InboxPanel.tsx";

const makeTestClient = (): QueryClient =>
  new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity, gcTime: Infinity } },
  });

describe("replying to a thread that is deleted mid-composition", () => {
  it("keeps the DiffPane reply textarea mounted and focused when the thread disappears from review data", async () => {
    const thread = makeFileThread({
      id: "T_deleted_diff",
      path: "src/app.ts",
      comments: [makeComment({ id: "C_root", author: "alice", body: "please check this" })],
    });
    const session = makeSession();
    const initialReview = makeReview({ threads: [thread] });
    const client = makeTestClient();

    resetUi({ path: "src/app.ts", replyTo: thread.id });
    client.setQueryData(sessionKey(fixtureRef), session);
    client.setQueryData(reviewKey(fixtureRef), initialReview);

    renderWithData(<FileThreadsBlock path="src/app.ts" />, {
      session,
      review: initialReview,
      client,
    });
    await waitFor(() => {
      expect(client.isFetching({ queryKey: reviewKey(fixtureRef) })).toBe(0);
    });

    const textarea = screen.getByPlaceholderText("Reply…");
    textarea.focus();
    fireEvent.change(textarea, { target: { value: "working on a reply" } });
    expect(document.activeElement).toBe(textarea);

    // Background review refresh removes the deleted thread
    const afterDelete = makeReview({ threads: [] });
    await act(async () => {
      await client.cancelQueries({ queryKey: reviewKey(fixtureRef) });
      setSeededReview(fixtureRef, afterDelete);
      await client.refetchQueries({ queryKey: reviewKey(fixtureRef) });
    });

    // Deleted notice is shown and Reply submission is disabled
    expect(await screen.findByText(/This comment was deleted/)).toBeDefined();

    // The exact same textarea node stays mounted and focused — typing never leaks to global shortcuts
    const stillMounted = screen.getByPlaceholderText<HTMLTextAreaElement>("Reply…");
    expect(stillMounted).toBe(textarea);
    expect(document.activeElement).toBe(textarea);
    expect(stillMounted.value).toBe("working on a reply");

    const replyButton = screen.getByRole<HTMLButtonElement>("button", { name: "Reply" });
    expect(replyButton.disabled).toBe(true);
    expect(screen.getByRole("button", { name: "Copy reply" })).toBeDefined();

    // Dismissing closes the reply box and removes the tombstoned thread cleanly
    fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
    expect(useUi.getState().replyTo).toBeNull();
    expect(screen.queryByPlaceholderText("Reply…")).toBeNull();
  });

  it("keeps the InboxPanel reply textarea mounted and focused when the thread disappears from review data", async () => {
    const thread = makeThread({
      id: "T_deleted_inbox",
      path: "src/app.ts",
      line: 4,
      originalLine: 4,
      comments: [makeComment({ id: "C_inbox", author: "bob", body: "nit: rename" })],
    });
    const session = makeSession();
    const initialReview = makeReview({ threads: [thread] });
    const client = makeTestClient();

    resetUi({ inboxOpen: true, inboxCursor: thread.id, inboxReplyTo: thread.id });
    client.setQueryData(sessionKey(fixtureRef), session);
    client.setQueryData(reviewKey(fixtureRef), initialReview);

    const { container } = renderWithData(<InboxPanel />, {
      session,
      review: initialReview,
      client,
    });
    await waitFor(() => {
      expect(client.isFetching({ queryKey: reviewKey(fixtureRef) })).toBe(0);
    });

    const panel = container.querySelector<HTMLElement>("[data-inbox-panel]")!;
    const textarea = within(panel).getByPlaceholderText("Reply…");
    textarea.focus();
    fireEvent.change(textarea, { target: { value: "good catch, updating" } });
    expect(document.activeElement).toBe(textarea);

    // Background review refresh removes the deleted thread
    const afterDelete = makeReview({ threads: [] });
    await act(async () => {
      await client.cancelQueries({ queryKey: reviewKey(fixtureRef) });
      setSeededReview(fixtureRef, afterDelete);
      await client.refetchQueries({ queryKey: reviewKey(fixtureRef) });
    });

    // Deleted notice is shown and Reply button is disabled
    expect(await within(panel).findByText(/This comment was deleted/)).toBeDefined();

    // The exact same textarea stays mounted and focused
    const stillMounted = within(panel).getByPlaceholderText<HTMLTextAreaElement>("Reply…");
    expect(stillMounted).toBe(textarea);
    expect(document.activeElement).toBe(textarea);
    expect(stillMounted.value).toBe("good catch, updating");

    expect(within(panel).getByRole<HTMLButtonElement>("button", { name: "Reply" }).disabled).toBe(
      true,
    );

    // Dismissing closes the reply box and removes the deleted thread
    fireEvent.click(within(panel).getByRole("button", { name: "Dismiss" }));
    expect(useUi.getState().inboxReplyTo).toBeNull();
    expect(within(panel).queryByPlaceholderText("Reply…")).toBeNull();
  });
});
