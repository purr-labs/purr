import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { PRELOAD, LIVE_PRELOAD, USAGE } from "../scripts/test.ts";
import { tmpDir } from "./helpers/tmp.ts";

void test("PRELOAD and LIVE_PRELOAD constants are exported from scripts/test.ts", () => {
  assert.equal(PRELOAD, "./test/helpers/noRealGitHub.ts");
  assert.equal(LIVE_PRELOAD, "./test/helpers/liveGitHub.ts");
});

void test("package.json test scripts route through scripts/test.ts without naming preloads", () => {
  const pkg: { scripts: Record<string, string> } = JSON.parse(readFileSync("package.json", "utf8"));
  assert.equal(pkg.scripts.test, "bun scripts/test.ts");
  assert.equal(pkg.scripts["test:perf"], "bun scripts/test.ts --perf");
  assert.equal(pkg.scripts["test:live"], "bun scripts/test.ts --live");

  for (const scriptName of ["test", "test:perf", "test:live"]) {
    const command = pkg.scripts[scriptName] ?? "";
    assert.ok(
      !command.includes("preload") && !command.includes("helpers"),
      `${scriptName} script should not directly name preloads: ${command}`,
    );
  }
});

void test("normal preload blocks gh execution with a stub gh on PATH", (t) => {
  const dir = tmpDir(t, "purr-stub-gh-normal-");
  const marker = join(dir, "stub-executed");
  const stubScript = `#!/bin/sh\ntouch "${marker}"\necho "STUB_GH_RAN"\nexit 0\n`;
  writeFileSync(join(dir, "gh"), stubScript, { mode: 0o755 });
  chmodSync(join(dir, "gh"), 0o755);

  const res = spawnSync(
    process.execPath,
    [
      "--preload",
      "./test/helpers/noRealGitHub.ts",
      "--input-type=module",
      "-e",
      `import { execFileSync } from "node:child_process";
       execFileSync("gh", ["--version"]);`,
    ],
    {
      encoding: "utf8",
      env: { ...process.env, PATH: `${dir}:${process.env.PATH ?? ""}` },
    },
  );

  assert.notEqual(res.status, 0, "normal preload should fail when gh is invoked");
  assert.ok(
    res.stderr.includes("purr tests: blocked a real gh call"),
    `stderr should report blocked gh call: ${res.stderr}`,
  );
  assert.equal(existsSync(marker), false, "stub gh should not have executed");
});

void test("live preload permits gh execution with a stub gh on PATH", (t) => {
  const dir = tmpDir(t, "purr-stub-gh-live-");
  const marker = join(dir, "stub-executed");
  const stubScript = `#!/bin/sh\ntouch "${marker}"\necho "STUB_GH_RAN"\nexit 0\n`;
  writeFileSync(join(dir, "gh"), stubScript, { mode: 0o755 });
  chmodSync(join(dir, "gh"), 0o755);

  const res = spawnSync(
    process.execPath,
    [
      "--preload",
      "./test/helpers/liveGitHub.ts",
      "--input-type=module",
      "-e",
      `import { execFileSync } from "node:child_process";
       process.stdout.write(execFileSync("gh", ["--version"], { encoding: "utf8" }));`,
    ],
    {
      encoding: "utf8",
      env: { ...process.env, PATH: `${dir}:${process.env.PATH ?? ""}` },
    },
  );

  assert.equal(res.status, 0, `live preload should allow gh: ${res.stderr}`);
  assert.ok(res.stdout.includes("STUB_GH_RAN"), "stub gh should have executed");
  assert.equal(existsSync(marker), true, "stub marker should exist");
});

void test("bun test with the live preload reaches gh past bunfig's shim", (t) => {
  // bunfig.toml's preload (noRealGitHub.ts) runs under `bun test` before the CLI preload and
  // puts a refusing gh first on PATH; `bun -e` above never loads it, `bun test` does.
  const dir = tmpDir(t, "purr-stub-gh-live-test-");
  const marker = join(dir, "stub-executed");
  writeFileSync(join(dir, "gh"), `#!/bin/sh\ntouch "${marker}"\necho "STUB_GH_RAN"\nexit 0\n`, {
    mode: 0o755,
  });
  chmodSync(join(dir, "gh"), 0o755);
  const probe = join(dir, "probe.test.ts");
  writeFileSync(
    probe,
    `import { test } from "node:test";
     import assert from "node:assert/strict";
     import { execFileSync } from "node:child_process";
     void test("gh runs", () => {
       assert.match(execFileSync("gh", ["--version"], { encoding: "utf8" }), /STUB_GH_RAN/);
     });`,
  );

  const res = spawnSync(
    process.execPath,
    ["test", "--preload", "./test/helpers/liveGitHub.ts", probe],
    {
      encoding: "utf8",
      env: { ...process.env, PATH: `${dir}:${process.env.PATH ?? ""}` },
    },
  );

  assert.equal(res.status, 0, `bun test should pass: ${res.stdout}${res.stderr}`);
  assert.equal(existsSync(marker), true, "stub gh should have executed");
});

