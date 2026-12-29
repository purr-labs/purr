// One table row per capability surface, the client half: with the capability declared false in
// the server's answer, its surface is absent (found by role or label), and with a test column
// declaring only it true the same render shows it. The server half is
// `test/capabilityGates.test.ts`.

import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ReactElement, ReactNode } from "react";
import {
  SINGLE_WHILE_PENDING_REFUSAL,
  type CheckAnnotationsPayload,
  type ProviderCapabilities,
  type ProviderCapability,
} from "@purr/api-types";
import { ConversationPane } from "./components/ConversationPane.tsx";
import { PrBrowser } from "./components/PrBrowser.tsx";
import { OpenTabRevisionsProvider } from "./components/PrRevisionProvider.tsx";
import { Composer, FileComposer, Reactions } from "./components/DiffPane.tsx";
import { Toolbar } from "./components/Toolbar.tsx";
import { ReviewBar } from "./components/ReviewBar.tsx";
import { Help } from "./components/Help.tsx";
import { InboxPanel } from "./components/InboxPanel.tsx";
import { Inspector } from "./components/Inspector.tsx";
import { SettingsModal } from "./components/SettingsModal.tsx";
import { COMMAND_HANDLERS, filterPaletteCommands } from "./lib/commandPalette.ts";
import { useUi } from "./store.ts";
import { launchKey, recentPrsKey, reviewKey, sessionKey } from "./queries/keys.ts";
import { queryClient } from "./queryClient.ts";
import { AccountsContext } from "./queries/hosts.ts";
import { accountsWith } from "./test/hosts.ts";
import { useCheckAnnotations } from "./queries/checkAnnotations.ts";
import {
  capabilitiesWith,
  emptyAnnotations,
  fixtureRef,
  makeArtifact,
  makeArtifactsPayload,
  makeAuth,
  makeComment,
  makeReview,
  makeReviewResponse,
  makeThread,
  makeSession,
  renderWithData,
  resetUi,
} from "./test/fixtures.tsx";
import { seedAuth, launchAnswer } from "./test/hosts.ts";
import { heldRecents } from "./test/lists.ts";

/**
 * What every annotation surface (the diff's rows, the file summary's jump, the checks list)
 * renders from: the head's annotations as the one query answers them.
 */
const AnnotationTitles = (): ReactNode => {
  const { data } = useCheckAnnotations("head");
  return (
    <ul aria-label="CI annotations">
      {data?.items.map((item) => (
        <li key={item.annotation.id}>{item.annotation.title}</li>
      ))}
    </ul>
  );
};

const ANNOTATIONS: CheckAnnotationsPayload = {
  ...emptyAnnotations,
  items: [
    {
      sourceRev: "head-sha",
      provenance: null,
      annotation: {
        id: "A_1",
        checkKey: "k1",
        checkName: "lint",
        workflowName: "CI",
        checkUrl: null,
        path: "src/widget.ts",
        startLine: 3,
        endLine: 3,
        startColumn: null,
        endColumn: null,
        level: "WARNING",
        title: "Unused variable",
        message: "x is never read",
        rawDetails: null,
      },
    },
  ],
};

interface Row {
  capability: ProviderCapability;
  /** Which of the capability's surfaces, when it has more than one row. */
  name?: string;
  /** Renders the surface against a server answering `capabilities`. */
  render: (capabilities: ProviderCapabilities) => void | Promise<void>;
  /** The surface's elements, by role or label: empty when it is absent. */
  surface: () => HTMLElement[];
  /** How many elements the surface has when on (default: at least one). */
  count?: number;
  /** The command palette entries it owns, as listed for "`query`": empty when absent. */
  commands?: { query: string; ids: readonly string[] };
  /** Runs its command or shortcut; answers whether that did anything. */
  run?: () => boolean;
}

/** The palette's gate on an open, ready PR. */
const PR_GATE = {
  activeModal: null,
  drawerOpen: false,
  lightboxOpen: false,
  prReady: true,
  hasPr: true,
  inCommitTab: false,
  activePanelKind: undefined,
};

