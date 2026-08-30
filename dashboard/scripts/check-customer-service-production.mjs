import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

const assets = join(process.cwd(), "dist", "assets");
const javascript = readdirSync(assets)
  .filter((name) => name.endsWith(".js"))
  .map((name) => readFileSync(join(assets, name), "utf8"))
  .join("\n");

for (const forbidden of [
  "#模拟失败",
  "Demo 渠道主动模拟失败",
  "demo-account",
  "AI 建议基于旧授权版本",
]) {
  if (javascript.includes(forbidden)) {
    throw new Error(
      `production bundle contains Demo send fixture: ${forbidden}`,
    );
  }
}

if (!javascript.includes("/api/operator/v1")) {
  throw new Error("production bundle is missing the real Operator API client");
}

console.log(
  "Production bundle contains no executable Customer Service Demo send path.",
);
