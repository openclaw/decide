import type { OpenClawPluginService } from "openclaw/plugin-sdk/plugin-entry";
import type { DecisionsApi } from "./decisions-api.js";

export function createUndoService(_deps: { decisions: DecisionsApi }): OpenClawPluginService {
  return { id: "decide-undo", start: () => {} };
}
