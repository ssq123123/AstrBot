<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from "vue";
import type {
  ConversationSummary,
  ConversationFilter,
  ConversationMode,
} from "@/api/customer-service/contracts";
import { useI18n, useModuleI18n } from "@/i18n/composables";

const props = defineProps<{
  conversations: ConversationSummary[];
  selectedId: string | null;
  filter: ConversationFilter;
  search: string;
  loading: boolean;
  error: string | null;
  hasMore: boolean;
}>();

const emit = defineEmits<{
  "update:filter": [value: ConversationFilter];
  "update:search": [value: string];
  select: [conversationId: string];
  refresh: [];
  loadMore: [];
}>();

const { locale } = useI18n();
const { tm } = useModuleI18n("features/customer-service");
const now = ref(Date.now());
let minuteTimer: number | null = null;

const filters = computed<
  Array<{ value: ConversationFilter; label: string; icon: string }>
>(() => [
  { value: "all", label: tm("queue.filters.all"), icon: "mdi-inbox-outline" },
  {
    value: "pending",
    label: tm("queue.filters.pending"),
    icon: "mdi-account-clock-outline",
  },
  {
    value: "unread",
    label: tm("queue.filters.unread"),
    icon: "mdi-message-badge-outline",
  },
  {
    value: "mine",
    label: tm("queue.filters.mine"),
    icon: "mdi-account-check-outline",
  },
  {
    value: "overdue",
    label: tm("queue.filters.overdue"),
    icon: "mdi-timer-alert-outline",
  },
]);

const modePresentation = computed<
  Record<ConversationMode, { label: string; color: string }>
>(() => ({
  BOT: { label: tm("modes.bot"), color: "info" },
  PENDING_REVIEW: {
    label: tm("modes.pendingReview"),
    color: "warning",
  },
  HUMAN: { label: tm("modes.human"), color: "success" },
}));

function waitedMinutes(conversation: ConversationSummary) {
  return Math.max(
    0,
    Math.floor(
      (now.value - new Date(conversation.waitStartedAt).getTime()) / 60_000,
    ),
  );
}

function isOverdue(conversation: ConversationSummary) {
  return waitedMinutes(conversation) > conversation.slaMinutes;
}

function formatWait(conversation: ConversationSummary) {
  const minutes = waitedMinutes(conversation);
  if (minutes < 60) {
    return tm("queue.waitMinutes", { count: minutes });
  }
  return tm("queue.waitHours", { count: Math.floor(minutes / 60) });
}

