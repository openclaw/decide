import { getGatewayRequestAuthorityV1 } from "openclaw/plugin-sdk/gateway-request-authority";
import type { OpenClawPluginApi } from "openclaw/plugin-sdk/plugin-entry";
import { Type, type Static, type TSchema } from "typebox";
import { Check } from "typebox/value";
import {
  DecisionConflictError,
  DecisionNotFoundError,
  DecisionRuleError,
  type DecisionsApi,
} from "./decisions-api.js";
import { answerSummary } from "./format.js";
import { DecideMethods, humanScope, type AnswerResult, type GetResult, type ReceiptItem } from "./protocol.js";
import { decisionList } from "./ranking.js";
import { readSessionTitles } from "./session-title.js";
import { normalizeTranscript } from "./transcript.js";

type GatewayHandler = Parameters<OpenClawPluginApi["registerGatewayMethod"]>[1];
type Client = Parameters<GatewayHandler>[0]["client"];

const strict = { additionalProperties: false };
const nonblank = Type.String({ pattern: "\\S" });
const id = Type.String({ pattern: "^D-[0-9]+$" });
const get = Type.Object({
  id,
  source: Type.Optional(Type.Object({
    sessionKey: nonblank, agentId: Type.Optional(nonblank), toolCallId: nonblank,
  }, strict)),
}, strict);
const receipt = Type.Object({
  sessionKey: nonblank,
  agentId: nonblank,
  members: Type.Array(Type.Object({ id, answerRevision: Type.Integer({ minimum: 1 }) }, strict), {
    minItems: 1, maxItems: 100,
  }),
}, strict);
const op = Type.Object({ id, opId: nonblank }, strict);
const answer = Type.Object(
  {
    id,
    expectedRevision: Type.Integer({ minimum: 1 }),
    answer: Type.Union([
      Type.Object({ kind: Type.Literal("option"), optionId: nonblank }, strict),
      Type.Object({ kind: Type.Literal("text"), text: nonblank }, strict),
      Type.Object({ kind: Type.Literal("close"), text: Type.Optional(Type.String()) }, strict),
    ]),
  },
  strict,
);
const list = Type.Object(
  {
    view: Type.Union([Type.Literal("open"), Type.Literal("done")]),
    sessionKey: Type.Optional(nonblank),
  },
  strict,
);
const transcript = Type.Object(
  {
    agentId: nonblank,
    sessionKey: nonblank,
    anchorToolCallId: Type.Optional(nonblank),
  },
  strict,
);

export function registerGatewayMethods(
  api: OpenClawPluginApi,
  { decisions }: { decisions: DecisionsApi },
  readPersonProfileId = () => getGatewayRequestAuthorityV1()?.personProfileId,
): void {
  function register<T extends TSchema>(
    method: string,
    schema: T,
    handle: (params: Static<T>, client: Client) => Promise<unknown>,
  ) {
    api.registerGatewayMethod(
      method,
      async ({ params, respond, client }) => {
        try {
          if (!Check(schema, params))
            throw new DecisionRuleError(`Invalid parameters for ${method}`);
          respond(true, await handle(params, client));
        } catch (error) {
          const code =
            error instanceof DecisionNotFoundError
              ? "NOT_FOUND"
              : error instanceof DecisionConflictError
                ? "CONFLICT"
                : "INVALID_REQUEST";
          const message =
            error instanceof DecisionRuleError ||
            error instanceof DecisionNotFoundError ||
            error instanceof DecisionConflictError
              ? error.message
              : `Could not complete ${method}`;
          respond(false, undefined, { code, message });
        }
      },
      { scope: humanScope },
    );
  }

  register(DecideMethods.list, list, async (params) => {
    const result = decisionList(await decisions.list(), params);
    const title = await readSessionTitles(api, result.decisions.map((d) => d.source));
    return {
      ...result,
      decisions: result.decisions.map((d) => ({ ...d, sessionTitle: title(d.source) })),
    };
  });
  register(DecideMethods.get, get, async ({ id, source }): Promise<GetResult> => {
    const decision = await decisions.get(id);
    if (!decision || (source && (
      source.sessionKey !== decision.source.sessionKey ||
      (source.agentId && source.agentId !== decision.source.agentId) ||
      source.toolCallId !== decision.source.toolCallId
    ))) throw new DecisionNotFoundError(id);
    const title = await readSessionTitles(api, [decision.source]);
    return { decision: { ...decision, sessionTitle: title(decision.source) } };
  });
  register(DecideMethods.receipt, receipt, async ({ sessionKey, agentId, members }): Promise<ReceiptItem[]> => {
    const rows = await Promise.all(members.map(({ id }) => decisions.get(id)));
    return members.map(({ id, answerRevision }, index) => {
      const d = rows[index];
      if (!d || d.source.sessionKey !== sessionKey || d.source.agentId !== agentId ||
          d.source.sessionId !== rows[0]?.source.sessionId) throw new DecisionNotFoundError(id);
      const answer = d.answer?.revision === answerRevision
        ? d.answer : d.history.find((a) => a.revision === answerRevision);
      if (answer?.by !== "person") throw new DecisionNotFoundError(id);
      return {
        id, title: d.title, answer: answerSummary(d.options, answer),
        effects: d.effects.filter((e) => e.answerRevision === answerRevision).map((e) => e.text),
      };
    });
  });
  register(
    DecideMethods.answer,
    answer,
    async ({ id, expectedRevision, answer }, client): Promise<AnswerResult> => {
      const profileId = readPersonProfileId();
      const profile = client?.authenticatedUserProfile;
      const displayName = profile && profile.profileId === profileId ? profile.displayName?.trim() : undefined;
      const person = profileId ? { profileId, ...(displayName ? { displayName } : {}) } : undefined;
      const decision = await decisions.answer(id, expectedRevision, answer, person);
      const { opId, commitAt } = decision.pending!;
      return { decision, opId, commitAt };
    },
  );
  register(DecideMethods.undo, op, async ({ id, opId }) => ({
    decision: await decisions.undo(id, opId),
  }));
  register(DecideMethods.commitNow, op, async ({ id, opId }) => ({
    decision: await decisions.commit(id, opId),
  }));
  register(
    DecideMethods.transcript,
    transcript,
    async ({ sessionKey, agentId, anchorToolCallId }) => {
      const { messages } = await api.runtime.subagent.getSessionMessages({
        sessionKey,
        limit: 200,
      });
      const matches = (await decisions.list({ sessionKey })).filter(
        (d) => d.source.agentId === agentId,
      );
      const source = matches.find((d) => d.source.toolCallId === anchorToolCallId)?.source ?? {
        agentId, sessionKey,
      };
      const title = await readSessionTitles(api, [source]);
      return {
        ...normalizeTranscript(messages, matches, anchorToolCallId),
        sessionTitle: title(source),
      };
    },
  );
}
