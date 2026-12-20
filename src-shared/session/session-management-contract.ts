import { z } from "zod";
import { characterPublicProfileSchema } from "../character/character-participant.js";
import { SESSION_TURN_CLIENT_REQUEST_ID_PATTERN } from "./runtime-state.js";
import {
  auxiliarySessionTargetSchema,
  sessionTargetSchema,
} from "./session-target.js";
import {
  collectedTurnInputSchema,
  sessionTurnContextSchema,
} from "./session-turn-context.js";
import {
  executionOperationRequestSchemas,
  executionOperationResultSchemas,
  EXECUTION_OPERATION_DESCRIPTIONS,
} from "./session-execution-read.js";
import {
  SESSION_LOG_DESCRIPTION,
  sessionLogRequestSchema,
  sessionLogResultSchema,
} from "./session-log-read.js";
import {
  sessionCoordinationRequestSchemas,
  sessionCoordinationSuccessSchemas,
  SESSION_COORDINATION_DESCRIPTIONS,
} from "./session-coordination-contract.js";
import { APPROVAL_MODE_VALUES } from "../settings/approval-mode.js";
import { CODEX_SANDBOX_MODE_VALUES } from "../settings/codex-sandbox-mode.js";
import { CODEX_REVIEWER_VALUES } from "../settings/codex-reviewer.js";
import { CODEX_SPEED_VALUES } from "../settings/codex-speed.js";
import { SESSION_HISTORY_USAGE_NOTICE } from "../session-history/session-history-contract.js";
import { localPrAgentInput } from "../local-pr/local-pr-contract.js";
import {
  LOCAL_PR_AGENT_DESCRIPTIONS,
  LOCAL_PR_AGENT_READS,
  localPrAgentSuccessSchemas,
} from "../local-pr/local-pr-agent-operations.js";
import {
  sessionOperatingPolicyRequestSchemas,
  sessionOperatingPolicySuccessSchemas,
  SESSION_OPERATING_POLICY_READS,
  SESSION_OPERATING_POLICY_DESCRIPTIONS,
} from "./session-operating-policy.js";
import {
  sessionLiveRequestInput,
  sessionLiveRequestSuccess,
  SESSION_LIVE_REQUEST_DESCRIPTIONS,
} from "./session-live-request-contract.js";
import {
  SESSION_SCHEDULE_AGENT_DESCRIPTIONS,
  SESSION_SCHEDULE_AGENT_READS,
  sessionScheduleAgentRequestSchemas,
  sessionScheduleAgentSuccessSchemas,
} from "./session-schedule-agent-operations.js";
export { sessionTargetSchema, type SessionTarget } from "./session-target.js";
import {
  SESSION_COMMAND_DESCRIPTIONS,
  sessionCommandRequestSchemas,
  sessionCommandSuccessSchemas,
} from "./session-command.js";

const id = z.string().trim().min(1).max(256);
const queueRequestId = z
  .string()
  .trim()
  .regex(SESSION_TURN_CLIENT_REQUEST_ID_PATTERN, "requestId must be a UUID.");
const page = {
  offset: z.number().int().min(0).optional(),
  limit: z.number().int().min(1).max(100).optional(),
};
const provider = z.enum([
  "codex",
  "copilot",
  "claude",
  "opencode",
  "antigravity",
]);
const child = z
  .object({
    requestId: id,
    role: z.enum(["task-coordinator", "executor"]),
    provider,
    model: z.string().min(1).max(500),
    reasoningEffort: z.string().max(100),
    approvalMode: z.enum(APPROVAL_MODE_VALUES),
    codexSandboxMode: z.enum(CODEX_SANDBOX_MODE_VALUES).optional(),
    codexReviewer: z.enum(CODEX_REVIEWER_VALUES).optional(),
    codexSpeed: z
      .enum(CODEX_SPEED_VALUES)
      .optional()
      .describe(
        "Choose from the model's catalog speeds; omit to create the child with standard speed.",
      ),
    workspacePath: z.string().min(1).max(32768),
    title: z.string().trim().min(1).max(500).optional(),
    description: z.string().max(10000).optional(),
  })
  .strict();
