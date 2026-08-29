export type ConversationMode = "BOT" | "PENDING_REVIEW" | "HUMAN";

export type ConversationFilter =
  | "all"
  | "pending"
  | "unread"
  | "mine"
  | "overdue";

export type MessageAuthor = "customer" | "bot" | "operator" | "system";

export type MessageDeliveryStatus = "sending" | "sent" | "failed";

export type ConnectionStatus = "connecting" | "connected" | "disconnected";

export interface OperatorIdentity {
  id: string;
  name: string;
  role: string;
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

export interface ConversationMessage {
  id: string;
  author: MessageAuthor;
  authorName: string;
  content: string;
  createdAt: string;
  status?: MessageDeliveryStatus;
  failureReason?: string;
}

export interface CustomerHistoryItem {
  id: string;
  topic: string;
  resolution: string;
  occurredAt: string;
}

export interface AuditEvent {
  id: string;
  actor: string;
  action: string;
  detail: string;
  occurredAt: string;
}

export interface CustomerContext {
  id: string;
  name: string;
  initials: string;
  channel: string;
  channelIdentity: string;
  tier: string;
  location: string;
  summary: string;
  tags: string[];
  riskFlags: string[];
  businessFacts: Array<{ label: string; value: string }>;
  history: CustomerHistoryItem[];
}

export interface Conversation {
  id: string;
  customer: CustomerContext;
  queue: string;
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
  messages: ConversationMessage[];
  draft: AiDraft | null;
  auditTrail: AuditEvent[];
}

export interface ConversationListQuery {
  filter: ConversationFilter;
  search?: string;
  operatorId?: string;
}

export interface OperatorEvent {
  type: "conversation.updated" | "message.updated" | "draft.updated";
  conversationId: string;
}

export interface OperatorClient {
  readonly mode: "demo" | "http";
  getMe(): Promise<OperatorIdentity>;
  listConversations(query: ConversationListQuery): Promise<Conversation[]>;
  getConversation(conversationId: string): Promise<Conversation>;
  markRead(conversationId: string): Promise<Conversation>;
  takeover(
    conversationId: string,
    authorizationVersion: number,
  ): Promise<Conversation>;
  release(
    conversationId: string,
    authorizationVersion: number,
  ): Promise<Conversation>;
  createDraft(
    conversationId: string,
    authorizationVersion: number,
  ): Promise<Conversation>;
  sendMessage(
    conversationId: string,
    content: string,
    authorizationVersion: number,
    draftId?: string,
  ): Promise<Conversation>;
  retryMessage(messageId: string): Promise<Conversation>;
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

  constructor(
    message: string,
    code = "OPERATOR_API_ERROR",
    status = 500,
    currentAuthorizationVersion?: number,
  ) {
    super(message);
    this.name = "OperatorApiError";
    this.code = code;
    this.status = status;
    this.currentAuthorizationVersion = currentAuthorizationVersion;
  }
}
