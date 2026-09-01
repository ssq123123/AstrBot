import axios, { type AxiosError, type AxiosRequestConfig } from "axios";
import { EventSourcePolyfill } from "event-source-polyfill";
import {
  OperatorApiError,
  type ConnectionStatus,
  type ConversationDetail,
  type ConversationListQuery,
  type ConversationMessage,
  type ConversationSummary,
  type CursorPage,
  type CreateDraftAccepted,
  type GenerationPreference,
  type DraftAttempt,
  type DraftDismissalReason,
  type DraftPilotEvent,
  type DraftPilotEventType,
  type MessageListQuery,
  type OperatorClient,
  type OperatorEvent,
  type OperatorIdentity,
  type QueueSummary,
  type SendMessageAccepted,
} from "./contracts";

const API_PREFIX = "/api/operator/v1";
export const OPERATOR_TOKEN_STORAGE_KEY = "customer-service-operator-token";

export const operatorHttpClient = axios.create({
  headers: { Accept: "application/json" },
  maxRedirects: 0,
});

function operatorToken(): string | null {
  return localStorage.getItem(OPERATOR_TOKEN_STORAGE_KEY);
}

function requestConfig(signal?: AbortSignal): AxiosRequestConfig {
  const token = operatorToken();
  if (!token) {
    throw new OperatorApiError(
      "缺少 Customer Service 坐席身份令牌",
      "OPERATOR_TOKEN_MISSING",
      401,
    );
  }
  return {
    signal,
    headers: { Authorization: `Bearer ${token}` },
  };
}

function normalizeError(error: unknown): OperatorApiError {
  if (error instanceof OperatorApiError) {
    return error;
  }
  const axiosError = error as AxiosError<{
    message?: string;
    code?: string;
    current_authorization_version?: number;
  }>;
  return new OperatorApiError(
    axiosError.response?.data?.message || axiosError.message || "请求失败",
    axiosError.response?.data?.code,
    axiosError.response?.status,
    axiosError.response?.data?.current_authorization_version,
    axiosError.response !== undefined,
  );
}

function capabilityDisabled(capability: string): never {
  throw new OperatorApiError(
    `当前 Customer Service 未启用 ${capability}`,
    "CAPABILITY_DISABLED",
    403,
  );
}

export class HttpOperatorClient implements OperatorClient {
  readonly mode = "http" as const;

  async getMe(signal?: AbortSignal) {
    try {
      const response = await operatorHttpClient.get<OperatorIdentity>(
        `${API_PREFIX}/me`,
        requestConfig(signal),
      );
      return response.data;
    } catch (error) {
      throw normalizeError(error);
    }
  }

  async listQueues(signal?: AbortSignal) {
    try {
      const response = await operatorHttpClient.get<QueueSummary[]>(
        `${API_PREFIX}/queues`,
        requestConfig(signal),
      );
      return response.data;
    } catch (error) {
      throw normalizeError(error);
    }
  }

  async listConversations(query: ConversationListQuery) {
    try {
      const response = await operatorHttpClient.get<
        CursorPage<ConversationSummary>
      >(`${API_PREFIX}/conversations`, {
        ...requestConfig(query.signal),
        params: {
          queue_id: query.queueId,
          filter: query.filter,
          search: query.search || undefined,
          cursor: query.cursor,
          limit: query.limit,
        },
      });
      return response.data;
    } catch (error) {
      throw normalizeError(error);
    }
  }

  async getConversation(conversationId: string, signal?: AbortSignal) {
    try {
      const response = await operatorHttpClient.get<ConversationDetail>(
        `${API_PREFIX}/conversations/${encodeURIComponent(conversationId)}`,
        requestConfig(signal),
      );
      return response.data;
    } catch (error) {
      throw normalizeError(error);
    }
  }

  async listMessages(conversationId: string, query: MessageListQuery = {}) {
    try {
      const response = await operatorHttpClient.get<
        CursorPage<ConversationMessage>
      >(
        `${API_PREFIX}/conversations/${encodeURIComponent(
          conversationId,
        )}/messages`,
        {
          ...requestConfig(query.signal),
          params: {
            cursor: query.cursor,
            before: query.before,
            limit: query.limit,
          },
        },
      );
      return response.data;
    } catch (error) {
      throw normalizeError(error);
    }
  }

  async markRead(conversationId: string) {
    try {
      const response = await operatorHttpClient.post<ConversationDetail>(
        `${API_PREFIX}/conversations/${encodeURIComponent(
          conversationId,
        )}/read`,
        undefined,
        requestConfig(),
      );
      return response.data;
    } catch (error) {
      throw normalizeError(error);
    }
  }

  async takeover(conversationId: string, authorizationVersion: number) {
    try {
      const response = await operatorHttpClient.post<ConversationDetail>(
        `${API_PREFIX}/conversations/${encodeURIComponent(
          conversationId,
        )}/takeover`,
        { authorization_version: authorizationVersion },
        requestConfig(),
      );
      return response.data;
    } catch (error) {
      throw normalizeError(error);
    }
  }