const childPermissions = z.refine<
  Pick<z.infer<typeof child>, "provider" | "codexSandboxMode" | "codexReviewer">
>(
  ({ provider, codexSandboxMode, codexReviewer }) =>
    provider === "codex"
      ? codexSandboxMode !== undefined
      : codexSandboxMode === undefined && codexReviewer === undefined,
  "Codex requires codexSandboxMode and optionally accepts codexReviewer. Other Providers do not accept these fields.",
);
/** Session 管理ランタイムと公開ツールで共用する操作別の入力スキーマ。履歴・相談・運用方針・ローカル PR の操作も含む。 */
export const sessionOperationRequestSchemas = {
  ...sessionCommandRequestSchemas,
  ...sessionScheduleAgentRequestSchemas,
  ...localPrAgentInput,
  ...executionOperationRequestSchemas,
  list_logs: sessionLogRequestSchema,
  ...sessionCoordinationRequestSchemas,
  ...sessionOperatingPolicyRequestSchemas,
  ...sessionLiveRequestInput,
  create_child: child.check(childPermissions),
  start_subagent: child
    .omit({ role: true, workspacePath: true })
    .extend({
      requestId: queueRequestId,
      message: z.string().trim().min(1).max(100000),
    })
    .check(childPermissions),
  list_subagents: z.object({}).strict(),
  list_crew_subagents: z.object({}).strict(),
  get_catalog: z
    .object({
      provider: provider.optional(),
      workspacePath: z.string().min(1).max(32768).optional(),
    })
    .strict(),
  self: z.object({}).strict(),
  get_instructions: z.object({}).strict(),
  get_turn_context: z.object({}).strict(),
  set_user_mention: z.object({ enabled: z.boolean() }).strict(),
  collect_turn_input: z
    .object({
      turnId: z.string().regex(/^[1-9]\d*$/),
      receiptId: queueRequestId,
    })
    .strict(),
  set_instructions: z.object({ body: z.string() }).strict(),
  list: z
    .object({
      rootSessionId: id.optional(),
      allCrews: z.boolean().optional(),
      role: z
        .enum([
          "standalone",
          "overall-coordinator",
          "task-coordinator",
          "executor",
          "auxiliary",
        ])
        .optional(),
      relationship: z.enum(["all", "created", "creator"]).optional(),
      searchText: z.string().max(1000).optional(),
      ...page,
    })
    .strict(),
  get: z.object({ target: sessionTargetSchema }).strict(),
  list_directories: z.object({ target: sessionTargetSchema }).strict(),
  add_directory: z
    .object({
      target: sessionTargetSchema,
      directoryPath: z.string().min(1).max(32768),
    })
    .strict(),
  remove_directory: z
    .object({
      target: sessionTargetSchema,
      directoryPath: z.string().min(1).max(32768),
    })
    .strict(),
  update_metadata: z
    .object({
      title: z.string().trim().min(1).max(500).optional(),
      description: z.string().max(10000).optional(),
    })
    .strict()
    .refine(
      (value) => value.title !== undefined || value.description !== undefined,
      "Title or description is required.",
    ),
  enqueue: z
    .object({
      target: sessionTargetSchema,
      requestId: queueRequestId,
      message: z.string().trim().min(1).max(100000),
      deliveryTiming: z.enum(["immediate", "after_source_turn"]).optional(),
      model: z.string().min(1).max(500).optional(),
      reasoningEffort: z.string().max(100).optional(),
      codexSpeed: z
        .enum(CODEX_SPEED_VALUES)
        .optional()
        .describe(
          "Choose from the recipient model's catalog speeds for this Turn; omit to capture the recipient's saved speed.",
        ),
    })
    .strict(),
  get_receipt: z
    .object({ target: sessionTargetSchema, requestId: queueRequestId })
    .strict(),
  cancel_receipt: z
    .object({ target: sessionTargetSchema, receiptId: id })
    .strict(),
  stop_turn: z.object({ target: sessionTargetSchema, turnId: id }).strict(),
  steer: z
    .object({
      target: sessionTargetSchema,
      turnId: z.string().regex(/^[1-9]\d*$/),
      message: z.string().trim().min(1).max(100000),
    })
    .strict(),
} as const;
/** GUI 専用の実行読取を含まない、Session 管理ランタイムの登録操作名。 */
export type SessionOperation = keyof typeof sessionOperationRequestSchemas;
/** 指定した管理操作の入力スキーマから導出した型。入力検証後のハンドラーで使う。 */
export type SessionOperationRequest<K extends SessionOperation> = z.infer<
  (typeof sessionOperationRequestSchemas)[K]
