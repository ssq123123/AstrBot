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

  it("rejects disabled draft and retry locally with zero HTTP calls", async () => {
    storage.set(OPERATOR_TOKEN_STORAGE_KEY, "operator-token");
    const client = new HttpOperatorClient();

    await expect(client.createDraft("conversation-1", 1)).rejects.toMatchObject(
      {
        code: "CAPABILITY_DISABLED",
      },
    );
    await expect(client.retryMessage("message-1")).rejects.toMatchObject({
      code: "CAPABILITY_DISABLED",
    });
    expect(mock.history.get).toHaveLength(0);
    expect(mock.history.post).toHaveLength(0);
  });
});
