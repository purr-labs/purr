import { createElement, type ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, render, renderHook, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type {
  CheckAnnotationsPayload,
  DependencyChangeItem,
  DependencyInsightPayload,
  DependencyScreen,
} from "@purr/api-types";
import { fixtureRef, makeSession, resetUi } from "../test/fixtures.tsx";
import {
  checkAnnotationsKey,
  dependencyChangesKey,
  dependencyInsightKey,
  dependencyScreenBatchKey,
  dependencyScreensPrefix,
  sessionKey,
} from "../queries.ts";
import * as fileAnnotationsModule from "../lib/fileAnnotations.ts";
import {
  FileAnnotationsProvider,
  useDependencyItemsFor,
  useFileAnnotations,
} from "./FileAnnotations.tsx";
import { useUi } from "../store.ts";
import {
  dependencyInsight,
  dependencyItem,
  renderDependencyDiff,
  PKG_HEAD,
} from "../test/dependencyFixtures.tsx";

const base = {
  pr: fixtureRef,
  routeSettled: true,
  booted: true,
  scope: "head",
  path: "package.json",
  context: 3,
  hideWhitespace: false,
  showCiAnnotations: true,
  showDependencyInsights: true,
} as const;

describe("DiffPane dependency chips", () => {
  beforeEach(() => resetUi({ ...base, view: "split" }));
  afterEach(() => {
    vi.unstubAllGlobals();
  });
  it("renders the chip on the RIGHT-side line in split view", async () => {
    renderDependencyDiff({
      path: "package.json",
      items: [dependencyItem()],
      insights: [dependencyInsight()],
    });
    const chip = await screen.findByText("2 vulnerabilities · 1 high");
    expect(chip.closest("td")?.getAttribute("data-side")).toBe("RIGHT");
    expect(chip.closest("tr")?.textContent).toContain("line 4");
  });
  it("renders the chip in unified view", async () => {
    resetUi({ ...base, view: "unified" });
    renderDependencyDiff({
      path: "package.json",
      items: [dependencyItem()],
      insights: [dependencyInsight()],
    });
    expect(await screen.findByText("2 vulnerabilities · 1 high")).toBeTruthy();
  });
  it("renders nothing while the insight is pending", () => {
    renderDependencyDiff({ path: "package.json", items: [dependencyItem()], pendingInsight: true });
    expect(screen.queryByText(/vulnerabilit/)).toBeNull();
  });
  it("renders nothing when the setting is off", () => {
    useUi.setState({ showDependencyInsights: false });
    renderDependencyDiff({
      path: "package.json",
      items: [dependencyItem()],
      insights: [dependencyInsight()],
    });
    expect(screen.queryByText("2 vulnerabilities · 1 high")).toBeNull();
  });
  it("a row without an item renders no chip", async () => {
    renderDependencyDiff({
      path: "package.json",
      items: [dependencyItem()],
      insights: [dependencyInsight()],
    });
    await screen.findByText("2 vulnerabilities · 1 high");
    expect(screen.getAllByText("2 vulnerabilities · 1 high")).toHaveLength(1);
  });
  it("a Dockerfile diff seeded with an item on line 2 renders the chip on the RIGHT row", async () => {
    resetUi({ ...base, path: "Dockerfile", view: "split" });
    const dockerItem: DependencyChangeItem = {
      id: "dock-1",
      path: "Dockerfile",
      line: 2,
      ecosystem: "docker",
      name: "docker.io/library/node",
      declaredAs: "docker.io/library/node",
      displayName: "node",
      section: "stage:0",
      change: "added",
      origin: "manifest",
      spec: "node:20-alpine",
      previousSpec: null,
      version: "20-alpine",
      previousVersion: null,
      versionSource: "tag",
      lockfile: null,
      lookup: {
        ecosystem: "docker",
        name: "docker.io/library/node",
        version: "20-alpine",
        range: "20-alpine",
      },
      previousLookup: null,
      signals: [
        {
          kind: "end-of-life",
          level: "caution",
          text: "Node.js 20 end-of-life",
          detail: null,
        },
      ],
    };
    const dockerInsightPayload: DependencyInsightPayload = {
      ...dependencyInsight(),
      ecosystem: "docker",
      name: "docker.io/library/node",
      version: "20-alpine",
      signals: [
        {
          kind: "end-of-life",
          level: "caution",
          text: "Node.js 20 end-of-life",
          detail: null,
        },
      ],
      details: {
        kind: "docker",
        registry: "docker.io",
        official: true,
        pulls: 1000,
        stars: 50,
        digest: null,
        pinnedDigest: null,
        pinCurrent: null,
        visible: true,
      },
    };
    renderDependencyDiff({
      path: "Dockerfile",
      items: [dockerItem],
      insights: [dockerInsightPayload],
    });
    const chip = await screen.findByText("Node.js 20 end-of-life");
    expect(chip.closest("td")?.getAttribute("data-side")).toBe("RIGHT");
    expect(chip.closest("tr")?.textContent).toContain("line 2");
  });
});

const lockAnnotations: CheckAnnotationsPayload = {
  scope: "head",
  view: PKG_HEAD,
  head: PKG_HEAD,
  runs: [],
  truncated: [],
  loading: false,
  items: [
    {
      sourceRev: PKG_HEAD,
      provenance: null,
      annotation: {
        id: "check-1:0",
        checkKey: "CI / audit",
        checkName: "CI / audit",
        workflowName: null,
        checkUrl: null,
        path: "pnpm-lock.yaml",
        startLine: 412,
        endLine: 412,
        startColumn: null,
        endColumn: null,
        level: "FAILURE",
        title: "Vulnerable lockfile entry",
        message: "lodash@4.17.20 has CVE-2021-23337",
        rawDetails: null,
      },
    },
  ],
};

const PathConsumer = ({ path }: { path: string }) => {
  useDependencyItemsFor(path);
  return null;
};

describe("collapsed generated file", () => {
  beforeEach(() => resetUi({ ...base, path: "pnpm-lock.yaml", view: "split" }));
  afterEach(() => {
    vi.unstubAllGlobals();
  });
  it("lists its CI annotations and dependency items under the gate, closed, with counts on the bar", async () => {
    renderDependencyDiff({
      path: "pnpm-lock.yaml",
      generated: true,
      annotations: lockAnnotations,
      items: [dependencyItem({ path: "pnpm-lock.yaml", line: 9 })],
      insights: [dependencyInsight()],
    });
    expect(await screen.findByText(/Generated file — not rendered by default\./)).toBeTruthy();
    const gate = screen
      .getByText(/Generated file — not rendered by default\./)
      .closest("[data-large-diff-gate]")!;
    expect(gate.textContent).toMatch(/1 CI annotation\b/);
    expect(gate.textContent).toMatch(/1 dependency finding \(1 alert\)/);
    const summary = document.querySelector("details[data-collapsed-summary]");
    expect(summary).not.toBeNull();
    expect(summary!.hasAttribute("open")).toBe(false);
    expect(summary!.textContent).toMatch(/Line 412/);
    expect(summary!.textContent).toMatch(/Line 9/);
  });
  it("shows nothing extra when the collapsed file has nothing to list", async () => {
    renderDependencyDiff({ path: "pnpm-lock.yaml", generated: true, items: [] });
    expect(await screen.findByText(/Generated file — not rendered by default\./)).toBeTruthy();
    expect(document.querySelector("details[data-collapsed-summary]")).toBeNull();
  });
  it("honours the CI annotations setting", async () => {
    resetUi({ ...base, path: "pnpm-lock.yaml", view: "split", showCiAnnotations: false });
    renderDependencyDiff({
      path: "pnpm-lock.yaml",
      generated: true,
      annotations: lockAnnotations,
      items: [],
    });
    await screen.findByText(/Generated file — not rendered by default\./);
    expect(screen.queryByText(/CI annotation/)).toBeNull();
  });
  it("collapsed counts follow insights as they arrive", async () => {
    let resolveInsight!: (val: DependencyInsightPayload) => void;
    const pendingPromise = new Promise<DependencyInsightPayload>((resolve) => {
      resolveInsight = resolve;
    });

    vi.stubGlobal("fetch", async (url: string) => {
      if (typeof url === "string" && url.includes("dependency-insight")) {
        const payload = await pendingPromise;
        return new Response(JSON.stringify(payload), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response("{}", { status: 404 });
    });

    const item = dependencyItem({ path: "pnpm-lock.yaml", line: 9 });
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: Infinity, gcTime: Infinity } },
    });
    client.setQueryDefaults(dependencyInsightKey(fixtureRef, item.lookup!, item.previousLookup), {
      queryFn: () => pendingPromise,
    });

    renderDependencyDiff({
      path: "pnpm-lock.yaml",
      generated: true,
      items: [item],
      insights: [],
      client,
    });

    expect(await screen.findByText(/Generated file — not rendered by default\./)).toBeTruthy();
    const gate = screen
      .getByText(/Generated file — not rendered by default\./)
      .closest("[data-large-diff-gate]")!;
    expect(gate.textContent).toMatch(/1 dependency\b/);
    expect(gate.textContent).not.toMatch(/alert/);

    resolveInsight(dependencyInsight());
    await waitFor(() => {
      expect(gate.textContent).toMatch(/1 dependency finding \(1 alert\)/);
    });
  });
  it("rendering a collapsed file calls computeCollapsedSummaryCounts once per data change, not per component", async () => {
    const spy = vi.spyOn(fileAnnotationsModule, "countFileAnnotations");
    try {
      renderDependencyDiff({
        path: "pnpm-lock.yaml",
        generated: true,
        items: [dependencyItem({ path: "pnpm-lock.yaml", line: 9 })],
        insights: [dependencyInsight()],
      });
      await screen.findByText(/Generated file — not rendered by default\./);
      expect(spy).toHaveBeenCalledTimes(1);
    } finally {
      spy.mockRestore();
    }
  });

  it("collapsed file in a commit scope labels head annotations 'at the PR head'", async () => {
    resetUi({ ...base, path: "pnpm-lock.yaml", scope: "commit123", view: "split" });
    renderDependencyDiff({
      path: "pnpm-lock.yaml",
      scope: "commit123",
      generated: true,
      annotations: lockAnnotations,
      items: [],
    });
    expect(await screen.findByText(/Generated file — not rendered by default\./)).toBeTruthy();
    const summary = document.querySelector("details[data-collapsed-summary]");
    expect(summary).not.toBeNull();
    expect(summary!.textContent).toContain("Line 412 at the PR head");
  });

  it("2. Collapsed lockfile with one malicious finding and one quiet: bar '· 1 dependency finding (1 alert)'; summary lists 'Line 30' with the Malicious chip and '1 other package changed, no findings'", async () => {
    const maliciousItem = dependencyItem({
      id: "mal-1",
      path: "pnpm-lock.yaml",
      line: 30,
      name: "bad-pkg",
      declaredAs: "bad-pkg",
      origin: "lockfile",
      lookup: { ecosystem: "npm", name: "bad-pkg", version: "1.0.0", range: "1.0.0" },
    });
    const quietItem = dependencyItem({
      id: "quiet-1",
      path: "pnpm-lock.yaml",
      line: 50,
      name: "good-pkg",
      declaredAs: "good-pkg",
      origin: "lockfile",
      lookup: { ecosystem: "npm", name: "good-pkg", version: "1.0.0", range: "1.0.0" },
    });

    renderDependencyDiff({
      path: "pnpm-lock.yaml",
      generated: true,
      items: [maliciousItem, quietItem],
      screens: {
        "mal-1": {
          signals: [{ kind: "malicious", level: "alert", text: "Malicious", detail: null }],
          unavailable: [],
        },
        "quiet-1": {
          signals: [],
          unavailable: [],
        },
      },
    });

    expect(await screen.findByText(/Generated file — not rendered by default\./)).toBeTruthy();
    const gate = screen
      .getByText(/Generated file — not rendered by default\./)
      .closest("[data-large-diff-gate]")!;
    expect(gate.textContent).toMatch(/· 1 dependency finding \(1 alert\)/);

    const summary = document.querySelector("details[data-collapsed-summary]");
    expect(summary).not.toBeNull();
    expect(summary!.textContent).toContain("Line 30");
    expect(summary!.textContent).toContain("Malicious");
    expect(summary!.textContent).toContain("1 other package changed, no findings");
  });

  it("the collapsed summary lists findings whose screens arrive after the first render", async () => {
    const vulnItem = dependencyItem({
      id: "vuln-1",
      path: "pnpm-lock.yaml",
      line: 188,
      name: "lodash",
      declaredAs: "lodash",
      displayName: "lodash",
      version: "4.17.20",
      origin: "lockfile",
      lookup: { ecosystem: "npm", name: "lodash", version: "4.17.20", range: "4.17.20" },
    });
    const quietItem = dependencyItem({
      id: "quiet-2",
      path: "pnpm-lock.yaml",
      line: 50,
      name: "react",
      declaredAs: "react",
      origin: "lockfile",
      lookup: { ecosystem: "npm", name: "react", version: "18.3.1", range: "18.3.1" },
    });
    const originalFetch = globalThis.fetch;
    vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
      if (typeof url === "string" && url.includes("dependency-screen")) {
        await new Promise((r) => setTimeout(r, 20));
        return new Response(
          JSON.stringify({
            screens: [
              { signals: [], unavailable: [] },
              {
                signals: [
                  {
                    kind: "vulnerable",
                    level: "alert",
                    text: "3 vulnerabilities · 1 high",
                    detail: null,
                  },
                ],
                unavailable: [],
              },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return originalFetch(url, init);
    });

    renderDependencyDiff({ path: "pnpm-lock.yaml", generated: true, items: [quietItem, vulnItem] });

    const gate = (await screen.findByText(/Generated file — not rendered by default\./)).closest(
      "[data-large-diff-gate]",
    )!;
    await vi.waitFor(() => expect(gate.textContent).toMatch(/· 1 dependency finding \(1 alert\)/));
    const summary = document.querySelector("details[data-collapsed-summary]");
    // The bar and the summary count the same findings.
    expect(summary!.querySelector("summary")!.textContent).toContain(
      "1 dependency finding (1 alert) on this file",
    );
    expect(summary).not.toBeNull();
    expect(summary!.textContent).toContain("Line 188");
    // With no code beside it, the entry names its package.
    expect(summary!.textContent).toContain("lodash 4.17.20");
    expect(summary!.textContent).toContain("3 vulnerabilities · 1 high");
    expect(summary!.textContent).toContain("1 other package changed, no findings");
  });

  it("3. Pending screens: bar contains 'checking dependencies…' and no count", async () => {
    const lockItem = dependencyItem({
      id: "lock-1",
      path: "pnpm-lock.yaml",
      line: 30,
      name: "pkg",
      origin: "lockfile",
      lookup: { ecosystem: "npm", name: "pkg", version: "1.0.0", range: "1.0.0" },
    });

    const originalFetch = globalThis.fetch;
    vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
      if (typeof url === "string" && url.includes("dependency-screen")) {
        return new Promise<Response>(() => {});
      }
      return originalFetch(url, init);
    });

    renderDependencyDiff({
      path: "pnpm-lock.yaml",
      generated: true,
      items: [lockItem],
    });

    expect(await screen.findByText(/Generated file — not rendered by default\./)).toBeTruthy();
    const gate = screen
      .getByText(/Generated file — not rendered by default\./)
      .closest("[data-large-diff-gate]")!;
    expect(gate.textContent).toContain("checking dependencies…");
    expect(gate.textContent).not.toMatch(/\b\d+\s+dependency\b/);
  });

  it("4. Expanded lockfile: the malicious finding's row shows the chip; the quiet one's row shows none; a finding on a line outside the hunks appears in the 'not in this view' block with its chip", async () => {
    const malItem = dependencyItem({
      id: "mal-1",
      path: "pnpm-lock.yaml",
      line: 4,
      name: "bad-pkg",
      origin: "lockfile",
      lookup: { ecosystem: "npm", name: "bad-pkg", version: "1.0.0", range: "1.0.0" },
    });
    const quietItem = dependencyItem({
      id: "quiet-1",
      path: "pnpm-lock.yaml",
      line: 5,
      name: "good-pkg",
      origin: "lockfile",
      lookup: { ecosystem: "npm", name: "good-pkg", version: "1.0.0", range: "1.0.0" },
    });
    const outsideItem = dependencyItem({
      id: "outside-1",
      path: "pnpm-lock.yaml",
      line: 99,
      name: "outside-pkg",
      origin: "lockfile",
      lookup: { ecosystem: "npm", name: "outside-pkg", version: "1.0.0", range: "1.0.0" },
    });

    renderDependencyDiff({
      path: "pnpm-lock.yaml",
      generated: false,
      lines: 10,
      items: [malItem, quietItem, outsideItem],
      screens: {
        "mal-1": {
          signals: [{ kind: "malicious", level: "alert", text: "Malicious", detail: null }],
          unavailable: [],
        },
        "quiet-1": {
          signals: [],
          unavailable: [],
        },
        "outside-1": {
          signals: [{ kind: "vulnerable", level: "alert", text: "Vulnerable", detail: null }],
          unavailable: [],
        },
      },
    });

    // Line 4 has the Malicious chip
    const row4 = document.querySelector('tr[data-right-key="RIGHT:4"]');
    expect(row4?.textContent).toContain("Malicious");

    // Line 5 has NO chip
    const row5 = document.querySelector('tr[data-right-key="RIGHT:5"]');
    expect(row5?.querySelector("[data-dep-chip]")).toBeNull();

    // Line 99 appears in 'not in this view' block with its chip
    const unplacedBlock = document.querySelector("[data-unplaced-annotations]");
    expect(unplacedBlock).not.toBeNull();
    expect(unplacedBlock?.textContent).toContain("Line 99");
    expect(unplacedBlock?.textContent).toContain("Vulnerable");
  });

  it("5. Manifest chip unchanged: a package.json item still requests dependency-insight (not dependency-screen) and shows its fact line", async () => {
    resetUi({ ...base, path: "package.json", view: "split" });
    const requestedUrls: string[] = [];
    const originalFetch = globalThis.fetch;
    vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
      requestedUrls.push(url);
      if (url.includes("dependency-insight")) {
        return new Response(
          JSON.stringify(dependencyInsight({ name: "manifest-pkg", signals: [] })),
          {
            status: 200,
            headers: { "content-type": "application/json" },
          },
        );
      }
      return originalFetch(url, init);
    });

    const manifestItem = dependencyItem({
      id: "man-1",
      path: "package.json",
      line: 4,
      name: "manifest-pkg",
      origin: "manifest",
      lookup: { ecosystem: "npm", name: "manifest-pkg", version: "1.3.0", range: "^1.3.0" },
    });

    renderDependencyDiff({
      path: "package.json",
      items: [manifestItem],
    });

    await waitFor(() => {
      expect(requestedUrls.some((u) => u.includes("dependency-insight"))).toBe(true);
    });
    expect(requestedUrls.some((u) => u.includes("dependency-screen"))).toBe(false);

    expect(await screen.findByText(/1\.3\.0 · 1K\/wk · /)).toBeTruthy();
  });

  it("Binding amendment: a rendered lockfile chip with a signal triggers zero dependency-insight fetches; opening its card triggers exactly one", async () => {
    let insightFetches = 0;
    const originalFetch = globalThis.fetch;
    vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
      if (url.includes("dependency-insight")) {
        insightFetches++;
        return new Response(JSON.stringify(dependencyInsight({ name: "lockfile-pkg" })), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return originalFetch(url, init);
    });

    const lockItem = dependencyItem({
      id: "lock-lazy",
      path: "pnpm-lock.yaml",
      line: 4,
      name: "lockfile-pkg",
      origin: "lockfile",
      lookup: { ecosystem: "npm", name: "lockfile-pkg", version: "1.0.0", range: "1.0.0" },
    });

    renderDependencyDiff({
      path: "pnpm-lock.yaml",
      items: [lockItem],
      screens: {
        "lock-lazy": {
          signals: [{ kind: "malicious", level: "alert", text: "Malicious", detail: null }],
          unavailable: [],
        },
      },
    });

    const chip = await screen.findByRole("button", { name: /Malicious/ });
    expect(chip).toBeTruthy();
    expect(insightFetches).toBe(0);

    act(() => {
      chip.focus();
    });

    await waitFor(() => {
      expect(insightFetches).toBe(1);
    });
  });

  it("delayed screen reaches an already mounted expanded row", async () => {
    resetUi({ ...base, path: "pnpm-lock.yaml", view: "split" });
    const lockItem = dependencyItem({
      id: "lock-delayed",
      path: "pnpm-lock.yaml",
      line: 4,
      origin: "lockfile",
      lookup: {
        ecosystem: "npm",
        name: "test-pkg",
        version: "1.0.0",
        range: "1.0.0",
        installScripts: false,
      },
    });
    const badScreen = {
      signals: [
        { kind: "malicious" as const, level: "alert" as const, text: "Malicious", detail: null },
      ],
      unavailable: [],
    };

    let resolve!: (r: Response) => void;
    const responsePromise = new Promise<Response>((r) => {
      resolve = r;
    });

    const originalFetch = globalThis.fetch;
    vi.stubGlobal(
      "fetch",
      vi.fn((url: string, init?: RequestInit) =>
        url.includes("dependency-screen") ? responsePromise : originalFetch(url, init),
      ),
    );

    const client = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: Infinity, gcTime: Infinity } },
    });

    renderDependencyDiff({ path: "pnpm-lock.yaml", items: [lockItem], client });
    expect(document.querySelector('tr[data-right-key="RIGHT:4"]')).not.toBeNull();

    await act(async () => {
      resolve(
        new Response(JSON.stringify({ screens: [badScreen] }), {
          headers: { "content-type": "application/json" },
        }),
      );
    });

    await waitFor(() =>
      expect(client.getQueryData(dependencyScreenBatchKey(fixtureRef, [lockItem]))).toEqual({
        screens: [badScreen],
      }),
    );
    await waitFor(() =>
      expect(document.querySelector('tr[data-right-key="RIGHT:4"]')?.textContent).toContain(
        "Malicious",
      ),
    );
  });

  it("quiet expanded lockfile stays hidden when full insight is cached", () => {
    resetUi({ ...base, path: "pnpm-lock.yaml" });
    const lockItem: DependencyChangeItem = {
      id: "lock-quiet",
      path: "pnpm-lock.yaml",
      line: 4,
      ecosystem: "npm",
      name: "test-pkg",
      declaredAs: "test-pkg",
      displayName: "test-pkg",
      section: "lockfile",
      change: "added",
      origin: "lockfile",
      spec: "1.0.0",
      previousSpec: null,
      version: "1.0.0",
      previousVersion: null,
      versionSource: "lockfile",
      lockfile: "pnpm-lock.yaml",
      lookup: {
        ecosystem: "npm",
        name: "test-pkg",
        version: "1.0.0",
        range: "1.0.0",
        installScripts: false,
      },
      previousLookup: null,
      signals: [],
    };
    const quietScreen = { signals: [], unavailable: [] };
    renderDependencyDiff({
      path: "pnpm-lock.yaml",
      items: [lockItem],
      screens: { "lock-quiet": quietScreen },
      insights: [
        dependencyInsight({
          name: "test-pkg",
          version: "1.0.0",
          signals: [{ kind: "vulnerable", level: "alert", text: "Vuln", detail: null }],
        }),
      ],
    });
    expect(document.querySelector('tr[data-right-key="RIGHT:4"] [data-dep-chip]')).toBeNull();
  });

  it("summary heading includes the same alert count as the gate", () => {
    resetUi({ ...base, path: "pnpm-lock.yaml" });
    const lockItem: DependencyChangeItem = {
      id: "lock-alert",
      path: "pnpm-lock.yaml",
      line: 4,
      ecosystem: "npm",
      name: "test-pkg",
      declaredAs: "test-pkg",
      displayName: "test-pkg",
      section: "lockfile",
      change: "added",
      origin: "lockfile",
      spec: "1.0.0",
      previousSpec: null,
      version: "1.0.0",
      previousVersion: null,
      versionSource: "lockfile",
      lockfile: "pnpm-lock.yaml",
      lookup: {
        ecosystem: "npm",
        name: "test-pkg",
        version: "1.0.0",
        range: "1.0.0",
        installScripts: false,
      },
      previousLookup: null,
      signals: [],
    };
    const badScreen = {
      signals: [
        {
          kind: "malicious" as const,
          level: "alert" as const,
          text: "Malicious",
          detail: null,
        },
      ],
      unavailable: [],
    };
    renderDependencyDiff({
      path: "pnpm-lock.yaml",
      generated: true,
      items: [lockItem],
      screens: { "lock-alert": badScreen },
    });
    expect(document.querySelector("[data-large-diff-gate]")?.textContent).toContain(
      "1 dependency finding (1 alert)",
    );
    expect(document.querySelector("[data-collapsed-summary] summary")?.textContent).toContain(
      "1 dependency finding (1 alert)",
    );
  });

  it("failed screen request remains visible as unchecked in collapsed summary", async () => {
    resetUi({ ...base, path: "pnpm-lock.yaml" });
    vi.stubGlobal(
      "fetch",
      vi.fn(() =>
        Promise.resolve(
          new Response(JSON.stringify({ error: "unavailable" }), {
            status: 503,
            headers: { "content-type": "application/json" },
          }),
        ),
      ),
    );
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: Infinity, gcTime: Infinity } },
    });
    const lockItem = dependencyItem({
      id: "lock-failed",
      path: "pnpm-lock.yaml",
      line: 4,
      origin: "lockfile",
      lookup: { ecosystem: "npm", name: "test-pkg", version: "1.0.0", range: "1.0.0" },
    });
    renderDependencyDiff({ path: "pnpm-lock.yaml", generated: true, items: [lockItem], client });
    await waitFor(() =>
      expect(
        client.getQueryCache().findAll({ queryKey: dependencyScreensPrefix(fixtureRef) })[0]?.state
          .status,
      ).toBe("error"),
    );
    await waitFor(() =>
      expect(document.querySelector("[data-collapsed-summary]")?.textContent).toContain(
        "could not be checked",
      ),
    );
  });

  describe("a refresh that fails over an expired screen", () => {
    const lockItem = dependencyItem({
      id: "lock-expired",
      path: "pnpm-lock.yaml",
      line: 4,
      origin: "lockfile",
      lookup: { ecosystem: "npm", name: "test-pkg", version: "1.0.0", range: "1.0.0" },
    });
    const renderExpired = async (expired: DependencyScreen) => {
      resetUi({ ...base, path: "pnpm-lock.yaml" });
      vi.stubGlobal(
        "fetch",
        vi.fn(() =>
          Promise.resolve(
            new Response(JSON.stringify({ error: "unavailable" }), {
              status: 503,
              headers: { "content-type": "application/json" },
            }),
          ),
        ),
      );
      const client = new QueryClient({
        // The screen batch sets its own 10-minute stale time; everything else stays put.
        defaultOptions: { queries: { retry: false, staleTime: Infinity, gcTime: Infinity } },
      });
      const key = dependencyScreenBatchKey(fixtureRef, [lockItem]);
      client.setQueryData(key, { screens: [expired] }, { updatedAt: Date.now() - 24 * 3600_000 });
      renderDependencyDiff({ path: "pnpm-lock.yaml", generated: true, items: [lockItem], client });
      await waitFor(() => expect(client.getQueryState(key)?.status).toBe("error"));
    };

    it("no longer vouches for a quiet package", async () => {
      await renderExpired({ signals: [], unavailable: [] });
      await waitFor(() =>
        expect(document.querySelector("[data-collapsed-summary]")?.textContent).toContain(
          "could not be checked",
        ),
      );
      expect(document.querySelector("[data-collapsed-summary]")?.textContent).not.toContain(
        "no findings",
      );
    });

    it("keeps a known alert", async () => {
      await renderExpired({
        signals: [{ kind: "malicious", level: "alert", text: "Malicious", detail: null }],
        unavailable: [],
      });
      await waitFor(() =>
        expect(document.querySelector("[data-collapsed-summary]")?.textContent).toContain(
          "Malicious",
        ),
      );
    });
  });

  it("a lockfile chip shows its screen even when an older quiet card is cached", () => {
    resetUi({ ...base, path: "pnpm-lock.yaml" });
    const lockItem = dependencyItem({
      id: "lock-card",
      path: "pnpm-lock.yaml",
      line: 4,
      origin: "lockfile",
      lookup: { ecosystem: "npm", name: "left-pad", version: "1.3.0", range: "1.3.0" },
    });
    renderDependencyDiff({
      path: "pnpm-lock.yaml",
      items: [lockItem],
      screens: {
        "lock-card": {
          signals: [{ kind: "malicious", level: "alert", text: "Malicious", detail: null }],
          unavailable: [],
        },
      },
      insights: [dependencyInsight({ signals: [] })],
    });
    expect(
      document.querySelector('tr[data-right-key="RIGHT:4"] [data-dep-chip]')?.textContent,
    ).toContain("Malicious");
  });

  it("ready file is not pending because another file's batch is screening", () => {
    resetUi({ ...base, path: "pnpm-lock.yaml" });
    vi.stubGlobal("fetch", () => new Promise<Response>(() => {}));
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: Infinity } },
    });
    const session = makeSession({ head: PKG_HEAD });
    const sid = session.snapshotId ?? "unbound";
    client.setQueryData(sessionKey(fixtureRef), session);
    client.setQueryData(checkAnnotationsKey(fixtureRef, sid, "head"), { items: [] });
    const readyItem = dependencyItem({
      id: "ready-item",
      path: "pnpm-lock.yaml",
      line: 4,
      origin: "lockfile",
      lookup: { ecosystem: "npm", name: "test-pkg", version: "1.0.0", range: "1.0.0" },
    });
    const badScreen = {
      signals: [
        { kind: "malicious" as const, level: "alert" as const, text: "Malicious", detail: null },
      ],
      unavailable: [],
    };
    // Batch 1 has 100 items for other/pnpm-lock.yaml
    const otherItems = Array.from({ length: 100 }, (_, i) =>
      dependencyItem({
        ...readyItem,
        id: `other-${i}`,
        path: "other/pnpm-lock.yaml",
        lookup: { ...readyItem.lookup!, name: `other-pkg-${i}` },
      }),
    );
    // Batch 2 has readyItem
    client.setQueryData(dependencyChangesKey(fixtureRef, sid, "head", session.base, session.head), {
      scope: "head",
      view: PKG_HEAD,
      items: [...otherItems, readyItem],
      notes: [],
    });
    // Seed batch 2 with bad screen
    client.setQueryData(dependencyScreenBatchKey(fixtureRef, [readyItem]), {
      screens: [badScreen],
    });
    const wrapper = ({ children }: { children: ReactNode }) =>
      createElement(
        QueryClientProvider,
        { client },
        createElement(FileAnnotationsProvider, { scope: "head", children }),
      );
    const hookReady = renderHook(() => useFileAnnotations("pnpm-lock.yaml"), { wrapper });
    expect(hookReady.result.current.counts.findings).toBe(1);
    expect(hookReady.result.current.counts.pending).toBe(false);

    const hookOther = renderHook(() => useFileAnnotations("other/pnpm-lock.yaml"), { wrapper });
    expect(hookOther.result.current.counts.pending).toBe(true);
  });

  it("path index is shared across placement consumers", () => {
    resetUi(base);
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: Infinity } },
    });
    const session = makeSession({ head: PKG_HEAD });
    const sid = session.snapshotId ?? "unbound";
    client.setQueryData(sessionKey(fixtureRef), session);
    const lockItem = dependencyItem({
      id: "lock-item",
      path: "pnpm-lock.yaml",
      line: 4,
      origin: "lockfile",
      lookup: { ecosystem: "npm", name: "test-pkg", version: "1.0.0", range: "1.0.0" },
    });
    let reads = 0;
    const items = Array.from({ length: 10000 }, (_, i) => ({
      ...lockItem,
      id: String(i),
      get path() {
        reads++;
        return `p${i % 200}/pnpm-lock.yaml`;
      },
    }));
    client.setQueryData(dependencyChangesKey(fixtureRef, sid, "head", session.base, session.head), {
      scope: "head",
      view: PKG_HEAD,
      items,
      notes: [],
    });
    reads = 0;
    const App = () =>
      createElement(
        QueryClientProvider,
        { client },
        createElement(FileAnnotationsProvider, {
          scope: "head",
          children: Array.from({ length: 20 }, (_, i) =>
            createElement(PathConsumer, { key: i, path: `p${i}/pnpm-lock.yaml` }),
          ),
        }),
      );
    render(createElement(App));
    expect(reads).toBeLessThanOrEqual(20000);
  });

  it("unplaced manifest heading uses the provider alert decision", () => {
    resetUi({ ...base, path: "package.json" });
    const manifest = dependencyItem({
      id: "manifest-pkg",
      path: "package.json",
      origin: "manifest",
      line: 99,
      lookup: { ecosystem: "npm", name: "test-pkg", version: "1.0.0", range: "1.0.0" },
    });
    const badScreen = {
      signals: [
        { kind: "malicious" as const, level: "alert" as const, text: "Malicious", detail: null },
      ],
      unavailable: [],
    };
    const insight: DependencyInsightPayload = {
      ecosystem: "npm",
      name: "test-pkg",
      version: "1.0.0",
      versionSource: "given",
      publishedAt: null,
      latestVersion: null,
      latestPublishedAt: null,
      deprecated: null,
      license: null,
      details: {
        kind: "npm",
        weeklyDownloads: 1,
        firstPublishedAt: null,
        installScripts: [],
        rangeMinVersion: null,
        rangeMinPublishedAt: null,
      },
      links: [],
      repo: null,
      advisories: [],
      fixedByChange: [],
      endOfLife: [],
      signals: badScreen.signals,
      unavailable: [],
      notFound: false,
      versionNotFound: false,
      noMatchingVersion: false,
    };
    renderDependencyDiff({
      path: "package.json",
      items: [manifest],
      insights: [insight],
      lines: 10,
    });
    expect(document.querySelector("[data-unplaced-annotations] summary")?.textContent).toContain(
      "1 dependency finding (1 alert)",
    );
  });
});
