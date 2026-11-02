import { test } from "node:test";
import assert from "node:assert/strict";
import { parseImageRef } from "../src/dependencies/docker/reference.ts";
import { dockerfileReader, composeReader } from "../src/dependencies/docker/manifests.ts";

// Verbatim test cases from Task B1 table:
const PARSE_CASES: [
  string,
  { registry: string; repository: string; tag: string; digest: string | null } | null,
][] = [
  ["node", { registry: "docker.io", repository: "library/node", tag: "latest", digest: null }],
  [
    "node:18-alpine",
    { registry: "docker.io", repository: "library/node", tag: "18-alpine", digest: null },
  ],
  ["user/app:1.2", { registry: "docker.io", repository: "user/app", tag: "1.2", digest: null }],
  [
    "index.docker.io/library/node:20",
    { registry: "docker.io", repository: "library/node", tag: "20", digest: null },
  ],
  [
    "registry-1.docker.io/user/app",
    { registry: "docker.io", repository: "user/app", tag: "latest", digest: null },
  ],
  [
    "ghcr.io/astral-sh/uv:0.5",
    { registry: "ghcr.io", repository: "astral-sh/uv", tag: "0.5", digest: null },
  ],
  [
    "mcr.microsoft.com/dotnet/sdk:8.0",
    { registry: "mcr.microsoft.com", repository: "dotnet/sdk", tag: "8.0", digest: null },
  ],
  [
    "localhost:5000/app:dev",
    { registry: "localhost:5000", repository: "app", tag: "dev", digest: null },
  ],
  [
    "node@sha256:" + "a".repeat(64),
    {
      registry: "docker.io",
      repository: "library/node",
      tag: "latest",
      digest: "sha256:" + "a".repeat(64),
    },
  ],
  [
    "node:20@sha256:" + "b".repeat(64),
    {
      registry: "docker.io",
      repository: "library/node",
      tag: "20",
      digest: "sha256:" + "b".repeat(64),
    },
  ],
  ["Node:20", null],
];

void test("parseImageRef table cases", () => {
  for (const [input, expected] of PARSE_CASES) {
    const actual = parseImageRef(input);
    if (expected === null) {
      assert.equal(actual, null, `expected null for ${input}`);
    } else {
      assert.ok(actual !== null, `expected non-null for ${input}`);
      assert.equal(actual.registry, expected.registry, `registry for ${input}`);
      assert.equal(actual.repository, expected.repository, `repository for ${input}`);
      assert.equal(actual.tag, expected.tag, `tag for ${input}`);
      assert.equal(actual.digest, expected.digest, `digest for ${input}`);
      assert.equal(actual.name, `${expected.registry}/${expected.repository}`, `name for ${input}`);
    }
  }
});

void test("matches table cases for dockerfileReader and composeReader", () => {
  const dockerOwned = [
    "Dockerfile",
    "Containerfile",
    "Dockerfile.dev",
    "Containerfile.dev",
    "api.Dockerfile",
    "api.dockerfile",
  ];
  for (const p of dockerOwned) {
    assert.equal(dockerfileReader.matches(p), true, `dockerfileReader.matches(${p})`);
    assert.equal(dockerfileReader.matches(`dir/${p}`), true, `dockerfileReader.matches(dir/${p})`);
  }

  const dockerNotOwned = ["Dockerfile.md", "Dockerfile.txt", "Dockerfile.bak", "Dockerfile.orig"];
  for (const p of dockerNotOwned) {
    assert.equal(
      dockerfileReader.matches(p),
      false,
      `dockerfileReader.matches(${p}) should be false`,
    );
  }

  const composeOwned = [
    "compose.yaml",
    "compose.yml",
    "docker-compose.yml",
    "docker-compose.override.yml",
  ];
  for (const p of composeOwned) {
    assert.equal(composeReader.matches(p), true, `composeReader.matches(${p})`);
    assert.equal(composeReader.matches(`dir/${p}`), true, `composeReader.matches(dir/${p})`);
  }

  const composeNotOwned = ["docker-compose.yml.bak", "compose.yaml.txt"];
  for (const p of composeNotOwned) {
    assert.equal(composeReader.matches(p), false, `composeReader.matches(${p}) should be false`);
  }
});

