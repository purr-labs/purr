// One table row per provider capability, the client half: with the capability off in the
// server's answer, its surface is absent (found by role or label), and with it on (GitHub)
// the same render shows it. The server half is `test/capabilityGates.test.ts`.

import { cleanup, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { ReactNode } from "react";
import type {
  CheckAnnotationsPayload,
  ProviderCapabilities,
  ProviderCapability,
} from "@purr/api-types";
import { ConversationPane } from "./components/ConversationPane.tsx";
import { Reactions } from "./components/DiffPane.tsx";
import { useCheckAnnotations } from "./queries/checkAnnotations.ts";
import {
  GITHUB_CAPABILITIES,
  emptyAnnotations,
  capabilitiesWithout,
  fixtureRef,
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
}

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
];

describe("provider capabilities: the client shows no surface for an absent capability", () => {
  beforeEach(() => {
    resetUi({ booted: true, pr: fixtureRef, routeSettled: true });
  });
  afterEach(() => {
    cleanup();
  });

  for (const row of ROWS) {
    it(`${row.capability} off: its surface is absent`, async () => {
      await row.render(capabilitiesWithout(row.capability));
      expect(row.surface()).toEqual([]);
    });

    it(`${row.capability} on (GitHub): the same render shows it`, async () => {
      await row.render(GITHUB_CAPABILITIES);
      expect(row.surface().length).toBeGreaterThan(0);
    });
  }
});
