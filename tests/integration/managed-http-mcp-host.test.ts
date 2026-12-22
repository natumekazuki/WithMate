import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import {
  AgentRuntimeBindingRegistry,
  type ProviderAgentRuntimeBindingProjection,
} from "../../src-electron/providers/agent-runtime-binding.js";
import { ProviderAgentRuntimeTurnCoordinator } from "../../src-electron/providers/provider-agent-runtime-turn-coordinator.js";
import {
  GlossaryApplicationService,
  projectGlossaryCheckoutAuthority,
} from "../../src-electron/glossary/glossary-application-service.js";
import { GlossaryRuntimeService } from "../../src-electron/glossary/glossary-runtime-service.js";
import { getGlossaryAgentRuntimeOperations } from "../../src-shared/glossary/glossary-operation-schema.js";
import { GLOSSARY_MCP_TOOL_DEFINITIONS } from "../../src-electron/platform/mcp/withmate-glossary-mcp.js";
import { WITHMATE_MANAGED_MCP_TOKEN_HEADER } from "../../src-electron/providers/managed-http-mcp.js";
import { startAgentRuntimeApi } from "../../src-electron/platform/agent-runtime/runtime-api.js";

/** 一時 checkout と実 HTTP リスナーを立て、turn 発行から Glossary の保存までを同じ runtime に接続する。 */
async function fixture() {
  const directory = await mkdtemp(join(tmpdir(), "withmate-managed-http-"));
  await promisify(execFile)(
    "git",
    ["init", "--quiet", "--initial-branch=main", directory],
    { windowsHide: true },
  );
  const bindings = new AgentRuntimeBindingRegistry();
  const turns = new ProviderAgentRuntimeTurnCoordinator();
  const glossaryApplication = new GlossaryApplicationService();
  const checkout = await glossaryApplication.resolvePrimaryCheckout(directory);
  const glossary = new GlossaryRuntimeService({
    applicationService: glossaryApplication,
    bindingRegistry: bindings,
    providerAgentRuntimeTurns: turns,
    /** テスト上の各 actor を同じ一時 checkout に向け、turn の主体だけを分ける。 */
    resolveActorSession: (id) => ({
      id,
      providerId: "codex",
      characterId: "character",
      workspacePath: directory,
    }),
    /** 能動作成枠を 1 件に固定する。保存を試すケースでは明示作成を使う。 */
    getProactiveCreateLimit: () => 1,
  });
  const runtime = await startAgentRuntimeApi({
    applicationInstanceId: "11111111-1111-4111-8111-111111111111",
    buildChannel: "development",
    registryDirectoryPath: join(directory, "runtime-registry"),
    /** テスト用の一時ディレクトリでは runtime パスの検証を省く。 */
    runtimePathSecurity: async () => {},
    agentRuntimeBindingRegistry: bindings,
    providerAgentRuntimeTurns: turns,
    /** HTTP リスナーから届いた拡張操作を Glossary の実サービスへ渡す。 */
    routeAgentRuntimeExtension: (request) => glossary.route(request),
  });
  const owner = {
    applicationInstanceId: runtime.applicationInstanceId,
    runtimeGenerationId: runtime.runtimeGenerationId,
  };
  const host = runtime.managedMcp;
  const clients: Client[] = [];
  /** 指定 actor の binding を使って新しい turn を開始し、その handle に紐づく HTTP 認証情報を発行する。 */
  async function begin(actorSessionId = "actor-a", signal?: AbortSignal) {
    const projection = bindings.issueOrReuse({
      actorSessionId,
      providerId: "codex",
      operationGrants: getGlossaryAgentRuntimeOperations(),
      authoritySnapshot: {
        userId: "local-user",
        characterId: "character",
        allowedProjectIds: [],
        glossaryPrimaryCheckout: projectGlossaryCheckoutAuthority(checkout),
      },
    });
    const turn = await glossary.beginProviderTurn(actorSessionId, {
      ...projection,
      runtimeOwner: owner,
    });
    const managedMcp = host.issue(turn.binding, turn.handle, signal);
    return { ...turn, binding: { ...turn.binding, managedMcp } };
  }
  /** turn の URL と token で実 MCP クライアントを接続し、終了時に閉じる対象として保持する。 */
  async function connect(binding: ProviderAgentRuntimeBindingProjection) {
    const client = new Client({ name: "http-integration", version: "1" });
    clients.push(client);
    const transport = new StreamableHTTPClientTransport(
      new URL(binding.managedMcp!.glossaryUrl),
      {
        requestInit: {
          headers: {
            [WITHMATE_MANAGED_MCP_TOKEN_HEADER]: binding.managedMcp!.token,
          },
        },
      },
    );
    await client.connect(transport);
    return { client, transport };
  }
  return {
    begin,
    connect,
    host,
    bindings,
    directory,
    glossary,
    owner,
    /** クライアントとリスナーを先に閉じてから、runtime と一時 checkout を片付ける。 */
    async close() {
      await Promise.all(clients.map((client) => client.close()));
      await host.stop();
      await runtime.stop();
      await rm(directory, { recursive: true, force: true });
    },
  };
}

