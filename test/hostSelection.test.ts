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

void test("selectHost treats an explicit :443 as no port, keeping the selected spelling", () => {
  assert.deepEqual(
    selectHost({ env: { GH_HOST: "ghe.example:443" }, prUrl: "https://ghe.example/o/r/pull/1" }),
    { host: "ghe.example:443" },
  );
  assert.deepEqual(
    selectHost({ env: { GH_HOST: "ghe.example" }, prUrl: "https://ghe.example:443/o/r/pull/1" }),
    { host: "ghe.example" },
  );
  assert.deepEqual(
    selectHost({ env: { GH_HOST: "GHE.example:443", GH_REPO: "ghe.example/o/r" } }),
    { host: "ghe.example:443" },
  );
});

void test("selectHost: a port other than the default still conflicts with none", () => {
  const result = selectHost({
    env: { GH_HOST: "ghe.example:443" },
    prUrl: "https://ghe.example:8443/o/r/pull/1",
  });
  assert.ok("error" in result);
  assert.match(result.error, /ghe\.example:443/);
  assert.match(result.error, /ghe\.example:8443/);
});

void test("selectHost refuses a host with no valid web origin", () => {
  const result = selectHost({ env: { GH_HOST: "ghe.example:99999" } });
  assert.ok("error" in result);
  assert.match(result.error, /GH_HOST/);
  assert.match(result.error, /ghe\.example:99999/);
});

void test("selectHost: :443 spellings that select other API endpoints still conflict", () => {
  // acme.ghe.com is a tenant (API at api.acme.ghe.com); acme.ghe.com:443 is GHES-style
  // (API at /api/v3). github.com's API is api.github.com; github.com:443 is GHES-style too.
  // (A PR URL's own `:443` is gone once parsed, so the explicit spelling comes from
  // GH_HOST or GH_REPO.)
  for (const env of [
    { GH_HOST: "acme.ghe.com:443", GH_REPO: "acme.ghe.com/o/r" },
    { GH_HOST: "acme.ghe.com", GH_REPO: "acme.ghe.com:443/o/r" },
    { GH_HOST: "github.com:443", GH_REPO: "github.com/o/r" },
    { GH_HOST: "github.com", GH_REPO: "github.com:443/o/r" },
  ]) {
    const result = selectHost({ env });
    assert.ok("error" in result, JSON.stringify(env));
  }
  for (const [ghHost, url] of [
    ["acme.ghe.com:443", "https://acme.ghe.com/o/r/pull/1"],
    ["github.com:443", "https://github.com/o/r/pull/1"],
  ] as const) {
    const result = selectHost({ env: { GH_HOST: ghHost }, prUrl: url });
    assert.ok("error" in result, `${ghHost} vs ${url}`);
  }
});

void test("selectHost keeps a PR URL's port as written: :443 is not dropped", () => {
  assert.deepEqual(
    selectHost({
      env: { GH_HOST: "acme.ghe.com:443" },
      prUrl: "https://acme.ghe.com:443/o/r/pull/4",
    }),
    { host: "acme.ghe.com:443" },
  );
  // The URL alone selects the spelling written in it, so the same host profile as GH_HOST.
  assert.deepEqual(selectHost({ env: {}, prUrl: "https://acme.ghe.com:443/o/r/pull/4" }), {
    host: "acme.ghe.com:443",
  });
});

void test("selectHost refuses a PR URL it cannot use instead of defaulting to github.com", () => {
  for (const prUrl of [
    "https://[::1]/o/r/pull/4",
    "https:///github.com/o/r/pull/4",
    "https://u:p@ghe.example/o/r/pull/4",
    "mailto:team@example.test",
  ]) {
    const result = selectHost({ env: {}, prUrl });
    assert.ok("error" in result, prUrl);
    assert.doesNotMatch(result.error, /u:p/, prUrl);
  }
});
