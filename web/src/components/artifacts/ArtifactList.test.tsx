// The list's busy state (another commit's answer standing in) lives on its container: toggling it
// alone re-renders no row, so a commit step's urgent commit doesn't touch the rows (spec §7).

import { afterEach, describe, expect, it, vi } from "vitest";
import { act, render, screen, waitFor } from "@testing-library/react";
import { QueryClient } from "@tanstack/react-query";

import {
  fixtureRef,
  makeArtifact,
  makeArtifactVersion,
  makeArtifactsPayload,
  makeAuth,
  renderWithData,
  resetUi,
} from "../../test/fixtures.tsx";
import { authKey } from "../../queries/keys.ts";
import { useUi } from "../../store.ts";
import { ArtifactList } from "./ArtifactList.tsx";
import { ArtifactsPanel } from "./ArtifactsPanel.tsx";

/** How many times a row's `ListRow` has rendered. */
const rowRenders = vi.hoisted(() => ({ count: 0 }));

vi.mock("@/ui", async (importOriginal) => {
  const ui = await importOriginal<typeof import("@/ui")>();
  const react = await import("react");
  const CountedListRow = (props: Parameters<typeof ui.ListRow>[0]): React.ReactNode => {
    rowRenders.count++;
    return react.createElement(ui.ListRow, props);
  };
  return { ...ui, ListRow: CountedListRow };
});

describe("ArtifactList", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    rowRenders.count = 0;
  });

  it("a commit step whose list is pending re-renders no row (the panel's callbacks are stable)", async () => {
    resetUi({ pr: fixtureRef, booted: true, scope: "head" });
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: Infinity, gcTime: Infinity } },
    });
    client.setQueryData(authKey(), makeAuth());
    vi.stubGlobal(
      "fetch",
      vi.fn(() => new Promise<never>(() => {})),
    );
    const list = makeArtifactsPayload([
      makeArtifact({ key: "a", number: 1, selected: makeArtifactVersion({ title: "One" }) }),
      makeArtifact({ key: "b", number: 2, selected: makeArtifactVersion({ title: "Two" }) }),
    ]);
    renderWithData(<ArtifactsPanel />, { client, artifacts: { byScope: { head: list } } });
    const group = await screen.findByRole("group", { name: "Artifact list" });
    const before = rowRenders.count;

    act(() => useUi.setState({ scope: "c2c2c2c".padEnd(40, "0") }));
    await waitFor(() => expect(group.getAttribute("aria-busy")).toBe("true"));
    expect(rowRenders.count).toBe(before);
  });

  it("toggling busy alone re-renders no row; the container carries it", () => {
    const payload = makeArtifactsPayload([
      makeArtifact({ key: "a", number: 1, selected: makeArtifactVersion({ title: "One" }) }),
      makeArtifact({ key: "b", number: 2, selected: makeArtifactVersion({ title: "Two" }) }),
    ]);
    const onOpen = vi.fn();
    const view = render(<ArtifactList payload={payload} stale openKey="a" onOpen={onOpen} />);
    const list = screen.getByRole("group", { name: "Artifact list" });
    expect(list.getAttribute("aria-busy")).toBe("true");
    const before = rowRenders.count;
    expect(before).toBe(2);

    view.rerender(<ArtifactList payload={payload} stale={false} openKey="a" onOpen={onOpen} />);
    expect(list.getAttribute("aria-busy")).toBeNull();
    expect(rowRenders.count).toBe(before);

    // A row's own props still re-render it.
    view.rerender(<ArtifactList payload={payload} stale={false} openKey="b" onOpen={onOpen} />);
    expect(rowRenders.count).toBe(before + 2);
  });
});
