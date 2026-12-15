// The one-time import of ui-state v1 (`ui/ui-state.json`) into v2 (`ui/ui-state.v2.json`):
// legacy keys become locators and user ids become identity keys, each on the host the
// install's own files prove; what nothing proves stays in v1 only, and v1 is never written.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import type { TestContext } from "node:test";

import * as uiState from "../src/uiState.ts";
import {
  fsImportEvidence,
  translateUiState,
  type ImportEvidence,
  type UiStateShape,
} from "../src/uiStateImport.ts";
import { writeStateFile } from "./helpers/stateFile.ts";
import { tmpDir } from "./helpers/tmp.ts";

const F1_STATE = new URL("./fixtures/installs/F1/state", import.meta.url).pathname;
const CHILD = new URL("./helpers/uiStateImportChild.ts", import.meta.url).pathname;
const GHE = "ghe.faux-org.example";

/** A throwaway `PURR_STATE_DIR`, restored after the test. */
const useTempStateDir = (t: TestContext): string => {
  const dir = tmpDir(t, "purr-ui-import-");
  const previous = process.env.PURR_STATE_DIR;
  process.env.PURR_STATE_DIR = dir;
  t.after(() => {
    if (previous === undefined) delete process.env.PURR_STATE_DIR;
    else process.env.PURR_STATE_DIR = previous;
  });
  return dir;
};

const v1Path = (dir: string): string => join(dir, "ui", "ui-state.json");
const v2Path = (dir: string): string => join(dir, "ui", "ui-state.v2.json");

const writeV1 = (dir: string, state: unknown): void => {
  mkdirSync(join(dir, "ui"), { recursive: true });
  writeFileSync(v1Path(dir), JSON.stringify(state, null, 2));
};

/** Another host's state root, holding a settings file with these identities, as the account stores them. */
const writeHostSettings = (root: string, userIds: readonly string[]): void => {
  mkdirSync(root, { recursive: true });
  const identities = userIds.map((userId) => ({
    userId,
    login: userId,
    source: "gh",
    confirmed: true,
    addedAt: "2026-01-01T00:00:00.000Z",
  }));
  writeFileSync(join(root, "settings.json"), JSON.stringify({ identities }));
};

const readJson = (path: string): unknown => JSON.parse(readFileSync(path, "utf8"));

const gh = (key: string): string => `github:github.com:${key}`;
const ghe = (key: string): string => `github:${GHE}:${key}`;

