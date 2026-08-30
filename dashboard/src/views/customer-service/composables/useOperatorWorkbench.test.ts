import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  ConversationDetail,
  ConversationSummary,
  OperatorClient,
  OperatorEvent,
  OperatorIdentity,
} from "@/api/customer-service/contracts";
import { OperatorApiError } from "@/api/customer-service/contracts";
import {
  PENDING_SEND_STORAGE_KEY,
  useOperatorWorkbench,
} from "./useOperatorWorkbench";

let testSessionStorage: Storage;

function memoryStorage(): Storage {
  const values = new Map<string, string>();
  return {
    get length() {
      return values.size;
    },
    clear: () => values.clear(),
    getItem: (key) => values.get(key) ?? null,
    key: (index) => [...values.keys()][index] ?? null,
    removeItem: (key) => values.delete(key),
    setItem: (key, value) => values.set(key, value),
  };
}

function installCrypto(requestIds = ["11111111-1111-4111-8111-111111111111"]) {
  let requestIdIndex = 0;
  const randomUUID = vi.fn(
    () => requestIds[requestIdIndex++] || requestIds[requestIds.length - 1],
  );
  const digest = vi.fn(
    async (_algorithm: AlgorithmIdentifier, data: BufferSource) => {
      const bytes =
        data instanceof ArrayBuffer
          ? new Uint8Array(data)
          : new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
      let state = 2166136261;
      for (const value of bytes) {
        state = Math.imul(state ^ value, 16777619) >>> 0;
      }
      const output = new Uint8Array(32);
      for (let index = 0; index < output.length; index += 1) {
        state = Math.imul(state ^ index, 16777619) >>> 0;
        output[index] = state & 0xff;
      }
      return output.buffer;
    },
  );
  vi.stubGlobal("crypto", { randomUUID, subtle: { digest } });
  return { digest, randomUUID };
}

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
    testSessionStorage = memoryStorage();
    vi.stubGlobal("window", {
      setTimeout: (...args: Parameters<typeof setTimeout>) =>
        setTimeout(...args),
      clearTimeout: (timer: ReturnType<typeof setTimeout>) =>
        clearTimeout(timer),
      setInterval: (...args: Parameters<typeof setInterval>) =>
        setInterval(...args),
      clearInterval: (timer: ReturnType<typeof setInterval>) =>
        clearInterval(timer),
      sessionStorage: testSessionStorage,
    });
    installCrypto();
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

  it("reuses the original UUID and version after response loss and SSE advance", async () => {
    vi.useFakeTimers();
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
    let eventHandler: ((event: OperatorEvent) => void) | undefined;
    let accepted = false;
    const sendMessage = vi
      .fn()
      .mockRejectedValueOnce(new Error("network response lost"))
      .mockImplementationOnce(async () => {
        accepted = true;
        return {
          requestId: "request-1",
          authorizationVersion: 5,
          message: acceptedMessage,
        };
      });
    const refreshed = { ...claimed, authorizationVersion: 5 };
    const client = fakeClient({
      getMe: vi.fn(async () => enabledIdentity),
      listConversations: vi.fn(async () => ({
        items: [
          {
            ...summary(claimed.id),
            mode: "HUMAN" as const,
            assignedOperatorId: identity.id,
            assignedOperatorName: identity.name,
            authorizationVersion: 4,
          },
        ],
        nextCursor: null,
        hasMore: false,
      })),
      sendMessage,
      getConversation: vi
        .fn()
        .mockResolvedValueOnce(claimed)
        .mockResolvedValue(refreshed),
      listMessages: vi.fn(async () => ({
        items: accepted ? [acceptedMessage] : [],
        nextCursor: null,
        hasMore: false,
      })),
      subscribe: vi.fn((handler) => {
        eventHandler = handler;
        return () => undefined;
      }),
    });
    const cryptoSpies = installCrypto();
    const workbench = useOperatorWorkbench(client);
    await workbench.initialize();

    await expect(workbench.sendMessage(" exact text ")).rejects.toThrow(
      "network response lost",
    );
    const stored = testSessionStorage.getItem(PENDING_SEND_STORAGE_KEY);
    expect(stored).not.toContain(" exact text ");
    expect(JSON.parse(stored || "{}")).toMatchObject({
      schemaVersion: 1,
      conversationId: claimed.id,
      clientRequestId: "11111111-1111-4111-8111-111111111111",
      originalAuthorizationVersion: 4,
      state: "uncertain",
    });

    eventHandler?.({
      id: "event-version-5",
      type: "conversation.updated",
      conversationId: claimed.id,
      authorizationVersion: 5,
      occurredAt: "2026-08-30T00:01:00Z",
    });
    await vi.advanceTimersByTimeAsync(200);
    expect(workbench.selectedConversation.value?.authorizationVersion).toBe(5);
    await workbench.sendMessage(" exact text ");

    expect(sendMessage).toHaveBeenCalledTimes(2);
    expect(sendMessage.mock.calls[0][2]).toBe(4);
    expect(sendMessage.mock.calls[1][2]).toBe(4);
    expect(sendMessage.mock.calls[0][3]).toBe(
      "11111111-1111-4111-8111-111111111111",
    );
    expect(sendMessage.mock.calls[1][3]).toBe(sendMessage.mock.calls[0][3]);
    expect(cryptoSpies.randomUUID).toHaveBeenCalledTimes(1);
    expect(workbench.selectedConversation.value?.authorizationVersion).toBe(5);
    expect(workbench.messages.value).toEqual([acceptedMessage]);
    expect(testSessionStorage.getItem(PENDING_SEND_STORAGE_KEY)).toBeNull();
  });

  it("restores the same pending identity after recreating the composable", async () => {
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
      id: "restored-message",
      author: "operator" as const,
      authorName: identity.name,
      content: "restore exact text",
      createdAt: "2026-08-30T00:02:00Z",
      status: "queued" as const,
    };
    const sendMessage = vi
      .fn()
      .mockRejectedValueOnce(new Error("connection closed"))
      .mockResolvedValueOnce({
        requestId: "restored-request",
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
    const cryptoSpies = installCrypto();
    const first = useOperatorWorkbench(client);
    first.operator.value = enabledIdentity;
    first.selectedConversationId.value = claimed.id;
    first.selectedConversation.value = claimed;

    await expect(first.sendMessage("restore exact text")).rejects.toThrow(
      "connection closed",
    );
    expect(testSessionStorage.getItem(PENDING_SEND_STORAGE_KEY)).not.toBeNull();
    first.dispose();

    const recreated = useOperatorWorkbench(client);
    recreated.operator.value = enabledIdentity;
    recreated.selectedConversationId.value = claimed.id;
    recreated.selectedConversation.value = {
      ...claimed,
      authorizationVersion: 5,
    };
    await recreated.sendMessage("restore exact text");

    expect(sendMessage.mock.calls.map((call) => call[2])).toEqual([4, 4]);
    expect(sendMessage.mock.calls[1][3]).toBe(sendMessage.mock.calls[0][3]);
    expect(cryptoSpies.randomUUID).toHaveBeenCalledTimes(1);
    expect(testSessionStorage.getItem(PENDING_SEND_STORAGE_KEY)).toBeNull();
  });

  it("never reuses an uncertain UUID for different exact text", async () => {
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
    const sendMessage = vi
      .fn()
      .mockRejectedValue(new Error("network uncertain"));
    const client = fakeClient({ sendMessage });
    const cryptoSpies = installCrypto([
      "11111111-1111-4111-8111-111111111111",
      "22222222-2222-4222-8222-222222222222",
    ]);
    const workbench = useOperatorWorkbench(client);
    workbench.operator.value = enabledIdentity;
    workbench.selectedConversationId.value = claimed.id;
    workbench.selectedConversation.value = claimed;

    await expect(workbench.sendMessage("first exact text")).rejects.toThrow();
    await expect(workbench.sendMessage("second exact text")).rejects.toThrow();

    expect(sendMessage.mock.calls[0][3]).not.toBe(sendMessage.mock.calls[1][3]);
    expect(cryptoSpies.randomUUID).toHaveBeenCalledTimes(2);
    const stored = testSessionStorage.getItem(PENDING_SEND_STORAGE_KEY) || "";
    expect(stored).not.toContain("first exact text");
    expect(stored).not.toContain("second exact text");
  });

  it("clears pending but preserves composer content after a definite 409", async () => {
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
    const composer = { value: "keep this exact text" };
    const client = fakeClient({
      sendMessage: vi
        .fn()
        .mockRejectedValue(
          new OperatorApiError(
            "client_request_id conflict",
            "IDEMPOTENCY_CONFLICT",
            409,
          ),
        ),
    });
    const workbench = useOperatorWorkbench(client);
    workbench.operator.value = enabledIdentity;
    workbench.selectedConversationId.value = claimed.id;
    workbench.selectedConversation.value = claimed;

    await expect(workbench.sendMessage(composer.value)).rejects.toMatchObject({
      code: "IDEMPOTENCY_CONFLICT",
    });

    expect(composer.value).toBe("keep this exact text");
    expect(testSessionStorage.getItem(PENDING_SEND_STORAGE_KEY)).toBeNull();
  });

  it("turns an uncertain replay version conflict into reconfirmation", async () => {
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
    const sendMessage = vi
      .fn()
      .mockRejectedValueOnce(new Error("response lost"))
      .mockRejectedValueOnce(
        new OperatorApiError(
          "authorization changed",
          "AUTHORIZATION_VERSION_CONFLICT",
          409,
          5,
        ),
      );
    const workbench = useOperatorWorkbench(fakeClient({ sendMessage }));
    workbench.operator.value = enabledIdentity;
    workbench.selectedConversationId.value = claimed.id;
    workbench.selectedConversation.value = claimed;

    await expect(workbench.sendMessage("uncertain text")).rejects.toThrow();
    workbench.selectedConversation.value = {
      ...claimed,
      authorizationVersion: 5,
    };
    await expect(workbench.sendMessage("uncertain text")).rejects.toMatchObject(
      {
        code: "UNCERTAIN_SEND_AUTHORIZATION_CONFLICT",
        currentAuthorizationVersion: 5,
      },
    );

    expect(sendMessage.mock.calls.map((call) => call[2])).toEqual([4, 4]);
    expect(testSessionStorage.getItem(PENDING_SEND_STORAGE_KEY)).toBeNull();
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