void test("both normal and live preloads redirect state and cache directories away from user home", () => {
  for (const preload of ["./test/helpers/noRealGitHub.ts", "./test/helpers/liveGitHub.ts"]) {
    const out = execFileSync(
      process.execPath,
      [
        "--preload",
        preload,
        "--input-type=module",
        "-e",
        `const { stateDir } = await import("./src/state.ts");
         const { cacheDir } = await import("./src/sessions.ts");
         console.log(JSON.stringify({ state: stateDir(), cache: cacheDir() }));`,
      ],
      {
        encoding: "utf8",
        env: Object.fromEntries(
          Object.entries(process.env).filter(
            ([key]) =>
              !["PURR_STATE_DIR", "PURR_CACHE_DIR", "XDG_STATE_HOME", "XDG_CACHE_HOME"].includes(
                key,
              ),
          ),
        ),
      },
    );
    const dirs: unknown = JSON.parse(out);
    assert.ok(dirs && typeof dirs === "object");
    for (const dir of Object.values(dirs).map(String)) {
      assert.ok(dir.startsWith(tmpdir()), `${dir} from ${preload} is not under the temp dir`);
      assert.ok(
        !dir.startsWith(join(homedir(), ".")),
        `${dir} from ${preload} is in user dot-directories`,
      );
    }
  }
});

void test("scripts/test.ts rejects live test files when run without --live", () => {
  const res = spawnSync(process.execPath, ["scripts/test.ts", "test/live/prParity.live.test.ts"], {
    encoding: "utf8",
  });
  assert.notEqual(res.status, 0, "running live test file in standard mode must fail");
  assert.ok(
    res.stderr.includes("live tests"),
    `stderr should mention live tests restriction: ${res.stderr}`,
  );
});

void test("mode parsing rejects unknown flags with usage and exit code 2", () => {
  const res = spawnSync(process.execPath, ["scripts/test.ts", "--unknown-flag"], {
    encoding: "utf8",
  });
  assert.equal(res.status, 2, "unknown flag should exit with code 2");
  assert.equal(res.stderr, USAGE, "stderr should match one-line usage message");
});

void test("mode parsing rejects positional files alongside --web with usage and exit code 2", () => {
  const res = spawnSync(process.execPath, ["scripts/test.ts", "--web", "test/a.test.ts"], {
    encoding: "utf8",
  });
  assert.equal(res.status, 2, "positional args alongside --web should exit with code 2");
  assert.equal(res.stderr, USAGE, "stderr should match one-line usage message");
});

void test("mode parsing rejects multiple mode flags with usage and exit code 2", () => {
  const res = spawnSync(process.execPath, ["scripts/test.ts", "--web", "--perf"], {
    encoding: "utf8",
  });
  assert.equal(res.status, 2, "multiple mode flags should exit with code 2");
  assert.equal(res.stderr, USAGE, "stderr should match one-line usage message");
});

void test("targeted server runs execute only specified fixture files and skip web suite", (t) => {
  const dir = tmpDir(t, "purr-targeted-fixtures-");
  const fixA = join(dir, "fixtureA.test.ts");
  const fixB = join(dir, "fixtureB.test.ts");
  const marker = join(dir, "web-suite-invoked.marker");

  // Symlink test directory because PRELOAD is cwd-relative
  symlinkSync(join(process.cwd(), "test"), join(dir, "test"), "dir");

  writeFileSync(
    fixA,
    `import { test } from "node:test";
     void test("fixture A", () => { console.log("FIXTURE_A_PASSED"); });\n`,
  );
  writeFileSync(
    fixB,
    `import { test } from "node:test";
     void test("fixture B", () => { console.log("FIXTURE_B_PASSED"); });\n`,
  );

  const pkg = {
    name: "targeted-test-pkg",
    scripts: {
      "test:web": `touch "${marker}"`,
    },
  };
  writeFileSync(join(dir, "package.json"), JSON.stringify(pkg));

  const scriptPath = join(process.cwd(), "scripts/test.ts");
  const res = spawnSync(process.execPath, [scriptPath, fixA, fixB], {
    cwd: dir,
    encoding: "utf8",
  });

  assert.equal(res.status, 0, `targeted run failed: ${res.stderr}`);
  const out = `${res.stdout}\n${res.stderr}`;
  assert.ok(out.includes("FIXTURE_A_PASSED"), `output should indicate fixture A ran: ${out}`);
  assert.ok(out.includes("FIXTURE_B_PASSED"), `output should indicate fixture B ran: ${out}`);
  assert.equal(existsSync(marker), false, "web suite marker must not exist; web suite was skipped");
});

