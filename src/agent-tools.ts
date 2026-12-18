import type { FeatureHandlers, FeatureInvocationContext } from "openclaw/plugin-sdk/feature-plugin";
import type { contract } from "./contract.js";
import {
  DecisionConflictError,
  DecisionNotFoundError,
  DecisionRuleError,
  DecisionStoreFullError,
  type DecisionsApi,
} from "./decisions-api.js";
import type { DeliveryEngine } from "./delivery.js";
import type { AgentCaller } from "./types.js";

type ToolInvocation = Extract<FeatureInvocationContext, { source: "tool" }>;

async function fromTool<T>(
  context: FeatureInvocationContext,
  invoke: (caller: AgentCaller, invocation: ToolInvocation) => Promise<T>,
): Promise<T> {
  if (context.source !== "tool") {
    throw new Error("Decide agent operations are available only from a tool call.");
  }
  const { agentId, sessionKey, sessionId } = context.tool;
  if (!agentId?.trim() || !sessionKey?.trim() || !sessionId?.trim() || !context.toolCallId?.trim()) {
    throw new Error("Decide requires an agentId, sessionKey, sessionId and toolCallId from the current turn.");
  }
  try {
    return await invoke({ agentId, sessionKey, sessionId }, context);
  } catch (error) {
    if (error instanceof DecisionConflictError) {
      throw new Error(`${error.id} changed. Check its current status before trying again.`);
    }
    if (error instanceof DecisionNotFoundError || error instanceof DecisionRuleError || error instanceof DecisionStoreFullError) {
      throw new Error(error.message);
    }
    throw error;
  }
}

export function createAgentHandlers({ decisions }: {
  decisions: DecisionsApi;
  delivery: DeliveryEngine;
}): FeatureHandlers<typeof contract> {
  return {
    add: (input, context) => fromTool(context, async (caller, { tool, toolCallId }) => {
      const { decision, deduped } = await decisions.create({
        ...input,
        urgency: input.urgency ?? "normal",
        source: { ...caller, toolCallId, ...(tool.runId ? { runId: tool.runId } : {}) },
      });
      return {
        id: decision.id,
        blocking: decision.blocking,
        deduped,
        ...(input.blocking && !decision.blocking
          ? { note: "The session's blocking limit was reached. This decision is advisory; continue your turn." }
          : {}),
      };
    }),
    resolve: ({ id, summary }, context) => fromTool(context, async (caller) => {
      const decision = await decisions.agentResolve(id, caller, summary);
      return { id: decision.id, status: decision.status };
    }),
    update: ({ id, ...patch }, context) => fromTool(context, async (caller) => {
      const decision = await decisions.agentUpdate(id, caller, patch);
      return { id: decision.id, status: decision.status };
    }),
  };
}
