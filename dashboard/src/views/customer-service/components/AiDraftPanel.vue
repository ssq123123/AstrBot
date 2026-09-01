<script setup lang="ts">
import { computed, watch } from "vue";
import type {
  AiDraft,
  DraftAttempt,
  DraftDismissalReason,
  DraftGenerateUnavailableReason,
  GenerationPreference,
} from "@/api/customer-service/contracts";
import { useI18n, useModuleI18n } from "@/i18n/composables";

const props = defineProps<{
  draft: AiDraft | null;
  attempt: DraftAttempt | null;
  loading: boolean;
  stale: boolean;
  canGenerate: boolean;
  canInsert: boolean;
  canSend: boolean;
  enabled: boolean;
  unavailableReason: DraftGenerateUnavailableReason | null;
  dismissed: boolean;
  generationPreference: GenerationPreference;
}>();

const emit = defineEmits<{
  generate: [preference: GenerationPreference];
  "update:generationPreference": [preference: GenerationPreference];
  insert: [];
  send: [];
  viewed: [];
  dismiss: [reason: DraftDismissalReason];
}>();

const { locale } = useI18n();
const { tm } = useModuleI18n("features/customer-service");
const viewedDraftIds = new Set<string>();
const dismissalReasons: DraftDismissalReason[] = [
  "RETRIEVAL_IRRELEVANT",
  "FACTUALLY_INCORRECT",
  "KNOWLEDGE_INCOMPLETE",
  "RISK_OR_COMPLIANCE",
  "TONE_UNSUITABLE",
  "TOO_VERBOSE",
  "TOO_SHORT",
  "CUSTOMER_CONTEXT_MISSING",
  "OTHER",
];

const unavailableMessage = computed(() =>
  props.unavailableReason
    ? tm(`capabilities.draftUnavailable.${props.unavailableReason}`)
    : tm("capabilities.draftDisabled"),
);

watch(
  () => props.draft?.draftId,
  (draftId) => {
    if (draftId && !viewedDraftIds.has(draftId)) {
      viewedDraftIds.add(draftId);
      emit("viewed");
    }
  },
  { flush: "post", immediate: true },
);

const riskPresentation = computed(() => {
  const risk = props.draft?.risk ?? "low";
  return {
    low: { label: tm("draft.risk.low"), color: "success" },
    medium: { label: tm("draft.risk.medium"), color: "warning" },
    high: { label: tm("draft.risk.high"), color: "error" },
  }[risk];
});

const groundingPresentation = computed(() => {
  const grounding = props.draft?.groundingStatus ?? "ungrounded";
  return {
    grounded: { label: tm("draft.grounding.grounded"), color: "success" },
    partial: { label: tm("draft.grounding.partial"), color: "warning" },
    ungrounded: { label: tm("draft.grounding.ungrounded"), color: "error" },
  }[grounding];
});

const profilePresentation = computed(() => {
  const profile = props.attempt?.selectedGenerationProfile;
  if (!profile) {
    return null;
  }
  return {
    fast_grounded_v1: {
      label: tm("draft.profiles.fast"),
      color: "success",
    },
    deep_grounded_v1: {
      label: tm("draft.profiles.deep"),
      color: "info",
    },
    clarify_safe_v1: {
      label: tm("draft.profiles.clarify"),
      color: "warning",
    },
  }[profile];
});

const lifecyclePresentation = computed(() => {
  const attempt = props.attempt;
  if (!attempt) {
    return { label: tm("draft.states.idle"), color: "info" };
  }
  if (attempt.state === "PENDING" || attempt.state === "CLAIMED") {
    return { label: tm("draft.states.retrieving"), color: "info" };
  }
  if (attempt.state === "IN_FLIGHT") {
    return { label: tm("draft.states.generating"), color: "info" };
  }
  if (attempt.state === "READY") {
    return { label: tm("draft.states.ready"), color: "success" };
  }
  if (attempt.state === "UNKNOWN") {
    return { label: tm("draft.states.unknown"), color: "warning" };
  }
  if (attempt.state === "STALE") {
    return { label: tm("draft.states.stale"), color: "warning" };
  }
  return {
    label:
      attempt.stage === "RETRIEVAL"
        ? tm("draft.states.retrievalFailed")
        : tm("draft.states.generationFailed"),
    color: "error",
  };
});

