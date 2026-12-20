import { z } from "zod";
import {
  sessionOperatingPolicyRequestSchemas,
  sessionOperatingPolicySuccessSchemas,
  SESSION_OPERATING_POLICY_READS,
  SESSION_OPERATING_POLICY_DESCRIPTIONS,
  SESSION_OPERATING_POLICY_READ_NOTICE,
} from "./session-operating-policy.js";
import {
  SESSION_SCHEDULE_AGENT_DESCRIPTIONS,
  SESSION_SCHEDULE_AGENT_SCOPE,
  SESSION_SCHEDULE_AGENT_READS,
  sessionScheduleAgentRequestSchemas,
  sessionScheduleAgentSuccessSchemas,
} from "./session-schedule-agent-operations.js";
import {
  SESSION_COMMAND_DESCRIPTIONS,
  SESSION_COMMAND_SCOPE,
  sessionCommandRequestSchemas,
  sessionCommandSuccessSchemas,
} from "./session-command.js";
import {
  LOCAL_PR_AGENT_DESCRIPTIONS,
  LOCAL_PR_AGENT_WORKFLOW,
  LOCAL_PR_AGENT_READS,
  localPrAgentSuccessSchemas,
} from "../local-pr/local-pr-agent-operations.js";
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
  sessionLiveRequestInput,
  sessionLiveRequestSuccess,
  SESSION_LIVE_REQUEST_DESCRIPTIONS,
} from "./session-live-request-contract.js";
export { sessionTargetSchema, type SessionTarget } from "./session-target.js";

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
/** 両入口で一度だけ案内する権限の境界と、操作をまたぐ確認手順。 */
export const SESSION_AGENT_INSTRUCTIONS = [
  "Binding fixes actor/Turn. Crew = root, descendants and Auxiliaries. Cross-Crew reads grant no writes. Use exact targets including incarnation IDs. No queue editing, role promotion or user impersonation. For one execution pass exactly one receiptId, WithMate turnId or messageSeq.",
  SESSION_HISTORY_USAGE_NOTICE,
  "Acceptance is not completion. For effect:unknown check state, never auto-resend. Retry child creation or Coordination only with identical input and original requestId or operationId.",
  "Both Providers must allow orchestration at child creation or delivery (including Steer). Force Auto Run And Full Access can override Approval and supported Sandbox at Turn start.",
  SESSION_OPERATING_POLICY_READ_NOTICE,
  SESSION_SCHEDULE_AGENT_SCOPE,
  SESSION_COMMAND_SCOPE,
  LOCAL_PR_AGENT_WORKFLOW,
].join("\n");

/** CLI と MCP の子作成に共通する Character の自動選定を案内する。 */
const CREW_CHARACTER_SELECTION_HELP =
  "Character is assigned automatically and cannot be specified.";

