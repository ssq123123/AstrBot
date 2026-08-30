import { computed, ref } from "vue";
import { getOperatorClient } from "@/api/customer-service/client";
import {
  OperatorApiError,
  type AiDraft,
  type ConnectionStatus,
  type ConversationDetail,
  type ConversationFilter,
  type ConversationMessage,
  type ConversationSummary,
  type OperatorCapability,
  type OperatorEvent,
  type OperatorIdentity,
  type OperatorClient,
  type QueueSummary,
} from "@/api/customer-service/contracts";

function isAborted(error: unknown) {
  return (
    (error instanceof DOMException && error.name === "AbortError") ||
    (error instanceof Error &&
      (error.name === "CanceledError" || error.name === "AbortError"))
  );
}

export function useOperatorWorkbench(clientOverride?: OperatorClient) {
  const client = clientOverride || getOperatorClient();
  const operator = ref<OperatorIdentity | null>(null);
  const queues = ref<QueueSummary[]>([]);
  const conversations = ref<ConversationSummary[]>([]);
  const conversationNextCursor = ref<string | null>(null);
  const conversationHasMore = ref(false);
  const selectedConversation = ref<ConversationDetail | null>(null);
  const selectedConversationId = ref<string | null>(null);
  const messages = ref<ConversationMessage[]>([]);
  const messageNextCursor = ref<string | null>(null);
  const messagesHaveMore = ref(false);
  const draft = ref<AiDraft | null>(null);
  const filter = ref<ConversationFilter>("all");
  const search = ref("");
  const loading = ref(true);
  const listLoading = ref(false);
  const detailLoading = ref(false);
  const messagesLoading = ref(false);
  const loadError = ref<string | null>(null);
  const listError = ref<string | null>(null);
  const busyAction = ref<string | null>(null);
  const connectionStatus = ref<ConnectionStatus>("connecting");
  let unsubscribe: (() => void) | null = null;
  let listController: AbortController | null = null;
  let detailController: AbortController | null = null;
  let messageController: AbortController | null = null;
  let listSequence = 0;
  let detailSequence = 0;
  let eventRefreshTimer: number | null = null;
  let eventRefreshRunning = false;
  let pendingSendRequest: {
    conversationId: string;
    content: string;
    authorizationVersion: number;
    clientRequestId: string;
  } | null = null;
  const pendingEventConversations = new Set<string>();

  const isDemo = computed(() => client.mode === "demo");
  const isMine = computed(
    () =>
      Boolean(operator.value) &&
      selectedConversation.value?.assignedOperatorId === operator.value?.id,
  );

  function hasCapability(capability: OperatorCapability) {
    return operator.value?.capabilities[capability] === true;
  }

  const canTakeover = computed(
    () =>
      hasCapability("conversation.takeover") &&
      Boolean(selectedConversation.value) &&
      selectedConversation.value?.mode !== "HUMAN" &&
      !busyAction.value,
  );
  const canRelease = computed(() => {
    if (
      !hasCapability("conversation.release") ||
      selectedConversation.value?.mode !== "HUMAN" ||
      busyAction.value
    ) {
      return false;
    }
    return isMine.value || operator.value?.role !== "operator";
  });
  const canSend = computed(
    () =>
      hasCapability("message.send") &&
      selectedConversation.value?.mode === "HUMAN" &&
      isMine.value &&
      !busyAction.value,
  );
  const canGenerateDraft = computed(
    () =>
      hasCapability("draft.generate") &&
      Boolean(selectedConversation.value) &&
      !busyAction.value,
  );
  const canRetry = computed(() => hasCapability("message.retry"));
  const draftIsStale = computed(
    () =>
      Boolean(draft.value) &&
      draft.value?.authorizationVersion !==
        selectedConversation.value?.authorizationVersion,
  );

  function applyDetail(conversation: ConversationDetail) {
    if (selectedConversationId.value === conversation.id) {
      selectedConversation.value = conversation;
    }
    const index = conversations.value.findIndex(
      (item) => item.id === conversation.id,
    );
    if (index >= 0) {
      const current = conversations.value[index];
      conversations.value.splice(index, 1, {
        ...current,
        accountId: conversation.accountId,
        queueId: conversation.queueId,
        customer: {
          id: conversation.customer.id,
          name: conversation.customer.name,
          initials: conversation.customer.initials,
          channel: conversation.customer.channel,
          channelIdentity: conversation.customer.channelIdentity,
        },
        mode: conversation.mode,
        assignedOperatorId: conversation.assignedOperatorId,
        assignedOperatorName: conversation.assignedOperatorName,
        authorizationVersion: conversation.authorizationVersion,
        unreadCount: conversation.unreadCount,
        waitStartedAt: conversation.waitStartedAt,
        slaMinutes: conversation.slaMinutes,
        updatedAt: conversation.updatedAt,
        lastMessage: conversation.lastMessage,
        tags: conversation.tags,
      });
    }
  }

  async function refreshConversations() {
    if (!operator.value) {
      return;
    }
    const sequence = ++listSequence;
    listController?.abort();
    listController = new AbortController();
    listLoading.value = true;
    listError.value = null;
    try {
      const page = await client.listConversations({
        filter: filter.value,
        search: search.value,
        limit: 50,
        signal: listController.signal,
      });
      if (sequence !== listSequence) {
        return;
      }
      conversations.value = page.items;
      conversationNextCursor.value = page.nextCursor;
      conversationHasMore.value = page.hasMore;
    } catch (error) {
      if (isAborted(error) || sequence !== listSequence) {
        return;
      }
      listError.value = error instanceof Error ? error.message : "请求失败";
      throw error;
    } finally {
      if (sequence === listSequence) {
        listLoading.value = false;
      }
    }
  }

  async function loadMoreConversations() {
    if (
      !operator.value ||
      !conversationHasMore.value ||
      !conversationNextCursor.value ||
      listLoading.value
    ) {
      return;
    }
    const sequence = ++listSequence;
    listController?.abort();
    listController = new AbortController();
    listLoading.value = true;
    try {
      const page = await client.listConversations({
        filter: filter.value,
        search: search.value,
        cursor: conversationNextCursor.value,
        limit: 50,
        signal: listController.signal,
      });
      if (sequence !== listSequence) {
        return;
      }
      const known = new Set(conversations.value.map((item) => item.id));
      conversations.value.push(
        ...page.items.filter((item) => !known.has(item.id)),
      );
      conversationNextCursor.value = page.nextCursor;
      conversationHasMore.value = page.hasMore;
    } catch (error) {
      if (!isAborted(error) && sequence === listSequence) {
        listError.value = error instanceof Error ? error.message : "请求失败";
        throw error;
      }
    } finally {
      if (sequence === listSequence) {
        listLoading.value = false;
      }
    }
  }

  async function selectConversation(conversationId: string) {
    const sequence = ++detailSequence;
    detailController?.abort();
    messageController?.abort();
    detailController = new AbortController();
    selectedConversationId.value = conversationId;
    selectedConversation.value = null;
    messages.value = [];
    draft.value = null;
    detailLoading.value = true;
    try {
      const [conversation, messagePage] = await Promise.all([
        client.getConversation(conversationId, detailController.signal),
        client.listMessages(conversationId, {
          limit: 50,
          signal: detailController.signal,
        }),
      ]);
      if (
        sequence !== detailSequence ||
        selectedConversationId.value !== conversationId
      ) {
        return;
      }
      selectedConversation.value = conversation;
      messages.value = messagePage.items;
      messageNextCursor.value = messagePage.nextCursor;
      messagesHaveMore.value = messagePage.hasMore;
      applyDetail(conversation);
      if (conversation.unreadCount > 0) {
        const readConversation = await client.markRead(conversationId);
        if (
          sequence === detailSequence &&
          selectedConversationId.value === conversationId
        ) {
          applyDetail(readConversation);
        }
      }
    } catch (error) {
      if (!isAborted(error) && sequence === detailSequence) {
        throw error;
      }
    } finally {
      if (sequence === detailSequence) {
        detailLoading.value = false;
      }
    }
  }

  async function loadOlderMessages() {
    const conversationId = selectedConversationId.value;
    const cursor = messageNextCursor.value;
    if (!conversationId || !messagesHaveMore.value || !cursor) {
      return;
    }
    messageController?.abort();
    messageController = new AbortController();
    messagesLoading.value = true;
    try {
      const page = await client.listMessages(conversationId, {
        cursor,
        limit: 50,
        signal: messageController.signal,
      });
      if (selectedConversationId.value !== conversationId) {
        return;
      }
      const known = new Set(messages.value.map((message) => message.id));
      messages.value = [
        ...page.items.filter((message) => !known.has(message.id)),
        ...messages.value,
      ];
      messageNextCursor.value = page.nextCursor;
      messagesHaveMore.value = page.hasMore;
    } catch (error) {
      if (!isAborted(error)) {
        throw error;
      }
    } finally {
      messagesLoading.value = false;
    }
  }

  async function refreshSelectedConversation(includeMessages = false) {
    const conversationId = selectedConversationId.value;
    if (!conversationId) {
      return;
    }
    const sequence = ++detailSequence;
    detailController?.abort();
    detailController = new AbortController();
    const requests: [Promise<ConversationDetail>, Promise<unknown>?] = [
      client.getConversation(conversationId, detailController.signal),
    ];
    if (includeMessages) {
      requests.push(
        client.listMessages(conversationId, {
          limit: 50,
          signal: detailController.signal,
        }),
      );
    }
    try {
      const [conversation, messagePage] = await Promise.all(requests);
      if (
        sequence !== detailSequence ||
        selectedConversationId.value !== conversationId
      ) {
        return;
      }
      applyDetail(conversation);
      if (includeMessages && messagePage) {
        const page = messagePage as Awaited<
          ReturnType<OperatorClient["listMessages"]>
        >;
        messages.value = page.items;
        messageNextCursor.value = page.nextCursor;
        messagesHaveMore.value = page.hasMore;
      }
      if (conversation.unreadCount > 0) {
        const readConversation = await client.markRead(conversationId);
        if (selectedConversationId.value === conversationId) {
          applyDetail(readConversation);
        }
      }
    } catch (error) {
      if (!isAborted(error) && sequence === detailSequence) {
        throw error;
      }
    }
  }

  async function runConversationAction(
    action: string,
    request: () => Promise<ConversationDetail>,
  ) {
    busyAction.value = action;
    try {
      const conversation = await request();
      applyDetail(conversation);
      await Promise.all([
        refreshConversations(),
        refreshSelectedConversation(true),
      ]);
      return conversation;
    } finally {
      busyAction.value = null;
    }
  }

  async function takeover() {
    const conversation = selectedConversation.value;
    if (!conversation || !hasCapability("conversation.takeover")) {
      return;
    }
    return runConversationAction("takeover", () =>
      client.takeover(conversation.id, conversation.authorizationVersion),
    );
  }

  async function release() {
    const conversation = selectedConversation.value;
    if (!conversation || !hasCapability("conversation.release")) {
      return;
    }
    return runConversationAction("release", () =>
      client.release(conversation.id, conversation.authorizationVersion),
    );
  }

  async function createDraft() {
    const conversation = selectedConversation.value;
    if (!conversation || !hasCapability("draft.generate")) {
      return;
    }
    busyAction.value = "draft";
    try {
      draft.value = await client.createDraft(
        conversation.id,
        conversation.authorizationVersion,
      );
      return draft.value;
    } finally {
      busyAction.value = null;
    }
  }

  async function sendMessage(content: string, draftId?: string) {
    const conversation = selectedConversation.value;
    if (!conversation || !hasCapability("message.send")) {
      return;
    }
    const authorizationVersion = conversation.authorizationVersion;
    if (
      !pendingSendRequest ||
      pendingSendRequest.conversationId !== conversation.id ||
      pendingSendRequest.content !== content ||
      pendingSendRequest.authorizationVersion !== authorizationVersion
    ) {
      pendingSendRequest = {
        conversationId: conversation.id,
        content,
        authorizationVersion,
        clientRequestId: crypto.randomUUID(),
      };
    }
    busyAction.value = "send";
    try {
      const result = await client.sendMessage(
        conversation.id,
        content,
        authorizationVersion,
        pendingSendRequest.clientRequestId,
        draftId,
      );
      pendingSendRequest = null;
      draft.value = null;
      const existing = messages.value.findIndex(
        (message) => message.id === result.message.id,
      );
      if (existing >= 0) {
        messages.value.splice(existing, 1, result.message);
      } else {
        messages.value.push(result.message);
      }
      if (selectedConversation.value?.id === conversation.id) {
        applyDetail({
          ...selectedConversation.value,
          authorizationVersion: result.authorizationVersion,
          lastMessage: result.message.content,
          updatedAt: result.message.createdAt,
        });
      }
      await Promise.allSettled([
        refreshConversations(),
        refreshSelectedConversation(true),
      ]);
      return result;
    } catch (error) {
      if (
        error instanceof OperatorApiError &&
        error.code === "IDEMPOTENCY_CONFLICT"
      ) {
        pendingSendRequest = null;
      }
      throw error;
    } finally {
      busyAction.value = null;
    }
  }

  async function retryMessage(messageId: string) {
    if (!hasCapability("message.retry")) {
      return;
    }
    busyAction.value = `retry:${messageId}`;
    try {
      await client.retryMessage(messageId);
      await refreshSelectedConversation(true);
    } finally {
      busyAction.value = null;
    }
  }

  async function flushEventRefresh() {
    if (eventRefreshRunning) {
      return;
    }
    eventRefreshRunning = true;
    const affected = new Set(pendingEventConversations);
    pendingEventConversations.clear();
    try {
      await refreshConversations();
      if (
        selectedConversationId.value &&
        affected.has(selectedConversationId.value)
      ) {
        await refreshSelectedConversation(true);
      }
    } catch (error) {
      if (!isAborted(error)) {
        console.error("Failed to refresh Operator workbench event:", error);
      }
    } finally {
      eventRefreshRunning = false;
      if (pendingEventConversations.size > 0 && eventRefreshTimer === null) {
        eventRefreshTimer = window.setTimeout(() => {
          eventRefreshTimer = null;
          void flushEventRefresh();
        }, 150);
      }
    }
  }

  function scheduleEventRefresh(event: OperatorEvent) {
    pendingEventConversations.add(event.conversationId);
    if (eventRefreshTimer !== null || eventRefreshRunning) {
      return;
    }
    eventRefreshTimer = window.setTimeout(() => {
      eventRefreshTimer = null;
      void flushEventRefresh();
    }, 150);
  }

  async function initialize() {
    loading.value = true;
    loadError.value = null;
    unsubscribe?.();
    unsubscribe = null;
    try {
      operator.value = await client.getMe();
      queues.value = await client.listQueues();
      await refreshConversations();
      if (conversations.value.length > 0) {
        await selectConversation(conversations.value[0].id);
      }
      unsubscribe = client.subscribe(
        scheduleEventRefresh,
        (status) => (connectionStatus.value = status),
      );
    } catch (error) {
      if (!isAborted(error)) {
        loadError.value = error instanceof Error ? error.message : "请求失败";
        connectionStatus.value = "disconnected";
      }
    } finally {
      loading.value = false;
    }
  }

  function setDemoConnection(connected: boolean) {
    client.setDemoConnection?.(connected);
  }

  function dispose() {
    unsubscribe?.();
    unsubscribe = null;
    listSequence += 1;
    detailSequence += 1;
    listController?.abort();
    detailController?.abort();
    messageController?.abort();
    if (eventRefreshTimer !== null) {
      window.clearTimeout(eventRefreshTimer);
      eventRefreshTimer = null;
    }
    pendingEventConversations.clear();
    pendingSendRequest = null;
  }

  return {
    operator,
    queues,
    conversations,
    conversationHasMore,
    selectedConversation,
    selectedConversationId,
    messages,
    messagesHaveMore,
    draft,
    filter,
    search,
    loading,
    listLoading,
    detailLoading,
    messagesLoading,
    loadError,
    listError,
    busyAction,
    connectionStatus,
    isDemo,
    isMine,
    canTakeover,
    canRelease,
    canSend,
    canGenerateDraft,
    canRetry,
    draftIsStale,
    hasCapability,
    initialize,
    dispose,
    refreshConversations,
    loadMoreConversations,
    refreshSelectedConversation,
    selectConversation,
    loadOlderMessages,
    takeover,
    release,
    createDraft,
    sendMessage,
    retryMessage,
    setDemoConnection,
  };
}
