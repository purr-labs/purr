import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import net from "node:net";
import { execSync, spawn } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpDir } from "./helpers/tmp.ts";

interface BunServeInstance {
  port: number;
  stop: () => void;
}

declare const Bun: {
  serve: (options: {
    port: number;
    tls?: { cert: string; key: string };
    fetch: (req: Request) => Response | Promise<Response>;
  }) => BunServeInstance;
};

function isOpensslAvailable(): boolean {
  try {
    execSync("openssl version", { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

void test("integration: in-process transport reaches loopback TLS server through CONNECT proxy using NODE_EXTRA_CA_CERTS", async (t) => {
  if (!isOpensslAvailable()) {
    t.skip("openssl is not available on this system; skipping loopback CA integration test");
    return;
  }

  const dir = tmpDir(t, "purr-ca-test-");
  let tlsServer: BunServeInstance | undefined;
  let proxyServer: http.Server | undefined;

  try {
    const caKey = join(dir, "ca.key");
    const caCrt = join(dir, "ca.crt");
    const serverKeyPath = join(dir, "server.key");
    const serverCsr = join(dir, "server.csr");
    const serverCrtPath = join(dir, "server.crt");
    const extFile = join(dir, "ext.cnf");

    execSync(
      `openssl req -x509 -newkey rsa:2048 -nodes -keyout "${caKey}" -out "${caCrt}" -days 1 -subj "/CN=Test CA"`,
      { stdio: "ignore" },
    );
    execSync(
      `openssl req -newkey rsa:2048 -nodes -keyout "${serverKeyPath}" -out "${serverCsr}" -subj "/CN=127.0.0.1"`,
      { stdio: "ignore" },
    );
    writeFileSync(extFile, "subjectAltName=IP:127.0.0.1\n");
    execSync(
      `openssl x509 -req -in "${serverCsr}" -CA "${caCrt}" -CAkey "${caKey}" -CAcreateserial -out "${serverCrtPath}" -days 1 -extfile "${extFile}"`,
      { stdio: "ignore" },
    );

    const serverCert = readFileSync(serverCrtPath, "utf8");
    const serverKey = readFileSync(serverKeyPath, "utf8");

    tlsServer = Bun.serve({
      port: 0,
      tls: {
        cert: serverCert,
        key: serverKey,
      },
      fetch(req: Request) {
        return new Response(JSON.stringify({ ok: true, path: new URL(req.url).pathname }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      },
    });

    let connectCount = 0;
    proxyServer = http.createServer();
    proxyServer.on("connect", (req, clientSocket, head) => {
      connectCount++;
      const [host, port] = (req.url ?? "").split(":");
      const srvSocket = net.connect(Number(port), host, () => {
        clientSocket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
        srvSocket.write(head);
        srvSocket.pipe(clientSocket);
        clientSocket.pipe(srvSocket);
      });
      srvSocket.on("error", () => clientSocket.destroy());
      clientSocket.on("error", () => srvSocket.destroy());
    });

    await new Promise<void>((resolve) => proxyServer!.listen(0, "127.0.0.1", () => resolve()));
    const proxyAddress = proxyServer.address();
    assert.ok(proxyAddress && typeof proxyAddress !== "string");
    const proxyPort = proxyAddress.port;

    // Child script that imports fetchGitHubTransport and sends a request
    const childScript = `
      import { fetchGitHubTransport } from "./src/githubTransport.ts";

      const host = "127.0.0.1:${tlsServer.port}";
      const profile = {
        host,
        rest: "https://" + host,
        graphql: "https://" + host + "/graphql",
        uploads: null,
        web: "https://" + host,
      };

      const lease = {
        kind: "current",
        generation: 1,
        profile,
        principal: { host, userId: "1", login: "test" },
        writable: true,
        accountKey: "account-under-test",
        authorize: (url) => "mock-token",
      };

      const transport = fetchGitHubTransport({
        isCurrent: () => true,
        version: "0.2.0",
      });

      const res = await transport(lease, {
        method: "GET",
        endpoint: "rest",
        path: "/repos/test/ping",
        write: false,
      });

      console.log(JSON.stringify({ status: res.status, body: res.body }));
    `;

    const child = spawn(process.execPath, ["-e", childScript], {
      env: {
        ...process.env,
        HTTPS_PROXY: `http://127.0.0.1:${proxyPort}`,
        NODE_EXTRA_CA_CERTS: caCrt,
      },
    });

    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => {
      stdout += d.toString();
    });
    child.stderr.on("data", (d) => {
      stderr += d.toString();
    });

    const exitCode = await new Promise<number>((resolve) => child.on("close", resolve));
    assert.equal(exitCode, 0, `Child exited with code ${exitCode}. stderr: ${stderr}`);

    const result = JSON.parse(stdout.trim());
    assert.equal(result.status, 200);
    assert.equal(JSON.parse(result.body).ok, true);
    assert.equal(connectCount, 1, "Proxy should have observed exactly one CONNECT");
  } finally {
    tlsServer?.stop();
    proxyServer?.close();
  }
});

void test("bin/purr.ts executes with --use-system-ca via PURR_PRINT_EXEC_ARGV=1", async () => {
  const purrPath = join(process.cwd(), "bin", "purr.ts");
  const child = spawn(purrPath, [], {
    env: {
      ...process.env,
      PURR_PRINT_EXEC_ARGV: "1",
    },
  });

  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (d) => {
    stdout += d.toString();
  });
  child.stderr.on("data", (d) => {
    stderr += d.toString();
  });

  const exitCode = await new Promise<number>((resolve) => child.on("close", resolve));
  assert.equal(exitCode, 0, `purr exited with ${exitCode}. stderr: ${stderr}`);

  const execArgv: string[] = JSON.parse(stdout.trim());
  assert.ok(
    execArgv.includes("--use-system-ca"),
    `execArgv must contain --use-system-ca, got: ${JSON.stringify(execArgv)}`,
  );
});

void test("install/install.sh wrapper line includes --use-system-ca", () => {
  const content = readFileSync(join(process.cwd(), "install", "install.sh"), "utf8");
  assert.ok(
    content.includes("printf 'exec %s --no-env-file --config=%s --use-system-ca %s \"$@\"\\n'"),
    "install.sh must write wrapper with --use-system-ca between --config and cli.mjs",
  );
});

void test("install/install.ps1 wrapper line includes --use-system-ca", () => {
  const content = readFileSync(join(process.cwd(), "install", "install.ps1"), "utf8");
  assert.ok(
    content.includes(
      '--no-env-file "--config=%~dp0..\\server\\bunfig.toml" --use-system-ca "%~dp0..\\server\\cli.mjs"',
    ),
    "install.ps1 must write purr.cmd wrapper with --use-system-ca between --config and cli.mjs",
  );
});

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null;

void test("package.json scripts running the server pass --use-system-ca", () => {
  const pkgContent = readFileSync(join(process.cwd(), "package.json"), "utf8");
  const pkg: unknown = JSON.parse(pkgContent);
  assert.ok(isRecord(pkg) && isRecord(pkg["scripts"]));
  const scripts = pkg["scripts"];
  const serverScripts = ["start", "dev:server"].filter((name) => typeof scripts[name] === "string");
  assert.ok(
    serverScripts.length > 0,
    "package.json should have a server script (start or dev:server)",
  );
  for (const name of serverScripts) {
    const script = scripts[name];
    assert.ok(typeof script === "string");
    assert.ok(
      script.includes("--use-system-ca"),
      `Script ${name} (${script}) must include --use-system-ca`,
    );
  }
});
