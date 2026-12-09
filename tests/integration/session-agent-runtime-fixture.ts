import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { startAgentRuntimeApi } from "../../src-electron/platform/agent-runtime/runtime-api.js";
import { resolveAgentRuntimeApi } from "../../src-electron/platform/agent-runtime/runtime-client.js";
import { AgentRuntimeBindingRegistry } from "../../src-electron/providers/agent-runtime-binding.js";
import { WITHMATE_MANAGED_MCP_TOKEN_HEADER } from "../../src-electron/providers/managed-http-mcp.js";
import { ProviderAgentRuntimeTurnCoordinator } from "../../src-electron/providers/provider-agent-runtime-turn-coordinator.js";
import type { SessionManagementApplication } from "../../src-electron/session/session-management-application.js";
import { SessionManagementRuntimeService } from "../../src-electron/session/session-management-runtime-service.js";
import { getSessionAgentRuntimeOperations } from "../../src-shared/session/session-management-contract.js";
import type { SessionTarget } from "../../src-shared/session/session-target.js";

const bundledCli = fileURLToPath(
  new URL("../../resources/cli/withmate-session.mjs", import.meta.url),
);

/** 隔離ランタイムに、同じ binding と Turn で実 HTTP MCP と配布 CLI を接続する。 */
export async function startSessionAgentRuntimeFixture(
  directory: string,
  application: SessionManagementApplication,
) {
  const registryDirectoryPath = join(directory, "runtime-registry");
  const bindings = new AgentRuntimeBindingRegistry();
  const turns = new ProviderAgentRuntimeTurnCoordinator();
  const service = new SessionManagementRuntimeService({
    application,
    bindingRegistry: bindings,
    providerAgentRuntimeTurns: turns,
  });
  const runtime = await startAgentRuntimeApi({
    applicationInstanceId: randomUUID(),
    buildChannel: "development",
    registryDirectoryPath,
    /** 隔離レジストリの OS 権限には触れず、実通信の認証を確認する。 */
    runtimePathSecurity: async () => {},
    agentRuntimeBindingRegistry: bindings,
    providerAgentRuntimeTurns: turns,
    /** 管理対象 MCP と CLI を実運用と同じルーターへ送る。 */
    routeAgentRuntimeExtension: (request) => service.route(request),
  });
  const owner = {
    applicationInstanceId: runtime.applicationInstanceId,
    runtimeGenerationId: runtime.runtimeGenerationId,
  };
  const resolved = await resolveAgentRuntimeApi({
    adapter: "mcp",
    env: {},
    registryRootDirectoryPath: registryDirectoryPath,
    ...owner,
  });
  if (resolved.kind !== "selected") {
    await runtime.stop();
    throw new Error("Fixture runtime discovery failed.");
  }
  const { connection } = resolved;

  /** 保存済みの個体・Turn に対し、実際の両入口の認証情報を発行する。 */
  const bind = async (
    target: SessionTarget,
    sessionTurnId?: string,
    {
      sessionKind = "default",
      expiresAt,
    }: { sessionKind?: string; expiresAt?: string } = {},
  ) => {
    const binding = bindings.issueOrReuse({
      actorSessionId: target.sessionId,
      providerId: "codex",
      authoritySnapshot: {
        sessionKind,
        sessionIdentity: target,
        sessionWorkspacePath: directory,
      },
      operationGrants: getSessionAgentRuntimeOperations(),
      expiresAt,
    });
    const turn = turns.begin({
      actorSessionId: target.sessionId,
      providerId: "codex",
      sessionTurnId,
    });
    const mcp = runtime.managedMcp.issue(
      { ...binding, runtimeOwner: owner, turnCapability: turn.capability },
      turn,
    );
    assert.ok(mcp.sessionUrl);
    const client = new Client({
      name: "session-runtime-fixture",
      version: "1",
    });
    await client.connect(
      new StreamableHTTPClientTransport(new URL(mcp.sessionUrl), {
        requestInit: {
          headers: { [WITHMATE_MANAGED_MCP_TOKEN_HEADER]: mcp.token },
        },
      }),
    );
    return {
      turn,
      client,
      sessionUrl: mcp.sessionUrl,
      /** 配布 CLI を別プロセスで起動し、失敗時も終了コードと公開 JSON を返す。 */
      cli: async (args: string[], override: NodeJS.ProcessEnv = {}) => {
        try {
          const result = await promisify(execFile)(
            process.execPath,
            [bundledCli, ...args],
            {
              cwd: directory,
              windowsHide: true,
              env: {
                ...process.env,
                WITHMATE_AGENT_RUNTIME_BINDING_REQUIRED: "1",
                WITHMATE_AGENT_RUNTIME_BINDING_REFERENCE:
                  binding.bindingReference,
                WITHMATE_AGENT_RUNTIME_TURN_CAPABILITY: turn.capability,
                WITHMATE_AGENT_RUNTIME_APPLICATION_INSTANCE_ID:
                  owner.applicationInstanceId,
                WITHMATE_AGENT_RUNTIME_GENERATION_ID: owner.runtimeGenerationId,
                WITHMATE_AGENT_RUNTIME_API_URL: connection.api.baseUrl,
                WITHMATE_AGENT_RUNTIME_API_SECRET: connection.api.apiSecret,
                WITHMATE_AGENT_RUNTIME_MCP_API_SECRET:
                  connection.credential.adapterSecret,
                ...override,
              },
            },
          );
          return { exit: 0, stdout: result.stdout };
        } catch (error) {
          const failure = error as { code: number; stdout: string };
          return { exit: failure.code, stdout: failure.stdout };
        }
      },
    };
  };
  return { runtime, bindings, turns, bind };
}
