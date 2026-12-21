import { launchHeader } from "./format.js";
import { knowledgeRecordPrefix } from "./knowledge.js";
import type { TranscriptItem, TranscriptResult } from "./protocol.js";
import type { Decision } from "./types.js";

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

/** Deferred calls use the sanitized dispatch_action id and a numeric sequence. */
function nestedCall(id: string) {
  const match = /^tool_call:(.+):decision_add:(\d+)$/.exec(id);
  return match && { parent: match[1], index: Number(match[2]) };
}

/** A parent anchor selects the first child; a nested anchor never selects a sibling. */
export function matchesAnchor(call: string, anchor: string) {
  if (call === anchor) return true;
  const child = nestedCall(call);
  if (!child || nestedCall(anchor)) return false;
  return child.parent === sanitizedId(anchor);
}

/** Mirror the host's tool-search-runtime parent id projection. */
function sanitizedId(id: string) {
  return id
    .trim()
    .replace(/[^A-Za-z0-9_.:-]+/g, "_")
    .slice(0, 120);
}

/** Index both the persisted id and the parent visible in sessions.get. */
function decisionCalls(decisions: Decision[]) {
  const direct = new Map(decisions.map((d) => [d.source.toolCallId, d]));
  const children = new Map<string, { decision: Decision; index: number }[]>();
  for (const decision of decisions) {
    const child = nestedCall(decision.source.toolCallId);
    if (!child) continue;
    const group = children.get(child.parent) ?? [];
    group.push({ decision, index: child.index });
    children.set(child.parent, group);
  }
  for (const group of children.values()) group.sort((a, b) => a.index - b.index);
  return (id: string) => {
    const exact = direct.get(id);
    const group = children.get(sanitizedId(id)) ?? [];
    return [...(exact ? [exact] : []), ...group.map(({ decision }) => decision)];
  };
}

/** Strip host context even when a block crosses text parts or ends outside the excerpt. */
function userTextFilter() {
  const endMarkers = new Map([
    ["<<<BEGIN_OPENCLAW_INTERNAL_CONTEXT>>>", "<<<END_OPENCLAW_INTERNAL_CONTEXT>>>"],
    ["[[OPENCLAW_INTERNAL_CONTEXT_BEGIN]]", "[[OPENCLAW_INTERNAL_CONTEXT_END]]"],
    ["OpenClaw runtime context:", "End OpenClaw runtime context."],
  ]);
  const markers =
    /<<<(?:BEGIN|END)_OPENCLAW_INTERNAL_CONTEXT>>>|\[\[OPENCLAW_INTERNAL_CONTEXT_(?:BEGIN|END)\]\]|^OpenClaw runtime context:|End OpenClaw runtime context\./gm;
  const ends: string[] = [];
  return (text: string) => {
    let visible = "";
    let start = 0;
    for (const { 0: marker, index } of text.matchAll(markers)) {
      if (!ends.length) visible += text.slice(start, index);
      const end = endMarkers.get(marker);
      if (end) ends.push(end);
      else if (ends.at(-1) === marker) ends.pop();
      start = index! + marker.length;
    }
    if (!ends.length) visible += text.slice(start);
    return visible
      .replace(/^\s*\[message_id:[^\]\n]+\]\s*$/gim, "")
      .trim()
      .replace(/^\[[^\]\n]*\d{4}-\d\d-\d\d[ T]\d\d:\d\d[^\]\n]*\]\s*/, "");
  };
}

/** Project only conversation text and known decisions, never tool arguments or results. */
export function normalizeTranscript(
  messages: unknown[],
  decisions: Decision[],
  anchorToolCallId?: string,
): TranscriptResult {
  const lookup = decisionCalls(decisions);
  const seenCalls = new Set<string>();
  const emitted = new Set<string>();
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
  function emit(decision: Decision) {
    const { toolCallId } = decision.source;
    seenCalls.add(toolCallId);
    if (emitted.has(toolCallId)) return;
    emitted.add(toolCallId);
    items.push({ kind: "decision", decisionId: decision.id, toolCallId, title: decision.title });
    if (anchorToolCallId && matchesAnchor(toolCallId, anchorToolCallId)) anchorFound = true;
  }
  for (const message of messages) {
    if (!record(message)) continue;
    const { role, timestamp, content, details } = message;
    if (role === "custom" && message.customType === "openclaw.nested-tool.v1") {
      if (
        record(details) &&
        details.toolName === "decision_add" &&
        typeof details.toolCallId === "string"
      ) {
        // Custom events can arrive in completion order, without their parent message.
        const parent = nestedCall(details.toolCallId)?.parent;
        lookup(parent ?? details.toolCallId).forEach(emit);
      }
      continue;
    }
    if (role === "toolResult" || role === "tool") {
      result(message.toolCallId);
      continue;
    }
    if (role !== "user" && role !== "assistant" && role !== "system") continue;
    const time =
      typeof timestamp === "number" && Number.isFinite(timestamp) ? { at: timestamp } : {};
    const parts = typeof content === "string" ? [{ type: "text", text: content }] : content;
    if (!Array.isArray(parts)) continue;
    const filter = role === "user" ? userTextFilter() : undefined;
    for (const part of parts) {
      if (!record(part)) continue;
      if (part.type === "text" && typeof part.text === "string") {
        let text = filter ? filter(part.text) : part.text.trim();
        if (!text) continue;
        const delivery = text.startsWith("Decisions resolved in Decide:");
        if (delivery || text.startsWith(launchHeader)) {
          text = text.split("\n").filter((line) => !line.startsWith(knowledgeRecordPrefix)).join("\n");
        }
        if (delivery) {
          items.push({ kind: "delivery", text, ...time });
        } else if (role !== "system") {
          items.push({ kind: role === "assistant" ? "agent" : "user", text, ...time });
        }
      } else if (role === "assistant" && (part.type === "toolCall" || part.type === "tool_use")) {
        const id = typeof part.id === "string" ? part.id : "";
        if (id) seenCalls.add(id);
        const args = part.arguments ?? part.input;
        const add =
          part.name === "decision_add" ||
          (part.name === "dispatch_action" && record(args) && args.id === "decision_add");
        const matches = id && add ? lookup(id) : [];
        if (matches.length) matches.forEach(emit);
        else gap();
      } else if (part.type === "tool_result") {
        result(part.tool_use_id);
      }
    }
  }
  return { items, anchorFound };
}
