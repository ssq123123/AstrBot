import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  ConversationDetail,
  ConversationSummary,
  OperatorClient,
  OperatorEvent,
  OperatorIdentity,
} from "@/api/customer-service/contracts";
import { useOperatorWorkbench } from "./useOperatorWorkbench";

const identity: OperatorIdentity = {
  id: "operator-1",
  name: "Operator One",
  role: "operator",
  capabilities: {
    "conversation.read": true,
    "conversation.takeover": true,
    "conversation.release": true,
    "message.send": false,
    "draft.generate": false,
    "message.retry": false,
  },
  accessibleQueues: ["queue-1"],
};

function detail(id: string): ConversationDetail {
  return {
    id,
    accountId: "account-1",
    queueId: "queue-1",
    queueName: "Queue One",
    customer: {
      id: `customer-${id}`,
      name: `Customer ${id}`,
      initials: "C",
      channel: "wechat",
      channelIdentity: `wxid-${id}`,
      tier: "",
      location: "",
      summary: "",
      tags: [],
      riskFlags: [],
      businessFacts: [],
      history: [],
    },
    mode: "PENDING_REVIEW",
    assignedOperatorId: null,
    assignedOperatorName: null,
    authorizationVersion: 1,
    unreadCount: 0,
    waitStartedAt: "2026-08-30T00:00:00Z",
    slaMinutes: 15,
    updatedAt: "2026-08-30T00:00:00Z",
    lastMessage: id,
    tags: [],
  };
}

function summary(id: string): ConversationSummary {
  const value = detail(id);
  return {
    id: value.id,
    accountId: value.accountId,
    queueId: value.queueId,
    customer: value.customer,
    mode: value.mode,
    assignedOperatorId: value.assignedOperatorId,
    assignedOperatorName: value.assignedOperatorName,
    authorizationVersion: value.authorizationVersion,
    unreadCount: value.unreadCount,
    waitStartedAt: value.waitStartedAt,
    slaMinutes: value.slaMinutes,
    updatedAt: value.updatedAt,
    lastMessage: value.lastMessage,
    tags: value.tags,
  };
}

function fakeClient(overrides: Partial<OperatorClient> = {}): OperatorClient {
  return {
    mode: "http",
    getMe: vi.fn(async () => identity),
    listQueues: vi.fn(async () => []),
    listConversations: vi.fn(async () => ({
      items: [],
      nextCursor: null,
      hasMore: false,
    })),
    getConversation: vi.fn(async (id) => detail(id)),
    listMessages: vi.fn(async () => ({
      items: [],
      nextCursor: null,
      hasMore: false,
    })),
    markRead: vi.fn(async (id) => detail(id)),
    takeover: vi.fn(async (id) => detail(id)),
    release: vi.fn(async (id) => detail(id)),
    createDraft: vi.fn(),
    sendMessage: vi.fn(),
    retryMessage: vi.fn(),
    subscribe: vi.fn(() => () => undefined),
    ...overrides,
  };
}

