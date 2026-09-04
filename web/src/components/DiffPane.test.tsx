import { beforeEach, describe, expect, it } from "vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen } from "@testing-library/react";
import type { ReactElement, ReactNode } from "react";

import { commentsKey, sessionKey } from "../queries.ts";
import { emptyComments, fixtureRef, makeSession, resetUi } from "../test/fixtures.tsx";
import { DiffPane } from "./DiffPane.tsx";

/** `queries.ts`'s `prKey` isn't exported; the diff query key mirrors it directly. */
const prKey = "octo/purr#7";

const renderDiffPane = (diffData: unknown): void => {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity, gcTime: Infinity } },
  });
  client.setQueryData(sessionKey(fixtureRef), makeSession());
  client.setQueryData(commentsKey(fixtureRef), emptyComments);
  client.setQueryData(["diff", prKey, "head", "src/widget.ts", 3, true], diffData);
  const wrapper = ({ children }: { children: ReactNode }): ReactElement => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  );
  render(<DiffPane />, { wrapper });
};

describe("DiffPane whitespace-only empty state", () => {
  beforeEach(() =>
    resetUi({ scope: "head", path: "src/widget.ts", hideWhitespace: true, booted: true }),
  );

  it("shows a distinct message when hiding whitespace emptied the diff", () => {
    renderDiffPane({ files: [], whitespaceOnly: true });
    expect(screen.getByText("Only whitespace changes (hidden)")).toBeTruthy();
  });

  it("falls back to the generic empty message for a genuinely diff-less file", () => {
    renderDiffPane({ files: [], whitespaceOnly: false });
    expect(screen.getByText("No textual diff for this file")).toBeTruthy();
  });
});
