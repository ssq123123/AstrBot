import {
  OperatorApiError,
  type ConnectionStatus,
  type ConversationDetail,
  type ConversationListQuery,
  type ConversationMessage,
  type ConversationSummary,
  type CursorPage,
  type CreateDraftAccepted,
  type DraftAttempt,
  type DraftDismissalReason,
  type DraftPilotEvent,
  type DraftPilotEventType,
  type GenerationPreference,
  type MessageListQuery,
  type OperatorClient,
  type OperatorEvent,
  type QueueSummary,
  type SendMessageAccepted,
} from "./contracts";
import {
  createDemoConversations,
  demoOperator,
  type DemoConversationRecord,
} from "./fixtures";

const clone = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

function wait(milliseconds: number, signal?: AbortSignal) {
  return new Promise<void>((resolve, reject) => {
    if (signal?.aborted) {
      reject(new DOMException("Request aborted", "AbortError"));
      return;
    }
    const timer = window.setTimeout(resolve, milliseconds);
    signal?.addEventListener(
      "abort",
      () => {
        window.clearTimeout(timer);
        reject(new DOMException("Request aborted", "AbortError"));
      },
      { once: true },
    );
  });
}

function detail(record: DemoConversationRecord): ConversationDetail {
  const {
    messages: _messages,
    draft: _draft,
    auditTrail: _audit,
    ...value
  } = record;
  return clone(value);
}

function summary(record: DemoConversationRecord): ConversationSummary {
  return clone({
    id: record.id,
    accountId: record.accountId,
    queueId: record.queueId,
    customer: {
      id: record.customer.id,
      name: record.customer.name,
      initials: record.customer.initials,
      channel: record.customer.channel,
      channelIdentity: record.customer.channelIdentity,
    },
    mode: record.mode,
    assignedOperatorId: record.assignedOperatorId,
    assignedOperatorName: record.assignedOperatorName,
    authorizationVersion: record.authorizationVersion,
    unreadCount: record.unreadCount,
    waitStartedAt: record.waitStartedAt,
    slaMinutes: record.slaMinutes,
    updatedAt: record.updatedAt,
    lastMessage: record.lastMessage,
    tags: record.tags,
  });
}

function cursorOffset(cursor: string | undefined, fallback: number): number {
  if (!cursor) {
    return fallback;
  }
  const match = /^demo:(\d+)$/.exec(cursor);
  if (!match) {
    throw new OperatorApiError("分页游标无效", "CURSOR_INVALID", 400);
  }
  return Number(match[1]);
}

export class DemoOperatorClient implements OperatorClient {
  readonly mode = "demo" as const;
  private conversations = createDemoConversations();
  private listeners = new Set<(event: OperatorEvent) => void>();
  private connectionListeners = new Set<(status: ConnectionStatus) => void>();
  private connected = true;
  private eventId = 0;
  private sentRequests = new Map<
    string,
    {
      conversationId: string;
      content: string;
      result: SendMessageAccepted;
    }
  >();
  private draftAttempts = new Map<string, DraftAttempt>();
  private latestDraftAttempts = new Map<string, string>();
  private draftPilotEvents = new Map<
    string,
    DraftPilotEvent & { conversationId: string; draftId: string }
  >();

  async getMe(signal?: AbortSignal) {
    await wait(160, signal);
    return clone(demoOperator);
  }

  async listQueues(signal?: AbortSignal) {
    await wait(160, signal);
    const now = Date.now();
    const queueMap = new Map<string, QueueSummary>();
    for (const conversation of this.conversations) {
      const queue = queueMap.get(conversation.queueId) || {
        id: conversation.queueId,
        accountId: conversation.accountId,
        name: conversation.queueName,
        pendingCount: 0,
        unreadCount: 0,
        overdueCount: 0,
        draftGenerateAvailable: false,
        draftGenerateUnavailableReason: "AI_DRAFT_DISABLED" as const,
      };
      if (conversation.mode === "PENDING_REVIEW") {
        queue.pendingCount += 1;
      }
      if (conversation.unreadCount > 0) {
        queue.unreadCount += 1;
      }
      const waitedMinutes =
        (now - new Date(conversation.waitStartedAt).getTime()) / 60_000;
      if (waitedMinutes > conversation.slaMinutes) {
        queue.overdueCount += 1;
      }
      queueMap.set(queue.id, queue);
    }
    return clone([...queueMap.values()]);
  }

