import { afterEach, describe, expect, it, vi } from "vitest";

import { ApiError, api, send } from "./api.ts";

const respond = (status: number, body: string | null): Response =>
  new Response(body, {
    status,
    headers: body === null ? {} : { "content-type": "application/json" },
  });

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("api transport", () => {
  it("resolves a 204 with no body to undefined", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(respond(204, null)));
    await expect(send("POST", "/api/x", {})).resolves.toBeUndefined();
  });

  it("keeps the whole error body on ApiError.payload", async () => {
    const body = {
      error: "pin changed",
      code: "confirm_changed",
      box: { headRefOid: "a" },
      operation: { opId: "op1" },
    };
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(respond(409, JSON.stringify(body))));
    const error = await api("/api/x").catch((caught: unknown) => caught);
    if (!(error instanceof ApiError)) throw new Error("expected an ApiError");
    expect(error.code).toBe("confirm_changed");
    expect(error.payload).toEqual(body);
  });
});
