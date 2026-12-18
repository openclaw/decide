# Decide: a decision inbox for OpenClaw

Status: v2 · 2026-12-18 · owner: Josh Lehman
Scope: a local-only prototype plugin in `~/Projects/decide`, linked into Josh's gateway (host 2026.12.14). No OpenClaw core changes.
v2 incorporates the gpt-6.3-astra review (delivery, durability, authorization, session identity, session creation) and Josh's answers.

## 1. Summary

Agents increasingly need a person's judgment, but chat gives every request the same weight and buries it in a scrolling conversation. Decide gives decisions their own place: a ranked list of questions from all sessions that need a person, worked through without opening each conversation.

- An agent raises a decision with a tool call. The decision lands in Decide.
- The person answers by picking one of the agent's options or writing their own answer, or closes it without answering.
- The answer goes back to the session that asked. It wakes the session only when the agent is waiting on it.
- Some answers start a new session instead of returning to an existing one.

The design mockup is pinned to the `decide` dashboard tab of the design session.

## 2. Goals and non-goals

Goals

1. One ranked list of open decisions across all sessions.
2. Fast answering: the agent's options, its recommendation pre-selected, keyboard-first.
3. Answers reach the right session at the right time, in order, never duplicated, never steering one another.
4. Enough context to decide without leaving the page: a read-only excerpt of the conversation that raised the decision.
5. Answers can be changed later, including after the agent acted on them.
6. Durable: nothing is lost or sent twice across gateway restarts, plugin reloads, or closed browser tabs.

Non-goals for this prototype

- Rebuilding chat. Decide never contains a message composer or an interactive transcript.
- Knowledge integration, including automations that scan Knowledge for decisions.
- Detecting decisions with a model (phase 2, behind the Decision Assistance Labs flag) and learning from past answers (phase 3).
- Channel notifications.
- Multiple people sharing one inbox (see §10 for the path there).

## 3. Vocabulary

| Term | Meaning |
|---|---|
| Decision | A question raised by an agent that needs a person's judgment. |
| Option | An answer the agent proposes. At most one is recommended. An option can be irreversible, or start a new session. |
| Answer | What the person chose: an option, their own words, or closing without an answer (with an optional reason). |
| Change | Replacing an answer after it was given. Before delivery it replaces silently; after delivery it is sent as a correction. |
| Blocking | The agent stopped and is waiting on this decision. Advisory: it does not suspend anything. |
| Delivery | Getting an answer, close or change to the agent. |
| Effect | Something the agent reports it did because of an answer, bound to that answer's revision. |

## 4. User experience

### 4.1 Decide page

A plugin page with a sidebar entry, in three columns that fill the page:

1. **List.** Two sections, "Agents waiting on you" and "When you have a moment". Each row is the question and one line with the source session and age. Tabs: Open (with a count) and Done.
2. **Decision.** Source and age, the question, the agent's context, the options as a radio list with the recommended one pre-selected, and "Something else" last (opens a text box). Below: Send, and a quiet "Close without answering" link that asks for an optional reason in place.
3. **Conversation.** A read-only excerpt of the session that raised the decision, centered on the decision when it is in range, with "Open the session" at the bottom. If the decision is older than the excerpt, the column says so and offers only "Open the session". Open by default on wide screens, hideable, remembered. On narrow screens it slides over the decision column.

Option details stay short: one line of explanation, "Can't be undone." on irreversible options, "Starts a new session." on options that do.

Irreversible options are never pre-selected and are never sent by Enter alone: choosing one and pressing Send is required.

Resolving shows a plugin-owned Undo strip ("Sending to <session> · Undo") for 4 seconds, with `u` as its shortcut. The next open decision is selected automatically.

Done tab: each decision's answer, who settled it (the person, or the agent from the conversation), delivery state in plain words, and what the agent reported doing. "Change answer" reopens the options with one notice:

