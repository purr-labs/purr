import { afterEach, describe, expect, it, vi } from "vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen } from "@testing-library/react";
import type { ReactNode } from "react";
import type { DependencyChangeItem, DependencyInsightPayload } from "@purr/api-types";
import { dependencyInsightKey } from "../queries.ts";
import { fixtureRef, resetUi } from "../test/fixtures.tsx";
import { DependencyChip } from "./DependencyChip.tsx";

const lookup = { ecosystem: "npm", name: "left-pad", version: "1.3.0", range: "^1.3.0" };
const item: DependencyChangeItem = {
  id: "i1",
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
  lookup,
  previousLookup: null,
  signals: [],
};
const insight: DependencyInsightPayload = {
  ecosystem: "npm",
  name: "left-pad",
  version: "1.3.0",
  versionSource: "given",
  publishedAt: "2018-04-09T00:00:00Z",
  latestVersion: "1.3.0",
  latestPublishedAt: "2018-04-09T00:00:00Z",
  deprecated: "use String.prototype.padStart()",
  license: "WTFPL",
  details: {
    kind: "npm",
    weeklyDownloads: null,
    firstPublishedAt: "2014-03-14T00:00:00Z",
    installScripts: [],
    rangeMinVersion: null,
    rangeMinPublishedAt: null,
  },
  links: [
    { label: "npm", url: "https://www.npmjs.com/package/left-pad" },
    { label: "deps.dev", url: "https://deps.dev/npm/left-pad/1.3.0" },
    { label: "Repository", url: "https://github.com/left-pad/left-pad" },
  ],
  repo: {
    url: "https://github.com/left-pad/left-pad",
    trust: "claimed",
    stars: 1200,
    forks: 100,
    openIssues: 3,
    scorecard: null,
  },
  advisories: [],
  fixedByChange: [],
  endOfLife: [],
  signals: [
    {
      kind: "deprecated",
      level: "caution",
      text: "Deprecated",
      detail: "use String.prototype.padStart()",
    },
  ],
  unavailable: ["npm downloads"],
  notFound: false,
  versionNotFound: false,
  noMatchingVersion: false,
};
const clients: QueryClient[] = [];
const renderChip = (seed: DependencyInsightPayload | null) => {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity, gcTime: Infinity } },
  });
  clients.push(client);
  if (seed)
    client.setQueryData(dependencyInsightKey(fixtureRef, lookup, item.previousLookup), seed);
  else
    client.setQueryDefaults(dependencyInsightKey(fixtureRef, lookup, item.previousLookup), {
      queryFn: () => new Promise<never>(() => {}),
    });
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  );
  return render(<DependencyChip item={item} />, { wrapper });
};

