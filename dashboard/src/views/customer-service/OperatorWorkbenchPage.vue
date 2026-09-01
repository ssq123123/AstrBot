<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from "vue";
import { useDisplay } from "vuetify";
import {
  OperatorApiError,
  type DraftDismissalReason,
} from "@/api/customer-service/contracts";
import { useModuleI18n } from "@/i18n/composables";
import { useCustomizerStore } from "@/stores/customizer";
import AiDraftPanel from "./components/AiDraftPanel.vue";
import AutoReplyStatus from "./components/AutoReplyStatus.vue";
import ConversationQueue from "./components/ConversationQueue.vue";
import CustomerContextPanel from "./components/CustomerContextPanel.vue";
import MessageTimeline from "./components/MessageTimeline.vue";
import OperatorComposer from "./components/OperatorComposer.vue";
import { useOperatorWorkbench } from "./composables/useOperatorWorkbench";

const { tm } = useModuleI18n("features/customer-service");
const customizer = useCustomizerStore();
const { smAndDown, mdAndDown } = useDisplay();
const workbench = useOperatorWorkbench();
const {
  operator,
  conversations,
  conversationHasMore,
  selectedConversation,
  selectedConversationId,
  messages,
  messagesHaveMore,
  messagesLoading,
  draft,
  draftAttempt,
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
  canEditComposer,
  canGenerateDraft,
  canInsertDraft,
  canRetry,
  draftIsStale,
  draftGenerateUnavailableReason,
  draftDismissalSubmitted,
  hasCapability,
} = workbench;

const composer = ref("");
const insertedDraftId = ref<string | undefined>();
const insertedDraftIsStale = computed(
  () => Boolean(insertedDraftId.value) && draftIsStale.value,
);
const mobileView = ref<"queue" | "conversation">("queue");
const contextDialog = ref(false);
const dirtyDialog = ref(false);
const releaseDialog = ref(false);
const pendingConversationId = ref<string | null>(null);
const feedback = ref<{
  text: string;
  color: "success" | "error" | "info";
} | null>(null);
let searchTimer: number | null = null;

const modePresentation = computed(() => {
  const mode = selectedConversation.value?.mode;
  if (mode === "HUMAN") {
    return {
      label: tm("modes.human"),
      color: "success",
      icon: "mdi-headset",
    };
  }
  if (mode === "PENDING_REVIEW") {
    return {
      label: tm("modes.pendingReview"),
      color: "warning",
      icon: "mdi-account-clock-outline",
    };
  }
  return {
    label: tm("modes.bot"),
    color: "info",
    icon: "mdi-robot-outline",
  };
});

const composerDisabledReason = computed(() => {
  const conversation = selectedConversation.value;
  if (!conversation) {
    return tm("composer.noConversation");
  }
  if (!hasCapability("message.send")) {
    return tm("capabilities.sendDisabled");
  }
  if (
    conversation.mode === "HUMAN" &&
    conversation.assignedOperatorId &&
    !isMine.value
  ) {
    return tm("composer.assignedToOther", {
      name: conversation.assignedOperatorName || tm("common.unknownOperator"),
    });
  }
  return tm("composer.takeoverRequired");
});

function showFeedback(
  text: string,
  color: "success" | "error" | "info" = "success",
) {
  feedback.value = { text, color };
}

async function handleActionError(error: unknown) {
  if (error instanceof OperatorApiError) {
    if (error.code === "GENERATION_RESPONSE_UNCERTAIN") {
      showFeedback(tm("draft.unknown"), "error");
      return;
    }
    if (
      error.code === "SOURCE_DRAFT_STALE" ||
      error.code === "SOURCE_DRAFT_STALE_LOCAL"
    ) {
      await workbench.refreshSelectedConversation(true);
      showFeedback(tm("draft.staleComposer"), "error");
      return;
    }
    if (
      error.code === "DRAFT_CONTEXT_STALE" ||
      error.code === "DRAFT_DEADLINE_EXCEEDED"
    ) {
      showFeedback(tm("draft.stale"), "error");
      return;
    }
    if (
      error.code.startsWith("RETRIEVAL_") ||
      error.code.startsWith("KNOWLEDGE_")
    ) {
      showFeedback(tm("draft.retrievalFailed"), "error");
      return;
    }
    if (error.code.startsWith("GENERATION_")) {
      showFeedback(tm("draft.generationFailed"), "error");
      return;
    }
    if (error.code === "UNCERTAIN_SEND_AUTHORIZATION_CONFLICT") {
      await workbench.refreshSelectedConversation(true);
      showFeedback(tm("errors.uncertainAuthorizationConflict"), "error");
      return;
    }
    if (error.code === "AUTHORIZATION_VERSION_CONFLICT") {
      await workbench.refreshSelectedConversation(true);
      showFeedback(
        tm("errors.authorizationConflict", {
          version: error.currentAuthorizationVersion || "-",
        }),
        "error",
      );
      return;
    }
    showFeedback(error.message, "error");
    return;
  }
  showFeedback(
    error instanceof Error ? error.message : tm("errors.unknown"),
    "error",
  );
}

