import type { OpenClawPluginApi } from "openclaw/plugin-sdk/plugin-entry";
import type { DecisionsApi } from "./decisions-api.js";
import type { DeliveryEngine } from "./delivery.js";

export function registerPromptHook(
  _api: OpenClawPluginApi,
  _deps: { decisions: DecisionsApi; delivery: DeliveryEngine },
): void {}
