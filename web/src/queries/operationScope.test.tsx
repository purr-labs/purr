import { QueryObserver } from "@tanstack/react-query";
import { expect, it } from "vitest";
import { emptyReview, fixtureRef, makeSession, resetUi, testRef } from "../test/fixtures.tsx";
import { refreshPr, retryThreadPlacement } from "../actions.ts";
import { sessionQuery } from "./session.ts";
import { createProductionHarness } from "../test/productionHarness.tsx";
import { excerptQuery } from "./diff.ts";

it("Refresh for PR A does not wait for a different PR's in-flight excerpt", async () => {
  const h = createProductionHarness();
  resetUi({ pr: fixtureRef, tabs: [fixtureRef, testRef(99)] });
  h.client.setQueryData(sessionQuery(fixtureRef).queryKey, makeSession());
  h.network.respond("/refresh", () => makeSession());
  h.network.respond("/review", () => emptyReview);
  h.network.respond("/api/lists/activity", () => ({}));
  const def = excerptQuery(testRef(99), "pin", "src/file.ts");
  const stop = new QueryObserver(h.client, def).subscribe(() => {});
  let done = false;
  try {
    await h.advance(0);
    const request = h.network.pending(/\/L99\/diff/).at(-1);
    expect(request).toBeDefined();
    const refresh = refreshPr(fixtureRef, true).then(() => {
      done = true;
    });
    await h.advance(10);
    expect.soft(done).toBe(true);
    request!.resolve({ files: [], revs: { left: "a", right: "b" } });
    await h.advance(5);
    await refresh;
  } finally {
    stop();
    h.cleanup();
    resetUi();
  }
});

it("placement Retry leaves a failed excerpt with retained data alone", async () => {
  const h = createProductionHarness();
  const def = excerptQuery(fixtureRef, "pin", "src/file.ts");
  const q = h.client.getQueryCache().build(h.client, { queryKey: def.queryKey, meta: def.meta });
  const retained = { files: [], revs: { left: "a", right: "b" } };
  try {
    h.client.setQueryData([...def.queryKey], retained);
    q.setState({ status: "error", error: new Error("unavailable") });
    resetUi({ pr: fixtureRef });
    await retryThreadPlacement();
    expect(h.client.getQueryData(def.queryKey)).toEqual(retained);
  } finally {
    h.cleanup();
    resetUi();
  }
});
