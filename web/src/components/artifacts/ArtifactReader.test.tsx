// The artifact reader: its header and relation, View latest version (B5), the commit chip, the
// bounded Markdown body (S7), and the version-gone path. Through the panel where the panel's pick
// is what is under test.

import { useLayoutEffect } from "react";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { QueryClient } from "@tanstack/react-query";
import {
  ARTIFACT_VERSION_GONE_CODE,
  BINDING_INCARNATION_HEADER,
  SERVED_IDENTITY_HEADER,
  type ArtifactContentPayload,
  type ArtifactSummary,
  type ArtifactsPayload,
} from "@purr/api-types";

import {
  fixtureRef,
  makeArtifact,
  makeArtifactVersion,
  makeArtifactsPayload,
  makeAuth,
  renderWithData,
  resetUi,
  scopeFixturePrTo,
} from "../../test/fixtures.tsx";
import { queryClient } from "../../queryClient.ts";
import { artifactContentKey, artifactsKey, authKey } from "../../queries/keys.ts";
import { useUi } from "../../store.ts";
import { ArtifactReader } from "./ArtifactReader.tsx";
import { ArtifactsPanel } from "./ArtifactsPanel.tsx";

const { selectCommit, copyToClipboard } = vi.hoisted(() => ({
  selectCommit: vi.fn(),
  copyToClipboard: vi.fn((_text: string) => Promise.resolve(true)),
}));

/** Runs once, right after the next `startTransition` call has scheduled its update. */
const afterNextTransition = vi.hoisted(() => ({ run: null as (() => void) | null }));

vi.mock("react", async (importOriginal) => {
  const react = await importOriginal<typeof import("react")>();
  return {
    ...react,
    startTransition: (scope: () => void) => {
      react.startTransition(scope);
      const run = afterNextTransition.run;
      afterNextTransition.run = null;
      run?.();
    },
  };
});

/** Each body the reader's Markdown committed, in commit order (read in its layout phase). */
const committedBodies = vi.hoisted(() => ({ list: [] as string[] }));

vi.mock("./ArtifactMarkdown.tsx", async (importOriginal) => {
  const real = await importOriginal<typeof import("./ArtifactMarkdown.tsx")>();
  const react = await import("react");
  const Recorded = (props: Parameters<typeof real.ArtifactMarkdown>[0]): React.ReactNode => {
    react.useLayoutEffect(() => {
      committedBodies.list.push(props.body);
    }, [props.body]);
    return react.createElement(real.ArtifactMarkdown, props);
  };
  return { ...real, ArtifactMarkdown: Recorded };
});

vi.mock("../../actions.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../actions.ts")>()),
  selectCommit,
}));

vi.mock("../../lib/clipboard.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../lib/clipboard.ts")>()),
  copyToClipboard,
}));

const OLD = "0ef5e5f".padEnd(40, "0");
const NEW = "1234abc".padEnd(40, "0");
const FP_SEL = "SELSELSELSELSELSELSEL1";
const FP_NEW = "NEWNEWNEWNEWNEWNEWNEW1";

const markdownContent = (
  fingerprint: string,
  body: string | null,
  overrides: { version?: number | null; tooLarge?: boolean } = {},
): ArtifactContentPayload => ({
  key: "art1",
  fingerprint,
  version: 3,
  tooLarge: false,
  format: "markdown",
  body,
  ...overrides,
});

/** Selected (at an older commit, three behind) and a newer newest version. */
const twoVersions = (overrides: Partial<ArtifactSummary> = {}): ArtifactSummary =>
  makeArtifact({
    webUrl: "https://github.com/octo/purr/pull/7/artifacts/1",
    selected: makeArtifactVersion({
      fingerprint: FP_SEL,
      title: "Review guide",
      relation: "other-commit",
      revision: OLD,
      commitsBehind: 3,
      updatedAt: "2026-03-04T12:00:00Z",
    }),
    newest: makeArtifactVersion({
      fingerprint: FP_NEW,
      title: "Review guide v2",
      relation: "this-commit",
      revision: NEW,
    }),
    ...overrides,
  });

let client: QueryClient;

const renderReader = (
  summary: ArtifactSummary,
  {
    which = "selected",
    content = [],
    payload = makeArtifactsPayload([summary]),
    onClose = vi.fn(),
    onShow = vi.fn(),
  }: {
    which?: "selected" | "newest";
    content?: ArtifactContentPayload[];
    payload?: ArtifactsPayload;
    onClose?: () => void;
    onShow?: (which: "selected" | "newest") => void;
  } = {},
) =>
  renderWithData(
    <ArtifactReader
      summary={summary}
      which={which}
      payload={payload}
      onClose={onClose}
      onShow={onShow}
    />,
    { client, artifacts: { content } },
  );

const renderPanel = (
  byScope: Record<string, ArtifactsPayload>,
  content: ArtifactContentPayload[],
) => renderWithData(<ArtifactsPanel />, { client, artifacts: { byScope, content } });

/** Answers each request by URL, as the server would. */
const route = (answer: (url: string) => { status: number; body: unknown }): void => {
  vi.stubGlobal(
    "fetch",
    vi.fn((input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      const { status, body } = answer(url);
      const text = JSON.stringify(body);
      const response = new Response(text, {
        status,
        headers: { "content-type": "application/json" },
      });
      response.json = () => Promise.resolve(JSON.parse(text));
      return Promise.resolve(response);
    }),
  );
};

