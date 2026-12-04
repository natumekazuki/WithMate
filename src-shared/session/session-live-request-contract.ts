import { z } from "zod";
import {
  mainSessionTargetSchema,
  sessionTargetSchema,
} from "./session-target.js";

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
      target: mainSessionTargetSchema,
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
    "Read pending GUI interaction requests without consuming them. You can list requests for your exact bound Session, its saved direct normal child, or a managed Subagent called by that exact bound Main or Auxiliary. The result includes the WithMate Turn ID, request IDs, form fields, and available Agent actions. If responder is user, direct the user to the same request in the GUI. Message and source text are returned as shown; the dedicated URL field and secret defaults are omitted. Use the existing Coordination tools for consultations.",
  answer_live_request:
    "Answer the exact pending request of your saved direct normal child or a managed Subagent called by your exact bound Main or Auxiliary. Pass target, WithMate turnId, requestId and an action from list_live_requests. Manual approvals, URL completion and secret forms require the GUI user. accepted confirms local acceptance; delivery is unconfirmed for a Provider RPC and confirmed only for an acknowledged input on the original Turn. Cancellation of a nonblocking question needs no Provider input. No result confirms Turn resumption or completion. Do not resend an unknown result.",
};

/** Agent に公開する、ユーザー向けデータを除いたライブ要求。 */
export type SessionLiveRequestEntry = z.infer<typeof entry>;
/** GUI と競合し得る回答操作が成功時に確認できた送達状態。 */
export type SessionLiveRequestDelivery = z.infer<
  typeof sessionLiveRequestSuccess.answer_live_request
>["delivery"];
