// The artifact hooks read only while their surface shows, and only for the routed PR.

import { afterEach, describe, expect, it, vi } from "vitest";
import { waitFor } from "@testing-library/react";
import {
  fixtureRef,
  makeArtifact,
  makeArtifactsPayload,
  renderWithData,
  resetUi,
} from "../test/fixtures.tsx";
import { useArtifacts, useArtifactsNewest } from "./artifacts.ts";

const Probe = ({ enabled }: { enabled: boolean }) => {
  const list = useArtifacts("head", enabled);
  const newest = useArtifactsNewest();
  return (
    <p>
      {list.data?.artifacts.length ?? "-"}/{newest.data?.artifacts.length ?? "-"}
    </p>
  );
};

afterEach(() => vi.unstubAllGlobals());

describe("artifact hooks", () => {
  it("reads seeded answers for the routed PR", async () => {
    resetUi({ pr: fixtureRef });
    const fetchSpy = vi.fn(() => Promise.reject(new Error("no network")));
    vi.stubGlobal("fetch", fetchSpy);
    const view = renderWithData(<Probe enabled />, {
      artifacts: {
        newest: makeArtifactsPayload([makeArtifact()]),
        byScope: { head: makeArtifactsPayload([makeArtifact(), makeArtifact({ key: "b" })]) },
      },
    });
    await waitFor(() => expect(view.container.textContent).toBe("2/1"));
  });

  it("the scoped list is not read while its tab is hidden", async () => {
    resetUi({ pr: fixtureRef });
    const urls: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn((input: RequestInfo | URL) => {
        urls.push(String(input instanceof Request ? input.url : input));
        return Promise.reject(new Error("no network"));
      }),
    );
    renderWithData(<Probe enabled={false} />, {
      artifacts: { newest: makeArtifactsPayload([makeArtifact()]) },
    });
    await new Promise((r) => setTimeout(r, 50));
    expect(urls.filter((u) => u.includes("/artifacts?scope="))).toEqual([]);
  });
});
