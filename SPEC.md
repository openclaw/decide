# Decide: a decision inbox for OpenClaw

Status: v2 · 2026-12-18 · owner: Josh Lehman
Scope: a local-only prototype plugin in `~/Projects/decide`, linked into Josh's gateway (host 2026.12.14). No OpenClaw core changes.
v2 incorporates the gpt-6.3-astra review (delivery, durability, authorization, session identity, session creation) and Josh's answers.

## 1. Summary

Agents increasingly need a person's judgment, but chat gives every request the same weight and buries it in a scrolling conversation. Decide gives decisions their own place: a ranked list of questions from all sessions that need a person, worked through without opening each conversation.

- An agent raises a decision with a tool call. The decision lands in Decide.
- The person answers by picking one of the agent's options or writing their own answer, or closes it without answering.
- Every answer, close or correction wakes the session that asked, or queues a follow-up if the agent is busy.
- Some answers start a new session. The session that asked gets a notice that the work continues there.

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
- Direct unattended Knowledge writes and automations that scan Knowledge for decisions.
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
| Blocking | The agent should end its turn and wait. Otherwise it keeps working. This flag does not suspend a run or change delivery. |
| Delivery | An internal message that starts a turn or queues a follow-up. Several answers can share one message. |
| Effect | Something the agent reports it did because of an answer, bound to that answer's revision. |

## 4. User experience

### 4.0 Links in text

Wherever Decide shows text written by an agent or a person (context, option details, answers, reported effects, receipts and conversation excerpts), absolute `http`/`https` URLs and Markdown links (`[label](url)`) become links that open in a new tab. Trailing sentence punctuation and unmatched closing brackets stay outside a bare URL. Other schemes stay plain text. Option details inside answer buttons stay plain, because a link can't sit inside a button.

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

### 4.2 Session panel and header badge

A panel beside the existing session chat, registered with `host.ui.registerPanel`. It lists that session's open decisions with one button per option (irreversible options open the decision on the Decide page instead), and a collapsed "N decided" list. "Open the session" on the Decide page uses `host.ui.openPanel("decide", { sessionKey, agentId })`, which opens the real session with this panel beside it.

A `session-header` accessory shows this session’s open decisions as a quiet button: “2 open · 1 blocking” or “1 open” when none are blocking. It renders nothing at zero. Only `open` rows matching both `sessionKey` and `agentId` count; a pending answer disappears from the count during Undo and returns if undone. The button’s accessible name includes the counts and says it opens Decide. Activating it opens the panel for that same session, including in a split view.

Mounting reads the session’s open list without changing it. The badge uses the same change events and connection lifecycle as the panel and inline cards. In a normal narrow chat pane, OpenClaw places accessories below the title bar, not inside its row of controls. Compact and subagent-reader panes omit the normal header slot.

### 4.3 Inline decision card

`decision_add` returns a version 1 `decision-card` inline view with just `{ id }`. The host binds the actual tool invocation, including a nested Tool Search call. The agent and text-only clients get a summary with the ID, effective blocking flag, dedupe flag, any cap downgrade, whether to stop or keep working, and how the answer will arrive. The tool output schema describes the inline details, including optional host-bound invocation metadata; the feature handler returns the structured domain result.

Mounting or scrolling back into history reads `decide.get` for the source session and exact tool call. The card follows the same change events, connection lifecycle and revision guards as the page and panel. Mounting never submits an answer.

- **Open:** question, context and option buttons, with recommendation, irreversible and new-session marks. Safe options answer directly. Irreversible choices require explicit Send in the shared editor. “Answer in my own words” opens that editor with the text box focused. Closing allows an optional reason.
- **Pending:** the same four-second Undo and Send now strip, including after a remount. Undo restores the previous state.
- **Answered, closed, withdrawn or settled in chat:** one expandable line with the outcome. Expand for the details, effects, and Change answer when allowed. A change uses the existing `decide.answer` correction path, not a second decision.

### 4.4 Transcript delivery receipts