/** The palette ids listed for `query` that are among `ids`. */
const listed = (query: string, ids: readonly string[]): string[] =>
  filterPaletteCommands(query, PR_GATE)
    .map((command) => command.id)
    .filter((id) => ids.includes(id));

const ROWS: Row[] = [
  {
    capability: "reactions",
    render: (capabilities) => {
      renderWithData(<Reactions subjectId="PRRC_1" reactions={[]} />, {
        session: makeSession({ capabilities }),
      });
    },
    surface: () => screen.queryAllByRole("button", { name: "Add reaction" }),
  },
  {
    capability: "attachments",
    // The conversation's reply composer; every composer takes its attach button from one hook.
    render: (capabilities) => {
      renderWithData(<ConversationPane width={800} />, {
        session: makeSession({ capabilities }),
      });
    },
    surface: () => screen.queryAllByRole("button", { name: "Attach an image or file" }),
  },
  {
    capability: "ciAnnotations",
    render: (capabilities) => {
      renderWithData(<AnnotationTitles />, {
        session: makeSession({ capabilities }),
        annotations: ANNOTATIONS,
      });
    },
    surface: () => screen.queryAllByRole("listitem"),
  },
  {
    capability: "batchedReview",
    // The toolbar's Review button, each composer's "Start a review", the bar, "Open review bar".
    render: (capabilities) => {
      const session = makeSession({ capabilities });
      queryClient.setQueryData(sessionKey(fixtureRef), session);
      // The bar as it shows once opened (the toolbar button, ⌘↵, the palette).
      useUi.setState({ drawerOpen: true });
      renderWithData(
        <>
          <Toolbar />
          <Composer target={{ path: "src/widget.ts", side: "RIGHT", line: 2 }} />
          <FileComposer path="src/widget.ts" />
          <ReviewBar />
        </>,
        { session },
      );
    },
    surface: () => [
      ...screen.queryAllByRole("button", { name: /^Review\b/ }),
      ...screen.queryAllByRole("button", { name: "Start a review" }),
      ...screen.queryAllByRole("dialog", { name: "Review" }),
    ],
    count: 4,
    commands: { query: "review bar", ids: ["pr.openReviewBar"] },
    run: () => {
      act(() => useUi.setState({ drawerOpen: false }));
      act(() => void COMMAND_HANDLERS["pr.openReviewBar"].run());
      return useUi.getState().drawerOpen;
    },
  },
  {
    capability: "ciAnnotations",
    name: "the Settings toggle",
    render: (capabilities) => {
      useUi.setState({ activeModal: "settings" });
      render(
        <QueryClientProvider client={queryClient}>
          <AccountsContext.Provider value={accountsWith(makeAuth({ capabilities }))}>
            <SettingsModal />
          </AccountsContext.Provider>
        </QueryClientProvider>,
      );
    },
    surface: () => screen.queryAllByRole("button", { name: "Show CI annotations in the diff" }),
  },
  {
    capability: "batchedReview",
    name: "Help's review bar shortcut",
    render: (capabilities) => {
      useUi.setState({ activeModal: "help" });
      render(
        <AccountsContext.Provider value={accountsWith(makeAuth({ capabilities }))}>
          <Help />
        </AccountsContext.Provider>,
      );
    },
    surface: () => screen.queryAllByText("open the review bar"),
  },
  {
    capability: "batchedReview",
    name: "the inbox's Pending filter",
    render: (capabilities) => {
      const session = makeSession({ capabilities });
      const review = makeReview({ threads: [makeThread({ id: "T_1" })] });
      useUi.setState({ inboxOpen: true });
      queryClient.setQueryData(sessionKey(fixtureRef), session);
      queryClient.setQueryData(reviewKey(fixtureRef), review);
      renderWithData(<InboxPanel />, { session, review });
    },
    surface: () => screen.queryAllByRole("button", { name: "Pending" }),
  },
  {
    capability: "artifacts",
    // The Inspector's tab and the palette's "Open artifacts".
    render: (capabilities) => {
      const session = makeSession({ capabilities });
      queryClient.setQueryData(sessionKey(fixtureRef), session);
      renderWithData(<Inspector width={320} />, {
        session,
        artifacts: { newest: makeArtifactsPayload([makeArtifact()]) },
      });
    },
    surface: () => screen.queryAllByRole("tab", { name: /Artifacts/ }),
    commands: { query: "artifacts", ids: ["pr.openArtifacts"] },
  },
  {
    capability: "draftState",
    // The dashboard's "Draft" refinement; the host's capabilities come on the auth answer.
    render: (capabilities) => {
      vi.stubGlobal(
        "fetch",
        vi.fn(() => Promise.resolve(new Response("{}"))),
      );
      seedAuth(makeAuth({ login: "octo", capabilities }));
      queryClient.setQueryData(launchKey, launchAnswer());
      queryClient.setQueryData(recentPrsKey(), heldRecents());
      render(
        <QueryClientProvider client={queryClient}>
          <OpenTabRevisionsProvider>
            <PrBrowser />
          </OpenTabRevisionsProvider>
        </QueryClientProvider>,
      );
    },
    surface: () => screen.queryAllByRole("button", { name: "Draft" }),
  },
];