void test("F1: two instances on two hosts, each attributed by the files on disk", (t) => {
  const dir = useTempStateDir(t);
  cpSync(F1_STATE, dir, { recursive: true });
  const v1Before = readFileSync(v1Path(dir), "utf8");
  const cli = "@@INSTALL_ROOT@@/work";

  const smoke1 = gh("octo/smoke#1");
  const smoke2 = gh("octo/smoke#2");
  const smoke3 = gh("octo/smoke#3");
  const widgets = ghe("faux-org/widgets#7");
  const expected = {
    version: 2,
    global: { theme: "light", browseIdentities: [gh("U_hubot")] },
    prs: {
      [smoke2]: {
        scope: "head",
        path: "README.md",
        dir: null,
        drafts: {
          [`review-body|${gh("U_hubot")}`]: "Looks fine, but say why in the README too.",
          "reply|PRRT_readme": "Agreed, I will say why.",
        },
        draftMeta: { "reply|PRRT_readme": { owner: gh("U_hubot") } },
      },
    },
    sessions: {
      desktop: {
        tabs: [
          {
            locator: smoke1,
            repoPath: "octo/smoke",
            repoName: "smoke",
            repoOwner: "octo",
            number: 1,
          },
          {
            locator: smoke2,
            repoPath: "octo/smoke",
            repoName: "smoke",
            repoOwner: "octo",
            number: 2,
          },
          {
            locator: smoke3,
            repoPath: "octo/smoke",
            repoName: "smoke",
            repoOwner: "octo",
            number: 3,
          },
        ],
        activeTab: smoke1,
        tabIdentities: {
          [smoke1]: { title: "Widen the widget", asOf: "2026-12-05T13:53:40.715Z" },
          [smoke2]: { title: "Say more in the README", asOf: "2026-12-05T13:53:40.773Z" },
          [smoke3]: { title: "Add notes", asOf: "2026-12-05T13:53:40.865Z" },
        },
        tabActing: {
          [smoke1]: gh("U_octocat"),
          [smoke2]: gh("U_hubot"),
          [smoke3]: gh("U_octocat"),
        },
        tabGroups: [
          {
            id: "group-widget-work",
            name: "Widget work",
            color: "blue",
            keys: [smoke1, smoke2],
            excluded: [smoke3],
          },
        ],
      },
      [cli]: {
        tabs: [
          {
            locator: widgets,
            repoPath: "faux-org/widgets",
            repoName: "widgets",
            repoOwner: "faux-org",
            number: 7,
          },
        ],
        activeTab: widgets,
        tabIdentities: {
          [widgets]: { title: "Tune the widget", asOf: "2026-12-05T13:55:11.059Z" },
        },
        tabActing: { [widgets]: ghe("U_ghe_octocat") },
      },
    },
    touched: { [smoke2]: 1796478910910 },
    sessionTouched: { desktop: 1796478911062, [cli]: 1796478911060 },
  };

  assert.deepEqual(uiState.load(uiState.DESKTOP_INSTANCE), expected);
  assert.deepEqual(uiState.load(cli), expected);
  assert.deepEqual(readJson(v2Path(dir)), expected, "the import is what was published");
  assert.equal(readFileSync(v1Path(dir), "utf8"), v1Before, "v1 is never rewritten");
});

void test("F1 with its Enterprise state directory behind a symlink: the tab keeps its host", (t) => {
  const dir = useTempStateDir(t);
  cpSync(F1_STATE, dir, { recursive: true });
  const elsewhere = join(tmpDir(t, "purr-ui-import-elsewhere-"), GHE);
  renameSync(join(dir, GHE), elsewhere);
  symlinkSync(elsewhere, join(dir, GHE));
  const cli = "@@INSTALL_ROOT@@/work";
  assert.deepEqual(uiState.load(cli).sessions[cli]?.tabs, [
    {
      locator: ghe("faux-org/widgets#7"),
      repoPath: "faux-org/widgets",
      repoName: "widgets",
      repoOwner: "faux-org",
      number: 7,
    },
  ]);
});

void test("F1 with any input the import reads unreadable: nothing is published until it reads", (t) => {
  const cli = "@@INSTALL_ROOT@@/work";
  const gheRoot = (dir: string): string => join(dir, GHE);
  const stateOf = (dir: string): string => join(dir, "octo__smoke__1.json");
  // Each source of evidence, made unreadable and then given back.
  const cases: { name: string; break: (dir: string) => void; mend: (dir: string) => void }[] = [
    {
      name: "the state directory's listing",
      break: (dir) => chmodSync(dir, 0o300),
      mend: (dir) => chmodSync(dir, 0o700),
    },
    {
      name: "another host's state directory",
      break: (dir) => chmodSync(gheRoot(dir), 0o000),
      mend: (dir) => chmodSync(gheRoot(dir), 0o700),
    },
    {
      name: "another host's settings",
      break: (dir) => chmodSync(join(gheRoot(dir), "settings.json"), 0o000),
      mend: (dir) => chmodSync(join(gheRoot(dir), "settings.json"), 0o600),
    },
    {
      name: "another host's state directory, behind a symlink to a place that does not read",
      break: (dir) => {
        // Outside the state directory, so only the link leads to it.
        const hidden = `${dir}-hidden`;
        mkdirSync(hidden);
        renameSync(gheRoot(dir), join(hidden, GHE));
        symlinkSync(join(hidden, GHE), gheRoot(dir));
        chmodSync(hidden, 0o000);
      },
      mend: (dir) => chmodSync(`${dir}-hidden`, 0o700),
    },
    {
      name: "a PR's state file",
      break: (dir) => {
        renameSync(stateOf(dir), `${stateOf(dir)}.away`);
        symlinkSync(stateOf(dir), stateOf(dir)); // stat fails (ELOOP) though the name is listed
      },
      mend: (dir) => {
        rmSync(stateOf(dir));
        renameSync(`${stateOf(dir)}.away`, stateOf(dir));
      },
    },
  ];
  for (const { name, break: breakInput, mend } of cases) {
    const dir = tmpDir(t, "purr-ui-import-");
    const previous = process.env.PURR_STATE_DIR;
    process.env.PURR_STATE_DIR = dir;
    try {
      cpSync(F1_STATE, dir, { recursive: true });
      breakInput(dir);
      try {
        const state = uiState.load(cli);
        assert.deepEqual(state.sessions, {}, name);
        assert.throws(() => uiState.save(state), `${name}: writes are refused`);
      } finally {
        mend(dir);
      }
      assert.equal(existsSync(v2Path(dir)), false, `${name}: no v2 is published`);
      assert.deepEqual(
        uiState.load(cli).sessions[cli]?.tabs,
        [
          {
            locator: ghe("faux-org/widgets#7"),
            repoPath: "faux-org/widgets",
            repoName: "widgets",
            repoOwner: "faux-org",
            number: 7,
          },
        ],
        `${name}: once it reads, the Enterprise tab is on its host`,
      );
    } finally {
      if (previous === undefined) delete process.env.PURR_STATE_DIR;
      else process.env.PURR_STATE_DIR = previous;
    }
  }
});