function formatUpdatedAt(value: string) {
  return new Intl.DateTimeFormat(locale.value, {
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).format(new Date(value));
}

onMounted(() => {
  minuteTimer = window.setInterval(() => (now.value = Date.now()), 60_000);
});

onBeforeUnmount(() => {
  if (minuteTimer !== null) {
    window.clearInterval(minuteTimer);
  }
});
</script>

<template>
  <aside class="conversation-queue" aria-label="Customer service queues">
    <header class="queue-header">
      <div>
        <div class="queue-eyebrow">{{ tm("queue.eyebrow") }}</div>
        <div class="d-flex align-center ga-2">
          <h2 class="queue-title">{{ tm("queue.title") }}</h2>
          <v-chip size="x-small" variant="tonal">{{
            conversations.length
          }}</v-chip>
        </div>
      </div>
      <v-btn
        icon="mdi-refresh"
        variant="text"
        size="small"
        :loading="loading"
        :aria-label="tm('queue.refresh')"
        @click="emit('refresh')"
      />
    </header>

    <div class="queue-controls">
      <v-text-field
        :model-value="search"
        :placeholder="tm('queue.searchPlaceholder')"
        prepend-inner-icon="mdi-magnify"
        clearable
        hide-details
        density="compact"
        variant="solo-filled"
        flat
        @update:model-value="emit('update:search', $event || '')"
      />

      <div
        class="queue-filter-grid"
        role="group"
        :aria-label="tm('queue.filtersLabel')"
      >
        <button
          v-for="item in filters"
          :key="item.value"
          type="button"
          class="queue-filter"
          :class="{ 'queue-filter--active': filter === item.value }"
          :aria-pressed="filter === item.value"
          @click="emit('update:filter', item.value)"
        >
          <v-icon :icon="item.icon" size="16" />
          <span>{{ item.label }}</span>
        </button>
      </div>
    </div>

    <v-alert
      v-if="error && conversations.length"
      type="error"
      variant="tonal"
      density="compact"
      class="ma-3 mb-1"
    >
      {{ error }}
    </v-alert>

    <div class="queue-list" aria-live="polite">
      <template v-if="loading && !conversations.length">
        <div v-for="index in 5" :key="index" class="queue-skeleton">
          <v-skeleton-loader type="avatar, list-item-two-line" />
        </div>
      </template>

      <div v-else-if="!conversations.length" class="queue-empty">
        <div class="queue-empty-icon">
          <v-icon icon="mdi-inbox-outline" size="28" />
        </div>
        <strong>{{ tm("queue.emptyTitle") }}</strong>
        <span>{{ tm("queue.emptyDescription") }}</span>
        <v-btn
          size="small"
          variant="tonal"
          class="mt-3"
          @click="emit('refresh')"
        >
          {{ tm("queue.refresh") }}
        </v-btn>
      </div>

      <button
        v-for="conversation in conversations"
        v-else
        :key="conversation.id"
        type="button"
        class="conversation-row"
        :class="{
          'conversation-row--active': conversation.id === selectedId,
          'conversation-row--unread': conversation.unreadCount > 0,
        }"
        :aria-current="conversation.id === selectedId ? 'true' : undefined"
        @click="emit('select', conversation.id)"
      >
        <div class="conversation-row-topline">
          <div class="customer-identity">
            <v-avatar size="36" color="primary" variant="tonal">
              <span>{{ conversation.customer.initials }}</span>
            </v-avatar>
            <div class="customer-name-wrap">
              <strong>{{ conversation.customer.name }}</strong>
              <span>{{ conversation.customer.channel }}</span>
            </div>
          </div>
          <time :datetime="conversation.updatedAt">
            {{ formatUpdatedAt(conversation.updatedAt) }}
          </time>
        </div>

        <div class="conversation-preview">
          <span>{{ conversation.lastMessage }}</span>
          <span v-if="conversation.unreadCount" class="unread-badge">
            {{
              conversation.unreadCount > 99 ? "99+" : conversation.unreadCount
            }}
          </span>
        </div>

        <div class="conversation-meta">
          <v-chip
            size="x-small"
            label
            variant="tonal"
            :color="modePresentation[conversation.mode].color"
          >
            {{ modePresentation[conversation.mode].label }}
          </v-chip>
          <span
            class="wait-time"
            :class="{ 'wait-time--overdue': isOverdue(conversation) }"
          >
            <v-icon
              :icon="
                isOverdue(conversation)
                  ? 'mdi-timer-alert-outline'
                  : 'mdi-timer-sand'
              "
              size="14"
            />
            {{ formatWait(conversation) }}
          </span>
          <span v-if="conversation.assignedOperatorName" class="operator-name">
            {{ conversation.assignedOperatorName }}
          </span>
        </div>
      </button>
      <div v-if="hasMore && conversations.length" class="queue-load-more">
        <v-btn
          size="small"
          variant="text"
          :loading="loading"
          @click="emit('loadMore')"
        >
          {{ tm("queue.loadMore") }}
        </v-btn>
      </div>
    </div>
  </aside>
</template>

<style scoped>
.conversation-queue {
  display: flex;
  min-width: 0;
  height: 100%;
  flex-direction: column;
  overflow: hidden;
  border: 1px solid rgba(var(--v-border-color), var(--v-border-opacity));
  border-radius: 18px;
  background: rgb(var(--v-theme-surface));
}

.queue-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 18px 18px 12px;
}

.queue-eyebrow {
  margin-bottom: 2px;
  color: rgb(var(--v-theme-primary));
  font-size: 0.68rem;
  font-weight: 700;
  letter-spacing: 0.12em;
  text-transform: uppercase;
}

.queue-title {
  margin: 0;
  font-size: 1.08rem;
  font-weight: 700;
  letter-spacing: -0.02em;
}

.queue-controls {
  display: grid;
  gap: 10px;
  padding: 0 14px 13px;
  border-bottom: 1px solid rgba(var(--v-border-color), 0.52);
}

.queue-filter-grid {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 6px;
}

.queue-filter {
  display: inline-flex;
  min-height: 36px;
  align-items: center;
  justify-content: center;
  gap: 5px;
  padding: 6px 8px;
  border: 1px solid rgba(var(--v-border-color), 0.58);
  border-radius: 10px;
  color: rgba(var(--v-theme-on-surface), 0.68);
  background: rgba(var(--v-theme-surface-variant), 0.26);
  cursor: pointer;
  font: inherit;
  font-size: 0.72rem;
  font-weight: 600;
  transition:
    border-color 180ms ease,
    background-color 180ms ease,
    color 180ms ease;
}

