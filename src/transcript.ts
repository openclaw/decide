import type { TranscriptItem, TranscriptResult } from "./protocol.js";
import type { Decision } from "./types.js";

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

export function normalizeTranscript(
  messages: unknown[],
  decisions: Decision[],
  anchorToolCallId?: string,
): TranscriptResult {
  const byCall = new Map(decisions.map((d) => [d.source.toolCallId, d]));
  const seenCalls = new Set<string>();
  const items: TranscriptItem[] = [];
  let anchorFound = false;
  function gap() {
    const last = items.at(-1);
    if (last?.kind === "gap") last.count++;
    else items.push({ kind: "gap", count: 1 });
  }
  function result(id: unknown) {
    if (typeof id !== "string" || !seenCalls.has(id)) gap();
  }
  for (const message of messages) {
    if (!record(message)) continue;
    const { role, timestamp, content } = message;
    if (role === "toolResult" || role === "tool") {
      result(message.toolCallId);
      continue;
    }
    if (role !== "user" && role !== "assistant" && role !== "system") continue;
    const time =
      typeof timestamp === "number" && Number.isFinite(timestamp) ? { at: timestamp } : {};
    const parts = typeof content === "string" ? [{ type: "text", text: content }] : content;
    if (!Array.isArray(parts)) continue;
    for (const part of parts) {
      if (!record(part)) continue;
      if (part.type === "text" && typeof part.text === "string") {
        const text = part.text.trim();
        if (!text) continue;
        if (text.startsWith("Decisions resolved in Decide:")) {
          items.push({ kind: "delivery", text, ...time });
        } else if (role !== "system") {
          items.push({ kind: role === "assistant" ? "agent" : "user", text, ...time });
        }
      } else if (role === "assistant" && (part.type === "toolCall" || part.type === "tool_use")) {
        const id = typeof part.id === "string" ? part.id : "";
        if (id) seenCalls.add(id);
        const decision = part.name === "decision_add" && byCall.get(id);
        if (!decision) {
          gap();
          continue;
        }
        items.push({
          kind: "decision",
          decisionId: decision.id,
          toolCallId: id,
          title: decision.title,
        });
        if (id === anchorToolCallId) anchorFound = true;
      } else if (part.type === "tool_result") {
        result(part.tool_use_id);
      }
    }
  }
  return { items, anchorFound };
}
