import {
  OperatorApiError,
  type ConnectionStatus,
  type Conversation,
  type ConversationListQuery,
  type OperatorClient,
  type OperatorEvent,
} from "./contracts";
import { createDemoConversations, demoOperator } from "./fixtures";

const clone = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;
const wait = (milliseconds: number) =>
  new Promise((resolve) => window.setTimeout(resolve, milliseconds));

export class DemoOperatorClient implements OperatorClient {
  readonly mode = "demo" as const;
  private conversations = createDemoConversations();
  private listeners = new Set<(event: OperatorEvent) => void>();
  private connectionListeners = new Set<(status: ConnectionStatus) => void>();
  private connected = true;

  async getMe() {
    await wait(160);
    return clone(demoOperator);
  }

  async listConversations(query: ConversationListQuery) {
    await wait(220);
    const search = query.search?.trim().toLocaleLowerCase() ?? "";
    const now = Date.now();

    return clone(
      this.conversations
        .filter((conversation) => {
          if (query.filter === "pending") {
            return conversation.mode === "PENDING_REVIEW";
          }
          if (query.filter === "unread") {
            return conversation.unreadCount > 0;
          }
          if (query.filter === "mine") {
            return conversation.assignedOperatorId === query.operatorId;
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
        ),
    );
  }

  async getConversation(conversationId: string) {
    await wait(120);
    return clone(this.findConversation(conversationId));
  }

  async markRead(conversationId: string) {
    const conversation = this.findConversation(conversationId);
    if (conversation.unreadCount > 0) {
      conversation.unreadCount = 0;
      this.emit("conversation.updated", conversation.id);
    }
    return clone(conversation);
  }

  async takeover(conversationId: string, authorizationVersion: number) {
    await wait(380);
    const conversation = this.findConversation(conversationId);
    this.assertVersion(conversation, authorizationVersion);
    if (
      conversation.assignedOperatorId &&
      conversation.assignedOperatorId !== demoOperator.id
    ) {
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
    this.emit("conversation.updated", conversation.id);
    return clone(conversation);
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

    conversation.mode = "BOT";
    conversation.assignedOperatorId = null;
    conversation.assignedOperatorName = null;
    conversation.authorizationVersion += 1;
    conversation.updatedAt = new Date().toISOString();
    conversation.messages.push({
      id: crypto.randomUUID(),
      author: "system",
      authorName: "系统",
      content: `${demoOperator.name} 已释放会话，机器人恢复处理。`,
      createdAt: conversation.updatedAt,
    });
    conversation.auditTrail.unshift({
      id: crypto.randomUUID(),
      actor: demoOperator.name,
      action: "释放会话",
      detail: `切换至 BOT，authorization_version=${conversation.authorizationVersion}`,
      occurredAt: conversation.updatedAt,
    });
    this.emit("conversation.updated", conversation.id);
    return clone(conversation);
  }

  async createDraft(conversationId: string, authorizationVersion: number) {
    await wait(720);
    const conversation = this.findConversation(conversationId);
    this.assertVersion(conversation, authorizationVersion);

    conversation.draft = {
      id: crypto.randomUUID(),
      content:
        conversation.customer.id === "customer-wang"
          ? "王女士，抱歉给你带来困扰。我们已核对到该订单存在两笔支付流水，正在向支付渠道确认其中一笔的状态。确认重复扣款后会原路退回，具体到账时间以支付渠道处理结果为准。我会继续跟进并在今天内同步核验进展。"
          : `你好，关于“${conversation.lastMessage}”，我已结合当前服务记录整理了处理建议。请稍等，我会在核实关键信息后给你明确答复。`,
      confidence: conversation.customer.id === "customer-wang" ? 0.91 : 0.84,
      risk: conversation.customer.riskFlags.length ? "medium" : "low",
      riskReasons: conversation.customer.riskFlags.length
        ? ["避免承诺固定退款到账时间", "发送前核对支付流水状态"]
        : [],
      citations: [
        {
          id: "citation-refund-policy",
          title: "重复支付核验与退款处理规范",
          source: "WeKnora / 售后服务知识库",
          excerpt:
            "重复支付须先核验渠道流水，不得在核验完成前承诺固定到账日期。",
        },
        {
          id: "citation-tone-guide",
          title: "高情绪客户沟通指引",
          source: "WeKnora / 客服话术库",
          excerpt: "先确认问题与影响，再说明当前动作、下一次反馈节点和责任人。",
        },
      ],
      authorizationVersion: conversation.authorizationVersion,
      createdAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 10 * 60_000).toISOString(),
    };
    this.emit("draft.updated", conversation.id);
    return clone(conversation);
  }

  async sendMessage(
    conversationId: string,
    content: string,
    authorizationVersion: number,
    draftId?: string,
  ) {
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
      conversation.draft?.id === draftId &&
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
    const createdAt = new Date().toISOString();
    conversation.messages.push({
      id: messageId,
      author: "operator",
      authorName: demoOperator.name,
      content: content.trim(),
      createdAt,
      status: "sending",
    });
    conversation.lastMessage = content.trim();
    conversation.updatedAt = createdAt;
    this.emit("message.updated", conversation.id);

    await wait(680);
    const message = conversation.messages.find((item) => item.id === messageId);
    if (message) {
      if (content.includes("#模拟失败")) {
        message.status = "failed";
        message.failureReason = "Demo 渠道主动模拟失败";
      } else {
        message.status = "sent";
      }
    }
    conversation.draft = null;
    conversation.auditTrail.unshift({
      id: crypto.randomUUID(),
      actor: demoOperator.name,
      action: "人工发送",
      detail: `消息 ${messageId} 已通过 Customer Service 授权链路处理`,
      occurredAt: new Date().toISOString(),
    });
    this.emit("message.updated", conversation.id);
    return clone(conversation);
  }

  async retryMessage(messageId: string) {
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
    this.emit("message.updated", conversation.id);
    await wait(620);
    message.status = "sent";
    this.emit("message.updated", conversation.id);
    return clone(conversation);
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
    conversation: Conversation,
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

  private emit(type: OperatorEvent["type"], conversationId: string) {
    if (!this.connected) {
      return;
    }
    for (const listener of this.listeners) {
      listener({ type, conversationId });
    }
  }
}