/** 公開ツール一覧と checkout への書き込みを確認し、プロトコルセッションを張り直しても同じ turn を使えることを確かめる。 */
test("shared HTTP MCP preserves canonical glossary tools and actor-bound operations", async () => {
  const f = await fixture();
  try {
    const turn = await f.begin();
    const glossary = await f.connect(turn.binding);
    assert.deepEqual(
      (await glossary.client.listTools()).tools.map((tool) => tool.name).sort(),
      GLOSSARY_MCP_TOOL_DEFINITIONS.map((tool) => tool.name).sort(),
    );
    assert.notEqual(
      (
        await glossary.client.callTool({
          name: "glossary.list_targets",
          arguments: {},
        })
      ).isError,
      true,
    );
    const created = await glossary.client.callTool({
      name: "glossary.create",
      arguments: {
        selector: { kind: "primary" },
        mode: "explicit",
        entry: { term: "Captured", definition: "Actor-bound HTTP" },
      },
    });
    assert.notEqual(created.isError, true, JSON.stringify(created));
    assert.match(
      await readFile(join(f.directory, ".withmate", "glossary.yaml"), "utf8"),
      /Captured/,
    );
    const before = turn.binding.managedMcp!.token;
    await glossary.transport.terminateSession();
    const reconnected = await f.connect(turn.binding);
    assert.notEqual(
      (
        await reconnected.client.callTool({
          name: "glossary.list_targets",
          arguments: {},
        })
      ).isError,
      true,
    );
    assert.equal(f.host.issue(turn.binding, turn.handle).token, before);
  } finally {
    await f.close();
  }
});

/** HTTP のセッション識別子だけでは認可されず、旧 turn の取り消しと後処理が次の turn を失効させないことを確認する。 */
test("HTTP session selectors never replace captured turn credentials", async () => {
  const f = await fixture();
  try {
    const cancel = new AbortController();
    const old = await f.begin("actor-a", cancel.signal);
    const other = await f.begin("actor-b");
    const memory = await f.connect(old.binding);
    const url = old.binding.managedMcp!.glossaryUrl;
    for (const method of ["GET", "DELETE", "POST"]) {
      assert.equal(
        (
          await fetch(url, {
            method,
            headers: { "mcp-session-id": memory.transport.sessionId! },
          })
        ).status,
        401,
      );
    }
    const cross = await fetch(url, {
      method: "DELETE",
      headers: {
        "mcp-session-id": memory.transport.sessionId!,
        [WITHMATE_MANAGED_MCP_TOKEN_HEADER]: other.binding.managedMcp!.token,
      },
    });
    assert.equal(cross.status, 404);
    assert.equal(
      (
        await fetch(url, {
          method: "GET",
          headers: {
            [WITHMATE_MANAGED_MCP_TOKEN_HEADER]: old.binding.managedMcp!.token,
            origin: "http://localhost",
          },
        })
      ).status,
      403,
    );
    cancel.abort();
    assert.equal(
      Atomics.load(new Int32Array(old.handle.revocationState), 0),
      1,
    );
    const next = await f.begin();
    assert.notEqual(
      next.binding.managedMcp!.token,
      old.binding.managedMcp!.token,
    );
    f.host.release(old.handle);
    f.glossary.endProviderTurn(old.handle);
    assert.equal(
      (
        await fetch(url, {
          headers: {
            [WITHMATE_MANAGED_MCP_TOKEN_HEADER]: old.binding.managedMcp!.token,
          },
        })
      ).status,
      401,
    );
    const live = await f.connect(next.binding);
    assert.notEqual(
      (
        await live.client.callTool({
          name: "glossary.list_targets",
          arguments: {},
        })
      ).isError,
      true,
    );
  } finally {
    await f.close();
  }
});

/**
 * 異なる runtime 世代への token 発行を拒否し、binding 撤回とホスト停止の双方で共有失効状態が更新されることを確認する。
 * 接続を閉じるだけでは、Worker で待機中の書き込みまで止められない。
 */
test("binding revocation and host shutdown revoke the captured shared state", async () => {
  const f = await fixture();
  try {
    const old = await f.begin();
    assert.throws(() =>
      f.host.issue(
        {
          ...old.binding,
          runtimeOwner: {
            ...f.owner,
            runtimeGenerationId: "another-generation",
          },
        },
        old.handle,
      ),
    );
    f.bindings.revokeSession("actor-a");
    assert.equal(
      Atomics.load(new Int32Array(old.handle.revocationState), 0),
      1,
    );
    assert.equal(
      (
        await fetch(old.binding.managedMcp!.glossaryUrl, {
          headers: {
            [WITHMATE_MANAGED_MCP_TOKEN_HEADER]: old.binding.managedMcp!.token,
          },
        })
      ).status,
      401,
    );
    const next = await f.begin();
    const connected = await f.connect(next.binding);
    assert.notEqual(
      (
        await connected.client.callTool({
          name: "glossary.list_targets",
          arguments: {},
        })
      ).isError,
      true,
    );
    await f.host.stop();
    assert.equal(
      Atomics.load(new Int32Array(next.handle.revocationState), 0),
      1,
    );
    assert.throws(() => f.host.issue(next.binding, next.handle), /unavailable/);
  } finally {
    await f.close();
  }
});