void test("Dockerfile case 1: multi-stage with pre-FROM ARG", () => {
  const text = `ARG NODE_VERSION=18
FROM node:\${NODE_VERSION}-alpine AS build
RUN npm ci
FROM nginx:1.27 AS web
COPY --from=build /app /usr/share/nginx/html
`;
  const items = dockerfileReader.read(text, "Dockerfile");
  assert.deepEqual(
    items.map((i) => [i.section, i.declaredAs, i.range, i.line]),
    [
      ["stage:0", "docker.io/library/node", "18-alpine", 2],
      ["stage:1", "docker.io/library/nginx", "1.27", 4],
    ],
  );
});

void test("Dockerfile case 2: FROM scratch and FROM earlier stage name", () => {
  const text = `FROM node:20 AS Build
RUN make
FROM scratch
COPY --from=Build /bin/app /app
FROM build
`;
  const items = dockerfileReader.read(text, "Dockerfile");
  assert.equal(items.length, 1);
  assert.equal(items[0]!.section, "stage:0");
  assert.equal(items[0]!.declaredAs, "docker.io/library/node");
});

void test("Dockerfile case 3: ARG declared inside stage is invisible to later FROM", () => {
  const text = `FROM node:20
ARG BASE=alpine
FROM \${BASE}:3.20
`;
  const items = dockerfileReader.read(text, "Dockerfile");
  assert.equal(items.length, 1);
  assert.equal(items[0]!.section, "stage:0");
  assert.equal(items[0]!.declaredAs, "docker.io/library/node");
});

void test("Dockerfile case 4: FROM with --platform flag", () => {
  const text = `FROM --platform=$BUILDPLATFORM golang:1.23 AS b
`;
  const items = dockerfileReader.read(text, "Dockerfile");
  assert.deepEqual(
    items.map((i) => [i.section, i.declaredAs, i.range, i.line]),
    [["stage:0", "docker.io/library/golang", "1.23", 1]],
  );
});

void test("Dockerfile case 5: lowercase from and as", () => {
  const text = `from python:3.12-slim as app
`;
  const items = dockerfileReader.read(text, "Dockerfile");
  assert.deepEqual(
    items.map((i) => [i.section, i.declaredAs, i.range, i.line]),
    [["stage:0", "docker.io/library/python", "3.12-slim", 1]],
  );
});

void test("Dockerfile case 6: custom escape directive with line continuation", () => {
  const text = `# escape=\`
FROM node:20 \`
  AS base
`;
  const items = dockerfileReader.read(text, "Dockerfile");
  assert.deepEqual(
    items.map((i) => [i.section, i.declaredAs, i.range, i.line]),
    [["stage:0", "docker.io/library/node", "20", 2]],
  );
});

void test("Dockerfile case 7: heredoc body skipped", () => {
  const text = `FROM alpine:3.20
RUN <<EOF
FROM evil:1
EOF
`;
  const items = dockerfileReader.read(text, "Dockerfile");
  assert.deepEqual(
    items.map((i) => [i.section, i.declaredAs, i.range, i.line]),
    [["stage:0", "docker.io/library/alpine", "3.20", 1]],
  );
});

void test("Dockerfile case 8: ARG with no default vs default with :-", () => {
  const text1 = `ARG T
FROM node:\${T}
`;
  const items1 = dockerfileReader.read(text1, "Dockerfile");
  assert.equal(items1.length, 0);

  const text2 = `ARG T
FROM node:\${T:-22}
`;
  const items2 = dockerfileReader.read(text2, "Dockerfile");
  assert.deepEqual(
    items2.map((i) => [i.section, i.declaredAs, i.range, i.line]),
    [["stage:0", "docker.io/library/node", "22", 2]],
  );
});

void test("Compose cases: services with image, build, defaults, and unresolved variables", () => {
  const text = `services:
  api:
    image: "ghcr.io/astral-sh/uv:0.5"
  db:
    image: "postgres:16"
  web:
    build: "."
    image: "acme/web:dev"
  cache:
    image: "redis:\${REDIS_TAG:-7.4}"
  x:
    image: "app:\${TAG}"
`;
  const items = composeReader.read(text, "compose.yaml");
  assert.deepEqual(
    items.map((i) => [i.section, i.declaredAs, i.range, i.line]),
    [
      ["service:api", "ghcr.io/astral-sh/uv", "0.5", 3],
      ["service:db", "docker.io/library/postgres", "16", 5],
      ["service:cache", "docker.io/library/redis", "7.4", 10],
    ],
  );
});
