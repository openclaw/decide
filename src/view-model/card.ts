import type { DecisionView } from "../protocol.js";
import { delivery, knowledgeStatus, summary } from "./inbox.js";

export function cardState(d: DecisionView) {
  if (d.status === "open") return { kind: "open" } as const;
  if (d.status === "pending") return { kind: "pending" } as const;
  if (d.status === "withdrawn") return { kind: "receipt", line: `Withdrawn · ${summary(d)}` } as const;
  if (d.answer?.by === "agent") {
    return { kind: "receipt", line: `Settled in chat · ${summary(d)}` } as const;
  }
  const choice = d.status === "closed" ? "Closed without answering" : `You chose ${summary(d)}`;
  const status = d.delivery.state === "sent"
    ? d.delivery.channel === "new-session" ? "Started a new session" : "Sent"
    : delivery(d);
  return { kind: "receipt", line: `${choice} · ${status}${knowledgeStatus(d)}` } as const;
}
