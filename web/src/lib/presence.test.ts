import { afterEach, describe, expect, it, vi } from "vitest";
import type { PresenceBody } from "@purr/api-types";
import { useUi } from "../store.ts";
import { resendPresence, startPresence, windowId } from "./presence.ts";

const ref = (number: number, owner = "Octo") => ({ owner, repo: "Smoke", number });

describe("presence", () => {
  afterEach(() => {
    vi.useRealTimers();
    useUi.setState({ tabs: [] });
  });

  it("sends the tab strip at once, again when a tab opens, and not for other changes", () => {
    useUi.setState({ tabs: [ref(1)] });
    const sent: PresenceBody[] = [];
    const stop = startPresence(async (body) => {
      sent.push(body);
    });
    expect(sent).toEqual([{ window: windowId, seq: 1, prs: ["octo/smoke#1"] }]);
    useUi.setState({ tabs: [ref(1), ref(2, "octo")] });
    expect(sent.at(-1)).toEqual({
      window: windowId,
      seq: 2,
      prs: ["octo/smoke#1", "octo/smoke#2"],
    });
    useUi.setState({ lightboxImage: null });
    useUi.setState({ tabs: [ref(2), ref(1)] });
    expect(sent).toHaveLength(2);
    stop();
  });

  it("resends every 30 seconds and when asked, with a rising seq", () => {
    vi.useFakeTimers();
    useUi.setState({ tabs: [ref(1)] });
    const sent: PresenceBody[] = [];
    const stop = startPresence(async (body) => {
      sent.push(body);
    });
    vi.advanceTimersByTime(30_000);
    resendPresence();
    expect(sent.map((b) => b.seq)).toEqual([1, 2, 3]);
    stop();
    vi.advanceTimersByTime(60_000);
    expect(sent).toHaveLength(3);
  });

  it("sends a JSON body to PUT /api/presence by default", async () => {
    useUi.setState({ tabs: [ref(7)] });
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValue(new Response(JSON.stringify({ ok: true }), { status: 200 }));
    const stop = startPresence();
    await vi.waitFor(() => expect(fetchSpy).toHaveBeenCalled());
    const [url, init] = fetchSpy.mock.calls[0]!;
    expect(typeof url === "string" ? url : "").toContain("/api/presence");
    expect(init?.method).toBe("PUT");
    expect(typeof init?.body === "string" ? JSON.parse(init.body) : null).toEqual({
      window: windowId,
      seq: 1,
      prs: ["octo/smoke#7"],
    });
    stop();
    fetchSpy.mockRestore();
  });
});
