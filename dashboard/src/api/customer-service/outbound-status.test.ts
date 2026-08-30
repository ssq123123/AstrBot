import { describe, expect, it } from "vitest";
import type { MessageDeliveryStatus } from "./contracts";
import enUS from "@/i18n/locales/en-US/features/customer-service.json";
import ruRU from "@/i18n/locales/ru-RU/features/customer-service.json";
import zhCN from "@/i18n/locales/zh-CN/features/customer-service.json";

const statuses: MessageDeliveryStatus[] = [
  "queued",
  "sending",
  "accepted",
  "sent",
  "failed",
  "unknown",
  "cancelled",
];

describe("Operator outbound status copy", () => {
  it("defines every conservative status in all three locales", () => {
    for (const locale of [zhCN, enUS, ruRU]) {
      for (const status of statuses) {
        expect(locale.timeline.status[status]).toBeTruthy();
      }
    }
    expect(zhCN.timeline.status.sent).toBe("已提交至微信客户端，无送达回执");
    expect(zhCN.timeline.status.unknown).toContain("禁止重复发送");
    expect(zhCN.timeline.status.accepted).toBe(
      "Gateway 已接收，等待微信客户端提交",
    );
    expect(enUS.timeline.status.accepted).toBe(
      "Accepted by Gateway; waiting for WeChat client submission",
    );
    expect(ruRU.timeline.status.accepted).not.toMatch(/Hook/i);
    expect(
      JSON.stringify(
        [zhCN, enUS, ruRU].map((item) => item.timeline.status.accepted),
      ),
    ).not.toMatch(
      /Hook 已受理|Accepted by Gateway \/ Hook|Принято Gateway \/ Hook/i,
    );
    expect(JSON.stringify(zhCN.timeline.status)).not.toMatch(
      /客户已收到|客户已读/,
    );
  });

  it("defines finite Draft lifecycle and risk copy without confidence", () => {
    const riskCodes = [
      "NO_KNOWLEDGE_SUPPORT",
      "KNOWLEDGE_COVERAGE_PARTIAL",
      "KNOWLEDGE_RESULTS_TRUNCATED",
      "CONFLICTING_KNOWLEDGE",
      "POLICY_UNCERTAIN",
      "SENSITIVE_PROMISE",
      "CUSTOMER_IDENTITY_UNVERIFIED",
      "GENERATION_OUTPUT_INVALID",
    ];
    for (const locale of [zhCN, enUS, ruRU]) {
      expect(locale.draft).not.toHaveProperty("confidence");
      expect(locale.draft.states.retrieving).toBeTruthy();
      expect(locale.draft.states.generating).toBeTruthy();
      expect(locale.draft.states.unknown).toBeTruthy();
      expect(locale.draft.states.stale).toBeTruthy();
      for (const code of riskCodes) {
        expect(
          (locale.draft.riskCodes as Record<string, string>)[code],
        ).toBeTruthy();
      }
    }
  });
});
