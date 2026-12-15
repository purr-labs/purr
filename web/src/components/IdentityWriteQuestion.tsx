// Thin synchronous gate for "Post as @octocat?" (spec §8.2). Registers the
// unanswered-write handler while mounted, keeping the sheet itself in the lazy
// `"multi-identity"` async chunk (`./multiIdentityUi.tsx`) until a 409
// `identity-unanswered` queues a question (`pendingIdentityQuestion`).
import { useEffect, type ReactNode } from "react";

import { setUnansweredWriteHandler } from "../api.ts";
import { needsAccountOfRef } from "../queries/acting.ts";
import { awaitIdentityAnswer, settleIdentityAnswer, useUi } from "../store.ts";
import { getMultiIdentityLazy, IdentityUiBoundary } from "./multiIdentityLazy.tsx";

export const IdentityWriteQuestion = (): ReactNode => {
  const pending = useUi((state) => state.pendingIdentityQuestion);
  // While mounted, this question is what answers a write refused because its
  // tab has an unanswered identity notice. Unmounting leaves nothing to ask:
  // the writes are discarded.
  useEffect(() => {
    const unregister = setUnansweredWriteHandler(awaitIdentityAnswer);
    return () => {
      unregister();
      settleIdentityAnswer(false);
    };
  }, []);
  // A change that needs no account has no identity to ask about.
  if (!pending || needsAccountOfRef(pending.pr) === false) return null;
  const key = pending.pr.locator;
  const lazyUi = getMultiIdentityLazy();
  return (
    <IdentityUiBoundary
      key={key}
      lazyId={lazyUi.id}
      onLoadError={() => settleIdentityAnswer(false, pending)}
    >
      <lazyUi.IdentityWriteSheet pending={pending} />
    </IdentityUiBoundary>
  );
};
