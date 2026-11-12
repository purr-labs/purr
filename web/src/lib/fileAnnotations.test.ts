import { describe, expect, it } from "vitest";
import type {
  AnnotationEvidencePayload,
  DependencyChangeItem,
  DependencyInsightPayload,
  DependencyScreen,
} from "@purr/api-types";
import { makeSession } from "../test/fixtures.tsx";
import { fileAnnotations, isAlertEntry } from "./fileAnnotations.ts";

describe("fileAnnotations", () => {
  it("CI at line 412 and dependency findings at 30 (signal) and 50 (quiet) → order [30 dependency, 412 ci]; quiet count 1", () => {
    const session = makeSession({
      head: "head-sha",
      base: "base-sha",
    });

    const ciItem: AnnotationEvidencePayload = {
      sourceRev: "head-sha",
      provenance: null,
      annotation: {
        id: "a1",
        checkKey: "k",
        checkName: "k",
        workflowName: null,
        checkUrl: null,
        path: "pnpm-lock.yaml",
        startLine: 412,
        endLine: 412,
        startColumn: null,
        endColumn: null,
        level: "FAILURE",
        title: "CI Failure",
        message: "error",
        rawDetails: null,
      },
    };

    const depWithSignal: DependencyChangeItem = {
      id: "d1",
      path: "pnpm-lock.yaml",
      line: 30,
      ecosystem: "npm",
      name: "bad-pkg",
      declaredAs: "bad-pkg",
      displayName: "bad-pkg",
      section: "lockfile",
      change: "added",
      origin: "lockfile",
      spec: "1.0.0",
      previousSpec: null,
      version: "1.0.0",
      previousVersion: null,
      versionSource: "lockfile",
      lockfile: "pnpm-lock.yaml",
      lookup: { ecosystem: "npm", name: "bad-pkg", version: "1.0.0", range: "1.0.0" },
      previousLookup: null,
      signals: [],
    };

    const depQuiet: DependencyChangeItem = {
      id: "d2",
      path: "pnpm-lock.yaml",
      line: 50,
      ecosystem: "npm",
      name: "good-pkg",
      declaredAs: "good-pkg",
      displayName: "good-pkg",
      section: "lockfile",
      change: "added",
      origin: "lockfile",
      spec: "1.0.0",
      previousSpec: null,
      version: "1.0.0",
      previousVersion: null,
      versionSource: "lockfile",
      lockfile: "pnpm-lock.yaml",
      lookup: { ecosystem: "npm", name: "good-pkg", version: "1.0.0", range: "1.0.0" },
      previousLookup: null,
      signals: [],
    };

    const screens = new Map<string, DependencyScreen>([
      [
        "d1",
        {
          signals: [{ kind: "malicious", level: "alert", text: "Malicious", detail: null }],
          unavailable: [],
        },
      ],
      [
        "d2",
        {
          signals: [],
          unavailable: [],
        },
      ],
    ]);

    const result = fileAnnotations("pnpm-lock.yaml", {
      ci: [ciItem],
      dependencies: [depWithSignal, depQuiet],
      screenState: (item) => ({
        screen: screens.get(item.id) ?? null,
        pending: false,
        failed: false,
      }),
      session,
      scope: "head",
      showCi: true,
      showDeps: true,
    });

    expect(result.map((a) => [a.line, a.kind])).toEqual([
      [30, "dependency"],
      [412, "ci"],
    ]);
    expect(result.quietCount).toBe(1);
    expect(result[0]!.label).toBe("Line 30");
    expect(result[1]!.label).toBe("Line 412");
  });

  it("pending lockfile screen does not count as quiet in file annotations", () => {
    const item: DependencyChangeItem = {
      id: "d1",
      path: "pnpm-lock.yaml",
      line: 30,
      ecosystem: "npm",
      name: "pkg",
      declaredAs: "pkg",
      displayName: "pkg",
      section: "lockfile",
      change: "added",
      origin: "lockfile",
      spec: "1.0.0",
      previousSpec: null,
      version: "1.0.0",
      previousVersion: null,
      versionSource: "lockfile",
      lockfile: "pnpm-lock.yaml",
      lookup: { ecosystem: "npm", name: "pkg", version: "1.0.0", range: "1.0.0" },
      previousLookup: null,
      signals: [],
    };

    expect(
      fileAnnotations("pnpm-lock.yaml", { scope: "head", dependencies: [item] }).quietCount,
    ).toBe(0);
    expect(
      fileAnnotations("pnpm-lock.yaml", {
        scope: "head",
        dependencies: [item],
        screenState: () => ({
          screen: { signals: [], unavailable: ["osv"] },
          pending: false,
          failed: false,
        }),
      }).quietCount,
    ).toBe(0);
  });

  it("a lockfile entry whose screen failed counts as unchecked", () => {
    const item: DependencyChangeItem = {
      id: "d1",
      path: "pnpm-lock.yaml",
      line: 30,
      ecosystem: "npm",
      name: "pkg",
      declaredAs: "pkg",
      displayName: "pkg",
      section: "lockfile",
      change: "added",
      origin: "lockfile",
      spec: "1.0.0",
      previousSpec: null,
      version: "1.0.0",
      previousVersion: null,
      versionSource: "lockfile",
      lockfile: "pnpm-lock.yaml",
      lookup: { ecosystem: "npm", name: "pkg", version: "1.0.0", range: "1.0.0" },
      previousLookup: null,
      signals: [],
    };
    const list = fileAnnotations("pnpm-lock.yaml", {
      scope: "head",
      dependencies: [item],
      screenState: () => ({ screen: null, pending: false, failed: true }),
    });
    expect(list.uncheckedCount).toBe(1);
    expect(list.pending).toBe(false);
  });

  it("a lockfile entry whose screen is pending sets pending on list", () => {
    const item: DependencyChangeItem = {
      id: "d1",
      path: "pnpm-lock.yaml",
      line: 30,
      ecosystem: "npm",
      name: "pkg",
      declaredAs: "pkg",
      displayName: "pkg",
      section: "lockfile",
      change: "added",
      origin: "lockfile",
      spec: "1.0.0",
      previousSpec: null,
      version: "1.0.0",
      previousVersion: null,
      versionSource: "lockfile",
      lockfile: "pnpm-lock.yaml",
      lookup: { ecosystem: "npm", name: "pkg", version: "1.0.0", range: "1.0.0" },
      previousLookup: null,
      signals: [],
    };
    const list = fileAnnotations("pnpm-lock.yaml", {
      scope: "head",
      dependencies: [item],
      screenState: () => ({ screen: null, pending: true, failed: false }),
    });
    expect(list.pending).toBe(true);
    expect(list.uncheckedCount).toBe(0);
  });

  it("isAlertEntry identifies alert signals from screens, items, and manifest insights", () => {
    const item: DependencyChangeItem = {
      id: "d1",
      path: "package.json",
      line: 30,
      ecosystem: "npm",
      name: "pkg",
      declaredAs: "pkg",
      displayName: "pkg",
      section: "dependencies",
      change: "added",
      origin: "manifest",
      spec: "1.0.0",
      previousSpec: null,
      version: "1.0.0",
      previousVersion: null,
      versionSource: "range",
      lockfile: "pnpm-lock.yaml",
      lookup: { ecosystem: "npm", name: "pkg", version: "1.0.0", range: "1.0.0" },
      previousLookup: null,
      signals: [],
    };
    const entry = { kind: "dependency" as const, line: 30, label: "Line 30", item, screen: null };
    expect(isAlertEntry(entry)).toBe(false);

    const alertInsight: DependencyInsightPayload = {
      ecosystem: "npm",
      name: "pkg",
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
      signals: [{ kind: "malicious", level: "alert", text: "Malicious", detail: null }],
      unavailable: [],
      notFound: false,
      versionNotFound: false,
      noMatchingVersion: false,
    };
    expect(isAlertEntry(entry, () => alertInsight)).toBe(true);

    const screenAlertEntry = {
      ...entry,
      screen: {
        signals: [
          { kind: "malicious" as const, level: "alert" as const, text: "Malicious", detail: null },
        ],
        unavailable: [],
      },
    };
    expect(isAlertEntry(screenAlertEntry)).toBe(true);
  });
});
