import { describe, expect, it, vi } from "vitest";
import { fireEvent, screen, waitFor } from "@testing-library/react";
import type { BlobPayload } from "@purr/api-types";

import { makeSession, renderWithData, resetUi } from "../test/fixtures.tsx";
import { openBlobPanel, useUi } from "../store.ts";
import { BlobPane } from "./BlobPane.tsx";

const session = makeSession({
  repo: "octo/purr",
  base: "base-sha",
  head: "head-sha",
});

const blobData: BlobPayload = {
  owner: "octo",
  repo: "purr",
  rev: "c1oid00000000000000000000000000000000000",
  oid: "c1oid00000000000000000000000000000000000",
  path: "src/widget.ts",
  content: "const a = 1;\nconst b = 2;\nconst c = 3;\n",
  lines: ["const a = 1;", "const b = 2;", "const c = 3;"],
  totalLines: 3,
  binary: false,
  size: 39,
};

describe("BlobPane", () => {
  it("renders the historical file lines and line numbers", async () => {
    resetUi({ pr: { owner: "octo", repo: "purr", number: 1 } });
    const panelId = openBlobPanel("src/widget.ts", blobData.rev, 2);

    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({
        status: 200,
        ok: true,
        json: async () => blobData,
      }),
    );

    renderWithData(<BlobPane panelId={panelId} />, { session });

    await waitFor(() => expect(screen.queryByRole("table")).toBeTruthy());
    expect(screen.getByText("src/widget.ts")).toBeTruthy();
    expect(screen.getByText("@c1oid00")).toBeTruthy();
    expect(screen.getByText((_content, node) => node?.textContent === "const a = 1;")).toBeTruthy();
    expect(screen.getByText((_content, node) => node?.textContent === "const b = 2;")).toBeTruthy();
    expect(screen.getByText((_content, node) => node?.textContent === "const c = 3;")).toBeTruthy();
  });

  it("offers 'Commit changes' button that opens the commit session", async () => {
    resetUi({ pr: { owner: "octo", repo: "purr", number: 1 } });
    const panelId = openBlobPanel("src/widget.ts", blobData.rev, 2);

    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({
        status: 200,
        ok: true,
        json: async () => blobData,
      }),
    );

    renderWithData(<BlobPane panelId={panelId} />, { session });

    await waitFor(() => expect(screen.queryByRole("table")).toBeTruthy());
    const commitBtn = screen.getByRole("button", { name: "View commit changes" });
    expect(commitBtn).toBeTruthy();
    fireEvent.click(commitBtn);

    expect(useUi.getState().activeCommit?.oid).toBe(blobData.rev);
    expect(useUi.getState().activeCommit?.owner).toBe("octo");
    expect(useUi.getState().activeCommit?.repo).toBe("purr");
  });

  it("handles binary file indication", async () => {
    resetUi({ pr: { owner: "octo", repo: "purr", number: 1 } });
    const panelId = openBlobPanel("src/logo.png", blobData.rev);

    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({
        status: 200,
        ok: true,
        json: async () => ({
          ...blobData,
          path: "src/logo.png",
          binary: true,
          lines: [],
        }),
      }),
    );

    renderWithData(<BlobPane panelId={panelId} />, { session });

    await waitFor(() =>
      expect(screen.getByText("Binary file cannot be displayed in text viewer.")).toBeTruthy(),
    );
  });
});
