import { computed, ref } from "vue";
import { getOperatorClient } from "@/api/customer-service/client";
import type {
  ConnectionStatus,
  Conversation,
  ConversationFilter,
  OperatorEvent,
  OperatorIdentity,
} from "@/api/customer-service/contracts";

export function useOperatorWorkbench() {
  const client = getOperatorClient();
  const operator = ref<OperatorIdentity | null>(null);
  const conversations = ref<Conversation[]>([]);
  const selectedConversation = ref<Conversation | null>(null);
  const selectedConversationId = ref<string | null>(null);
  const filter = ref<ConversationFilter>("all");
  const search = ref("");
  const loading = ref(true);
  const listLoading = ref(false);
  const detailLoading = ref(false);
  const loadError = ref<string | null>(null);
  const listError = ref<string | null>(null);
  const busyAction = ref<string | null>(null);
  const connectionStatus = ref<ConnectionStatus>("connecting");
  let unsubscribe: (() => void) | null = null;
  let eventRefreshTimer: number | null = null;

  const isDemo = computed(() => client.mode === "demo");
  const isMine = computed(
    () =>
      Boolean(operator.value) &&
      selectedConversation.value?.assignedOperatorId === operator.value?.id,
  );
  const canTakeover = computed(
    () =>
      Boolean(selectedConversation.value) &&
      selectedConversation.value?.mode !== "HUMAN" &&
      !busyAction.value,
  );
  const canRelease = computed(
    () =>
      selectedConversation.value?.mode === "HUMAN" &&
      isMine.value &&
      !busyAction.value,
  );
  const canSend = computed(
    () =>
      selectedConversation.value?.mode === "HUMAN" &&
      isMine.value &&
      !busyAction.value,
  );
  const draftIsStale = computed(() => {
    const conversation = selectedConversation.value;
    return Boolean(
      conversation?.draft &&
        conversation.draft.authorizationVersion !==
          conversation.authorizationVersion,
    );
  });

  async function refreshConversations() {
    if (!operator.value) {
      return;
    }
    listLoading.value = true;
    listError.value = null;
    try {
      conversations.value = await client.listConversations({
        filter: filter.value,
        search: search.value,
        operatorId: operator.value.id,
      });
    } catch (error) {
      listError.value = error instanceof Error ? error.message : "请求失败";
      throw error;
    } finally {
      listLoading.value = false;
    }
  }

  function applyConversation(conversation: Conversation) {
    if (selectedConversationId.value === conversation.id) {
      selectedConversation.value = conversation;
    }
    const index = conversations.value.findIndex(
      (item) => item.id === conversation.id,
    );
    if (index >= 0) {
      conversations.value.splice(index, 1, conversation);
    }
  }

  async function selectConversation(conversationId: string) {
    selectedConversationId.value = conversationId;
    detailLoading.value = true;
    try {
      let conversation = await client.getConversation(conversationId);
      if (conversation.unreadCount > 0) {
        conversation = await client.markRead(conversationId);
      }
      selectedConversation.value = conversation;
      applyConversation(conversation);
      await refreshConversations();
    } finally {
      detailLoading.value = false;
    }
  }

  async function runConversationAction(
    action: string,
    request: () => Promise<Conversation>,
  ) {
    busyAction.value = action;
    try {
      const conversation = await request();
      applyConversation(conversation);
      await refreshConversations();
      return conversation;
    } finally {
      busyAction.value = null;
    }
  }

  async function takeover() {
    const conversation = selectedConversation.value;
    if (!conversation) {
      return;
    }
    return runConversationAction("takeover", () =>
      client.takeover(conversation.id, conversation.authorizationVersion),
    );
  }

  async function release() {
    const conversation = selectedConversation.value;
    if (!conversation) {
      return;
    }
    return runConversationAction("release", () =>
      client.release(conversation.id, conversation.authorizationVersion),
    );
  }

  async function createDraft() {
    const conversation = selectedConversation.value;
    if (!conversation) {
      return;
    }
    return runConversationAction("draft", () =>
      client.createDraft(conversation.id, conversation.authorizationVersion),
    );
  }

  async function sendMessage(content: string, draftId?: string) {
    const conversation = selectedConversation.value;
    if (!conversation) {
      return;
    }
    return runConversationAction("send", () =>
      client.sendMessage(
        conversation.id,
        content,
        conversation.authorizationVersion,
        draftId,
      ),
    );
  }

  async function retryMessage(messageId: string) {
    return runConversationAction(`retry:${messageId}`, () =>
      client.retryMessage(messageId),
    );
  }

  async function refreshSelectedConversation() {
    if (!selectedConversationId.value) {
      return;
    }
    const conversation = await client.getConversation(
      selectedConversationId.value,
    );
    applyConversation(conversation);
  }

  function scheduleEventRefresh(event: OperatorEvent) {
    if (eventRefreshTimer !== null) {
      window.clearTimeout(eventRefreshTimer);
    }
    eventRefreshTimer = window.setTimeout(async () => {
      eventRefreshTimer = null;
      try {
        await refreshConversations();
        if (event.conversationId === selectedConversationId.value) {
          await refreshSelectedConversation();
        }
      } catch (error) {
        console.error("Failed to refresh Operator workbench event:", error);
      }
    }, 120);
  }

  async function initialize() {
    loading.value = true;
    loadError.value = null;
    try {
      operator.value = await client.getMe();
      await refreshConversations();
      if (conversations.value.length > 0) {
        await selectConversation(conversations.value[0].id);
      }
      unsubscribe = client.subscribe(
        scheduleEventRefresh,
        (status) => (connectionStatus.value = status),
      );
    } catch (error) {
      loadError.value = error instanceof Error ? error.message : "请求失败";
      connectionStatus.value = "disconnected";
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
    if (eventRefreshTimer !== null) {
      window.clearTimeout(eventRefreshTimer);
      eventRefreshTimer = null;
    }
  }

  return {
    operator,
    conversations,
    selectedConversation,
    selectedConversationId,
    filter,
    search,
    loading,
    listLoading,
    detailLoading,
    loadError,
    listError,
    busyAction,
    connectionStatus,
    isDemo,
    isMine,
    canTakeover,
    canRelease,
    canSend,
    draftIsStale,
    initialize,
    dispose,
    refreshConversations,
    refreshSelectedConversation,
    selectConversation,
    takeover,
    release,
    createDraft,
    sendMessage,
    retryMessage,
    setDemoConnection,
  };
}