describe("DependencyChip", () => {
  afterEach(() => {
    vi.useRealTimers();
    for (const client of clients.splice(0)) client.clear();
  });
  it("shows the chosen signal and opens the card on focus with facts, the trust label and the gap", () => {
    resetUi({ pr: fixtureRef, showDependencyInsights: true });
    renderChip(insight);
    const chip = screen.getByRole("button", { name: /Deprecated/ });
    act(() => chip.focus());
    expect(screen.getByText(/from package-lock\.json/)).toBeTruthy();
    expect(screen.getByText("WTFPL")).toBeTruthy();
    expect(screen.getByText(/unverified claim/)).toBeTruthy();
    expect(screen.getByText(/npm downloads unavailable/i)).toBeTruthy();
    expect(screen.getByRole("button", { name: "Retry" })).toBeTruthy();
    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.queryByText("WTFPL")).toBeNull();
  });
  it("renders nothing while the insight is pending", () => {
    resetUi({ pr: fixtureRef, showDependencyInsights: true });
    renderChip(null);
    expect(screen.queryByRole("button")).toBeNull();
  });
  it("renders when no matching version without requesting card facts", () => {
    resetUi({ pr: fixtureRef, showDependencyInsights: true });
    const noMatchInsight: DependencyInsightPayload = {
      ...insight,
      signals: [
        {
          kind: "not-found",
          level: "caution",
          text: "No matching version",
          detail: `No published version matches ${item.lookup?.range ?? item.spec}`,
        },
      ],
      noMatchingVersion: true,
    };
    renderChip(noMatchInsight);
    const chip = screen.getByRole("button", { name: /No matching version/ });
    expect(chip).toBeTruthy();
    expect(chip.getAttribute("data-level")).toBe("caution");
    act(() => chip.focus());
    const cardLine = document.querySelector("[data-no-matching-version]");
    expect(cardLine).not.toBeNull();
    expect(cardLine!.textContent).toContain("No published version matches");
  });
  it("labels a recorded sample and links nowhere: its package and advisory have no public page", () => {
    resetUi({ pr: fixtureRef, showDependencyInsights: true });
    const advisory = {
      id: "PURR-DEMO-2026-0001",
      aliases: [],
      severity: "MODERATE" as const,
      cvssScore: 4.8,
      summary: "Fictional advisory recorded for the Purr demo",
      url: null,
    };
    renderChip({
      ...insight,
      sample: true,
      links: [],
      repo: null,
      advisories: [{ ...advisory, fixedIn: "1.0.1", malicious: false, introduced: false }],
      fixedByChange: [advisory],
    });
    act(() => screen.getByRole("button", { name: /Deprecated/ }).focus());

    const card = document.querySelector("[data-dep-footer]")?.parentElement;
    expect(card).toBeTruthy();
    expect(card!.querySelector("[data-dep-sample]")?.textContent).toBe("Sample");
    expect(card!.querySelectorAll("a")).toHaveLength(0);
    expect(screen.getAllByText("PURR-DEMO-2026-0001")).toHaveLength(2);
    expect(card!.querySelector("[data-dep-footer]")?.textContent).toBe(
      "Recorded for the demo: a fictional package and advisory, with no public page",
    );
  });

  it("names no sample and links each advisory to the page the server gave", () => {
    resetUi({ pr: fixtureRef, showDependencyInsights: true });
    renderChip({
      ...insight,
      fixedByChange: [
        {
          id: "GHSA-x",
          aliases: [],
          severity: "LOW",
          cvssScore: null,
          summary: "s",
          url: "https://osv.dev/vulnerability/GHSA-x",
        },
      ],
    });
    act(() => screen.getByRole("button", { name: /Deprecated/ }).focus());
    expect(document.querySelector("[data-dep-sample]")).toBeNull();
    expect(screen.getByRole("link", { name: "GHSA-x" }).getAttribute("href")).toBe(
      "https://osv.dev/vulnerability/GHSA-x",
    );
  });

  it("renders a good chip with fixes-vulnerabilities signal and Fixed by this change section with both ids", () => {
    resetUi({ pr: fixtureRef, showDependencyInsights: true });
    const fixedInsight: DependencyInsightPayload = {
      ...insight,
      signals: [
        {
          kind: "fixes-vulnerabilities",
          level: "good",
          text: "Fixes 2 vulnerabilities",
          detail: null,
        },
      ],
      fixedByChange: [
        {
          id: "GHSA-35jh-r3h4-6jhm",
          aliases: ["CVE-2021-23337"],
          severity: "HIGH",
          cvssScore: 7.5,
          summary: "Command Injection in lodash",
          url: "https://osv.dev/vulnerability/GHSA-35jh-r3h4-6jhm",
        },
        {
          id: "GHSA-29mw-wpgm-hmr9",
          aliases: ["CVE-2020-28500"],
          severity: "MODERATE",
          cvssScore: 5.3,
          summary: "ReDoS in lodash",
          url: "https://osv.dev/vulnerability/GHSA-29mw-wpgm-hmr9",
        },
      ],
    };
    renderChip(fixedInsight);
    const chip = screen.getByRole("button", { name: /Fixes 2 vulnerabilities/ });
    expect(chip).toBeTruthy();
    expect(chip.getAttribute("data-level")).toBe("good");
    act(() => chip.focus());
    expect(screen.getByText("Fixed by this change")).toBeTruthy();
    expect(screen.getByText("GHSA-35jh-r3h4-6jhm")).toBeTruthy();
    expect(screen.getByText("GHSA-29mw-wpgm-hmr9")).toBeTruthy();
  });

  it("renders advisories sorted by severity then score, with first CVE alias as title and severity badges", () => {
    resetUi({ pr: fixtureRef, showDependencyInsights: true });
    const advisoryInsight: DependencyInsightPayload = {
      ...insight,
      // The server names the advisory database's listing among the links once there are advisories.
      links: [
        ...insight.links,
        { label: "OSV", url: "https://osv.dev/list?ecosystem=npm&q=left-pad" },
      ],
      advisories: [
        {
          id: "GHSA-a",
          aliases: ["CVE-1"],
          severity: "MODERATE",
          cvssScore: 5.3,
          summary: "Moderate vuln",
          fixedIn: null,
          url: "https://osv.dev/vulnerability/GHSA-a",
          malicious: false,
          introduced: false,
        },
        {
          id: "GHSA-b",
          aliases: ["CVE-2"],
          severity: "HIGH",
          cvssScore: 8.1,
          summary: "High vuln",
          fixedIn: null,
          url: "https://osv.dev/vulnerability/GHSA-b",
          malicious: false,
          introduced: false,
        },
        {
          id: "GHSA-c",
          aliases: [],
          severity: null,
          cvssScore: null,
          summary: "Unrated vuln",
          fixedIn: null,
          url: "https://osv.dev/vulnerability/GHSA-c",
          malicious: false,
          introduced: false,
        },
      ],
    };
    renderChip(advisoryInsight);
    const chip = screen.getByRole("button", { name: /Deprecated/ });
    act(() => chip.focus());

    const titles = Array.from(document.querySelectorAll("[data-advisory-header] a")).map(
      (el) => el.textContent,
    );
    expect(titles).toEqual(["CVE-2", "CVE-1", "GHSA-c"]);

    expect(screen.getByText("HIGH 8.1")).toBeTruthy();
    expect(screen.getByText("MODERATE 5.3")).toBeTruthy();
    expect(screen.getByText("Not rated")).toBeTruthy();

    const footerOsvLinks = Array.from(document.querySelectorAll("[data-dep-footer] a")).filter(
      (el) => el.textContent === "OSV",
    );
    expect(footerOsvLinks).toHaveLength(1);
    expect(footerOsvLinks[0]?.getAttribute("href")).toBe(
      "https://osv.dev/list?ecosystem=npm&q=left-pad",
    );
    expect(screen.queryByText(/OSV \(/)).toBeNull();
  });

  it("renders 'Upgrading to X or later fixes all of these' when the server names a version, else omits it", () => {
    resetUi({ pr: fixtureRef, showDependencyInsights: true });
    const fixedInInsight: DependencyInsightPayload = {
      ...insight,
      advisories: [
        {
          id: "GHSA-1",
          aliases: ["CVE-1"],
          severity: "HIGH",
          cvssScore: 8.0,
          summary: "Vuln 1",
          fixedIn: "4.17.21",
          url: "https://osv.dev/vulnerability/GHSA-1",
          malicious: false,
          introduced: false,
        },
        {
          id: "GHSA-2",
          aliases: ["CVE-2"],
          severity: "HIGH",
          cvssScore: 8.0,
          summary: "Vuln 2",
          fixedIn: "4.17.23",
          url: "https://osv.dev/vulnerability/GHSA-2",
          malicious: false,
          introduced: false,
        },
      ],
      upgradeTo: "4.17.23",
    };
    const { unmount } = renderChip(fixedInInsight);
    const chip1 = screen.getByRole("button", { name: /Deprecated/ });
    act(() => chip1.focus());
    expect(screen.getByText("Upgrading to 4.17.23 or later fixes all of these")).toBeTruthy();

    unmount();

    const partialFixInsight: DependencyInsightPayload = {
      ...insight,
      advisories: [
        {
          ...fixedInInsight.advisories[0]!,
        },
        {
          ...fixedInInsight.advisories[1]!,
          fixedIn: null,
        },
      ],
      upgradeTo: null,
    };
    renderChip(partialFixInsight);
    const chip2 = screen.getByRole("button", { name: /Deprecated/ });
    act(() => chip2.focus());
    expect(screen.queryByText(/Upgrading to .* fixes all of these/)).toBeNull();
  });

  it("accessible name includes package name prefix", () => {
    resetUi({ pr: fixtureRef, showDependencyInsights: true });
    const lodashItem: DependencyChangeItem = {
      ...item,
      name: "lodash",
      declaredAs: "lodash",
      displayName: "lodash",
      lookup: { ecosystem: "npm", name: "lodash", version: "4.17.20", range: "^4.17.20" },
    };
    const lodashInsight: DependencyInsightPayload = {
      ...insight,
      name: "lodash",
      signals: [
        {
          kind: "vulnerable",
          level: "alert",
          text: "3 vulnerabilities · 1 high",
          detail: null,
        },
      ],
    };
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: Infinity, gcTime: Infinity } },
    });
    clients.push(client);
    client.setQueryData(
      dependencyInsightKey(fixtureRef, lodashItem.lookup!, lodashItem.previousLookup),
      lodashInsight,
    );
    const wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={client}>{children}</QueryClientProvider>
    );
    render(<DependencyChip item={lodashItem} />, { wrapper });

    expect(screen.getByRole("button", { name: "lodash: 3 vulnerabilities · 1 high" })).toBeTruthy();
  });

  it("renders docker card facts: header node, single Last rebuilt row, digest 0a7108bf6c7b, and three EOL status strings", () => {
    resetUi({ pr: fixtureRef, showDependencyInsights: true });
    const fullDigest = "sha256:0a7108bf6c7b1234567890abcdef12345678";
    const dockerItem: DependencyChangeItem = {
      id: "dock-node",
      path: "Dockerfile",
      line: 1,
      ecosystem: "docker",
      name: "docker.io/library/node",
      declaredAs: "node",
      displayName: "node",
      section: "stage:0",
      change: "added",
      origin: "manifest",
      spec: "node:22-alpine",
      previousSpec: null,
      version: "22-alpine",
      previousVersion: null,
      versionSource: "tag",
      lockfile: null,
      lookup: {
        ecosystem: "docker",
        name: "docker.io/library/node",
        version: "22-alpine",
        range: "22-alpine",
      },
      previousLookup: null,
      signals: [],
    };
    const dockerCardInsight: DependencyInsightPayload = {
      ...insight,
      signals: [],
      ecosystem: "docker",
      name: "docker.io/library/node",
      version: "22-alpine",
      publishedAt: new Date(Date.now() - 3 * 24 * 60 * 60 * 1000).toISOString(),
      endOfLife: [
        {
          product: "nodejs",
          label: "Node.js",
          cycle: "22",
          eolDate: "2027-04-30",
          isEol: false,
          introduced: false,
        },
        {
          product: "nodejs",
          label: "Node.js",
          cycle: "18",
          eolDate: "2025-04-30",
          isEol: true,
          introduced: true,
        },
        {
          product: "golang",
          label: "Go",
          cycle: "1.20",
          eolDate: null,
          isEol: true,
          introduced: false,
        },
      ],
      details: {
        kind: "docker",
        registry: "docker.io",
        official: true,
        pulls: 7115069790,
        stars: 65821972,
        digest: fullDigest,
        pinnedDigest: null,
        pinCurrent: null,
        visible: true,
      },
    };

    const client = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: Infinity, gcTime: Infinity } },
    });
    clients.push(client);
    client.setQueryData(
      dependencyInsightKey(fixtureRef, dockerItem.lookup!, dockerItem.previousLookup),
      dockerCardInsight,
    );
    const wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={client}>{children}</QueryClientProvider>
    );
    render(<DependencyChip item={dockerItem} />, { wrapper });

    // Accessible name uses item.displayName: "node: rebuilt 3d ago · not scanned"
    const chip = screen.getByRole("button", { name: "node: rebuilt 3d ago · not scanned" });
    expect(chip).toBeTruthy();
    expect(chip.getAttribute("data-level")).toBe("fact");

    act(() => chip.focus());

    // Card header shows item.declaredAs ("node"), normalised name as "Image"
    expect(screen.getByText("node")).toBeTruthy();
    expect(screen.getByText("docker.io/library/node")).toBeTruthy();

    // Exactly one publish row ("Last rebuilt") and no "Version published"
    expect(screen.getAllByText("Last rebuilt")).toHaveLength(1);
    expect(screen.queryByText("Version published")).toBeNull();

    // Digest shown as first 12 hex after sha256: with full value in title
    const digestSpan = screen.getByTitle(fullDigest);
    expect(digestSpan.textContent).toBe("0a7108bf6c7b");
    expect(screen.getByRole("button", { name: "Copy digest" })).toBeTruthy();

    // Formatted counts (7.1B, 65.8M)
    expect(screen.getByText("7.1B")).toBeTruthy();
    expect(screen.getByText("65.8M")).toBeTruthy();

    // EOL rows status strings for all three cases
    expect(screen.getByText("supported until 2027-04-30")).toBeTruthy();
    expect(screen.getByText("end-of-life since 2025-04-30")).toBeTruthy();
    expect(screen.getByText("end-of-life date unknown")).toBeTruthy();
  });

  it("shows locked version + age on Version published when older than Latest, omits duplicate when equal to Latest, and shows Range minimum when range resolves newer", () => {
    resetUi({ pr: fixtureRef, showDependencyInsights: true });
    const nowMs = Date.now();
    const threeMonthsAgo = new Date(nowMs - 90 * 24 * 60 * 60 * 1000).toISOString();
    const fifteenHoursAgo = new Date(nowMs - 15 * 60 * 60 * 1000).toISOString();

    // 1. Locked at 26.0.1 while 26.0.2 is Latest: both versions and their ages are shown distinctly
    const lockedItem: DependencyChangeItem = {
      ...item,
      name: "@tsconfig/node26",
      declaredAs: "@tsconfig/node26",
      displayName: "@tsconfig/node26",
      spec: "^26.0.1",
      version: "26.0.1",
      versionSource: "lockfile",
      lockfile: "pnpm-lock.yaml",
      lookup: { ecosystem: "npm", name: "@tsconfig/node26", version: "26.0.1", range: "^26.0.1" },
    };
    const lockedInsight: DependencyInsightPayload = {
      ...insight,
      signals: [],
      deprecated: null,
      unavailable: [],
      name: "@tsconfig/node26",
      version: "26.0.1",
      versionSource: "given",
      publishedAt: threeMonthsAgo,
      latestVersion: "26.0.2",
      latestPublishedAt: fifteenHoursAgo,
    };

    const client1 = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: Infinity, gcTime: Infinity } },
    });
    clients.push(client1);
    client1.setQueryData(dependencyInsightKey(fixtureRef, lockedItem.lookup!, null), lockedInsight);
    const { unmount: unmount1 } = render(
      <QueryClientProvider client={client1}>
        <DependencyChip item={lockedItem} />
      </QueryClientProvider>,
    );
    act(() => screen.getByRole("button").focus());
    expect(screen.getByText("Version published")).toBeTruthy();
    const verPubDd = screen.getByText("26.0.1 (3mo ago)");
    expect(verPubDd.getAttribute("title")).toBeTruthy();
    expect(screen.getByText("Latest")).toBeTruthy();
    expect(screen.getByText("26.0.2 (15h ago)").getAttribute("title")).toBeTruthy();
    unmount1();

    // 2. Range ^26.0.1 with no lockfile resolving to 26.0.2 (Latest): no duplicate Version published, shows Range minimum 26.0.1
    const rangeItem: DependencyChangeItem = {
      ...lockedItem,
      version: null,
      versionSource: "range",
      lockfile: null,
      lookup: { ecosystem: "npm", name: "@tsconfig/node26", version: null, range: "^26.0.1" },
    };
    const rangeInsight: DependencyInsightPayload = {
      ...lockedInsight,
      version: "26.0.2",
      versionSource: "range",
      publishedAt: fifteenHoursAgo,
      details: {
        kind: "npm",
        weeklyDownloads: 200400,
        firstPublishedAt: "2026-05-29T07:48:51Z",
        installScripts: [],
        rangeMinVersion: "26.0.1",
        rangeMinPublishedAt: threeMonthsAgo,
      },
    };
    const client2 = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: Infinity, gcTime: Infinity } },
    });
    clients.push(client2);
    client2.setQueryData(dependencyInsightKey(fixtureRef, rangeItem.lookup!, null), rangeInsight);
    const { unmount: unmount2 } = render(
      <QueryClientProvider client={client2}>
        <DependencyChip item={rangeItem} />
      </QueryClientProvider>,
    );
    act(() => screen.getByRole("button").focus());
    expect(screen.queryByText("Version published")).toBeNull();
    expect(screen.getByText("Range minimum")).toBeTruthy();
    expect(screen.getByText("26.0.1 (3mo ago)").getAttribute("title")).toBeTruthy();
    expect(screen.getByText("Latest")).toBeTruthy();
    expect(screen.getByText("26.0.2 (15h ago)")).toBeTruthy();
    unmount2();

    // 3. Range ^25.0.1 resolving to 25.4.0 while Latest is 26.0.2: shows Version published, Range minimum, and Latest
    const olderMajorRangeItem: DependencyChangeItem = {
      ...rangeItem,
      spec: "^25.0.1",
      lookup: { ecosystem: "npm", name: "@tsconfig/node26", version: null, range: "^25.0.1" },
    };
    const eightMonthsAgo = new Date(nowMs - 240 * 24 * 60 * 60 * 1000).toISOString();
    const olderMajorInsight: DependencyInsightPayload = {
      ...rangeInsight,
      version: "25.4.0",
      publishedAt: threeMonthsAgo,
      details: {
        kind: "npm",
        weeklyDownloads: 200400,
        firstPublishedAt: "2025-01-01T00:00:00Z",
        installScripts: [],
        rangeMinVersion: "25.0.1",
        rangeMinPublishedAt: eightMonthsAgo,
      },
    };
    const client3 = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: Infinity, gcTime: Infinity } },
    });
    clients.push(client3);
    client3.setQueryData(
      dependencyInsightKey(fixtureRef, olderMajorRangeItem.lookup!, null),
      olderMajorInsight,
    );
    render(
      <QueryClientProvider client={client3}>
        <DependencyChip item={olderMajorRangeItem} />
      </QueryClientProvider>,
    );
    act(() => screen.getByRole("button").focus());
    expect(screen.getByText("Version published")).toBeTruthy();
    expect(screen.getByText("25.4.0 (3mo ago)")).toBeTruthy();
    expect(screen.getByText("Range minimum")).toBeTruthy();
    expect(screen.getByText("25.0.1 (8mo ago)")).toBeTruthy();
    expect(screen.getByText("Latest")).toBeTruthy();
    expect(screen.getByText("26.0.2 (15h ago)")).toBeTruthy();
  });

  it("keeps the dependency popper inside the viewport when the chip is near the right and bottom edges", () => {
    resetUi({ pr: fixtureRef, showDependencyInsights: true });
    Object.defineProperty(window, "innerWidth", { configurable: true, value: 1200 });
    Object.defineProperty(window, "innerHeight", { configurable: true, value: 700 });

    const rectSpy = vi
      .spyOn(HTMLElement.prototype, "getBoundingClientRect")
      .mockImplementation(function (this: HTMLElement) {
        if (this.getAttribute("data-surface") === "hovercard") {
          return {
            top: 0,
            left: 0,
            right: 380,
            bottom: 300,
            width: 380,
            height: 300,
            x: 0,
            y: 0,
            toJSON: () => ({}),
          };
        }
        return {
          top: 620,
          left: 1000,
          right: 1180,
          bottom: 640,
          width: 180,
          height: 20,
          x: 1000,
          y: 620,
          toJSON: () => ({}),
        };
      });

    renderChip(insight);
    const chip = screen.getByRole("button", { name: /Deprecated/ });
    act(() => chip.focus());

    const popper = screen.getByRole("tooltip");
    // Clamped horizontally: 1200 - 380 - 8 = 812; flipped above trigger: 620 - 300 - 4 = 316
    expect(popper.style.left).toBe("812px");
    expect(popper.style.top).toBe("316px");

    rectSpy.mockRestore();
  });
});
