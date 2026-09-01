<script setup lang="ts">
import { computed, nextTick, ref, watch } from "vue";
import type { ConversationMessage } from "@/api/customer-service/contracts";
import { useI18n, useModuleI18n } from "@/i18n/composables";
import {
  CHAT_MARKDOWN_CUSTOM_TAGS,
  registerChatMarkdownComponents,
} from "@/components/chat/chatMarkdownComponents";
import MarkdownMessagePart from "@/components/chat/message_list_comps/MarkdownMessagePart.vue";

const props = defineProps<{
  conversationId: string;
  messages: ConversationMessage[];
  loading: boolean;
  loadingOlder: boolean;
  hasMore: boolean;
  canRetry: boolean;
  isDark: boolean;
}>();

const emit = defineEmits<{
  retry: [messageId: string];
  loadOlder: [];
}>();

registerChatMarkdownComponents();

const { locale } = useI18n();
const { tm } = useModuleI18n("features/customer-service");
const scrollContainer = ref<HTMLElement | null>(null);
const isNearBottom = ref(true);
const hasNewMessages = ref(false);
const customMarkdownTags = CHAT_MARKDOWN_CUSTOM_TAGS;
let restoringOlderMessages = false;
let heightBeforeOlderMessages = 0;

const messageSignature = computed(() =>
  props.messages.map((message) => `${message.id}:${message.status}`).join("|"),
);

