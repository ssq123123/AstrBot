import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  AiDraft,
  ConversationDetail,
  ConversationSummary,
  OperatorClient,
  OperatorEvent,
  OperatorIdentity,
} from "@/api/customer-service/contracts";
import { OperatorApiError } from "@/api/customer-service/contracts";
import {
  PENDING_DRAFT_CREATE_STORAGE_KEY,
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
    draftGenerateAvailable: true,
    draftGenerateUnavailableReason: null,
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

function readyDraft(attemptId: string): AiDraft {
  return {
    draftId: `draft-${attemptId}`,
    attemptId,
    content: "Grounded operator guidance",
    groundingStatus: "grounded",
    risk: "low",
    riskCodes: [],
    usedRefIds: ["ref-1"],
    citations: [
      {
        refId: "ref-1",
        bindingId: "binding-1",
        bindingVersion: 1,
        knowledgeBaseId: "kb-1",
        knowledgeId: "knowledge-1",
        chunkId: "chunk-1",
        sourceTitle: "Policy",
        snippet: "Bounded evidence",
        score: 0.9,
        rank: 1,
        retrievedAt: "2026-08-30T00:00:00Z",
      },
    ],
    authorizationVersion: 4,
    createdAt: "2026-08-30T00:00:00Z",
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
    getDraftAttempt: vi.fn(),
    getLatestDraftAttempt: vi.fn(),
    recordDraftPilotEvent: vi.fn(
      async (
        _conversationId,
        _draftId,
        clientEventId,
        eventType,
        reasonCode,
      ) => ({
        eventId: "event-1",
        clientEventId,
        eventType,
        reasonCode: reasonCode ?? null,
        occurredAt: "2026-08-30T00:00:00Z",
      }),
    ),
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

  it("does not call create for a queue without pilot availability", async () => {
    const enabledIdentity: OperatorIdentity = {
      ...identity,
      capabilities: { ...identity.capabilities, "draft.generate": true },
    };
    const unavailable = {
      ...detail("conversation-1"),
      mode: "HUMAN" as const,
      assignedOperatorId: identity.id,
      assignedOperatorName: identity.name,
      draftGenerateAvailable: false,
      draftGenerateUnavailableReason: "PILOT_ASSIGNMENT_REQUIRED" as const,
    };
    const client = fakeClient();
    const workbench = useOperatorWorkbench(client);
    workbench.operator.value = enabledIdentity;
    workbench.selectedConversationId.value = unavailable.id;
    workbench.selectedConversation.value = unavailable;

    await workbench.createDraft();

    expect(workbench.canGenerateDraft.value).toBe(false);
    expect(workbench.draftGenerateUnavailableReason.value).toBe(
      "PILOT_ASSIGNMENT_REQUIRED",
    );
    expect(client.createDraft).not.toHaveBeenCalled();
  });

  it("replays an uncertain pilot event once with the same UUID", async () => {
    vi.useFakeTimers();
    installCrypto(["12121212-1212-4212-8212-121212121212"]);
    const recordDraftPilotEvent = vi
      .fn()
      .mockRejectedValueOnce(new Error("network uncertain"))
      .mockResolvedValueOnce({
        eventId: "event-1",
        clientEventId: "12121212-1212-4212-8212-121212121212",
        eventType: "VIEWED",
        reasonCode: null,
        occurredAt: "2026-08-31T00:00:00Z",
      });
    const workbench = useOperatorWorkbench(
      fakeClient({ recordDraftPilotEvent }),
    );
    workbench.selectedConversationId.value = "conversation-1";
    workbench.selectedConversation.value = detail("conversation-1");
    workbench.draft.value = readyDraft("attempt-viewed");

    workbench.recordDraftViewed();
    await vi.advanceTimersByTimeAsync(0);
    expect(recordDraftPilotEvent).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1_000);

    expect(recordDraftPilotEvent).toHaveBeenCalledTimes(2);
    expect(recordDraftPilotEvent.mock.calls.map((call) => call[2])).toEqual([
      "12121212-1212-4212-8212-121212121212",
      "12121212-1212-4212-8212-121212121212",
    ]);
    expect(recordDraftPilotEvent.mock.calls[0].slice(3)).toEqual([
      "VIEWED",
      undefined,
    ]);
  });

  it("reports inserted and dismissed actions without throwing", async () => {
    installCrypto([
      "13131313-1313-4313-8313-131313131313",
      "14141414-1414-4414-8414-141414141414",
    ]);
    const recordDraftPilotEvent = vi.fn(async () => ({
      eventId: "event-1",
      clientEventId: "event-client",
      eventType: "INSERTED" as const,
      reasonCode: null,
      occurredAt: "2026-08-31T00:00:00Z",
    }));
    const workbench = useOperatorWorkbench(
      fakeClient({ recordDraftPilotEvent }),
    );
    workbench.selectedConversationId.value = "conversation-1";
    workbench.selectedConversation.value = detail("conversation-1");
    workbench.draft.value = readyDraft("attempt-actions");

    workbench.recordDraftInserted();
    workbench.dismissDraft("TONE_UNSUITABLE");
    await Promise.resolve();
    await Promise.resolve();

    expect(
      recordDraftPilotEvent.mock.calls.map((call) => call.slice(3)),
    ).toEqual([
      ["INSERTED", undefined],
      ["DISMISSED", "TONE_UNSUITABLE"],
    ]);
  });

  it("does not report regenerated when the new Draft POST fails", async () => {
    const enabledIdentity: OperatorIdentity = {
      ...identity,
      capabilities: { ...identity.capabilities, "draft.generate": true },
    };
    const claimed = {
      ...detail("conversation-1"),
      mode: "HUMAN" as const,
      assignedOperatorId: identity.id,
      assignedOperatorName: identity.name,
      authorizationVersion: 4,
    };
    const recordDraftPilotEvent = vi.fn();
    const client = fakeClient({
      createDraft: vi.fn().mockRejectedValue(new Error("create failed")),
      recordDraftPilotEvent,
    });
    const workbench = useOperatorWorkbench(client);
    workbench.operator.value = enabledIdentity;
    workbench.selectedConversationId.value = claimed.id;
    workbench.selectedConversation.value = claimed;
    workbench.draft.value = readyDraft("attempt-old");

    await expect(workbench.createDraft()).rejects.toThrow("create failed");

    expect(recordDraftPilotEvent).not.toHaveBeenCalled();
  });

  it("reports regenerated for the old Draft only after an accepted Attempt", async () => {
    installCrypto([
      "21212121-2121-4121-8121-212121212121",
      "22222222-2222-4222-8222-222222222222",
    ]);
    const enabledIdentity: OperatorIdentity = {
      ...identity,
      capabilities: { ...identity.capabilities, "draft.generate": true },
    };
    const claimed = {
      ...detail("conversation-1"),
      mode: "HUMAN" as const,
      assignedOperatorId: identity.id,
      assignedOperatorName: identity.name,
      authorizationVersion: 4,
    };
    const oldDraft = readyDraft("attempt-old");
    const order: string[] = [];
    const createDraft = vi.fn(
      async (
        _conversationId: string,
        _authorizationVersion: number,
        _clientRequestId: string,
        _generationPreference: "auto" | "fast" | "deep",
      ) => {
        order.push("accepted");
        return {
          attemptId: "attempt-new",
          state: "PENDING" as const,
          authorizationVersion: 4,
        };
      },
    );
    const getDraftAttempt = vi.fn(async () => ({
      attemptId: "attempt-new",
      state: "READY" as const,
      stage: "FINALIZE" as const,
      authorizationVersion: 4,
      errorCode: null,
      draft: readyDraft("attempt-new"),
    }));
    const recordDraftPilotEvent = vi.fn(async () => {
      order.push("regenerated");
      return {
        eventId: "event-regenerated",
        clientEventId: "22222222-2222-4222-8222-222222222222",
        eventType: "REGENERATED" as const,
        reasonCode: null,
        occurredAt: "2026-08-31T00:00:00Z",
      };
    });
    const workbench = useOperatorWorkbench(
      fakeClient({ createDraft, getDraftAttempt, recordDraftPilotEvent }),
    );
    workbench.operator.value = enabledIdentity;
    workbench.selectedConversationId.value = claimed.id;
    workbench.selectedConversation.value = claimed;
    workbench.draft.value = oldDraft;

    await workbench.createDraft("deep");
    await Promise.resolve();

    expect(createDraft).toHaveBeenCalledTimes(1);
    expect(createDraft.mock.calls[0][3]).toBe("deep");
    expect(order.slice(0, 2)).toEqual(["accepted", "regenerated"]);
    expect(recordDraftPilotEvent).toHaveBeenCalledWith(
      claimed.id,
      oldDraft.draftId,
      "22222222-2222-4222-8222-222222222222",
      "REGENERATED",
      undefined,
    );
  });

  it("retains the old Draft until an uncertain create is recovered", async () => {
    installCrypto([
      "23232323-2323-4323-8323-232323232323",
      "24242424-2424-4424-8424-242424242424",
    ]);
    const enabledIdentity: OperatorIdentity = {
      ...identity,
      capabilities: { ...identity.capabilities, "draft.generate": true },
    };
    const claimed = {
      ...detail("conversation-1"),
      mode: "HUMAN" as const,
      assignedOperatorId: identity.id,
      assignedOperatorName: identity.name,
      authorizationVersion: 4,
    };
    const oldDraft = readyDraft("attempt-old-uncertain");
    const createDraft = vi
      .fn()
      .mockRejectedValueOnce(new Error("response lost"))
      .mockResolvedValueOnce({
        attemptId: "attempt-recovered",
        state: "PENDING" as const,
        authorizationVersion: 4,
      });
    const getDraftAttempt = vi.fn(async () => ({
      attemptId: "attempt-recovered",
      state: "READY" as const,
      stage: "FINALIZE" as const,
      authorizationVersion: 4,
      errorCode: null,
      draft: readyDraft("attempt-recovered"),
    }));
    const recordDraftPilotEvent = vi.fn(
      async (_conversationId: string, _draftId: string) => ({
        eventId: "event-recovered",
        clientEventId: "24242424-2424-4424-8424-242424242424",
        eventType: "REGENERATED" as const,
        reasonCode: null,
        occurredAt: "2026-08-31T00:00:00Z",
      }),
    );
    const workbench = useOperatorWorkbench(
      fakeClient({ createDraft, getDraftAttempt, recordDraftPilotEvent }),
    );
    workbench.operator.value = enabledIdentity;
    workbench.selectedConversationId.value = claimed.id;
    workbench.selectedConversation.value = claimed;
    workbench.draft.value = oldDraft;

    await expect(workbench.createDraft()).rejects.toThrow("response lost");
    const stored = JSON.parse(
      testSessionStorage.getItem(PENDING_DRAFT_CREATE_STORAGE_KEY) || "{}",
    );
    expect(stored.regeneratedFromDraftId).toBe(oldDraft.draftId);
    expect(recordDraftPilotEvent).not.toHaveBeenCalled();

    await workbench.createDraft();
    await Promise.resolve();

    expect(createDraft.mock.calls[1][2]).toBe(createDraft.mock.calls[0][2]);
    expect(recordDraftPilotEvent).toHaveBeenCalledTimes(1);
    expect(recordDraftPilotEvent.mock.calls[0][1]).toBe(oldDraft.draftId);
  });

  it("accepts only one local dismissal reason for each Draft", async () => {
    const recordDraftPilotEvent = vi
      .fn()
      .mockRejectedValue(new Error("network uncertain"));
    const workbench = useOperatorWorkbench(
      fakeClient({ recordDraftPilotEvent }),
    );
    workbench.selectedConversationId.value = "conversation-1";
    workbench.selectedConversation.value = detail("conversation-1");
    workbench.draft.value = readyDraft("attempt-dismiss-once");

    expect(workbench.dismissDraft("TONE_UNSUITABLE")).toBe(true);
    expect(workbench.dismissDraft("FACTUALLY_INCORRECT")).toBe(false);
    await Promise.resolve();

    expect(workbench.draftDismissalSubmitted.value).toBe(true);
    expect(recordDraftPilotEvent).toHaveBeenCalledTimes(1);
    expect(recordDraftPilotEvent.mock.calls[0].slice(3)).toEqual([
      "DISMISSED",
      "TONE_UNSUITABLE",
    ]);
  });

  it("blocks stale Draft provenance and then permits explicit manual send", async () => {
    installCrypto();
    const enabledIdentity: OperatorIdentity = {
      ...identity,
      capabilities: {
        ...identity.capabilities,
        "message.send": true,
        "draft.generate": true,
      },
    };
    const claimed: ConversationDetail = {
      ...detail("conversation-1"),
      mode: "HUMAN",
      assignedOperatorId: identity.id,
      assignedOperatorName: identity.name,
      authorizationVersion: 5,
    };
    const sendMessage = vi.fn(async () => ({
      requestId: "request-1",
      authorizationVersion: 6,
      message: {
        id: "message-1",
        author: "operator" as const,
        authorName: identity.name,
        content: "preserved edited text",
        createdAt: "2026-08-30T00:01:00Z",
        status: "queued" as const,
      },
    }));
    const workbench = useOperatorWorkbench(fakeClient({ sendMessage }));
    workbench.operator.value = enabledIdentity;
    workbench.selectedConversationId.value = claimed.id;
    workbench.selectedConversation.value = claimed;
    workbench.draft.value = readyDraft("attempt-stale");
    workbench.draftAttempt.value = {
      attemptId: "attempt-stale",
      state: "READY",
      stage: "FINALIZE",
      authorizationVersion: 4,
      errorCode: null,
      draft: readyDraft("attempt-stale"),
    };

    await expect(
      workbench.sendMessage("preserved edited text", "draft-attempt-stale"),
    ).rejects.toMatchObject({ code: "SOURCE_DRAFT_STALE_LOCAL" });
    expect(sendMessage).not.toHaveBeenCalled();

    await workbench.sendMessage("preserved edited text");
    expect(sendMessage).toHaveBeenCalledWith(
      claimed.id,
      "preserved edited text",
      5,
      "11111111-1111-4111-8111-111111111111",
      undefined,
    );
  });

  it("never reuses an uncertain send UUID for a different Draft source", async () => {
    installCrypto([
      "11111111-1111-4111-8111-111111111111",
      "22222222-2222-4222-8222-222222222222",
    ]);
    const enabledIdentity: OperatorIdentity = {
      ...identity,
      capabilities: {
        ...identity.capabilities,
        "message.send": true,
        "draft.generate": true,
      },
    };
    const claimed: ConversationDetail = {
      ...detail("conversation-1"),
      mode: "HUMAN",
      assignedOperatorId: identity.id,
      assignedOperatorName: identity.name,
      authorizationVersion: 4,
    };
    const sendMessage = vi.fn().mockRejectedValue(new Error("response lost"));
    const workbench = useOperatorWorkbench(fakeClient({ sendMessage }));
    workbench.operator.value = enabledIdentity;
    workbench.selectedConversationId.value = claimed.id;
    workbench.selectedConversation.value = claimed;
    workbench.draft.value = readyDraft("attempt-1");

    await expect(
      workbench.sendMessage("Grounded operator guidance", "draft-attempt-1"),
    ).rejects.toThrow();
    workbench.draft.value = readyDraft("attempt-2");
    await expect(
      workbench.sendMessage("Grounded operator guidance", "draft-attempt-2"),
    ).rejects.toThrow();

    expect(sendMessage.mock.calls.map((call) => call[3])).toEqual([
      "11111111-1111-4111-8111-111111111111",
      "22222222-2222-4222-8222-222222222222",
    ]);
    expect(sendMessage.mock.calls.map((call) => call[4])).toEqual([
      "draft-attempt-1",
      "draft-attempt-2",
    ]);
  });

  it("posts once, polls with a bound interval, and publishes a READY Draft", async () => {
    vi.useFakeTimers();
    installCrypto(["11111111-1111-4111-8111-111111111111"]);
    const enabledIdentity: OperatorIdentity = {
      ...identity,
      capabilities: { ...identity.capabilities, "draft.generate": true },
    };
    const claimed = {
      ...detail("conversation-1"),
      mode: "HUMAN" as const,
      assignedOperatorId: identity.id,
      assignedOperatorName: identity.name,
      authorizationVersion: 4,
    };
    const createDraft = vi.fn(async () => ({
      attemptId: "attempt-1",
      state: "PENDING" as const,
      authorizationVersion: 4,
    }));
    const getDraftAttempt = vi
      .fn()
      .mockResolvedValueOnce({
        attemptId: "attempt-1",
        state: "CLAIMED",
        stage: "RETRIEVAL",
        authorizationVersion: 4,
        errorCode: null,
        draft: null,
      })
      .mockResolvedValueOnce({
        attemptId: "attempt-1",
        state: "READY",
        stage: "FINALIZE",
        authorizationVersion: 4,
        errorCode: null,
        draft: readyDraft("attempt-1"),
      });
    const sendMessage = vi.fn();
    const workbench = useOperatorWorkbench(
      fakeClient({ createDraft, getDraftAttempt, sendMessage }),
    );
    workbench.operator.value = enabledIdentity;
    workbench.selectedConversationId.value = claimed.id;
    workbench.selectedConversation.value = claimed;

    const pending = workbench.createDraft();
    await vi.advanceTimersByTimeAsync(0);
    expect(createDraft).toHaveBeenCalledTimes(1);
    expect(getDraftAttempt).toHaveBeenCalledTimes(1);
    expect(workbench.draftAttempt.value?.stage).toBe("RETRIEVAL");
    await vi.advanceTimersByTimeAsync(1_000);

    await expect(pending).resolves.toEqual(readyDraft("attempt-1"));
    expect(createDraft).toHaveBeenCalledTimes(1);
    expect(getDraftAttempt).toHaveBeenCalledTimes(2);
    expect(workbench.draft.value?.citations[0].refId).toBe("ref-1");
    expect(workbench.canEditComposer.value).toBe(true);
    expect(workbench.canInsertDraft.value).toBe(true);
    expect(workbench.canSend.value).toBe(false);
    expect(sendMessage).not.toHaveBeenCalled();
  });

  it("cancels Draft polling on disposal", async () => {
    vi.useFakeTimers();
    const enabledIdentity: OperatorIdentity = {
      ...identity,
      capabilities: { ...identity.capabilities, "draft.generate": true },
    };
    const claimed = {
      ...detail("conversation-1"),
      mode: "HUMAN" as const,
      assignedOperatorId: identity.id,
      assignedOperatorName: identity.name,
      authorizationVersion: 4,
    };
    const getDraftAttempt = vi.fn(async () => ({
      attemptId: "attempt-1",
      state: "IN_FLIGHT" as const,
      stage: "GENERATION" as const,
      authorizationVersion: 4,
      errorCode: null,
      draft: null,
    }));
    const workbench = useOperatorWorkbench(
      fakeClient({
        createDraft: vi.fn(async () => ({
          attemptId: "attempt-1",
          state: "PENDING" as const,
          authorizationVersion: 4,
        })),
        getDraftAttempt,
      }),
    );
    workbench.operator.value = enabledIdentity;
    workbench.selectedConversationId.value = claimed.id;
    workbench.selectedConversation.value = claimed;

    const outcome = workbench.createDraft().catch((error) => error);
    await vi.advanceTimersByTimeAsync(0);
    expect(getDraftAttempt).toHaveBeenCalledTimes(1);
    workbench.dispose();
    await vi.advanceTimersByTimeAsync(10_000);

    expect(await outcome).toMatchObject({ name: "AbortError" });
    expect(getDraftAttempt).toHaveBeenCalledTimes(1);
  });

  it("uses a new browser UUID after an UNKNOWN generation", async () => {
    vi.useFakeTimers();
    const ids = [
      "11111111-1111-4111-8111-111111111111",
      "22222222-2222-4222-8222-222222222222",
    ];
    installCrypto(ids);
    const enabledIdentity: OperatorIdentity = {
      ...identity,
      capabilities: { ...identity.capabilities, "draft.generate": true },
    };
    const claimed = {
      ...detail("conversation-1"),
      mode: "HUMAN" as const,
      assignedOperatorId: identity.id,
      assignedOperatorName: identity.name,
      authorizationVersion: 4,
    };
    const createDraft = vi
      .fn()
      .mockResolvedValueOnce({
        attemptId: "attempt-unknown",
        state: "PENDING",
        authorizationVersion: 4,
      })
      .mockResolvedValueOnce({
        attemptId: "attempt-ready",
        state: "PENDING",
        authorizationVersion: 4,
      });
    const getDraftAttempt = vi.fn(
      async (_conversationId: string, attemptId: string) =>
        attemptId === "attempt-unknown"
          ? {
              attemptId,
              state: "UNKNOWN" as const,
              stage: "GENERATION" as const,
              authorizationVersion: 4,
              errorCode: "GENERATION_RESPONSE_UNCERTAIN",
              draft: null,
            }
          : {
              attemptId,
              state: "READY" as const,
              stage: "FINALIZE" as const,
              authorizationVersion: 4,
              errorCode: null,
              draft: readyDraft(attemptId),
            },
    );
    const workbench = useOperatorWorkbench(
      fakeClient({ createDraft, getDraftAttempt }),
    );
    workbench.operator.value = enabledIdentity;
    workbench.selectedConversationId.value = claimed.id;
    workbench.selectedConversation.value = claimed;

    await expect(workbench.createDraft()).rejects.toMatchObject({
      code: "GENERATION_RESPONSE_UNCERTAIN",
    });
    await expect(workbench.createDraft()).resolves.toEqual(
      readyDraft("attempt-ready"),
    );

    expect(createDraft.mock.calls.map((call) => call[2])).toEqual(ids);
    expect(createDraft.mock.calls.map((call) => call[0])).toEqual([
      "conversation-1",
      "conversation-1",
    ]);
  });

  it("replays a response-lost Draft create with one UUID, version, and Attempt", async () => {
    const enabledIdentity: OperatorIdentity = {
      ...identity,
      capabilities: { ...identity.capabilities, "draft.generate": true },
    };
    const claimed = {
      ...detail("conversation-1"),
      mode: "HUMAN" as const,
      assignedOperatorId: identity.id,
      assignedOperatorName: identity.name,
      authorizationVersion: 4,
    };
    const attempts = new Map<string, string>();
    const createDraft = vi.fn(
      async (
        _conversationId: string,
        _authorizationVersion: number,
        clientRequestId: string,
      ) => {
        const existing = attempts.get(clientRequestId);
        if (!existing) {
          attempts.set(clientRequestId, "attempt-committed");
          throw new Error("accepted response was lost");
        }
        return {
          attemptId: existing,
          state: "PENDING" as const,
          authorizationVersion: 4,
        };
      },
    );
    const getDraftAttempt = vi.fn(async () => ({
      attemptId: "attempt-committed",
      state: "READY" as const,
      stage: "FINALIZE" as const,
      authorizationVersion: 4,
      errorCode: null,
      draft: readyDraft("attempt-committed"),
    }));
    const cryptoSpies = installCrypto();
    const workbench = useOperatorWorkbench(
      fakeClient({ createDraft, getDraftAttempt }),
    );
    workbench.operator.value = enabledIdentity;
    workbench.selectedConversationId.value = claimed.id;
    workbench.selectedConversation.value = claimed;

    await expect(workbench.createDraft()).rejects.toThrow(
      "accepted response was lost",
    );
    const stored = testSessionStorage.getItem(PENDING_DRAFT_CREATE_STORAGE_KEY);
    expect(stored?.length).toBeLessThanOrEqual(1024);
    expect(stored).not.toContain("Grounded operator guidance");
    expect(JSON.parse(stored || "{}")).toEqual({
      schemaVersion: 2,
      conversationId: claimed.id,
      clientRequestId: "11111111-1111-4111-8111-111111111111",
      originalAuthorizationVersion: 4,
      generationPreference: "auto",
      regeneratedFromDraftId: null,
      state: "uncertain",
      createdAt: expect.any(Number),
    });

    workbench.selectedConversation.value = {
      ...claimed,
      authorizationVersion: 5,
    };
    await expect(workbench.createDraft()).resolves.toEqual(
      readyDraft("attempt-committed"),
    );

    expect(createDraft.mock.calls.map((call) => call[1])).toEqual([4, 4]);
    expect(createDraft.mock.calls[1][2]).toBe(createDraft.mock.calls[0][2]);
    expect(attempts.size).toBe(1);
    expect(cryptoSpies.randomUUID).toHaveBeenCalledTimes(1);
    expect(
      testSessionStorage.getItem(PENDING_DRAFT_CREATE_STORAGE_KEY),
    ).toBeNull();
  });

  it("restores a response-lost Draft create after recreating the composable", async () => {
    const enabledIdentity: OperatorIdentity = {
      ...identity,
      capabilities: { ...identity.capabilities, "draft.generate": true },
    };
    const claimed = {
      ...detail("conversation-1"),
      mode: "HUMAN" as const,
      assignedOperatorId: identity.id,
      assignedOperatorName: identity.name,
      authorizationVersion: 4,
    };
    const createDraft = vi
      .fn()
      .mockRejectedValueOnce(new Error("connection closed after commit"))
      .mockResolvedValueOnce({
        attemptId: "attempt-restored",
        state: "PENDING" as const,
        authorizationVersion: 4,
      });
    const getDraftAttempt = vi.fn(async () => ({
      attemptId: "attempt-restored",
      state: "READY" as const,
      stage: "FINALIZE" as const,
      authorizationVersion: 4,
      errorCode: null,
      draft: readyDraft("attempt-restored"),
    }));
    const client = fakeClient({ createDraft, getDraftAttempt });
    const cryptoSpies = installCrypto();
    const first = useOperatorWorkbench(client);
    first.operator.value = enabledIdentity;
    first.selectedConversationId.value = claimed.id;
    first.selectedConversation.value = claimed;

    await expect(first.createDraft()).rejects.toThrow(
      "connection closed after commit",
    );
    first.dispose();

    const recreated = useOperatorWorkbench(client);
    recreated.operator.value = enabledIdentity;
    recreated.selectedConversationId.value = claimed.id;
    recreated.selectedConversation.value = {
      ...claimed,
      authorizationVersion: 5,
    };
    await expect(recreated.createDraft()).resolves.toEqual(
      readyDraft("attempt-restored"),
    );

    expect(createDraft.mock.calls.map((call) => call[1])).toEqual([4, 4]);
    expect(createDraft.mock.calls[1][2]).toBe(createDraft.mock.calls[0][2]);
    expect(cryptoSpies.randomUUID).toHaveBeenCalledTimes(1);
    expect(
      testSessionStorage.getItem(PENDING_DRAFT_CREATE_STORAGE_KEY),
    ).toBeNull();
  });

  it("clears a pending Draft create only after a definitive version conflict", async () => {
    const ids = [
      "11111111-1111-4111-8111-111111111111",
      "22222222-2222-4222-8222-222222222222",
    ];
    const enabledIdentity: OperatorIdentity = {
      ...identity,
      capabilities: { ...identity.capabilities, "draft.generate": true },
    };
    const claimed = {
      ...detail("conversation-1"),
      mode: "HUMAN" as const,
      assignedOperatorId: identity.id,
      assignedOperatorName: identity.name,
      authorizationVersion: 4,
    };
    const createDraft = vi
      .fn()
      .mockRejectedValueOnce(new Error("request submission unknown"))
      .mockRejectedValueOnce(
        new OperatorApiError(
          "authorization changed",
          "AUTHORIZATION_VERSION_CONFLICT",
          409,
          5,
          true,
        ),
      )
      .mockResolvedValueOnce({
        attemptId: "attempt-new",
        state: "PENDING" as const,
        authorizationVersion: 5,
      });
    const getDraftAttempt = vi.fn(async () => ({
      attemptId: "attempt-new",
      state: "READY" as const,
      stage: "FINALIZE" as const,
      authorizationVersion: 5,
      errorCode: null,
      draft: { ...readyDraft("attempt-new"), authorizationVersion: 5 },
    }));
    const cryptoSpies = installCrypto(ids);
    const workbench = useOperatorWorkbench(
      fakeClient({ createDraft, getDraftAttempt }),
    );
    workbench.operator.value = enabledIdentity;
    workbench.selectedConversationId.value = claimed.id;
    workbench.selectedConversation.value = claimed;

    await expect(workbench.createDraft()).rejects.toThrow(
      "request submission unknown",
    );
    expect(
      testSessionStorage.getItem(PENDING_DRAFT_CREATE_STORAGE_KEY),
    ).not.toBeNull();
    workbench.selectedConversation.value = {
      ...claimed,
      authorizationVersion: 5,
    };
    await expect(workbench.createDraft()).rejects.toMatchObject({
      status: 409,
      code: "AUTHORIZATION_VERSION_CONFLICT",
    });
    expect(createDraft.mock.calls.map((call) => call[1])).toEqual([4, 4]);
    expect(
      testSessionStorage.getItem(PENDING_DRAFT_CREATE_STORAGE_KEY),
    ).toBeNull();

    await expect(workbench.createDraft()).resolves.toEqual({
      ...readyDraft("attempt-new"),
      authorizationVersion: 5,
    });
    expect(createDraft.mock.calls[2][1]).toBe(5);
    expect(createDraft.mock.calls[2][2]).toBe(ids[1]);
    expect(cryptoSpies.randomUUID).toHaveBeenCalledTimes(2);
  });

  it("restores the latest READY Draft after page initialization", async () => {
    const enabledIdentity: OperatorIdentity = {
      ...identity,
      capabilities: { ...identity.capabilities, "draft.generate": true },
    };
    const claimed = {
      ...detail("conversation-1"),
      mode: "HUMAN" as const,
      assignedOperatorId: identity.id,
      assignedOperatorName: identity.name,
      authorizationVersion: 4,
    };
    const latest = {
      attemptId: "attempt-restored",
      state: "READY" as const,
      stage: "FINALIZE" as const,
      authorizationVersion: 4,
      errorCode: null,
      draft: readyDraft("attempt-restored"),
    };
    const getLatestDraftAttempt = vi.fn(async () => latest);
    const client = fakeClient({
      getMe: vi.fn(async () => enabledIdentity),
      listConversations: vi.fn(async () => ({
        items: [
          {
            ...summary("conversation-1"),
            mode: claimed.mode,
            assignedOperatorId: claimed.assignedOperatorId,
            assignedOperatorName: claimed.assignedOperatorName,
            authorizationVersion: 4,
          },
        ],
        nextCursor: null,
        hasMore: false,
      })),
      getConversation: vi.fn(async () => claimed),
      getLatestDraftAttempt,
    });
    const workbench = useOperatorWorkbench(client);

    await workbench.initialize();

    expect(getLatestDraftAttempt).toHaveBeenCalledWith(
      "conversation-1",
      expect.any(AbortSignal),
    );
    expect(workbench.draft.value).toEqual(readyDraft("attempt-restored"));
    expect(workbench.draftAttempt.value).toEqual(latest);
    workbench.dispose();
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
