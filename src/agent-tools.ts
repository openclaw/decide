import type { FeatureHandlers } from "openclaw/plugin-sdk/feature-plugin";
import type { contract } from "./contract.js";
import type { DecisionsApi } from "./decisions-api.js";
import type { DeliveryEngine } from "./delivery.js";

export function createAgentHandlers(_deps: {
  decisions: DecisionsApi;
  delivery: DeliveryEngine;
}): FeatureHandlers<typeof contract> {
  const notImplemented = (): never => {
    throw new Error("Decide agent tools are not implemented yet");
  };
  return { add: notImplemented, resolve: notImplemented, update: notImplemented };
}