void test("a PR whose files are on two hosts, or on none, stays in v1 only", (t) => {
  const dir = useTempStateDir(t);
  writeHostSettings(join(dir, "ghe.example"), ["U_ghe"]);
  writeStateFile(dir, "o/both", 1);
  writeStateFile(join(dir, "ghe.example"), "o/both", 1);
  writeStateFile(join(dir, "ghe.example"), "o/ok", 3);
  writeV1(dir, {
    version: 1,
    global: {},
    prs: {
      "o/both#1": { path: "a.ts" },
      "o/none#2": { path: "b.ts" },
      "o/ok#3": { path: "c.ts" },
    },
    sessions: {
      "/work": {
        tabs: [
          { owner: "o", repo: "both", number: 1 },
          { owner: "o", repo: "none", number: 2 },
          { owner: "o", repo: "ok", number: 3 },
        ],
        activeTab: "o/both#1",
        tabActing: { "o/both#1": "U_ghe", "o/none#2": "U_ghe", "o/ok#3": "U_ghe" },
        tabGroups: [{ id: "g", keys: ["o/both#1", "o/ok#3"], excluded: ["o/none#2"] }],
      },
    },
    touched: { "o/both#1": 1, "o/none#2": 2, "o/ok#3": 3 },
    sessionTouched: { "/work": 4 },
  });
  const v1Before = readFileSync(v1Path(dir));

  const state = uiState.load("/work");
  const ok = "github:ghe.example:o/ok#3";
  assert.deepEqual(state.sessions["/work"], {
    tabs: [{ locator: ok, repoPath: "o/ok", repoName: "ok", repoOwner: "o", number: 3 }],
    activeTab: null,
    tabActing: { [ok]: "github:ghe.example:U_ghe" },
    tabGroups: [{ id: "g", keys: [ok], excluded: [] }],
  });
  assert.deepEqual(state.prs, { [ok]: { path: "c.ts" } });
  assert.deepEqual(state.touched, { [ok]: 3 });

  uiState.patchGlobal(state, { view: "split" });
  uiState.save(state);
  assert.deepEqual(readFileSync(v1Path(dir)), v1Before, "v1 on disk is byte-identical");
});

const unreadV1 = {
  version: 1,
  global: { theme: "dark" },
  prs: {},
  sessions: { "/work": { tabs: [{ owner: "o", repo: "r", number: 1 }], activeTab: "o/r#1" } },
  touched: {},
  sessionTouched: { "/work": 1 },
};

