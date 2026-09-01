<script setup lang="ts">
import { computed } from "vue";
import type { AutoReplyStatus } from "@/api/customer-service/contracts";
import { useModuleI18n } from "@/i18n/composables";

const props = defineProps<{ status: AutoReplyStatus }>();
const { tm } = useModuleI18n("features/customer-service");

const dispositionColor = computed(() => {
  if (props.status.disposition === "AUTHORIZED") return "success";
  if (props.status.disposition === "ESCALATED") return "warning";
  if (props.status.disposition === "STALE") return "secondary";
  return "info";
});

const flow = computed(() => {
  const status = props.status;
  return [
    { key: "received", state: "done" },
    {
      key: "retrieval",
      state:
        status.stage === "RETRIEVAL" &&
        !["FAILED", "STALE"].includes(status.state)
          ? "active"
          : status.state === "FAILED" && status.stage === "RETRIEVAL"
          ? "error"
          : "done",
    },
    {
      key: "generation",
      state:
        status.stage === "RETRIEVAL"
          ? "waiting"
          : status.state === "IN_FLIGHT" || status.state === "CLAIMED"
          ? "active"
          : ["FAILED", "UNKNOWN"].includes(status.state)
          ? "error"
          : "done",
    },
    {
      key:
        status.disposition === "AUTHORIZED"
          ? "authorized"
          : status.disposition === "ESCALATED"
          ? "escalated"
          : status.disposition === "STALE"
          ? "stale"
          : "policy",
      state:
        status.disposition === "AUTHORIZED"
          ? "done"
          : ["ESCALATED", "STALE"].includes(status.disposition)
          ? "error"
          : "active",
    },
    {
      key: "request",
      state: status.requestId ? "done" : "waiting",
    },
    {
      key: status.deliveryStatus || "delivery",
      state: ["failed", "unknown"].includes(status.deliveryStatus || "")
        ? "error"
        : status.deliveryStatus === "sent"
        ? "done"
        : status.deliveryStatus
        ? "active"
        : "waiting",
    },
  ];
});

const facts = computed(() => [
  [tm("autoReply.fields.sourceMessage"), props.status.sourceMessageId],
  [tm("autoReply.fields.attempt"), props.status.attemptId],
  [tm("autoReply.fields.draft"), props.status.draftId || "-"],
  [
    tm("autoReply.fields.stage"),
    `${props.status.stage} / ${props.status.state}`,
  ],
  [tm("autoReply.fields.grounding"), props.status.groundingStatus || "-"],
  [
    tm("autoReply.fields.risk"),
    [props.status.riskLevel, ...props.status.riskCodes]
      .filter(Boolean)
      .join(" · ") || "-",
  ],
  [tm("autoReply.fields.decision"), props.status.decisionSource || "-"],
  [tm("autoReply.fields.request"), props.status.requestId || "-"],
  [tm("autoReply.fields.delivery"), props.status.deliveryStatus || "-"],
  [tm("autoReply.fields.reason"), props.status.reasonCode || "-"],
]);
</script>

<template>
  <section class="auto-reply-status" aria-live="polite">
    <header>
      <div>
        <v-icon icon="mdi-robot-outline" size="17" />
        <strong>{{ tm("autoReply.title") }}</strong>
      </div>
      <v-chip :color="dispositionColor" size="x-small" variant="tonal">
        {{ tm(`autoReply.dispositions.${status.disposition}`) }}
      </v-chip>
    </header>

    <ol class="auto-reply-flow" :aria-label="tm('autoReply.flowLabel')">
      <li
        v-for="item in flow"
        :key="item.key"
        :class="`flow-step--${item.state}`"
      >
        <span class="flow-dot" aria-hidden="true" />
        <span>{{ tm(`autoReply.flow.${item.key}`) }}</span>
      </li>
    </ol>

    <dl class="auto-reply-facts">
      <div v-for="([label, value], index) in facts" :key="index">
        <dt>{{ label }}</dt>
        <dd :title="String(value)">{{ value }}</dd>
      </div>
    </dl>
  </section>
</template>

<style scoped>
.auto-reply-status {
  padding: 10px 16px 12px;
  border-block: 1px solid rgba(var(--v-border-color), 0.5);
  background: linear-gradient(
    105deg,
    rgba(var(--v-theme-info), 0.07),
    rgba(var(--v-theme-surface), 0.96) 42%,
    rgba(var(--v-theme-success), 0.035)
  );
}

.auto-reply-status header,
.auto-reply-status header > div {
  display: flex;
  align-items: center;
  gap: 7px;
}

.auto-reply-status header {
  justify-content: space-between;
  font-size: 0.78rem;
}

.auto-reply-flow {
  display: grid;
  margin: 9px 0 10px;
  padding: 0;
  grid-template-columns: repeat(6, minmax(0, 1fr));
  list-style: none;
}

.auto-reply-flow li {
  position: relative;
  display: grid;
  justify-items: center;
  gap: 4px;
  color: rgba(var(--v-theme-on-surface), 0.52);
  font-size: 0.64rem;
  text-align: center;
}

.auto-reply-flow li:not(:last-child)::after {
  position: absolute;
  top: 4px;
  right: -50%;
  width: 100%;
  height: 1px;
  background: rgba(var(--v-border-color), 0.7);
  content: "";
}

.flow-dot {
  z-index: 1;
  width: 9px;
  height: 9px;
  border: 2px solid rgb(var(--v-theme-surface));
  border-radius: 50%;
  background: rgba(var(--v-theme-on-surface), 0.3);
  box-shadow: 0 0 0 1px rgba(var(--v-border-color), 0.7);
}

.flow-step--done .flow-dot {
  background: rgb(var(--v-theme-success));
}

.flow-step--active .flow-dot {
  background: rgb(var(--v-theme-info));
  box-shadow: 0 0 0 3px rgba(var(--v-theme-info), 0.14);
}

.flow-step--error .flow-dot {
  background: rgb(var(--v-theme-warning));
}

.auto-reply-facts {
  display: grid;
  margin: 0;
  gap: 5px 16px;
  grid-template-columns: repeat(5, minmax(0, 1fr));
}

.auto-reply-facts div {
  min-width: 0;
}

.auto-reply-facts dt {
  color: rgba(var(--v-theme-on-surface), 0.48);
  font-size: 0.6rem;
  text-transform: uppercase;
}

.auto-reply-facts dd {
  overflow: hidden;
  margin: 1px 0 0;
  font-family: "Fira Code", "SFMono-Regular", Consolas, monospace;
  font-size: 0.65rem;
  text-overflow: ellipsis;
  white-space: nowrap;
}

@media (max-width: 800px) {
  .auto-reply-facts {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }

  .auto-reply-flow li {
    font-size: 0.58rem;
  }
}
</style>