describe("ArtifactReader", () => {
  beforeEach(() => {
    resetUi({ pr: fixtureRef, booted: true, scope: "head" });
    client = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: Infinity, gcTime: Infinity } },
    });
    client.setQueryData(authKey(), makeAuth());
    selectCommit.mockClear();
    afterNextTransition.run = null;
    copyToClipboard.mockClear();
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    queryClient.clear();
  });

  it("header: title, author with bot badge, absolute date, version and relation", async () => {
    const summary = twoVersions();
    const bot = {
      ...summary,
      selected: { ...summary.selected!, createdBy: { login: "guide-bot", isBot: true } },
    };
    renderReader(bot, { content: [markdownContent(FP_SEL, "Hello")] });
    const reader = screen.getByRole("region", { name: "Open artifact" });
    expect(within(reader).getByRole("heading", { name: "Review guide" })).toBeTruthy();
    const byline = within(reader).getByText(/Added by guide-bot/);
    // One run of text: the comma hugs what precedes it.
    expect(byline.textContent).toBe("Added by guide-bot bot, updated Mar 4, 2026");
    expect(within(byline).getByText("bot")).toBeTruthy();
    expect(within(reader).getByText("Generated on 0ef5e5f (3 commits behind)")).toBeTruthy();
    expect(await within(reader).findByText("Version 3")).toBeTruthy();
  });

  it("Version unknown when content.version is null", async () => {
    renderReader(twoVersions(), {
      content: [markdownContent(FP_SEL, "Hello", { version: null })],
    });
    expect(await screen.findByText("Version unknown")).toBeTruthy();
    expect(screen.queryByText(/^Version \d/)).toBeNull();
  });

  it("View latest appears when selected differs from newest and switches the shown version", async () => {
    const onShow = vi.fn();
    const summary = twoVersions();
    const view = renderReader(summary, {
      onShow,
      content: [markdownContent(FP_SEL, "Old body"), markdownContent(FP_NEW, "New body")],
    });
    expect(await screen.findByText("Old body")).toBeTruthy();
    expect(screen.getByText("A newer version exists (for 1234abc)")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "View latest version" }));
    expect(onShow).toHaveBeenCalledWith("newest");

    view.rerender(
      <ArtifactReader
        summary={summary}
        which="newest"
        payload={makeArtifactsPayload([summary])}
        onClose={vi.fn()}
        onShow={onShow}
      />,
    );
    expect(await screen.findByText("New body")).toBeTruthy();
    expect(screen.queryByText("Old body")).toBeNull();
    expect(screen.getByRole("heading", { name: "Review guide v2" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "View latest version" })).toBeNull();
  });

  it("no View latest bar when the selected version is the newest", async () => {
    const same = makeArtifactVersion({ fingerprint: FP_SEL });
    renderReader(makeArtifact({ selected: same, newest: same }), {
      content: [markdownContent(FP_SEL, "Body")],
    });
    expect(await screen.findByText("Body")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "View latest version" })).toBeNull();
  });

  it("a row with no version shows its newest as missing evidence, with no View latest bar", async () => {
    const summary = makeArtifact({
      selected: null,
      newest: makeArtifactVersion({ fingerprint: FP_NEW, relation: "pr-wide", revision: null }),
    });
    renderReader(summary, {
      payload: makeArtifactsPayload([summary], { commit: "c1f7f3f".padEnd(40, "0") }),
      content: [markdownContent(FP_NEW, "Newest body")],
    });
    expect(await screen.findByText("Newest body")).toBeTruthy();
    expect(
      screen.getByText("No version for c1f7f3f · last published with no associated commit"),
    ).toBeTruthy();
    // The reader already shows the newest: nothing newer to view.
    expect(screen.queryByText(/A newer version exists/)).toBeNull();
    expect(screen.queryByRole("button", { name: "View latest version" })).toBeNull();
  });

  it("commit chip selects the commit scope", async () => {
    renderReader(twoVersions(), { content: [markdownContent(FP_SEL, "Body")] });
    fireEvent.click(await screen.findByRole("button", { name: "Review commit 0ef5e5f" }));
    expect(selectCommit).toHaveBeenCalledWith(OLD);
  });

  it("no commit chip for a PR-wide or newer-push version", () => {
    for (const relation of ["pr-wide", "newer-upstream", "unknown-commit"] as const) {
      const version = makeArtifactVersion({
        relation,
        revision: relation === "pr-wide" ? null : OLD,
      });
      const view = renderReader(makeArtifact({ selected: version, newest: version }));
      expect(screen.queryByRole("button", { name: /Review commit/ })).toBeNull();
      view.unmount();
    }
  });

  it("Copy artifact link copies the GitHub URL", async () => {
    renderReader(twoVersions(), { content: [markdownContent(FP_SEL, "Body")] });
    fireEvent.click(screen.getByRole("button", { name: "Copy artifact link" }));
    await waitFor(() =>
      expect(copyToClipboard).toHaveBeenCalledWith(
        "https://github.com/octo/purr/pull/7/artifacts/1",
      ),
    );
    await waitFor(() => expect(useUi.getState().toast?.message).toBe("Artifact link copied"));
  });

  it("Open on GitHub opens the artifact page; both hide without a URL", () => {
    const open = vi.fn();
    vi.stubGlobal("open", open);
    const view = renderReader(twoVersions());
    fireEvent.click(screen.getByRole("button", { name: "Open on GitHub" }));
    expect(open).toHaveBeenCalledWith(
      "https://github.com/octo/purr/pull/7/artifacts/1",
      "_blank",
      "noopener,noreferrer",
    );
    view.unmount();
    renderReader(twoVersions({ webUrl: null }));
    expect(screen.queryByRole("button", { name: "Open on GitHub" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Copy artifact link" })).toBeNull();
  });

  it("Copy contents copies the whole body even while the view shows only its prefix", async () => {
    const body = Array.from({ length: 3000 }, (_, i) => `Log line ${i} of the build.\n`).join("\n");
    expect(body.length).toBeGreaterThan(64 * 1024);
    const summary = twoVersions();
    renderReader(
      { ...summary, selected: { ...summary.selected!, size: body.length } },
      { content: [markdownContent(FP_SEL, body)] },
    );
    expect(await screen.findByText("Log line 0 of the build.")).toBeTruthy();
    expect(screen.queryByText("Log line 2999 of the build.")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Copy contents" }));
    await waitFor(() => expect(copyToClipboard).toHaveBeenCalledWith(body));
    await waitFor(() => expect(useUi.getState().toast?.message).toBe("Artifact contents copied"));
  });

  it("Copy contents says so when the clipboard refuses", async () => {
    copyToClipboard.mockResolvedValueOnce(false);
    renderReader(twoVersions(), { content: [markdownContent(FP_SEL, "Body")] });
    await screen.findByText("Body");
    fireEvent.click(screen.getByRole("button", { name: "Copy contents" }));
    await waitFor(() => expect(useUi.getState().toast?.message).toBe("Could not copy contents"));
  });

  it("Copy contents copies the shown version: the commit's, not the newest", async () => {
    renderReader(twoVersions(), {
      content: [markdownContent(FP_SEL, "Old body"), markdownContent(FP_NEW, "New body")],
    });
    expect(await screen.findByText("Old body")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Copy contents" }));
    await waitFor(() => expect(copyToClipboard).toHaveBeenCalledWith("Old body"));
  });

  it("Copy contents copies an HTML version's source", async () => {
    const same = makeArtifactVersion({ fingerprint: FP_SEL, title: "Visual diff" });
    const source = "<!doctype html><p>x</p>";
    renderReader(makeArtifact({ format: "html", selected: same, newest: same }), {
      content: [
        {
          key: "art1",
          fingerprint: FP_SEL,
          version: 1,
          tooLarge: false,
          format: "html",
          source,
          previewToken: "tok-1",
        },
      ],
    });
    const copy = await screen.findByRole("button", { name: "Copy contents" });
    await waitFor(() => expect(copy.hasAttribute("disabled")).toBe(false));
    fireEvent.click(copy);
    await waitFor(() => expect(copyToClipboard).toHaveBeenCalledWith(source));
  });

  it("Copy contents is there without a GitHub URL; disabled until the content loads", async () => {
    const view = renderReader(twoVersions({ webUrl: null }));
    const pending = screen.getByRole("button", { name: "Copy contents" });
    expect(pending.hasAttribute("disabled")).toBe(true);
    expect(pending.getAttribute("data-size")).toBe("sm");
    view.unmount();
    renderReader(twoVersions({ webUrl: null }), { content: [markdownContent(FP_SEL, "Body")] });
    await screen.findByText("Body");
    const copy = screen.getByRole("button", { name: "Copy contents" });
    expect(copy.hasAttribute("disabled")).toBe(false);
    fireEvent.click(copy);
    await waitFor(() => expect(copyToClipboard).toHaveBeenCalledWith("Body"));
  });

  it("no Copy contents when the version has no text to copy", async () => {
    const view = renderReader(twoVersions(), {
      content: [markdownContent(FP_SEL, null, { tooLarge: true })],
    });
    expect(await screen.findByText(/Too large to show here/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Copy contents" })).toBeNull();
    view.unmount();
    renderReader(twoVersions({ format: "unsupported" }), {
      content: [
        { key: "art1", fingerprint: FP_SEL, version: 1, tooLarge: false, format: "unsupported" },
      ],
    });
    expect(await screen.findByText(/This kind of artifact can't be shown here/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Copy contents" })).toBeNull();
  });

  it("no Copy contents for an empty body: there is nothing to copy", async () => {
    for (const body of ["", "  \n\t\n "]) {
      const view = renderReader(twoVersions(), { content: [markdownContent(FP_SEL, body)] });
      expect(await screen.findByText("This artifact is empty.")).toBeTruthy();
      expect(screen.queryByRole("button", { name: "Copy contents" })).toBeNull();
      expect(screen.getByRole("button", { name: "Copy artifact link" })).toBeTruthy();
      view.unmount();
    }
  });

  // Retry is the action when the content fails to load; there is no text to copy yet.
  it("Copy contents stays disabled beside a load error's Retry", async () => {
    // A 4xx: a 5xx is transient and retried before it shows.
    route(() => ({ status: 404, body: { error: "Not found upstream" } }));
    renderReader(twoVersions());
    expect(
      await screen.findByText(/Couldn't load this artifact — Not found upstream/),
    ).toBeTruthy();
    expect(screen.getByRole("button", { name: "Retry" })).toBeTruthy();
    const copy = screen.getByRole("button", { name: "Copy contents" });
    expect(copy.hasAttribute("disabled")).toBe(true);
    fireEvent.click(copy);
    expect(copyToClipboard).not.toHaveBeenCalled();
  });

  it("Close and Escape call onClose", () => {
    const onClose = vi.fn();
    renderReader(twoVersions(), { onClose });
    fireEvent.click(screen.getByRole("button", { name: "Close artifact" }));
    expect(onClose).toHaveBeenCalledTimes(1);
    fireEvent.keyDown(screen.getByRole("button", { name: "Copy artifact link" }), {
      key: "Escape",
    });
    expect(onClose).toHaveBeenCalledTimes(2);
  });

  it("the title row, with Close, is pinned at the top of the reader on its own opaque surface", () => {
    // jsdom has no layout: the classes say it. The reader is what scrolls (its own overflow), and
    // the title row is its direct child, so the row sticks within the reader, not the panel.
    const check = (reader: HTMLElement, title: string): void => {
      const row = within(reader).getByRole("heading", { name: title }).parentElement!;
      expect(row.parentElement).toBe(reader);
      expect(within(row).getByRole("button", { name: "Close artifact" })).toBeTruthy();
      const reads = reader.className.split(" ");
      expect(reads).toContain("ov-y_auto");
      // Full width: the reader has no side padding (the row and the body carry it), so nothing
      // scrolling under the row shows beside it.
      expect(reads.filter((name) => /^(px|pl|pr|ps|pe|p)_/.test(name))).toEqual([]);
      const classes = row.className.split(" ");
      for (const name of ["pos_sticky", "top_0", "bg_bg.sunken", "z_local"]) {
        expect(classes).toContain(name);
      }
      // The Inspector's sticky-head pattern (Conversation, Blame): a permanent hairline seam.
      expect(classes).toContain("bd-b-w_1px");
      expect(classes).toContain("bd-b-c_hairline");
    };
    const summary = twoVersions();
    const { unmount } = renderReader(summary);
    check(screen.getByRole("region", { name: "Open artifact" }), "Review guide");
    unmount();
    // A deleted artifact's title row is pinned the same way.
    renderReader(summary, { payload: makeArtifactsPayload([]) });
    check(screen.getByRole("region", { name: "Open artifact" }), "Review guide");
  });

  it("empty markdown body shows the empty notice", async () => {
    const view = renderReader(twoVersions(), { content: [markdownContent(FP_SEL, "")] });
    expect(await screen.findByText("This artifact is empty.")).toBeTruthy();
    view.unmount();
    renderReader(twoVersions(), { content: [markdownContent(FP_SEL, "  \n\t\n ")] });
    expect(await screen.findByText("This artifact is empty.")).toBeTruthy();
  });

  // The `xs` size is the 22px icon square: text in it overflows ("Current commitcf77309").
  it("its text buttons, every notice's, use the text size", async () => {
    const view = renderReader(twoVersions(), { content: [markdownContent(FP_SEL, "Body")] });
    await screen.findByRole("button", { name: "Review commit 0ef5e5f" });
    expect(
      screen.getByRole("button", { name: "View latest version" }).getAttribute("data-size"),
    ).toBe("sm");
    view.unmount();
    renderReader(twoVersions(), { content: [markdownContent(FP_SEL, null, { tooLarge: true })] });
    expect(await screen.findByText(/Too large to show here/)).toBeTruthy();
    const github = screen.getAllByRole("button", { name: "Open on GitHub" });
    expect(github).toHaveLength(2);
    for (const button of github) expect(button.getAttribute("data-size")).toBe("sm");
  });

  // A Button around the interactive Chip drew two hover layers; the ChipButton has no chrome.
  it("the commit chip is a ChipButton: one pill, no Button chrome around it", async () => {
    renderReader(twoVersions(), { content: [markdownContent(FP_SEL, "Body")] });
    const chip = await screen.findByRole("button", { name: "Review commit 0ef5e5f" });
    expect(chip.hasAttribute("data-chip-button")).toBe(true);
    expect(chip.hasAttribute("data-variant")).toBe(false);
    expect(chip.textContent).toBe("0ef5e5f");
  });

  it("too large and unsupported have their notices", async () => {
    const view = renderReader(twoVersions(), {
      content: [markdownContent(FP_SEL, null, { tooLarge: true })],
    });
    expect(await screen.findByText(/Too large to show here/)).toBeTruthy();
    view.unmount();
    renderReader(twoVersions({ format: "unsupported" }), {
      content: [
        { key: "art1", fingerprint: FP_SEL, version: 1, tooLarge: false, format: "unsupported" },
      ],
    });
    expect(await screen.findByText(/This kind of artifact can't be shown here/)).toBeTruthy();
  });

  it("long body renders a prefix and Show all renders the rest", async () => {
    const lines = Array.from({ length: 3000 }, (_, i) => `Paragraph number ${i} of the log.\n`);
    const body = lines.join("\n");
    expect(body.length).toBeGreaterThan(64 * 1024);
    const summary = twoVersions();
    const withSize = {
      ...summary,
      selected: { ...summary.selected!, size: body.length },
    };
    renderReader(withSize, { content: [markdownContent(FP_SEL, body)] });
    expect(await screen.findByText("Paragraph number 0 of the log.")).toBeTruthy();
    expect(screen.queryByText("Paragraph number 2999 of the log.")).toBeNull();

    // Copy contents (the reader's actions row) is the one copy; the view has no copy of its own.
    expect(screen.queryByRole("button", { name: "Copy full text" })).toBeNull();

    const showAll = screen.getByRole("button", {
      name: `Show all (${(body.length / 1024).toFixed(1)} KB)`,
    });
    const actionsRow = showAll.parentElement!;
    fireEvent.click(showAll);
    expect(await screen.findByText("Paragraph number 2999 of the log.")).toBeTruthy();
    expect(screen.queryByRole("button", { name: /Show all/ })).toBeNull();
    // Its row goes with it: no empty padded strip under the whole body.
    expect(actionsRow.isConnected).toBe(false);
  });

  it("a short body shows no Show all", async () => {
    renderReader(twoVersions(), { content: [markdownContent(FP_SEL, "Short")] });
    expect(await screen.findByText("Short")).toBeTruthy();
    expect(screen.queryByRole("button", { name: /Show all/ })).toBeNull();
  });

  describe("Before/After compare (spec §5.11)", () => {
    const BEFORE =
      "https://github.com/user-attachments/assets/aaaaaaaa-0000-0000-0000-000000000001";
    const AFTER = "https://github.com/user-attachments/assets/bbbbbbbb-0000-0000-0000-000000000002";
    const PAIR_BODY = `# Visual report\n\n## Before\n\n![old screen](${BEFORE})\n\n## After\n\n![new screen](${AFTER})\n`;

    /** Mints every image, numbering each mint as the server's fresh tokens would differ. */
    const mintServer = (): { mints: () => number } => {
      let mints = 0;
      vi.stubGlobal(
        "fetch",
        vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
          const url =
            typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
          if (!url.endsWith("/asset-urls"))
            return Promise.resolve(new Response("{}", { status: 404 }));
          mints++;
          // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the client's own body
          const { urls } = JSON.parse(typeof init?.body === "string" ? init.body : "{}") as {
            urls: string[];
          };
          const text = JSON.stringify({
            urls: urls.map((u) => ({
              kind: "minted",
              url: `/api/pr/L1/asset/${u.slice(-1)}?n=${mints}`,
            })),
          });
          const response = new Response(text, { status: 200 });
          response.json = () => Promise.resolve(JSON.parse(text));
          return Promise.resolve(response);
        }),
      );
      return { mints: () => mints };
    };

    /** Chooses Compare once both images have their sources (it is disabled until then). */
    const openCompare = async (): Promise<void> => {
      const radio = await screen.findByRole("radio", { name: "Compare" });
      await waitFor(() => expect(radio.getAttribute("aria-disabled")).toBeNull());
      fireEvent.click(radio);
    };

    /** A mint server whose answer waits for `release()`. */
    const heldMintServer = (): { release: () => void } => {
      let release = (): void => {};
      const held = new Promise<void>((resolve) => {
        release = resolve;
      });
      vi.stubGlobal(
        "fetch",
        vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
          const url =
            typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
          if (!url.endsWith("/asset-urls")) return new Response("{}", { status: 404 });
          await held;
          // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the client's own body
          const { urls } = JSON.parse(typeof init?.body === "string" ? init.body : "{}") as {
            urls: string[];
          };
          const text = JSON.stringify({
            urls: urls.map((u) => ({ kind: "minted", url: `/api/pr/L1/asset/${u.slice(-1)}?n=1` })),
          });
          const response = new Response(text, { status: 200 });
          response.json = () => Promise.resolve(JSON.parse(text));
          return response;
        }),
      );
      return { release };
    };

    it("the switch sits in the actions row from the first pass, Compare disabled until both images resolve", async () => {
      const net = heldMintServer();
      renderReader(twoVersions(), { content: [markdownContent(FP_SEL, PAIR_BODY)] });
      const view = await screen.findByRole("group", { name: "Markdown view" });
      // In the actions row, beside Copy contents: it adds width there, never a row above the content.
      const copy = screen.getByRole("button", { name: "Copy contents" });
      expect(view.parentElement?.parentElement).toBe(copy.parentElement);
      const content = document.querySelector("[data-artifact-content]")!;
      expect(content.contains(view)).toBe(false);
      // Pass 1: the images have no sources yet.
      const compare = within(view).getByRole("radio", { name: "Compare" });
      expect(compare.getAttribute("aria-disabled")).toBe("true");
      // What comes before the content's first line, element by element (pass 2 re-sets the
      // block's HTML, so its nodes are new; their shape must not change).
      const lead = (): string[] => {
        const all = [...content.querySelectorAll("*")];
        const first = screen.getByRole("heading", { name: "Visual report" });
        return all.slice(0, all.indexOf(first) + 1).map((el) => el.outerHTML.slice(0, 60));
      };
      const before = lead();
      net.release();
      await waitFor(() => expect(compare.getAttribute("aria-disabled")).toBeNull());
      // Nothing was inserted before the content's first line when the images resolved.
      expect(lead()).toEqual(before);
    });

    /**
     * Answers each mint as `answer` says at that moment: every image minted, the After image
     * blocked, or the request refused.
     */
    const scriptedMintServer = (): { answer: "minted" | "blocked" | "fail"; mints: number } => {
      const net = { answer: "minted" as "minted" | "blocked" | "fail", mints: 0 };
      vi.stubGlobal(
        "fetch",
        vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
          const url =
            typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
          if (!url.endsWith("/asset-urls"))
            return Promise.resolve(new Response("{}", { status: 404 }));
          net.mints++;
          if (net.answer === "fail") return Promise.resolve(new Response("{}", { status: 403 }));
          // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the client's own body
          const { urls } = JSON.parse(typeof init?.body === "string" ? init.body : "{}") as {
            urls: string[];
          };
          const text = JSON.stringify({
            urls: urls.map((u) =>
              net.answer === "blocked" && u === AFTER
                ? { kind: "blocked" }
                : { kind: "minted", url: `/api/pr/L1/asset/${u.slice(-1)}?n=${net.mints}` },
            ),
          });
          const response = new Response(text, { status: 200 });
          response.json = () => Promise.resolve(JSON.parse(text));
          return Promise.resolve(response);
        }),
      );
      return net;
    };
    /** Asks the server for the images' answers again, as a re-mint does. */
    const mintAgain = async (): Promise<void> => {
      await act(() => client.refetchQueries({ predicate: (q) => q.queryKey[2] === "asset-urls" }));
    };

    it("while the images are on their way, Compare is focusable and says it needs both", async () => {
      const net = heldMintServer();
      renderReader(twoVersions(), { content: [markdownContent(FP_SEL, PAIR_BODY)] });
      const compare = await screen.findByRole("radio", { name: "Compare" });
      // aria-disabled, not disabled: a keyboard user reaches it and hears why.
      expect(compare.getAttribute("aria-disabled")).toBe("true");
      expect(compare.hasAttribute("disabled")).toBe(false);
      compare.focus();
      expect(document.activeElement).toBe(compare);
      expect(compare.getAttribute("title")).toBe("Compare needs both images");
      // Activating it does nothing.
      fireEvent.click(compare);
      expect(compare.getAttribute("aria-checked")).toBe("false");
      expect(screen.queryByLabelText("Before and after images")).toBeNull();
      net.release();
      await waitFor(() => expect(compare.getAttribute("aria-disabled")).toBeNull());
      expect(compare.hasAttribute("title")).toBe(false);
    });

    it("once the server has blocked an image, Compare says the images couldn't be loaded", async () => {
      const net = scriptedMintServer();
      net.answer = "blocked";
      renderReader(twoVersions(), { content: [markdownContent(FP_SEL, PAIR_BODY)] });
      const compare = await screen.findByRole("radio", { name: "Compare" });
      await waitFor(() => expect(compare.getAttribute("title")).toBe("Images couldn't be loaded"));
      expect(compare.getAttribute("aria-disabled")).toBe("true");
      fireEvent.click(compare);
      expect(screen.queryByLabelText("Before and after images")).toBeNull();
    });

    it("once the images' request has failed, Compare says the images couldn't be loaded", async () => {
      const net = scriptedMintServer();
      net.answer = "fail";
      renderReader(twoVersions(), { content: [markdownContent(FP_SEL, PAIR_BODY)] });
      const compare = await screen.findByRole("radio", { name: "Compare" });
      await waitFor(() => expect(net.mints).toBeGreaterThan(0));
      await waitFor(() => expect(compare.getAttribute("title")).toBe("Images couldn't be loaded"));
      expect(compare.getAttribute("aria-disabled")).toBe("true");
    });

    it("no pair means Markdown: a pair that comes back does not reopen Compare unasked", async () => {
      const net = scriptedMintServer();
      renderReader(twoVersions(), { content: [markdownContent(FP_SEL, PAIR_BODY)] });
      const reader = screen.getByRole("region", { name: "Open artifact" });
      await screen.findByRole("radio", { name: "Compare" });
      reader.scrollTop = 300;
      await openCompare();
      reader.scrollTop = 40;
      // The pair goes: the Markdown shows, back where it was.
      net.answer = "blocked";
      await mintAgain();
      await waitFor(() => expect(screen.queryByLabelText("Before and after images")).toBeNull());
      expect(screen.getByRole("radio", { name: "Markdown" }).getAttribute("aria-checked")).toBe(
        "true",
      );
      expect(screen.getByRole("img", { name: "old screen" }).closest("[hidden]")).toBeNull();
      expect(reader.scrollTop).toBe(300);
      // The pair comes back: still the Markdown until the reader picks Compare.
      net.answer = "minted";
      await mintAgain();
      const compare = screen.getByRole("radio", { name: "Compare" });
      await waitFor(() => expect(compare.getAttribute("aria-disabled")).toBeNull());
      expect(compare.getAttribute("aria-checked")).toBe("false");
      expect(screen.queryByLabelText("Before and after images")).toBeNull();
      fireEvent.click(compare);
      expect(screen.getByLabelText("Before and after images")).toBeTruthy();
    });

    it("each view keeps its own scroll position: back to Markdown restores where it was", async () => {
      mintServer();
      renderReader(twoVersions(), { content: [markdownContent(FP_SEL, PAIR_BODY)] });
      const reader = screen.getByRole("region", { name: "Open artifact" });
      await screen.findByRole("radio", { name: "Compare" });
      reader.scrollTop = 300;
      await openCompare();
      expect(screen.getByLabelText("Before and after images")).toBeTruthy();
      // Compare is shorter or scrolled: its own position.
      reader.scrollTop = 40;
      fireEvent.click(screen.getByRole("radio", { name: "Markdown" }));
      expect(reader.scrollTop).toBe(300);
    });

    it("a body with a pair offers Markdown / Compare, Markdown by default", async () => {
      mintServer();
      renderReader(twoVersions(), { content: [markdownContent(FP_SEL, PAIR_BODY)] });
      const view = await screen.findByRole("group", { name: "Markdown view" });
      expect(
        within(view).getByRole("radio", { name: "Markdown" }).getAttribute("aria-checked"),
      ).toBe("true");
      expect(screen.getByRole("img", { name: "old screen" })).toBeTruthy();
      expect(screen.queryByLabelText("Before and after images")).toBeNull();
    });

    it("a body without a pair shows no switch", async () => {
      mintServer();
      const body = `## Before\n\n![old screen](${BEFORE})\n\nNo after image.\n`;
      renderReader(twoVersions(), { content: [markdownContent(FP_SEL, body)] });
      await waitFor(() =>
        expect(screen.getByRole("img", { name: "old screen" }).getAttribute("src")).toContain(
          "/asset/1",
        ),
      );
      expect(screen.queryByRole("group", { name: "Markdown view" })).toBeNull();
    });

    it("Compare shows the image compare with Before as old and After as new, from the minted sources", async () => {
      mintServer();
      renderReader(twoVersions(), { content: [markdownContent(FP_SEL, PAIR_BODY)] });
      await openCompare();
      const compare = screen.getByLabelText("Before and after images");
      expect(within(compare).getByRole("group", { name: "Image comparison mode" })).toBeTruthy();
      const [before, after] = within(compare).getAllByRole("img");
      expect(before?.getAttribute("alt")).toBe("old screen");
      expect(before?.getAttribute("src")).toBe("/api/pr/L1/asset/1?n=1");
      expect(after?.getAttribute("alt")).toBe("new screen");
      expect(after?.getAttribute("src")).toBe("/api/pr/L1/asset/2?n=1");
      // The Markdown as written stays mounted, hidden.
      const markdownImage = screen
        .getAllByRole("img", { name: "old screen", hidden: true })
        .find((img) => !compare.contains(img));
      expect(markdownImage?.closest("[hidden]")).not.toBeNull();
      fireEvent.click(screen.getByRole("radio", { name: "Markdown" }));
      expect(screen.queryByLabelText("Before and after images")).toBeNull();
      expect(screen.getByRole("img", { name: "old screen" }).closest("[hidden]")).toBeNull();
    });

    it("a failed compare image re-mints through the Markdown view's retryImage", async () => {
      const net = mintServer();
      renderReader(twoVersions(), { content: [markdownContent(FP_SEL, PAIR_BODY)] });
      await openCompare();
      const compare = screen.getByLabelText("Before and after images");
      expect(net.mints()).toBe(1);
      fireEvent.error(within(compare).getAllByRole("img")[0]!);
      await waitFor(() => expect(net.mints()).toBe(2));
      await waitFor(() =>
        expect(within(compare).getAllByRole("img")[0]?.getAttribute("src")).toBe(
          "/api/pr/L1/asset/1?n=2",
        ),
      );
      // Still loading, not failed: a fresh source is on its way.
      expect(within(compare).queryByText("Failed to load image")).toBeNull();
    });
  });

  it("bare user attachments read as links: Video or Attachment, never a <video>", async () => {
    const asset = "https://github.com/user-attachments/assets/0f1e2d3c-aaaa-bbbb-cccc-123456789abc";
    const video = `${asset}.mp4`;
    const inline =
      "https://github.com/user-attachments/assets/11111111-2222-3333-4444-555555555555";
    renderReader(twoVersions(), {
      content: [
        markdownContent(
          FP_SEL,
          [
            "Recording:",
            video,
            asset,
            `See ${inline} for the log.`,
            `![screenshot](${asset}.png)`,
            `<video src="${video}"></video>`,
          ].join("\n\n"),
        ),
      ],
    });
    const videoLink = await screen.findByRole("link", { name: "Video · Open on GitHub" });
    expect(videoLink.getAttribute("href")).toBe(video);
    const attachment = screen.getByRole("link", { name: "Attachment · Open on GitHub" });
    expect(attachment.getAttribute("href")).toBe(asset);
    expect(screen.getByRole("link", { name: inline }).getAttribute("href")).toBe(inline);
    expect(screen.getAllByRole("link", { name: /Open on GitHub/ })).toHaveLength(2);
    const reader = screen.getByRole("region", { name: "Open artifact" });
    expect(within(reader).getByRole("img", { name: "screenshot" })).toBeTruthy();
    expect(reader.querySelector("video")).toBeNull();
  });

  it("task-list checkboxes are read-only: a click or Space sends no write and changes nothing", async () => {
    // Spec §3: GitHub's viewer saves a tick as a new artifact version; purr does not.
    route(() => ({ status: 500, body: {} }));
    const fetchSpy = vi.mocked(fetch);
    const body = "- [ ] first\n- [x] second";
    renderReader(twoVersions(), { content: [markdownContent(FP_SEL, body)] });
    const reader = screen.getByRole("region", { name: "Open artifact" });
    const boxes = (): HTMLInputElement[] => [
      ...reader.querySelectorAll<HTMLInputElement>("input.task-list-item-checkbox"),
    ];
    await waitFor(() => expect(boxes()).toHaveLength(2));
    const requestsBefore = fetchSpy.mock.calls.length;
    for (const box of boxes()) {
      const was = box.checked;
      fireEvent.click(box);
      box.focus();
      fireEvent.keyDown(box, { key: " ", code: "Space" });
      fireEvent.keyUp(box, { key: " ", code: "Space" });
      expect(box.checked).toBe(was);
    }
    await act(async () => {
      await Promise.resolve();
    });
    expect(fetchSpy.mock.calls.length).toBe(requestsBefore);
    expect(boxes().map((box) => box.checked)).toEqual([false, true]);
    expect(client.getQueryData(artifactContentKey(fixtureRef, "art1", FP_SEL, null))).toEqual(
      markdownContent(FP_SEL, body),
    );
    expect(boxes().every((box) => box.disabled)).toBe(true);
  });

  describe("through the panel", () => {
    it("two quick steps: the newer step wins and the superseded version never lands", async () => {
      const C2 = "c2c2c2c".padEnd(40, "0");
      const C3 = "c3c3c3c".padEnd(40, "0");
      const FP_C2 = "C2C2C2C2C2C2C2C2C2C2C2";
      const FP_C3 = "C3C3C3C3C3C3C3C3C3C3C3";
      const at = (fingerprint: string, revision: string | null) =>
        makeArtifact({
          selected: makeArtifactVersion({ fingerprint, title: "Guide", revision }),
        });
      renderWithData(<ArtifactsPanel />, {
        client,
        artifacts: {
          byScope: {
            head: listed([at(FP_SEL, null)]),
            [C2]: makeArtifactsPayload([at(FP_C2, C2)], { commit: C2 }),
            [C3]: makeArtifactsPayload([at(FP_C3, C3)], { commit: C3 }),
          },
          content: [
            markdownContent(FP_SEL, "Head body"),
            markdownContent(FP_C2, "Second body"),
            markdownContent(FP_C3, "Third body"),
          ],
        },
      });
      expect(await screen.findByText("Head body")).toBeTruthy();
      const reader = screen.getByRole("region", { name: "Open artifact" });

      committedBodies.list = [];
      let askedC3 = false;
      let committedBeforeC3 = 0;
      // The step to C3 is taken the moment the reader schedules its swap to C2: that swap is a
      // pending transition when C3's urgent step commits.
      afterNextTransition.run = () => {
        askedC3 = true;
        committedBeforeC3 = committedBodies.list.length;
        useUi.setState({ scope: C3 });
      };

      await act(async () => {
        useUi.setState({ scope: C2 });
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
      expect(askedC3).toBe(true);
      expect(await screen.findByText("Third body")).toBeTruthy();
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
      // C2's version never committed once C3 was asked for, and C3's committed last.
      expect(committedBodies.list.slice(committedBeforeC3)).not.toContain("Second body");
      expect(committedBodies.list.at(-1)).toBe("Third body");
      expect(reader.textContent).toContain("Third body");
      expect(reader.textContent).not.toContain("Second body");
      expect(reader.querySelector("[data-stale]")).toBeNull();
    });

    it("during a pending swap Copy contents copies the shown (old) version, not the new one", async () => {
      const C2 = "c2c2c2c".padEnd(40, "0");
      const atHead = makeArtifact({
        selected: makeArtifactVersion({ fingerprint: FP_SEL, title: "Guide" }),
      });
      const atC2 = {
        ...atHead,
        selected: makeArtifactVersion({ fingerprint: FP_NEW, title: "Guide", revision: C2 }),
      };
      renderWithData(<ArtifactsPanel />, {
        client,
        artifacts: {
          byScope: {
            head: listed([atHead]),
            [C2]: makeArtifactsPayload([atC2], { commit: C2 }),
          },
          content: [markdownContent(FP_SEL, "Old body"), markdownContent(FP_NEW, "New body")],
        },
      });
      expect(await screen.findByText("Old body")).toBeTruthy();

      // Clicked the moment the reader schedules its swap: the step to C2 has committed (the row
      // names the new version) and the reader still shows the old one.
      let clickedWhileSwapping = false;
      // Caught and checked below: this runs inside the reader's effect, where a throw is React's.
      let failure: unknown = null;
      afterNextTransition.run = () => {
        try {
          const reader = screen.getByRole("region", { name: "Open artifact" });
          expect(reader.textContent).toContain("Old body");
          expect(reader.textContent).not.toContain("New body");
          expect(reader.querySelector("[data-stale]")).not.toBeNull();
          // A plain DOM click: `fireEvent` would open an `act` scope inside the outer one.
          within(reader).getByRole("button", { name: "Copy contents" }).click();
          clickedWhileSwapping = true;
        } catch (e) {
          failure = e;
        }
      };
      await act(async () => {
        useUi.setState({ scope: C2 });
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
      expect(failure).toBeNull();
      expect(clickedWhileSwapping).toBe(true);
      await waitFor(() => expect(copyToClipboard).toHaveBeenCalledWith("Old body"));
      expect(copyToClipboard).not.toHaveBeenCalledWith("New body");
      expect(await screen.findByText("New body")).toBeTruthy();
    });

    it("a commit step that changes the version swaps it after the diff's commit, marked stale", async () => {
      const C2 = "c2c2c2c".padEnd(40, "0");
      const atHead = makeArtifact({
        selected: makeArtifactVersion({ fingerprint: FP_SEL, title: "Guide" }),
      });
      const atC2 = {
        ...atHead,
        selected: makeArtifactVersion({ fingerprint: FP_NEW, title: "Guide", revision: C2 }),
      };
      // What each commit's DOM held for the reader, read in that commit's layout phase: the scope
      // step's own (urgent) commit is the first one that names C2.
      const commits: { scope: string; text: string; stale: boolean }[] = [];
      const Probe = (): null => {
        const scope = useUi((state) => state.scope);
        useLayoutEffect(() => {
          const reader = document.querySelector('[aria-label="Open artifact"]');
          commits.push({
            scope,
            text: reader?.textContent ?? "",
            // The body itself is marked, not only the relation words.
            stale: [...(reader?.querySelectorAll("[data-stale]") ?? [])].some((el) =>
              el.textContent?.includes("Old body"),
            ),
          });
        });
        return null;
      };
      renderWithData(
        <>
          <ArtifactsPanel />
          <Probe />
        </>,
        {
          client,
          artifacts: {
            byScope: {
              head: listed([atHead]),
              [C2]: makeArtifactsPayload([atC2], { commit: C2 }),
            },
            content: [markdownContent(FP_SEL, "Old body"), markdownContent(FP_NEW, "New body")],
          },
        },
      );
      expect(await screen.findByText("Old body")).toBeTruthy();

      act(() => useUi.setState({ scope: C2 }));
      const urgent = commits.find((commit) => commit.scope === C2);
      expect(urgent?.text).toContain("Old body");
      expect(urgent?.text).not.toContain("New body");
      expect(urgent?.stale).toBe(true);

      expect(await screen.findByText("New body")).toBeTruthy();
      expect(screen.queryByText("Old body")).toBeNull();
      const reader = screen.getByRole("region", { name: "Open artifact" });
      expect(reader.querySelector("[data-stale]")).toBeNull();
    });

    const listed = (artifacts: ArtifactSummary[]) => makeArtifactsPayload(artifacts);

    it("reader re-selects after version-gone; shows deleted notice when key vanished", async () => {
      // The version-gone answer marks the app's own lists stale, so this renders against it.
      client = queryClient;
      client.setQueryData(authKey(), makeAuth());
      const before = twoVersions({
        selected: makeArtifactVersion({ fingerprint: FP_SEL, title: "Guide" }),
      });
      const after = {
        ...before,
        selected: makeArtifactVersion({ fingerprint: FP_NEW, title: "Guide" }),
      };
      let gone = false;
      let now: ArtifactsPayload = listed([after]);
      route((url) => {
        if (url.includes(`/content?fingerprint=${FP_SEL}`)) {
          gone = true;
          return { status: 409, body: { code: ARTIFACT_VERSION_GONE_CODE, error: "gone" } };
        }
        if (url.includes(`/content?fingerprint=${FP_NEW}`)) {
          return { status: 200, body: markdownContent(FP_NEW, "The current body") };
        }
        // Until the version is reported gone, the list still names it.
        if (url.includes("/artifacts?scope=")) {
          return { status: 200, body: gone ? now : listed([before]) };
        }
        return { status: 404, body: { error: `unexpected ${url}` } };
      });
      const view = renderPanel({ head: listed([before]) }, []);
      // The lists are read again and the reader shows the version they name now.
      expect(await screen.findByText("The current body")).toBeTruthy();
      view.unmount();
      queryClient.clear();
      client.setQueryData(authKey(), makeAuth());

      gone = false;
      now = listed([]);
      renderPanel({ head: listed([before]) }, []);
      expect(await screen.findByText("This artifact was deleted.")).toBeTruthy();
      // Gone from the list, it has no place in its order: the switcher names it without a count.
      fireEvent.click(screen.getByRole("button", { name: "Switch artifact: Guide" }));
      expect(await screen.findByText("No artifacts")).toBeTruthy();
      for (const name of ["Next artifact", "Previous artifact"]) {
        expect(screen.getByRole("button", { name }).getAttribute("aria-disabled")).toBe("true");
      }
    });

    it("lists that settle still naming a gone version show the error with Retry", async () => {
      client = queryClient;
      client.setQueryData(authKey(), makeAuth());
      const row = twoVersions({ selected: makeArtifactVersion({ fingerprint: FP_SEL }) });
      route((url) => {
        if (url.includes("/content?")) {
          return {
            status: 409,
            body: { code: ARTIFACT_VERSION_GONE_CODE, error: "That version is gone" },
          };
        }
        if (url.includes("/artifacts?scope=")) return { status: 200, body: listed([row]) };
        return { status: 404, body: { error: `unexpected ${url}` } };
      });
      renderPanel({ head: listed([row]) }, []);
      expect(
        await screen.findByText(/Couldn't load this artifact — That version is gone/),
      ).toBeTruthy();
      expect(screen.getByRole("button", { name: "Retry" })).toBeTruthy();
      expect(screen.queryByText("Loading artifact…")).toBeNull();
    });

    it("a missing row (no bar) stepped to a commit with a version shows that version and the bar", async () => {
      const C2 = "c2c2c2c".padEnd(40, "0");
      const missing = makeArtifact({
        selected: null,
        newest: makeArtifactVersion({ fingerprint: FP_NEW, relation: "pr-wide", revision: null }),
      });
      const present = {
        ...missing,
        selected: makeArtifactVersion({
          fingerprint: FP_SEL,
          relation: "this-commit",
          revision: C2,
        }),
      };
      renderPanel(
        { head: listed([missing]), [C2]: makeArtifactsPayload([present], { commit: C2 }) },
        [markdownContent(FP_NEW, "Newest body"), markdownContent(FP_SEL, "Commit body")],
      );
      fireEvent.click(await screen.findByRole("button", { name: /Report/ }));
      expect(await screen.findByText("Newest body")).toBeTruthy();
      // Missing evidence already shows the newest: no bar.
      expect(screen.queryByRole("button", { name: "View latest version" })).toBeNull();

      act(() => useUi.setState({ scope: C2 }));
      expect(await screen.findByText("Commit body")).toBeTruthy();
      expect(screen.getByText("A newer version exists (no associated commit)")).toBeTruthy();
      // An explicit "View latest version" pick lasts only for this scope.
      fireEvent.click(screen.getByRole("button", { name: "View latest version" }));
      expect(await screen.findByText("Newest body")).toBeTruthy();
      expect(screen.queryByRole("button", { name: "View latest version" })).toBeNull();

      // Stepping back and forth does not revive the earlier pick.
      act(() => useUi.setState({ scope: "head" }));
      expect(await screen.findByText("Newest body")).toBeTruthy();
      expect(screen.queryByRole("button", { name: "View latest version" })).toBeNull();
      act(() => useUi.setState({ scope: C2 }));
      expect(await screen.findByText("Commit body")).toBeTruthy();
      expect(screen.getByRole("button", { name: "View latest version" })).toBeTruthy();
    });

    it("a commit step that keeps the version keeps the reader, Show all and its scroll", async () => {
      const C2 = "c2c2c2c".padEnd(40, "0");
      const body = Array.from(
        { length: 3000 },
        (_, i) => `Paragraph number ${i} of the log.\n`,
      ).join("\n");
      const same = makeArtifactVersion({ fingerprint: FP_SEL, title: "Log", size: body.length });
      const row = makeArtifact({ selected: same, newest: same });
      let answer: (list: ArtifactsPayload) => void = () => {};
      vi.stubGlobal(
        "fetch",
        vi.fn(
          () =>
            new Promise<Response>((resolve) => {
              answer = (list) => {
                const text = JSON.stringify(list);
                const response = new Response(text, {
                  status: 200,
                  headers: { "content-type": "application/json" },
                });
                response.json = () => Promise.resolve(JSON.parse(text));
                resolve(response);
              };
            }),
        ),
      );
      renderPanel({ head: listed([row]) }, [markdownContent(FP_SEL, body)]);
      expect(await screen.findByText("Paragraph number 0 of the log.")).toBeTruthy();
      fireEvent.click(screen.getByRole("button", { name: /Show all/ }));
      expect(await screen.findByText("Paragraph number 2999 of the log.")).toBeTruthy();
      const reader = screen.getByRole("region", { name: "Open artifact" });
      reader.scrollTop = 120;

      // The new commit's list is pending: the reader keeps what it shows.
      act(() => useUi.setState({ scope: C2 }));
      await waitFor(() => expect(fetch).toHaveBeenCalled());
      expect(screen.getByRole("region", { name: "Open artifact" })).toBe(reader);
      expect(reader.scrollTop).toBe(120);
      expect(screen.getByText("Paragraph number 2999 of the log.")).toBeTruthy();

      // It answers with the same version: nothing is remounted.
      await act(async () => {
        answer(makeArtifactsPayload([row], { commit: C2 }));
        await new Promise((resolve) => setTimeout(resolve, 10));
      });
      expect(client.getQueryState(artifactsKey(fixtureRef, C2))?.status).toBe("success");
      expect(screen.getByRole("region", { name: "Open artifact" })).toBe(reader);
      expect(reader.scrollTop).toBe(120);
      expect(screen.getByText("Paragraph number 2999 of the log.")).toBeTruthy();
      expect(screen.queryByRole("button", { name: /Show all/ })).toBeNull();
    });

    it("a commit step that keeps an HTML version keeps its running frame", async () => {
      // Under a real binding incarnation, so the content key the reader computes is not "none".
      const unscope = scopeFixturePrTo("inc-7");
      onTestFinished(unscope);
      client = queryClient;
      client.setQueryData(authKey(), makeAuth());
      const C2 = "c2c2c2c".padEnd(40, "0");
      const same = makeArtifactVersion({ fingerprint: FP_SEL, title: "Visual diff" });
      const row = makeArtifact({ format: "html", selected: same, newest: same });
      const html: ArtifactContentPayload = {
        key: row.key,
        fingerprint: FP_SEL,
        version: 1,
        tooLarge: false,
        format: "html",
        source: "<!doctype html><p>x</p>",
        previewToken: "tok-1",
      };
      let answer: (list: ArtifactsPayload) => void = () => {};
      vi.stubGlobal(
        "fetch",
        vi.fn(
          () =>
            new Promise<Response>((resolve) => {
              answer = (list) => {
                const text = JSON.stringify(list);
                const response = new Response(text, {
                  status: 200,
                  headers: {
                    "content-type": "application/json",
                    [SERVED_IDENTITY_HEADER]: "u-octocat",
                    [BINDING_INCARNATION_HEADER]: "inc-7",
                  },
                });
                response.json = () => Promise.resolve(JSON.parse(text));
                resolve(response);
              };
            }),
        ),
      );
      renderWithData(<ArtifactsPanel />, {
        client,
        artifacts: { byScope: { head: listed([row]) }, content: [html], incarnation: "inc-7" },
      });
      fireEvent.click(await screen.findByRole("radio", { name: "Preview" }));
      const frame = screen.getByTitle("Artifact: Visual diff");
      fireEvent.load(frame);

      act(() => useUi.setState({ scope: C2 }));
      await waitFor(() => expect(fetch).toHaveBeenCalled());
      await act(async () => {
        answer(makeArtifactsPayload([row], { commit: C2 }));
        await new Promise((resolve) => setTimeout(resolve, 10));
      });
      expect(client.getQueryState(artifactsKey(fixtureRef, C2))?.status).toBe("success");
      // The same node, still in Preview, its load count intact (one load is no navigation).
      expect(screen.getByTitle("Artifact: Visual diff")).toBe(frame);
      expect(screen.queryByText("This artifact tried to navigate away")).toBeNull();
    });

    it("opening another artifact reads it only at its own version", async () => {
      // The version-gone answer would mark the app's own lists stale, so this renders against it.
      client = queryClient;
      client.setQueryData(authKey(), makeAuth());
      const alpha = makeArtifact({
        key: "art1",
        number: 1,
        selected: makeArtifactVersion({ fingerprint: FP_SEL, title: "Alpha" }),
      });
      const beta = makeArtifact({
        key: "art2",
        number: 2,
        selected: makeArtifactVersion({ fingerprint: FP_NEW, title: "Beta" }),
      });
      const urls: string[] = [];
      route((url) => {
        urls.push(url);
        const owned: Record<string, string> = { art1: FP_SEL, art2: FP_NEW };
        const match = /\/artifacts\/(art\d)\/content\?fingerprint=(\w+)/.exec(url);
        if (match !== null) {
          const [, key = "", fingerprint = ""] = match;
          // The server answers a version its artifact doesn't have as gone.
          if (owned[key] !== fingerprint) {
            return { status: 409, body: { code: ARTIFACT_VERSION_GONE_CODE, error: "gone" } };
          }
          return {
            status: 200,
            body: { ...markdownContent(fingerprint, `${key} body`), key },
          };
        }
        if (url.includes("/artifacts?scope=")) return { status: 200, body: listed([alpha, beta]) };
        return { status: 404, body: { error: `unexpected ${url}` } };
      });
      const listReads = () => urls.filter((url) => url.includes("/artifacts?scope=")).length;
      renderPanel({ head: listed([alpha, beta]) }, []);
      fireEvent.click(await screen.findByRole("button", { name: /Alpha/ }));
      expect(await screen.findByText("art1 body")).toBeTruthy();
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 20));
      });
      const readsBefore = listReads();

      fireEvent.click(screen.getByRole("button", { name: /Beta/ }));
      expect(await screen.findByText("art2 body")).toBeTruthy();
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 20));
      });
      expect(
        urls.filter((url) => url.includes(`/artifacts/art2/content?fingerprint=${FP_SEL}`)),
      ).toEqual([]);
      // Nothing answered "version gone", so the lists were not marked stale and read again.
      expect(listReads()).toBe(readsBefore);
    });

    it("Close hides the reader until a row is opened", async () => {
      renderPanel({ head: listed([twoVersions()]) }, [markdownContent(FP_SEL, "Body")]);
      fireEvent.click(await screen.findByRole("button", { name: "Close artifact" }));
      expect(screen.queryByRole("region", { name: "Open artifact" })).toBeNull();
      fireEvent.click(screen.getByRole("button", { name: /Review guide/ }));
      expect(await screen.findByRole("region", { name: "Open artifact" })).toBeTruthy();
    });
  });
});