.queue-filter:hover,
.queue-filter:focus-visible {
  border-color: rgba(var(--v-theme-primary), 0.56);
  color: rgb(var(--v-theme-primary));
}

.queue-filter:focus-visible,
.conversation-row:focus-visible {
  outline: 3px solid rgba(var(--v-theme-primary), 0.24);
  outline-offset: -3px;
}

.queue-filter--active {
  border-color: rgba(var(--v-theme-primary), 0.5);
  color: rgb(var(--v-theme-primary));
  background: rgba(var(--v-theme-primary), 0.1);
}

.queue-list {
  min-height: 0;
  flex: 1;
  overflow-y: auto;
  overscroll-behavior: contain;
}

.queue-skeleton {
  padding: 6px 12px;
  border-bottom: 1px solid rgba(var(--v-border-color), 0.38);
}

.queue-load-more {
  display: flex;
  justify-content: center;
  padding: 9px;
}

.queue-empty {
  display: flex;
  height: 100%;
  min-height: 260px;
  align-items: center;
  justify-content: center;
  flex-direction: column;
  padding: 24px;
  color: rgba(var(--v-theme-on-surface), 0.62);
  text-align: center;
}

.queue-empty strong {
  margin-top: 12px;
  color: rgb(var(--v-theme-on-surface));
}

.queue-empty span {
  max-width: 210px;
  margin-top: 4px;
  font-size: 0.82rem;
}

.queue-empty-icon {
  display: grid;
  width: 54px;
  height: 54px;
  place-items: center;
  border-radius: 16px;
  color: rgb(var(--v-theme-primary));
  background: rgba(var(--v-theme-primary), 0.1);
}

.conversation-row {
  position: relative;
  display: grid;
  width: 100%;
  gap: 9px;
  padding: 14px 14px 13px;
  border: 0;
  border-bottom: 1px solid rgba(var(--v-border-color), 0.42);
  color: inherit;
  background: transparent;
  cursor: pointer;
  font: inherit;
  text-align: left;
  transition: background-color 180ms ease;
}

.conversation-row:hover {
  background: rgba(var(--v-theme-primary), 0.045);
}

.conversation-row--active {
  background: rgba(var(--v-theme-primary), 0.09);
}

.conversation-row--active::before {
  position: absolute;
  top: 12px;
  bottom: 12px;
  left: 0;
  width: 3px;
  border-radius: 0 3px 3px 0;
  background: rgb(var(--v-theme-primary));
  content: "";
}

.conversation-row-topline,
.customer-identity,
.conversation-meta,
.conversation-preview {
  display: flex;
  min-width: 0;
  align-items: center;
}

.conversation-row-topline {
  justify-content: space-between;
  gap: 8px;
}

.customer-identity {
  gap: 10px;
}

.customer-name-wrap {
  display: grid;
  min-width: 0;
}

.customer-name-wrap strong {
  overflow: hidden;
  font-size: 0.9rem;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.customer-name-wrap span,
.conversation-row time,
.operator-name {
  color: rgba(var(--v-theme-on-surface), 0.55);
  font-size: 0.68rem;
}

.conversation-preview {
  justify-content: space-between;
  gap: 10px;
  color: rgba(var(--v-theme-on-surface), 0.67);
  font-size: 0.78rem;
}

.conversation-preview > span:first-child {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.conversation-row--unread .conversation-preview > span:first-child {
  color: rgb(var(--v-theme-on-surface));
  font-weight: 600;
}

.unread-badge {
  display: grid;
  min-width: 20px;
  height: 20px;
  flex: 0 0 auto;
  place-items: center;
  padding: 0 5px;
  border-radius: 999px;
  color: rgb(var(--v-theme-on-primary));
  background: rgb(var(--v-theme-primary));
  font-size: 0.65rem;
  font-weight: 700;
}

.conversation-meta {
  gap: 7px;
}

.wait-time {
  display: inline-flex;
  align-items: center;
  gap: 3px;
  color: rgba(var(--v-theme-on-surface), 0.58);
  font-size: 0.68rem;
  font-variant-numeric: tabular-nums;
}

.wait-time--overdue {
  color: rgb(var(--v-theme-error));
  font-weight: 700;
}

.operator-name {
  margin-left: auto;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

@media (prefers-reduced-motion: reduce) {
  .queue-filter,
  .conversation-row {
    transition: none;
  }
}
</style>
