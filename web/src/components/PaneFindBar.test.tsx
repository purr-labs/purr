import { render, screen } from "@testing-library/react";
import { plainQuery } from "@purr/search-query";
import { expect, it } from "vitest";

import { createPaneFind, MAX_FIND_MATCHES, type PaneFindSnapshot } from "../lib/paneFind.ts";
import { PaneFindBar } from "./PaneFindBar.tsx";

const match = { item: "a", block: 0, span: { start: 0, end: 1 } };

it.each<[string, number, number, boolean]>([
  ["2 of 12345", 1, 12_345, false],
  ["1 of 10,000+", 0, MAX_FIND_MATCHES, true],
  ["9,999 of 10,000+", 9_998, MAX_FIND_MATCHES, true],
  ["10,000+ of 10,000+", MAX_FIND_MATCHES, MAX_FIND_MATCHES + 1, true],
])("counts %s", (text, current, length, capped) => {
  const find = createPaneFind({ blocks: () => [], touches: () => true, opensOnOthers: true });
  const query = plainQuery("a");
  const matches = Array.from({ length }, () => match);
  const snapshot: PaneFindSnapshot = {
    ...find.getSnapshot(),
    open: true,
    query,
    answered: query,
    matches,
    current,
    capped,
  };
  render(
    <PaneFindBar
      find={{ ...find, getSnapshot: () => snapshot }}
      label="Find"
      onClose={() => {}}
      onHeight={() => {}}
    />,
  );
  expect(screen.getByRole("search").textContent).toContain(text);
});