void test("--web flag runs only web suite", (t) => {
  const dir = tmpDir(t, "purr-dummy-web-");
  const pkg = {
    name: "dummy-web",
    scripts: {
      "test:web": "echo DUMMY_WEB_RAN",
    },
  };
  writeFileSync(join(dir, "package.json"), JSON.stringify(pkg));

  const scriptPath = join(process.cwd(), "scripts/test.ts");
  const res = spawnSync(process.execPath, [scriptPath, "--web"], {
    cwd: dir,
    encoding: "utf8",
  });

  assert.equal(res.status, 0, `web run failed: ${res.stderr}`);
  assert.ok(res.stdout.includes("DUMMY_WEB_RAN"), `should execute test:web script: ${res.stdout}`);
});

void test("--web --shard=i/n passes the shard to the web suite", (t) => {
  const dir = tmpDir(t, "purr-dummy-web-shard-");
  const pkg = { name: "dummy-web", scripts: { "test:web": "echo DUMMY_WEB_RAN" } };
  writeFileSync(join(dir, "package.json"), JSON.stringify(pkg));
  const res = spawnSync(
    process.execPath,
    [join(process.cwd(), "scripts/test.ts"), "--web", "--shard=2/4"],
    { cwd: dir, encoding: "utf8" },
  );
  assert.equal(res.status, 0, `web shard run failed: ${res.stderr}`);
  assert.ok(res.stdout.includes("DUMMY_WEB_RAN --shard=2/4"), `shard not passed: ${res.stdout}`);
});

void test("a shard outside --server or --web, malformed, out of range or repeated is a usage error", () => {
  for (const args of [
    ["--shard=1/2"],
    ["--perf", "--shard=1/2"],
    ["--live", "--shard=1/2"],
    ["--server", "--shard=0/2"],
    ["--server", "--shard=3/2"],
    ["--server", "--shard=1/2", "--shard=2/2"],
    ["--server", "--shard=1/2", "./test/a.test.ts"],
    ["--web", "--shard=0/2"],
    ["--web", "--shard=3/2"],
    ["--web", "--shard=a/b"],
    ["--web", "--shard=1/2", "--shard=2/2"],
  ]) {
    const res = spawnSync(process.execPath, ["scripts/test.ts", ...args], { encoding: "utf8" });
    assert.equal(res.status, 2, `${args.join(" ")} should exit with code 2`);
    assert.equal(res.stderr, USAGE, `${args.join(" ")}: stderr should be the usage message`);
  }
});

void test("--server runs the whole server suite and skips the web suite", (t) => {
  const dir = tmpDir(t, "purr-server-only-");
  const marker = join(dir, "web-suite-invoked.marker");
  mkdirSync(join(dir, "test", "blocks"), { recursive: true });
  mkdirSync(join(dir, "usage-endpoint", "test"), { recursive: true });
  // The preload is cwd-relative: link the real helpers in.
  symlinkSync(join(process.cwd(), "test", "helpers"), join(dir, "test", "helpers"), "dir");
  writeFileSync(
    join(dir, "test", "a.test.ts"),
    `import { test } from "node:test";
     void test("server fixture", () => { console.log("SERVER_FIXTURE_PASSED"); });\n`,
  );
  writeFileSync(
    join(dir, "test", "blocks", "c.test.ts"),
    `import { test } from "node:test";
     void test("blocks fixture", () => { console.log("BLOCKS_FIXTURE_PASSED"); });\n`,
  );
  writeFileSync(
    join(dir, "usage-endpoint", "test", "b.test.ts"),
    `import { test } from "node:test";
     void test("endpoint fixture", () => { console.log("ENDPOINT_FIXTURE_PASSED"); });\n`,
  );
  const pkg = { name: "server-only", scripts: { "test:web": `touch "${marker}"` } };
  writeFileSync(join(dir, "package.json"), JSON.stringify(pkg));
  const res = spawnSync(process.execPath, [join(process.cwd(), "scripts/test.ts"), "--server"], {
    cwd: dir,
    encoding: "utf8",
  });
  assert.equal(res.status, 0, `server run failed: ${res.stderr}`);
  const out = `${res.stdout}\n${res.stderr}`;
  assert.ok(out.includes("SERVER_FIXTURE_PASSED"), `server fixture should run: ${out}`);
  assert.ok(out.includes("BLOCKS_FIXTURE_PASSED"), `blocks fixture should run: ${out}`);
  assert.ok(out.includes("ENDPOINT_FIXTURE_PASSED"), `endpoint fixture should run: ${out}`);
  assert.equal(existsSync(marker), false, "the web suite must not run");
});

