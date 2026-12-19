import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { runWithMateSessionCli } from "../../src-cli/session/withmate-session.js";
import {
  startAgentRuntimeApi,
  type AgentRuntimeApiHandle,
} from "../../src-electron/platform/agent-runtime/runtime-api.js";
import { resolveAgentRuntimeApi } from "../../src-electron/platform/agent-runtime/runtime-client.js";
import { AgentRuntimeBindingRegistry } from "../../src-electron/providers/agent-runtime-binding.js";
import { WITHMATE_MANAGED_MCP_TOKEN_HEADER } from "../../src-electron/providers/managed-http-mcp.js";
import { ProviderAgentRuntimeTurnCoordinator } from "../../src-electron/providers/provider-agent-runtime-turn-coordinator.js";
import { SessionManagementApplication } from "../../src-electron/session/session-management-application.js";
import { SessionManagementRuntimeService } from "../../src-electron/session/session-management-runtime-service.js";
import { createV6StorageWorkerBundle } from "../../src-electron/storage/storage-worker-bundle.js";
import { getSessionAgentRuntimeOperations } from "../../src-shared/session/session-management-contract.js";
import type { LiveSessionRunState } from "../../src-shared/session/runtime-state.js";
import {
  type MainSessionTarget,
  type SessionTarget,
} from "../../src-shared/session/session-target.js";
import {
  buildNewSession,
  getSessionIncarnationId,
} from "../../src-shared/session/session-state.js";

