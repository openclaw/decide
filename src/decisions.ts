import type { OpenClawPluginApi } from "openclaw/plugin-sdk/plugin-entry";
import type { DecisionsApi } from "./decisions-api.js";

export function createDecisions(_api: OpenClawPluginApi): DecisionsApi {
  const notImplemented = async (): Promise<never> => {
    throw new Error("Decide store is not implemented yet");
  };
  return {
    create: notImplemented,
    get: notImplemented,
    list: notImplemented,
    answer: notImplemented,
    undo: notImplemented,
    commit: notImplemented,
    commitOverdue: notImplemented,
    agentResolve: notImplemented,
    agentUpdate: notImplemented,
    retireSession: notImplemented,
    setDelivery: notImplemented,
    onChange: () => () => {},
  };
}
