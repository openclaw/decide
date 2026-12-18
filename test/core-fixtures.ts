import { createDecisionsWithStore } from "../src/decisions.js";
import { createMemoryStore } from "../src/memory-store.js";
import type { CreateDecisionInput } from "../src/types.js";

export const caller = { agentId: "main", sessionKey: "agent:main:demo", sessionId: "physical" };
export const input: CreateDecisionInput = {
  title: "Where should this go?",
  context: "Two options",
  blocking: true,
  urgency: "normal",
  source: { ...caller, toolCallId: "tc-1" },
  options: [
    { id: "here", label: "Here", recommended: true },
    { id: "there", label: "There" },
  ],
};

export function fixture(capacity?: number) {
  const clock = { time: 1000 };
  const now = () => clock.time;
  const store = createMemoryStore(capacity);
  const decisions = createDecisionsWithStore(store, { now });
  const add = async (
    toolCallId = "tc-1",
    source = caller,
    patch: Partial<CreateDecisionInput> = {},
  ) => (await decisions.create({ ...input, ...patch, source: { ...source, toolCallId } })).decision;
  return { decisions, add, clock, now, store };
}
