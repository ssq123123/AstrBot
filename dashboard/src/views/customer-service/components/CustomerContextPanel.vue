<script setup lang="ts">
import { computed, ref } from "vue";
import type { Conversation } from "@/api/customer-service/contracts";
import { useI18n, useModuleI18n } from "@/i18n/composables";

const props = defineProps<{
  conversation: Conversation;
}>();

const { locale } = useI18n();
const { tm } = useModuleI18n("features/customer-service");
const activeTab = ref("profile");
const weknoraUrl = computed(
  () => import.meta.env.VITE_WEKNORA_URL || "/weknora/",
);

function formatDateTime(value: string) {
  return new Intl.DateTimeFormat(locale.value, {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).format(new Date(value));
}
</script>

<template>
  <aside class="customer-context" :aria-label="tm('context.title')">
    <header class="context-header">
      <div class="context-eyebrow">{{ tm("context.eyebrow") }}</div>
      <h2>{{ tm("context.title") }}</h2>
    </header>

    <div class="customer-hero">
      <v-avatar size="52" color="primary" variant="tonal">
        <span>{{ conversation.customer.initials }}</span>
      </v-avatar>
      <div class="customer-hero-copy">
        <strong>{{ conversation.customer.name }}</strong>
        <span
          >{{ conversation.customer.channel }} ·
          {{ conversation.customer.channelIdentity }}</span
        >
        <v-chip size="x-small" label variant="tonal" color="primary">
          {{ conversation.customer.tier }}
        </v-chip>
      </div>
    </div>

    <div class="conversation-facts">
      <div>
        <span>{{ tm("context.mode") }}</span>
        <strong>{{
          tm(
            `modes.${
              conversation.mode === "PENDING_REVIEW"
                ? "pendingReview"
                : conversation.mode.toLowerCase()
            }`,
          )
        }}</strong>
      </div>
      <div>
        <span>{{ tm("context.authorizationVersion") }}</span>
        <strong class="numeric-value"
          >v{{ conversation.authorizationVersion }}</strong
        >
      </div>
      <div>
        <span>{{ tm("context.queue") }}</span>
        <strong>{{ conversation.queue }}</strong>
      </div>
    </div>

    <v-tabs v-model="activeTab" density="compact" grow class="context-tabs">
      <v-tab value="profile">{{ tm("context.tabs.profile") }}</v-tab>
      <v-tab value="history">{{ tm("context.tabs.history") }}</v-tab>
      <v-tab value="audit">{{ tm("context.tabs.audit") }}</v-tab>
    </v-tabs>

    <div class="context-scroll">
      <v-window v-model="activeTab">
        <v-window-item value="profile">
          <section class="context-section">
            <h3>{{ tm("context.summary") }}</h3>
            <p>{{ conversation.customer.summary }}</p>
          </section>

          <section
            v-if="conversation.customer.riskFlags.length"
            class="context-section"
          >
            <h3>{{ tm("context.riskFlags") }}</h3>
            <div class="risk-list">
              <div v-for="risk in conversation.customer.riskFlags" :key="risk">
                <v-icon
                  icon="mdi-shield-alert-outline"
                  size="15"
                  color="warning"
                />
                <span>{{ risk }}</span>
              </div>
            </div>
          </section>

          <section class="context-section">
            <h3>{{ tm("context.tags") }}</h3>
            <div class="tag-list">
              <v-chip
                v-for="tag in [
                  ...conversation.customer.tags,
                  ...conversation.tags,
                ]"
                :key="tag"
                size="x-small"
                label
                variant="outlined"
              >
                {{ tag }}
              </v-chip>
            </div>
          </section>

          <section class="context-section">
            <h3>{{ tm("context.businessFacts") }}</h3>
            <dl class="business-facts">
              <div
                v-for="fact in conversation.customer.businessFacts"
                :key="fact.label"
              >
                <dt>{{ fact.label }}</dt>
                <dd>{{ fact.value }}</dd>
              </div>
              <div>
                <dt>{{ tm("context.location") }}</dt>
                <dd>{{ conversation.customer.location }}</dd>
              </div>
            </dl>
          </section>

          <v-btn
            block
            variant="tonal"
            color="primary"
            prepend-icon="mdi-open-in-new"
            :href="weknoraUrl"
            target="_blank"
            rel="noopener noreferrer"
            class="knowledge-link"
          >
            {{ tm("context.openKnowledgeBase") }}
          </v-btn>
          <p class="knowledge-note">{{ tm("context.knowledgeBoundary") }}</p>
        </v-window-item>

        <v-window-item value="history">
          <div
            v-if="!conversation.customer.history.length"
            class="context-empty"
          >
            <v-icon icon="mdi-history" size="28" />
            <span>{{ tm("context.noHistory") }}</span>
          </div>
          <div v-else class="history-list">
            <article
              v-for="item in conversation.customer.history"
              :key="item.id"
            >
              <time :datetime="item.occurredAt">{{
                formatDateTime(item.occurredAt)
              }}</time>
              <strong>{{ item.topic }}</strong>
              <p>{{ item.resolution }}</p>
            </article>
          </div>
        </v-window-item>

        <v-window-item value="audit">
          <div v-if="!conversation.auditTrail.length" class="context-empty">
            <v-icon icon="mdi-shield-check-outline" size="28" />
            <span>{{ tm("context.noAudit") }}</span>
          </div>
          <div v-else class="audit-list">
            <article v-for="item in conversation.auditTrail" :key="item.id">
              <div class="audit-marker" />
              <div>
                <time :datetime="item.occurredAt">{{
                  formatDateTime(item.occurredAt)
                }}</time>
                <strong>{{ item.action }}</strong>
                <p>{{ item.actor }} · {{ item.detail }}</p>
              </div>
            </article>
          </div>
        </v-window-item>
      </v-window>
    </div>
  </aside>