  async listConversations(query: ConversationListQuery) {
    await wait(220, query.signal);
    const search = query.search?.trim().toLocaleLowerCase() ?? "";
    const now = Date.now();
    const filtered = this.conversations
      .filter(
        (conversation) =>
          !query.queueId || conversation.queueId === query.queueId,
      )
      .filter((conversation) => {
        if (query.filter === "pending") {
          return conversation.mode === "PENDING_REVIEW";
        }
        if (query.filter === "unread") {
          return conversation.unreadCount > 0;
        }
        if (query.filter === "mine") {
          return conversation.assignedOperatorId === demoOperator.id;
        }
        if (query.filter === "overdue") {
          const waitedMinutes =
            (now - new Date(conversation.waitStartedAt).getTime()) / 60_000;
          return waitedMinutes > conversation.slaMinutes;
        }
        return true;
      })
      .filter((conversation) => {
        if (!search) {
          return true;
        }
        return [
          conversation.id,
          conversation.customer.name,
          conversation.customer.channelIdentity,
          conversation.lastMessage,
          ...conversation.tags,
        ].some((value) => value.toLocaleLowerCase().includes(search));
      })
      .sort(
        (left, right) =>
          new Date(right.updatedAt).getTime() -
          new Date(left.updatedAt).getTime(),
      );
    const offset = cursorOffset(query.cursor, 0);
    const limit = Math.min(Math.max(query.limit || 30, 1), 100);
    const selected = filtered.slice(offset, offset + limit);
    const hasMore = offset + selected.length < filtered.length;
    return clone<CursorPage<ConversationSummary>>({
      items: selected.map(summary),
      nextCursor: hasMore ? `demo:${offset + selected.length}` : null,
      hasMore,
    });
  }

  async getConversation(conversationId: string, signal?: AbortSignal) {
    await wait(120, signal);
    return detail(this.findConversation(conversationId));
  }

  async listMessages(conversationId: string, query: MessageListQuery = {}) {
    await wait(120, query.signal);
    const conversation = this.findConversation(conversationId);
    const end = cursorOffset(query.cursor, conversation.messages.length);
    const limit = Math.min(Math.max(query.limit || 50, 1), 100);
    const start = Math.max(0, end - limit);
    return clone<CursorPage<ConversationMessage>>({
      items: conversation.messages.slice(start, end),
      nextCursor: start > 0 ? `demo:${start}` : null,
      hasMore: start > 0,
    });
  }

  async markRead(conversationId: string) {
    const conversation = this.findConversation(conversationId);
    if (conversation.unreadCount > 0) {
      conversation.unreadCount = 0;
      this.emit(conversation);
    }
    return detail(conversation);
  }

  async takeover(conversationId: string, authorizationVersion: number) {
    await wait(380);
    const conversation = this.findConversation(conversationId);
    if (
      conversation.mode === "HUMAN" &&
      conversation.assignedOperatorId === demoOperator.id
    ) {
      return detail(conversation);
    }
    this.assertVersion(conversation, authorizationVersion);
    if (conversation.assignedOperatorId) {
      throw new OperatorApiError(
        `会话已由 ${conversation.assignedOperatorName} 接管`,
        "CONVERSATION_ALREADY_ASSIGNED",
        409,
        conversation.authorizationVersion,
      );
    }

    conversation.mode = "HUMAN";
    conversation.assignedOperatorId = demoOperator.id;
    conversation.assignedOperatorName = demoOperator.name;
    conversation.authorizationVersion += 1;
    conversation.updatedAt = new Date().toISOString();
    conversation.messages.push({
      id: crypto.randomUUID(),
      author: "system",
      authorName: "系统",
      content: `${demoOperator.name} 已接管会话。`,
      createdAt: conversation.updatedAt,
    });
    conversation.auditTrail.unshift({
      id: crypto.randomUUID(),
      actor: demoOperator.name,
      action: "人工接管",
      detail: `切换至 HUMAN，authorization_version=${conversation.authorizationVersion}`,
      occurredAt: conversation.updatedAt,
    });
    this.emit(conversation);
    return detail(conversation);
  }