After a source event completes with execution confirmed, Decide posts one transcript-only `decision-receipt` notice (version 1). This includes the source notification of a launched session, not the launch itself. The notice says “You answered D-16, D-15, D-17 in Decide.” Its data contains only ordered `{ id, answerRevision }` references from the frozen batch. The idempotency key is the event key plus `:receipt`. Posting uses the generation checked before enqueue, omits both `deliver` and `systemEvent`, and is best effort: failures are logged and dropped, never changing delivery or starting a turn.

The host mounts the disclosure only on expansion. `decide.receipt` checks the source agent and session and reads the named committed answers, including earlier revisions after a correction. Only effects for that revision appear, refreshed on change. Closing disposes the view and its subscriptions. Without a permitted renderer the text remains.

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
  person?: { profileId: string; displayName?: string }; // snapshot at decide.answer
  at: number;
  committedAt?: number;      // orders person answers, including Send now
};

type DispatchState = {
  state: "none" | "queued" | "in-prompt" | "sent" | "uncertain" | "failed" | "undeliverable" | "not-needed";
  channel?: "prompt" | "event" | "new-session"; // prompt and in-prompt are legacy only
  answerRevision?: number;    // which answer this delivery carries
  batchId?: string;           // frozen batch the answer went out in
  journalSlot?: number;       // reusable source-local slot for this batch
  awaitingSettlement?: boolean; // admitted, queued or running
  runId?: string;
  newSessionKey?: string;
  at?: number;
  error?: string;
};

