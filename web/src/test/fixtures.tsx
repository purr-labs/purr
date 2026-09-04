import type { ReactElement, ReactNode } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, type RenderResult } from "@testing-library/react";
import type { CommentsPayload, FileView, SessionPayload } from "@purr/api-types";

import { commentsKey, sessionKey } from "../queries.ts";
import { useUi, type UiState } from "../store.ts";

export const makeFile = (path: string, overrides: Partial<FileView> = {}): FileView => ({
  status: "modified",
  oldPath: path,
  path,
  blob: `blob-${path}`,
  reviewed: false,
  ...overrides,
});

export const makeSession = (overrides: Partial<SessionPayload> = {}): SessionPayload => ({
  repo: "octo/purr",
  base: "base-sha",
  head: "head-sha",
  pr: {
    number: 7,
    title: "Add widgets",
    body: "Adds **widgets**.",
    url: "https://github.com/octo/purr/pull/7",
    author: "octocat",
    baseRefName: "main",
    headRefName: "widgets",
    isDraft: false,
    state: "OPEN",
    reviewDecision: null,
    additions: 12,
    deletions: 4,
  },
  commits: [
    {
      oid: "c1oid",
      short: "c1oid00",
      author: "octocat",
      date: "2026-08-30",
      subject: "add widget core",
      files: [makeFile("src/widget.ts")],
      reviewedCount: 0,
    },
  ],
  headFiles: [makeFile("src/widget.ts"), makeFile("README.md", { reviewed: true })],
  summary: { total: 2, reviewed: 1, remaining: 1 },
  drafts: [],
  reviewBody: "",
  ...overrides,
});

export const emptyComments: CommentsPayload = { review: [], issue: [] };

const initialUi: Partial<UiState> = {
  scope: "head",
  path: null,
  view: "unified",
  filter: "",
  hideReviewed: false,
  focusLine: null,
  context: 3,
  composer: null,
  replyTo: null,
  drawerOpen: false,
  helpOpen: false,
  toast: null,
  booted: true,
};

export const resetUi = (overrides: Partial<UiState> = {}): void => {
  useUi.setState({ ...initialUi, ...overrides });
};

/** Renders `ui` inside a query-client provider seeded with fake server data. */
export const renderWithData = (
  ui: ReactElement,
  {
    session = makeSession(),
    comments = emptyComments,
  }: { session?: SessionPayload; comments?: CommentsPayload } = {},
): RenderResult => {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity, gcTime: Infinity } },
  });
  client.setQueryData(sessionKey, session);
  client.setQueryData(commentsKey, comments);
  const wrapper = ({ children }: { children: ReactNode }): ReactElement => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  );
  return render(ui, { wrapper });
};
