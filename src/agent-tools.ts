import type { FeatureHandlers, FeatureInvocationContext } from "openclaw/plugin-sdk/feature-plugin";
import type { AnyAgentTool, OpenClawPluginApi } from "openclaw/plugin-sdk/plugin-entry";
import { jsonResult } from "openclaw/plugin-sdk/tool-results";
import { Type, type Static, type TSchema } from "typebox";
import { Check, Errors } from "typebox/value";
import { contract } from "./contract.js";
import {
  DecisionConflictError,
  DecisionNotFoundError,
  DecisionRuleError,
  DecisionStoreFullError,
  type DecisionsApi,
} from "./decisions-api.js";
import type { DeliveryEngine } from "./delivery.js";
import { decisionCard } from "./protocol.js";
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

const promptGuidance = `Decide is a decision inbox. When you need the person’s judgment on a real choice, a costly or irreversible step, or a preference you can’t infer, call decision_add instead of asking in chat and waiting. Give 2–6 concrete options. Mark your recommendation. Mark options you can’t undo as irreversible and never recommend them.
Set blocking to true only if you can’t make progress without the answer. If the tool confirms blocking, end your turn. Otherwise, keep working. Either way, the answer arrives as a new message.
Don’t raise decisions for things you can decide yourself, routine confirmations, or questions the person is answering live here. If they settle an open decision in conversation, call decision_resolve. Use decision_update to report what you did after acting on an answer (effects) or withdraw decisions that no longer matter. Treat a changed answer as a correction: undo what you can and say what you can’t.`;

function describe<T extends TSchema>(
  name: string,
  label: string,
  operation: { description: string; input: T; output: TSchema },
) {
  return { name, label, description: operation.description, parameters: operation.input, outputSchema: operation.output };
}

const { add, resolve, update } = contract.operations;
// Tool Search validates details, including the invocation the host binds after execute.
const cardDetails = Type.Object({
  pluginInlineView: Type.Object({
    pluginId: Type.Literal(contract.pluginId), viewId: Type.Literal(decisionCard.id),
    version: Type.Literal(decisionCard.version), summary: Type.String(),
    payload: Type.Object({ id: Type.String({ pattern: "^D-[0-9]+$" }) }, { additionalProperties: false }),
  }),
  pluginInlineViewInvocation: Type.Optional(Type.Object({
    pluginId: Type.Literal(contract.pluginId), toolName: Type.String(), toolCallId: Type.String(),
  })),
}, { additionalProperties: false });

function addSummary({ id, blocking, deduped, note }: Static<typeof add.output>) {
  return [
    `${id} · blocking: ${blocking} · deduped: ${deduped}.`,
    note,
    blocking ? "End your turn." : "Keep working.",
    "The answer arrives as a new message.",
  ].filter(Boolean).join(" ");
}

export const agentTools = {
  add: describe("decision_add", "Ask for a decision", { ...add, output: cardDetails }),
  resolve: describe("decision_resolve", "Settle a decision", resolve),
  update: describe("decision_update", "Update a decision", update),
};

export function registerAgentTools(api: OpenClawPluginApi, handlers: FeatureHandlers<typeof contract>) {
  const names = Object.values(agentTools).map(({ name }) => name);
  api.registerTool((tool) => {
    function bind<T extends TSchema, R>(
      definition: ReturnType<typeof describe<T>>,
      handle: (input: Static<T>, context: FeatureInvocationContext) => R | Promise<R>,
      present: (result: R) => Awaited<ReturnType<AnyAgentTool["execute"]>> = jsonResult,
    ): AnyAgentTool {
      const { name, parameters, outputSchema } = definition;
      return {
        ...definition,
        async execute(toolCallId, input, signal, onUpdate) {
          signal?.throwIfAborted();
          if (!Check(parameters, input)) {
            const [error] = Errors(parameters, input);
            const path = error.instancePath || "input";
            const reason = error.keyword === "boolean" ? "unexpected field" : error.message;
            throw new Error(`Invalid ${name} input: ${path}: ${reason}`);
          }
          const result = await handle(input, {
            api, source: "tool", tool, toolCallId, signal, onUpdate,
          });
          signal?.throwIfAborted();
          const response = present(result);
          if (!Check(outputSchema, response.details)) throw new Error(`Invalid ${name} result`);
          return response;
        },
      };
    }
    return [
      bind(agentTools.add, handlers.add, (result) => {
        if (!Check(add.output, result)) throw new Error("Invalid decision_add result");
        return api.inlineView(decisionCard.id, { id: result.id }, {
          version: decisionCard.version, summary: addSummary(result),
        });
      }),
      bind(agentTools.resolve, handlers.resolve),
      bind(agentTools.update, handlers.update),
    ];
  }, { names, promptGuidance });
}
