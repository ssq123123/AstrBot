import type { OperatorClient } from "./contracts";
import { DemoOperatorClient } from "./demo-adapter";
import { HttpOperatorClient } from "./http-adapter";

const requestedMode = import.meta.env.VITE_CUSTOMER_SERVICE_ADAPTER;
const adapterMode = requestedMode || (import.meta.env.DEV ? "demo" : "http");

if (adapterMode === "demo" && !import.meta.env.DEV) {
  throw new Error(
    "The Customer Service demo adapter is restricted to development builds.",
  );
}

const operatorClient: OperatorClient =
  adapterMode === "demo" ? new DemoOperatorClient() : new HttpOperatorClient();

export function getOperatorClient() {
  return operatorClient;
}
