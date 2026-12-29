// The dashboard's Select mode in a real browser (headless Chrome over CDP), from the markup
// PrBrowser renders: starting to select moves no row, title or column; "select all" stands over
// the rows' own checkboxes; and every action takes its own clicks where it runs on over the later
// columns' header cells.

import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
import type { BrowsePrRow } from "@purr/api-types";
import { ChromeClient } from "../../../.smoke/cdp.mjs";
import { launchKey, recentPrsKey } from "../queries.ts";

import { makeAuth, resetUi } from "../test/fixtures.tsx";
import { generatePandaCss } from "../test/pandaCss.ts";
import { useUi } from "../store.ts";
import { PrBrowser } from "./PrBrowser.tsx";
import { OpenTabRevisionsProvider } from "./PrRevisionProvider.tsx";
import { seedAuth, launchAnswer } from "../test/hosts.ts";
import { listsFetch, heldRecents, type FoundRows } from "../test/lists.ts";

const stylesDir = join(dirname(__filename), "..", "styles");
const sheet = (name: string, layer: string): string =>
  `@layer ${layer} { ${readFileSync(join(stylesDir, name), "utf8")} }`;

let css = "";
let chrome: ChromeClient;
let sessionId: string;
let frameId: string;
let profileDir: string;

beforeAll(async () => {
  // As web/src/styles/panda.css layers them.
  css = [
    "@layer reset, base, tokens, recipes, utilities;",
    sheet("reset.css", "reset"),
    sheet("tokens.css", "tokens"),
    sheet("families.css", "tokens"),
    (await generatePandaCss()).css,
  ].join("\n");
  const scratchRoot = process.env.PURR_TEST_SCRATCH ?? tmpdir();
  mkdirSync(scratchRoot, { recursive: true });
  profileDir = mkdtempSync(join(scratchRoot, "purr-select-mode-"));
  chrome = await ChromeClient.launch(profileDir, { extraArgs: ["--remote-allow-origins=*"] });
  ({ sessionId } = await chrome.createTarget());
  await chrome.send("Page.enable", {}, sessionId);
  await chrome.send("Runtime.enable", {}, sessionId);
  const { frameTree } = await chrome.send<{ frameTree: { frame: { id: string } } }>(
    "Page.getFrameTree",
    {},
    sessionId,
  );
  frameId = frameTree.frame.id;
}, 60_000);