async function runAction(
  request: () => Promise<unknown>,
  successMessage: string,
) {
  try {
    await request();
    showFeedback(successMessage);
    return true;
  } catch (error) {
    await handleActionError(error);
    return false;
  }
}

async function reloadQueue() {
  try {
    await workbench.refreshConversations();
  } catch (error) {
    await handleActionError(error);
  }
}

async function loadMoreQueue() {
  try {
    await workbench.loadMoreConversations();
  } catch (error) {
    await handleActionError(error);
  }
}

async function loadOlderMessages() {
  try {
    await workbench.loadOlderMessages();
  } catch (error) {
    await handleActionError(error);
  }
}

function requestConversationSelection(conversationId: string) {
  if (conversationId === selectedConversationId.value) {
    if (smAndDown.value) {
      mobileView.value = "conversation";
    }
    return;
  }
  if (composer.value.trim()) {
    pendingConversationId.value = conversationId;
    dirtyDialog.value = true;
    return;
  }
  selectConversation(conversationId);
}

async function selectConversation(conversationId: string) {
  try {
    await workbench.selectConversation(conversationId);
    composer.value = "";
    insertedDraftId.value = undefined;
    if (smAndDown.value) {
      mobileView.value = "conversation";
    }
  } catch (error) {
    await handleActionError(error);
  }
}

async function confirmDirtySwitch() {
  const conversationId = pendingConversationId.value;
  dirtyDialog.value = false;
  pendingConversationId.value = null;
  if (conversationId) {
    composer.value = "";
    insertedDraftId.value = undefined;
    await selectConversation(conversationId);
  }
}

async function takeoverConversation() {
  await runAction(workbench.takeover, tm("feedback.takeoverSuccess"));
}

async function releaseConversation() {
  releaseDialog.value = false;
  const succeeded = await runAction(
    workbench.release,
    tm("feedback.releaseSuccess"),
  );
  if (succeeded) {
    composer.value = "";
    insertedDraftId.value = undefined;
  }
}

async function generateDraft() {
  await runAction(workbench.createDraft, tm("feedback.draftReady"));
}

function insertDraft() {
  const currentDraft = draft.value;
  if (!currentDraft) {
    return;
  }
  composer.value = currentDraft.content;
  insertedDraftId.value = currentDraft.draftId;
  workbench.recordDraftInserted();
  showFeedback(tm("feedback.draftInserted"), "info");
}

function dismissDraft(reason: DraftDismissalReason) {
  if (workbench.dismissDraft(reason)) {
    showFeedback(tm("feedback.draftDismissed"), "info");
  }
}

async function sendComposer() {
  const content = composer.value;
  if (!content.trim()) {
    return;
  }
  if (insertedDraftIsStale.value) {
    showFeedback(tm("draft.staleComposer"), "error");
    return;
  }
  const succeeded = await runAction(
    () => workbench.sendMessage(content, insertedDraftId.value),
    tm("feedback.messageSent"),
  );
  if (succeeded) {
    composer.value = "";
    insertedDraftId.value = undefined;
  }
}

function convertDraftToManual() {
  insertedDraftId.value = undefined;
  showFeedback(tm("feedback.draftConvertedToManual"), "info");
}

async function adoptAndSend() {
  const currentDraft = draft.value;
  if (!currentDraft) {
    return;
  }
  composer.value = currentDraft.content;
  insertedDraftId.value = currentDraft.draftId;
  await sendComposer();
}

async function retryMessage(messageId: string) {
  await runAction(
    () => workbench.retryMessage(messageId),
    tm("feedback.retrySuccess"),
  );
}

function toggleDemoConnection() {
  workbench.setDemoConnection(connectionStatus.value !== "connected");
}

watch(filter, reloadQueue);

watch(search, () => {
  if (searchTimer !== null) {
    window.clearTimeout(searchTimer);
  }
  searchTimer = window.setTimeout(reloadQueue, 280);
});

