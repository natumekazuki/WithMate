import { z } from "zod";
import { sessionTargetSchema } from "./session-target.js";

const fieldBase = z.object({
  name: z.string(),
  title: z.string(),
  description: z.string().optional(),
  required: z.boolean(),
});
const textConstraints = {
  minLength: z.number().optional(),
  maxLength: z.number().optional(),
  format: z.enum(["email", "uri", "date", "date-time"]).optional(),
};
const options = z.array(
  z.object({ value: z.string(), label: z.string() }).strict(),
);
const field = z.discriminatedUnion("type", [
  fieldBase
    .extend({
      type: z.literal("text"),
      secret: z.boolean().optional(),
      defaultValue: z.string().optional(),
      ...textConstraints,
    })
    .strict(),
  fieldBase
    .extend({
      type: z.literal("select"),
      options,
      allowFreeText: z.boolean().optional(),
      defaultValue: z.string().optional(),
      ...textConstraints,
    })
    .strict(),
  fieldBase
    .extend({
      type: z.literal("multi-select"),
      options,
      allowFreeText: z.boolean().optional(),
      defaultValue: z.array(z.string()).optional(),
      minItems: z.number().optional(),
      maxItems: z.number().optional(),
    })
    .strict(),
  fieldBase
    .extend({
      type: z.literal("number"),
      numberKind: z.enum(["number", "integer"]),
      defaultValue: z.number().optional(),
      minimum: z.number().optional(),
      maximum: z.number().optional(),
    })
    .strict(),
  fieldBase
    .extend({
      type: z.literal("boolean"),
      defaultValue: z.boolean().optional(),
    })
    .strict(),
]);
const action = z.enum(["accept", "decline", "cancel"]);
const requestId = z.string().min(1);
const turnId = z.string().regex(/^[1-9]\d*$/);
const answerContent = z.record(
  z.string(),
  z.union([z.string(), z.number(), z.boolean(), z.array(z.string())]),
);
const entry = z.discriminatedUnion("kind", [
  z
    .object({
      kind: z.literal("approval"),
      requestId,
      provider: z.string(),
      state: z.literal("pending"),
      responder: z.literal("user"),
      agentActions: z.array(action).length(0),
      approval: z
        .object({
          kind: z.string(),
          title: z.string(),
          summary: z.string(),
          details: z.string().optional(),
          warning: z.string().optional(),
          decisionMode: z.enum(["direct-decision", "retry-with-policy-change"]),
        })
        .strict(),
    })
    .strict(),
  z
    .object({
      kind: z.enum(["question", "form", "url"]),
      requestId,
      provider: z.string(),
      state: z.enum(["pending", "sending"]),
      responder: z.enum(["user", "agent-or-user"]),
      agentActions: z.array(action),
      delivery: z.enum(["rpc", "turn-input", "url-completion"]),
      message: z.string(),
      source: z.string().optional(),
      fields: z.array(field),
    })
    .strict(),
]);

/** 未解決の要求を取得する操作と、元の要求に Agent の回答を一度受け付ける操作。 */
export const sessionLiveRequestInput = {
  list_live_requests: z.object({ target: sessionTargetSchema }).strict(),
  answer_live_request: z
    .object({
      target: sessionTargetSchema,
      turnId,
      requestId,
      response: z.discriminatedUnion("action", [
        z
          .object({
            action: z.literal("accept"),
            content: answerContent.optional(),
          })
          .strict(),
        z.object({ action: z.enum(["decline", "cancel"]) }).strict(),
      ]),
    })
    .strict(),
};

/** 共通サービスで観測できた受付・送達の違いを、Turn の再開や完了とは分けて返す。 */
export const sessionLiveRequestSuccess = {
  list_live_requests: z
    .object({
      ok: z.literal(true),
      target: sessionTargetSchema,
      turnId: turnId.nullable(),
      requests: z.array(entry),
    })
    .strict(),
  answer_live_request: z
    .object({
      ok: z.literal(true),
      requestId,
      turnId,
      accepted: z.literal(true),
      delivery: z.enum(["confirmed", "unconfirmed", "not-required"]),
    })
    .strict(),
};

/** MCP と CLI が公開する、対象・許可される回答・結果の意味の説明。 */
export const SESSION_LIVE_REQUEST_DESCRIPTIONS = {
  list_live_requests:
    "Inspect pending GUI requests for self, direct child or your managed Subagent. Use listed actions; refer user-only requests to GUI. URL field and secret defaults omitted. For consultations use coordination_list.",
  answer_live_request:
    "Answer your direct child's or Subagent's listed request by target, turnId, requestId and action. Manual approvals, URLs and secrets require GUI. Acceptance is not delivery or resumption; only acknowledged Turn input confirms delivery. If unknown, inspect requests and list_execution_inputs; never resend.",
};

/** Agent に公開する、ユーザー向けデータを除いたライブ要求。 */
export type SessionLiveRequestEntry = z.infer<typeof entry>;
/** GUI と競合し得る回答操作が成功時に確認できた送達状態。 */
export type SessionLiveRequestDelivery = z.infer<
  typeof sessionLiveRequestSuccess.answer_live_request
>["delivery"];
