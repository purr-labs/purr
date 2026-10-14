// Tests for the smoke harness fake `gh` (.smoke/fake-gh.cjs).
// F0 fixture extension: PersonPicker candidate users and Hovercard profiles.

import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";

import { tmpDir } from "./helpers/tmp.ts";

const execFileAsync = promisify(execFile);
const FAKE_GH_PATH = join(import.meta.dirname, "..", ".smoke", "fake-gh.cjs");

const runFakeGh = async (
  env: NodeJS.ProcessEnv,
  ...args: string[]
): Promise<{ ok: boolean; stdout: string; stderr: string }> => {
  try {
    const { stdout, stderr } = await execFileAsync(process.execPath, [FAKE_GH_PATH, ...args], {
      env,
    });
    return { ok: true, stdout, stderr };
  } catch (error) {
    const read = (key: "stdout" | "stderr"): string => {
      if (typeof error !== "object" || error === null || !(key in error)) return "";
      const value: unknown = Reflect.get(error, key);
      return typeof value === "string" ? value : "";
    };
    return { ok: false, stdout: read("stdout"), stderr: read("stderr") };
  }
};

const isRecord = (val: unknown): val is Record<string, unknown> =>
  typeof val === "object" && val !== null && !Array.isArray(val);

const parseJsonRecord = (text: string): Record<string, unknown> => {
  const parsed: unknown = JSON.parse(text);
  if (!isRecord(parsed)) {
    throw new Error(`expected object, got ${typeof parsed}`);
  }
  return parsed;
};

void test("smoke fake-gh: pr view defaults title, assignees, and reviewRequests", async (t) => {
  const dir = tmpDir(t, "smoke-fake-gh-");
  const env = { ...process.env, PURR_SMOKE_DIR: dir };
  const res = await runFakeGh(env, "pr", "view", "42", "--json", "title,assignees,reviewRequests");
  assert.equal(res.ok, true, res.stderr);
  const data = parseJsonRecord(res.stdout);
  assert.equal(data["title"], "Teach the widget to purr");
  assert.deepEqual(data["assignees"], []);
  assert.deepEqual(data["reviewRequests"], []);
});

void test("smoke fake-gh: pr view respects state.json overrides for title, assignees, and reviewRequests", async (t) => {
  const dir = tmpDir(t, "smoke-fake-gh-");
  const statePath = join(dir, "state.json");
  writeFileSync(
    statePath,
    JSON.stringify({
      headOid: "1111222233334444555566667777888899990000",
      title:
        "An overflowing custom title for smoke testing that exceeds 100 characters in total length",
      assignees: [{ login: "mona" }],
      reviewRequests: [{ login: "hubot" }],
    }),
  );
  const env = { ...process.env, PURR_SMOKE_DIR: dir };

  // Full pr view
  const full = await runFakeGh(
    env,
    "pr",
    "view",
    "42",
    "--json",
    "title,assignees,reviewRequests,headRefOid",
  );
  assert.equal(full.ok, true, full.stderr);
  const fullData = parseJsonRecord(full.stdout);
  assert.equal(
    fullData["title"],
    "An overflowing custom title for smoke testing that exceeds 100 characters in total length",
  );
  assert.deepEqual(fullData["assignees"], [{ login: "mona" }]);
  assert.deepEqual(fullData["reviewRequests"], [{ login: "hubot" }]);
  assert.equal(fullData["headRefOid"], "1111222233334444555566667777888899990000");

  // Status poll (no title in --json)
  const status = await runFakeGh(
    env,
    "pr",
    "view",
    "42",
    "--json",
    "headRefOid,updatedAt,assignees,reviewRequests",
  );
  assert.equal(status.ok, true, status.stderr);
  const statusData = parseJsonRecord(status.stdout);
  assert.deepEqual(statusData["assignees"], [{ login: "mona" }]);
  assert.deepEqual(statusData["reviewRequests"], [{ login: "hubot" }]);
});

void test("smoke fake-gh: mentionableUsers returns 4 fixed candidates for PersonPicker", async (t) => {
  const dir = tmpDir(t, "smoke-fake-gh-");
  const env = { ...process.env, PURR_SMOKE_DIR: dir };
  const query =
    "query($owner:String!,$name:String!,$q:String){repository(owner:$owner,name:$name){mentionableUsers(first:100,query:$q){nodes{login name avatarUrl}}}}";
  const res = await runFakeGh(env, "api", "graphql", "-f", `query=${query}`);
  assert.equal(res.ok, true, res.stderr);
  const payload = parseJsonRecord(res.stdout);
  const data = isRecord(payload["data"]) ? payload["data"] : {};
  const repo = isRecord(data["repository"]) ? data["repository"] : {};
  const mentionable = isRecord(repo["mentionableUsers"]) ? repo["mentionableUsers"] : {};
  const nodes = Array.isArray(mentionable["nodes"]) ? mentionable["nodes"] : [];
  const logins = nodes.map((node) =>
    isRecord(node) && typeof node["login"] === "string" ? node["login"] : "",
  );
  assert.equal(logins.length, 4);
  assert.ok(logins.includes("mona"));
  assert.ok(logins.includes("hubot"));
  assert.ok(logins.includes("octocat"));
  assert.ok(logins.includes("heidi"));
});

void test("smoke fake-gh: user(login:) returns hovercard profile for known logins and null otherwise", async (t) => {
  const dir = tmpDir(t, "smoke-fake-gh-");
  const env = { ...process.env, PURR_SMOKE_DIR: dir };
  const query =
    "query($login:String!){user(login:$login){login name bio company location avatarUrl}}";

  // Known login: octocat
  const octo = await runFakeGh(
    env,
    "api",
    "graphql",
    "-f",
    `query=${query}`,
    "-f",
    "login=octocat",
  );
  assert.equal(octo.ok, true, octo.stderr);
  const octoData = parseJsonRecord(octo.stdout);
  const octoPayload = isRecord(octoData["data"]) ? octoData["data"] : {};
  const octoUser = isRecord(octoPayload["user"]) ? octoPayload["user"] : null;
  assert.ok(octoUser);
  assert.equal(octoUser["login"], "octocat");
  assert.equal(octoUser["name"], "The Octocat");

  // Known login: mona
  const mona = await runFakeGh(env, "api", "graphql", "-f", `query=${query}`, "-f", "login=mona");
  assert.equal(mona.ok, true, mona.stderr);
  const monaData = parseJsonRecord(mona.stdout);
  const monaPayload = isRecord(monaData["data"]) ? monaData["data"] : {};
  const monaUser = isRecord(monaPayload["user"]) ? monaPayload["user"] : null;
  assert.ok(monaUser);
  assert.equal(monaUser["login"], "mona");

  // Unknown login: returns user: null
  const unknown = await runFakeGh(
    env,
    "api",
    "graphql",
    "-f",
    `query=${query}`,
    "-f",
    "login=nonexistent_user",
  );
  assert.equal(unknown.ok, true, unknown.stderr);
  const unknownData = parseJsonRecord(unknown.stdout);
  const unknownPayload = isRecord(unknownData["data"]) ? unknownData["data"] : {};
  assert.equal(unknownPayload["user"], null);
});
