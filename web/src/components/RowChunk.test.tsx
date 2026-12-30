import { afterEach, expect, it, vi } from "vitest";
import { act, cleanup, render } from "@testing-library/react";
import { ChunkRecyclerContext, RowChunk } from "./DiffPane.tsx";
import { NO_RECYCLING } from "../lib/chunkRecycler.ts";
import { buildChunks } from "../lib/largeDiff.ts";
import { resetUi } from "../test/fixtures.tsx";
import { useUi } from "../store.ts";

/** Lines 201 to 250 on both sides, the last of their hunk's chunks. */
const RANGES = buildChunks([Array.from({ length: 250 }, (_, i) => i + 1)], (line) => ({
  left: line,
  right: line,
})).at(-1)!.ranges;

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

it("focus in one folder section does not mount the same numbered chunk in another", () => {
  vi.stubGlobal(
    "IntersectionObserver",
    class {
      observe(): void {}
      unobserve(): void {}
      disconnect(): void {}
    },
  );
  resetUi({ dir: "src", path: "src/active.ts", focusLine: null, flashLine: null });
  const { container } = render(
    <table>
      <RowChunk
        path="src/other.ts"
        columns={1}
        estimate={1000}
        ranges={RANGES}
        id="other"
        layout="split"
        initiallyMounted={false}
        render={() => (
          <tr data-chunk-mounted="true">
            <td>other file</td>
          </tr>
        )}
      />
    </table>,
  );
  expect(container.querySelector("[data-chunk-mounted]")).toBeNull();
  act(() => useUi.setState({ focusLine: "RIGHT:240" }));
  expect(container.querySelector("[data-chunk-mounted]")).toBeNull();
});

it("says when its rows take the placeholder's place, and not before", () => {
  vi.stubGlobal(
    "IntersectionObserver",
    class {
      observe(): void {}
      unobserve(): void {}
      disconnect(): void {}
    },
  );
  resetUi({ path: "src/a.ts", focusLine: null, flashLine: null });
  const mounted = vi.fn();
  render(
    <ChunkRecyclerContext.Provider value={{ ...NO_RECYCLING, mounted }}>
      <table>
        <RowChunk
          path="src/a.ts"
          columns={1}
          estimate={1000}
          ranges={RANGES}
          id="a"
          layout="split"
          initiallyMounted={false}
          render={() => (
            <tr>
              <td>row</td>
            </tr>
          )}
        />
      </table>
    </ChunkRecyclerContext.Provider>,
  );
  expect(mounted).not.toHaveBeenCalled();
  act(() => useUi.setState({ focusLine: "RIGHT:240" }));
  expect(mounted).toHaveBeenCalledTimes(1);
});