void test("--server --shard=i/n runs one of n disjoint shards that together cover the suite", (t) => {
  const dir = tmpDir(t, "purr-server-shard-");
  mkdirSync(join(dir, "test"));
  mkdirSync(join(dir, "usage-endpoint", "test"), { recursive: true });
  // The preload is cwd-relative: link the real helpers in.
  symlinkSync(join(process.cwd(), "test", "helpers"), join(dir, "test", "helpers"), "dir");
  const names = ["a", "b", "c", "d"];
  for (const name of names) {
    writeFileSync(
      join(dir, "test", `${name}.test.ts`),
      `import { test } from "node:test";
       void test("${name}", () => { console.log("SHARD_FIXTURE_${name}"); });\n`,
    );
  }
  writeFileSync(
    join(dir, "usage-endpoint", "test", "e.test.ts"),
    `import { test } from "node:test";
     void test("e", () => { console.log("SHARD_FIXTURE_e"); });\n`,
  );
  writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "server-shard" }));
  const ran = [1, 2].map((index) => {
    const res = spawnSync(
      process.execPath,
      [join(process.cwd(), "scripts/test.ts"), "--server", `--shard=${index}/2`],
      { cwd: dir, encoding: "utf8" },
    );
    assert.equal(res.status, 0, `server shard ${index} failed: ${res.stderr}`);
    const out = `${res.stdout}\n${res.stderr}`;
    return [...names, "e"].filter((name) => out.includes(`SHARD_FIXTURE_${name}`));
  });
  for (const shard of ran) {
    assert.ok(
      shard.length > 0 && shard.length < 5,
      `each shard runs some files: ${ran.join(" | ")}`,
    );
  }
  assert.deepEqual(
    [...ran[0]!, ...ran[1]!].toSorted(),
    [...names, "e"],
    "the shards run every file exactly once",
  );
});

void test("--live flag runs live tests on targeted live files", (t) => {
  const dir = tmpDir(t, "purr-runner-live-");
  const liveTestFile = join(dir, "throwaway.live.test.ts");
  writeFileSync(
    liveTestFile,
    `import { test } from "node:test";
     void test("throwaway live test", () => {
       console.log("THROWAWAY_LIVE_PASSED");
     });\n`,
  );

  const scriptPath = join(process.cwd(), "scripts/test.ts");
  const res = spawnSync(process.execPath, [scriptPath, "--live", liveTestFile], {
    encoding: "utf8",
  });
  assert.equal(res.status, 0, `--live run failed: ${res.stderr}`);
  const out = `${res.stdout}\n${res.stderr}`;
  assert.ok(
    out.includes("THROWAWAY_LIVE_PASSED"),
    `live run should execute throwaway live test: ${out}`,
  );
  assert.ok(
    !out.includes("prParity.live.test.ts"),
    "live run with explicit file must not execute the real prParity test",
  );
});

void test("--perf mode exits 1 when no perf test files exist", (t) => {
  const dir = tmpDir(t, "purr-no-perf-");
  const scriptPath = join(process.cwd(), "scripts/test.ts");
  const res = spawnSync(process.execPath, [scriptPath, "--perf"], {
    cwd: dir,
    encoding: "utf8",
  });
  assert.equal(res.status, 1, "--perf without perf test files should exit with code 1");
  assert.ok(
    res.stderr.includes("test: no perf test files"),
    `stderr should contain no perf test files message: ${res.stderr}`,
  );
  assert.ok(!res.stdout.includes("Ran") && !res.stderr.includes("Ran"), "no test should run");
});

void test("--live mode exits 1 when no live test files exist", (t) => {
  const dir = tmpDir(t, "purr-no-live-");
  const scriptPath = join(process.cwd(), "scripts/test.ts");
  const res = spawnSync(process.execPath, [scriptPath, "--live"], {
    cwd: dir,
    encoding: "utf8",
  });
  assert.equal(res.status, 1, "--live without live test files should exit with code 1");
  assert.ok(
    res.stderr.includes("test: no live test files"),
    `stderr should contain no live test files message: ${res.stderr}`,
  );
  assert.ok(!res.stdout.includes("Ran") && !res.stderr.includes("Ran"), "no test should run");
});
