import type { OpenClawPluginApi, OpenClawPluginService } from "openclaw/plugin-sdk/plugin-entry";
import type { DecisionsApi } from "./decisions-api.js";

export type DeliveryEngine = {
  service: OpenClawPluginService;
  kick(sessionKey: string): void;
};

export function createDelivery(_api: OpenClawPluginApi, _deps: { decisions: DecisionsApi }): DeliveryEngine {
  return { service: { id: "decide-delivery", start: () => {} }, kick: () => {} };
}
