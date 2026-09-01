import AxiosMockAdapter from "axios-mock-adapter";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  HttpOperatorClient,
  OPERATOR_TOKEN_STORAGE_KEY,
  operatorHttpClient,
} from "./http-adapter";

const storage = new Map<string, string>();
const localStorageStub = {
  getItem: (key: string) => storage.get(key) ?? null,
  setItem: (key: string, value: string) => storage.set(key, value),
  removeItem: (key: string) => storage.delete(key),
  clear: () => storage.clear(),
};

describe("HttpOperatorClient", () => {
  const mock = new AxiosMockAdapter(operatorHttpClient);

  beforeEach(() => {
    storage.clear();
    vi.stubGlobal("localStorage", localStorageStub);
    mock.reset();
  });

  afterEach(() => vi.unstubAllGlobals());

  it("uses the independent Operator token and cursor contract", async () => {
    storage.set(OPERATOR_TOKEN_STORAGE_KEY, "operator-token");
    mock.onGet("/api/operator/v1/conversations").reply(200, {
      items: [],
      nextCursor: "next-page",
      hasMore: true,
    });
    const client = new HttpOperatorClient();

    const page = await client.listConversations({
      queueId: "queue-1",
      filter: "unread",
      search: "customer",
      cursor: "cursor-1",
      limit: 25,
    });

    expect(page).toEqual({
      items: [],
      nextCursor: "next-page",
      hasMore: true,
    });
    expect(mock.history.get).toHaveLength(1);
    expect(mock.history.get[0].headers?.Authorization).toBe(
      "Bearer operator-token",
    );
    expect(mock.history.get[0].params).toEqual({
      queue_id: "queue-1",
      filter: "unread",
      search: "customer",
      cursor: "cursor-1",
      limit: 25,
    });
  });

  it("passes message cursors without embedding history in detail", async () => {
    storage.set(OPERATOR_TOKEN_STORAGE_KEY, "operator-token");
    mock
      .onGet("/api/operator/v1/conversations/conversation-1/messages")
      .reply(200, { items: [], nextCursor: null, hasMore: false });
    const client = new HttpOperatorClient();

    await client.listMessages("conversation-1", {
      cursor: "older",
      limit: 20,
    });

    expect(mock.history.get[0].params).toEqual({
      cursor: "older",
      before: undefined,
      limit: 20,
    });
  });

  it("posts the exact Operator send body and returns HTTP 202 business state", async () => {
    storage.set(OPERATOR_TOKEN_STORAGE_KEY, "operator-token");
    mock
      .onPost("/api/operator/v1/conversations/conversation-1/messages")
      .reply(202, {
        requestId: "request-1",
        authorizationVersion: 5,
        message: {
          id: "message-1",
          author: "operator",
          authorName: "Operator",
          content: " exact text ",
          createdAt: "2026-08-30T00:00:00Z",
          status: "queued",
        },
      });
    const client = new HttpOperatorClient();

    const result = await client.sendMessage(
      "conversation-1",
      " exact text ",
      4,
      "11111111-1111-4111-8111-111111111111",
    );

    expect(result.requestId).toBe("request-1");
    expect(result.message.status).toBe("queued");
    expect(JSON.parse(mock.history.post[0].data)).toEqual({
      content: " exact text ",
      authorization_version: 4,
      client_request_id: "11111111-1111-4111-8111-111111111111",
    });
    expect(mock.history.post[0].headers?.Authorization).toBe(
      "Bearer operator-token",
    );
  });

  it("does not retry a POST when no HTTP response is received", async () => {
    storage.set(OPERATOR_TOKEN_STORAGE_KEY, "operator-token");
    mock
      .onPost("/api/operator/v1/conversations/conversation-1/messages")
      .networkErrorOnce();
    const client = new HttpOperatorClient();

    await expect(
      client.sendMessage(
        "conversation-1",
        "uncertain text",
        4,
        "11111111-1111-4111-8111-111111111111",
      ),
    ).rejects.toMatchObject({ responseReceived: false });

    expect(mock.history.post).toHaveLength(1);
  });

  it("posts the source Draft ID for adopt-and-send provenance", async () => {
    storage.set(OPERATOR_TOKEN_STORAGE_KEY, "operator-token");
    mock
      .onPost("/api/operator/v1/conversations/conversation-1/messages")
      .reply(202, {
        requestId: "request-1",
        authorizationVersion: 5,
        message: {
          id: "message-1",
          author: "operator",
          authorName: "Operator",
          content: "edited draft text",
          createdAt: "2026-08-30T00:00:00Z",
          status: "queued",
        },
      });
    const client = new HttpOperatorClient();

    await client.sendMessage(
      "conversation-1",
      "edited draft text",
      4,
      "11111111-1111-4111-8111-111111111111",
      "draft-1",
    );

    expect(JSON.parse(mock.history.post[0].data)).toEqual({
      content: "edited draft text",
      authorization_version: 4,
      client_request_id: "11111111-1111-4111-8111-111111111111",
      source_draft_id: "draft-1",
    });
  });

  it("creates and reads the real bounded Draft lifecycle", async () => {
    storage.set(OPERATOR_TOKEN_STORAGE_KEY, "operator-token");
    const attempt = {
      attemptId: "attempt-1",
      state: "IN_FLIGHT",
      stage: "GENERATION",
      authorizationVersion: 4,
      errorCode: null,
      draft: null,
    };
    mock
      .onPost("/api/operator/v1/conversations/conversation-1/drafts")
      .reply(202, {
        attemptId: "attempt-1",
        state: "PENDING",
        authorizationVersion: 4,
      });
    mock
      .onGet("/api/operator/v1/conversations/conversation-1/drafts/attempt-1")
      .reply(200, attempt);
    mock
      .onGet("/api/operator/v1/conversations/conversation-1/drafts/latest")
      .reply(200, attempt);
    const client = new HttpOperatorClient();

    await expect(
      client.createDraft(
        "conversation-1",
        4,
        "11111111-1111-4111-8111-111111111111",
        "auto",
      ),
    ).resolves.toMatchObject({ attemptId: "attempt-1", state: "PENDING" });
    await expect(
      client.getDraftAttempt("conversation-1", "attempt-1"),
    ).resolves.toEqual(attempt);
    await expect(
      client.getLatestDraftAttempt("conversation-1"),
    ).resolves.toEqual(attempt);
    expect(JSON.parse(mock.history.post[0].data)).toEqual({
      authorization_version: 4,
      client_request_id: "11111111-1111-4111-8111-111111111111",
      generation_preference: "auto",
    });

    await expect(client.retryMessage("message-1")).rejects.toMatchObject({
      code: "CAPABILITY_DISABLED",
    });
    expect(mock.history.get).toHaveLength(2);
    expect(mock.history.post).toHaveLength(1);
  });

  it("posts a content-free idempotent Draft pilot event", async () => {
    storage.set(OPERATOR_TOKEN_STORAGE_KEY, "operator-token");
    mock
      .onPost(
        "/api/operator/v1/conversations/conversation-1/drafts/draft-1/events",
      )
      .reply(200, {
        eventId: "event-1",
        clientEventId: "11111111-1111-4111-8111-111111111111",
        eventType: "DISMISSED",
        reasonCode: "FACTUALLY_INCORRECT",
        occurredAt: "2026-08-31T00:00:00Z",
      });
    const client = new HttpOperatorClient();

    const result = await client.recordDraftPilotEvent(
      "conversation-1",
      "draft-1",
      "11111111-1111-4111-8111-111111111111",
      "DISMISSED",
      "FACTUALLY_INCORRECT",
    );

    expect(result.eventId).toBe("event-1");
    const body = JSON.parse(mock.history.post[0].data);
    expect(body).toEqual({
      client_event_id: "11111111-1111-4111-8111-111111111111",
      event_type: "DISMISSED",
      reason_code: "FACTUALLY_INCORRECT",
    });
    expect(JSON.stringify(body)).not.toContain("content");
    expect(JSON.stringify(body)).not.toContain("snippet");
  });
});
