export type ConversationMode = "BOT" | "PENDING_REVIEW" | "HUMAN";

export type ConversationFilter =
  | "all"
  | "pending"
  | "unread"
  | "mine"
  | "overdue";

export type OperatorRole = "operator" | "supervisor" | "admin";

export type OperatorCapability =
  | "conversation.read"
  | "conversation.takeover"
  | "conversation.release"
  | "message.send"
  | "draft.generate"
  | "message.retry";

export type MessageAuthor = "customer" | "bot" | "operator" | "system";

export type MessageDeliveryStatus =
  | "queued"
  | "sending"
  | "accepted"
  | "sent"
  | "failed"
  | "unknown"
  | "cancelled";

export type ConnectionStatus = "connecting" | "connected" | "disconnected";

export interface OperatorIdentity {
  id: string;
  name: string;
  role: OperatorRole;
  capabilities: Record<OperatorCapability, boolean>;
  accessibleQueues: string[];
}

export interface QueueSummary {
  id: string;
  accountId: string;
  name: string;
  pendingCount: number;
  unreadCount: number;
  overdueCount: number;
}

export interface CustomerSummary {
  id: string;
  name: string;
  initials: string;
  channel: string;
  channelIdentity: string;
}

export interface ConversationSummary {
  id: string;
  accountId: string;
  queueId: string;
  customer: CustomerSummary;
  mode: ConversationMode;
  assignedOperatorId: string | null;
  assignedOperatorName: string | null;
  authorizationVersion: number;
  unreadCount: number;
  waitStartedAt: string;
  slaMinutes: number;
  updatedAt: string;
  lastMessage: string;
  tags: string[];
}

export interface CustomerHistoryItem {
  id: string;
  topic: string;
  resolution: string;
  occurredAt: string;
}

export interface CustomerContext extends CustomerSummary {
  tier: string;
  location: string;
  summary: string;
  tags: string[];
  riskFlags: string[];
  businessFacts: Array<{ label: string; value: string }>;
  history: CustomerHistoryItem[];
}

export interface ConversationDetail {
  id: string;
  accountId: string;
  queueId: string;
  queueName: string;
  customer: CustomerContext;
  mode: ConversationMode;
  assignedOperatorId: string | null;
  assignedOperatorName: string | null;
  authorizationVersion: number;
  unreadCount: number;
  waitStartedAt: string;
  slaMinutes: number;
  updatedAt: string;
  lastMessage: string;
  tags: string[];
}

export interface CursorPage<T> {
  items: T[];
  nextCursor: string | null;
  hasMore: boolean;
}

export interface ConversationMessage {
  id: string;
  author: MessageAuthor;
  authorName: string;
  content: string;
  createdAt: string;
  status?: MessageDeliveryStatus | null;
  failureReason?: string | null;
  reasonCode?: string | null;
}

export interface SendMessageAccepted {
  requestId: string;
  authorizationVersion: number;
  message: ConversationMessage;
}

export interface KnowledgeCitation {
  id: string;
  title: string;
  source: string;
  excerpt: string;
  url?: string;
}

export interface AiDraft {
  id: string;
  content: string;
  confidence: number;
  risk: "low" | "medium" | "high";
  riskReasons: string[];
  citations: KnowledgeCitation[];
  authorizationVersion: number;
  createdAt: string;
  expiresAt: string;
}

export interface AuditEvent {
  id: string;
  actor: string;
  action: string;
  detail: string;
  occurredAt: string;
}

export interface ConversationListQuery {
  queueId?: string;
  filter: ConversationFilter;
  search?: string;
  cursor?: string;
  limit?: number;
  signal?: AbortSignal;
}

export interface MessageListQuery {
  cursor?: string;
  before?: string;
  limit?: number;
  signal?: AbortSignal;
}

export interface OperatorEvent {
  id: string;
  type: "conversation.updated";
  conversationId: string;
  authorizationVersion: number;
  occurredAt: string;
}

export interface OperatorClient {
  readonly mode: "demo" | "http";
  getMe(signal?: AbortSignal): Promise<OperatorIdentity>;
  listQueues(signal?: AbortSignal): Promise<QueueSummary[]>;
  listConversations(
    query: ConversationListQuery,
  ): Promise<CursorPage<ConversationSummary>>;
  getConversation(
    conversationId: string,
    signal?: AbortSignal,
  ): Promise<ConversationDetail>;
  listMessages(
    conversationId: string,
    query?: MessageListQuery,
  ): Promise<CursorPage<ConversationMessage>>;
  markRead(conversationId: string): Promise<ConversationDetail>;
  takeover(
    conversationId: string,
    authorizationVersion: number,
  ): Promise<ConversationDetail>;
  release(
    conversationId: string,
    authorizationVersion: number,
  ): Promise<ConversationDetail>;
  createDraft(
    conversationId: string,
    authorizationVersion: number,
  ): Promise<AiDraft>;
  sendMessage(
    conversationId: string,
    content: string,
    authorizationVersion: number,
    clientRequestId: string,
    draftId?: string,
  ): Promise<SendMessageAccepted>;
  retryMessage(messageId: string): Promise<void>;
  subscribe(
    onEvent: (event: OperatorEvent) => void,
    onConnectionChange: (status: ConnectionStatus) => void,
  ): () => void;
  setDemoConnection?(connected: boolean): void;
}

export class OperatorApiError extends Error {
  readonly code: string;
  readonly status: number;
  readonly currentAuthorizationVersion?: number;
  readonly responseReceived: boolean;

  constructor(
    message: string,
    code = "OPERATOR_API_ERROR",
    status = 500,
    currentAuthorizationVersion?: number,
    responseReceived = true,
  ) {
    super(message);
    this.name = "OperatorApiError";
    this.code = code;
    this.status = status;
    this.currentAuthorizationVersion = currentAuthorizationVersion;
    this.responseReceived = responseReceived;
  }
}
