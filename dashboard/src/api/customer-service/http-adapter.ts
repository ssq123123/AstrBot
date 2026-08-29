import type { AxiosError, AxiosResponse } from "axios";
import { EventSourcePolyfill } from "event-source-polyfill";
import { httpClient } from "@/api/http";
import {
  OperatorApiError,
  type ConnectionStatus,
  type Conversation,
  type ConversationListQuery,
  type OperatorClient,
  type OperatorEvent,
  type OperatorIdentity,
} from "./contracts";

const API_PREFIX = "/api/operator/v1";

function unwrap<T>(response: AxiosResponse): T {
  const payload = response.data as T | { data: T };
  if (
    payload &&
    typeof payload === "object" &&
    "data" in payload &&
    (payload as { data: T }).data !== undefined
  ) {
    return (payload as { data: T }).data;
  }
  return payload as T;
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
  );
}

export class HttpOperatorClient implements OperatorClient {
  readonly mode = "http" as const;

  async getMe() {
    try {
      return unwrap<OperatorIdentity>(await httpClient.get(`${API_PREFIX}/me`));
    } catch (error) {
      throw normalizeError(error);
    }
  }

  async listConversations(query: ConversationListQuery) {
    try {
      return unwrap<Conversation[]>(
        await httpClient.get(`${API_PREFIX}/conversations`, {
          params: {
            filter: query.filter,
            search: query.search || undefined,
          },
        }),
      );
    } catch (error) {
      throw normalizeError(error);
    }
  }

  async getConversation(conversationId: string) {
    try {
      return unwrap<Conversation>(
        await httpClient.get(`${API_PREFIX}/conversations/${conversationId}`),
      );
    } catch (error) {
      throw normalizeError(error);
    }
  }

  async markRead(conversationId: string) {
    try {
      return unwrap<Conversation>(
        await httpClient.post(
          `${API_PREFIX}/conversations/${conversationId}/read`,
        ),
      );
    } catch (error) {
      throw normalizeError(error);
    }
  }

  async takeover(conversationId: string, authorizationVersion: number) {
    try {
      return unwrap<Conversation>(
        await httpClient.post(
          `${API_PREFIX}/conversations/${conversationId}/takeover`,
          { authorization_version: authorizationVersion },
        ),
      );
    } catch (error) {
      throw normalizeError(error);
    }
  }

  async release(conversationId: string, authorizationVersion: number) {
    try {
      return unwrap<Conversation>(
        await httpClient.post(
          `${API_PREFIX}/conversations/${conversationId}/release`,
          { authorization_version: authorizationVersion },
        ),
      );
    } catch (error) {
      throw normalizeError(error);
    }
  }

  async createDraft(conversationId: string, authorizationVersion: number) {
    try {
      return unwrap<Conversation>(
        await httpClient.post(
          `${API_PREFIX}/conversations/${conversationId}/drafts`,
          { authorization_version: authorizationVersion },
        ),
      );
    } catch (error) {
      throw normalizeError(error);
    }
  }

  async sendMessage(
    conversationId: string,
    content: string,
    authorizationVersion: number,
    draftId?: string,
  ) {
    try {
      return unwrap<Conversation>(
        await httpClient.post(
          `${API_PREFIX}/conversations/${conversationId}/messages`,
          {
            content,
            draft_id: draftId,
            authorization_version: authorizationVersion,
          },
        ),
      );
    } catch (error) {
      throw normalizeError(error);
    }
  }

  async retryMessage(messageId: string) {
    try {
      return unwrap<Conversation>(
        await httpClient.post(`${API_PREFIX}/messages/${messageId}/retry`),
      );
    } catch (error) {
      throw normalizeError(error);
    }
  }

  subscribe(
    onEvent: (event: OperatorEvent) => void,
    onConnectionChange: (status: ConnectionStatus) => void,
  ) {
    const token = localStorage.getItem("token");
    const eventSource = new EventSourcePolyfill(`${API_PREFIX}/events`, {
      headers: token ? { Authorization: `Bearer ${token}` } : {},
      heartbeatTimeout: 60_000,
    });
    onConnectionChange("connecting");
    eventSource.onopen = () => onConnectionChange("connected");
    eventSource.onerror = () => onConnectionChange("disconnected");
    eventSource.onmessage = (message: MessageEvent<string>) => {
      try {
        onEvent(JSON.parse(message.data) as OperatorEvent);
      } catch (error) {
        console.error("Failed to parse Customer Service event:", error);
      }
    };
    return () => eventSource.close();
  }
}