  async release(conversationId: string, authorizationVersion: number) {
    await wait(360);
    const conversation = this.findConversation(conversationId);
    this.assertVersion(conversation, authorizationVersion);
    if (conversation.assignedOperatorId !== demoOperator.id) {
      throw new OperatorApiError(
        "只有当前接管坐席可以释放会话",
        "OPERATOR_NOT_ASSIGNED",
        403,
        conversation.authorizationVersion,
      );
    }

    conversation.mode = "PENDING_REVIEW";
    conversation.assignedOperatorId = null;
    conversation.assignedOperatorName = null;
    conversation.authorizationVersion += 1;
    conversation.waitStartedAt = new Date().toISOString();
    conversation.updatedAt = conversation.waitStartedAt;
    conversation.messages.push({
      id: crypto.randomUUID(),
      author: "system",
      authorName: "系统",
      content: `${demoOperator.name} 已释放会话，返回待人工确认。`,
      createdAt: conversation.updatedAt,
    });
    conversation.auditTrail.unshift({
      id: crypto.randomUUID(),
      actor: demoOperator.name,
      action: "释放会话",
      detail: `切换至 PENDING_REVIEW，authorization_version=${conversation.authorizationVersion}`,
      occurredAt: conversation.updatedAt,
    });
    this.emit(conversation);
    return detail(conversation);
  }

  async createDraft(
    conversationId: string,
    authorizationVersion: number,
    _clientRequestId: string,
    generationPreference: GenerationPreference,
    signal?: AbortSignal,
  ): Promise<CreateDraftAccepted> {
    await wait(320, signal);
    const conversation = this.findConversation(conversationId);
    this.assertVersion(conversation, authorizationVersion);
    const attemptId = crypto.randomUUID();
    const selectedProfile = conversation.customer.riskFlags.length
      ? "clarify_safe_v1"
      : generationPreference === "deep"
      ? "deep_grounded_v1"
      : "fast_grounded_v1";
    conversation.draft = {
      draftId: crypto.randomUUID(),
      attemptId,
      content:
        conversation.customer.id === "customer-wang"
          ? "王女士，抱歉给你带来困扰。我们已核对到该订单存在两笔支付流水，正在向支付渠道确认其中一笔的状态。确认重复扣款后会原路退回，具体到账时间以支付渠道处理结果为准。我会继续跟进并在今天内同步核验进展。"
          : `你好，关于“${conversation.lastMessage}”，我已结合当前服务记录整理了处理建议。请稍等，我会在核实关键信息后给你明确答复。`,
      groundingStatus: "grounded",
      risk: conversation.customer.riskFlags.length ? "medium" : "low",
      riskCodes: conversation.customer.riskFlags.length
        ? ["POLICY_UNCERTAIN", "CUSTOMER_IDENTITY_UNVERIFIED"]
        : [],
      usedRefIds: ["ref-1"],
      citations: [
        {
          refId: "ref-1",
          bindingId: "binding-after-sales",
          bindingVersion: 1,
          knowledgeBaseId: "kb-after-sales",
          knowledgeId: "knowledge-refund-policy",
          chunkId: "chunk-refund-policy-1",
          sourceTitle: "重复支付核验与退款处理规范",
          snippet:
            "重复支付须先核验渠道流水，不得在核验完成前承诺固定到账日期。",
          score: 0.92,
          rank: 1,
          retrievedAt: new Date().toISOString(),
        },
      ],
      authorizationVersion: conversation.authorizationVersion,
      createdAt: new Date().toISOString(),
    };
    const attempt: DraftAttempt = {
      attemptId,
      state: "READY",
      stage: "FINALIZE",
      authorizationVersion: conversation.authorizationVersion,
      requestedGenerationPreference: generationPreference,
      selectedGenerationProfile: selectedProfile,
      profileVersion: "v1",
      routingReasonCodes:
        selectedProfile === "clarify_safe_v1"
          ? ["CUSTOMER_IDENTITY_UNVERIFIED"]
          : selectedProfile === "deep_grounded_v1"
          ? ["OPERATOR_REQUESTED_DEEP"]
          : ["SIMPLE_SINGLE_QUESTION", "KNOWLEDGE_HIGH_CONFIDENCE"],
      thinkingMode:
        selectedProfile === "fast_grounded_v1" ? "disabled" : "enabled",
      reasoningEffort: selectedProfile === "deep_grounded_v1" ? "high" : null,
      maximumOutputTokens: 8192,
      contextBudgetTokens:
        selectedProfile === "fast_grounded_v1"
          ? 16384
          : selectedProfile === "deep_grounded_v1"
          ? 131072
          : 32768,
      expectedProfileDigest:
        "sha-256:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
      effectiveRequestProfileDigest:
        "sha-256:BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB",
      actualModelName: "deepseek-v4-pro",
      actualThinkingMode:
        selectedProfile === "fast_grounded_v1" ? "disabled" : "enabled",
      actualStructuredOutputMode: "json_object",
      actualMaximumOutputTokens: 8192,
      errorCode: null,
      draft: conversation.draft,
    };
    this.draftAttempts.set(attemptId, clone(attempt));
    this.latestDraftAttempts.set(conversationId, attemptId);
    this.emit(conversation);
    return {
      attemptId,
      state: "PENDING",
      authorizationVersion: conversation.authorizationVersion,
      requestedGenerationPreference: generationPreference,
    };
  }