- Not delivered yet: "This hasn't been sent yet, so changing it just replaces it."
- Delivered and acted on: "The agent already acted on this: <effect>. Your new answer goes to it as a correction. It will undo what it can and tell you what it can't."
- Delivered, nothing reported: "The agent already has your answer. The change goes to it as a correction."

Keyboard: `j`/`k` move, `1`–`9` choose, `r` own words, Enter send, `c` conversation, `x` close, `u` undo, `?` shortcuts.

Copy rules: no tags or badges in the list, no static hint text next to buttons, no internal IDs except in transcript-facing text where mentioning "D-17" lets the agent settle it in chat.

### 4.2 Session panel

A panel beside the existing session chat, registered with `host.ui.registerPanel`. It lists that session's open decisions with one button per option (irreversible options open the decision on the Decide page instead), and a collapsed "N decided" list. "Open the session" on the Decide page uses `host.ui.openPanel("decide", { sessionKey, agentId })`, which opens the real session with this panel beside it.

### 4.3 Transcript

No custom rendering in the prototype. The `decision_add` tool call appears as an ordinary tool call.

## 5. Data model

```ts
type Decision = {
  id: string;                 // "D-17", from a durable counter
  revision: number;           // compare-and-apply guard; bumps on every change
  source: {
    agentId: string;
    sessionKey: string;
    sessionId: string;        // physical session captured at decision_add
    toolCallId: string;       // dedupe + transcript anchoring
    runId?: string;
  };
  title: string;
  context: string;
  options: Array<{ id: string; label: string; detail?: string; recommended?: boolean; irreversible?: boolean; startsSession?: boolean }>;
  blocking: boolean;          // effective value after the per-session cap
  urgency: "low" | "normal" | "high";
  createdAt: number;
  status: "open" | "pending" | "answered" | "closed" | "withdrawn";
  answer?: Answer;            // current committed answer
  pending?: {                 // the 4-second undo window, durable
    opId: string;
    answer: Answer;
    commitAt: number;
    previous: { status: Decision["status"]; answer?: Answer };
  };
  history: Answer[];          // earlier committed answers, oldest first
  delivery: Delivery;
  effects: Array<{ text: string; ref?: string; at: number; answerRevision: number }>;
  withdrawnReason?: string;
};

type Answer = {
  revision: number;           // answer revision: 1, 2, 3 …
  kind: "option" | "text" | "close";
  optionId?: string;
  text?: string;              // own words, or close reason
  by: "person" | "agent";
  at: number;
};

type Delivery = {
  state: "none" | "queued" | "in-prompt" | "sent" | "uncertain" | "failed" | "undeliverable" | "not-needed";
  channel?: "prompt" | "event" | "new-session";
  answerRevision?: number;    // which answer this delivery carries
  batchId?: string;           // frozen batch the answer went out in
  runId?: string;
  newSessionKey?: string;
  at?: number;
  error?: string;
};
```

Storage: `api.runtime.state.openKeyedStoreV2` with `overflowPolicy: "reject-new"` and a fixed capacity (2,000 decisions in the prototype). Every transition goes through `observe` + `compareAndApply` against `revision`. When the store is full, `decision_add` returns a clear error to the agent and the Decide page shows a banner. Listing uses `entries()`.

## 6. Agent tools

One named `api.registerTool` factory exposes the three operations using their feature-contract schemas. Every handler rejects any invocation whose `source` is not `"tool"`, and takes session identity only from the tool context of the admitted turn. It never re-resolves roles or permissions mid-turn.

`decision_add`: `title`, `context`, `options` (2–6, at most one recommended, recommended never irreversible), `blocking`, optional `urgency`.
- Deduplicated by `toolCallId`: a retried call returns the existing decision.
- At most 3 open blocking decisions per session; extra ones are stored non-blocking, and the result says so.
- Returns the ID and the effective `blocking` value. The description tells the agent: use this only when you need a person's judgment; give real options with your recommendation; if blocking, end your turn after calling it.

