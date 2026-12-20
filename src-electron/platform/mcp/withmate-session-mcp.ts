import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { isSessionOperatingPolicyOperation } from "../../../src-shared/session/session-operating-policy.js";
import { isSessionCommandOperation } from "../../../src-shared/session/session-command.js";
import { isSessionScheduleAgentOperation } from "../../../src-shared/session/session-schedule-agent-operations.js";
import { isLocalPrAgentOperation } from "../../../src-shared/local-pr/local-pr-agent-operations.js";
import {
  sessionOperationRequestSchemas,
  sessionOperationInputJsonSchema,
  sessionOperationOutputSchema,
  SESSION_AGENT_INSTRUCTIONS,
  SESSION_OPERATION_DESCRIPTIONS,
  SESSION_READ_OPERATIONS,
  type SessionOperation,
} from "../../../src-shared/session/session-management-contract.js";
import {
  callSessionRuntime,
  type SessionRuntimeClientDeps,
} from "./withmate-session-runtime-client.js";

/** 共通の要求・結果契約から Session ツールを登録し、実行をランタイムクライアントに委ねる。 */
export function createWithMateSessionMcpServer(
  deps: SessionRuntimeClientDeps,
  nameSeparator: "." | "_" = ".",
): McpServer {
  const server = new McpServer(
    { name: "withmate-session", version: "1.0.0" },
    {
      instructions: SESSION_AGENT_INSTRUCTIONS,
    },
  );
  for (const operation of Object.keys(
    sessionOperationRequestSchemas,
  ) as SessionOperation[]) {
    const read = SESSION_READ_OPERATIONS.includes(operation);
    const requestSchema = sessionOperationRequestSchemas[operation];
    // 厳密なスキーマを公開しつつ、実際の引数は共通クライアントで検証する。
    // これにより SDK が共通の SESSION_INVALID_REQUEST/effect エンベロープをテキストだけのエラーに置き換えない。
    const inputSchema =
      isLocalPrAgentOperation(operation) ||
      isSessionScheduleAgentOperation(operation) ||
      isSessionOperatingPolicyOperation(operation) ||
      isSessionCommandOperation(operation) ||
      operation === "get_instructions" ||
      operation === "get_turn_context" ||
      operation === "set_user_mention" ||
      operation === "list_logs" ||
      operation === "list_live_requests" ||
      operation === "answer_live_request" ||
      operation === "collect_turn_input" ||
      operation === "create_child" ||
      operation === "start_subagent" ||
      operation === "list_subagents" ||
      operation === "list_crew_subagents" ||
      operation === "set_instructions"
        ? z.looseObject({}).meta(sessionOperationInputJsonSchema(operation))
        : requestSchema;
    const canScheduleCommand =
      operation === "schedule_create" ||
      operation === "schedule_update" ||
      operation === "schedule_retry" ||
      operation === "schedule_resume";
    server.registerTool(
      `session${nameSeparator}${operation}`,
      {
        description: SESSION_OPERATION_DESCRIPTIONS[operation],
        inputSchema,
        outputSchema: sessionOperationOutputSchema(operation),
        annotations: {
          readOnlyHint: read,
          destructiveHint:
            canScheduleCommand ||
            operation === "cancel_receipt" ||
            operation === "schedule_cancel" ||
            operation === "schedule_delete" ||
            operation === "command_run" ||
            operation === "command_retry" ||
            operation === "command_delete" ||
            operation === "command_cancel" ||
            operation === "command_stop" ||
            operation === "stop_turn" ||
            operation === "set_selection_policy" ||
            operation === "set_worktree_root" ||
            operation === "set_instructions" ||
            operation === "set_worktree_repository" ||
            operation === "repository_move" ||
            operation === "pr_close" ||
            operation === "pr_ci_run" ||
            operation === "pr_ci_cancel" ||
            operation === "pr_merge",
          idempotentHint:
            read ||
            operation === "set_user_mention" ||
            operation === "pr_request_approval" ||
            operation === "enqueue" ||
            operation === "command_run" ||
            operation === "command_retry" ||
            operation === "schedule_retry" ||
            operation === "coordination_get",
          openWorldHint:
            canScheduleCommand ||
            operation === "pr_ci_run" ||
            operation === "command_retry" ||
            operation === "command_run",
        },
      },
      async (input: Record<string, unknown>) => {
        const value = await callSessionRuntime(operation, input, deps);
        return {
          content: [{ type: "text" as const, text: JSON.stringify(value) }],
          structuredContent: value,
          ...(value.ok === false ? { isError: true } : {}),
        };
      },
    );
  }
  return server;
}
