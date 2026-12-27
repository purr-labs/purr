import { afterEach, expect, it, vi } from "vitest";
import { act, cleanup, render } from "@testing-library/react";
import { ChunkRecyclerContext, RowChunk } from "./DiffPane.tsx";
import { NO_RECYCLING } from "../lib/chunkRecycler.ts";
import { resetUi } from "../test/fixtures.tsx";
import { useUi } from "../store.ts";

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
        ranges={{ leftMin: 201, leftMax: 250, rightMin: 201, rightMax: 250 }}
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
          ranges={{ leftMin: 201, leftMax: 250, rightMin: 201, rightMax: 250 }}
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
