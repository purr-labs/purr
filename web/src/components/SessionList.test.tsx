import { beforeEach, describe, expect, it } from "vitest";
import { render, screen, fireEvent } from "@testing-library/react";
import type { PrRefPayload } from "@purr/api-types";

import { resetUi } from "../test/fixtures.tsx";
import { useUi } from "../store.ts";
import { SessionList } from "./SessionList.tsx";

const prA: PrRefPayload = { owner: "octo", repo: "purr", number: 7 };
const prB: PrRefPayload = { owner: "octo", repo: "widgets", number: 42 };

describe("SessionList", () => {
  beforeEach(() => resetUi({ pr: null, tabs: [], lastReviewRef: null, identities: {} }));

  it("renders null when tabs is empty", () => {
    const { container } = render(<SessionList />);
    expect(container.firstChild).toBeNull();
    expect(container.querySelector(".session-list")).toBeNull();
  });

  it("renders the Open sessions band with heading showing the count", () => {
    resetUi({
      pr: null,
      tabs: [prA, prB],
      identities: {
        "octo/purr#7": { title: "Add widgets", asOf: "2026-09-01T00:00:00Z" },
        "octo/widgets#42": { title: "Teach widget to purr", asOf: "2026-09-01T00:00:00Z" },
      },
    });

    const { container } = render(<SessionList />);
    expect(container.querySelector(".session-list")).toBeDefined();
    expect(screen.getByRole("heading", { name: "Open sessions (2)" })).toBeDefined();
    expect(screen.getByText("octo/purr#7")).toBeDefined();
    expect(screen.getByText("Add widgets")).toBeDefined();
    expect(screen.getByText("octo/widgets#42")).toBeDefined();
    expect(screen.getByText("Teach widget to purr")).toBeDefined();
  });

  it("clicking a row activates that session and restores review", () => {
    resetUi({
      pr: null,
      tabs: [prA],
      identities: {
        "octo/purr#7": { title: "Add widgets", asOf: "2026-09-01T00:00:00Z" },
      },
    });

    render(<SessionList />);
    expect(useUi.getState().pr).toBeNull();

    const row = screen.getByRole("button", { name: /octo\/purr#7/i });
    fireEvent.click(row);

    expect(useUi.getState().pr).toEqual(prA);
    expect(useUi.getState().lastReviewRef).toEqual(prA);
  });
});