</template>

<style scoped>
.customer-context {
  display: flex;
  min-width: 0;
  height: 100%;
  flex-direction: column;
  overflow: hidden;
  border: 1px solid rgba(var(--v-border-color), var(--v-border-opacity));
  border-radius: 18px;
  background: rgb(var(--v-theme-surface));
}

.context-header {
  padding: 18px 18px 10px;
}

.context-eyebrow {
  margin-bottom: 2px;
  color: rgb(var(--v-theme-primary));
  font-size: 0.68rem;
  font-weight: 700;
  letter-spacing: 0.12em;
  text-transform: uppercase;
}

.context-header h2 {
  margin: 0;
  font-size: 1.08rem;
  letter-spacing: -0.02em;
}

.customer-hero {
  display: flex;
  align-items: center;
  gap: 12px;
  margin: 0 14px 12px;
  padding: 13px;
  border: 1px solid rgba(var(--v-theme-primary), 0.13);
  border-radius: 14px;
  background: rgba(var(--v-theme-primary), 0.055);
}

.customer-hero-copy {
  display: grid;
  min-width: 0;
  justify-items: start;
  gap: 3px;
}

.customer-hero-copy strong {
  font-size: 0.94rem;
}

.customer-hero-copy > span {
  max-width: 100%;
  overflow: hidden;
  color: rgba(var(--v-theme-on-surface), 0.55);
  font-size: 0.68rem;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.conversation-facts {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 8px;
  padding: 0 14px 12px;
}

.conversation-facts > div {
  display: grid;
  gap: 2px;
  min-width: 0;
  padding: 8px 9px;
  border-radius: 9px;
  background: rgba(var(--v-theme-surface-variant), 0.3);
}

.conversation-facts > div:last-child {
  grid-column: 1 / -1;
}

.conversation-facts span {
  color: rgba(var(--v-theme-on-surface), 0.5);
  font-size: 0.63rem;
}

.conversation-facts strong {
  overflow: hidden;
  font-size: 0.72rem;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.numeric-value {
  font-variant-numeric: tabular-nums;
}

.context-tabs {
  flex: 0 0 auto;
  border-top: 1px solid rgba(var(--v-border-color), 0.45);
  border-bottom: 1px solid rgba(var(--v-border-color), 0.45);
}

.context-scroll {
  min-height: 0;
  flex: 1;
  overflow-y: auto;
  padding: 14px;
  overscroll-behavior: contain;
}

.context-section {
  margin-bottom: 17px;
}

.context-section h3 {
  margin: 0 0 8px;
  color: rgba(var(--v-theme-on-surface), 0.62);
  font-size: 0.68rem;
  font-weight: 700;
  letter-spacing: 0.07em;
  text-transform: uppercase;
}

.context-section p,
.knowledge-note {
  margin: 0;
  color: rgba(var(--v-theme-on-surface), 0.72);
  font-size: 0.75rem;
  line-height: 1.6;
}

.risk-list {
  display: grid;
  gap: 6px;
}

.risk-list > div {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 7px 8px;
  border-radius: 8px;
  color: rgba(var(--v-theme-on-surface), 0.76);
  background: rgba(var(--v-theme-warning), 0.08);
  font-size: 0.7rem;
}

.tag-list {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}

.business-facts {
  display: grid;
  gap: 8px;
  margin: 0;
}

.business-facts > div {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 10px;
  padding-bottom: 7px;
  border-bottom: 1px dashed rgba(var(--v-border-color), 0.55);
}

.business-facts dt {
  color: rgba(var(--v-theme-on-surface), 0.5);
  font-size: 0.68rem;
}

.business-facts dd {
  margin: 0;
  font-size: 0.72rem;
  font-weight: 600;
  text-align: right;
}

.knowledge-link {
  min-height: 42px;
}

.knowledge-note {
  margin-top: 7px;
  color: rgba(var(--v-theme-on-surface), 0.48);
  font-size: 0.65rem;
  text-align: center;
}

.context-empty {
  display: flex;
  min-height: 220px;
  align-items: center;
  justify-content: center;
  flex-direction: column;
  gap: 9px;
  color: rgba(var(--v-theme-on-surface), 0.46);
  font-size: 0.75rem;
}

.history-list,
.audit-list {
  display: grid;
  gap: 10px;
}

.history-list article {
  display: grid;
  gap: 4px;
  padding: 11px;
  border: 1px solid rgba(var(--v-border-color), 0.48);
  border-radius: 10px;
}

.history-list time,
.audit-list time {
  color: rgba(var(--v-theme-on-surface), 0.45);
  font-size: 0.63rem;
}

.history-list strong,
.audit-list strong {
  font-size: 0.75rem;
}

.history-list p,
.audit-list p {
  margin: 0;
  color: rgba(var(--v-theme-on-surface), 0.62);
  font-size: 0.68rem;
  line-height: 1.5;
}

.audit-list article {
  display: grid;
  grid-template-columns: 12px minmax(0, 1fr);
  gap: 8px;
}

.audit-list article > div:last-child {
  display: grid;
  gap: 3px;
  padding-bottom: 10px;
  border-bottom: 1px solid rgba(var(--v-border-color), 0.4);
}

.audit-marker {
  width: 8px;
  height: 8px;
  margin-top: 5px;
  border: 2px solid rgba(var(--v-theme-primary), 0.35);
  border-radius: 50%;
  background: rgb(var(--v-theme-primary));
}
</style>