  async getDraftAttempt(
    conversationId: string,
    attemptId: string,
    signal?: AbortSignal,
  ): Promise<DraftAttempt> {
    await wait(120, signal);
    const attempt = this.draftAttempts.get(attemptId);
    if (
      !attempt ||
      this.findConversation(conversationId).id !== conversationId
    ) {
      throw new OperatorApiError(
        "Draft attempt not found",
        "DRAFT_ATTEMPT_NOT_FOUND",
        404,
      );
    }
    return clone(attempt);
  }

  async getLatestDraftAttempt(
    conversationId: string,
    signal?: AbortSignal,
  ): Promise<DraftAttempt> {
    await wait(120, signal);
    const attemptId = this.latestDraftAttempts.get(conversationId);
    const attempt = attemptId ? this.draftAttempts.get(attemptId) : undefined;
    if (!attempt) {
      throw new OperatorApiError(
        "Draft attempt not found",
        "DRAFT_ATTEMPT_NOT_FOUND",
        404,
      );
    }
    return clone(attempt);
  }

  async recordDraftPilotEvent(
    conversationId: string,
    draftId: string,
    clientEventId: string,
    eventType: DraftPilotEventType,
    reasonCode?: DraftDismissalReason,
  ): Promise<DraftPilotEvent> {
    const existing = this.draftPilotEvents.get(clientEventId);
    if (existing) {
      if (
        existing.conversationId !== conversationId ||
        existing.draftId !== draftId ||
        existing.eventType !== eventType ||
        existing.reasonCode !== (reasonCode ?? null)
      ) {
        throw new OperatorApiError(
          "client_event_id is already bound to another event",
          "PILOT_EVENT_IDEMPOTENCY_CONFLICT",
          409,
        );
      }
      return clone(existing);
    }
    const conversation = this.findConversation(conversationId);
    if (conversation.draft?.draftId !== draftId) {
      throw new OperatorApiError(
        "Draft event is forbidden",
        "DRAFT_EVENT_FORBIDDEN",
        403,
      );
    }
    const event = {
      eventId: crypto.randomUUID(),
      clientEventId,
      eventType,
      reasonCode: reasonCode ?? null,
      occurredAt: new Date().toISOString(),
      conversationId,
      draftId,
    };
    this.draftPilotEvents.set(clientEventId, event);
    return clone(event);
  }

