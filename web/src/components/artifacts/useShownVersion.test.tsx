// The version swap's own timing: the panel's tests cover what the reader shows around it.

import { useDeferredValue, useEffect, useLayoutEffect, useState, type ReactNode } from "react";
import { expect, it } from "vitest";
import { act, render, screen } from "@testing-library/react";
import { makeArtifactVersion } from "../../test/fixtures.tsx";
import { useShownVersion } from "./useShownVersion.ts";

const version = (fingerprint: string) => makeArtifactVersion({ fingerprint });

it("a newer step taken while a swap is pending wins: the superseded version never commits", async () => {
  const committed: string[] = [];
  let step = (_fingerprint: string): void => {};
  let steppedWhilePending = false;
  const Host = (): ReactNode => {
    const [current, setCurrent] = useState(version("one"));
    step = (fingerprint) => setCurrent(version(fingerprint));
    const shown = useShownVersion("art1", current).fingerprint;
    useLayoutEffect(() => {
      committed.push(shown);
    }, [shown]);
    // Declared after the hook, on the same deferred value: this runs right after the hook's own
    // effect has scheduled the swap to "two", and before that swap renders.
    const deferred = useDeferredValue(current).fingerprint;
    useEffect(() => {
      if (deferred !== "two" || steppedWhilePending) return;
      steppedWhilePending = true;
      expect(shown).toBe("one");
      step("three");
    }, [deferred, shown]);
    return <p>{shown}</p>;
  };
  render(<Host />);
  await act(async () => {
    step("two");
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  expect(steppedWhilePending).toBe(true);
  expect(screen.getByText("three")).toBeTruthy();
  expect(committed).toEqual(["one", "three"]);
});
