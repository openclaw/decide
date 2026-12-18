import { Type } from "typebox";
import { defineFeatureContract } from "openclaw/plugin-sdk/feature-contract";

const OptionInput = Type.Object(
  {
    id: Type.String({ minLength: 1, maxLength: 40, pattern: "^[a-z0-9][a-z0-9_-]*$" }),
    label: Type.String({ minLength: 1, maxLength: 120 }),
    detail: Type.Optional(Type.String({ maxLength: 240 })),
    recommended: Type.Optional(Type.Boolean()),
    irreversible: Type.Optional(Type.Boolean()),
    startsSession: Type.Optional(Type.Boolean()),
  },
  { additionalProperties: false },
);

export const contract = defineFeatureContract({
  pluginId: "decide",
  operations: {
    add: {
      kind: "action",
      description:
        "Ask the person for a decision. Use only when you need their judgment. Give 2-6 real options and mark your recommendation. If blocking is true, end your turn after calling this; the answer arrives as a new message.",
      input: Type.Object(
        {
          title: Type.String({ minLength: 3, maxLength: 200, description: "The question, one sentence." }),
          context: Type.String({ minLength: 1, maxLength: 1200, description: "Why you need this decision, short." }),
          options: Type.Array(OptionInput, { minItems: 2, maxItems: 6 }),
          blocking: Type.Boolean({ description: "True if you are stopping until the person answers." }),
          urgency: Type.Optional(Type.Union([Type.Literal("low"), Type.Literal("normal"), Type.Literal("high")])),
        },
        { additionalProperties: false },
      ),
      output: Type.Object({
        id: Type.String(),
        blocking: Type.Boolean(),
        deduped: Type.Boolean(),
        note: Type.Optional(Type.String()),
      }),
      tool: { name: "decision_add", label: "Ask for a decision" },
    },
    resolve: {
      kind: "action",
      description:
        "Mark one of this session's open decisions as settled because the person answered it in the conversation.",
      input: Type.Object(
        {
          id: Type.String({ pattern: "^D-[0-9]+$" }),
          summary: Type.String({ minLength: 1, maxLength: 500, description: "What was decided." }),
        },
        { additionalProperties: false },
      ),
      output: Type.Object({ id: Type.String(), status: Type.String() }),
      tool: { name: "decision_resolve", label: "Settle a decision" },
    },
    update: {
      kind: "action",
      description:
        "Report what you did because of a decision's answer (effects), refine an open decision's context, or withdraw a decision that no longer matters.",
      input: Type.Object(
        {
          id: Type.String({ pattern: "^D-[0-9]+$" }),
          effects: Type.Optional(
            Type.Array(
              Type.Object(
                { text: Type.String({ minLength: 1, maxLength: 240 }), ref: Type.Optional(Type.String({ maxLength: 500 })) },
                { additionalProperties: false },
              ),
              { maxItems: 10 },
            ),
          ),
          context: Type.Optional(Type.String({ minLength: 1, maxLength: 1200 })),
          withdraw: Type.Optional(
            Type.Object({ reason: Type.String({ minLength: 1, maxLength: 300 }) }, { additionalProperties: false }),
          ),
        },
        { additionalProperties: false },
      ),
      output: Type.Object({ id: Type.String(), status: Type.String() }),
      tool: { name: "decision_update", label: "Update a decision" },
    },
  },
  events: {
    changed: Type.Object({ revision: Type.Integer(), sessionKey: Type.Optional(Type.String()) }),
  },
});