  async release(conversationId: string, authorizationVersion: number) {
    try {
      const response = await operatorHttpClient.post<ConversationDetail>(
        `${API_PREFIX}/conversations/${encodeURIComponent(
          conversationId,
        )}/release`,
        { authorization_version: authorizationVersion },
        requestConfig(),
      );
      return response.data;
    } catch (error) {
      throw normalizeError(error);
    }
  }

  async createDraft(
    conversationId: string,
    authorizationVersion: number,
    clientRequestId: string,
    generationPreference: GenerationPreference,
    signal?: AbortSignal,
  ): Promise<CreateDraftAccepted> {
    try {
      const response = await operatorHttpClient.post<CreateDraftAccepted>(
        `${API_PREFIX}/conversations/${encodeURIComponent(
          conversationId,
        )}/drafts`,
        {
          authorization_version: authorizationVersion,
          client_request_id: clientRequestId,
          generation_preference: generationPreference,
        },
        requestConfig(signal),
      );
      if (response.status !== 202) {
        throw new OperatorApiError(
          "Customer Service 未接受 Draft 请求",
          "DRAFT_NOT_ACCEPTED",
          response.status,
        );
      }
      return response.data;
    } catch (error) {
      throw normalizeError(error);
    }
  }

  async getDraftAttempt(
    conversationId: string,
    attemptId: string,
    signal?: AbortSignal,
  ): Promise<DraftAttempt> {
    try {
      const response = await operatorHttpClient.get<DraftAttempt>(
        `${API_PREFIX}/conversations/${encodeURIComponent(
          conversationId,
        )}/drafts/${encodeURIComponent(attemptId)}`,
        requestConfig(signal),
      );
      return response.data;
    } catch (error) {
      throw normalizeError(error);
    }
  }

  async getLatestDraftAttempt(
    conversationId: string,
    signal?: AbortSignal,
  ): Promise<DraftAttempt> {
    try {
      const response = await operatorHttpClient.get<DraftAttempt>(
        `${API_PREFIX}/conversations/${encodeURIComponent(
          conversationId,
        )}/drafts/latest`,
        requestConfig(signal),
      );
      return response.data;
    } catch (error) {
      throw normalizeError(error);
    }
  }

  async recordDraftPilotEvent(
    conversationId: string,
    draftId: string,
    clientEventId: string,
    eventType: DraftPilotEventType,
    reasonCode?: DraftDismissalReason,
  ): Promise<DraftPilotEvent> {
    try {
      const response = await operatorHttpClient.post<DraftPilotEvent>(
        `${API_PREFIX}/conversations/${encodeURIComponent(
          conversationId,
        )}/drafts/${encodeURIComponent(draftId)}/events`,
        {
          client_event_id: clientEventId,
          event_type: eventType,
          reason_code: reasonCode ?? null,
        },
        requestConfig(),
      );
      return response.data;
    } catch (error) {
      throw normalizeError(error);
    }
  }

  async sendMessage(
    conversationId: string,
    content: string,
    authorizationVersion: number,
    clientRequestId: string,
    draftId?: string,
  ): Promise<SendMessageAccepted> {
    try {
      const response = await operatorHttpClient.post<SendMessageAccepted>(
        `${API_PREFIX}/conversations/${encodeURIComponent(
          conversationId,
        )}/messages`,
        {
          content,
          authorization_version: authorizationVersion,
          client_request_id: clientRequestId,
          source_draft_id: draftId,
        },
        requestConfig(),
      );
      if (response.status !== 202) {
        throw new OperatorApiError(
          "Customer Service 未接受发送请求",
          "SEND_NOT_ACCEPTED",
          response.status,
        );
      }
      return response.data;
    } catch (error) {
      throw normalizeError(error);
    }
  }

  async retryMessage(_messageId: string): Promise<void> {
    return capabilityDisabled("message.retry");
  }

  subscribe(
    onEvent: (event: OperatorEvent) => void,
    onConnectionChange: (status: ConnectionStatus) => void,
  ) {
    const token = operatorToken();
    if (!token) {
      onConnectionChange("disconnected");
      return () => undefined;
    }
    const eventSource = new EventSourcePolyfill(`${API_PREFIX}/events`, {
      headers: { Authorization: `Bearer ${token}` },
      heartbeatTimeout: 60_000,
    });
    onConnectionChange("connecting");
    eventSource.onopen = () => onConnectionChange("connected");
    eventSource.onerror = () => onConnectionChange("disconnected");
    const handleEvent = (message: Event) => {
      try {
        onEvent(
          JSON.parse((message as MessageEvent<string>).data) as OperatorEvent,
        );
      } catch (error) {
        console.error("Failed to parse Customer Service event:", error);
      }
    };
    const eventTarget = eventSource as unknown as Pick<
      EventTarget,
      "addEventListener" | "removeEventListener"
    >;
    eventTarget.addEventListener("conversation.updated", handleEvent);
    eventSource.onmessage = handleEvent;
    return () => {
      eventTarget.removeEventListener("conversation.updated", handleEvent);
      eventSource.close();
    };
  }
}