onMounted(workbench.initialize);

onBeforeUnmount(() => {
  workbench.dispose();
  if (searchTimer !== null) {
    window.clearTimeout(searchTimer);
  }
});
</script>

<template>
  <div class="operator-workbench">
    <header class="workbench-topbar">
      <div class="workbench-brand">
        <div class="brand-mark">
          <v-icon icon="mdi-headset" size="21" />
        </div>
        <div>
          <div class="workbench-eyebrow">{{ tm("page.eyebrow") }}</div>
          <h1>{{ tm("page.title") }}</h1>
        </div>
      </div>

      <div class="workbench-statuses">
        <v-btn
          v-if="isDemo"
          size="small"
          variant="tonal"
          color="info"
          :prepend-icon="
            connectionStatus === 'connected'
              ? 'mdi-flask-outline'
              : 'mdi-lan-disconnect'
          "
          @click="toggleDemoConnection"
        >
          {{ tm("page.demoMode") }}
        </v-btn>
        <div
          class="connection-pill"
          :class="`connection-pill--${connectionStatus}`"
          role="status"
        >
          <span />
          {{ tm(`connection.${connectionStatus}`) }}
        </div>
        <div v-if="operator" class="operator-identity">
          <v-avatar size="30" color="primary" variant="tonal">
            {{ operator.name.slice(0, 1) }}
          </v-avatar>
          <div>
            <strong>{{ operator.name }}</strong>
            <span>{{ operator.role }}</span>
          </div>
        </div>
      </div>
    </header>

    <v-alert
      v-if="connectionStatus === 'disconnected'"
      type="warning"
      variant="tonal"
      density="compact"
      class="connection-alert"
    >
      {{ tm("connection.disconnectedDescription") }}
      <template #append>
        <v-btn
          v-if="isDemo"
          size="small"
          variant="text"
          @click="toggleDemoConnection"
        >
          {{ tm("connection.reconnect") }}
        </v-btn>
        <v-btn v-else size="small" variant="text" @click="reloadQueue">
          {{ tm("queue.refresh") }}
        </v-btn>
      </template>
    </v-alert>

    <div v-if="loading" class="workbench-loading">
      <v-progress-circular indeterminate color="primary" size="34" />
      <strong>{{ tm("page.loading") }}</strong>
      <span>{{ tm("page.loadingDescription") }}</span>
    </div>

    <div v-else-if="loadError" class="workbench-loading workbench-error">
      <div class="error-mark">
        <v-icon icon="mdi-cloud-alert-outline" size="28" />
      </div>
      <strong>{{ tm("page.loadError") }}</strong>
      <span>{{ loadError }}</span>
      <v-btn
        color="primary"
        variant="tonal"
        class="mt-2"
        @click="workbench.initialize"
      >
        {{ tm("page.retry") }}
      </v-btn>
    </div>

    <div v-else class="workbench-grid">
      <ConversationQueue
        v-show="!smAndDown || mobileView === 'queue'"
        :conversations="conversations"
        :selected-id="selectedConversationId"
        :filter="filter"
        :search="search"
        :loading="listLoading"
        :error="listError"
        :has-more="conversationHasMore"
        class="queue-column"
        @update:filter="filter = $event"
        @update:search="search = $event"
        @select="requestConversationSelection"
        @refresh="reloadQueue"
        @load-more="loadMoreQueue"
      />

      <main
        v-show="!smAndDown || mobileView === 'conversation'"
        class="conversation-stage"
      >
        <template v-if="selectedConversation">
          <header class="conversation-header">
            <div class="conversation-heading">
              <v-btn
                v-if="smAndDown"
                icon="mdi-arrow-left"
                variant="text"
                size="small"
                :aria-label="tm('page.backToQueue')"
                @click="mobileView = 'queue'"
              />
              <v-avatar size="38" color="primary" variant="tonal">
                {{ selectedConversation.customer.initials }}
              </v-avatar>
              <div class="conversation-heading-copy">
                <div class="d-flex align-center ga-2">
                  <h2>{{ selectedConversation.customer.name }}</h2>
                  <v-chip
                    size="x-small"
                    label
                    variant="tonal"
                    :color="modePresentation.color"
                    :prepend-icon="modePresentation.icon"
                  >
                    {{ modePresentation.label }}
                  </v-chip>
                </div>
                <span>
                  {{ selectedConversation.queueName }} ·
                  {{ selectedConversation.customer.channelIdentity }}
                </span>
              </div>
            </div>

            <div class="conversation-actions">
              <v-btn
                v-if="mdAndDown"
                icon="mdi-card-account-details-outline"
                variant="text"
                size="small"
                :aria-label="tm('context.title')"
                @click="contextDialog = true"
              />
              <v-btn
                v-if="canTakeover"
                color="primary"
                variant="flat"
                size="small"
                prepend-icon="mdi-account-arrow-left-outline"
                :loading="busyAction === 'takeover'"
                @click="takeoverConversation"
              >
                {{ tm("actions.takeover") }}
              </v-btn>
              <v-btn
                v-else-if="canRelease"
                color="secondary"
                variant="tonal"
                size="small"
                prepend-icon="mdi-robot-outline"
                :loading="busyAction === 'release'"
                @click="releaseDialog = true"
              >
                {{ tm("actions.release") }}
              </v-btn>
              <v-chip
                v-else-if="selectedConversation.assignedOperatorName && !isMine"
                size="small"
                color="warning"
                variant="tonal"
                prepend-icon="mdi-account-lock-outline"
              >
                {{ selectedConversation.assignedOperatorName }}
              </v-chip>
            </div>
          </header>

          <AutoReplyStatus
            v-if="selectedConversation.autoReplyStatus"
            :status="selectedConversation.autoReplyStatus"
          />

          <MessageTimeline
            :conversation-id="selectedConversation.id"
            :messages="messages"
            :loading="detailLoading"
            :loading-older="messagesLoading"
            :has-more="messagesHaveMore"
            :can-retry="canRetry"
            :is-dark="customizer.isDark"
            @retry="retryMessage"
            @load-older="loadOlderMessages"
          />

          <AiDraftPanel
            :draft="draft"
            :attempt="draftAttempt"
            :loading="busyAction === 'draft'"
            :stale="draftIsStale"
            :can-generate="canGenerateDraft"
            :can-insert="canInsertDraft"
            :can-send="canSend"
            :enabled="selectedConversation.draftGenerateAvailable"
            :unavailable-reason="draftGenerateUnavailableReason"
            :dismissed="draftDismissalSubmitted"
            @generate="generateDraft"
            @insert="insertDraft"
            @send="adoptAndSend"
            @viewed="workbench.recordDraftViewed"
            @dismiss="dismissDraft"
          />

          <div v-if="insertedDraftIsStale" class="stale-source-banner">
            <v-icon icon="mdi-alert-outline" size="17" />
            <span>{{ tm("draft.staleComposer") }}</span>
            <v-btn
              size="small"
              variant="tonal"
              color="warning"
              @click="convertDraftToManual"
            >
              {{ tm("draft.convertToManual") }}
            </v-btn>
          </div>

          <OperatorComposer
            v-model="composer"
            :disabled="!canEditComposer"
            :send-enabled="canSend"
            :disabled-reason="composerDisabledReason"
            :sending="busyAction === 'send'"
            @send="sendComposer"
          />
        </template>

        <div v-else class="no-conversation-selected">
          <div class="no-selection-mark">
            <v-icon icon="mdi-message-arrow-right-outline" size="30" />
          </div>
          <strong>{{ tm("page.noSelectionTitle") }}</strong>
          <span>{{ tm("page.noSelectionDescription") }}</span>
          <v-btn
            v-if="smAndDown"
            class="mt-3"
            variant="tonal"
            @click="mobileView = 'queue'"
          >
            {{ tm("page.backToQueue") }}
          </v-btn>
        </div>
      </main>

      <CustomerContextPanel
        v-if="selectedConversation && !mdAndDown"
        :conversation="selectedConversation"
        class="context-column"
      />
    </div>

    <v-dialog v-model="contextDialog" width="420" scrollable>
      <CustomerContextPanel
        v-if="selectedConversation"
        :conversation="selectedConversation"
        class="context-dialog-panel"
      />
    </v-dialog>

    <v-dialog v-model="dirtyDialog" max-width="440">
      <v-card>
        <v-card-title class="text-h3 pa-4 pb-0 pl-6">
          {{ tm("dialogs.dirty.title") }}
        </v-card-title>
        <v-card-text class="pt-4">
          {{ tm("dialogs.dirty.description") }}
        </v-card-text>
        <v-card-actions class="px-4 pb-4">
          <v-spacer />
          <v-btn variant="text" @click="dirtyDialog = false">
            {{ tm("dialogs.dirty.keepEditing") }}
          </v-btn>
          <v-btn color="error" variant="tonal" @click="confirmDirtySwitch">
            {{ tm("dialogs.dirty.discard") }}
          </v-btn>
        </v-card-actions>
      </v-card>
    </v-dialog>

    <v-dialog v-model="releaseDialog" max-width="440">
      <v-card>
        <v-card-title class="text-h3 pa-4 pb-0 pl-6">
          {{ tm("dialogs.release.title") }}
        </v-card-title>
        <v-card-text class="pt-4">
          {{ tm("dialogs.release.description") }}
        </v-card-text>
        <v-card-actions class="px-4 pb-4">
          <v-spacer />
          <v-btn variant="text" @click="releaseDialog = false">
            {{ tm("dialogs.release.cancel") }}
          </v-btn>
          <v-btn color="primary" variant="tonal" @click="releaseConversation">
            {{ tm("dialogs.release.confirm") }}
          </v-btn>
        </v-card-actions>
      </v-card>
    </v-dialog>

    <v-snackbar
      :model-value="Boolean(feedback)"
      :color="feedback?.color"
      location="top"
      :timeout="3600"
      @update:model-value="!$event && (feedback = null)"
    >
      {{ feedback?.text }}
    </v-snackbar>
  </div>