type Delivery = DispatchState & {
  sourceNotice?: DispatchState; // independent receipt for a new-session notice
  sourceNotified?: boolean;
  sourceRetired?: boolean;
};
```

Storage: `api.runtime.state.openKeyedStoreV2` with `overflowPolicy: "reject-new"` and a fixed capacity (2,000 decisions in the prototype). Every transition goes through `observe` + `compareAndApply` against `revision`. When the store is full, `decision_add` returns a clear error to the agent and the Decide page shows a banner. Listing uses `entries()`.

## 6. Agent tools

One named `api.registerTool` factory exposes the three operations using their feature-contract schemas. Every handler rejects any invocation whose `source` is not `"tool"`, and takes session identity only from the tool context of the admitted turn. It never re-resolves roles or permissions mid-turn.

`decision_add`: `title`, `context`, `options` (2–6, at most one recommended, recommended never irreversible), `blocking`, optional `urgency`.
- Deduplicated by `toolCallId`: a retried call returns the existing decision.
- At most 3 open blocking decisions per session; extra ones are stored non-blocking, and the result says so.
- Returns the inline reference and summary described in §4.3. The description tells the agent: use this only when you need a person's judgment; give real options with your recommendation; if blocking, end your turn after calling it.

`decision_resolve`: `id`, `summary`. For decisions the person settled in the conversation. Only for open decisions whose `source.sessionKey` and `sessionId` match the caller. Records `by: "agent"`, delivery `not-needed`.

`decision_update`: `id` and any of `effects` (bound to the current answer revision except for explicit Knowledge save references, §8.1), `context` (open decisions only), `withdraw` with a reason. Only the source session can update a decision, except for the narrow launch receipt in §8.1.

### 6.1 System guidance

OpenClaw adds the factory’s `promptGuidance` to the system prompt when at least one of the three tools is callable, including through Tool Search. The guidance explains how to use Decide: when to raise a decision (a real choice, an irreversible or costly step, a preference the agent can't infer) instead of asking in chat; options with a recommendation and irreversible options marked; blocking only when the agent can't proceed, then end the turn; otherwise keep working, with the answer arriving as a new message either way; settle decisions answered in conversation with `decision_resolve`; report effects and withdraw stale decisions with `decision_update`; treat changed answers as corrections. The text is identical every turn so it stays prompt-cache friendly. OpenClaw omits it when none of the tools is callable.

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

**Every committed person action gets a turn.** An option, a written answer, a close (with or without a reason), or a correction starts a turn on an idle session. On a busy session the message queues as a follow-up, never as a steer. This applies whether or not the decision was blocking. `decision_resolve` records an answer already given in conversation and sends nothing.

**Batching.** The V2 service scheduler serializes **admission**, not turn completion, per source session. A launch targets an independent session and bypasses a source admission, retry or pending Undo window. Its notification goes through normal source ordering. Before sending a new internal batch, Decide waits for pending answers and edits in that physical session to commit, be undone, or be withdrawn. It waits at most 10 seconds from the oldest queued commit, even across restarts. At the cap, only committed answers go out. Each batch is in commit order, up to the host limit of 100 comparison conditions. Frozen source dispatches resume separately with their original members and payload, in durable admission sequence. Answer timestamps order members within a batch, never the replay of distinct batches: a later batch can contain a notice for an earlier launch. Each journal entry carries its source identity until terminal settlement. This ownership survives correction of every member, so a superseded batch still retries or replays with its original key and payload even if the correction already succeeded. Only rows still pointing at that batch and answer revision receive delivery updates. A guarded delete frees the slot for any session after settlement or retirement; a late result cannot release a newer owner. One durable admission counter, separate from dispatch payloads, keeps each source’s sequence increasing across deletion and restart. It may skip numbers and needs no per-session cleanup. On startup, Decide preserves the highest retained sequence before reclaiming terminal records. Slot zero is the source key’s original journal entry.

**Internal events.** Decide calls `api.runtime.system.captureSessionEventTarget(agentId, sessionKey)` and `enqueueSessionEvent()` with `expectedTarget`, `presentation: "internal"` and `idempotencyKey: "decide:<batchId>"`. Before enqueueing, it saves the exact message and key against all member revisions. Internal events do not post to a channel. `receipt.accepted` means the host took responsibility for the input, not that the agent acted. It releases the next source admission, including a correction. OpenClaw uses follow-up mode and appends ordinary follow-ups to the session mailbox in order. The inbox says “Queued or running in the agent’s session” until completion; acceptance does not distinguish those cases. The service tracks and joins each settlement separately, aborting outstanding work on shutdown or session retirement. Decide marks a batch `sent` only after completed settlement with execution confirmed. Transient failures and cancellations retry with the same key. A session explicitly rejected as archived becomes `undeliverable` with a reason, not a repeating retry. Decide never restores it. If the failed event was a source notification, the successful launch remains sent. Retry timers are batch-specific and never pause other sessions. A replay that confirms only prior input stays `uncertain`.

**Prompts and migration.** `before_prompt_build` lists only open decisions (ID and question) so the agent can recognize a choice settled in chat. On startup, queued answers, uncertain prompt deliveries and abandoned prompt claims go through the event path. A matching live legacy run can finish its claim; unsuccessful settlement releases it for event delivery. The host clears run context when a turn yields, so a released claim may already have been seen: these answers are sent once more, marked as possibly repeated, and the agent is told not to redo work it already did. Already sent answers are never injected or sent again.

**Session identity.** Before dispatch, the captured target's physical session must match `source.sessionId`. If the session was reset or deleted, open and pending decisions are withdrawn and answered ones become `undeliverable`. Nothing ever creates a missing source session.

**Starting a new session** (options with `startsSession`): after commit, `enqueueSessionEvent({ agentId, sessionKey: "agent:<agentId>:decide-<decisionId>", createIfMissing: true, idempotencyKey })`. This is fresh, person-authorized work, so it uses ordinary (not internal) presentation and creates an ordinary session for the agent with its normal tools and model. `createSessionEntry` is not used: it creates sessions owned by a plugin harness, CLI or ACP backend, which would run on Decide's own runtime instead of the agent's.

Once the new session starts successfully, the asking session gets a notice in its next internal batch, or a turn just for that notice if nothing else is queued. Retrying the notice cannot restart the new session.

**Internal message format** (Knowledge records omitted here; see §8.1):

```
Decisions resolved in Decide:
- D-17 "Quarantine the flaky gateway-restart.e2e test?" → Quarantine it and file an issue
- D-16 "Show superseded claims in recall by default?" → closed without an answer: "not worth it yet"
- D-12 changed: was "All configured channels", now "Owner's primary channel only". You already did: Wrote the config schema with all channels as the default. Undo what you can and say what you can't.
Report what you did with decision_update.
```

Answer and reason text from the person is quoted data. Agent-supplied text shown in Decide is untrusted display text.

### 8.1 Knowledge

This is an interim agent workflow. Replace the event handoff and its static prompt guidance with direct saving once Knowledge supports unattended plugin writes. Decide never writes to a vault itself.

- At `decide.answer`, snapshot `getGatewayRequestAuthorityV1().personProfileId` and the matching authenticated client profile’s display name. Neither request parameters nor `operator.admin` identify a person. Commit preserves that snapshot in the answer and its history. Undo discards the pending snapshot. Attribute the claim to `<display name> via Decide`, falling back to the profile ID, or `Unidentified person via Decide` if no person is verified. Existing rows remain valid.
- Before the final reporting line, the frozen internal event includes one `Knowledge record: <JSON>` line per person answer. It contains the decision ID, answer revision, committed timestamp (answer time on legacy rows), attribution, question, short context, options, selected option or verbatim committed text, and claim. A close is **closed without answering**, with the reason if given. The claim is capped at 2,048 characters and marks truncation. The JSON retains the full committed answer or close reason. Upload large records in sequential chunks of at most 48 KiB decoded bytes with one request UUID; Knowledge imposes no total attachment size limit. Conversation excerpts omit these machine-readable lines. `decision_resolve` requests no save. When an answer launches a session, only the destination’s first message carries the record. The source notification never does.
- The receiving agent looks for an active claim by reported reference, falling back to `knowledge_grep` for the decision ID. It retains the exact JSON via `knowledge_attach` and cites the returned evidence in `knowledge_create_claim` with `claim_kind: decision`, `assertion_origin: source` and the supplied attribution. A changed answer carries `replacesRevision` and, only if available at admission, `priorClaimRef`. Correct an existing active claim with `knowledge_correct` and a full replacement. If no prior claim exists, create the current revision once, even on a correction. Do not duplicate a saved revision. Skip silently when Knowledge tools are unavailable.
- After verification the agent calls `decision_update` with an effect `{text: "Saved to Knowledge", ref: "knowledge:<claimId>@r<answerRevision>"}`. Use the replacement claim ID after a correction. A launched session may report only one Knowledge effect for the launching revision per call, with matching agent ID, destination key and reserved physical session ID. It cannot change the decision or report other effects. Late reports bind to the referenced committed revision, not the latest answer. The inbox, session panel and card show **Saved to Knowledge** only for the current revision. This is a report, not a live vault lookup or an action to undo.

## 9. Conversation excerpt

A gateway method `decide.transcript` calls `api.runtime.subagent.getSessionMessages({ sessionKey, limit: 200 })` inside the person's request, so it runs with their permissions. The plugin keeps user text, agent text and Decide tool calls; other tool activity collapses into a single "…" line. The excerpt is anchored on the decision's `toolCallId`. No live updates in the prototype: the column reloads when a Decide change event arrives for that session or when the decision is reselected.

## 10. Authorization

Prototype: Decide is for the gateway owner only.

- Human operations are plugin gateway methods (`decide.list`, `decide.get`, `decide.receipt`, `decide.answer`, `decide.undo`, `decide.commitNow`, `decide.transcript`) registered with `scope: "operator.admin"`. The browser calls them with `host.request`.
- Agent operations are feature-contract tools that reject non-tool sources and are confined to the caller’s own session, except for a destination’s launch save receipt (§8.1).
- Feature events carry no content: `changed { revision, sessionKey? }`. The page refetches.

Path to multiplayer, not built now: register the per-decision human methods with `sessionAccess: { mode: "write" }` (available in 2026.12.14), so the gateway checks that the person may act on that decision's session. Use session-scoped read methods (#222619, still open) for listing and transcripts, and keep the answering person’s profile snapshot separate from those access checks. Permission checks happen when a request is admitted, never re-resolved during an already-admitted turn.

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
- End to end on the gateway: blocking and non-blocking answers wake an idle session; three overlapping answers arrive in one follow-up without steering a busy agent; a new-session option creates a normal session and notifies the source.

## 15. Open questions

1. Does `enqueueSessionEvent` work from a background service timer (no request scope) for internal events, and for `createIfMissing`? To be proven in milestone 2; the fallback for new sessions is committing from the page's own request.
2. Exact way to read a captured target's physical session ID for the identity check.
