import { test } from "node:test";
import assert from "node:assert/strict";
import { hostProfile } from "../src/account/hostProfile.ts";

void test("hostProfile maps github.com to public GitHub endpoints", () => {
  assert.deepEqual(hostProfile("github.com"), {
    host: "github.com",
    rest: "https://api.github.com",
    graphql: "https://api.github.com/graphql",
    uploads: "https://uploads.github.com",
    web: "https://github.com",
  });
});

void test("hostProfile maps acme.ghe.com to tenant endpoints", () => {
  assert.deepEqual(hostProfile("acme.ghe.com"), {
    host: "acme.ghe.com",
    rest: "https://api.acme.ghe.com",
    graphql: "https://api.acme.ghe.com/graphql",
    uploads: "https://uploads.acme.ghe.com",
    web: "https://acme.ghe.com",
  });
});

void test("hostProfile maps git.corp.example to GHES endpoints without uploads", () => {
  assert.deepEqual(hostProfile("git.corp.example"), {
    host: "git.corp.example",
    rest: "https://git.corp.example/api/v3",
    graphql: "https://git.corp.example/api/graphql",
    uploads: null,
    web: "https://git.corp.example",
  });
});

void test("hostProfile treats multi-label and non-ghe.com domains as GHES", () => {
  // x.ghe.com.evil.example -> GHES case
  assert.deepEqual(hostProfile("x.ghe.com.evil.example"), {
    host: "x.ghe.com.evil.example",
    rest: "https://x.ghe.com.evil.example/api/v3",
    graphql: "https://x.ghe.com.evil.example/api/graphql",
    uploads: null,
    web: "https://x.ghe.com.evil.example",
  });

  // a.b.ghe.com -> GHES case (tenant is exactly one label)
  assert.deepEqual(hostProfile("a.b.ghe.com"), {
    host: "a.b.ghe.com",
    rest: "https://a.b.ghe.com/api/v3",
    graphql: "https://a.b.ghe.com/api/graphql",
    uploads: null,
    web: "https://a.b.ghe.com",
  });
});