</template>

<style scoped>
.operator-workbench {
  --workbench-shadow: 0 18px 42px rgba(18, 45, 58, 0.07);
  display: flex;
  width: 100%;
  height: calc(100dvh - 92px);
  min-height: 650px;
  flex-direction: column;
  gap: 11px;
}

.workbench-topbar {
  display: flex;
  min-height: 54px;
  align-items: center;
  justify-content: space-between;
  gap: 16px;
  padding: 0 3px;
}

.workbench-brand,
.workbench-statuses,
.operator-identity,
.conversation-heading,
.conversation-actions {
  display: flex;
  align-items: center;
}

.workbench-brand {
  min-width: 0;
  gap: 10px;
}

.brand-mark {
  display: grid;
  width: 40px;
  height: 40px;
  flex: 0 0 auto;
  place-items: center;
  border: 1px solid rgba(var(--v-theme-primary), 0.2);
  border-radius: 13px;
  color: rgb(var(--v-theme-primary));
  background: linear-gradient(
      145deg,
      rgba(var(--v-theme-primary), 0.16),
      rgba(var(--v-theme-info), 0.06)
    ),
    rgb(var(--v-theme-surface));
}

.workbench-eyebrow {
  color: rgba(var(--v-theme-on-surface), 0.5);
  font-size: 0.64rem;
  font-weight: 700;
  letter-spacing: 0.13em;
  text-transform: uppercase;
}