void test("a v1 that does not read imports nothing until it does, and blocks no later import", (t) => {
  const dir = useTempStateDir(t);
  const tab = { locator: gh("o/r#1"), repoPath: "o/r", repoName: "r", repoOwner: "o", number: 1 };

  // Unreadable (a directory where the file should be): no v2 is published, and a write made
  // meanwhile is refused rather than published in the user's state's place, on every load.
  mkdirSync(v1Path(dir), { recursive: true });
  for (const attempt of ["first load", "next load"]) {
    const state = uiState.load("/work");
    assert.deepEqual(state.sessions, {}, attempt);
    uiState.patchGlobal(state, { view: "split" });
    assert.throws(() => uiState.save(state), attempt);
    assert.equal(existsSync(v2Path(dir)), false, `${attempt}: no v2 is published`);
  }

  rmSync(v1Path(dir), { recursive: true });
  writeV1(dir, unreadV1);
  const state = uiState.load("/work");
  assert.deepEqual(state.sessions["/work"]?.tabs, [tab], "the tabs appear once v1 reads");
  assert.deepEqual(state.global, { theme: "dark" });
  uiState.save(state);
  assert.deepEqual(uiState.load("/work").sessions["/work"]?.tabs, [tab]);
});

void test("a v1 that reads but is not JSON imports as empty, and stays on disk as it is", (t) => {
  const dir = useTempStateDir(t);
  const torn = JSON.stringify(unreadV1).slice(0, 40);
  mkdirSync(join(dir, "ui"), { recursive: true });
  writeFileSync(v1Path(dir), torn);

  const state = uiState.load("/work");
  assert.deepEqual(state.sessions, {});
  assert.ok(existsSync(v2Path(dir)), "an empty v2 is published");
  uiState.patchGlobal(state, { view: "split" });
  uiState.save(state);
  assert.deepEqual(uiState.load("/work").global, { view: "split" }, "writes land");
  assert.equal(readFileSync(v1Path(dir), "utf8"), torn, "v1 is untouched");
});

void test("a removed identity's draft keeps its PR's host", (t) => {
  const dir = useTempStateDir(t);
  writeHostSettings(join(dir, "ghe.example"), ["U_here"]);
  writeStateFile(join(dir, "ghe.example"), "o/r", 5);
  writeV1(dir, {
    version: 1,
    global: {},
    prs: {
      "o/r#5": {
        drafts: { "review-body|U_gone": "half a review", "reply|T1": "a reply" },
        draftMeta: {
          "review-body|U_gone": { owner: "U_gone", at: 1 },
          "reply|T1": { owner: "U_gone" },
        },
      },
    },
    sessions: {},
    touched: { "o/r#5": 1 },
  });

  const bucket = uiState.load("/work").prs["github:ghe.example:o/r#5"];
  assert.deepEqual(bucket, {
    drafts: {
      "review-body|github:ghe.example:U_gone": "half a review",
      "reply|T1": "a reply",
    },
    draftMeta: {
      "review-body|github:ghe.example:U_gone": { owner: "github:ghe.example:U_gone", at: 1 },
      "reply|T1": { owner: "github:ghe.example:U_gone" },
    },
  });
});

void test("a review body saved with no identity is kept as it is", (t) => {
  const dir = useTempStateDir(t);
  writeHostSettings(dir, ["U_me"]);
  writeV1(dir, {
    version: 1,
    global: {},
    prs: {
      "o/r#1": {
        drafts: {
          "review-body|": "written before any identity was known",
          "review-body|U_me": "x",
        },
        draftMeta: { "review-body|": { at: 1 } },
      },
    },
    sessions: {},
    touched: { "o/r#1": 1 },
  });
  assert.deepEqual(uiState.load("/work").prs[gh("o/r#1")], {
    drafts: {
      "review-body|": "written before any identity was known",
      [`review-body|${gh("U_me")}`]: "x",
    },
    draftMeta: { "review-body|": { at: 1 } },
  });
});

