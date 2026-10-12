import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { screen, waitFor } from "@testing-library/react";
import { QueryClient } from "@tanstack/react-query";
import type {
  CheckAnnotationsPayload,
  DependencyChangeItem,
  DependencyInsightPayload,
} from "@purr/api-types";
import { fixtureRef, resetUi } from "../test/fixtures.tsx";
import { dependencyInsightKey } from "../queries.ts";
import * as collapsedSummaryModule from "../lib/collapsedSummary.ts";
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
      .closest(".large-diff-gate")!;
    expect(gate.textContent).toMatch(/1 CI annotation\b/);
    expect(gate.textContent).toMatch(/1 dependency alert\b/);
    const summary = document.querySelector("details.collapsed-summary");
    expect(summary).not.toBeNull();
    expect(summary!.hasAttribute("open")).toBe(false);
    expect(summary!.textContent).toMatch(/Line 412/);
    expect(summary!.textContent).toMatch(/Line 9/);
  });
  it("shows nothing extra when the collapsed file has nothing to list", async () => {
    renderDependencyDiff({ path: "pnpm-lock.yaml", generated: true, items: [] });
    expect(await screen.findByText(/Generated file — not rendered by default\./)).toBeTruthy();
    expect(document.querySelector("details.collapsed-summary")).toBeNull();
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
    client.setQueryDefaults(dependencyInsightKey(item.lookup!, item.previousLookup), {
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
      .closest(".large-diff-gate")!;
    expect(gate.textContent).toMatch(/1 dependency\b/);
    expect(gate.textContent).not.toMatch(/alert/);

    resolveInsight(dependencyInsight());
    await waitFor(() => {
      expect(gate.textContent).toMatch(/1 dependency alert\b/);
    });
  });
  it("rendering a collapsed file calls computeCollapsedSummaryCounts once per data change, not per component", async () => {
    const spy = vi.spyOn(collapsedSummaryModule, "computeCollapsedSummaryCounts");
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
    const summary = document.querySelector("details.collapsed-summary");
    expect(summary).not.toBeNull();
    expect(summary!.textContent).toContain("Line 412 at the PR head");
  });
});