>;
/** 操作別の成功データと共通失敗を区別する応答型。失敗は副作用なしと結果不明を分ける。 */
export type SessionOperationResult =
  | { ok: true; [key: string]: unknown }
  | {
      ok: false;
      code: string;
      message?: string;
      effect: "none" | "unknown";
      [key: string]: unknown;
    };
/** 共通失敗応答を検証し、操作別の回復情報などの追加フィールドを保持する。 */
export const sessionOperationFailureSchema = z
  .object({
    ok: z.literal(false),
    code: z.string().min(1),
    message: z.string().optional(),
    effect: z.enum(["none", "unknown"]),
  })
  .passthrough();
/** 管理応答を成功か失敗かに振り分ける共通スキーマ。成功データの詳細は操作別に検証する。 */
export const sessionOperationResultSchema = z.discriminatedUnion("ok", [
  z.object({ ok: z.literal(true) }).passthrough(),
  sessionOperationFailureSchema,
]);
const relatedSessionSchema = z
  .object({
    id,
    incarnationId: id,
    kind: z.enum(["main", "auxiliary"]),
    role: z.enum([
      "standalone",
      "overall-coordinator",
      "task-coordinator",
      "executor",
      "auxiliary",
    ]),
    sessionRole: z.enum([
      "standalone",
      "overall-coordinator",
      "task-coordinator",
      "executor",
    ]),
    rootSessionId: id,
    parentSessionId: id.nullable(),
    createdBySessionId: id.nullable(),
    mainSessionId: id,
    mainIncarnationId: id,
    title: z.string(),
    markdownLink: z.string().optional(),
    description: z.string(),
    runState: z.string(),
    provider: z.string(),
    workspacePath: z.string(),
    character: characterPublicProfileSchema.nullable(),
  })
  .passthrough();
const sessionWithRuntimeRoleSchema = z.union([
  relatedSessionSchema,
  relatedSessionSchema.extend({
    kind: z.literal("auxiliary"),
    role: z.literal("subagent"),
  }),
]);
const crewFolderSchema = z
  .object({ rootSessionId: id, path: z.string().min(1) })
  .strict();
const directoriesSchema = z
  .object({
    workspacePath: z.string(),
    sessionFolderPath: z.string(),
    crewFolder: crewFolderSchema,
    additionalDirectories: z.array(z.string()),
  })
  .strict();
const receiptSchema = z
  .object({
    id,
    requestId: id,
    sessionId: id,
    incarnationId: id,
    state: z.enum([
      "queued",
      "starting",
      "running",
      "completed",
      "failed",
      "canceled",
      "interrupted",
    ]),
    turnId: z.string().nullable(),
    sourceTurnPhase: z
      .enum(["running", "completed", "failed", "canceled", "unknown"])
      .optional(),
    sourceTurnPendingRelease: z.boolean().optional(),
  })
  .passthrough();
const subagentSchema = z.object({
  target: sessionTargetSchema,
  title: z.string(),
  markdownLink: z.string().optional(),
  provider: z.string(),
  runState: z.enum(["idle", "running", "error"]),
});
const crewSubagentSchema = subagentSchema
  .omit({ provider: true, title: true, markdownLink: true })
  .extend({
    target: auxiliarySessionTargetSchema,
    caller: sessionTargetSchema,
    waitingForInput: z.boolean(),
    cancellationState: z.enum(["requested", "terminating"]).optional(),
  })
  .strict();
/** 状態を合成する前の管理子と実呼出元の保存情報。 */
export type SavedCrewSubagent = Omit<
  z.infer<typeof crewSubagentSchema>,
  "waitingForInput" | "cancellationState"
