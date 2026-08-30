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
    expect(JSON.stringify(zhCN.timeline.status)).not.toMatch(
      /客户已收到|客户已读/,
    );
  });
});