.workbench-brand h1 {
  margin: 1px 0 0;
  font-size: 1.26rem;
  font-weight: 740;
  letter-spacing: -0.035em;
}

.workbench-statuses {
  gap: 10px;
}

.connection-pill {
  display: inline-flex;
  min-height: 30px;
  align-items: center;
  gap: 6px;
  padding: 0 10px;
  border: 1px solid rgba(var(--v-border-color), 0.52);
  border-radius: 999px;
  color: rgba(var(--v-theme-on-surface), 0.68);
  background: rgba(var(--v-theme-surface), 0.8);
  font-size: 0.68rem;
  font-weight: 600;
}

.connection-pill span {
  width: 7px;
  height: 7px;
  border-radius: 50%;
  background: rgb(var(--v-theme-warning));
}

.connection-pill--connected span {
  background: rgb(var(--v-theme-success));
  box-shadow: 0 0 0 3px rgba(var(--v-theme-success), 0.12);
}

.connection-pill--disconnected span {
  background: rgb(var(--v-theme-error));
}

.operator-identity {
  gap: 7px;
  padding-left: 10px;
  border-left: 1px solid rgba(var(--v-border-color), 0.55);
}

.operator-identity > div {
  display: grid;
}

.operator-identity strong {
  font-size: 0.76rem;
}

.operator-identity span {
  color: rgba(var(--v-theme-on-surface), 0.5);
  font-size: 0.63rem;
}

.connection-alert {
  flex: 0 0 auto;
}

.workbench-loading {
  display: flex;
  min-height: 480px;
  flex: 1;
  align-items: center;
  justify-content: center;
  flex-direction: column;
  gap: 8px;
  border: 1px solid rgba(var(--v-border-color), 0.5);
  border-radius: 18px;
  background: rgb(var(--v-theme-surface));
}

.workbench-loading strong {
  margin-top: 8px;
}