>;
/** 管理操作の成功データを検証するスキーマ。子の作成、設定変更、送信などの操作固有の結果を保持する。 */
export const sessionOperationSuccessSchemas = {
  ...sessionCommandSuccessSchemas,
  ...sessionScheduleAgentSuccessSchemas,
  ...localPrAgentSuccessSchemas,
  ...executionOperationResultSchemas,
  list_logs: sessionLogResultSchema,
  ...sessionCoordinationSuccessSchemas,
  ...sessionOperatingPolicySuccessSchemas,
  start_subagent: z
    .object({
      ok: z.literal(true),
      child: subagentSchema,
      receipt: receiptSchema,
    })
    .strict(),
  list_subagents: z
    .object({ ok: z.literal(true), children: z.array(subagentSchema) })
    .strict(),
  list_crew_subagents: z
    .object({ ok: z.literal(true), children: z.array(crewSubagentSchema) })
    .strict(),
  create_child: z
    .object({
      ok: z.literal(true),
      session: relatedSessionSchema,
      character: characterPublicProfileSchema,
      provider,
      workspacePath: z.string(),
      executionOptions: z
        .object({
          model: z.string(),
          reasoningEffort: z.string(),
          approvalMode: z.enum(APPROVAL_MODE_VALUES),
          codexSandboxMode: z.enum(CODEX_SANDBOX_MODE_VALUES),
          providerSandboxMode: z.enum(CODEX_SANDBOX_MODE_VALUES).optional(),
          codexReviewer: z.enum(CODEX_REVIEWER_VALUES),
        })
        .passthrough(),
    })
    .strict(),
  get_catalog: z
    .object({
      ok: z.literal(true),
      catalog: z
        .object({
          actorOrchestrationAllowed: z.boolean().optional(),
          providers: z.array(
            z
              .object({
                id: z.string(),
                orchestrationAllowed: z.boolean().optional(),
                models: z.array(
                  z
                    .object({
                      id: z.string(),
                      reasoningEfforts: z.array(z.string()),
                      speeds: z.array(z.enum(CODEX_SPEED_VALUES)).optional(),
                    })
                    .passthrough(),
                ),
              })
              .passthrough(),
          ),
        })
        .passthrough(),
      options: z.array(
        z
          .object({
            provider: z.string(),
            approvalModes: z.array(
              z.object({ value: z.string(), label: z.string() }).passthrough(),
            ),
            sandboxModes: z.array(
              z.object({ value: z.string(), label: z.string() }).passthrough(),
            ),
            reviewers: z.array(
              z
                .object({
                  value: z.enum(CODEX_REVIEWER_VALUES),
                  label: z.string(),
                  disabled: z.boolean().optional(),
                })
                .strict(),
            ),
          })
          .strict(),
      ),
    })
    .strict(),
  self: z
    .object({
      ok: z.literal(true),
      session: sessionWithRuntimeRoleSchema,
      currentTurn: z
        .object({
          turnId: z.string().nullable(),
          receipt: z.unknown().nullable(),
          origin: z.unknown().nullable(),
        })
        .strict(),
      crewFolder: crewFolderSchema,
    })
    .strict(),
  list: z
    .object({
      ok: z.literal(true),
      entries: z.array(relatedSessionSchema),
      total: z.number().int().nonnegative(),
      hasMore: z.boolean(),
    })
    .strict(),
  get: z
    .object({
      ok: z.literal(true),
      session: sessionWithRuntimeRoleSchema,
      currentTurn: z
        .object({
          turnId: z.string().nullable(),
          receipt: z.unknown().nullable(),
          origin: z.unknown().nullable(),
        })
        .strict(),
      crewFolder: crewFolderSchema,
    })
    .strict(),
  list_directories: z
    .object({ ok: z.literal(true), directories: directoriesSchema })
    .strict(),
  get_instructions: z
    .object({ ok: z.literal(true), body: z.string() })
    .strict(),
  set_instructions: z
    .object({ ok: z.literal(true), byteLength: z.number().int().nonnegative() })
    .strict(),
  add_directory: z
    .object({ ok: z.literal(true), directories: directoriesSchema })
    .strict(),
  remove_directory: z
    .object({ ok: z.literal(true), directories: directoriesSchema })
    .strict(),
  update_metadata: z
    .object({
      ok: z.literal(true),
      metadata: z.union([
        z
          .object({ id, taskTitle: z.string(), description: z.string() })
          .passthrough(),
        z
          .object({ id, title: z.string(), description: z.string() })
          .passthrough(),
      ]),
    })
    .strict(),
  enqueue: z.object({ ok: z.literal(true), receipt: receiptSchema }).strict(),
  ...sessionLiveRequestSuccess,
  get_turn_context: z
    .object({
      ok: z.literal(true),
      turnId: id,
      context: sessionTurnContextSchema,
    })
    .strict(),
  set_user_mention: z
    .object({ ok: z.literal(true), turnId: id, enabled: z.boolean() })
    .strict(),
  collect_turn_input: z
    .object({ ok: z.literal(true), input: collectedTurnInputSchema })
    .strict(),
  steer: z
    .object({
      ok: z.literal(true),
      result: z
        .object({
          outcome: z.enum(["applied", "not-applied"]),
          turnId: id,
          messageSeq: z.number().int().nonnegative().nullable(),
          reason: z.string().optional(),
        })
        .strict(),
    })
    .strict(),
  get_receipt: z
    .object({ ok: z.literal(true), receipt: receiptSchema.nullable() })
    .strict(),
  cancel_receipt: z
    .object({
      ok: z.literal(true),
      result: z
        .object({
          outcome: z.enum(["applied", "not-applied"]),
          receipt: receiptSchema,
        })
        .strict(),
    })
    .strict(),
  stop_turn: z
    .object({
      ok: z.literal(true),
      result: z
        .object({
          outcome: z.enum(["applied", "not-applied"]),
          turnId: z.string().nullable(),
        })
        .strict(),
    })
    .strict(),
} as const;
/** 公開引数の JSON Schema は、変換後の値ではなく呼出側が送る入力を表す。 */
export function sessionOperationInputJsonSchema(operation: SessionOperation) {
  return z.toJSONSchema(sessionOperationRequestSchemas[operation], {
    io: "input",
    unrepresentable: "any",
  });
}