describe("provider capabilities: the client shows no surface for an absent capability", () => {
  beforeEach(() => {
    resetUi({ booted: true, pr: fixtureRef, routeSettled: true });
  });
  afterEach(() => {
    cleanup();
    queryClient.clear();
    vi.unstubAllGlobals();
  });

  for (const row of ROWS) {
    const title = row.name ? `${row.capability} (${row.name})` : row.capability;
    it(`${title} off: its surface is absent`, async () => {
      await row.render(capabilitiesWith());
      expect(row.surface()).toEqual([]);
      if (row.commands) expect(listed(row.commands.query, row.commands.ids)).toEqual([]);
      if (row.run) expect(row.run()).toBe(false);
    });

    it(`${title} on: the same render shows it`, async () => {
      await row.render(capabilitiesWith(row.capability));
      if (row.count === undefined) expect(row.surface().length).toBeGreaterThan(0);
      else expect(row.surface()).toHaveLength(row.count);
      if (row.commands)
        expect(listed(row.commands.query, row.commands.ids)).toEqual(row.commands.ids);
      if (row.run) expect(row.run()).toBe(true);
    });
  }
});

describe("batchedReview off: ⌘↵ in a composer posts a single comment", () => {
  beforeEach(() => {
    resetUi({ booted: true, pr: fixtureRef, routeSettled: true });
  });
  afterEach(() => {
    cleanup();
    queryClient.clear();
    vi.unstubAllGlobals();
  });

  const composers: [string, ReactElement][] = [
    ["a line composer", <Composer target={{ path: "src/widget.ts", side: "RIGHT", line: 2 }} />],
    ["a file composer", <FileComposer path="src/widget.ts" />],
  ];
  for (const [name, composer] of composers) {
    for (const [offered, mode] of [
      [false, "single"],
      [true, "review"],
    ] as const) {
      it(`${name}, batchedReview ${offered ? "on" : "off"}: posts ${mode}`, async () => {
        const modes: unknown[] = [];
        vi.stubGlobal(
          "fetch",
          vi.fn((url: string, init?: RequestInit) => {
            if (url.split("?")[0]!.endsWith("/review/comments") && init?.method === "POST") {
              const body: unknown = JSON.parse(typeof init.body === "string" ? init.body : "{}");
              modes.push(typeof body === "object" && body !== null && "mode" in body && body.mode);
            }
            return Promise.resolve(makeReviewResponse(makeReview()));
          }),
        );
        const capabilities = offered ? capabilitiesWith("batchedReview") : capabilitiesWith();
        const session = makeSession({ capabilities });
        queryClient.setQueryData(sessionKey(fixtureRef), session);
        renderWithData(composer, { session });
        const box = screen.getByRole("textbox");
        fireEvent.change(box, { target: { value: "worth a look" } });
        fireEvent.keyDown(box, { key: "Enter", metaKey: true });
        await waitFor(() => expect(modes).toEqual([mode]));
      });
    }
  }
});