`decision_resolve`: `id`, `summary`. For decisions the person settled in the conversation. Only for open decisions whose `source.sessionKey` and `sessionId` match the caller. Records `by: "agent"`, delivery `not-needed`.

`decision_update`: `id` and any of `effects` (to add, bound to the current answer revision), `context` (open decisions only), `withdraw` with a reason. Same same-session restriction.

### 6.1 System guidance

OpenClaw adds the factory’s `promptGuidance` to the system prompt when at least one of the three tools is callable, including through Tool Search. The guidance explains how to use Decide: when to raise a decision (a real choice, an irreversible or costly step, a preference the agent can't infer) instead of asking in chat; options with a recommendation and irreversible options marked; blocking only when the agent can't proceed, then end the turn; settle decisions answered in conversation with `decision_resolve`; report effects and withdraw stale decisions with `decision_update`; treat changed answers as corrections. The text is identical every turn so it stays prompt-cache friendly. OpenClaw omits it when none of the tools is callable.

## 7. Lifecycle

```
open ─answer─▶ pending ─commit (4s or "now")─▶ answered / closed ─deliver─▶ …
  ▲              │
  └──── undo ────┘   (undo is rejected once commitAt has passed, even if the timer has not fired)

answered/closed ─change─▶ pending ─commit─▶ answered/closed  (previous answer moves to history)
open ─decision_resolve─▶ answered (by agent)
open/pending ─decision_update withdraw, or source session reset/deleted─▶ withdrawn
```

- The pending window is stored on the decision (`pending`), with the previous state, so Undo restores exactly what was there, including a previous committed answer during a change.
- Committing writes the answer, moves the old answer to `history`, and sets `delivery` to `queued` in the same compare-and-apply, so there is no gap between "answered" and "needs delivery".
- A service timer commits overdue pending answers. On service start, the plugin commits anything whose `commitAt` has passed and resumes unfinished deliveries. Timers and subscriptions are disposed on service stop.
- Two tabs answering at once: the second gets a conflict and reloads.

## 8. Delivery

Per session, deliveries are serialized: one dispatch at a time per physical session.

**Passive (non-blocking) answers** never start a turn. The `before_prompt_build` hook adds them to the session's next turn from Decide's own store, under a heading like "Decisions resolved in Decide", and marks each `in-prompt` with that turn's `runId` and a frozen `batchId`. If that turn fails before the model runs, delivery becomes `uncertain` and the answer is offered again on the next turn. The same hook also lists the session's open decisions (ID and question), so the agent can recognize when the conversation settles one.

**Blocking answers and corrections** (a change to an answer that was already delivered) start a turn now: `api.runtime.system.captureSessionEventTarget(agentId, sessionKey)`, then `enqueueSessionEvent()` with `expectedTarget`, `presentation: "internal"`, and `idempotencyKey: "decide:<batchId>"`. The event text is the frozen batch, which carries every queued answer for that session, passive ones included, in commit order. `receipt.accepted` marks the batch `sent`, and `receipt.settled` with failure or cancellation marks it `failed` and requeues it. Internal presentation means the turn does not post to a channel, and the queued work runs as a follow-up, not as a steer of a running turn.

**Session identity.** Before dispatch, the captured target's physical session must match `source.sessionId`. If the session was reset or deleted, open and pending decisions are withdrawn and answered ones become `undeliverable`. Nothing ever creates a missing source session.

**Starting a new session** (options with `startsSession`): after commit, `enqueueSessionEvent({ agentId, sessionKey: "agent:<agentId>:decide-<decisionId>", createIfMissing: true, idempotencyKey })`. This is fresh, person-authorized work, so it uses ordinary (not internal) presentation and creates an ordinary session for the agent with its normal tools and model. `createSessionEntry` is not used: it creates sessions owned by a plugin harness, CLI or ACP backend, which would run on Decide's own runtime instead of the agent's.

**Message format** (both channels):

```
Decisions resolved in Decide:
- D-17 "Quarantine the flaky gateway-restart.e2e test?" → Quarantine it and file an issue
- D-16 "Show superseded claims in recall by default?" → closed without an answer: "not worth it yet"
- D-12 changed: was "All configured channels", now "Owner's primary channel only". You already did: Wrote the config schema with all channels as the default. Undo what you can and say what you can't.
Report what you did with decision_update.
```

Answer and reason text from the person is quoted data. Agent-supplied text shown in Decide is untrusted display text.

## 9. Conversation excerpt

A gateway method `decide.transcript` calls `api.runtime.subagent.getSessionMessages({ sessionKey, limit: 200 })` inside the person's request, so it runs with their permissions. The plugin keeps user text, agent text and Decide tool calls; other tool activity collapses into a single "…" line. The excerpt is anchored on the decision's `toolCallId`. No live updates in the prototype: the column reloads when a Decide change event arrives for that session or when the decision is reselected.

## 10. Authorization

Prototype: Decide is for the gateway owner only.

- Human operations are plugin gateway methods (`decide.list`, `decide.get`, `decide.answer`, `decide.undo`, `decide.commitNow`, `decide.change`, `decide.transcript`) registered with `scope: "operator.admin"`. The browser calls them with `host.request`.
- Agent operations are feature-contract tools that reject non-tool sources and are confined to the caller's own session.
- Feature events carry no content: `changed { revision, sessionKey? }`. The page refetches.

Path to multiplayer, not built now: register the per-decision human methods with `sessionAccess: { mode: "write" }` (available in 2026.12.14), so the gateway checks that the person may act on that decision's session. Use session-scoped read methods (#222619, still open) for listing and transcripts, and record the answering person's `requesterProfile`. Permission checks happen when a request is admitted, never re-resolved during an already-admitted turn.

## 11. Ranking

Blocking first. Then urgency (high, normal, low), then age, oldest first. Ranking reasons are never shown.

## 12. Build and run

- Repo: `~/Projects/decide` (scaffolded with `openclaw plugins init decide --type feature`; starter composer replacement removed).
- `npm run build` (TypeScript + `openclaw plugins build`), `npm test` (Node's built-in test runner on TypeScript sources).
- Install once with `openclaw plugins install --link ~/Projects/decide`, enable it, and grant conversation access: `plugins.entries.decide.hooks.allowConversationAccess: true` (needed by `before_prompt_build` for non-bundled plugins).
- After backend changes: `npm run build && openclaw plugins reload decide`. After browser-only changes: rebuild, then Plugins → Customize UI → Reload plugin UI.

## 13. Milestones

1. Foundations: types, contract, store, lifecycle, gateway methods, page with list and decision columns.
2. Delivery: prompt hook, internal session events, session identity checks, restart recovery.
3. Conversation excerpt and session panel.
4. Change answer, effects, `decision_resolve` from the conversation, new-session options.
5. End-to-end check on the live gateway, then an Astra review.

## 14. Testing

- Unit: lifecycle transitions (answer, undo before and after the deadline, commit, change before and after delivery, withdraw, agent resolve), compare-and-apply conflicts, toolCallId dedupe, blocking cap, ranking, batch freezing and ordering, message formatting, transcript filtering.
- Recovery: restart with an overdue pending answer; reload mid-dispatch; a failed event settlement requeues; a reset source session withdraws and marks undeliverable.
- Authorization: agent ops from a session action are rejected; an agent cannot resolve or update another session's decision.
- End to end on the gateway: a blocking decision answered in Decide wakes the session with the answer; three passive answers arrive together on the next turn; a new-session option creates a normal session.

## 15. Open questions

1. Does `enqueueSessionEvent` work from a background service timer (no request scope) for internal events, and for `createIfMissing`? To be proven in milestone 2; the fallback for new sessions is committing from the page's own request.
2. Exact way to read a captured target's physical session ID for the identity check.
3. Whether `before_prompt_build` exposes the `runId` and a failure signal, or delivery tracking needs `agent_turn_prepare` plus the lifecycle event subscription.
