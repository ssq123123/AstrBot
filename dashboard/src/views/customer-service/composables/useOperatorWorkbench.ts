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
  type DraftAttempt,
  type DraftDismissalReason,
  type DraftPilotEventType,
  type GenerationPreference,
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

export const PENDING_SEND_STORAGE_KEY =
  "customer-service-operator-pending-send-v1";
export const PENDING_DRAFT_CREATE_STORAGE_KEY =
  "customer-service-operator-pending-draft-create-v2";
const PENDING_SEND_TTL_MS = 30 * 60 * 1000;
const PENDING_SEND_MAX_STORAGE_LENGTH = 1024;
const PENDING_DRAFT_CREATE_TTL_MS = 30 * 60 * 1000;
const PENDING_DRAFT_CREATE_MAX_STORAGE_LENGTH = 1024;
const CLIENT_REQUEST_ID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const CONTENT_DIGEST_PATTERN = /^[0-9a-f]{64}$/;
const DEFINITIVE_SEND_FAILURE_STATUSES = new Set([400, 401, 403, 409, 422]);
const DEFINITIVE_DRAFT_CREATE_FAILURE_STATUSES = new Set([
  400, 401, 403, 409, 422,
]);
const DRAFT_POLL_INTERVAL_MS = 1_000;
const DRAFT_POLL_TIMEOUT_MS = 60_000;
const PILOT_EVENT_RETRY_DELAY_MS = 1_000;
const MAX_PENDING_PILOT_EVENTS = 100;

interface PendingSendRequest {
  schemaVersion: 1;
  conversationId: string;
  clientRequestId: string;
  originalAuthorizationVersion: number;
  contentDigest: string;
  sourceDraftId?: string | null;
  state: "uncertain";
  createdAt: number;
}

interface PendingDraftCreateRequest {
  schemaVersion: 2;
  conversationId: string;
  clientRequestId: string;
  originalAuthorizationVersion: number;
  generationPreference: GenerationPreference;
  regeneratedFromDraftId?: string | null;
  state: "uncertain";
  createdAt: number;
}

interface PendingPilotEvent {
  conversationId: string;
  draftId: string;
  clientEventId: string;
  eventType: DraftPilotEventType;
  reasonCode?: DraftDismissalReason;
  attempts: number;
  inFlight: boolean;
  retryTimer: number | null;
}

function pendingSendStorage(): Storage | null {
  try {
    return typeof window === "undefined" ? null : window.sessionStorage || null;
  } catch {
    return null;
  }
}

function removeStoredPendingSendRequest() {
  try {
    pendingSendStorage()?.removeItem(PENDING_SEND_STORAGE_KEY);
  } catch {
    // sessionStorage can be unavailable under restrictive browser policies.
  }
}

function removeStoredPendingDraftCreateRequest() {
  try {
    pendingSendStorage()?.removeItem(PENDING_DRAFT_CREATE_STORAGE_KEY);
  } catch {
    // sessionStorage can be unavailable under restrictive browser policies.
  }
}

function isBoundedCoordinate(value: unknown, maximumLength: number) {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= maximumLength &&
    !/[\u0000-\u001f\u007f]/.test(value)
  );
}

function isPendingSendRequest(
  value: unknown,
  now: number,
): value is PendingSendRequest {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return false;
  }
  const candidate = value as Partial<PendingSendRequest>;
  const keys = Object.keys(candidate);
  return (
    (keys.length === 7 || keys.length === 8) &&
    candidate.schemaVersion === 1 &&
    isBoundedCoordinate(candidate.conversationId, 128) &&
    typeof candidate.clientRequestId === "string" &&
    CLIENT_REQUEST_ID_PATTERN.test(candidate.clientRequestId) &&
    Number.isSafeInteger(candidate.originalAuthorizationVersion) &&
    Number(candidate.originalAuthorizationVersion) >= 1 &&
    typeof candidate.contentDigest === "string" &&
    CONTENT_DIGEST_PATTERN.test(candidate.contentDigest) &&
    (candidate.sourceDraftId === undefined ||
      candidate.sourceDraftId === null ||
      (isBoundedCoordinate(candidate.sourceDraftId, 36) &&
        CLIENT_REQUEST_ID_PATTERN.test(candidate.sourceDraftId))) &&
    candidate.state === "uncertain" &&
    Number.isSafeInteger(candidate.createdAt) &&
    Number(candidate.createdAt) <= now + 60_000 &&
    now - Number(candidate.createdAt) <= PENDING_SEND_TTL_MS
  );
}