/** MCP ではルートがオブジェクトでなければならない。成功時とエラー時の構造化コンテンツはいずれも公開結果となる。 */
export function sessionOperationOutputSchema(operation: SessionOperation) {
  return z
    .object({ ok: z.boolean() })
    .passthrough()
    .meta({
      anyOf: [
        z.toJSONSchema(sessionOperationSuccessSchemas[operation], {
          unrepresentable: "any",
        }),
        z.toJSONSchema(sessionOperationFailureSchema),
      ],
    });
}
/** 登録操作名のアンダースコアをハイフンに変換し、ランタイムで呼び出す HTTP パスを引く。 */
export const SESSION_RUNTIME_OPERATION_PATHS = Object.fromEntries(
  Object.keys(sessionOperationRequestSchemas).map((key) => [
    key,
    `/v1/session/${key.replaceAll("_", "-")}`,
  ]),
) as Record<SessionOperation, string>;
/** 受信した HTTP パスを登録済みの管理操作名に戻すための逆引き。 */
export const sessionRuntimeOperationByPath = new Map(
  Object.entries(SESSION_RUNTIME_OPERATION_PATHS).map(([operation, path]) => [
    path,
    operation as SessionOperation,
  ]),
);
/** 操作名からエージェントランタイムへの登録・照合に使う Session ルート識別子を組み立てる。 */
export const sessionAgentRuntimeOperation = (
  operation: SessionOperation,
): string => `session.route.${operation}`;
/** 登録済み Session 操作すべてのルート識別子を列挙し、エージェントランタイムの公開操作に渡す。 */
export const getSessionAgentRuntimeOperations = (): string[] =>
  Object.keys(sessionOperationRequestSchemas).map((operation) =>
    sessionAgentRuntimeOperation(operation as SessionOperation),
  );
