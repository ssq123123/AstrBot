import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const source = readFileSync(
  new URL("./AiDraftPanel.vue", import.meta.url),
  "utf8",
);
const pageSource = readFileSync(
  new URL("../OperatorWorkbenchPage.vue", import.meta.url),
  "utf8",
);

describe("AiDraftPanel contract", () => {
  it("renders authoritative grounding and plain-text citations", () => {
    expect(source).toContain("draft.grounding.grounded");
    expect(source).toContain("citation.sourceTitle");
    expect(source).toContain("citation.snippet");
    expect(source).not.toContain("confidence");
    expect(source).not.toContain("v-html");
    expect(source).not.toContain("citation.url");
  });

  it("keeps narrow viewports bounded and actions wrapping", () => {
    expect(source).toContain("@media (max-width: 760px)");
    expect(source).toContain('max-width="calc(100vw - 32px)"');
    expect(source).toContain("overflow-wrap: anywhere");
    expect(source).toMatch(/\.draft-actions[\s\S]*?flex-wrap: wrap/);
    expect(pageSource).toMatch(
      /\.stale-source-banner[\s\S]*?min-width: 0[\s\S]*?flex-wrap: wrap/,
    );
    expect(pageSource).toMatch(
      /\.stale-source-banner \.v-btn[\s\S]*?max-width: 100%/,
    );
  });

  it("keeps insertion separate from the explicit P1 send action", () => {
    const insert = pageSource.match(
      /function insertDraft\(\)[\s\S]*?\r?\n}\r?\n\r?\nasync function sendComposer/,
    )?.[0];
    expect(insert).toContain("composer.value = currentDraft.content");
    expect(insert).not.toContain("sendMessage(");
    expect(pageSource).toMatch(
      /async function adoptAndSend\(\)[\s\S]*?await sendComposer\(\)/,
    );
    expect(source).toContain(':disabled="!canInsert || stale"');
    expect(source).toContain(':disabled="!canSend || stale"');
  });

  it("offers explicit profile preferences without exposing reasoning", () => {
    expect(source).toContain('value="auto"');
    expect(source).toContain('value="fast"');
    expect(source).toContain('value="deep"');
    expect(source).toContain("fast_grounded_v1");
    expect(source).toContain("deep_grounded_v1");
    expect(source).toContain("clarify_safe_v1");
    expect(source).toContain("draft.regenerateOriginal");
    expect(source).toContain("draft.regenerateDeep");
    expect(source).not.toContain("reasoning_content");
    expect(source).not.toContain("chain-of-thought");
  });

  it("preserves stale composer text until explicit manual conversion", () => {
    expect(pageSource).toContain('v-if="insertedDraftIsStale"');
    expect(pageSource).toMatch(
      /async function sendComposer[\s\S]*?if \(insertedDraftIsStale\.value\)[\s\S]*?return/,
    );
    const conversion = pageSource.match(
      /function convertDraftToManual\(\)[\s\S]*?\n}/,
    )?.[0];
    expect(conversion).toContain("insertedDraftId.value = undefined");
    expect(conversion).not.toContain('composer.value = ""');
  });

  it("reports bounded pilot actions without adding a feedback form", () => {
    expect(source).toContain('{ flush: "post", immediate: true }');
    expect(source).toContain('emit("viewed")');
    expect(source).toContain("draft.dismissReasons");
    expect(source).toContain("DraftDismissalReason[]");
    expect(pageSource).toContain("workbench.recordDraftInserted()");
    expect(pageSource).toContain("workbench.dismissDraft(reason)");
    expect(pageSource).toContain('@viewed="workbench.recordDraftViewed"');
    expect(pageSource).toContain(':dismissed="draftDismissalSubmitted"');
    expect(source).toContain(':disabled="dismissed"');
    expect(pageSource).not.toContain("feedbackText");
  });
});