const terminalMessage = computed(() => {
  if (props.attempt?.state === "UNKNOWN") {
    return tm("draft.unknown");
  }
  if (props.attempt?.state === "FAILED") {
    return props.attempt.stage === "RETRIEVAL"
      ? tm("draft.retrievalFailed")
      : tm("draft.generationFailed");
  }
  return null;
});

function riskCodeLabel(code: string) {
  return tm(`draft.riskCodes.${code}`);
}

function formatCreatedAt(value: string) {
  return new Intl.DateTimeFormat(locale.value, {
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).format(new Date(value));
}
</script>

<template>
  <section class="draft-panel" :class="{ 'draft-panel--populated': draft }">
    <header class="draft-header">
      <div class="draft-title-wrap">
        <div class="draft-icon">
          <v-icon icon="mdi-creation-outline" size="17" />
        </div>
        <div>
          <div class="draft-title">{{ tm("draft.title") }}</div>
          <div class="draft-subtitle">
            {{
              draft ? tm("draft.groundedSubtitle") : lifecyclePresentation.label
            }}
          </div>
        </div>
      </div>
      <div class="draft-header-actions">
        <template v-if="draft">
          <v-chip
            v-if="profilePresentation"
            size="x-small"
            variant="flat"
            :color="profilePresentation.color"
          >
            {{ profilePresentation.label }}
          </v-chip>
          <v-chip
            size="x-small"
            variant="tonal"
            :color="riskPresentation.color"
          >
            {{ riskPresentation.label }}
          </v-chip>
          <v-chip
            size="x-small"
            variant="outlined"
            :color="groundingPresentation.color"
          >
            {{ groundingPresentation.label }}
          </v-chip>
          <time :datetime="draft.createdAt">{{
            formatCreatedAt(draft.createdAt)
          }}</time>
        </template>
        <v-chip
          v-else-if="attempt"
          size="x-small"
          variant="tonal"
          :color="lifecyclePresentation.color"
        >
          {{ lifecyclePresentation.label }}
        </v-chip>
        <v-menu v-if="draft || attempt" location="bottom end">
          <template #activator="{ props: menuProps }">
            <v-btn
              v-bind="menuProps"
              size="small"
              variant="tonal"
              color="primary"
              :loading="loading"
              :disabled="!canGenerate"
              prepend-icon="mdi-refresh"
            >
              {{ tm("draft.regenerate") }}
            </v-btn>
          </template>
          <v-list density="compact" min-width="250">
            <v-list-item
              prepend-icon="mdi-history"
              :title="tm('draft.regenerateOriginal')"
              @click="
                emit(
                  'generate',
                  attempt?.requestedGenerationPreference ??
                    generationPreference,
                )
              "
            />
            <v-list-item
              prepend-icon="mdi-brain"
              :title="tm('draft.regenerateDeep')"
              @click="emit('generate', 'deep')"
            />
          </v-list>
        </v-menu>
        <v-btn
          v-else
          size="small"
          variant="tonal"
          color="primary"
          :loading="loading"
          :disabled="!canGenerate"
          :title="!enabled ? unavailableMessage : undefined"
          prepend-icon="mdi-creation-outline"
          @click="emit('generate', generationPreference)"
        >
          {{ tm("draft.generate") }}
        </v-btn>
      </div>
    </header>

    <div class="draft-preference">
      <span>{{ tm("draft.generationPreference") }}</span>
      <v-btn-toggle
        :model-value="generationPreference"
        mandatory
        density="compact"
        variant="outlined"
        divided
        @update:model-value="emit('update:generationPreference', $event)"
      >
        <v-btn size="x-small" value="auto">{{
          tm("draft.preferences.auto")
        }}</v-btn>
        <v-btn size="x-small" value="fast">{{
          tm("draft.preferences.fast")
        }}</v-btn>
        <v-btn size="x-small" value="deep">{{
          tm("draft.preferences.deep")
        }}</v-btn>
      </v-btn-toggle>
    </div>

    <div v-if="!enabled" class="draft-capability-note">
      <v-icon icon="mdi-information-outline" size="15" />
      <span>{{ unavailableMessage }}</span>
    </div>

    <v-alert
      v-if="stale"
      type="warning"
      variant="tonal"
      density="compact"
      class="draft-stale-alert"
    >
      {{ tm("draft.stale") }}
    </v-alert>

    <v-alert
      v-else-if="terminalMessage"
      :type="attempt?.state === 'UNKNOWN' ? 'warning' : 'error'"
      variant="tonal"
      density="compact"
      class="draft-stale-alert"
    >
      {{ terminalMessage }}
    </v-alert>

    <div v-if="draft" class="draft-body">
      <p class="draft-copy">{{ draft.content }}</p>
      <div class="draft-evidence">
        <v-menu location="top" :close-on-content-click="false">
          <template #activator="{ props: menuProps }">
            <v-btn
              v-bind="menuProps"
              size="small"
              variant="text"
              prepend-icon="mdi-book-open-page-variant-outline"
            >
              {{ tm("draft.citations", { count: draft.citations.length }) }}
            </v-btn>
          </template>
          <v-card width="360" max-width="calc(100vw - 32px)" class="pa-2">
            <v-list density="compact" lines="three">
              <v-list-item
                v-for="citation in draft.citations"
                :key="citation.refId"
              >
                <template #prepend>
                  <v-avatar size="28" color="primary" variant="tonal">
                    <v-icon icon="mdi-text-box-check-outline" size="16" />
                  </v-avatar>
                </template>
                <v-list-item-title>{{
                  citation.sourceTitle
                }}</v-list-item-title>
                <v-list-item-subtitle>
                  {{ citation.snippet }}
                </v-list-item-subtitle>
                <div class="citation-source">
                  {{
                    tm("draft.citationMeta", {
                      rank: citation.rank,
                      score: citation.score.toFixed(3),
                    })
                  }}
                </div>
              </v-list-item>
            </v-list>
          </v-card>
        </v-menu>
        <v-tooltip v-if="draft.riskCodes.length" location="top">
          <template #activator="{ props: tooltipProps }">
            <v-btn
              v-bind="tooltipProps"
              size="small"
              variant="text"
              color="warning"
              prepend-icon="mdi-shield-alert-outline"
            >
              {{ tm("draft.riskNotes", { count: draft.riskCodes.length }) }}
            </v-btn>
          </template>
          <span>{{ draft.riskCodes.map(riskCodeLabel).join("; ") }}</span>
        </v-tooltip>
      </div>
      <div class="draft-actions">
        <v-menu location="top end" :disabled="dismissed">
          <template #activator="{ props: menuProps }">
            <v-btn
              v-bind="menuProps"
              size="small"
              variant="text"
              color="medium-emphasis"
              :disabled="dismissed"
              prepend-icon="mdi-close-circle-outline"
            >
              {{ tm("draft.dismiss") }}
            </v-btn>
          </template>
          <v-list density="compact" min-width="260">
            <v-list-item
              v-for="reason in dismissalReasons"
              :key="reason"
              :disabled="dismissed"
              @click="emit('dismiss', reason)"
            >
              <v-list-item-title>
                {{ tm(`draft.dismissReasons.${reason}`) }}
              </v-list-item-title>
            </v-list-item>
          </v-list>
        </v-menu>
        <v-btn
          size="small"
          variant="outlined"
          :disabled="!canInsert || stale"
          prepend-icon="mdi-arrow-down-bold-box-outline"
          @click="emit('insert')"
        >
          {{ tm("draft.insert") }}
        </v-btn>
        <v-btn
          size="small"
          color="primary"
          variant="flat"
          :disabled="!canSend || stale"
          prepend-icon="mdi-send-check-outline"
          @click="emit('send')"
        >
          {{ tm("draft.adoptAndSend") }}
        </v-btn>
      </div>
    </div>
  </section>
</template>

<style scoped>
.draft-panel {
  position: relative;
  border-top: 1px solid rgba(var(--v-border-color), 0.5);
  border-bottom: 1px solid rgba(var(--v-border-color), 0.5);
  background: linear-gradient(
      100deg,
      rgba(var(--v-theme-info), 0.075),
      rgba(var(--v-theme-primary), 0.035) 48%,
      transparent
    ),
    rgb(var(--v-theme-surface));
}

.draft-header {
  display: flex;
  min-height: 58px;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 10px 14px;
}

.draft-title-wrap,
.draft-header-actions,
.draft-actions,
.draft-evidence {
  display: flex;
  align-items: center;
}

.draft-title-wrap {
  min-width: 0;
  gap: 9px;
}

.draft-icon {
  display: grid;
  width: 32px;
  height: 32px;
  flex: 0 0 auto;
  place-items: center;
  border: 1px solid rgba(var(--v-theme-info), 0.25);
  border-radius: 10px;
  color: rgb(var(--v-theme-info));
  background: rgba(var(--v-theme-info), 0.09);
}

.draft-title {
  font-size: 0.82rem;
  font-weight: 700;
}

.draft-subtitle {
  overflow: hidden;
  color: rgba(var(--v-theme-on-surface), 0.54);
  font-size: 0.68rem;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.draft-header-actions {
  flex: 0 0 auto;
  flex-wrap: wrap;
  justify-content: flex-end;
  gap: 6px;
}

.draft-preference {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 0 18px 12px;
  color: rgba(var(--v-theme-on-surface), 0.68);
  font-size: 0.76rem;
  font-weight: 650;
}

.draft-header-actions time {
  color: rgba(var(--v-theme-on-surface), 0.45);
  font-size: 0.66rem;
  font-variant-numeric: tabular-nums;
}

.draft-stale-alert {
  margin: 0 14px 10px;
}

.draft-capability-note {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 0 14px 10px 55px;
  color: rgba(var(--v-theme-on-surface), 0.56);
  font-size: 0.7rem;
}

.draft-body {
  display: grid;
  grid-template-columns: minmax(0, 1fr) auto;
  gap: 8px 12px;
  padding: 0 14px 12px 55px;
}

.draft-copy {
  display: -webkit-box;
  margin: 0;
  overflow: hidden;
  overflow-wrap: anywhere;
  color: rgba(var(--v-theme-on-surface), 0.84);
  font-size: 0.77rem;
  line-height: 1.6;
  -webkit-box-orient: vertical;
  -webkit-line-clamp: 2;
}

.draft-evidence {
  align-self: center;
  gap: 2px;
}

.draft-actions {
  grid-column: 2;
  grid-row: 1;
  align-self: start;
  gap: 7px;
  flex-wrap: wrap;
}

.citation-source {
  margin: 4px 0 0;
  color: rgb(var(--v-theme-primary));
  font-size: 0.66rem;
}

@media (max-width: 760px) {
  .draft-header {
    align-items: flex-start;
  }

  .draft-header-actions > :not(.v-btn) {
    display: none;
  }

  .draft-body {
    grid-template-columns: 1fr;
    padding-left: 14px;
  }

  .draft-actions {
    grid-column: 1;
    grid-row: auto;
  }

  .draft-evidence {
    min-width: 0;
    flex-wrap: wrap;
  }
}
</style>