describe("the composer's note is about the comment ⌘↵ posts", () => {
  beforeEach(() => {
    resetUi({ booted: true, pr: fixtureRef, routeSettled: true });
  });
  afterEach(() => {
    cleanup();
    queryClient.clear();
    vi.unstubAllGlobals();
  });

  // The viewer has a pending review: a review comment joins it, a single comment is refused.
  const review = makeReview({ pending: { id: "PRR_1", body: "" } });
  for (const [offered, note] of [
    [true, null],
    [false, SINGLE_WHILE_PENDING_REFUSAL],
  ] as const) {
    it(`batchedReview ${offered ? "on: no note" : "off: the single comment's refusal"}`, () => {
      vi.stubGlobal(
        "fetch",
        vi.fn(() => Promise.resolve(makeReviewResponse(review))),
      );
      const capabilities = offered ? capabilitiesWith("batchedReview") : capabilitiesWith();
      const session = makeSession({ capabilities });
      queryClient.setQueryData(sessionKey(fixtureRef), session);
      renderWithData(<Composer target={{ path: "src/widget.ts", side: "RIGHT", line: 2 }} />, {
        session,
        review,
      });
      if (note === null) expect(screen.queryByText(SINGLE_WHILE_PENDING_REFUSAL)).toBeNull();
      else expect(screen.getByText(note)).toBeDefined();
    });
  }
});

describe("Help describes ⌘↵ in a comment box as what it will do", () => {
  afterEach(() => {
    cleanup();
    queryClient.clear();
  });

  for (const offered of [true, false]) {
    it(`batchedReview ${offered ? "on: adds to a pending review" : "off: posts a single comment"}`, () => {
      resetUi({ booted: true, pr: fixtureRef, routeSettled: true });
      const capabilities = offered ? capabilitiesWith("batchedReview") : capabilitiesWith();
      useUi.setState({ activeModal: "help" });
      render(
        <AccountsContext.Provider value={accountsWith(makeAuth({ capabilities }))}>
          <Help />
        </AccountsContext.Provider>,
      );
      expect(screen.queryAllByText(/pending review/)).toHaveLength(offered ? 1 : 0);
      expect(screen.queryAllByText(/the line\/file composer posts a single comment/)).toHaveLength(
        offered ? 0 : 1,
      );
    });
  }
});

describe("a saved Pending inbox filter where the provider has no pending reviews", () => {
  beforeEach(() => {
    resetUi({ booted: true, pr: fixtureRef, routeSettled: true });
  });
  afterEach(() => {
    cleanup();
    queryClient.clear();
  });

  /** One unresolved thread holding no pending comment, with the filter saved as Pending. */
  const renderInbox = (capabilities: ProviderCapabilities): void => {
    const session = makeSession({ capabilities });
    const review = makeReview({
      threads: [
        makeThread({
          id: "T_1",
          isResolved: false,
          comments: [makeComment({ id: "C_1", body: "rename this helper" })],
        }),
      ],
    });
    useUi.setState({ inboxOpen: true, inboxFilter: "pending" });
    queryClient.setQueryData(sessionKey(fixtureRef), session);
    queryClient.setQueryData(reviewKey(fixtureRef), review);
    renderWithData(<InboxPanel />, { session, review });
  };

  it("reads as Unresolved and lists its threads, keeping the saved choice", () => {
    renderInbox(capabilitiesWith());
    expect(screen.getByRole("button", { name: "Unresolved" }).getAttribute("aria-pressed")).toBe(
      "true",
    );
    expect(screen.getByText(/rename this helper/)).toBeTruthy();
    expect(useUi.getState().inboxFilter).toBe("pending");
  });

  it("applies as Pending where the provider has pending reviews", () => {
    renderInbox(capabilitiesWith("batchedReview"));
    expect(screen.getByRole("button", { name: "Pending" }).getAttribute("aria-pressed")).toBe(
      "true",
    );
    expect(screen.queryByText(/rename this helper/)).toBeNull();
    expect(screen.getByText("No threads match this filter.")).toBeTruthy();
  });
});