  async sendMessage(
    conversationId: string,
    content: string,
    authorizationVersion: number,
    clientRequestId: string,
    draftId?: string,
  ): Promise<SendMessageAccepted> {
    const existing = this.sentRequests.get(clientRequestId);
    if (existing) {
      if (
        existing.conversationId !== conversationId ||
        existing.content !== content
      ) {
        throw new OperatorApiError(
          "client_request_id 已绑定其他内容",
          "IDEMPOTENCY_CONFLICT",
          409,
        );
      }
      return clone(existing.result);
    }
    const conversation = this.findConversation(conversationId);
    this.assertVersion(conversation, authorizationVersion);
    if (
      conversation.mode !== "HUMAN" ||
      conversation.assignedOperatorId !== demoOperator.id
    ) {
      throw new OperatorApiError(
        "发送前必须由当前坐席接管会话",
        "HUMAN_TAKEOVER_REQUIRED",
        409,
        conversation.authorizationVersion,
      );
    }
    if (
      draftId &&
      conversation.draft?.draftId === draftId &&
      conversation.draft.authorizationVersion !==
        conversation.authorizationVersion
    ) {
      throw new OperatorApiError(
        "AI 建议基于旧授权版本，请重新生成",
        "AUTHORIZATION_VERSION_CONFLICT",
        409,
        conversation.authorizationVersion,
      );
    }
    const messageId = crypto.randomUUID();
    const requestId = crypto.randomUUID();
    const createdAt = new Date().toISOString();
    const message: ConversationMessage = {
      id: messageId,
      author: "operator",
      authorName: demoOperator.name,
      content,
      createdAt,
      status: "queued",
    };
    conversation.messages.push(message);
    conversation.authorizationVersion += 1;
    conversation.lastMessage = content;
    conversation.updatedAt = createdAt;
    const result: SendMessageAccepted = {
      requestId,
      authorizationVersion: conversation.authorizationVersion,
      message: clone(message),
    };
    this.sentRequests.set(clientRequestId, {
      conversationId,
      content,
      result: clone(result),
    });
    this.emit(conversation);
    window.setTimeout(() => {
      const current = conversation.messages.find(
        (item) => item.id === messageId,
      );
      if (current) {
        if (content.includes("#模拟失败")) {
          current.status = "failed";
          current.failureReason = "Demo 渠道主动模拟失败";
        } else {
          current.status = "sent";
        }
      }
      conversation.draft = null;
      this.emit(conversation);
    }, 680);
    return result;
  }

  async retryMessage(messageId: string): Promise<void> {
    const conversation = this.conversations.find((item) =>
      item.messages.some((message) => message.id === messageId),
    );
    if (!conversation) {
      throw new OperatorApiError("消息不存在", "MESSAGE_NOT_FOUND", 404);
    }
    const message = conversation.messages.find((item) => item.id === messageId);
    if (!message || message.status !== "failed") {
      throw new OperatorApiError(
        "该消息当前不可重试",
        "MESSAGE_NOT_RETRYABLE",
        409,
      );
    }
    message.status = "sending";
    message.failureReason = undefined;
    this.emit(conversation);
    await wait(620);
    message.status = "sent";
    this.emit(conversation);
  }

  subscribe(
    onEvent: (event: OperatorEvent) => void,
    onConnectionChange: (status: ConnectionStatus) => void,
  ) {
    this.listeners.add(onEvent);
    this.connectionListeners.add(onConnectionChange);
    window.setTimeout(
      () => onConnectionChange(this.connected ? "connected" : "disconnected"),
      120,
    );
    return () => {
      this.listeners.delete(onEvent);
      this.connectionListeners.delete(onConnectionChange);
    };
  }

  setDemoConnection(connected: boolean) {
    this.connected = connected;
    for (const listener of this.connectionListeners) {
      listener(connected ? "connected" : "disconnected");
    }
  }

  private findConversation(conversationId: string) {
    const conversation = this.conversations.find(
      (item) => item.id === conversationId,
    );
    if (!conversation) {
      throw new OperatorApiError("会话不存在", "CONVERSATION_NOT_FOUND", 404);
    }
    return conversation;
  }

  private assertVersion(
    conversation: DemoConversationRecord,
    authorizationVersion: number,
  ) {
    if (conversation.authorizationVersion !== authorizationVersion) {
      throw new OperatorApiError(
        "会话授权版本已变化，请刷新后重试",
        "AUTHORIZATION_VERSION_CONFLICT",
        409,
        conversation.authorizationVersion,
      );
    }
  }

  private emit(conversation: DemoConversationRecord) {
    if (!this.connected) {
      return;
    }
    this.eventId += 1;
    const event: OperatorEvent = {
      id: String(this.eventId),
      type: "conversation.updated",
      conversationId: conversation.id,
      authorizationVersion: conversation.authorizationVersion,
      occurredAt: new Date().toISOString(),
    };
    for (const listener of this.listeners) {
      listener(event);
    }
  }
}
