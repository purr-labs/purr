import { describe, expect, it } from "vitest";
import type {
  DependencyChangeItem,
  DependencyInsightPayload,
  DependencySignal,
} from "@purr/api-types";
import { chipSignal, chipText, eolStatusText, formatCompactCount } from "./dependencySignal.ts";

const sig = (
  kind: DependencySignal["kind"],
  level: DependencySignal["level"],
): DependencySignal => ({
  kind,
  level,
  text: kind,
  detail: null,
});
const item = (signals: DependencySignal[]): DependencyChangeItem => ({
  id: "i",
  path: "package.json",
  line: 4,
  ecosystem: "npm",
  name: "x",
  declaredAs: "x",
  displayName: "x",
  section: "dependencies",
  change: "added",
  origin: "manifest",
  spec: "^1",
  previousSpec: null,
  version: null,
  previousVersion: null,
  versionSource: "range",
  lockfile: null,
  lookup: { ecosystem: "npm", name: "x", version: null, range: "^1" },
  previousLookup: null,
  signals,
});
const insight = (over: Partial<DependencyInsightPayload>): DependencyInsightPayload =>
  // oxlint-disable-next-line no-unsafe-type-assertion -- partial payload for the rule under test
  ({ signals: [], ...over }) as unknown as DependencyInsightPayload;

describe("chipSignal", () => {
  it("an alert insight signal wins over item signals", () => {
    expect(
      chipSignal(
        item([sig("lockfile-stale", "caution")]),
        insight({ signals: [sig("malicious", "alert")] }),
      )?.kind,
    ).toBe("malicious");
  });
  it("an item signal wins over caution insight signals", () => {
    expect(
      chipSignal(
        item([sig("lockfile-stale", "caution")]),
        insight({ signals: [sig("deprecated", "caution")] }),
      )?.kind,
    ).toBe("lockfile-stale");
  });
  it("falls back to the first insight signal, then null", () => {
    expect(
      chipSignal(
        item([]),
        insight({ signals: [sig("deprecated", "caution"), sig("install-scripts", "caution")] }),
      )?.kind,
    ).toBe("deprecated");
    expect(chipSignal(item([]), insight({}))).toBeNull();
    expect(chipSignal(item([]), undefined)).toBeNull();
  });
});

describe("chipText", () => {
  const now = Date.parse("2026-10-10T00:00:00Z");
  it("a fact line when nothing stands out", () => {
    const text = chipText(
      item([]),
      insight({
        version: "1.4.0",
        details: {
          kind: "npm",
          weeklyDownloads: 1_234_567,
          firstPublishedAt: null,
          installScripts: null,
          rangeMinVersion: null,
          rangeMinPublishedAt: null,
        },
        publishedAt: "2026-10-07T00:00:00Z",
      }),
      now,
    );
    expect(text).toMatch(/^1\.4\.0 · 1\.2M\/wk · /);
  });
  it("docker fact line with rebuilt age and not scanned", () => {
    const dockerItem: DependencyChangeItem = {
      ...item([]),
      ecosystem: "docker",
      lookup: { ecosystem: "docker", name: "node", version: "20-alpine", range: "20-alpine" },
    };
    const dockerInsight = insight({
      version: "20-alpine",
      publishedAt: new Date(now - 3 * 24 * 60 * 60 * 1000).toISOString(),
      details: {
        kind: "docker",
        registry: "docker.io",
        official: true,
        pulls: 1000,
        stars: 10,
        digest: null,
        pinnedDigest: null,
        pinCurrent: null,
        visible: true,
      },
    });
    expect(chipText(dockerItem, dockerInsight, now)).toBe("rebuilt 3d ago · not scanned");
  });
  it("docker fact line when age is unknown", () => {
    const dockerItem: DependencyChangeItem = {
      ...item([]),
      ecosystem: "docker",
      lookup: { ecosystem: "docker", name: "node", version: "20-alpine", range: "20-alpine" },
    };
    const dockerInsight = insight({
      version: "20-alpine",
      publishedAt: null,
      details: {
        kind: "docker",
        registry: "docker.io",
        official: true,
        pulls: 1000,
        stars: 10,
        digest: null,
        pinnedDigest: null,
        pinCurrent: null,
        visible: true,
      },
    });
    expect(chipText(dockerItem, dockerInsight, now)).toBe("not scanned");
  });
  it("nothing while pending; the item signal at once when there is no lookup", () => {
    expect(chipText(item([]), undefined, now)).toBeNull();
    const git = {
      ...item([{ kind: "non-registry", level: "caution", text: "From git", detail: "github:u/r" }]),
      lookup: null,
    };
    expect(chipText(git, undefined, now)).toBe("From git");
  });
});

describe("formatCompactCount", () => {
  it("formats counts with K, M, B according to spec", () => {
    expect(formatCompactCount(7115069790)).toBe("7.1B");
    expect(formatCompactCount(65821972)).toBe("65.8M");
    expect(formatCompactCount(812)).toBe("812");
  });
});

describe("eolStatusText", () => {
  it("formats EOL status for all three cases", () => {
    expect(eolStatusText({ isEol: false, eolDate: "2029-05-31" })).toBe(
      "supported until 2029-05-31",
    );
    expect(eolStatusText({ isEol: true, eolDate: "2025-04-30" })).toBe(
      "end-of-life since 2025-04-30",
    );
    expect(eolStatusText({ isEol: true, eolDate: null })).toBe("end-of-life date unknown");
  });
});
