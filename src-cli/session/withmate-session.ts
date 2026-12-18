import { readFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { z } from "zod";
import { SESSION_OPERATING_POLICY_READ_NOTICE } from "../../src-shared/session/session-operating-policy.js";
import { SESSION_SCHEDULE_AGENT_SCOPE } from "../../src-shared/session/session-schedule-agent-operations.js";
import { SESSION_COMMAND_SCOPE } from "../../src-shared/session/session-command.js";
import { LOCAL_PR_AGENT_WORKFLOW } from "../../src-shared/local-pr/local-pr-agent-operations.js";
import {
  sessionOperationInputJsonSchema,
  sessionOperationRequestSchemas,
  sessionOperationSuccessSchemas,
  sessionOperationResultSchema,
  SESSION_ENQUEUE_PERMISSION_HELP,
  SESSION_OPERATION_DESCRIPTIONS,
  type SessionOperation,
} from "../../src-shared/session/session-management-contract.js";
import {
  callSessionRuntime,
  createSessionTransportError,
  type SessionRuntimeClientDeps,
} from "../../src-electron/platform/mcp/withmate-session-runtime-client.js";

/** 操作失敗、入力不備、ランタイムとの通信失敗を呼び出し側が区別する終了コード。 */
export const WITHMATE_SESSION_CLI_EXIT_CODES = {
  ok: 0,
  operationError: 1,
  usage: 2,
  transportError: 3,
} as const;
/** ランタイム接続に加え、CLIが使うファイル読み取りと標準入出力を差し替えられる。 */
export type SessionCliDeps = SessionRuntimeClientDeps & {
  readFile?: typeof readFile;
  stdin?: NodeJS.ReadableStream;
  stdout?: Pick<NodeJS.WriteStream, "write">;
  stderr?: Pick<NodeJS.WriteStream, "write">;
};
/** 通信失敗ではなく、利用者が修正できる入力不備を表す。 */
class SessionCliUsageError extends Error {}
const operations = Object.keys(
  sessionOperationRequestSchemas,
) as SessionOperation[];
/** 対応コマンドと接続先の指定、現在のSessionで許される操作を示すヘルプ。 */
export const SESSION_CLI_HELP = `Usage: withmate-session <command> [--json <json> | --file <path> | @file | --stdin]
Commands: ${operations.map((operation) => operation.replaceAll("_", "-")).join(", ")}, schema, help
Connection: --api-url <loopback-url> --instance <id> --generation <id>
The active binding and provider Turn come from the environment; there is no actor override or unbound administrator mode.
Crew reads default to this Crew; list supports explicit rootSessionId/allCrews. Exact targets require saved sessionId and incarnationId.
list-messages optionally takes thread with a Main history target: null for its initial frame or the exact peer Main SessionTarget. Omit thread for the entire target history. Filtering preserves the owner's message seqs.
list-logs: ${SESSION_OPERATION_DESCRIPTIONS.list_logs}
Session self/list/get/create-child return saved public Character id/name/description, not persona definitions. Session description is the task; character.description is the public introduction. Listing grants no additional authority.
Directory operations target your own Session or its direct child. Main and Auxiliary share their list; changes affect subsequent Turns, not the running Turn. Removal unregisters a path and never deletes files.
get-instructions: ${SESSION_OPERATION_DESCRIPTIONS.get_instructions}
set-instructions (JSON input: {"body":"..."}): ${SESSION_OPERATION_DESCRIPTIONS.set_instructions}
set-user-mention (JSON input: {"enabled":true}): ${SESSION_OPERATION_DESCRIPTIONS.set_user_mention}
list-live-requests: ${SESSION_OPERATION_DESCRIPTIONS.list_live_requests}
answer-live-request: ${SESSION_OPERATION_DESCRIPTIONS.answer_live_request}
Normal messages enqueue only between actual direct parents and children, including mixed Providers. A receipt is not a completed Turn.
${SESSION_SCHEDULE_AGENT_SCOPE}
${SESSION_COMMAND_SCOPE}
command-run: ${SESSION_OPERATION_DESCRIPTIONS.command_run}
command-get: ${SESSION_OPERATION_DESCRIPTIONS.command_get}
command-cancel: ${SESSION_OPERATION_DESCRIPTIONS.command_cancel}
command-stop: ${SESSION_OPERATION_DESCRIPTIONS.command_stop}
command-list: ${SESSION_OPERATION_DESCRIPTIONS.command_list}
command-acknowledge: ${SESSION_OPERATION_DESCRIPTIONS.command_acknowledge}
command-retry: ${SESSION_OPERATION_DESCRIPTIONS.command_retry}
command-delete: ${SESSION_OPERATION_DESCRIPTIONS.command_delete}
schedule-acknowledge: ${SESSION_OPERATION_DESCRIPTIONS.schedule_acknowledge}
schedule-retry: ${SESSION_OPERATION_DESCRIPTIONS.schedule_retry}
schedule-delete: ${SESSION_OPERATION_DESCRIPTIONS.schedule_delete}
get-catalog: ${SESSION_OPERATION_DESCRIPTIONS.get_catalog}
Enqueue captures the recipient's saved Approval, Sandbox and Reviewer in both directions. Permission overrides and inheritance switches are not accepted. Parent-to-child requests also require model and reasoningEffort; use "" for models without Depth. Child-to-parent may omit model/depth to capture the parent's saved choices at acceptance. For either direction, codexSpeed can select a speed from the recipient model's get-catalog entry; omitting it captures the recipient's saved speed. These choices affect only this receipt's normal Turn, never saved settings or a running Turn; Reviewer is retained and incompatible Approval is rejected. Retries must preserve explicit choices, including omissions. ${SESSION_ENQUEUE_PERMISSION_HELP}
Enqueue deliveryTiming is immediate by default, or explicitly after_source_turn to wait for the exact sending Turn's saved completed/failed/canceled state before starting a normal recipient Turn. Both return a durable receipt immediately; unknown source state does not release delivery. Delayed messages never auto-Steer or block immediate consultation or GUI input. Coordination remains immediate.
Only direct parents cancel pending child receipts, stop a specified child Turn, or explicitly steer a running child Turn. Steer requires target and get.currentTurn.turnId (WithMate, not native Provider ID) and message; Codex and Antigravity support it when the exact Turn accepts input. It uses the running settings and never starts a Turn or automatically falls back to enqueue. applied/not-applied and SESSION_STEER_UNKNOWN (effect unknown) are distinct; inspect list-execution-inputs/get-execution-input and inputOrigin, including unresolved records, before deciding what to do. Never automatically resend unknown delivery. Queue editing, Role promotion, user answering or approval is not exposed.
create-child: ${SESSION_OPERATION_DESCRIPTIONS.create_child}
start-subagent: ${SESSION_OPERATION_DESCRIPTIONS.start_subagent}
list-subagents: ${SESSION_OPERATION_DESCRIPTIONS.list_subagents}
list-crew-subagents: ${SESSION_OPERATION_DESCRIPTIONS.list_crew_subagents}
${SESSION_OPERATING_POLICY_READ_NOTICE} CLI operation names use hyphens instead of underscores.
For consultation, create then deliver to the saved actual caller; the authorized respondent may escalate the same record to the user. Agent answers return directly to the immutable initiator. Save+queue delivery is atomic; reading does not consume answers. Withdrawal retains valid answers and accepted deliveries; only trusted GUI creates real user answers.
Enqueue and get-receipt require a UUID requestId. On unknown enqueue outcome recover using get-receipt with the original requestId; never automatically create a new request.
${LOCAL_PR_AGENT_WORKFLOW}
pr-list: ${SESSION_OPERATION_DESCRIPTIONS.pr_list}
pr-get: ${SESSION_OPERATION_DESCRIPTIONS.pr_get}
pr-request-approval: ${SESSION_OPERATION_DESCRIPTIONS.pr_request_approval}
pr-set-review-contact: ${SESSION_OPERATION_DESCRIPTIONS.pr_set_review_contact}
pr-reopen: ${SESSION_OPERATION_DESCRIPTIONS.pr_reopen}
pr-comment: ${SESSION_OPERATION_DESCRIPTIONS.pr_comment}
pr-repository-conditions-list: ${SESSION_OPERATION_DESCRIPTIONS.pr_repository_conditions_list}
pr-repository-condition-update: ${SESSION_OPERATION_DESCRIPTIONS.pr_repository_condition_update}
pr-conditions-list: ${SESSION_OPERATION_DESCRIPTIONS.pr_conditions_list}
pr-condition-update: ${SESSION_OPERATION_DESCRIPTIONS.pr_condition_update}
pr-ci-log: ${SESSION_OPERATION_DESCRIPTIONS.pr_ci_log}
Use schema for exact shared input schemas and operation descriptions.
`;
/** コマンド名を内部名に正規化し、単一のJSON入力元と接続先オプションを読み取る。 */
export async function parseWithMateSessionCliArgs(
  args: readonly string[],
  deps: Pick<SessionCliDeps, "stdin" | "readFile"> = {},
) {
  const command = (args[0] ?? "help").replaceAll("-", "_");
  if (
    command !== "help" &&
    command !== "schema" &&
    !operations.includes(command as SessionOperation)
  )
    throw new SessionCliUsageError(`Unknown command: ${args[0]}`);
  let body: unknown = {};
  let inputSeen = false;
  const connection: Pick<
    SessionRuntimeClientDeps,
    "apiUrl" | "applicationInstanceId" | "runtimeGenerationId"
  > = {};
  for (let index = 1; index < args.length; index++) {
    const option = args[index];
    /** 現在のオプションの値を消費し、省略や次の長形式オプションを値として扱わない。 */
    const take = () => {
      const value = args[++index];
      if (!value || value.startsWith("--"))
        throw new SessionCliUsageError(`${option} requires a value.`);
      return value;
    };
    if (
      option === "--json" ||
      option === "--file" ||
      option === "--stdin" ||
      option.startsWith("@")
    ) {
      if (inputSeen)
        throw new SessionCliUsageError("Choose one JSON input source.");
      inputSeen = true;
      let raw: string;
      if (option === "--json") raw = take();
      else if (option === "--stdin") {
        const chunks: Buffer[] = [];
        for await (const chunk of deps.stdin ?? process.stdin)
          chunks.push(Buffer.from(chunk));
        raw = Buffer.concat(chunks).toString("utf8");
      } else
        raw = await (deps.readFile ?? readFile)(
          option === "--file" ? take() : option.slice(1),
          "utf8",
        );
      try {
        body = JSON.parse(raw);
      } catch {
        throw new SessionCliUsageError("Input must contain valid JSON.");
      }
    } else if (option === "--api-url") connection.apiUrl = take();
    else if (option === "--instance") connection.applicationInstanceId = take();
    else if (option === "--generation") connection.runtimeGenerationId = take();
    else throw new SessionCliUsageError(`Unknown option: ${option}`);
  }
  return {
    command: command as SessionOperation | "help" | "schema",
    body,
    ...connection,
  };
}
/** ヘルプとスキーマはローカルで出力し、操作の応答を標準出力と終了コードに変換する。 */
export async function runWithMateSessionCli(
  args: readonly string[],
  deps: SessionCliDeps = {},
): Promise<number> {
  const stdout = deps.stdout ?? process.stdout;
  try {
    const request = await parseWithMateSessionCliArgs(args, deps);
    if (request.command === "help") {
      stdout.write(SESSION_CLI_HELP);
      return 0;
    }
    if (request.command === "schema") {
      stdout.write(
        `${JSON.stringify({ resultEnvelope: z.toJSONSchema(sessionOperationResultSchema), operations: Object.fromEntries(operations.map((operation) => [operation, { description: SESSION_OPERATION_DESCRIPTIONS[operation], input: sessionOperationInputJsonSchema(operation), success: z.toJSONSchema(sessionOperationSuccessSchemas[operation], { unrepresentable: "any" }) }])) })}\n`,
      );
      return 0;
    }
    const value = await callSessionRuntime(request.command, request.body, {
      ...deps,
      ...request,
    });
    stdout.write(`${JSON.stringify(value)}\n`);
    return value.ok === false
      ? value.code === "SESSION_TRANSPORT_ERROR" ||
        (typeof value.code === "string" &&
          value.code.startsWith("WITHMATE_RUNTIME_"))
        ? 3
        : value.code === "SESSION_INVALID_REQUEST"
          ? 2
          : 1
      : 0;
  } catch (error) {
    const usage = error instanceof SessionCliUsageError;
    stdout.write(
      `${JSON.stringify(usage ? { ok: false, code: "SESSION_INVALID_REQUEST", message: error.message, effect: "none" } : createSessionTransportError())}\n`,
    );
    (deps.stderr ?? process.stderr).write(
      `${error instanceof Error ? error.message : "Session CLI failed."}\n`,
    );
    return usage ? 2 : 3;
  }
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  process.exitCode = await runWithMateSessionCli(process.argv.slice(2));
