import { describe, expect, it } from "vitest";
import type {
  AnnotationEvidencePayload,
  DependencyChangeItem,
  DependencyInsightPayload,
} from "@purr/api-types";
import { makeSession } from "../test/fixtures.tsx";
import { dependencyInsight } from "../test/dependencyFixtures.tsx";
import { collapsedSectionHeight } from "./sectionVirtualizer.ts";
import { countFileAnnotations, fileAnnotations, gatedSectionEstimate } from "./fileAnnotations.ts";

describe("countFileAnnotations and gatedSectionEstimate", () => {
  it("computes annotation, dependency, and alert counts for multiple files", () => {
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
          startLine: 5,
          endLine: 5,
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
        line: 3,
        ecosystem: "npm",
        name: "foo",
        declaredAs: "foo",
        displayName: "foo",
        section: "dependencies",
        change: "added",
        origin: "manifest",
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
        origin: "manifest",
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

    const list1 = fileAnnotations("file1.json", {
      session,
      scope: "head",
      ci: annotations,
      dependencies: dependencyItems,
    });
    const counts1 = countFileAnnotations(list1, (item) => insights.get(item.name));

    expect(counts1).toEqual({
      annotations: 2,
      findings: 1,
      alerts: 1,
      quiet: 0,
      unchecked: 0,
      pending: false,
      hasSummary: true,
    });

    const list2 = fileAnnotations("file2.json", {
      session,
      scope: "head",
      ci: annotations,
      dependencies: dependencyItems,
    });
    const counts2 = countFileAnnotations(list2, (item) => insights.get(item.name));

    expect(counts2).toEqual({
      annotations: 1,
      findings: 1,
      alerts: 0,
      quiet: 0,
      unchecked: 0,
      pending: false,
      hasSummary: true,
    });
  });

  it("gatedSectionEstimate matches collapsedSectionHeight(true) when summary is present", () => {
    expect(gatedSectionEstimate({ hasSummary: true })).toBe(collapsedSectionHeight(true));
  });

  it("quiet-only summary reserves its summary row", () => {
    const item: DependencyChangeItem = {
      id: "p1",
      path: "pnpm-lock.yaml",
      line: 4,
      ecosystem: "npm",
      name: "foo",
      declaredAs: "foo",
      displayName: "foo",
      section: "lockfile",
      change: "added",
      origin: "lockfile",
      spec: "1.0.0",
      previousSpec: null,
      version: "1.0.0",
      previousVersion: null,
      versionSource: "lockfile",
      lockfile: "pnpm-lock.yaml",
      lookup: { ecosystem: "npm", name: "foo", version: "1.0.0", range: "1.0.0" },
      previousLookup: null,
      signals: [],
    };
    const quiet = { signals: [], unavailable: [] };
    const entries = fileAnnotations("pnpm-lock.yaml", {
      scope: "head",
      dependencies: [item],
      screenState: () => ({ screen: quiet, pending: false, failed: false }),
    });
    const counts = countFileAnnotations(entries);
    expect(entries.quietCount).toBe(1);
    expect(counts.hasSummary).toBe(true);
    expect(gatedSectionEstimate(counts)).toBe(collapsedSectionHeight(true));
  });
});