afterAll(async () => {
  await chrome?.close();
  if (profileDir) rmSync(profileDir, { recursive: true, force: true });
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

interface Geometry {
  head: number[];
  firstRow: number[];
  title: number;
  columns: number[][];
  boxes: number[][];
  /** Buttons of the bar that something else covers. */
  covered: string[];
  buttons: number;
  /** How far the table stays scrolled sideways when asked for 120px. */
  scrolled: number;
}

const isTableBox = (el: Element): boolean => el.querySelector(":scope > table") !== null;

const measure = async (width: number): Promise<Geometry> => {
  const html = `<!doctype html><html data-theme="light"><head><meta charset="utf-8" /><style>${css}</style>
<style>body { margin: 0; width: ${width}px; }</style></head><body>${document.querySelector("[data-pr-browser] table")!.parentElement!.outerHTML}</body></html>`;
  await chrome.send("Page.setDocumentContent", { frameId, html }, sessionId);
  const { result, exceptionDetails } = await chrome.send<{
    result: { value: Geometry };
    exceptionDetails?: { exception?: { description?: string } };
  }>(
    "Runtime.evaluate",
    {
      returnByValue: true,
      expression: `(() => {
        const box = (el) => { const r = el.getBoundingClientRect(); return [r.left, r.top, r.width, r.height]; };
        const row = document.querySelector("tr[data-browse-row]");
        const text = document.createRange();
        text.selectNodeContents([...row.querySelectorAll("*")].find((el) => el.childElementCount === 0 && el.textContent === "PR One"));
        const buttons = [...document.querySelectorAll("thead button")];
        const geometry = {
          head: box(document.querySelector("thead tr")),
          firstRow: box(row),
          title: text.getBoundingClientRect().left,
          columns: [...document.querySelectorAll("thead th")].map(box),
          boxes: [...document.querySelectorAll("input[type=checkbox]")].map(box),
          covered: buttons.filter((b) => {
            const r = b.getBoundingClientRect();
            return [r.left + 2, r.right - 2].some((x) => document.elementFromPoint(x, r.top + r.height / 2)?.closest("button") !== b);
          }).map((b) => b.textContent),
          buttons: buttons.length,
        };
        const scroller = document.querySelector("table").parentElement;
        scroller.scrollLeft = 120;
        return { ...geometry, scrolled: scroller.scrollLeft };
      })()`,
    },
    sessionId,
  );
  if (exceptionDetails) throw new Error(exceptionDetails.exception?.description ?? "evaluate");
  return result.value;
};

const row = (number: number, title: string): BrowsePrRow => ({
  locator: `L${number}`,
  repoPath: "octo/purr",
  repoName: "purr",
  repoOwner: "octo",
  number,
  needsAccount: true,
  subjectsKey: "github",
  webLinks: true,
  source: "scope",
  title,
  createdAt: "2026-08-01T00:00:00Z",
  updatedAt: `2026-08-${30 - number}T00:00:00Z`,
  isDraft: false,
  headRefName: "fix",
  reviewDecision: null,
  checks: null,
  mergeable: "UNKNOWN",
  state: "OPEN",
  closedAt: null,
  mergedAt: null,
  baseRefName: "main",
  commentsCount: 0,
  labels: [],
  reviewRequests: [],
  latestReviews: [],
  lastCommitAt: null,
});

const renderBrowser = async (as?: string[]): Promise<void> => {
  resetUi({ pr: null, tabs: [] });
  useUi.setState({
    tabGroups: [{ id: "g", name: "Triage", color: "blue", collapsed: false, keys: ["L9"] }],
  });
  const payload: FoundRows = {
    rows: [row(1, "PR One"), row(2, "PR Two")].map((pr) => ({ ...pr, ...(as ? { as } : {}) })),
    total: 2,
    remote: { status: "ok" },
    ...(as ? { sources: as.map((identityKey) => ({ identityKey, status: "ok" })) } : {}),
  };
  vi.stubGlobal(
    "fetch",
    vi.fn(
      listsFetch((path: string) =>
        Promise.resolve(
          new Response(path.includes("/api/lists/browse") ? JSON.stringify(payload) : "{}", {
            headers: { "Content-Type": "application/json" },
          }),
        ),
      ),
    ),
  );
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity } },
  });
  if (as) {
    const identities = as.map((identityKey) => ({
      identityKey,
      login: identityKey.slice(2),
      source: "token" as const,
      status: "available" as const,
      confirmed: true,
    }));
    seedAuth(makeAuth({ identities }));
  }
  client.setQueryData(launchKey, launchAnswer());
  client.setQueryData(recentPrsKey(), heldRecents());
  render(
    <QueryClientProvider client={client}>
      <OpenTabRevisionsProvider>
        <PrBrowser />
      </OpenTabRevisionsProvider>
    </QueryClientProvider>,
  );
  await waitFor(() => expect(screen.getByText("PR One")).toBeDefined());
  expect(screen.queryByRole("columnheader", { name: "As" }) !== null).toBe(as !== undefined);
};

it("starting to select moves nothing, and the actions over the header take their own clicks", async () => {
  await renderBrowser();
  // The table's narrowest, and a wide window.
  const widths = [980, 1328];
  const before: Geometry[] = [];
  for (const width of widths) before.push(await measure(width));
  fireEvent.click(screen.getByRole("button", { name: "Select" }));
  fireEvent.click(screen.getByText("PR One"));
  expect(screen.getByRole("button", { name: "Add to group" })).toBeDefined();
  for (const [i, width] of widths.entries()) {
    const was = before[i]!;
    const now = await measure(width);
    expect(now.head).toEqual(was.head);
    expect(now.firstRow).toEqual(was.firstRow);
    expect(now.title).toBe(was.title);
    expect(now.columns).toEqual(was.columns);
    expect(now.boxes).toHaveLength(3);
    const [all, ...rows] = now.boxes;
    for (const box of rows) expect([box[0], box[2]]).toEqual([all![0], all![2]]);
    expect(now.buttons).toBe(4);
    expect(now.covered).toEqual([]);
  }
}, 60_000);

it("keeps the sideways scroll of a table wider than its room, here with two identities", async () => {
  // jsdom lays nothing out: the widths Chrome gives this table in a 1100px window.
  const width = (of: number) =>
    function (this: Element): number {
      return isTableBox(this) ? of : 0;
    };
  vi.spyOn(Element.prototype, "scrollWidth", "get").mockImplementation(width(1148));
  vi.spyOn(Element.prototype, "clientWidth", "get").mockImplementation(width(988));
  try {
    await renderBrowser(["u-octo", "u-hubot"]);
    expect((await measure(988)).scrolled).toBe(120);
    fireEvent.click(screen.getByRole("button", { name: "Select" }));
    expect((await measure(988)).scrolled).toBe(120);
  } finally {
    vi.restoreAllMocks();
  }
}, 60_000);