/** Session CLI と MCP に表示する操作別の説明。対象の指定方法、受理と完了の違い、応答不明時の回復手順などを示す。 */
export const SESSION_OPERATION_DESCRIPTIONS: Record<SessionOperation, string> =
  {
    ...SESSION_SCHEDULE_AGENT_DESCRIPTIONS,
    ...SESSION_COMMAND_DESCRIPTIONS,
    list_logs: SESSION_LOG_DESCRIPTION,
    ...EXECUTION_OPERATION_DESCRIPTIONS,
    ...SESSION_COORDINATION_DESCRIPTIONS,
    ...SESSION_OPERATING_POLICY_DESCRIPTIONS,
    ...LOCAL_PR_AGENT_DESCRIPTIONS,
    ...SESSION_LIVE_REQUEST_DESCRIPTIONS,
    start_subagent: `Start an independent managed Subagent in your Workspace with task message, UUID requestId and create_child settings/permissions. ${CREW_CHARACTER_SELECTION_HELP} Receipt means accepted, not finished. Subagents cannot create children.`,
    list_subagents:
      "List your own Subagents. Use target for follow-up enqueue or live requests and markdownLink to share the conversation.",
    list_crew_subagents:
      "Read managed Subagent status in your Crew: owner (target), caller, run, cancellation and pending input. No control rights.",
    create_child: `Create a normal direct child in a prepared workspacePath; enqueue its first task separately. Overall coordinators may create task coordinators or executors; task coordinators only executors. Use get_catalog provider, model, reasoningEffort, approvalMode and optional codexSpeed (default standard). Codex requires codexSandboxMode; only Codex accepts it and codexReviewer (default user). ${CREW_CHARACTER_SELECTION_HELP} Identical requestId and input recover the same child/settings. No Git changes or approval granted.`,
    get_catalog:
      'Check destination provider and workspacePath from get/list (defaults: all Providers, own Workspace). Use available models, speeds and approvalModes, not disabled options. Empty reasoningEfforts requires reasoningEffort:"". Check actorOrchestrationAllowed and provider orchestrationAllowed separately from availability.',
    self: "Read bound actor, public Character, shared Crew Folder (not Workspace), current Turn and its receipt/origin if any, not earlier receipts.",
    get_instructions:
      "Read own fixed body when needed (empty if unset). Main and Auxiliary are independent. No target is accepted.",
    get_turn_context:
      "Inspect pending inputs and outstanding answers without receiving them. Use collect_turn_input for ready receipts or coordination_get for answers without pending delivery.",
    set_user_mention:
      "Address this Main/normal Auxiliary Turn to the user or clear it. Defaults on for direct user requests only. Last value applies immediately to the whole Turn; no notification or approval request. Retry only in this Turn.",
    collect_turn_input:
      "Collect a ready receipt once into this Turn, without Steer or settings changes. If unsure repeat turnId and receiptId from get_turn_context in the same Turn. Does not consume or resolve answers.",
    set_instructions:
      'Replace own fixed body from next Turn (8,192 UTF-8 bytes max including whitespace; "" clears). Returns byteLength, not body. If unsure read get_instructions before retrying.',
    list: "Search own Crew by default, or use rootSessionId/allCrews. Session description is the task; character.description is public profile. Share markdownLink. Listing grants no authority.",
    get: "Read exact Session metadata, relationships and execution state, not messages. currentTurn.turnId is WithMate's, not the Provider's; null means no current Turn. Crew Folder grants no access.",
    steer:
      "Add input to a direct normal child's receptive Codex/Antigravity Turn via get.currentTurn.turnId. Keeps running settings; no new Turn or enqueue fallback. applied means delivered, not completed; not-applied means no dispatch. For SESSION_STEER_UNKNOWN inspect list_execution_inputs/get_execution_input including unresolved records; never auto-resend.",
    list_directories:
      "List managed and added paths for self or direct child. Main and Auxiliaries share added paths.",
    add_directory:
      "Register an existing absolute directory for self or direct child from next Turn. Shared with Auxiliaries; Provider/OS permissions still apply.",
    remove_directory:
      "Unregister an added path for self or direct child from next Turn, including Auxiliaries. Never deletes files or managed folders.",
    update_metadata:
      "Update own title when purpose changes, not for progress. Replace description with scope and current status, retaining the subject after completion. Omit unchanged fields.",
    enqueue:
      'Queue a normal Turn, never Steer, to direct parent or child. To child require model and reasoningEffort ("" for no Depth); omissions to parent and omitted codexSpeed use recipient defaults. Check recipient get_catalog. Captures saved recipient Approval, Sandbox and Reviewer; no permission overrides or incompatible Approval. Settings apply to this receipt only. Compare receipt.accepted.request.executionOptions and receipt.dispatched.request.executionOptions. deliveryTiming: immediate (default) or after_source_turn (wait for this exact Turn saved completed/failed/canceled, not unknown; does not block immediate inputs). Both return immediate acceptance, not completion. If unsure use get_receipt with original UUID requestId and target; preserve all choices, timing and omissions on retry.',
    get_receipt:
      "Recover your send by exact target and original UUID requestId, even in later Turns. Check sourceTurnPhase and sourceTurnPendingRelease; terminal need not mean released or successful.",
    cancel_receipt:
      "Cancel a direct child's pending receipt regardless of sender. Started Turns are not stopped.",
    stop_turn:
      "Stop a direct child's exact WithMate Turn including all committed inputs, not one instruction. Terminal returns not-applied.",
  };