/** 公開ツール名を、対応するエージェントランタイムのルート識別子に引き当てる。 */
export const SESSION_TOOL_OPERATIONS = Object.fromEntries(
  Object.keys(sessionOperationRequestSchemas).map((operation) => [
    `session.${operation}`,
    sessionAgentRuntimeOperation(operation as SessionOperation),
  ]),
);
/** 状態を変更しない管理操作の一覧。MCP の読取ヒントと応答未確認時の副作用判定で共用する。 */
export const SESSION_READ_OPERATIONS: readonly SessionOperation[] = [
  "command_get",
  "command_list",
  ...SESSION_SCHEDULE_AGENT_READS,
  ...LOCAL_PR_AGENT_READS,
  ...SESSION_OPERATING_POLICY_READS,
  "self",
  "get_instructions",
  "list",
  "get",
  "list_directories",
  "get_receipt",
  "get_turn_context",
  "list_live_requests",
  "list_subagents",
  "list_crew_subagents",
  "get_catalog",
  "coordination_list",
  "list_logs",
  ...(Object.keys(
    executionOperationRequestSchemas,
  ) as (keyof typeof executionOperationRequestSchemas)[]),
];
/** 受付時に捕捉した設定と、実行時に適用された設定の確認方法を案内する。 */
export const SESSION_ENQUEUE_PERMISSION_HELP =
  "The app's Force Auto Run And Full Access setting can override Approval and, for Providers that support it, Sandbox when a new Turn starts. Inspect receipt.accepted.request.executionOptions for the acceptance snapshot and receipt.dispatched.request.executionOptions for the settings used at dispatch.";

/** CLI と MCP の子作成に共通する Character の自動選定を案内する。 */
const CREW_CHARACTER_SELECTION_HELP =
  "Character selection is automatic, never caller-selected. Prefer active Characters not already assigned in this Crew; pending child assignments also count as in use. If all are in use, prefer Characters used only by Auxiliaries or managed Subagents, then by other Main branches, then by ancestors from farthest to nearest. The direct parent (the owning Main for a managed Subagent) and the actual caller are reused last. Draw uniformly among candidates with the same priority. Skip candidates without a usable runtime snapshot. If none remain, Character selection fails.";