.workbench-loading span {
  max-width: 360px;
  color: rgba(var(--v-theme-on-surface), 0.56);
  font-size: 0.8rem;
  text-align: center;
}

.error-mark {
  display: grid;
  width: 54px;
  height: 54px;
  place-items: center;
  border-radius: 16px;
  color: rgb(var(--v-theme-error));
  background: rgba(var(--v-theme-error), 0.1);
}

.workbench-grid {
  display: grid;
  min-height: 0;
  flex: 1;
  grid-template-columns: minmax(274px, 316px) minmax(460px, 1fr) minmax(
      270px,
      310px
    );
  gap: 11px;
}

.queue-column,
.conversation-stage,
.context-column {
  box-shadow: var(--workbench-shadow);
}

.conversation-stage {
  display: flex;
  min-width: 0;
  min-height: 0;
  flex-direction: column;
  overflow: hidden;
  border: 1px solid rgba(var(--v-border-color), var(--v-border-opacity));
  border-radius: 18px;
  background: rgb(var(--v-theme-surface));
}

.stale-source-banner {
  display: flex;
  min-width: 0;
  align-items: center;
  flex-wrap: wrap;
  gap: 7px;
  padding: 8px 12px;
  overflow-wrap: anywhere;
  color: rgb(var(--v-theme-warning));
  background: rgba(var(--v-theme-warning), 0.09);
}

.stale-source-banner span {
  min-width: 0;
  flex: 1 1 220px;
  color: rgba(var(--v-theme-on-surface), 0.72);
  font-size: 0.72rem;
}

.stale-source-banner .v-btn {
  max-width: 100%;
}

.conversation-header {
  display: flex;
  min-height: 66px;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 10px 14px;
  border-bottom: 1px solid rgba(var(--v-border-color), 0.48);
}

.conversation-heading {
  min-width: 0;
  gap: 10px;
}

.conversation-heading-copy {
  display: grid;
  min-width: 0;
  gap: 3px;
}

.conversation-heading-copy h2 {
  margin: 0;
  overflow: hidden;
  font-size: 0.98rem;
  letter-spacing: -0.02em;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.conversation-heading-copy > span {
  overflow: hidden;
  color: rgba(var(--v-theme-on-surface), 0.5);
  font-size: 0.68rem;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.conversation-actions {
  flex: 0 0 auto;
  gap: 6px;
}

.no-conversation-selected {
  display: flex;
  height: 100%;
  align-items: center;
  justify-content: center;
  flex-direction: column;
  color: rgba(var(--v-theme-on-surface), 0.52);
  text-align: center;
}

.no-selection-mark {
  display: grid;
  width: 60px;
  height: 60px;
  margin-bottom: 13px;
  place-items: center;
  border-radius: 18px;
  color: rgb(var(--v-theme-primary));
  background: rgba(var(--v-theme-primary), 0.09);
}

.no-conversation-selected strong {
  color: rgb(var(--v-theme-on-surface));
}

.no-conversation-selected span {
  max-width: 300px;
  margin-top: 4px;
  font-size: 0.78rem;
}

.context-dialog-panel {
  height: min(780px, calc(100dvh - 48px));
}

@media (max-width: 1279px) {
  .workbench-grid {
    grid-template-columns: minmax(270px, 310px) minmax(460px, 1fr);
  }
}

@media (max-width: 959px) {
  .operator-workbench {
    height: calc(100dvh - 84px);
    min-height: 580px;
  }

  .workbench-grid {
    grid-template-columns: minmax(0, 1fr);
  }

  .queue-column,
  .conversation-stage {
    grid-column: 1;
    grid-row: 1;
  }

  .operator-identity,
  .connection-pill {
    display: none;
  }
}

@media (max-width: 600px) {
  .operator-workbench {
    gap: 7px;
    min-height: 540px;
  }

  .workbench-topbar {
    min-height: 46px;
  }

  .brand-mark {
    width: 36px;
    height: 36px;
  }

  .workbench-brand h1 {
    font-size: 1.05rem;
  }

  .workbench-eyebrow {
    display: none;
  }

  .workbench-statuses .v-btn {
    min-width: 40px;
    padding-inline: 8px;
    font-size: 0;
  }

  .workbench-statuses .v-btn :deep(.v-icon) {
    margin: 0;
    font-size: 18px;
  }

  .conversation-header {
    padding-inline: 8px;
  }

  .conversation-heading-copy > span {
    max-width: 170px;
  }
}
</style>
