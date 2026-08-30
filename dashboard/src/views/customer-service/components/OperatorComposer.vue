<script setup lang="ts">
import { computed, ref } from "vue";
import { useModuleI18n } from "@/i18n/composables";
import { isComposingEnter } from "@/utils/imeInput.mjs";

const props = defineProps<{
  modelValue: string;
  disabled: boolean;
  sendEnabled: boolean;
  disabledReason: string;
  sending: boolean;
}>();

const emit = defineEmits<{
  "update:modelValue": [value: string];
  send: [];
}>();

const { tm, getRaw } = useModuleI18n("features/customer-service");
const quickReplies = computed<string[]>(
  () => getRaw("composer.quickReplies") || [],
);
const compositionActive = ref(false);
const lastCompositionEndAt = ref<number | null>(null);
const canSend = computed(
  () =>
    !props.disabled &&
    props.sendEnabled &&
    !props.sending &&
    Boolean(props.modelValue.trim()),
);

function handleKeydown(event: KeyboardEvent) {
  if (
    event.key !== "Enter" ||
    event.shiftKey ||
    isComposingEnter(event, compositionActive.value, lastCompositionEndAt.value)
  ) {
    return;
  }
  event.preventDefault();
  if (canSend.value) {
    emit("send");
  }
}

function handleCompositionEnd(event: CompositionEvent) {
  compositionActive.value = false;
  lastCompositionEndAt.value = event.timeStamp;
}

function insertQuickReply(reply: string) {
  const separator = props.modelValue.trim() ? "\n" : "";
  emit("update:modelValue", `${props.modelValue}${separator}${reply}`);
}
</script>

<template>
  <section
    class="operator-composer"
    :class="{ 'operator-composer--disabled': disabled }"
  >
    <div v-if="disabled || !sendEnabled" class="composer-lock-note">
      <v-icon icon="mdi-lock-outline" size="16" />
      <span>{{ disabledReason }}</span>
    </div>

    <div class="composer-input-wrap">
      <v-textarea
        :model-value="modelValue"
        :disabled="disabled"
        :placeholder="tm('composer.placeholder')"
        rows="2"
        max-rows="5"
        auto-grow
        hide-details
        variant="solo-filled"
        flat
        class="composer-textarea"
        @update:model-value="emit('update:modelValue', $event)"
        @keydown="handleKeydown"
        @compositionstart="compositionActive = true"
        @compositionend="handleCompositionEnd"
      />
    </div>

    <footer class="composer-footer">
      <div class="composer-tools">
        <v-menu location="top start">
          <template #activator="{ props: menuProps }">
            <v-btn
              v-bind="menuProps"
              size="small"
              variant="text"
              :disabled="disabled"
              prepend-icon="mdi-lightning-bolt-outline"
            >
              {{ tm("composer.quickReply") }}
            </v-btn>
          </template>
          <v-list density="compact" width="320" max-width="calc(100vw - 32px)">
            <v-list-item
              v-for="reply in quickReplies"
              :key="reply"
              :title="reply"
              prepend-icon="mdi-message-reply-text-outline"
              @click="insertQuickReply(reply)"
            />
          </v-list>
        </v-menu>
        <span class="shortcut-hint">{{ tm("composer.shortcut") }}</span>
      </div>
      <div class="composer-submit">
        <span class="character-count">{{ modelValue.length }} / 8192</span>
        <v-btn
          color="primary"
          variant="flat"
          size="small"
          :loading="sending"
          :disabled="!canSend"
          prepend-icon="mdi-send-outline"
          @click="emit('send')"
        >
          {{ tm("composer.send") }}
        </v-btn>
      </div>
    </footer>
  </section>
</template>

<style scoped>
.operator-composer {
  padding: 10px 12px 9px;
  background: rgb(var(--v-theme-surface));
}

.composer-lock-note {
  display: flex;
  align-items: center;
  gap: 6px;
  margin: 0 2px 7px;
  color: rgba(var(--v-theme-on-surface), 0.6);
  font-size: 0.72rem;
}

.composer-input-wrap {
  overflow: hidden;
  border: 1px solid rgba(var(--v-border-color), 0.68);
  border-radius: 13px;
  background: rgba(var(--v-theme-surface-variant), 0.22);
  transition:
    border-color 180ms ease,
    box-shadow 180ms ease;
}

.composer-input-wrap:focus-within {
  border-color: rgba(var(--v-theme-primary), 0.68);
  box-shadow: 0 0 0 3px rgba(var(--v-theme-primary), 0.1);
}

.composer-textarea :deep(.v-field) {
  background: transparent !important;
}

.composer-textarea :deep(textarea) {
  min-height: 46px;
  font-size: 0.82rem;
  line-height: 1.55;
}

.composer-footer,
.composer-tools,
.composer-submit {
  display: flex;
  align-items: center;
}

.composer-footer {
  justify-content: space-between;
  gap: 8px;
  min-height: 36px;
  padding-top: 6px;
}

.composer-tools,
.composer-submit {
  gap: 8px;
}

.shortcut-hint,
.character-count {
  color: rgba(var(--v-theme-on-surface), 0.45);
  font-size: 0.66rem;
}

.character-count {
  font-variant-numeric: tabular-nums;
}

.operator-composer--disabled .composer-input-wrap {
  opacity: 0.68;
}

@media (max-width: 600px) {
  .shortcut-hint {
    display: none;
  }
}

@media (prefers-reduced-motion: reduce) {
  .composer-input-wrap {
    transition: none;
  }
}
</style>
