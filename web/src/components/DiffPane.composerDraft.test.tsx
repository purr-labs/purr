// A composer's `sent(body)` drops only the draft it sent: a draft written under its key while the
// post was out (another reply, the same key under another account) is kept.

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { cleanup, renderHook } from "@testing-library/react";

import { fixtureRef, resetUi } from "../test/fixtures.tsx";
import { replyDraftKey } from "../lib/drafts.ts";
import { saveDraftFor, useUi } from "../store.ts";
import { useComposerDraft } from "./DiffPane.tsx";

describe("a composer's sent post", () => {
  beforeEach(() => {
    resetUi({ pr: fixtureRef });
  });
  afterEach(() => {
    cleanup();
  });

  it("drops the draft it sent", () => {
    const key = replyDraftKey("PRRT_1");
    const textarea = { current: null };
    const { result } = renderHook(() => useComposerDraft(key, textarea));
    result.current.submitting("hello");
    result.current.sent("hello");
    expect(useUi.getState().drafts[key]).toBeUndefined();
  });

  it("keeps a draft written over it while the post was out", () => {
    const key = replyDraftKey("PRRT_1");
    const textarea = { current: null };
    const { result } = renderHook(() => useComposerDraft(key, textarea));
    result.current.submitting("hello");
    saveDraftFor(fixtureRef, key, "a reply written meanwhile");
    result.current.sent("hello");
    expect(useUi.getState().drafts[key]).toBe("a reply written meanwhile");
  });
});