/** Session CLI と MCP に表示する操作別の説明。対象の指定方法、受理と完了の違い、応答不明時の回復手順などを示す。 */
export const SESSION_OPERATION_DESCRIPTIONS: Record<SessionOperation, string> =
  {
    ...SESSION_SCHEDULE_AGENT_DESCRIPTIONS,
    ...SESSION_COMMAND_DESCRIPTIONS,
    list_logs: `${SESSION_LOG_DESCRIPTION} ${SESSION_HISTORY_USAGE_NOTICE}`,
    ...(Object.fromEntries(
      Object.entries(EXECUTION_OPERATION_DESCRIPTIONS).map(
        ([operation, description]) => [
          operation,
          `${description} ${SESSION_HISTORY_USAGE_NOTICE}`,
        ],
      ),
    ) as Record<keyof typeof EXECUTION_OPERATION_DESCRIPTIONS, string>),
    ...SESSION_COORDINATION_DESCRIPTIONS,
    ...SESSION_OPERATING_POLICY_DESCRIPTIONS,
    ...LOCAL_PR_AGENT_DESCRIPTIONS,
    ...SESSION_LIVE_REQUEST_DESCRIPTIONS,
    start_subagent: `Start a managed Subagent and its first task in the bound Session's Workspace. Specify a request UUID, Provider, model, reasoningEffort (empty for no Depth), and the task message with any explicit file references. The child has an independent conversation. Use the same permission inputs and settings as create_child. ${CREW_CHARACTER_SELECTION_HELP} Keep the request ID for retries. The receipt confirms acceptance, not task completion. Managed Subagents cannot create children.`,
    list_subagents:
      "List the managed Subagents of this exact bound Main or Auxiliary. Use the returned target for follow-up enqueue and live request operations. Paste a child's full markdownLink for a user to view its saved conversation in WithMate.",
    list_crew_subagents:
      "Read managed Subagent status across the bound Session's Crew, including those called by other Main and Auxiliary Sessions. Returns each child, its owning Main (in target), actual caller, run and cancellation state, and whether approval or other input is pending. No Crew or actor selector, titles, request details, or additional control authority.",
    create_child: `Create a saved normal direct child without opening a Session Window: overall-coordinator may create task-coordinator/executor, task-coordinator only executor. Specify Provider, model, reasoningEffort and a prepared workspacePath. Optional codexSpeed selects a speed advertised for the model; omission uses standard, not the caller's speed. Specify approvalMode from get_catalog. Codex also requires codexSandboxMode and accepts optional codexReviewer (default user). Both Providers must allow orchestration. Force Auto Run And Full Access overrides permissions at Turn start. Send the first task with enqueue. ${CREW_CHARACTER_SELECTION_HELP} requestId recovers the same child/Character/settings on identical retry. Read get_selection_policy and the intended Workspace get_catalog before selecting settings. No Worktree creation/merge/deletion, external rule synchronization or user approval is performed.`,
    get_catalog:
      "Read the available Provider, Model, Depth and Speed catalog and the execution settings accepted for child creation. Each model's speeds lists the accepted codexSpeed values. catalog.actorOrchestrationAllowed and catalog.providers[].orchestrationAllowed report participant settings separately from Provider and model availability. Agent delivery requires both participants to allow orchestration when it actually runs, not when it is queued. Use the destination Provider's approvalModes. sandboxModes lists general Provider choices, but only Codex children accept codexSandboxMode or codexReviewer. disabled identifies an unavailable choice. Enqueue does not accept permission options. For an existing recipient use its provider and workspacePath from get/list, not the sender's. Omit provider for all Providers; omit workspacePath to use the bound actor's Workspace. Empty reasoningEfforts means explicitly use reasoningEffort: \"\". Use exact available values; no silent Model, Depth or Speed substitution.",
    self: "Read the actual bound actor, saved public Character id/name/description, own Crew Folder path, current WithMate Turn and its saved receipt/origin references. Absent references are null; later Turns do not inherit the first task's receipt. Character profiles are information about participants, not persona instructions. The Crew Folder is a shared save location, not the runtime directory or permission to write another Crew's files.",
    get_instructions:
      "Read the bound Session's saved fixed instructions as body (empty string if unset). Main and Auxiliary have independent bodies. No target is accepted. Read only when needed, not on every Turn.",
    get_turn_context:
      "List pending inputs and unresolved Coordination answers not already in the queue or current Turn. Shows sender Character names and Session titles when available, without bodies or receipt/answer state changes. Use collect_turn_input for a ready receipt, or coordination_get by ID for an answer without a pending receipt.",
    set_user_mention:
      "Address the current bound Main or normal Auxiliary Turn to the user with enabled=true, or clear it with enabled=false. Direct user requests start enabled; Session deliveries, automatic notifications, and scheduled Turns start disabled. The last value applies to the whole Turn. The display updates immediately and a successful final response retains the address in history. This does not send a notification now or request an answer or approval. No target or Turn ID is accepted.",
    collect_turn_input:
      "Collect one ready receipt from your own queue into the specified current WithMate Turn. Returns its saved text, message position and whether the input changed since acceptance. This does not Steer, start a new Turn or change the running execution settings. Use the turnId and receiptId from get_turn_context. Repeat the same IDs in the same Turn if the response is unknown; the receipt can only be collected once. Collection does not consume or resolve Coordination.",
    set_instructions:
      "Replace the bound Session's entire fixed instructions body (empty string clears it). Main and Auxiliary have independent bodies. No target is accepted. The limit is 8,192 UTF-8 bytes including whitespace and line breaks; oversized input is rejected without changing the saved body. Changes apply from the next Turn and do not change the running Turn. Success returns byteLength, not body. Update only when needed.",
    list: "List saved Session metadata and public Character id/name/description across the current Crew by default. Session description describes the task; character.description is the public personality introduction. Search includes Character name/description. Explicit rootSessionId or allCrews can read other Crews. Descriptions are complete, not previews. Page with offset/limit (maximum 100). Listing grants no write permission. Paste the full markdownLink to let a user open the Session by its saved ID in WithMate.",
    get: "Read metadata, saved public Character id/name/description, relationships, execution state, currentTurn and public Crew Folder reference of one exact Session/incarnation, without loading its conversation or Character definition. currentTurn.turnId is the running WithMate Turn ID, not the Provider native ID; null means no current saved Turn. An explicit other-Crew Folder reference does not mount that directory or grant filesystem write permission. List does not register every Crew's filesystem root. Paste session.markdownLink in Markdown to let a user open the Session by its saved ID without sending a message or starting a Turn.",
    steer:
      "Send this parent's additional instruction to one exact running WithMate Turn of its saved direct normal child. Use get.currentTurn.turnId (not the Provider native ID) and the exact Session/incarnation. Supported on Codex and Antigravity when the exact Turn accepts input. Uses the running Turn's Model, Depth, Speed and permissions; no settings change, new Turn, queue receipt or automatic fallback. applied confirms delivery and saved additional input, not task completion; not-applied means no Provider dispatch. Unknown delivery returns SESSION_STEER_UNKNOWN with effect unknown and result.messageSeq when known. Inspect list_execution_inputs/get_execution_input for this Turn, including unresolved inputs; never automatically resend an unknown result. Saved inputOrigin identifies the actual parent, not a GUI user. Child reports and Coordination use their existing delivery routes.",
    list_directories:
      "Read the Workspace, managed Session and Crew Folders, and user-added directories of your own Session or an exact direct child. Main and its Auxiliary Sessions share the user-added list; different Main Sessions have independent lists.",
    add_directory:
      "Register an existing absolute directory for your own Session or an exact direct child. Main and its Auxiliary Sessions share the list. Changes apply to Turns started after the update, not the running Turn; Provider and OS permissions still apply.",
    remove_directory:
      "Unregister an additional directory for your own Session or an exact direct child. This never deletes files or removes managed Workspace, Session or Crew Folders. Changes apply to Turns started after the update, not the running Turn.",
    update_metadata:
      "Update only this actor's title and/or description. Title is a short purpose/subject/target name: keep it for progress alone, but update it when the purpose or target materially changes. Description is a few sentences of scope and current situation; replace it rather than appending history, and retain the handled subject after completion. Omit fields that remain accurate. This does not change Role, execution settings or another Session's metadata.",
    enqueue: `Enqueue a normal message to an actual direct parent or child, never self, siblings or other branches. WithMate captures the recipient's saved Approval, Sandbox and Reviewer at acceptance in both directions. Permission overrides and inheritance switches are not request inputs. Parent-to-child requires model and reasoningEffort ("" explicitly means no Depth); child-to-parent may omit either to capture the parent's saved value at acceptance. Optional codexSpeed selects a speed advertised for the recipient model; omission captures the recipient's saved speed. Validate the effective Model, Depth and Speed against the recipient's Provider/Workspace get_catalog. Retain Reviewer; incompatible Approval is rejected, not silently downgraded. Settings affect only this receipt's normal Turn, not saved defaults or a running Turn, and do not grant user approval. deliveryTiming defaults to immediate; after_source_turn waits for this exact source Session/incarnation/Turn's saved completed/failed/canceled state. Both return a durable receipt immediately; unknown source state does not release it. No auto-Steer or blocking immediate/GUI inputs. requestId must be a UUID; identical retries preserve explicit choices (including omissions) and timing. ${SESSION_ENQUEUE_PERMISSION_HELP} A receipt is acceptance, not completion. On unknown outcome query get_receipt with the same requestId; do not create a new request automatically.`,
    get_receipt:
      "Recover this sender's receipt by its original UUID requestId and exact target. Delayed receipts expose sourceTurnPhase (running, completed, failed, canceled or unknown); sourceTurnPendingRelease marks execution still releasing even when a terminal phase is saved. Source failure or cancellation is not successful work. Later active Turns of this sender may recover it. A requestId is not authority to read another sender's receipt.",
    cancel_receipt:
      "Cancel one exact pending receipt of a direct child. Parent authority does not depend on who sent the receipt. If started, report its actual state without stopping its Turn.",
    stop_turn:
      "Stop one specified WithMate Turn of a direct child, including all committed additional inputs. Never stop the latest Turn instead. A terminal Turn reports not-applied; this does not withdraw one instruction.",
  };
