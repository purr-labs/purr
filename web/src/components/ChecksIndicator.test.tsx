import { describe, expect, it } from "vitest";
import { act, fireEvent, render as rtlRender, screen } from "@testing-library/react";
import { QueryClientProvider } from "@tanstack/react-query";
import type { ReactElement } from "react";
import type {
  CheckAnnotationsPayload,
  CheckStatusPayload,
  ChecksRollupPayload,
} from "@purr/api-types";

import { queryClient } from "../queryClient.ts";
import { useUi } from "../store.ts";
import { ChecksIndicator } from "./ChecksIndicator.tsx";
import { sessionQuery } from "../queries/session.ts";
import { makeSession, testRef } from "../test/fixtures.tsx";
import { iconText } from "../test/iconText.ts";

const render = (ui: ReactElement) =>
  rtlRender(<QueryClientProvider client={queryClient}>{ui}</QueryClientProvider>);

const check = (overrides: Partial<CheckStatusPayload> = {}): CheckStatusPayload => {
  const name = overrides.name ?? "build";
  const workflowName = overrides.workflowName ?? null;
  return {
    name,
    checkKey: overrides.checkKey ?? `${workflowName ?? ""}\u0000${name}`,
    workflowName,
    status: "COMPLETED",
    conclusion: "SUCCESS",
    url: "https://github.com/octo/widgets/actions/runs/1",
    startedAt: "2026-08-31T00:00:00Z",
    completedAt: "2026-08-31T00:01:00Z",
    ...overrides,
  };
};

/** The chip itself (not its text), for hover/focus events. */
const findChip = (container: HTMLElement): HTMLElement => {
  const chip = container.querySelector<HTMLElement>("[data-checks-chip]");
  if (!chip) throw new Error("checks chip not found");
  return chip;
};