describe("useOperatorWorkbench", () => {
  beforeEach(() => {
    vi.stubGlobal("window", {
      setTimeout: (...args: Parameters<typeof setTimeout>) =>
        setTimeout(...args),
      clearTimeout: (timer: ReturnType<typeof setTimeout>) =>
        clearTimeout(timer),
      setInterval: (...args: Parameters<typeof setInterval>) =>
        setInterval(...args),
      clearInterval: (timer: ReturnType<typeof setInterval>) =>
        clearInterval(timer),
    });
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("does not let an older detail request overwrite a rapid switch", async () => {
    let resolveA: ((value: ConversationDetail) => void) | undefined;
    let resolveB: ((value: ConversationDetail) => void) | undefined;
    const client = fakeClient({
      getConversation: vi.fn(
        (id) =>
          new Promise<ConversationDetail>((resolve) => {
            if (id === "a") resolveA = resolve;
            else resolveB = resolve;
          }),
      ),
    });
    const workbench = useOperatorWorkbench(client);

    const selectingA = workbench.selectConversation("a");
    const selectingB = workbench.selectConversation("b");
    resolveB?.(detail("b"));
    await selectingB;
    resolveA?.(detail("a"));
    await selectingA;

    expect(workbench.selectedConversationId.value).toBe("b");
    expect(workbench.selectedConversation.value?.id).toBe("b");
  });

  it("never calls disabled draft, send, or retry methods", async () => {
    const client = fakeClient();
    const workbench = useOperatorWorkbench(client);
    workbench.operator.value = identity;
    workbench.selectedConversationId.value = "conversation-1";
    workbench.selectedConversation.value = detail("conversation-1");

    await workbench.createDraft();
    await workbench.sendMessage("text");
    await workbench.retryMessage("message-1");

    expect(client.createDraft).not.toHaveBeenCalled();
    expect(client.sendMessage).not.toHaveBeenCalled();
    expect(client.retryMessage).not.toHaveBeenCalled();
  });

  it("reuses one browser request ID after network failure and adopts queued state", async () => {
    const enabledIdentity: OperatorIdentity = {
      ...identity,
      capabilities: { ...identity.capabilities, "message.send": true },
    };
    const claimed: ConversationDetail = {
      ...detail("conversation-1"),
      mode: "HUMAN",
      assignedOperatorId: identity.id,
      assignedOperatorName: identity.name,
      authorizationVersion: 4,
    };
    const acceptedMessage = {
      id: "queued-message",
      author: "operator" as const,
      authorName: identity.name,
      content: " exact text ",
      createdAt: "2026-08-30T00:01:00Z",
      status: "queued" as const,
    };
    const sendMessage = vi
      .fn()
      .mockRejectedValueOnce(new Error("network response lost"))
      .mockResolvedValueOnce({
        requestId: "request-1",
        authorizationVersion: 5,
        message: acceptedMessage,
      });
    const client = fakeClient({
      sendMessage,
      getConversation: vi.fn(async () => ({
        ...claimed,
        authorizationVersion: 5,
      })),
      listMessages: vi.fn(async () => ({
        items: [acceptedMessage],
        nextCursor: null,
        hasMore: false,
      })),
    });
    vi.stubGlobal("crypto", {
      randomUUID: vi.fn(() => "11111111-1111-4111-8111-111111111111"),
    });
    const workbench = useOperatorWorkbench(client);
    workbench.operator.value = enabledIdentity;
    workbench.selectedConversationId.value = claimed.id;
    workbench.selectedConversation.value = claimed;

    await expect(workbench.sendMessage(" exact text ")).rejects.toThrow(
      "network response lost",
    );
    await workbench.sendMessage(" exact text ");

    expect(sendMessage).toHaveBeenCalledTimes(2);
    expect(sendMessage.mock.calls[0][3]).toBe(
      "11111111-1111-4111-8111-111111111111",
    );
    expect(sendMessage.mock.calls[1][3]).toBe(sendMessage.mock.calls[0][3]);
    expect(workbench.selectedConversation.value?.authorizationVersion).toBe(5);
    expect(workbench.messages.value).toEqual([acceptedMessage]);
  });

  it("coalesces an SSE burst into one bounded list and detail refresh", async () => {
    vi.useFakeTimers();
    let eventHandler: ((event: OperatorEvent) => void) | undefined;
    const listConversations = vi.fn(async () => ({
      items: [summary("conversation-1")],
      nextCursor: null,
      hasMore: false,
    }));
    const getConversation = vi.fn(async () => detail("conversation-1"));
    const client = fakeClient({
      listConversations,
      getConversation,
      subscribe: vi.fn((handler) => {
        eventHandler = handler;
        return () => undefined;
      }),
    });
    const workbench = useOperatorWorkbench(client);
    await workbench.initialize();

    for (let index = 1; index <= 20; index += 1) {
      eventHandler?.({
        id: String(index),
        type: "conversation.updated",
        conversationId: "conversation-1",
        authorizationVersion: 1,
        occurredAt: "2026-08-30T00:00:00Z",
      });
    }
    await vi.advanceTimersByTimeAsync(200);

    expect(listConversations).toHaveBeenCalledTimes(2);
    expect(getConversation).toHaveBeenCalledTimes(2);
  });
});
