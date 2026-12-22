import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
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
    const canScheduleCommand =
      operation === "schedule_create" ||
      operation === "schedule_update" ||
      operation === "schedule_retry" ||
      operation === "schedule_resume";
    server.registerTool(
      `session${nameSeparator}${operation}`,
      {
        description: SESSION_OPERATION_DESCRIPTIONS[operation],
        // SDK の先行検証で構造化エラーを失わないよう、厳密な公開スキーマはメタデータとして渡す。
        inputSchema: z
          .looseObject({})
          .meta(sessionOperationInputJsonSchema(operation)),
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
