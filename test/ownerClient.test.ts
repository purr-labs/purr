import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { ownerClient, OwnerRequestError } from "../src/ownerClient.ts";
import type { OwnerInfo } from "../src/prOwners.ts";

void test("an owner that dies mid-answer fails the request instead of hanging it", async (t) => {
  const server = createServer((_req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.write('{"a":', () => {
      res.socket?.destroy();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  const address = server.address();
  assert.ok(address && typeof address === "object");
  const port = address.port;

  const timeout = new Promise<never>((_, reject) => {
    const timer = setTimeout(() => {
      reject(new Error("timed out waiting for owner request to settle"));
    }, 2000);
    timer.unref();
  });

  const ref = { owner: "octo", repo: "smoke", number: 1 };
  const owner: OwnerInfo = {
    host: "127.0.0.1",
    pid: process.pid,
    cwd: process.cwd(),
    port,
    instance: undefined,
  };

  await assert.rejects(Promise.race([ownerClient(owner, ref), timeout]), OwnerRequestError);
});
