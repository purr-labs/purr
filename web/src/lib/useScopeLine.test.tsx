import type { BlocksPayload } from "@purr/api-types";
import { QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, render, waitFor } from "@testing-library/react";
import { useRef, type ReactNode } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { blocksKey } from "../queries.ts";
import { queryClient } from "../queryClient.ts";
import { fixtureRef, resetUi } from "../test/fixtures.tsx";
import { NESTED, nestedFile } from "../test/nestedDiff.ts";
import {
  FileBlocksSource,
  PaneBlocksContext,
  useScopeLine,
  type PaneBlocks,
} from "./useScopeLine.ts";

const PATH = "src/a.ts";
const REVS = { left: "base-sha", right: "head-sha" };
const LINES = { left: NESTED.LEFT.lines, right: NESTED.RIGHT.lines };
const answer = (side: "LEFT" | "RIGHT", blocks: BlocksPayload["blocks"]): void =>
  act(() => {
    const isLeft = side === "LEFT";
    const blob = isLeft ? "old-blob" : "new-blob";
    queryClient.setQueryData(blocksKey(fixtureRef, blob, isLeft ? REVS.left : REVS.right, PATH), {
      blob,
      language: "typescript",
      blocks,
    } satisfies BlocksPayload);
  });

let pane: PaneBlocks;
const Pane = ({ children }: { children: ReactNode }): ReactNode => {
  const root = useRef<HTMLDivElement>(null);
  pane = useScopeLine(root, { active: true, path: PATH, dir: null });
  return (
    <div ref={root}>
      <PaneBlocksContext.Provider value={pane}>{children}</PaneBlocksContext.Provider>
    </div>
  );
};

beforeEach(() => {
  vi.stubGlobal("fetch", () => new Promise(() => undefined));
  resetUi({ pr: fixtureRef });
  render(
    <QueryClientProvider client={queryClient}>
      <Pane>
        <FileBlocksSource
          path={PATH}
          file={nestedFile(PATH)}
          revs={REVS}
          highlighted={LINES}
          placeholder={false}
          room={null}
          columns={{ view: "unified", blame: false, moveLane: false }}
        />
      </Pane>
    </QueryClientProvider>,
  );
});
afterEach(() => {
  cleanup();
  queryClient.clear();
  vi.unstubAllGlobals();
});

it("has pins once both sides' blocks are in", async () => {
  answer("RIGHT", NESTED.RIGHT.blocks);
  await waitFor(() => expect(pane.tableOf(PATH, "RIGHT")).not.toBeNull());
  expect(pane.hasPins()).toBe(false);
  expect(pane.pinsOf(PATH, 1)).toBeNull();
  answer("LEFT", NESTED.LEFT.blocks);
  await waitFor(() => expect(pane.hasPins()).toBe(true));
  expect(pane.pinsOf(PATH, 1)!.right!.hiddenCount).toBe(5);
});

it("has pins when one side has no blocks to give, and none when neither has", async () => {
  answer("LEFT", null);
  answer("RIGHT", null);
  await waitFor(() => expect(pane.pinsOf(PATH, 1)).not.toBeNull());
  expect(pane.hasPins()).toBe(false);
  answer("RIGHT", NESTED.RIGHT.blocks);
  await waitFor(() => expect(pane.hasPins()).toBe(true));
  expect(pane.pinsOf(PATH, 1)!.right!.hiddenCount).toBe(5);
});
