import { test } from "node:test";
import assert from "node:assert/strict";
import { selectHost } from "../src/account/hostSelection.ts";

void test("selectHost defaults to github.com", () => {
  assert.deepEqual(selectHost({ env: {} }), { host: "github.com" });
});

void test("selectHost uses GH_HOST", () => {
  assert.deepEqual(selectHost({ env: { GH_HOST: "h" } }), { host: "h" });
});

void test("selectHost uses the host of a host-qualified GH_REPO", () => {
  assert.deepEqual(selectHost({ env: { GH_REPO: "h2/o/r" } }), { host: "h2" });
});

void test("selectHost treats an owner/repo GH_REPO as github.com", () => {
  assert.deepEqual(selectHost({ env: { GH_REPO: "o/r" } }), { host: "github.com" });
});

void test("selectHost uses the host of an explicit PR URL", () => {
  assert.deepEqual(selectHost({ env: {}, prUrl: "https://h3/o/r/pull/1" }), { host: "h3" });
});

void test("selectHost refuses GH_HOST and a PR URL naming different hosts", () => {
  const result = selectHost({ env: { GH_HOST: "a" }, prUrl: "https://b/o/r/pull/1" });
  assert.ok("error" in result);
  assert.match(result.error, /\ba\b/);
  assert.match(result.error, /\bb\b/);
});

void test("selectHost accepts GH_HOST and GH_REPO naming the same host", () => {
  assert.deepEqual(selectHost({ env: { GH_HOST: "a", GH_REPO: "a/o/r" } }), { host: "a" });
});

void test("selectHost refuses GH_REPO and a PR URL naming different hosts", () => {
  const result = selectHost({ env: { GH_REPO: "a/o/r" }, prUrl: "https://github.com/o/r/pull/1" });
  assert.ok("error" in result);
});

void test("selectHost compares hosts case-insensitively", () => {
  assert.deepEqual(
    selectHost({ env: { GH_HOST: "GHE.Example" }, prUrl: "https://ghe.example/o/r/pull/1" }),
    {
      host: "ghe.example",
    },
  );
});

void test("selectHost reads the host of a GH_REPO URL in every form gh accepts", () => {
  assert.deepEqual(selectHost({ env: { GH_REPO: "https://ghe.example/o/r" } }), {
    host: "ghe.example",
  });
  assert.deepEqual(selectHost({ env: { GH_REPO: "https://ghe.example/o/r.git" } }), {
    host: "ghe.example",
  });
  assert.deepEqual(selectHost({ env: { GH_REPO: "ssh://git@ghe.example/o/r.git" } }), {
    host: "ghe.example",
  });
  assert.deepEqual(selectHost({ env: { GH_REPO: "git@ghe.example:o/r.git" } }), {
    host: "ghe.example",
  });
  assert.deepEqual(selectHost({ env: { GH_REPO: "ssh://git@ghe.example:22/o/r.git" } }), {
    host: "ghe.example",
  });
});

void test("selectHost refuses a malformed GH_REPO instead of ignoring it", () => {
  for (const bad of ["ghe.example/o/r/", "h//r", "o", "a/b/c/d", "https://ghe.example/o"]) {
    const result = selectHost({ env: { GH_REPO: bad } });
    assert.ok("error" in result, bad);
    assert.match(result.error, /GH_REPO/);
  }
});

void test("selectHost refuses a GH_HOST given as a URL", () => {
  const result = selectHost({ env: { GH_HOST: "https://ghe.example" } });
  assert.ok("error" in result);
  assert.match(result.error, /GH_HOST/);
});

void test("selectHost treats www.github.com as github.com", () => {
  assert.deepEqual(
    selectHost({ env: { GH_HOST: "github.com" }, prUrl: "https://www.github.com/o/r/pull/1" }),
    { host: "github.com" },
  );
});

void test("selectHost keeps ports: a matching port agrees, a different one conflicts", () => {
  assert.deepEqual(
    selectHost({
      env: { GH_HOST: "ghe.example:8443" },
      prUrl: "https://ghe.example:8443/o/r/pull/1",
    }),
    { host: "ghe.example:8443" },
  );
  assert.ok(
    "error" in
      selectHost({ env: { GH_HOST: "ghe.example" }, prUrl: "https://ghe.example:8443/o/r/pull/1" }),
  );
});

void test("selectHost ignores a positional that is not a URL", () => {
  for (const positional of ["123", "o/r#1", "fix-branch"]) {
    assert.deepEqual(
      selectHost({ env: {}, prUrl: positional }),
      { host: "github.com" },
      positional,
    );
  }
});

void test("selectHost trims values and treats an empty GH_HOST as unset", () => {
  assert.deepEqual(selectHost({ env: { GH_HOST: "  ghe.example  " } }), { host: "ghe.example" });
  assert.deepEqual(selectHost({ env: { GH_HOST: "" } }), { host: "github.com" });
});
