// Test-only (readerPlace.browser.test.ts builds it as the `purrPlaceTest` script): a pane of plain
// rows under the diff's own sticky headers, held by `useReaderPlace` as `DiffPane` holds its own.

import { useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";

import { paneApi } from "../navRegistry.ts";
import { captureContextAnchors, SECTION_HEAD_ATTRIBUTE } from "./panels.ts";
import { useReaderPlace } from "./useReaderPlace.ts";
import { restoreAnchor } from "./visitList.ts";

export interface TestRow {
  readonly line: number;
  readonly height: number;
}

export interface TestDocument {
  /** Null for a file on its own; else the paths of a folder's sections. */
  readonly sections: readonly string[] | null;
  readonly toolbar?: boolean;
  /** Sections that show no rows (an image, one still loading, a collapsed file: 0), by height. */
  readonly rowless?: Readonly<Record<string, number>>;
  /** Each section's hunks; no `head` for rows with none that sticks. */
  readonly hunks: readonly { readonly head: boolean; readonly rows: readonly TestRow[] }[];
}

const HEAD_PX = 37;
const TOOLBAR_PX = 36;

const Rows = ({ doc, top }: { doc: TestDocument; top: number }): ReactNode => (
  <>
    {doc.toolbar && (
      <div
        data-rendered-raw-toolbar=""
        style={{ position: "sticky", top, height: TOOLBAR_PX, zIndex: 6, background: "white" }}
      />
    )}
    <div className="diff-table-wrap">
      <table className="diff-table" style={{ width: "100%" }}>
        {doc.hunks.map((hunk) => (
          <tbody key={hunk.rows[0]!.line}>
            {hunk.head && (
              <tr className="hunk-head" data-hunk-head="">
                <td>@@</td>
              </tr>
            )}
            {hunk.rows.map(({ line, height }) => (
              <tr key={line} data-right-key={`RIGHT:${line}`} data-left-key={`LEFT:${line}`}>
                <td style={{ height, padding: 0, lineHeight: "10px" }}>{line}</td>
              </tr>
            ))}
          </tbody>
        ))}
      </table>
    </div>
  </>
);

let restored = false;
let show: (doc: TestDocument) => void = () => {};
const pane = (): HTMLElement => document.querySelector<HTMLElement>("[data-diff-root]")!;

const Pane = ({ first }: { first: TestDocument }): ReactNode => {
  const container = useRef<HTMLDivElement>(null);
  const [doc, setDoc] = useState(first);
  show = (next) => flushSync(() => setDoc(next));
  const reader = useReaderPlace({
    container,
    active: true,
    focusLine: null,
    focusSectionPath: null,
    memoryKey: "test|main",
    scrollSlot: "test|main|slot",
    hasContent: true,
    documentKey: "test",
    onRestored: () => {
      restored = true;
    },
  });
  const shown = useRef(doc);
  useLayoutEffect(() => {
    if (shown.current === doc) return;
    shown.current = doc;
    reader.hold(600);
  }, [doc, reader]);
  return (
    <div
      ref={container}
      className="diff"
      data-diff-root=""
      onScroll={(event) => reader.onScroll(event.currentTarget.scrollTop)}
      style={{ height: 400, overflow: "auto", position: "relative", overflowAnchor: "none" }}
    >
      <div>
        {doc.sections === null ? (
          <Rows doc={doc} top={0} />
        ) : (
          doc.sections.map((path) => (
            <section key={path} className="file-section" data-section-path={path}>
              <header
                {...{ [SECTION_HEAD_ATTRIBUTE]: "" }}
                style={{
                  position: "sticky",
                  top: 0,
                  height: HEAD_PX,
                  zIndex: 7,
                  background: "white",
                }}
              />
              {doc.rowless?.[path] === undefined ? (
                <Rows doc={doc} top={HEAD_PX} />
              ) : (
                <div style={{ height: doc.rowless[path] }} />
              )}
            </section>
          ))
        )}
      </div>
    </div>
  );
};

export const mount = (doc: TestDocument): void => {
  document.body.replaceChildren(document.createElement("div"));
  createRoot(document.body.firstElementChild!).render(<Pane first={doc} />);
};

export const frames = async (count: number): Promise<void> => {
  for (let i = 0; i < count; i++) await new Promise((resolve) => requestAnimationFrame(resolve));
};

export const change = async (doc: TestDocument): Promise<void> => {
  show(doc);
  await frames(8);
};

/** Where the browser puts each section's header, from the pane's top. */
export const headers = (): Record<string, number> => {
  const top = pane().getBoundingClientRect().top;
  return Object.fromEntries(
    [...document.querySelectorAll("[data-section-path]")].map((section) => [
      section.getAttribute("data-section-path")!,
      section.getBoundingClientRect().top - top,
    ]),
  );
};

/**
 * Back: leaves this place for the document's start, and has the pane restore it (in `next`, where
 * the document changed meanwhile). The row it was asked for, and whether it says it got there.
 */
export const leaveAndReturn = async (
  next?: TestDocument,
): Promise<{ row: string | null; restored: boolean }> => {
  const api = paneApi("test|main")!;
  const context = api.capture!()!;
  const anchor = restoreAnchor(context);
  pane().scrollTop = 0;
  await frames(3);
  if (!anchor) return { row: null, restored: false };
  if (next) {
    await change(next);
    pane().scrollTop = 0;
    await frames(3);
  }
  restored = false;
  const place = {
    kind: "anchored" as const,
    scope: "pr",
    panelId: "main",
    dir: "",
    path: anchor.sectionPath ?? "",
    revs: { left: "l", right: "r" },
    context,
    anchor,
  };
  api.restore!({ prTab: "test", panelId: "main", place, token: {}, id: {} });
  await frames(8);
  return { row: anchor.kind === "thread" ? anchor.id : anchor.key, restored };
};

/** The first row the pane shows whole, asked of the browser: what is painted at each of its edges. */
export const firstWhole = (): { key: string; section: string | null; top: number } | null => {
  const box = pane().getBoundingClientRect();
  const at = (y: number): Element | null =>
    document.elementFromPoint(box.left + 20, y)?.closest("tr[data-right-key]") ?? null;
  for (let y = box.top + 0.5; y < box.bottom; y += 1) {
    const row = at(y);
    if (!row) continue;
    const rect = row.getBoundingClientRect();
    if (at(rect.top + 1) !== row || at(rect.bottom - 1) !== row) continue;
    return {
      key: row.getAttribute("data-right-key")!,
      section: row.closest("[data-section-path]")?.getAttribute("data-section-path") ?? null,
      top: rect.top - box.top,
    };
  }
  return null;
};

/** What a capture says the reader's row is, and how many boxes it measured to say so. */
export const captured = (): {
  key: string;
  section: string | null;
  top: number;
  reads: number;
} | null => {
  // oxlint-disable-next-line typescript/unbound-method -- called on each element below
  const real = Element.prototype.getBoundingClientRect;
  let reads = 0;
  Element.prototype.getBoundingClientRect = function counted(this: Element) {
    reads += 1;
    return real.call(this);
  };
  try {
    const anchor = captureContextAnchors(pane(), null).anchors[0];
    return anchor
      ? { key: anchor.key, section: anchor.sectionPath, top: anchor.offsetTop, reads }
      : null;
  } finally {
    Element.prototype.getBoundingClientRect = real;
  }
};
