import { afterEach, describe, expect, it, vi } from "vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderHook, waitFor } from "@testing-library/react";
import { createElement } from "react";
import type { ReactNode } from "react";

import { resetAccountRevisionForTests } from "./api.ts";
import { useBoot } from "./queries.ts";

const respond = (body: unknown, revision: string): Response =>
  new Response(JSON.stringify(body), {
    status: 200,
    headers: { "content-type": "application/json", "x-purr-account": revision },
  });

describe("useBoot", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    resetAccountRevisionForTests();
  });

  it("asks again after a first boot discarded for a header/body revision mismatch", async () => {
    const initialPr = { owner: "octo", repo: "widgets", number: 1 };
    let boots = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn((url: string) => {
        if (url.endsWith("/api/auth")) return Promise.resolve(respond({ revision: "B" }, "B"));
        boots++;
        return Promise.resolve(
          boots === 1
            ? respond({ revision: "A", initialPr }, "B")
            : respond({ revision: "B", initialPr }, "B"),
        );
      }),
    );

    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const wrapper = ({ children }: { children: ReactNode }) =>
      createElement(QueryClientProvider, { client }, children);
    const { result } = renderHook(() => useBoot(true), { wrapper });

    await waitFor(() => expect(result.current.isSuccess).toBe(true), { timeout: 3000 });
    expect(boots).toBe(2);
    expect(result.current.data?.initialPr).toEqual(initialPr);
  });
});