void test("a single-host install puts everything on github.com, even with no PR files", (t) => {
  const dir = useTempStateDir(t);
  writeHostSettings(dir, ["U_me"]);
  // Directories that are not host roots: no settings, no PR state file.
  mkdirSync(join(dir, "merge-ops", "o__r__1"), { recursive: true });
  mkdirSync(join(dir, "ghe.empty.example"), { recursive: true });
  writeV1(dir, {
    version: 1,
    global: { browseIdentities: ["U_me", "U_stranger"] },
    prs: { "o/r#1": { drafts: { "review-body|U_me": "x" } } },
    sessions: {
      desktop: {
        tabs: [{ owner: "O", repo: "R", number: 1 }],
        activeTab: "o/r#1",
        tabActing: { "o/r#1": "U_me" },
        tabIdentities: {
          "o/r#1": {
            title: "t",
            stack: { number: 4, size: 2, position: 1, layers: [{ number: 1 }, { number: 2 }] },
          },
        },
        collapsedStackKeys: ["o/r/stack:4"],
        dismissedBranches: ["feature"],
      },
    },
    touched: { "o/r#1": 1 },
    sessionTouched: { desktop: 2 },
  });

  const state = uiState.load(uiState.DESKTOP_INSTANCE);
  const r1 = gh("o/r#1");
  assert.deepEqual(state.global, { browseIdentities: [gh("U_me")] });
  assert.deepEqual(state.prs, { [r1]: { drafts: { [`review-body|${gh("U_me")}`]: "x" } } });
  assert.deepEqual(state.sessions.desktop, {
    tabs: [{ locator: r1, repoPath: "O/R", repoName: "R", repoOwner: "O", number: 1 }],
    activeTab: r1,
    tabActing: { [r1]: gh("U_me") },
    tabIdentities: {
      [r1]: {
        title: "t",
        stack: {
          number: 4,
          size: 2,
          position: 1,
          key: "github:github.com:o/r/stack:4",
          layers: [
            { number: 1, locator: r1 },
            { number: 2, locator: gh("o/r#2") },
          ],
        },
      },
    },
    collapsedStackKeys: ["github:github.com:o/r/stack:4"],
    dismissedBranches: ["feature"],
  });
});

void test("an identity counts as a host's only as the account reads it", (t) => {
  const dir = useTempStateDir(t);
  const root = join(dir, "ghe.example");
  mkdirSync(root, { recursive: true });
  const kept = {
    userId: "U_kept",
    login: "kept",
    source: "gh",
    confirmed: true,
    addedAt: "2026-01-01T00:00:00.000Z",
  };
  // An entry the account's decoder refuses (no confirmation, no source) stores no identity.
  const partial = { userId: "U_partial", login: "partial" };
  writeFileSync(join(root, "settings.json"), JSON.stringify({ identities: [kept, partial] }));
  assert.deepEqual([...fsImportEvidence().storedUserIds("ghe.example")], ["U_kept"]);
});

/** Evidence from plain data, for the translation alone. */
const evidenceOf = (
  others: readonly string[],
  files: Record<string, readonly string[]>,
  userIds: Record<string, readonly string[]> = {},
): ImportEvidence => ({
  otherHosts: () => others,
  hasStateFile: (host, slug, number) => (files[host] ?? []).includes(`${slug}#${number}`),
  storedUserIds: (host) => new Set(userIds[host] ?? []),
});

const v1Of = (partial: Partial<UiStateShape>): UiStateShape => ({
  version: 1,
  global: {},
  prs: {},
  sessions: {},
  touched: {},
  sessionTouched: {},
  ...partial,
});

