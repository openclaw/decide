# Decide

A decision inbox for OpenClaw. Agents raise decisions that need a person's judgment; the person answers them from one ranked list, and each answer goes back to the session that asked.

Status: prototype. See [SPEC.md](SPEC.md) for the design and [design/mockup.html](design/mockup.html) for the UX mockup it was built from.

## What it adds

- **Agent tools:** `decision_add` (ask, with options and a recommendation), `decision_resolve` (settled in conversation), `decision_update` (report effects or withdraw). Tool guidance is added to the system prompt only when these tools are callable.
- **Decide page:** open and done decisions, ranked by whether an agent is waiting, with a read-only excerpt of the conversation that raised each one. Page state lives in the URL (`p.view`, `p.decision`, `p.conversation`).
- **Session panel and header badge:** see how many decisions are open or blocking in this session. Select the count to open the panel beside the chat. The badge disappears when nothing is waiting for an answer.
- **Inline cards:** answer directly in chat, write your own answer, or undo within four seconds. Settled cards collapse to one line; expand one to review or change your answer.
- **Delivery receipts:** expand a transcript notice to review the answers sent together and what the agent reported doing. The receipt itself never starts a turn.
- **Delivery:** every answer, close, or correction starts a turn or queues a follow-up if the agent is busy. Answers with overlapping 4-second undo windows are sent together. Some options start a new session and notify the session that asked.

## Saving answers to Knowledge

When Knowledge tools are available, the agent that receives your answer saves it as a decision with the original Decide record as evidence. It uses your verified display name or profile ID, never assumes an admin is the owner, and records a close as **closed without answering**, not agreement. Changing an answer corrects the earlier claim or saves the current answer once if no earlier claim exists.

**Saved to Knowledge** appears in the inbox, session panel and inline card when the agent reports a verified save for the current answer. Until Knowledge supports direct plugin saves, this depends on the receiving agent. Without Knowledge tools, Decide still delivers answers normally. When an answer starts a new session, only that session receives the save request. Chat settlements use ordinary conversation memory instead.

## Build and install

Requires OpenClaw 2026.12.14 or newer.

```sh
npm install
npm run build
npm test
openclaw plugins install --link .
openclaw config set plugins.entries.decide.hooks.allowConversationAccess true
```

After backend changes, run `npm run build && openclaw plugins reload decide`. After browser-only changes, rebuild and use **Plugins > Customize UI > Reload plugin UI**.

Native plugins run trusted code in the Gateway and browser; install only code you trust.
