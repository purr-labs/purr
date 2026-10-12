import { describe, expect, it } from "vitest";
import type {
  AnnotationEvidencePayload,
  DependencyChangeItem,
  DependencyInsightPayload,
} from "@purr/api-types";
import { makeSession } from "../test/fixtures.tsx";
import { dependencyInsight } from "../test/dependencyFixtures.tsx";
import { collapsedSectionHeight } from "./sectionVirtualizer.ts";
import { computeCollapsedSummaryCounts, gatedSectionEstimate } from "./collapsedSummary.ts";

describe("computeCollapsedSummaryCounts", () => {
  it("computes annotation, dependency, and alert counts for multiple files in one pass", () => {
    const session = makeSession({
      head: "head-sha",
      base: "base-sha",
    });

    const annotations: AnnotationEvidencePayload[] = [
      {
        sourceRev: "head-sha",
        provenance: null,
        annotation: {
          id: "a1",
          checkKey: "k",
          checkName: "k",
          workflowName: null,
          checkUrl: null,
          path: "file1.json",
          startLine: 1,
          endLine: 1,
          startColumn: null,
          endColumn: null,
          level: "FAILURE",
          title: "t1",
          message: "m1",
          rawDetails: null,
        },
      },
      {
        sourceRev: "head-sha",
        provenance: null,
        annotation: {
          id: "a2",
          checkKey: "k",
          checkName: "k",
          workflowName: null,
          checkUrl: null,
          path: "file1.json",
          startLine: 2,
          endLine: 2,
          startColumn: null,
          endColumn: null,
          level: "NOTICE",
          title: "t2",
          message: "m2",
          rawDetails: null,
        },
      },
      {
        sourceRev: "head-sha",
        provenance: null,
        annotation: {
          id: "a3",
          checkKey: "k",
          checkName: "k",
          workflowName: null,
          checkUrl: null,
          path: "file2.json",
          startLine: 10,
          endLine: 10,
          startColumn: null,
          endColumn: null,
          level: "WARNING",
          title: "t3",
          message: "m3",
          rawDetails: null,
        },
      },
    ];

    const dependencyItems: DependencyChangeItem[] = [
      {
        id: "p1",
        path: "file1.json",
        line: 5,
        ecosystem: "npm",
        name: "foo",
        declaredAs: "foo",
        displayName: "foo",
        section: "dependencies",
        change: "added",
        spec: "1.0.0",
        previousSpec: null,
        version: "1.0.0",
        previousVersion: null,
        versionSource: "lockfile",
        lockfile: "pnpm-lock.yaml",
        lookup: { ecosystem: "npm", name: "foo", version: "1.0.0", range: "1.0.0" },
        previousLookup: null,
        signals: [],
      },
      {
        id: "p2",
        path: "file2.json",
        line: 8,
        ecosystem: "npm",
        name: "bar",
        declaredAs: "bar",
        displayName: "bar",
        section: "dependencies",
        change: "added",
        spec: "2.0.0",
        previousSpec: null,
        version: "2.0.0",
        previousVersion: null,
        versionSource: "lockfile",
        lockfile: "pnpm-lock.yaml",
        lookup: { ecosystem: "npm", name: "bar", version: "2.0.0", range: "2.0.0" },
        previousLookup: null,
        signals: [],
      },
    ];

    const insights = new Map<string, DependencyInsightPayload>([
      [
        "foo",
        dependencyInsight({
          name: "foo",
          signals: [{ kind: "vulnerable", level: "alert", text: "Critical vuln", detail: null }],
        }),
      ],
    ]);

    const result = computeCollapsedSummaryCounts({
      session,
      scope: "head",
      annotations,
      dependencyItems,
      getInsight: (lookup) => insights.get(lookup.name),
    });

    expect(result.get("file1.json")).toEqual({
      annotations: 2,
      dependencies: 1,
      alerts: 1,
    });
    expect(result.get("file2.json")).toEqual({
      annotations: 1,
      dependencies: 1,
      alerts: 0,
    });
  });

  it("gatedSectionEstimate matches collapsedSectionHeight(true) when summary is present", () => {
    expect(gatedSectionEstimate({ annotations: 1, dependencies: 0, alerts: 0 })).toBe(
      collapsedSectionHeight(true),
    );
  });
});