void test("a group names its members by the locators its tabs carry, whatever their casing", () => {
  // The client keeps a group key only when an open tab carries that exact locator, so a tab
  // stored as `Octo/Smoke` and a group key written as `octo/smoke#1` must meet on one locator.
  const v2 = translateUiState(
    v1Of({
      sessions: {
        s: {
          tabs: [
            { owner: "Octo", repo: "Smoke", number: 1 },
            { owner: "octo", repo: "smoke", number: 2 },
          ],
          tabGroups: [
            { id: "g", name: "Work", keys: ["octo/smoke#1", "Octo/Smoke#2"], excluded: [] },
          ],
        },
      },
    }),
    evidenceOf(["h.example"], { "h.example": ["octo/smoke#1", "octo/smoke#2"] }),
    0,
  );
  const session = v2.sessions.s!;
  const one = "github:h.example:octo/smoke#1";
  const two = "github:h.example:octo/smoke#2";
  assert.deepEqual(
    session.tabs,
    [
      { locator: one, repoPath: "Octo/Smoke", repoName: "Smoke", repoOwner: "Octo", number: 1 },
      { locator: two, repoPath: "octo/smoke", repoName: "smoke", repoOwner: "octo", number: 2 },
    ],
    "the locator is folded; the display path keeps the stored casing",
  );
  assert.deepEqual(
    session.tabGroups,
    [{ id: "g", name: "Work", keys: [one, two], excluded: [] }],
    "every member survives the client's open-tab check",
  );
});

void test("on two hosts, a collapsed stack takes the host its repo's tabs agree on", () => {
  const v2 = translateUiState(
    v1Of({
      sessions: {
        s: {
          tabs: [
            { owner: "o", repo: "a", number: 1 },
            { owner: "o", repo: "b", number: 1 },
            { owner: "o", repo: "b", number: 2 },
          ],
          collapsedStackKeys: ["o/a/stack:1", "o/b/stack:1", "o/c/stack:1"],
        },
      },
    }),
    evidenceOf(["h.example"], { "h.example": ["o/a#1", "o/b#1"], "github.com": ["o/b#2"] }),
    0,
  );
  assert.deepEqual(v2.sessions.s?.collapsedStackKeys, ["github:h.example:o/a/stack:1"]);
});

void test("a browse identity stored on two hosts, or on none, is dropped", () => {
  const v2 = translateUiState(
    v1Of({ global: { browseIdentities: ["U_a", "U_both", "U_none"], theme: "dark" } }),
    evidenceOf(["h.example"], {}, { "github.com": ["U_both"], "h.example": ["U_a", "U_both"] }),
    0,
  );
  assert.deepEqual(v2.global, { browseIdentities: ["github:h.example:U_a"], theme: "dark" });
});

void test("an older purr writing v1 after the import changes nothing in v2", (t) => {
  const dir = useTempStateDir(t);
  writeFileSync(join(dir, "ui-state.json"), JSON.stringify({ global: { theme: "dark" } }));
  writeV1(dir, { version: 1, global: { theme: "light" }, prs: {}, sessions: {} });
  const first = uiState.load("/work");
  assert.deepEqual(first.global, { theme: "light" });
  const v2Before = readFileSync(v2Path(dir));

  // What an older purr does to its own file.
  writeV1(dir, { version: 1, global: { theme: "solarized" }, prs: { "o/r#1": { a: 1 } } });
  const v1Written = readFileSync(v1Path(dir));
  assert.deepEqual(uiState.load("/work"), first);
  assert.deepEqual(readFileSync(v2Path(dir)), v2Before, "v2 is not re-imported");

  // Writes through the v2 API never touch either v1 file.
  const v1Mtime = statSync(v1Path(dir)).mtimeMs;
  const legacyBefore = readFileSync(join(dir, "ui-state.json"));
  const state = uiState.load("/work");
  uiState.patchGlobal(state, { wrap: false });
  uiState.patchPr(state, gh("o/r#1"), { path: "a.ts" });
  uiState.patchSession(state, "/work", { activeTab: null });
  uiState.save(state);
  assert.deepEqual(readFileSync(v1Path(dir)), v1Written);
  assert.equal(statSync(v1Path(dir)).mtimeMs, v1Mtime);
  assert.deepEqual(readFileSync(join(dir, "ui-state.json")), legacyBefore, "legacy file kept");
  assert.deepEqual(uiState.load("/work").global, { theme: "light", wrap: false });
});