function restorePendingSendRequest(): PendingSendRequest | null {
  const storage = pendingSendStorage();
  if (!storage) {
    return null;
  }
  try {
    const raw = storage.getItem(PENDING_SEND_STORAGE_KEY);
    if (!raw) {
      return null;
    }
    if (raw.length > PENDING_SEND_MAX_STORAGE_LENGTH) {
      removeStoredPendingSendRequest();
      return null;
    }
    const parsed: unknown = JSON.parse(raw);
    if (!isPendingSendRequest(parsed, Date.now())) {
      removeStoredPendingSendRequest();
      return null;
    }
    return parsed;
  } catch {
    removeStoredPendingSendRequest();
    return null;
  }
}

function isPendingDraftCreateRequest(
  value: unknown,
  now: number,
): value is PendingDraftCreateRequest {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return false;
  }
  const candidate = value as Partial<PendingDraftCreateRequest>;
  const keys = Object.keys(candidate);
  return (
    (keys.length === 7 || keys.length === 8) &&
    candidate.schemaVersion === 2 &&
    isBoundedCoordinate(candidate.conversationId, 128) &&
    typeof candidate.clientRequestId === "string" &&
    CLIENT_REQUEST_ID_PATTERN.test(candidate.clientRequestId) &&
    Number.isSafeInteger(candidate.originalAuthorizationVersion) &&
    Number(candidate.originalAuthorizationVersion) >= 1 &&
    ["auto", "fast", "deep"].includes(
      candidate.generationPreference as string,
    ) &&
    (candidate.regeneratedFromDraftId === undefined ||
      candidate.regeneratedFromDraftId === null ||
      isBoundedCoordinate(candidate.regeneratedFromDraftId, 36)) &&
    candidate.state === "uncertain" &&
    Number.isSafeInteger(candidate.createdAt) &&
    Number(candidate.createdAt) <= now + 60_000 &&
    now - Number(candidate.createdAt) <= PENDING_DRAFT_CREATE_TTL_MS
  );
}

function restorePendingDraftCreateRequest(): PendingDraftCreateRequest | null {
  const storage = pendingSendStorage();
  if (!storage) {
    return null;
  }
  try {
    const raw = storage.getItem(PENDING_DRAFT_CREATE_STORAGE_KEY);
    if (!raw) {
      return null;
    }
    if (raw.length > PENDING_DRAFT_CREATE_MAX_STORAGE_LENGTH) {
      removeStoredPendingDraftCreateRequest();
      return null;
    }
    const parsed: unknown = JSON.parse(raw);
    if (!isPendingDraftCreateRequest(parsed, Date.now())) {
      removeStoredPendingDraftCreateRequest();
      return null;
    }
    return parsed;
  } catch {
    removeStoredPendingDraftCreateRequest();
    return null;
  }
}

function storePendingSendRequest(pending: PendingSendRequest) {
  const raw = JSON.stringify(pending);
  if (raw.length > PENDING_SEND_MAX_STORAGE_LENGTH) {
    return;
  }
  const storage = pendingSendStorage();
  if (!storage) {
    return;
  }
  try {
    storage.removeItem(PENDING_SEND_STORAGE_KEY);
    storage.setItem(PENDING_SEND_STORAGE_KEY, raw);
  } catch {
    // The in-memory pending identity remains authoritative for this page.
  }
}

function storePendingDraftCreateRequest(pending: PendingDraftCreateRequest) {
  const raw = JSON.stringify(pending);
  if (raw.length > PENDING_DRAFT_CREATE_MAX_STORAGE_LENGTH) {
    return;
  }
  const storage = pendingSendStorage();
  if (!storage) {
    return;
  }
  try {
    storage.removeItem(PENDING_DRAFT_CREATE_STORAGE_KEY);
    storage.setItem(PENDING_DRAFT_CREATE_STORAGE_KEY, raw);
  } catch {
    // The in-memory pending identity remains authoritative for this page.
  }
}