// @test-value v2
// kind = "contract"
// claim = "Crew の管理子状態は実呼出元と所属を区別し、他 Crew・旧世代・要求本文を出さず、既存の操作権限を拡大しない"
// oracle = { type = "contract", ref = "src-shared/session/session-management-contract.ts list_crew_subagents" }
// fault = "保存 scope や live 世代の混同、詳細または操作権限の漏出、配布 CLI と MCP の公開契約の不一致"
// observable = "両入口の JSON・禁止コード・CLI 終了コードと公開入力スキーマ"
// observation_boundary = "public-boundary"
// scope = "隔離 DB の Worker → Session runtime → loopback HTTP の実配布 CLI・管理 MCP"
// lifecycle = "permanent"
// impact = "Crew の待機状況を見誤るか、他 Crew の情報や既存の操作境界を越える"
// distinction = "個別の保存・スキーマテストだけでは認証から配布入口までの情報境界を確認できない"
// @end-test-value
/** 管理子の Crew 状態を別の呼出元から読めても、詳細・回答・停止・送信は引き続き拒否する。 */
test("bundled CLI and managed MCP read only current Crew Subagent status", async () => {
  const directory = await mkdtemp(join(tmpdir(), "withmate-crew-subagents-"));
  const dbPath = join(directory, "withmate-v6.db");
  const storage = createV6StorageWorkerBundle({
    dbPath,
    userDataPath: directory,
    workerUrl: new URL(
      "../../src-electron/storage/storage-worker-entry.ts",
      import.meta.url,
    ),
    handlerModule: new URL(
      "../../src-electron/storage/storage-worker-bundle.ts",
      import.meta.url,
    ),
    workerOptions: { execArgv: ["--import", "tsx"] },
  });
  const client = new Client({ name: "crew-subagents", version: "1" });
  let api: AgentRuntimeApiHandle | undefined;
  try {
    await storage.initialize();
    const { session, auxiliary } = storage.stores;
    /** Crew ルートと正規の Main 子を作り、認証に使う保存世代を返す。 */
    const main = async (
      id: string,
      parent?: MainSessionTarget,
      sessionKind?: "character-authoring",
    ): Promise<MainSessionTarget> => {
      const saved = await session.insertSession(
        buildNewSession({
          id,
          taskTitle: id,
          workspaceLabel: "Workspace",
          workspacePath: directory,
          branch: "main",
          characterId: "unknown",
          character: "Unknown",
          characterIconPath: "",
          characterThemeColors: { main: "#112233", sub: "#223344" },
          provider: "codex",
          sessionKind,
          approvalMode: "on-request",
          sessionRole: sessionKind
            ? undefined
            : parent
              ? "executor"
              : "overall-coordinator",
          rootSessionId: parent?.sessionId ?? id,
          parentSessionId: parent?.sessionId,
          createdBySessionId: parent?.sessionId,
        }),
      );
      return {
        kind: "main",
        sessionId: id,
        incarnationId: getSessionIncarnationId(saved),
      };
    };
    const root = await main("root");
    const reader = await main("reader", root);
    const peer = await main("peer", root);
    const other = await main("other");
    const authoring = await main("authoring", undefined, "character-authoring");
    const db = new DatabaseSync(dbPath);
    /** 手動 Aux と管理子の双方で所属を含めて照合する。 */
    type AuxTarget = Extract<SessionTarget, { kind: "auxiliary" }>;
    /** 保存済み管理子と手動 Aux を配置する。旧世代の呼出元も表現するため、この準備だけは DB に直接書く。 */
    const aux = (
      id: string,
      owner: MainSessionTarget,
      caller?: SessionTarget,
    ): AuxTarget => {
      const incarnationId = `gen-${id}`;
      db.prepare(
        `INSERT INTO auxiliary_sessions(id,parent_session_id,created_at,updated_at,title,description)
        VALUES (?,?,?,?,'private task title','private task description')`,
      ).run(id, owner.sessionId, incarnationId, id);
      if (caller)
        db.prepare("INSERT INTO managed_subagent_callers VALUES (?, ?, ?)").run(
          id,
          JSON.stringify(caller),
          randomUUID(),
        );
      return {
        kind: "auxiliary",
        sessionId: id,
        incarnationId,
        mainSessionId: owner.sessionId,
        mainIncarnationId: owner.incarnationId,
      };
    };
    let byMain: AuxTarget,
      byAux: AuxTarget,
      otherChild: AuxTarget,
      peerAux: AuxTarget;
    try {
      peerAux = aux("peer-aux", peer);
      byMain = aux("by-main", root, root);
      byAux = aux("by-aux", peer, peerAux);
      otherChild = aux("other-child", other, other);
      aux("obsolete-main", root, { ...root, incarnationId: "old-main" });
      aux("obsolete-aux", peer, { ...peerAux, incarnationId: "old-aux" });
    } finally {
      db.close();
    }
    /** 保存状態と異なるライブ実行と、別世代の取り残しを Monitor と同じ形で供給する。 */
    const live = (
      target: AuxTarget,
      sessionIncarnationId: string,
    ): LiveSessionRunState => ({
      sessionId: target.sessionId,
      sessionIncarnationId,
      threadId: "private native thread",
      runState: "running",
      assistantText: "private conversation",
      steps: [],
      backgroundTasks: [],
      usage: null,
      errorMessage: "",
      approvalRequest: null,
      elicitationRequest: {
        requestId: "private request id",
        provider: "codex",
        mode: "form",
        message: "private question",
        fields: [
          {
            name: "token",
            type: "text",
            title: "Token",
            required: true,
            secret: true,
            defaultValue: "private token",
          },
        ],
      },
    });
    const runs = new Map([
      [byAux.sessionId, live(byAux, byAux.incarnationId)],
      [byMain.sessionId, live(byMain, "old-child")],
    ]);
    /** 状態を読むだけの相手が既存の詳細や書き込みへ到達した場合はテストを失敗させる。 */
    const unused = async () => {
      throw new Error("Unexpected operation");
    };
    const application = new SessionManagementApplication({
      /** 詳細や操作の対象は実ストアで解決する。 */
      readSessionScope: (actor, selection) =>
        session.readSessionManagementScope(actor, selection),
      crewSubagents: {
        /** 本番と同じ Worker の Crew 照会を使う。 */
        list: (actor) => auxiliary.listCrewManagedSubagents(actor),
        /** 保存と異なるライブ状態を投影できるようにする。 */
        getLiveRun: (id) => runs.get(id) ?? null,
      },
      liveRequests: { list: unused, answer: unused },
      getInstructions: unused,
      setInstructions: unused,
      operatingPolicy: unused,
      /** Session リンクの照会は保存メタデータだけで、実行中の Turn はない。 */
      currentTurn: async () => ({ turnId: null, receipt: null, origin: null }),
      /** 公開される保存先も一時 fixture の外へは出さない。 */
      crewFolder: async (actor) => ({
        rootSessionId: actor.rootSessionId,
        path: directory,
      }),
      directories: unused,
      updateMetadata: unused,
      enqueue: unused,
      getReceipt: unused,
      cancelReceipt: unused,
      stopTurn: unused,
      steer: unused,
      readExecution: unused,
      createChild: unused,
      catalog: unused,
      coordinate: unused,
    });
    const bindings = new AgentRuntimeBindingRegistry();
    const turns = new ProviderAgentRuntimeTurnCoordinator();
    const runtime = new SessionManagementRuntimeService({
      application,
      bindingRegistry: bindings,
      providerAgentRuntimeTurns: turns,
    });
    const registryRootDirectoryPath = join(directory, "runtime");
    api = await startAgentRuntimeApi({
      applicationInstanceId: randomUUID(),
      buildChannel: "development",
      registryDirectoryPath: registryRootDirectoryPath,
      /** 隔離ディレクトリを使い、loopback のアダプター認証は本番どおりに通す。 */
      runtimePathSecurity: async () => {},
      agentRuntimeBindingRegistry: bindings,
      providerAgentRuntimeTurns: turns,
      /** 受信した操作を認可と失効判定の本番ルーターに渡す。 */
      routeAgentRuntimeExtension: (request) => runtime.route(request),
    });
    const runtimeOwner = {
      applicationInstanceId: api.applicationInstanceId,
      runtimeGenerationId: api.runtimeGenerationId,
    };
    const resolved = await resolveAgentRuntimeApi({
      adapter: "cli",
      env: {},
      registryRootDirectoryPath,
      ...runtimeOwner,
    });
    assert.equal(resolved.kind, "selected");
    /** 認証済み接続・provider capability と指定された保存個体を関連付ける。 */
    const bind = (identity: SessionTarget) => {
      const binding = bindings.issueOrReuse({
        actorSessionId: identity.sessionId,
        providerId: "codex",
        authoritySnapshot: { sessionIdentity: identity },
        operationGrants: getSessionAgentRuntimeOperations(),
      });
      const turn = turns.begin({
        actorSessionId: identity.sessionId,
        providerId: "codex",
      });
      return { binding, turn };
    };
    const actor = bind(reader);
    const mcp = api.managedMcp.issue(
      {
        ...actor.binding,
        runtimeOwner,
        turnCapability: actor.turn.capability,
      },
      actor.turn,
    );
    assert.ok(mcp.sessionUrl);
    await client.connect(
      new StreamableHTTPClientTransport(new URL(mcp.sessionUrl), {
        requestInit: {
          headers: { [WITHMATE_MANAGED_MCP_TOKEN_HEADER]: mcp.token },
        },
      }),
    );
    const bundle = (await import(
      new URL("../../resources/cli/withmate-session.mjs", import.meta.url).href
    )) as { runWithMateSessionCli: typeof runWithMateSessionCli };
    /** 配布 CLI を実 loopback の接続情報と認証済み環境で実行する。 */
    const cli = async (args: string[], source = actor) => {
      let output = "";
      const exit = await bundle.runWithMateSessionCli(args, {
        connection: resolved.connection,
        env: {
          WITHMATE_AGENT_RUNTIME_BINDING_REFERENCE:
            source.binding.bindingReference,
          WITHMATE_AGENT_RUNTIME_TURN_CAPABILITY: source.turn.capability,
        },
        stdout: {
          /** 公開応答を CLI の標準出力から検証する。 */
          write: (text) => {
            output += String(text);
            return true;
          },
        },
        stderr: {
          /** エラー応答の検証に不要な標準エラーはテスト出力に混ぜない。 */
          write: () => true,
        },
      });
      return { exit, output };
    };
    for (const [identity, kind, title] of [
      [root, "main", "root"],
      [reader, "main", "reader"],
      [peerAux, "auxiliary", "private task title"],
      [byAux, "managed", "private task title"],
    ] as const) {
      const arguments_ = { target: identity };
      const command = await cli(["get", "--json", JSON.stringify(arguments_)]);
      assert.equal(command.exit, 0, command.output);
      const data = JSON.parse(command.output);
      assert.equal(
        data.session.markdownLink,
        `[${title}](withmate://open/session/${kind}/${identity.sessionId}?incarnation=${encodeURIComponent(identity.incarnationId)})`,
      );
      assert.deepEqual(
        (await client.callTool({ name: "session.get", arguments: arguments_ }))
          .structuredContent,
        data,
      );
    }
    const authoringArguments = { target: authoring };
    const authoringResult = await cli([
      "get",
      "--json",
      JSON.stringify(authoringArguments),
    ]);
    assert.equal(authoringResult.exit, 0, authoringResult.output);
    const authoringData = JSON.parse(authoringResult.output);
    assert.equal(authoringData.session.markdownLink, undefined);
    assert.equal(authoringData.session.characterAuthoring, undefined);
    assert.deepEqual(
      (
        await client.callTool({
          name: "session.get",
          arguments: authoringArguments,
        })
      ).structuredContent,
      authoringData,
    );
    const expected = {
      ok: true,
      children: [
        {
          target: byMain,
          caller: root,
          runState: "idle",
          waitingForInput: false,
        },
        {
          target: byAux,
          caller: peerAux,
          runState: "running",
          waitingForInput: true,
        },
      ],
    };
    const listing = await cli(["list-crew-subagents"]);
    assert.equal(listing.exit, 0);
    assert.deepEqual(JSON.parse(listing.output), expected);
    assert.deepEqual(
      (
        await client.callTool({
          name: "session.list_crew_subagents",
          arguments: {},
        })
      ).structuredContent,
      expected,
    );
    const auxActor = bind(peerAux);
    const fromAux = await cli(["list-crew-subagents"], auxActor);
    assert.deepEqual(JSON.parse(fromAux.output), expected);
    turns.end(auxActor.turn);
    runs.set(byMain.sessionId, {
      ...live(byMain, byMain.incarnationId),
      runState: undefined,
      assistantText: "",
      elicitationRequest: null,
      cancellationState: "terminating",
    });
    const terminating = {
      ...expected,
      children: [
        { ...expected.children[0], cancellationState: "terminating" },
        expected.children[1],
      ],
    };
    assert.deepEqual(
      JSON.parse((await cli(["list-crew-subagents"])).output),
      terminating,
    );
    assert.deepEqual(
      (
        await client.callTool({
          name: "session.list_crew_subagents",
          arguments: {},
        })
      ).structuredContent,
      terminating,
    );
    const outside = await cli(["list-crew-subagents"], bind(other));
    assert.deepEqual(JSON.parse(outside.output), {
      ok: true,
      children: [
        {
          target: otherChild,
          caller: other,
          runState: "idle",
          waitingForInput: false,
        },
      ],
    });
    const stale = await cli(
      ["list-crew-subagents"],
      bind({ ...peerAux, incarnationId: "old-reader" }),
    );
    assert.equal(JSON.parse(stale.output).code, "SESSION_ACTOR_UNAVAILABLE");
    const input = { rootSessionId: other.sessionId };
    const rejected = await cli([
      "list-crew-subagents",
      "--json",
      JSON.stringify(input),
    ]);
    assert.equal(rejected.exit, 2);
    assert.equal(JSON.parse(rejected.output).code, "SESSION_INVALID_REQUEST");
    assert.equal(
      (
        await client.callTool({
          name: "session.list_crew_subagents",
          arguments: input,
        })
      ).isError,
      true,
    );
    const normal = await cli(["list"]);
    assert(
      !JSON.parse(normal.output).entries.some(
        (entry: { id: string }) => entry.id === byAux.sessionId,
      ),
    );
    for (const [operation, args, code] of [
      ["list_live_requests", { target: byAux }, "SESSION_FORBIDDEN"],
      [
        "answer_live_request",
        {
          target: byAux,
          turnId: "1",
          requestId: "question",
          response: { action: "cancel" },
        },
        "SESSION_FORBIDDEN",
      ],
      ["stop_turn", { target: byAux, turnId: "1" }, "SESSION_FORBIDDEN"],
      [
        "enqueue",
        { target: byAux, requestId: randomUUID(), message: "Not authorized" },
        "SESSION_FORBIDDEN",
      ],
    ] as const) {
      const result = await client.callTool({
        name: `session.${operation}`,
        arguments: args,
      });
      assert.partialDeepStrictEqual(
        result.structuredContent,
        { code, effect: "none" },
        operation,
      );
      const cliResult = await cli([
        operation.replaceAll("_", "-"),
        "--json",
        JSON.stringify(args),
      ]);
      assert.equal(cliResult.exit, 1, operation);
      assert.partialDeepStrictEqual(
        JSON.parse(cliResult.output),
        { code, effect: "none" },
        operation,
      );
    }
    const tool = (await client.listTools()).tools.find(
      ({ name }) => name === "session.list_crew_subagents",
    );
    assert.equal(tool?.annotations?.readOnlyHint, true);
    assert.equal(tool?.inputSchema.additionalProperties, false);
    const cliSchema = JSON.parse((await cli(["schema"])).output).operations
      .list_crew_subagents;
    assert.equal(cliSchema.input.additionalProperties, false);
    assert.equal(cliSchema.description, tool?.description);
    assert.match(
      (await cli(["help"])).output,
      /list-crew-subagents: Read managed Subagent status/,
    );
    turns.end(actor.turn);
    const expired = await cli(["list-crew-subagents"]);
    assert.equal(JSON.parse(expired.output).code, "SESSION_BINDING_INVALID");
  } finally {
    await client.close();
    await api?.stop();
    await storage.client.close();
    await rm(directory, { recursive: true, force: true });
  }
});