void test("imported buckets with no clock are stamped now, so the next write does not evict them", (t) => {
  const dir = useTempStateDir(t);
  writeV1(dir, {
    version: 1,
    // Written before per-instance strips: adopting these makes a session with no clock.
    global: { tabs: [{ owner: "o", repo: "open", number: 1 }], activeTab: "o/open#1" },
    prs: { "o/closed#2": { path: "kept.ts" } },
  });
  const state = uiState.load("/work", { now: () => 5_000 });
  const closed = gh("o/closed#2");
  assert.deepEqual(state.sessionTouched, { "/work": 5_000 });
  assert.deepEqual(state.touched, { [closed]: 5_000 });

  for (let index = 0; index < uiState.MAX_PR_ENTRIES + 1; index++) {
    const key = gh(`o/r#${100 + index}`);
    uiState.patchPr(state, key, { scope: "head" });
    state.touched[key] = 1_000 + index;
  }
  assert.deepEqual(
    state.prs[closed],
    { path: "kept.ts" },
    "the imported bucket outlives older writes",
  );
});

void test("an import that cannot be published is still returned, and the next load retries", (t) => {
  const dir = useTempStateDir(t);
  writeV1(dir, { version: 1, global: { theme: "light" } });
  // A read-only `ui/`: the temp file cannot be written.
  chmodSync(join(dir, "ui"), 0o555);
  // (A failure before the restore below is cleaned up by `tmpDir`, which restores modes.)
  assert.deepEqual(uiState.load("/work").global, { theme: "light" });
  assert.ok(!existsSync(v2Path(dir)));
  chmodSync(join(dir, "ui"), 0o755);
  assert.deepEqual(uiState.load("/work").global, { theme: "light" });
  assert.ok(existsSync(v2Path(dir)), "published once the directory is writable");
});

/** Runs the child script; resolves with its output lines once it exits. */
const runChild = (
  dir: string,
  startFile: string,
  now: number,
  onReady: () => void,
): Promise<string[]> =>
  new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CHILD, startFile, "/work", String(now)], {
      env: { ...process.env, PURR_STATE_DIR: dir },
      stdio: ["ignore", "pipe", "inherit"],
    });
    let output = "";
    let ready = false;
    child.stdout.on("data", (data: Buffer) => {
      output += String(data);
      if (!ready && output.includes("ready\n")) {
        ready = true;
        onReady();
      }
    });
    child.on("error", reject);
    child.on("exit", (code) => {
      if (code === 0) resolve(output.trim().split("\n"));
      else reject(new Error(`child exited ${code}: ${output}`));
    });
  });

void test("two processes importing at once: exactly one import lands, and both read it", async (t) => {
  const root = tmpDir(t, "purr-ui-race-");
  for (let round = 0; round < 12; round++) {
    const dir = join(root, String(round));
    mkdirSync(dir);
    // No clock on the bucket: each process stamps it with its own `now`, which tells the
    // two imports apart.
    writeV1(dir, { version: 1, prs: { "o/r#1": { path: "a.ts" } } });
    const startFile = join(dir, "start");
    let waiting = 2;
    const go = (): void => {
      waiting -= 1;
      if (waiting === 0) writeFileSync(startFile, "");
    };
    const [a, b] = await Promise.all([
      runChild(dir, startFile, 1_000, go),
      runChild(dir, startFile, 2_000, go),
    ]);
    const published = readJson(v2Path(dir));
    const stamps = [1_000, 2_000].filter((now) =>
      JSON.stringify(published).includes(`"${gh("o/r#1")}":${now}`),
    );
    assert.equal(stamps.length, 1, `round ${round}: v2 is one process's import`);
    assert.deepEqual(JSON.parse(a.at(-1) ?? ""), published, `round ${round}: process A read v2`);
    assert.deepEqual(JSON.parse(b.at(-1) ?? ""), published, `round ${round}: process B read v2`);
    assert.deepEqual(
      readdirSync(join(dir, "ui")).toSorted(),
      ["ui-state.json", "ui-state.v2.json"],
      `round ${round}: no temp file is left`,
    );
  }
});
