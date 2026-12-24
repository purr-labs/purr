import { expect, it } from "vitest";

import { freeLineDraftKey, lineDraftKey, parseDraftKey } from "./drafts.ts";

it.each([
  lineDraftKey("src/a|b.ts", "RIGHT", 12),
  lineDraftKey("src/a.ts", "LEFT", 12, 9),
  lineDraftKey("src/a.ts", "RIGHT", 12, 9, "LEFT"),
])("gives %s a second key of the same anchor", (key) => {
  expect(freeLineDraftKey(key, {})).toBe(key);
  const second = freeLineDraftKey(key, { [key]: "a" });
  const third = freeLineDraftKey(key, { [key]: "a", [second]: "b" });
  expect(new Set([key, second, third]).size).toBe(3);
  for (const other of [second, third]) {
    expect(parseDraftKey(other)).toEqual({ ...parseDraftKey(key), key: other });
  }
});