function formatTime(value: string) {
  return new Intl.DateTimeFormat(locale.value, {
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).format(new Date(value));
}

function formatDate(value: string) {
  return new Intl.DateTimeFormat(locale.value, {
    month: "short",
    day: "numeric",
    weekday: "short",
  }).format(new Date(value));
}

function shouldShowDate(index: number) {
  if (index === 0) {
    return true;
  }
  const current = new Date(props.messages[index].createdAt).toDateString();
  const previous = new Date(props.messages[index - 1].createdAt).toDateString();
  return current !== previous;
}

function onScroll() {
  const element = scrollContainer.value;
  if (!element) {
    return;
  }
  isNearBottom.value =
    element.scrollHeight - element.scrollTop - element.clientHeight < 72;
  if (isNearBottom.value) {
    hasNewMessages.value = false;
  }
}

function requestOlderMessages() {
  heightBeforeOlderMessages = scrollContainer.value?.scrollHeight || 0;
  restoringOlderMessages = true;
  emit("loadOlder");
}

async function scrollToBottom(behavior: ScrollBehavior = "smooth") {
  await nextTick();
  scrollContainer.value?.scrollTo({
    top: scrollContainer.value.scrollHeight,
    behavior,
  });
  hasNewMessages.value = false;
}

watch(
  () => props.conversationId,
  () => scrollToBottom("auto"),
  { immediate: true },
);

watch(messageSignature, (_, previous) => {
  if (restoringOlderMessages) {
    nextTick(() => {
      const element = scrollContainer.value;
      if (element) {
        element.scrollTop += element.scrollHeight - heightBeforeOlderMessages;
      }
      restoringOlderMessages = false;
    });
    return;
  }
  if (!previous || isNearBottom.value) {
    scrollToBottom(previous ? "smooth" : "auto");
  } else {
    hasNewMessages.value = true;
  }
});
</script>

<template>
  <div class="timeline-shell">
    <div
      ref="scrollContainer"
      class="message-timeline"
      aria-live="polite"
      @scroll.passive="onScroll"
    >
      <template v-if="loading">
        <div v-for="index in 4" :key="index" class="message-skeleton">
          <v-skeleton-loader
            :class="{ 'ml-auto': index % 3 === 0 }"
            type="list-item-avatar-two-line"
            width="72%"
          />
        </div>
      </template>

      <div v-else-if="hasMore" class="older-message-action">
        <v-btn
          size="small"
          variant="text"
          prepend-icon="mdi-history"
          :loading="loadingOlder"
          @click="requestOlderMessages"
        >
          {{ tm("timeline.loadOlder") }}
        </v-btn>
      </div>

      <div v-if="!loading && !messages.length" class="timeline-empty">
        <v-icon icon="mdi-message-text-clock-outline" size="34" />
        <strong>{{ tm("timeline.emptyTitle") }}</strong>
        <span>{{ tm("timeline.emptyDescription") }}</span>
      </div>

      <template v-if="!loading && messages.length">
        <template v-for="(message, index) in messages" :key="message.id">
          <div v-if="shouldShowDate(index)" class="date-divider">
            <span>{{ formatDate(message.createdAt) }}</span>
          </div>

          <div v-if="message.author === 'system'" class="system-event">
            <v-icon icon="mdi-shield-check-outline" size="14" />
            <span>{{ message.content }}</span>
            <time :datetime="message.createdAt">{{
              formatTime(message.createdAt)
            }}</time>
          </div>

          <article
            v-else
            class="message-row"
            :class="`message-row--${message.author}`"
          >
            <v-avatar
              v-if="message.author !== 'operator'"
              size="30"
              :color="message.author === 'bot' ? 'info' : 'primary'"
              variant="tonal"
              class="message-avatar"
            >
              <v-icon
                v-if="message.author === 'bot'"
                icon="mdi-creation-outline"
                size="17"
              />
              <span v-else>{{ message.authorName.slice(0, 1) }}</span>
            </v-avatar>

            <div class="message-content-wrap">
              <div class="message-author-line">
                <strong>{{ message.authorName }}</strong>
                <time :datetime="message.createdAt">
                  {{ formatTime(message.createdAt) }}
                </time>
              </div>
              <div class="message-bubble">
                <MarkdownMessagePart
                  :content="message.content"
                  :refs="null"
                  :is-dark="isDark"
                  :custom-html-tags="customMarkdownTags"
                />
              </div>
              <div
                v-if="
                  message.status &&
                  (message.author === 'operator' || message.author === 'bot')
                "
                class="delivery-status"
                :class="`delivery-status--${message.status || 'none'}`"
                :role="message.status === 'unknown' ? 'alert' : 'status'"
              >
                <template v-if="message.status === 'queued'">
                  <v-icon icon="mdi-clock-outline" size="14" />
                  <span>{{ tm("timeline.status.queued") }}</span>
                </template>
                <template v-else-if="message.status === 'sending'">
                  <v-progress-circular indeterminate size="12" width="2" />
                  <span>{{ tm("timeline.status.sending") }}</span>
                </template>
                <template v-else-if="message.status === 'accepted'">
                  <v-icon
                    icon="mdi-shield-check-outline"
                    size="14"
                    color="info"
                  />
                  <span>{{ tm("timeline.status.accepted") }}</span>
                </template>
                <template v-else-if="message.status === 'sent'">
                  <v-icon icon="mdi-check" size="14" color="success" />
                  <span>{{ tm("timeline.status.sent") }}</span>
                </template>
                <template v-else-if="message.status === 'failed'">
                  <v-icon
                    icon="mdi-alert-circle-outline"
                    size="14"
                    color="error"
                  />
                  <span class="text-error">
                    {{ message.failureReason || tm("timeline.status.failed") }}
                  </span>
                  <v-btn
                    v-if="message.author === 'operator'"
                    size="x-small"
                    variant="text"
                    color="error"
                    class="retry-button"
                    :disabled="!canRetry"
                    :title="
                      !canRetry ? tm('capabilities.retryDisabled') : undefined
                    "
                    @click="emit('retry', message.id)"
                  >
                    {{ tm("timeline.retry") }}
                  </v-btn>
                  <span v-else>{{ tm("timeline.escalated") }}</span>
                </template>
                <template v-else-if="message.status === 'unknown'">
                  <v-icon
                    icon="mdi-alert-octagon-outline"
                    size="15"
                    color="error"
                  />
                  <strong>{{ tm("timeline.status.unknown") }}</strong>
                  <span v-if="message.author === 'bot'">
                    {{ tm("timeline.escalated") }}
                  </span>
                </template>
                <template v-else-if="message.status === 'cancelled'">
                  <v-icon icon="mdi-cancel" size="14" />
                  <span>{{ tm("timeline.status.cancelled") }}</span>
                </template>
              </div>
            </div>
          </article>
        </template>
      </template>
    </div>

    <v-btn
      v-if="hasNewMessages"
      class="new-message-button"
      color="primary"
      size="small"
      variant="elevated"
      prepend-icon="mdi-arrow-down"
      @click="scrollToBottom()"
    >
      {{ tm("timeline.newMessages") }}
    </v-btn>
  </div>
</template>

<style scoped>
.timeline-shell {
  position: relative;
  min-height: 0;
  flex: 1;
  overflow: hidden;
  background: radial-gradient(
      circle at 16% 10%,
      rgba(var(--v-theme-primary), 0.055),
      transparent 26%
    ),
    linear-gradient(
      180deg,
      rgba(var(--v-theme-surface-variant), 0.2),
      rgba(var(--v-theme-surface), 0.02)
    );
}

.message-timeline {
  height: 100%;
  overflow-y: auto;
  overscroll-behavior: contain;
  padding: 18px clamp(16px, 3vw, 34px) 28px;
  scroll-behavior: smooth;
}

.message-skeleton {
  margin-bottom: 14px;
}

.older-message-action {
  display: flex;
  justify-content: center;
  margin-bottom: 10px;
}

.timeline-empty {
  display: flex;
  height: 100%;
  min-height: 250px;
  align-items: center;
  justify-content: center;
  flex-direction: column;
  color: rgba(var(--v-theme-on-surface), 0.56);
  text-align: center;
}

.timeline-empty strong {
  margin-top: 12px;
  color: rgb(var(--v-theme-on-surface));
}

.timeline-empty span {
  max-width: 290px;
  margin-top: 4px;
  font-size: 0.82rem;
}

.date-divider {
  display: flex;
  align-items: center;
  gap: 12px;
  margin: 5px 0 18px;
  color: rgba(var(--v-theme-on-surface), 0.48);
  font-size: 0.68rem;
}

.date-divider::before,
.date-divider::after {
  height: 1px;
  flex: 1;
  background: rgba(var(--v-border-color), 0.48);
  content: "";
}

.system-event {
  display: flex;
  width: fit-content;
  max-width: 86%;
  align-items: center;
  gap: 6px;
  margin: 0 auto 18px;
  padding: 7px 11px;
  border: 1px solid rgba(var(--v-theme-warning), 0.22);
  border-radius: 999px;
  color: rgba(var(--v-theme-on-surface), 0.66);
  background: rgba(var(--v-theme-warning), 0.075);
  font-size: 0.68rem;
  text-align: center;
}

.system-event time {
  flex: 0 0 auto;
  color: rgba(var(--v-theme-on-surface), 0.45);
  font-variant-numeric: tabular-nums;
}

.message-row {
  display: flex;
  max-width: min(84%, 720px);
  align-items: flex-start;
  gap: 9px;
  margin-bottom: 18px;
}

.message-row--operator {
  margin-left: auto;
}

.message-avatar {
  margin-top: 19px;
  flex: 0 0 auto;
}

.message-content-wrap {
  min-width: 0;
}

.message-row--operator .message-content-wrap {
  display: grid;
  justify-items: end;
}

.message-author-line {
  display: flex;
  align-items: center;
  gap: 7px;
  margin: 0 4px 5px;
  color: rgba(var(--v-theme-on-surface), 0.54);
  font-size: 0.67rem;
}

.message-author-line strong {
  color: rgba(var(--v-theme-on-surface), 0.76);
  font-size: 0.72rem;
}

.message-author-line time {
  font-variant-numeric: tabular-nums;
}

.message-bubble {
  min-width: 78px;
  padding: 10px 13px;
  border: 1px solid rgba(var(--v-border-color), 0.5);
  border-radius: 5px 16px 16px;
  background: rgb(var(--v-theme-surface));
  box-shadow: 0 8px 20px rgba(20, 42, 55, 0.045);
  font-size: 0.84rem;
  line-height: 1.62;
}

.message-row--bot .message-bubble {
  border-color: rgba(var(--v-theme-info), 0.2);
  background: rgba(var(--v-theme-info), 0.055);
}

.message-row--operator .message-bubble {
  border-color: rgba(var(--v-theme-primary), 0.3);
  border-radius: 16px 5px 16px 16px;
  background: rgba(var(--v-theme-primary), 0.105);
}

.message-bubble :deep(.markdown-content),
.message-bubble :deep(p) {
  margin: 0;
}

.message-bubble :deep(.markdown-content) {
  color: inherit;
  font-size: inherit;
}

.delivery-status {
  display: inline-flex;
  min-height: 24px;
  align-items: center;
  gap: 4px;
  margin-top: 4px;
  color: rgba(var(--v-theme-on-surface), 0.52);
  font-size: 0.66rem;
}

.delivery-status--unknown {
  max-width: min(100%, 440px);
  padding: 5px 8px;
  border: 1px solid rgba(var(--v-theme-error), 0.3);
  border-radius: 8px;
  color: rgb(var(--v-theme-error));
  background: rgba(var(--v-theme-error), 0.08);
  line-height: 1.35;
}

.retry-button {
  min-height: 24px !important;
  padding: 0 5px !important;
}

.new-message-button {
  position: absolute;
  right: 50%;
  bottom: 14px;
  transform: translateX(50%);
  box-shadow: 0 8px 26px rgba(var(--v-theme-primary), 0.28);
}

@media (max-width: 700px) {
  .message-timeline {
    padding-inline: 12px;
  }

  .message-row {
    max-width: 94%;
  }

  .system-event {
    max-width: 96%;
    border-radius: 12px;
  }
}

@media (prefers-reduced-motion: reduce) {
  .message-timeline {
    scroll-behavior: auto;
  }
}
</style>
