// One table row per provider capability, the client half: with the capability off in the
// server's answer, its surface is absent (found by role or label), and with it on (GitHub)
// the same render shows it. The server half is `test/capabilityGates.test.ts`.

import { act, cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ReactElement, ReactNode } from "react";
import {
  SINGLE_WHILE_PENDING_REFUSAL,
  type CheckAnnotationsPayload,
  type ProviderCapabilities,
  type ProviderCapability,
} from "@purr/api-types";
import { ConversationPane } from "./components/ConversationPane.tsx";
import { Composer, FileComposer, Reactions } from "./components/DiffPane.tsx";
import { Toolbar } from "./components/Toolbar.tsx";
import { ReviewBar } from "./components/ReviewBar.tsx";
import { COMMAND_HANDLERS, filterPaletteCommands } from "./lib/commandPalette.ts";
import { useUi } from "./store.ts";
import { sessionKey } from "./queries/keys.ts";
import { queryClient } from "./queryClient.ts";
import { useCheckAnnotations } from "./queries/checkAnnotations.ts";
import {
  GITHUB_CAPABILITIES,
  emptyAnnotations,
  capabilitiesWithout,
  fixtureRef,
  makeReview,
  makeReviewResponse,
  makeSession,
  renderWithData,
  resetUi,
} from "./test/fixtures.tsx";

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
  searchPanelOpen: false,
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
];

describe("provider capabilities: the client shows no surface for an absent capability", () => {
  beforeEach(() => {
    resetUi({ booted: true, pr: fixtureRef, routeSettled: true });
  });
  afterEach(() => {
    cleanup();
    queryClient.clear();
  });

  for (const row of ROWS) {
    it(`${row.capability} off: its surface is absent`, async () => {
      await row.render(capabilitiesWithout(row.capability));
      expect(row.surface()).toEqual([]);
      if (row.commands) expect(listed(row.commands.query, row.commands.ids)).toEqual([]);
      if (row.run) expect(row.run()).toBe(false);
    });

    it(`${row.capability} on (GitHub): the same render shows it`, async () => {
      await row.render(GITHUB_CAPABILITIES);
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
            if (url.endsWith("/review/comments") && init?.method === "POST") {
              const body: unknown = JSON.parse(typeof init.body === "string" ? init.body : "{}");
              modes.push(typeof body === "object" && body !== null && "mode" in body && body.mode);
            }
            return Promise.resolve(makeReviewResponse(makeReview()));
          }),
        );
        const capabilities = offered ? GITHUB_CAPABILITIES : capabilitiesWithout("batchedReview");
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
      const capabilities = offered ? GITHUB_CAPABILITIES : capabilitiesWithout("batchedReview");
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
