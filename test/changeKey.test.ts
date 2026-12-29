// The key a change is held under wherever changes of different hosts or providers can meet
// (`changeKey`): the same `owner/repo#n` on two hosts is two changes.

import { test } from "node:test";
import assert from "node:assert/strict";
import {
  changeKey,
  changeName,
  githubChangeRef,
  locatorOf,
  locatorOfKey,
} from "../src/providers/dispatch.ts";
import { isLocalProviderName } from "../src/providers/localLocator.ts";
import { nextChecksRevision, nextReviewRevision } from "../src/processStamps.ts";
import { testChangeId } from "./helpers/localProvider.ts";

const REF = { owner: "Octo", repo: "Smoke", number: 1 };

void test("the same owner/repo#n on two hosts has two keys", () => {
  assert.equal(changeKey(githubChangeRef("github.com", REF)), "github:github.com:octo/smoke#1");
  assert.equal(changeKey(githubChangeRef("GHE.example", REF)), "github:ghe.example:octo/smoke#1");
  // One host has one spelling, so one change has one key.
  assert.equal(
    changeKey(githubChangeRef("www.github.com", REF)),
    changeKey(githubChangeRef("github.com", REF)),
  );
});

void test("a change numbered 0 still has a key", () => {
  // A commit's scope belongs to its repo: no locator names it, and its events and stamps do.
  assert.equal(
    changeKey(githubChangeRef("github.com", { ...REF, number: 0 })),
    "github:github.com:octo/smoke#0",
  );
});

void test("a local change's key is its locator, and no local provider may be registered as github", async () => {
  assert.equal(changeKey(await testChangeId("smoke", 1)), "testlocal:local:smoke#1");
  assert.equal(isLocalProviderName("github"), false);
});

void test("a key tells its change's locator, or that it has none", async () => {
  for (const change of [
    githubChangeRef("github.com", REF),
    githubChangeRef("GHE.example:8443", REF),
    await testChangeId("smoke", 1),
  ]) {
    assert.equal(locatorOfKey(changeKey(change)), locatorOf(change));
  }
  assert.equal(locatorOfKey(changeKey(githubChangeRef("github.com", { ...REF, number: 0 }))), null);
});

void test("a message names a change without its host", async () => {
  assert.equal(changeName(githubChangeRef("ghe.example", REF)), "octo/smoke#1");
  assert.equal(changeName(await testChangeId("smoke", 1)), "testlocal:local:smoke#1");
});

void test("checks and review revisions are counted per host", () => {
  const ref = { owner: "octo", repo: "counted-per-host", number: 1 };
  const here = githubChangeRef("github.com", ref);
  const there = githubChangeRef("ghe.example", ref);
  for (const next of [nextReviewRevision, nextChecksRevision]) {
    assert.deepEqual([next(here), next(here), next(there), next(here)], [1, 2, 1, 3]);
  }
});
