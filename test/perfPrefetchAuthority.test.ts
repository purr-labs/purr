import { strict as assert } from "node:assert";
import { test } from "node:test";

// @ts-expect-error — a plain .mjs module without types
import { fullPrefetchMatchesObservedView } from "../perf/prefetchAuthority.mjs";

// The memory-tabs scenario injects this same function into the page, so these
// cases exercise the check the browser runs.

const target = { pr: "octo/smoke#101", path: "src/app/mod-00.ts" };

const entry = (
  pin: string,
  context: number,
  { path = target.path, observers = 0, isActive = false, dataArrived = true } = {},
) => ({
  pr: target.pr,
  area: "diff",
  dataArrived,
  observers,
  isActive,
  queryKey: ["pr", target.pr, "diff", pin, "head", path, context, false],
});

const view = (pin: string, extra = {}) => entry(pin, 3, { observers: 1, isActive: true, ...extra });
const prefetch = (pin: string, extra = {}) => entry(pin, 100000, extra);

void test("a full-context prefetch on the observed pin matches", () => {
  assert.equal(fullPrefetchMatchesObservedView([view("A"), prefetch("A")], target), true);
});

void test("a prefetch on another pin does not match", () => {
  assert.equal(fullPrefetchMatchesObservedView([view("A"), prefetch("old")], target), false);
});

void test("a prefetch that is still observed, or has no data, does not match", () => {
  assert.equal(
    fullPrefetchMatchesObservedView([view("A"), prefetch("A", { observers: 1 })], target),
    false,
  );
  assert.equal(
    fullPrefetchMatchesObservedView([view("A"), prefetch("A", { dataArrived: false })], target),
    false,
  );
});

void test("ownership-only and disabled observers are not the observed view", () => {
  const retained = view("old", { observers: 1, isActive: false });
  assert.equal(fullPrefetchMatchesObservedView([retained, prefetch("old")], target), false);
});

void test("an observed view of another file does not choose the pin", () => {
  const otherFile = view("old", { path: "src/app/other.ts" });
  assert.equal(
    fullPrefetchMatchesObservedView([otherFile, view("A"), prefetch("old")], target),
    false,
  );
});

void test("two distinct observed pins are ambiguous and never match", () => {
  assert.equal(
    fullPrefetchMatchesObservedView([view("old"), view("A"), prefetch("old")], target),
    false,
  );
  assert.equal(
    fullPrefetchMatchesObservedView([view("old"), view("A"), prefetch("A")], target),
    false,
  );
});

void test("an observed view shared by UI and ownership observers still counts", () => {
  assert.equal(
    fullPrefetchMatchesObservedView(
      [view("A", { observers: 2, isActive: true }), prefetch("A")],
      target,
    ),
    true,
  );
});
