import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render } from "@testing-library/react";
import type { ReactElement, ReactNode } from "react";
import type {
  CheckAnnotationsPayload,
  DiffFile,
  DiffLine,
  FileView,
  DependencyChangeItem,
  DependencyInsightPayload,
  DependencyScreen,
  SessionPayload,
} from "@purr/api-types";
import {
  checkAnnotationsKey,
  diffKey,
  marksKey,
  marksPrefix,
  movesKey,
  notesKey,
  dependencyChangesKey,
  dependencyInsightKey,
  dependencyScreenBatchKey,
  chunkDependencyScreenItems,
  reviewKey,
  sessionKey,
} from "../queries.ts";
import {
  emptyAnnotations,
  emptyMarks,
  emptyNotes,
  emptyReview,
  fixtureRef,
  makeCommit,
  makeSession,
  scopeDiffRevs,
} from "./fixtures.tsx";
import { DiffPane } from "../components/DiffPane.tsx";

export const PKG_HEAD = "head000000000000000000000000000000000000";

export const dependencyItem = (over: Partial<DependencyChangeItem> = {}): DependencyChangeItem => ({
  id: "pkg-1",
  path: "package.json",
  line: 4,
  ecosystem: "npm",
  name: "left-pad",
  declaredAs: "left-pad",
  displayName: "left-pad",
  section: "dependencies",
  change: "added",
  origin: "manifest",
  spec: "^1.3.0",
  previousSpec: null,
  version: "1.3.0",
  previousVersion: null,
  versionSource: "lockfile",
  lockfile: "package-lock.json",
  lookup: { ecosystem: "npm", name: "left-pad", version: "1.3.0", range: "^1.3.0" },
  previousLookup: null,
  signals: [],
  ...over,
});

export const dependencyInsight = (
  over: Partial<DependencyInsightPayload> = {},
): DependencyInsightPayload => ({
  ecosystem: "npm",
  name: "left-pad",
  version: "1.3.0",
  versionSource: "given",
  publishedAt: "2018-04-09T00:00:00Z",
  latestVersion: "1.3.0",
  latestPublishedAt: "2018-04-09T00:00:00Z",
  deprecated: null,
  license: "MIT",
  details: {
    kind: "npm",
    weeklyDownloads: 1000,
    firstPublishedAt: "2014-03-14T00:00:00Z",
    installScripts: [],
    rangeMinVersion: null,
    rangeMinPublishedAt: null,
  },
  links: [
    { label: "npm", url: "https://www.npmjs.com/package/left-pad" },
    { label: "deps.dev", url: "https://deps.dev/npm/left-pad/1.3.0" },
  ],
  repo: null,
  advisories: [],
  fixedByChange: [],
  endOfLife: [],
  signals: [
    { kind: "vulnerable", level: "alert", text: "2 vulnerabilities · 1 high", detail: null },
  ],
  unavailable: [],
  notFound: false,
  versionNotFound: false,
  noMatchingVersion: false,
  ...over,
});

const ctx = (n: number): DiffLine => ({
  type: "context",
  oldNumber: n,
  newNumber: n,
  text: `line ${n}`,
});

export const renderDependencyDiff = ({
  path,
  scope = "head",
  generated = false,
  lines = 12,
  items,
  insights = [],
  screens,
  pendingInsight = false,
  annotations = emptyAnnotations,
  client: providedClient,
}: {
  path: string;
  scope?: string;
  generated?: boolean;
  lines?: number;
  items: DependencyChangeItem[];
  insights?: DependencyInsightPayload[];
  screens?: Map<string, DependencyScreen> | Record<string, DependencyScreen>;
  pendingInsight?: boolean;
  annotations?: CheckAnnotationsPayload;
  client?: QueryClient;
}) => {
  const files: FileView[] = [
    {
      status: "modified",
      oldPath: path,
      path,
      blob: "b",
      reviewed: false,
      additions: 1,
      deletions: 0,
      generated,
    },
  ];
  const session: SessionPayload = makeSession({
    head: PKG_HEAD,
    headFiles: files,
    commits:
      scope === "head"
        ? []
        : [
            makeCommit({
              oid: scope,
              short: scope.slice(0, 7),
              files,
            }),
          ],
  });
  const diffFile: DiffFile = {
    oldPath: path,
    oldBlob: null,
    newBlob: null,
    path,
    status: "modified",
    binary: false,
    displayPath: path,
    additions: 0,
    deletions: 0,
    hunks: [
      {
        header: `@@ -1,${lines} +1,${lines} @@`,
        oldStart: 1,
        newStart: 1,
        lines: Array.from({ length: lines }, (_, i) => ctx(i + 1)),
      },
    ],
  };
  const client =
    providedClient ??
    new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: Infinity, gcTime: Infinity } },
    });
  client.setQueryData(sessionKey(fixtureRef), session);
  client.setQueryData(reviewKey(fixtureRef), emptyReview);
  client.setQueryData(notesKey(fixtureRef, session.snapshotId ?? "unbound"), emptyNotes);
  const sid = session.snapshotId ?? "unbound";
  client.setQueryData(movesKey(fixtureRef, sid, scope), {
    base: session.base,
    head: session.head,
    moves: [],
    limited: false,
    skippedFiles: 0,
    skippedPaths: [],
  });
  client.setQueryData(marksKey(fixtureRef, sid, scope, session.mode ?? "shown"), emptyMarks);
  client.setQueriesData({ queryKey: marksPrefix(fixtureRef) }, emptyMarks);
  const atScope = {
    files: [diffFile],
    revs: scope === "head" ? scopeDiffRevs(session, "head")! : { left: "base", right: scope },
    whitespaceOnly: false,
  };
  client.setQueryData(diffKey(fixtureRef, sid, scope, path, 3, false), atScope);
  client.setQueryData(diffKey(fixtureRef, sid, scope, path, 3, true), atScope);
  client.setQueryData(checkAnnotationsKey(fixtureRef, sid, scope), annotations);
  client.setQueryData(dependencyChangesKey(fixtureRef, sid, scope, session.base, session.head), {
    scope,
    view: PKG_HEAD,
    items,
    notes: [],
  });
  for (const insight of insights) {
    const item = items.find((i) => i.lookup?.name === insight.name);
    if (item?.lookup)
      client.setQueryData(
        dependencyInsightKey(fixtureRef, item.lookup, item.previousLookup),
        insight,
      );
  }
  if (screens) {
    const chunks = chunkDependencyScreenItems(items);
    for (const chunk of chunks) {
      const chunkScreens = chunk.map((item) => {
        const scr =
          screens instanceof Map
            ? (screens.get(item.id) ?? screens.get(item.name))
            : (screens[item.id] ?? screens[item.name]);
        return scr ?? { signals: [], unavailable: [] };
      });
      client.setQueryData(dependencyScreenBatchKey(fixtureRef, chunk), { screens: chunkScreens });
    }
  }
  if (pendingInsight) {
    for (const item of items) {
      if (item.lookup)
        client.setQueryDefaults(
          dependencyInsightKey(fixtureRef, item.lookup, item.previousLookup),
          {
            queryFn: () => new Promise<never>(() => {}),
          },
        );
    }
  }
  const wrapper = ({ children }: { children: ReactNode }): ReactElement => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  );
  return render(<DiffPane />, { wrapper });
};