async function sha256ContentDigest(content: string) {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(content),
  );
  return Array.from(new Uint8Array(digest), (value) =>
    value.toString(16).padStart(2, "0"),
  ).join("");
}

function isDefinitiveSendFailure(error: unknown) {
  return (
    error instanceof OperatorApiError &&
    error.responseReceived &&
    DEFINITIVE_SEND_FAILURE_STATUSES.has(error.status)
  );
}

function isDefinitiveDraftCreateFailure(error: unknown) {
  return (
    error instanceof OperatorApiError &&
    error.responseReceived &&
    DEFINITIVE_DRAFT_CREATE_FAILURE_STATUSES.has(error.status)
  );
}

function waitForDraftPoll(milliseconds: number, signal: AbortSignal) {
  return new Promise<void>((resolve, reject) => {
    if (signal.aborted) {
      reject(new DOMException("Request aborted", "AbortError"));
      return;
    }
    const timer = window.setTimeout(resolve, milliseconds);
    signal.addEventListener(
      "abort",
      () => {
        window.clearTimeout(timer);
        reject(new DOMException("Request aborted", "AbortError"));
      },
      { once: true },
    );
  });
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
  const draftAttempt = ref<DraftAttempt | null>(null);
  const generationPreference = ref<GenerationPreference>("auto");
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
  let draftController: AbortController | null = null;
  let listSequence = 0;
  let detailSequence = 0;
  let draftSequence = 0;
  let eventRefreshTimer: number | null = null;
  let eventRefreshRunning = false;
  let pendingSendRequest = restorePendingSendRequest();
  let pendingDraftCreateRequest = restorePendingDraftCreateRequest();
  const pendingEventConversations = new Set<string>();
  const pendingPilotEvents = new Map<string, PendingPilotEvent>();
  const submittedDismissalDraftIds = ref(new Set<string>());
  let disposed = false;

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
  const canEditComposer = computed(
    () =>
      selectedConversation.value?.mode === "HUMAN" &&
      isMine.value &&
      !busyAction.value,
  );
  const canGenerateDraft = computed(
    () =>
      hasCapability("draft.generate") &&
      selectedConversation.value?.draftGenerateAvailable === true &&
      selectedConversation.value?.mode === "HUMAN" &&
      isMine.value &&
      !busyAction.value,
  );
  const canRetry = computed(() => hasCapability("message.retry"));
  const canInsertDraft = computed(
    () =>
      hasCapability("draft.generate") &&
      selectedConversation.value?.draftGenerateAvailable === true &&
      selectedConversation.value?.mode === "HUMAN" &&
      isMine.value &&
      !busyAction.value,
  );
  const draftIsStale = computed(
    () =>
      draftAttempt.value?.state === "STALE" ||
      (Boolean(draft.value) &&
        draft.value?.authorizationVersion !==
          selectedConversation.value?.authorizationVersion),
  );
  const draftGenerateUnavailableReason = computed(
    () => selectedConversation.value?.draftGenerateUnavailableReason ?? null,
  );
  const draftDismissalSubmitted = computed(
    () =>
      Boolean(draft.value) &&
      submittedDismissalDraftIds.value.has(draft.value?.draftId || ""),
  );

  function reportDraftPilotEvent(
    eventType: DraftPilotEventType,
    reasonCode?: DraftDismissalReason,
    coordinates?: { conversationId: string; draftId: string },
  ): boolean {
    const conversationId =
      coordinates?.conversationId ?? selectedConversation.value?.id;
    const draftId = coordinates?.draftId ?? draft.value?.draftId;
    if (!conversationId || !draftId || disposed) {
      return false;
    }
    if (
      eventType === "DISMISSED" &&
      submittedDismissalDraftIds.value.has(draftId)
    ) {
      return false;
    }
    const key = `${draftId}:${eventType}:${reasonCode ?? ""}`;
    let pending = pendingPilotEvents.get(key);
    if (!pending) {
      if (pendingPilotEvents.size >= MAX_PENDING_PILOT_EVENTS) {
        const oldestKey = pendingPilotEvents.keys().next().value;
        if (typeof oldestKey === "string") {
          const oldest = pendingPilotEvents.get(oldestKey);
          if (oldest && oldest.retryTimer !== null) {
            window.clearTimeout(oldest.retryTimer);
          }
          pendingPilotEvents.delete(oldestKey);
        }
      }
      pending = {
        conversationId,
        draftId,
        clientEventId: crypto.randomUUID(),
        eventType,
        reasonCode,
        attempts: 0,
        inFlight: false,
        retryTimer: null,
      };
      pendingPilotEvents.set(key, pending);
      if (eventType === "DISMISSED") {
        if (submittedDismissalDraftIds.value.size >= MAX_PENDING_PILOT_EVENTS) {
          const oldestDraftId = submittedDismissalDraftIds.value
            .values()
            .next().value;
          if (typeof oldestDraftId === "string") {
            submittedDismissalDraftIds.value.delete(oldestDraftId);
          }
        }
        submittedDismissalDraftIds.value.add(draftId);
      }
    }
    if (pending.inFlight) {
      return false;
    }
    const submit = async () => {
      const current = pendingPilotEvents.get(key);
      if (!current || current.inFlight || disposed) {
        return;
      }
      current.inFlight = true;
      current.retryTimer = null;
      current.attempts += 1;
      try {
        await client.recordDraftPilotEvent(
          current.conversationId,
          current.draftId,
          current.clientEventId,
          current.eventType,
          current.reasonCode,
        );
        pendingPilotEvents.delete(key);
      } catch (error) {
        current.inFlight = false;
        if (current.attempts < 2 && !disposed) {
          current.retryTimer = window.setTimeout(() => {
            void submit();
          }, PILOT_EVENT_RETRY_DELAY_MS);
        } else {
          console.error("Failed to record Draft pilot event:", error);
        }
      }
    };
    void submit();
    return true;
  }

  function applyDraftAttempt(attempt: DraftAttempt) {
    draftAttempt.value = attempt;
    draft.value = attempt.draft;
  }

  async function pollDraftAttempt(
    conversationId: string,
    attemptId: string,
    controller: AbortController,
    sequence: number,
    raiseOnTerminal: boolean,
  ) {
    const deadline = Date.now() + DRAFT_POLL_TIMEOUT_MS;
    while (!controller.signal.aborted && Date.now() < deadline) {
      const attempt = await client.getDraftAttempt(
        conversationId,
        attemptId,
        controller.signal,
      );
      if (
        sequence !== draftSequence ||
        selectedConversationId.value !== conversationId
      ) {
        return null;
      }
      applyDraftAttempt(attempt);
      if (attempt.state === "READY" && attempt.draft) {
        return attempt.draft;
      }
      if (["FAILED", "UNKNOWN", "STALE"].includes(attempt.state)) {
        if (raiseOnTerminal) {
          throw new OperatorApiError(
            attempt.errorCode || `DRAFT_${attempt.state}`,
            attempt.errorCode || `DRAFT_${attempt.state}`,
            409,
          );
        }
        return null;
      }
      await waitForDraftPoll(DRAFT_POLL_INTERVAL_MS, controller.signal);
    }
    if (!controller.signal.aborted && raiseOnTerminal) {
      throw new OperatorApiError(
        "Draft polling reached its bounded deadline",
        "DRAFT_POLL_TIMEOUT",
        504,
        undefined,
        false,
      );
    }
    return null;
  }

  async function restoreLatestDraftAttempt(
    conversationId: string,
    detailRequestSequence: number,
  ) {
    if (!hasCapability("draft.generate") || !detailController) {
      return;
    }
    let attempt: DraftAttempt;
    try {
      attempt = await client.getLatestDraftAttempt(
        conversationId,
        detailController.signal,
      );
    } catch (error) {
      if (
        error instanceof OperatorApiError &&
        error.code === "DRAFT_ATTEMPT_NOT_FOUND"
      ) {
        return;
      }
      throw error;
    }
    if (
      detailRequestSequence !== detailSequence ||
      selectedConversationId.value !== conversationId
    ) {
      return;
    }
    applyDraftAttempt(attempt);
    if (["PENDING", "CLAIMED", "IN_FLIGHT"].includes(attempt.state)) {
      draftController?.abort();
      const controller = new AbortController();
      draftController = controller;
      const sequence = ++draftSequence;
      busyAction.value = "draft";
      void pollDraftAttempt(
        conversationId,
        attempt.attemptId,
        controller,
        sequence,
        false,
      )
        .catch((error) => {
          if (!isAborted(error)) {
            console.error("Failed to restore Draft attempt:", error);
          }
        })
        .finally(() => {
          if (sequence === draftSequence && busyAction.value === "draft") {
            busyAction.value = null;
          }
        });
    }
  }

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
    draftController?.abort();
    draftSequence += 1;
    detailController = new AbortController();
    selectedConversationId.value = conversationId;
    selectedConversation.value = null;
    messages.value = [];
    draft.value = null;
    draftAttempt.value = null;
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
      await restoreLatestDraftAttempt(conversationId, sequence);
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

  async function createDraft(
    requestedPreference: GenerationPreference = generationPreference.value,
  ) {
    const conversation = selectedConversation.value;
    if (
      !conversation ||
      !hasCapability("draft.generate") ||
      !conversation.draftGenerateAvailable
    ) {
      return;
    }
    const regeneratedFromDraftId = draft.value?.draftId ?? null;
    draftController?.abort();
    const controller = new AbortController();
    draftController = controller;
    const sequence = ++draftSequence;
    busyAction.value = "draft";
    draft.value = null;
    draftAttempt.value = null;
    try {
      if (
        pendingDraftCreateRequest &&
        !isPendingDraftCreateRequest(pendingDraftCreateRequest, Date.now())
      ) {
        pendingDraftCreateRequest = null;
        removeStoredPendingDraftCreateRequest();
      }
      if (
        pendingDraftCreateRequest &&
        pendingDraftCreateRequest.conversationId !== conversation.id
      ) {
        throw new OperatorApiError(
          "Resolve the uncertain Draft request before generating for another conversation",
          "DRAFT_CREATE_PENDING_OTHER_CONVERSATION",
          409,
          pendingDraftCreateRequest.originalAuthorizationVersion,
          false,
        );
      }
      if (!pendingDraftCreateRequest) {
        pendingDraftCreateRequest = {
          schemaVersion: 2,
          conversationId: conversation.id,
          clientRequestId: crypto.randomUUID(),
          originalAuthorizationVersion: conversation.authorizationVersion,
          generationPreference: requestedPreference,
          regeneratedFromDraftId,
          state: "uncertain",
          createdAt: Date.now(),
        };
        storePendingDraftCreateRequest(pendingDraftCreateRequest);
      }
      const request = pendingDraftCreateRequest;
      const accepted = await client.createDraft(
        conversation.id,
        request.originalAuthorizationVersion,
        request.clientRequestId,
        request.generationPreference,
        controller.signal,
      );
      if (request.regeneratedFromDraftId) {
        reportDraftPilotEvent("REGENERATED", undefined, {
          conversationId: request.conversationId,
          draftId: request.regeneratedFromDraftId,
        });
      }
      pendingDraftCreateRequest = null;
      removeStoredPendingDraftCreateRequest();
      if (
        sequence !== draftSequence ||
        selectedConversationId.value !== conversation.id
      ) {
        return null;
      }
      draftAttempt.value = {
        attemptId: accepted.attemptId,
        state: accepted.state,
        stage: "RETRIEVAL",
        authorizationVersion: accepted.authorizationVersion,
        requestedGenerationPreference:
          accepted.requestedGenerationPreference ??
          request.generationPreference,
        selectedGenerationProfile: null,
        profileVersion: null,
        routingReasonCodes: [],
        thinkingMode: null,
        reasoningEffort: null,
        maximumOutputTokens: null,
        contextBudgetTokens: null,
        expectedProfileDigest: null,
        effectiveRequestProfileDigest: null,
        actualModelName: null,
        actualThinkingMode: null,
        actualStructuredOutputMode: null,
        actualMaximumOutputTokens: null,
        errorCode: null,
        draft: null,
      };
      return await pollDraftAttempt(
        conversation.id,
        accepted.attemptId,
        controller,
        sequence,
        true,
      );
    } catch (error) {
      if (isDefinitiveDraftCreateFailure(error)) {
        pendingDraftCreateRequest = null;
        removeStoredPendingDraftCreateRequest();
      }
      throw error;
    } finally {
      if (sequence === draftSequence) {
        busyAction.value = null;
      }
    }
  }

  async function sendMessage(content: string, draftId?: string) {
    const conversation = selectedConversation.value;
    if (!conversation || !hasCapability("message.send") || busyAction.value) {
      return;
    }
    if (
      draftId &&
      (!draft.value || draft.value.draftId !== draftId || draftIsStale.value)
    ) {
      throw new OperatorApiError(
        "The inserted Draft is stale",
        "SOURCE_DRAFT_STALE_LOCAL",
        409,
        conversation.authorizationVersion,
        true,
      );
    }
    const originalAuthorizationVersion = conversation.authorizationVersion;
    let reusedPending = false;
    busyAction.value = "send";
    try {
      const contentDigest = await sha256ContentDigest(content);
      reusedPending = Boolean(
        pendingSendRequest &&
          pendingSendRequest.conversationId === conversation.id &&
          pendingSendRequest.contentDigest === contentDigest &&
          (pendingSendRequest.sourceDraftId ?? undefined) === draftId,
      );
      if (!reusedPending) {
        pendingSendRequest = {
          schemaVersion: 1,
          conversationId: conversation.id,
          clientRequestId: crypto.randomUUID(),
          originalAuthorizationVersion,
          contentDigest,
          sourceDraftId: draftId ?? null,
          state: "uncertain",
          createdAt: Date.now(),
        };
        storePendingSendRequest(pendingSendRequest);
      }
      const request = pendingSendRequest;
      if (!request) {
        throw new Error("Pending send identity is unavailable");
      }
      const result = await client.sendMessage(
        conversation.id,
        content,
        request.originalAuthorizationVersion,
        request.clientRequestId,
        request.sourceDraftId ?? undefined,
      );
      pendingSendRequest = null;
      removeStoredPendingSendRequest();
      draft.value = null;
      draftAttempt.value = null;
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
      if (isDefinitiveSendFailure(error)) {
        pendingSendRequest = null;
        removeStoredPendingSendRequest();
      }
      if (
        reusedPending &&
        error instanceof OperatorApiError &&
        error.code === "AUTHORIZATION_VERSION_CONFLICT"
      ) {
        throw new OperatorApiError(
          error.message,
          "UNCERTAIN_SEND_AUTHORIZATION_CONFLICT",
          error.status,
          error.currentAuthorizationVersion,
          true,
        );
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
    disposed = false;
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
    disposed = true;
    unsubscribe?.();
    unsubscribe = null;
    listSequence += 1;
    detailSequence += 1;
    listController?.abort();
    detailController?.abort();
    messageController?.abort();
    draftController?.abort();
    draftSequence += 1;
    if (eventRefreshTimer !== null) {
      window.clearTimeout(eventRefreshTimer);
      eventRefreshTimer = null;
    }
    pendingEventConversations.clear();
    for (const pending of pendingPilotEvents.values()) {
      if (pending.retryTimer !== null) {
        window.clearTimeout(pending.retryTimer);
      }
    }
    pendingPilotEvents.clear();
    submittedDismissalDraftIds.value.clear();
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
    draftAttempt,
    generationPreference,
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
    canEditComposer,
    canGenerateDraft,
    canInsertDraft,
    canRetry,
    draftIsStale,
    draftGenerateUnavailableReason,
    draftDismissalSubmitted,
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
    recordDraftViewed: () => reportDraftPilotEvent("VIEWED"),
    recordDraftInserted: () => reportDraftPilotEvent("INSERTED"),
    dismissDraft: (reasonCode: DraftDismissalReason) =>
      reportDraftPilotEvent("DISMISSED", reasonCode),
    sendMessage,
    retryMessage,
    setDemoConnection,
  };
}