describe("ChecksIndicator", () => {
  it("renders nothing for an empty rollup ('none')", () => {
    const rollup: ChecksRollupPayload = { overall: "none", checks: [] };
    const { container } = render(<ChecksIndicator rollup={rollup} />);
    expect(container.querySelector("[data-checks-chip]")).toBeNull();
  });

  it("shows a green check-mark with the total count when everything passed", () => {
    const rollup: ChecksRollupPayload = {
      overall: "success",
      checks: [check(), check({ name: "lint" })],
    };
    const { container } = render(<ChecksIndicator rollup={rollup} />);
    const chip = findChip(container);
    expect(iconText(chip)).toBe("[circle-check]2");
    expect(chip.getAttribute("data-status")).toBe("success");
  });

  it("shows a red X with the failing count when any check failed", () => {
    const rollup: ChecksRollupPayload = {
      overall: "failure",
      checks: [check(), check({ name: "lint", conclusion: "FAILURE" })],
    };
    const { container } = render(<ChecksIndicator rollup={rollup} />);
    const chip = findChip(container);
    expect(iconText(chip)).toBe("[circle-x]1");
    expect(chip.getAttribute("data-status")).toBe("failure");
  });

  it("shows a running dot with the in-progress count while nothing has failed yet", () => {
    const rollup: ChecksRollupPayload = {
      overall: "running",
      checks: [
        check(),
        check({ name: "slow", status: "IN_PROGRESS", conclusion: null, completedAt: null }),
      ],
    };
    const { container } = render(<ChecksIndicator rollup={rollup} />);
    const chip = findChip(container);
    expect(iconText(chip)).toBe("[loader-circle]1");
    expect(chip.getAttribute("data-status")).toBe("running");
  });

  it("does not render the popover until hovered or focused", () => {
    const rollup: ChecksRollupPayload = { overall: "success", checks: [check()] };
    render(<ChecksIndicator rollup={rollup} />);
    expect(screen.queryByRole("tooltip")).toBeNull();
  });

  it("lists every check by name with a link to its GitHub URL, on hover", () => {
    const rollup: ChecksRollupPayload = {
      overall: "failure",
      checks: [check(), check({ name: "lint", conclusion: "FAILURE", url: "https://x/runs/2" })],
    };
    const { container } = render(<ChecksIndicator rollup={rollup} />);
    fireEvent.mouseEnter(findChip(container));
    const popover = screen.getByRole("tooltip");
    const links = popover.querySelectorAll<HTMLAnchorElement>("a[data-check-name]");
    expect(links).toHaveLength(2);
    expect(links[0]!.textContent).toBe("build");
    expect(links[0]!.href).toBe("https://github.com/octo/widgets/actions/runs/1");
    expect(links[0]!.target).toBe("_blank");
    expect(links[1]!.textContent).toBe("lint");
    expect(links[1]!.href).toBe("https://x/runs/2");
  });

  it("renders a check with no URL as plain text, not a link", () => {
    const rollup: ChecksRollupPayload = { overall: "success", checks: [check({ url: null })] };
    const { container } = render(<ChecksIndicator rollup={rollup} />);
    fireEvent.mouseEnter(findChip(container));
    const popover = screen.getByRole("tooltip");
    expect(popover.querySelector("a")).toBeNull();
    expect(popover.textContent).toContain("build");
  });

  it("shows a still-running check's duration as 'running…'", () => {
    const rollup: ChecksRollupPayload = {
      overall: "running",
      checks: [check({ status: "IN_PROGRESS", conclusion: null, completedAt: null })],
    };
    const { container } = render(<ChecksIndicator rollup={rollup} />);
    fireEvent.mouseEnter(findChip(container));
    expect(screen.getByRole("tooltip").textContent).toContain("running…");
  });

  it("shows a completed check's elapsed duration", () => {
    const rollup: ChecksRollupPayload = {
      overall: "success",
      checks: [check({ startedAt: "2026-08-31T00:00:00Z", completedAt: "2026-08-31T00:00:45Z" })],
    };
    const { container } = render(<ChecksIndicator rollup={rollup} />);
    fireEvent.mouseEnter(findChip(container));
    expect(screen.getByRole("tooltip").textContent).toContain("45s");
  });

  it("dismisses the popover on mouse leave", () => {
    const rollup: ChecksRollupPayload = { overall: "success", checks: [check()] };
    const { container } = render(<ChecksIndicator rollup={rollup} />);
    const chip = findChip(container);
    fireEvent.mouseEnter(chip);
    expect(screen.getByRole("tooltip")).toBeTruthy();
    fireEvent.mouseLeave(chip);
    expect(screen.queryByRole("tooltip")).toBeNull();
  });

  it("is keyboard-focusable and shows the popover on focus", () => {
    const rollup: ChecksRollupPayload = { overall: "success", checks: [check()] };
    const { container } = render(<ChecksIndicator rollup={rollup} />);
    const chip = findChip(container);
    expect(chip.tabIndex).toBe(0);
    fireEvent.focus(chip);
    expect(screen.getByRole("tooltip")).toBeTruthy();
    fireEvent.blur(chip);
    expect(screen.queryByRole("tooltip")).toBeNull();
  });

  it("Escape does not steal focus from an unrelated textarea when this popover was only HOVER-opened, never focused (R1, adversarial review)", () => {
    // R1: `closeAndRefocusTrigger` used to call `.focus()` on the chip
    // UNCONDITIONALLY on Escape — correct for the common case (focus was
    // already somewhere inside this widget), wrong here: the chip only
    // opened via a resting hover, focus was never inside it at all, and a
    // hover-opened tooltip becomes the topmost dismissible the instant the
    // user presses Escape for an entirely unrelated reason (e.g. to cancel
    // out of a comment box they're typing in). Real `.focus()`/dispatch,
    // not `fireEvent.focus`, which never moves `document.activeElement`.
    const rollup: ChecksRollupPayload = { overall: "success", checks: [check()] };
    const { container } = render(<ChecksIndicator rollup={rollup} />);
    const chip = findChip(container);

    const textarea = document.createElement("textarea");
    document.body.appendChild(textarea);
    act(() => {
      textarea.focus();
    });
    expect(document.activeElement).toBe(textarea);

    fireEvent.mouseEnter(chip);
    expect(screen.getByRole("tooltip")).toBeTruthy();
    expect(document.activeElement).toBe(textarea);

    act(() => {
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", cancelable: true }));
    });

    expect(screen.queryByRole("tooltip")).toBeNull();
    expect(document.activeElement).toBe(textarea);
    textarea.remove();
  });

  it("never loads a rooted /api image in a check summary as written", () => {
    const ref = testRef(1, { repoPath: "o/r" });
    useUi.setState({ pr: ref, routeSettled: true });
    // The raw route is snapshot-bound, so the resolver needs the loaded pin.
    queryClient.setQueryData(sessionQuery(ref).queryKey, makeSession({ snapshotId: "snap-1" }));
    const checkItem = check({ name: "test-run", checkKey: "test-run" });
    const rollup: ChecksRollupPayload = { overall: "failure", checks: [checkItem] };
    const annotationsData: CheckAnnotationsPayload = {
      scope: "head",
      view: "head0000",
      head: "head0000",
      items: [],
      runs: [
        {
          checkKey: "test-run",
          checkName: "test-run",
          workflowName: null,
          checkUrl: "https://github.com/o/r/actions/runs/1",
          conclusion: "FAILURE",
          title: null,
          summary: '<img src="/api/pr/o/r/1/history?path=x">',
          text: null,
          annotationCount: 0,
        },
      ],
      truncated: [],
      loading: false,
    };
    const { container } = render(
      <ChecksIndicator rollup={rollup} annotationsData={annotationsData} />,
    );
    fireEvent.mouseEnter(findChip(container));
    const img = container.querySelector<HTMLImageElement>("img");
    expect(img).not.toBeNull();
    const src = img?.getAttribute("src");
    // A rooted URL is the server's to judge (purr's own origin: blocked), never loaded as written.
    expect(src).toBeNull();
  });

  it("a footnote click in a check summary stays in the summary: no hash change, the PR stays open", () => {
    const ref = testRef(1, { repoPath: "o/r" });
    useUi.setState({ pr: ref, routeSettled: true });
    queryClient.setQueryData(sessionQuery(ref).queryKey, makeSession({ snapshotId: "snap-1" }));
    const checkItem = check({ name: "test-run", checkKey: "test-run" });
    const rollup: ChecksRollupPayload = { overall: "failure", checks: [checkItem] };
    const annotationsData: CheckAnnotationsPayload = {
      scope: "head",
      view: "head0000",
      head: "head0000",
      items: [],
      runs: [
        {
          checkKey: "test-run",
          checkName: "test-run",
          workflowName: null,
          checkUrl: "https://github.com/o/r/actions/runs/1",
          conclusion: "FAILURE",
          title: null,
          summary: "see[^1]\n\n[^1]: the note",
          text: null,
          annotationCount: 0,
        },
      ],
      truncated: [],
      loading: false,
    };
    const { container } = render(
      <ChecksIndicator rollup={rollup} annotationsData={annotationsData} />,
    );
    fireEvent.mouseEnter(findChip(container));
    window.location.hash = "";
    const before = useUi.getState();
    const link = container.ownerDocument.querySelector("sup a")!;
    expect(fireEvent.click(link)).toBe(false); // preventDefault was called
    expect(window.location.hash).toBe("");
    expect(useUi.getState()).toBe(before);
  });
});
