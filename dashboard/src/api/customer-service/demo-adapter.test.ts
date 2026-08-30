import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DemoOperatorClient } from "./demo-adapter";

describe("DemoOperatorClient", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal("window", {
      setTimeout: (...args: Parameters<typeof setTimeout>) =>
        setTimeout(...args),
      clearTimeout: (timer: ReturnType<typeof setTimeout>) =>
        clearTimeout(timer),
    });
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("implements the same paged read and claim contract", async () => {
    const client = new DemoOperatorClient();
    const mePromise = client.getMe();
    await vi.advanceTimersByTimeAsync(200);
    const me = await mePromise;
    expect(me.capabilities["draft.generate"]).toBe(false);
    expect(me.capabilities["message.retry"]).toBe(false);

    const listPromise = client.listConversations({ filter: "all", limit: 2 });
    await vi.advanceTimersByTimeAsync(250);
    const page = await listPromise;
    expect(page.items).toHaveLength(2);
    expect(page.hasMore).toBe(true);
    expect(page.items[0]).not.toHaveProperty("messages");

    const conversation = page.items.find(
      (item) => item.mode === "PENDING_REVIEW",
    );
    expect(conversation).toBeDefined();
    const detailPromise = client.getConversation(conversation!.id);
    await vi.advanceTimersByTimeAsync(150);
    const detail = await detailPromise;
    expect(detail).not.toHaveProperty("messages");

    const messagePromise = client.listMessages(conversation!.id, { limit: 2 });
    await vi.advanceTimersByTimeAsync(150);
    const messages = await messagePromise;
    expect(messages.items.length).toBeLessThanOrEqual(2);

    const takeoverPromise = client.takeover(
      conversation!.id,
      conversation!.authorizationVersion,
    );
    await vi.advanceTimersByTimeAsync(400);
    const claimed = await takeoverPromise;
    expect(claimed.mode).toBe("HUMAN");
    const releasePromise = client.release(
      claimed.id,
      claimed.authorizationVersion,
    );
    await vi.advanceTimersByTimeAsync(400);
    expect((await releasePromise).mode).toBe("PENDING_REVIEW");
  });
});
