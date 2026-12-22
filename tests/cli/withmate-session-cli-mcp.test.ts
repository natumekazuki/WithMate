import assert from "node:assert/strict";
import {
  collectedInputQueueId,
  sessionTurnContextSchema,
} from "../../src-shared/session/session-turn-context.js";
import test from "node:test";
import { randomUUID } from "node:crypto";
import {
  access,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { runWithMateSessionCli } from "../../src-cli/session/withmate-session.js";
import { createWithMateSessionMcpServer } from "../../src-electron/platform/mcp/withmate-session-mcp.js";
import type {
  callAgentRuntime,
  AgentRuntimeConnection,
} from "../../src-electron/platform/agent-runtime/runtime-client.js";
import {
  SESSION_RUNTIME_OPERATION_PATHS,
  getSessionAgentRuntimeOperations,
  sessionOperationFailureSchema,
  type SessionOperation,
} from "../../src-shared/session/session-management-contract.js";
import { SessionStorageV6 } from "../../src-electron/session/session-storage-v6.js";
import {
  sessionCommandRequestSchemas,
  type SessionCommandOperation,
} from "../../src-shared/session/session-command.js";
import {
  sessionScheduleAgentRequestSchemas,
  type SessionScheduleAgentOperation,
} from "../../src-shared/session/session-schedule-agent-operations.js";
import { SessionExecutionReadStorage } from "../../src-electron/storage/session-execution-read.js";
import { SessionTurnStorageV6 } from "../../src-electron/session/session-turn-storage-v6.js";
import { SessionTurnQueueStorageV6 } from "../../src-electron/session/session-turn-queue-storage-v6.js";
import { captureSessionExecutionOptions } from "../../src-shared/session/session-execution-options.js";
import { sessionLogResultSchema } from "../../src-shared/session/session-log-read.js";
import { captureSessionTurnQueueDisplay } from "../../src-shared/session/session-turn-queue.js";
import { CoordinationStorageV7 } from "../../src-electron/coordination/coordination-storage-v7.js";
import { CoordinationApplicationService } from "../../src-electron/coordination/coordination-application-service.js";
import { SessionManagementApplication } from "../../src-electron/session/session-management-application.js";
import { SessionManagementRuntimeService } from "../../src-electron/session/session-management-runtime-service.js";
import { SessionPersistenceService } from "../../src-electron/session/session-persistence-service.js";
import { manageSessionDirectories } from "../../src-electron/session/session-directory-management.js";
import { normalizeAppSettings } from "../../src-shared/settings/provider-settings-state.js";
import { AgentRuntimeBindingRegistry } from "../../src-electron/providers/agent-runtime-binding.js";
import { ProviderAgentRuntimeTurnCoordinator } from "../../src-electron/providers/provider-agent-runtime-turn-coordinator.js";
import { resolveRelatedSessions } from "../../src-electron/session/session-relationship-resolver.js";
import { fixtureSessionManagementScope } from "../main/fixtures/session-management-scope.js";
import {
  buildNewSession,
  getSessionIncarnationId,
} from "../../src-shared/session/session-state.js";
const env = {
  WITHMATE_AGENT_RUNTIME_BINDING_REFERENCE: "binding",
  WITHMATE_AGENT_RUNTIME_TURN_CAPABILITY: "turn",
};
const connection: AgentRuntimeConnection = {
  api: {
    baseUrl: "http://127.0.0.1:7777",
    apiSecret: "secret",
    applicationInstanceId: "instance",
    runtimeGenerationId: "generation",
  },
  credential: { adapter: "mcp", adapterSecret: "adapter" },
};
/** 指定の CLI エントリに JSON を渡し、終了コードと構造化された応答を取り出す。既定の実装に加え配布 bundle も同じ方法で呼べる。 */
async function cli(
  command: string,
  body: unknown,
  runtimeCall: typeof callAgentRuntime,
  boundEnv = env,
  run = runWithMateSessionCli,
) {
  let output = "";
  const exit = await run([command, "--json", JSON.stringify(body)], {
    env: boundEnv,
    connection,
    runtimeCall,
    stdout: {
      /** 標準出力の断片をまとめ、CLI の結果を後で JSON として読む。 */
      write: (value) => {
        output += String(value);
        return true;
      },
    },
    stderr: {
      /** テストプロセスに CLI の標準エラーを混ぜない。 */
      write: () => true,
    },
  });
  return { exit, value: JSON.parse(output) as Record<string, unknown> };
}

// @test-value v2
// kind = "contract"
// claim = "配布CLIとMCPは子Main・管理SubagentのCharacterを自動選定し、指名できないことを同じ内容で案内する"
// oracle = { type = "contract", ref = "https://github.com/natumekazuki/WithMate/issues/657" }
// fault = "Characterの指名可否が案内から消えるか、配布CLIとMCPで案内が食い違う"
// observable = "配布CLIのhelp出力とSDKのtools/listに含まれる公開説明"
// observation_boundary = "public-boundary"
// scope = "child-creation-character-help"
// lifecycle = "permanent"
// @end-test-value
/** 配布CLIとMCPで、指名できないことが子の作成前に分かるようにする。 */
test("bundled CLI and MCP describe automatic Character assignment", async () => {
  const bundle = (await import(
    new URL("../../resources/cli/withmate-session.mjs", import.meta.url).href
  )) as { runWithMateSessionCli: typeof runWithMateSessionCli };
  let help = "";
  assert.equal(
    await bundle.runWithMateSessionCli(["help"], {
      stdout: {
        /** 配布CLIの公開案内を比較できるように保存する。 */
        write: (value) => {
          help += String(value);
          return true;
        },
      },
    }),
    0,
  );
  const server = createWithMateSessionMcpServer({ env, connection });
  const client = new Client({ name: "crew-character-help", version: "1" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  try {
    await server.connect(b);
    await client.connect(a);
    const { tools } = await client.listTools();
    for (const operation of ["create_child", "start_subagent"]) {
      const description = tools.find(
        (entry) => entry.name === `session.${operation}`,
      )?.description;
      assert.ok(description, operation);
      assert.ok(
        help
          .split(/\r?\n/)
          .includes(`${operation.replaceAll("_", "-")}: ${description}`),
      );
      assert.match(
        description,
        /Character is assigned automatically and cannot be specified\./,
      );
    }
  } finally {
    await client.close();
    await server.close();
  }
});

// @test-value v2
// kind = "contract"
// claim = "配布CLIとMCPは同じMainの確定スレッドで保存メッセージ・実行・操作を絞り、無効な相手や世代を全履歴へ戻さない"
// oracle = { type = "contract", ref = "docs/design/session-history.md#通常sessionの保存実行読取" }
// fault = "配布側だけthreadを失う、他枠や所属不明のログを混ぜる、相手自身の履歴に置き換える、または相手が不一致でも全履歴を返す"
// observable = "配布CLIとSDK MCPの成功結果、total・元のseq、失敗コードとCLI exit"
// observation_boundary = "public-boundary"
// scope = "合成SQLite → Session管理runtime／application → 配布bundleとSDK MCP（HTTP exchangeのみfixture）"
// lifecycle = "permanent"
// impact = "会話の文脈に無関係な本文を取得したり、要求した枠の履歴を読めなくなる"
// distinction = "storage単体と操作schema比較だけでは配布bundleのparser・実application・両入口の失敗出力を一緒に検証しない"
// @end-test-value
/** 配布 CLI と SDK MCP は保存済み Main の同じ会話スレッドを絞り込み、世代が古いスレッドを全履歴へ拡大せず同じ失敗を返す。 */
test("bundled CLI and MCP read the same Main thread through the persisted runtime", async () => {
  const directory = await mkdtemp(join(tmpdir(), "withmate-thread-api-"));
  const dbPath = join(directory, "sessions.db");
  const sessions = new SessionStorageV6(dbPath),
    queue = new SessionTurnQueueStorageV6(dbPath);
  const turns = new SessionTurnStorageV6(dbPath),
    execution = new SessionExecutionReadStorage(dbPath),
    coordination = new CoordinationStorageV7(dbPath);
  const bindings = new AgentRuntimeBindingRegistry(),
    providerTurns = new ProviderAgentRuntimeTurnCoordinator();
  const client = new Client({ name: "thread-parity", version: "1" });
  try {
    const base = buildNewSession({
      id: "thread-main",
      taskTitle: "Owner",
      workspaceLabel: "Workspace",
      workspacePath: directory,
      branch: "main",
      characterId: "unknown",
      character: "Unknown",
      characterIconPath: "",
      characterThemeColors: { main: "#112233", sub: "#223344" },
      approvalMode: "on-request",
      sessionRole: "overall-coordinator",
      rootSessionId: "thread-main",
    });
    /** 各応答が専有する保存操作。同じ Main の別枠でも混ざらないことを確かめる。 */
    const artifact = (summary: string) => ({
      title: "Saved run",
      activitySummary: [],
      operationTimeline: [{ type: "check", summary }],
      changedFiles: [],
      runChecks: [],
    });
    const main = sessions.insertSession({
      ...base,
      messages: [
        {
          role: "assistant",
          text: "Initial",
          artifact: artifact("Initial check"),
        },
        { role: "user", text: "Follow-up" },
        {
          role: "assistant",
          text: "Response",
          artifact: artifact("Peer check"),
        },
      ],
    });
    const peer = sessions.insertSession({
      ...base,
      id: "thread-peer",
      taskTitle: "Review the migration",
      characterId: "reviewer",
      character: "Reviewer",
      sessionRole: "executor",
      parentSessionId: main.id,
      createdBySessionId: main.id,
      messages: [{ role: "assistant", text: "Peer's own transcript" }],
    });
    /** 履歴の所有者と会話相手を、それぞれ世代付きの Main として指定する。 */
    const exact = (session: typeof main) => ({
      kind: "main" as const,
      sessionId: session.id,
      incarnationId: getSessionIncarnationId(session),
    });
    const target = exact(main),
      thread = exact(peer);
    const otherCrew = exact(
      sessions.insertSession(
        buildNewSession({
          id: "thread-other-crew",
          taskTitle: "Other Crew",
          workspaceLabel: "Workspace",
          workspacePath: directory,
          branch: "main",
          characterId: "unknown",
          character: "Unknown",
          characterIconPath: "",
          characterThemeColors: { main: "#112233", sub: "#223344" },
          approvalMode: "on-request",
        }),
      ),
    );
    const request = {
      clientRequestId: randomUUID(),
      userMessage: "Follow-up",
      submitSource: "composer" as const,
      mainConversationFrame: thread,
      executionOptions: captureSessionExecutionOptions(main),
    };
    const receipt = queue.enqueue(target, {
      request,
      provider: main.provider,
      workspacePath: directory,
      attachments: [],
      origin: {
        kind: "gui",
        operation: "send",
        targetSessionId: target.sessionId,
        targetIncarnationId: target.incarnationId,
      },
    });
    const stored = turns.createSessionTurn({
      sessionId: main.id,
      createdAt: "2026-12-14T12:00:00.000Z",
      phase: "completed",
      provider: main.provider,
      model: main.model,
      reasoningEffort: main.reasoningEffort,
      approvalMode: main.approvalMode,
      threadId: "",
      errorMessage: "",
      userMessageSeq: 1,
      assistantMessageSeq: 2,
    });
    queue.claimNext(target);
    queue.markStarted(target, receipt.id, {
      turnId: String(stored.id),
      userMessageSeq: 1,
    });
    queue.settle(target, receipt.id, "completed");
    const binding = bindings.issueOrReuse({
      actorSessionId: main.id,
      providerId: main.provider,
      authoritySnapshot: { sessionIdentity: target },
      operationGrants: getSessionAgentRuntimeOperations(),
    });
    let turn = providerTurns.begin({
      actorSessionId: main.id,
      providerId: main.provider,
    });
    const boundEnv = {
      WITHMATE_AGENT_RUNTIME_BINDING_REFERENCE: binding.bindingReference,
      WITHMATE_AGENT_RUNTIME_TURN_CAPABILITY: turn.capability,
    };
    /** 履歴参照の検証範囲外の操作に入ったら失敗させる。 */
    const unused = async () => {
      throw new Error("Unexpected operation");
    };
    let expireOnCollectedRead = false;
    const application = new SessionManagementApplication({
      /** 要求元が読める Session の範囲を SQLite の親子関係から解決する。 */
      readSessionScope: async (actor, selection) =>
        sessions.readSessionManagementScope(actor, selection),
      operatingPolicy: unused,
      directories: unused,
      /** 権限を持つ呼出元にテストの現在 Turn を割り当てる。 */
      currentTurn: async () => ({
        turnId: currentTurnId,
        receipt: null,
        origin: null,
      }),
      /** 状態を見せるだけの一覧と、正本に受理を確定する回収を同じ所有者で処理する。 */
      getTurnContext: async (actor, turnId) =>
        queue.readTurnContext(
          {
            kind: actor.kind,
            sessionId: actor.id,
            incarnationId: actor.incarnationId,
          },
          turnId,
        ),
      /** 回収した本文は保存と同じ位置から返し、両方の入口から再取得しても増やさない。 */
      collectTurnInput: async (
        actor,
        turnId,
        receiptId,
        _assertCurrent,
        onCollected,
      ) => {
        const owner = {
          kind: actor.kind,
          sessionId: actor.id,
          incarnationId: actor.incarnationId,
        };
        const receipt = queue.getReceiptById(owner, receiptId)!;
        const saved = queue.readCollectedTurnInput(owner, turnId, receiptId);
        if (saved) {
          if (expireOnCollectedRead) providerTurns.end(turn);
          return saved;
        }
        sessions.appendSessionSteer({
          ...owner,
          turnId: Number(turnId),
          expectedMessageCount: sessions.getSessionMetadata(actor.id)!
            .messageCount,
          updatedAt: "now",
          userMessage: {
            role: "user",
            text: receipt.captured.request.userMessage,
          },
          queuedInput: {
            queueId: receiptId,
            inputTurnId: collectedInputQueueId(turnId),
            collection: { unreleasedSourceTurnIds: [] },
          },
        });
        onCollected();
        if (expireOnCollectedRead) providerTurns.end(turn);
        return queue.readCollectedTurnInput(owner, turnId, receiptId)!;
      },
      crewFolder: unused,
      getInstructions: unused,
      setInstructions: unused,
      updateMetadata: unused,
      enqueue: unused,
      getReceipt: unused,
      cancelReceipt: unused,
      stopTurn: unused,
      steer: unused,
      createChild: unused,
      catalog: unused,
      coordinate: unused,
      /** 呼出元がまだ有効で、履歴の所有者が相手ではなく Main のままであることを確かめてから、SQLite の読取へ委譲する。 */
      readExecution: async (destination, operation, request, assertCurrent) => {
        assertCurrent();
        assert.equal(destination.id, main.id);
        return execution.execute({
          target: request.target,
          operation,
          request,
        });
      },
      /** MCP と配布 CLI の両方が認証された主体で同じ SQLite のログ範囲を使う。 */
      listLogs: async (actor, request) => execution.listLogs(actor, request),
    });
    let currentTurnId = String(stored.id);
    const runtime = new SessionManagementRuntimeService({
      application,
      bindingRegistry: bindings,
      providerAgentRuntimeTurns: providerTurns,
    });
    /** 通信だけを差し替え、両入口の操作を世代付き binding と Turn capability で実 runtime へ渡す。 */
    const runtimeCall: typeof callAgentRuntime = async (
      _connection,
      operation,
      options,
    ) => {
      const response = await runtime.route({
        method: operation.method,
        path: operation.path,
        body: operation.body,
        transport: "mcp",
        bindingReference: options.bindingReference,
        turnCapability: options.turnCapability,
      });
      assert.ok(response);
      return {
        ok: response.status >= 200 && response.status < 300,
        status: response.status,
        value: response.value,
      };
    };
    const server = createWithMateSessionMcpServer({
      env: boundEnv,
      connection,
      runtimeCall,
    });
    const [a, b] = InMemoryTransport.createLinkedPair();
    const bundle = (await import(
      new URL("../../resources/cli/withmate-session.mjs", import.meta.url).href
    )) as { runWithMateSessionCli: typeof runWithMateSessionCli };
    try {
      await server.connect(b);
      await client.connect(a);
      /** ログの成功と拒否が正本を通って両方の公開入口から同じ意味で返る。 */
      const logs = async (arguments_: Record<string, unknown>) => {
        const command = await cli(
          "list-logs",
          arguments_,
          runtimeCall,
          boundEnv,
          bundle.runWithMateSessionCli,
        );
        const result = await client.callTool({
          name: "session.list_logs",
          arguments: arguments_,
        });
        assert.deepEqual(result.structuredContent, command.value);
        return command;
      };
      const scoped = await logs({ scope: "session", target, thread });
      assert.equal(scoped.exit, 0, JSON.stringify(scoped.value));
      assert.deepEqual(
        (
          scoped.value.items as Array<{
            messageSeq: number;
            preview: { text: string };
          }>
        ).map(({ messageSeq, preview }) => [messageSeq, preview.text]),
        [
          [1, "Follow-up"],
          [2, "Response"],
        ],
      );
      const outside = await logs({ scope: "session", target: otherCrew });
      assert.equal(outside.exit, 1);
      assert.equal(outside.value.code, "SESSION_LOG_SCOPE_UNAVAILABLE");
      assert.equal(outside.value.effect, "none");
      const invalidLogs = await logs({ scope: "crew", types: [] });
      assert.equal(invalidLogs.exit, 2);
      assert.equal(invalidLogs.value.code, "SESSION_INVALID_REQUEST");
      /** 同じ履歴要求に対する配布 CLI と SDK MCP の構造化応答を照合する。 */
      const list = async (arguments_: Record<string, unknown>) => {
        const command = await cli(
          "list-messages",
          arguments_,
          runtimeCall,
          boundEnv,
          bundle.runWithMateSessionCli,
        );
        const result = await client.callTool({
          name: "session.list_messages",
          arguments: arguments_,
        });
        assert.deepEqual(result.structuredContent, command.value);
        return command;
      };
      const filtered = await list({ target, thread, limit: 1, offset: 1 });
      assert.equal(filtered.exit, 0, JSON.stringify(filtered.value));
      assert.deepEqual(
        [filtered.value.total, filtered.value.nextOffset],
        [2, null],
      );
      assert.deepEqual(
        (
          filtered.value.items as Array<{ seq: number; textPreview: string }>
        ).map(({ seq, textPreview }) => [seq, textPreview]),
        [[2, "Response"]],
      );
      const initial = await list({ target, thread: null });
      assert.equal(initial.value.total, 1);
      assert.equal((await list({ target })).value.total, 3);
      const stale = await list({
        target,
        thread: { ...thread, incarnationId: "stale" },
      });
      assert.equal(stale.exit, 1);
      assert.equal(stale.value.code, "EXECUTION_THREAD_UNAVAILABLE");
      assert.equal(stale.value.items, undefined);

      const start = queue.enqueue(target, {
        ...receipt.captured,
        request: {
          ...request,
          clientRequestId: randomUUID(),
          userMessage: "Running",
        },
      });
      queue.claimNext(target);
      const running = sessions.appendRunningTurnStart({
        ...target,
        expectedMessageCount: 3,
        userMessage: { role: "user", text: "Running" },
        updatedAt: "now",
        queuedTurn: {
          queueId: start.id,
          turn: {
            ...stored,
            phase: "running",
            userMessageSeq: 3,
            assistantMessageSeq: undefined,
            completedAt: undefined,
            sandboxMode: request.executionOptions.codexSandboxMode,
          },
        },
      });
      currentTurnId = String(running.queuedTurn!.id);
      const queuedFromPeer = {
        ...receipt.captured,
        origin: {
          kind: "session" as const,
          operation: "send" as const,
          actorKind: thread.kind,
          actorSessionId: thread.sessionId,
          actorIncarnationId: thread.incarnationId,
          actorSnapshot: captureSessionTurnQueueDisplay(peer),
          targetSessionId: target.sessionId,
          targetIncarnationId: target.incarnationId,
        },
      };
      const pending = queue.enqueue(target, {
        ...queuedFromPeer,
        request: {
          ...request,
          clientRequestId: randomUUID(),
          userMessage: "Collect this",
        },
      });
      const retained = queue.enqueue(target, {
        ...queuedFromPeer,
        request: {
          ...request,
          clientRequestId: randomUUID(),
          userMessage: "Leave this queued",
        },
      });
      const fromCli = await cli(
        "get-turn-context",
        {},
        runtimeCall,
        boundEnv,
        bundle.runWithMateSessionCli,
      );
      assert.equal(fromCli.exit, 0, JSON.stringify(fromCli.value));
      const fromMcp = await client.callTool({
        name: "session.get_turn_context",
        arguments: {},
      });
      assert.deepEqual(fromMcp.structuredContent, fromCli.value);
      const invalidContext = { target };
      const invalidContextCli = await cli(
        "get-turn-context",
        invalidContext,
        runtimeCall,
        boundEnv,
        bundle.runWithMateSessionCli,
      );
      const invalidContextMcp = await client.callTool({
        name: "session.get_turn_context",
        arguments: invalidContext,
      });
      assert.equal(invalidContextMcp.isError, true);
      assert.deepEqual(
        invalidContextMcp.structuredContent,
        invalidContextCli.value,
      );
      assert.equal(invalidContextCli.value.code, "SESSION_INVALID_REQUEST");
      assert.equal(invalidContextCli.value.effect, "none");
      const listed = sessionTurnContextSchema.parse(
        fromCli.value.context,
      ).queuedMessages;
      assert.deepEqual(
        listed.map(({ receiptId, sender }) => [
          receiptId,
          sender.characterName,
          sender.sessionTitle,
        ]),
        [
          [pending.id, "Reviewer", "Review the migration"],
          [retained.id, "Reviewer", "Review the migration"],
        ],
      );
      assert.ok(listed.every((item) => !("text" in item)));
      assert.doesNotMatch(
        JSON.stringify(fromMcp.structuredContent),
        /Collect this|Leave this queued/,
      );
      assert.equal(queue.getReceiptById(target, pending.id)?.state, "queued");
      const collect = { turnId: currentTurnId, receiptId: pending.id };
      const invalid = { ...collect, extra: true };
      const invalidCli = await cli(
        "collect-turn-input",
        invalid,
        runtimeCall,
        boundEnv,
        bundle.runWithMateSessionCli,
      );
      const invalidMcp = await client.callTool({
        name: "session.collect_turn_input",
        arguments: invalid,
      });
      assert.equal(invalidMcp.isError, true);
      assert.deepEqual(invalidMcp.structuredContent, invalidCli.value);
      assert.equal(invalidCli.value.code, "SESSION_INVALID_REQUEST");
      assert.equal(invalidCli.value.effect, "none");
      const applied = await client.callTool({
        name: "session.collect_turn_input",
        arguments: collect,
      });
      assert.equal(
        applied.isError,
        undefined,
        JSON.stringify(applied.structuredContent),
      );
      const replay = await cli(
        "collect-turn-input",
        collect,
        runtimeCall,
        boundEnv,
        bundle.runWithMateSessionCli,
      );
      assert.equal(replay.exit, 0, JSON.stringify(replay.value));
      assert.deepEqual(replay.value, applied.structuredContent);
      assert.equal(queue.getReceiptById(target, retained.id)?.state, "queued");
      assert.equal(
        queue.getReceiptById(target, pending.id)?.turnId,
        currentTurnId,
      );
      assert.equal(
        sessions.getSession(main.id)?.messages[4]?.text,
        "Collect this",
      );
      queue.cancelQueued(target, retained.id);
      const refused = await client.callTool({
        name: "session.collect_turn_input",
        arguments: { ...collect, receiptId: retained.id },
      });
      assert.equal(refused.isError, true);
      const refusal = sessionOperationFailureSchema.parse(
        refused.structuredContent,
      );
      assert.equal(refusal.code, "SESSION_REJECTED");
      assert.equal(refusal.effect, "none");
      assert.match(String(refusal.message), /queued receipt/);

      expireOnCollectedRead = true;
      const expired = await client.callTool({
        name: "session.collect_turn_input",
        arguments: collect,
      });
      assert.equal(expired.isError, true);
      const expiredReplay = sessionOperationFailureSchema.parse(
        expired.structuredContent,
      );
      assert.equal(expiredReplay.code, "SESSION_BINDING_INVALID");
      assert.equal(expiredReplay.effect, "none");
      assert.doesNotMatch(
        JSON.stringify(expired.structuredContent),
        /Collect this/,
      );
      assert.equal(
        queue.getReceiptById(target, pending.id)?.state,
        "completed",
      );
      turn = providerTurns.begin({
        actorSessionId: main.id,
        providerId: main.provider,
      });
      boundEnv.WITHMATE_AGENT_RUNTIME_TURN_CAPABILITY = turn.capability;
      const first = queue.enqueue(target, {
        ...queuedFromPeer,
        request: {
          ...request,
          clientRequestId: randomUUID(),
          userMessage: "Saved during revocation",
        },
      });
      const expiredFirst = await client.callTool({
        name: "session.collect_turn_input",
        arguments: { ...collect, receiptId: first.id },
      });
      assert.equal(expiredFirst.isError, true);
      const committed = sessionOperationFailureSchema.parse(
        expiredFirst.structuredContent,
      );
      assert.equal(committed.code, "SESSION_BINDING_INVALID");
      assert.equal(committed.effect, "unknown");
      assert.doesNotMatch(
        JSON.stringify(expiredFirst.structuredContent),
        /Saved during revocation/,
      );
      assert.equal(queue.getReceiptById(target, first.id)?.state, "completed");
      assert.equal(
        sessions.getSession(main.id)?.messages[5]?.text,
        "Saved during revocation",
      );

      turn = providerTurns.begin({
        actorSessionId: main.id,
        providerId: main.provider,
      });
      boundEnv.WITHMATE_AGENT_RUNTIME_TURN_CAPABILITY = turn.capability;
      /** 両入口で取得したログを、その公開スキーマの行として比較する。 */
      const logItems = async (input: Record<string, unknown>) =>
        sessionLogResultSchema.parse((await logs(input)).value).items;
      const initialTurn = turns.createSessionTurn({
        ...stored,
        userMessageSeq: undefined,
        assistantMessageSeq: 0,
      });
      const unknownTurn = turns.createSessionTurn({
        ...stored,
        userMessageSeq: undefined,
        assistantMessageSeq: undefined,
      });
      const initialPending = queue.enqueue(target, {
        ...receipt.captured,
        request: {
          ...request,
          clientRequestId: randomUUID(),
          mainConversationFrame: null,
        },
      });
      const unknownPending = queue.enqueue(target, {
        ...receipt.captured,
        request: {
          ...request,
          clientRequestId: randomUUID(),
          mainConversationFrame: undefined,
        },
      });
      const full = await logItems({
        scope: "session",
        target,
        types: ["execution"],
      });
      assert(full.some((item) => item.turnId === String(unknownTurn.id)));
      assert(full.some((item) => item.receiptId === unknownPending.id));
      for (const frame of [
        { thread, seq: 2, turnId: String(stored.id), pendingId: retained.id },
        {
          thread: null,
          seq: 0,
          turnId: String(initialTurn.id),
          pendingId: initialPending.id,
        },
      ]) {
        const scope = { scope: "session", target, thread: frame.thread };
        const mixed = await logItems({
          ...scope,
          types: ["conversation", "execution", "operation"],
        });
        const execution = await logItems({
          ...scope,
          types: ["execution"],
        });
        const operations = await logItems({
          ...scope,
          types: ["operation"],
        });
        assert.deepEqual(
          execution,
          mixed.filter((item) => item.type === "execution"),
        );
        assert.deepEqual(
          operations,
          mixed.filter((item) => item.type === "operation"),
        );
        assert.deepEqual(
          operations.flatMap((item) =>
            item.type === "operation" ? [item.messageSeq] : [],
          ),
          [frame.seq],
        );
        assert(
          execution.some(
            (item) =>
              item.type === "execution" &&
              item.event === "turn_finished" &&
              item.turnId === frame.turnId,
          ),
        );
        assert(execution.some((item) => item.receiptId === frame.pendingId));
        assert(
          !execution.some(
            (item) =>
              item.turnId === String(unknownTurn.id) ||
              item.receiptId === unknownPending.id,
          ),
        );
        assert(
          !execution.some(
            (item) =>
              item.turnId ===
                (frame.thread ? String(initialTurn.id) : String(stored.id)) ||
              item.receiptId ===
                (frame.thread ? initialPending.id : retained.id),
          ),
        );
      }
    } finally {
      await client.close();
      await server.close();
      providerTurns.end(turn);
    }
  } finally {
    bindings.revokeAll();
    coordination.close();
    execution.close();
    turns.close();
    queue.close();
    sessions.close();
    await rm(directory, { recursive: true, force: true });
  }
});

// @test-value v2
// kind = "contract"
// claim = "Session MCPは運用設定の置換・解除と、ホストコマンドの即時実行と予約を、各操作の作用に応じてtools/listで通知する"
// oracle = { type = "contract", ref = "GitHub #944; https://modelcontextprotocol.io/specification/2025-11-25/schema#toolannotations" }
// fault = "設定の置換・解除を追加のみと通知する、または設定とquotaの照会を更新操作として通知する"
// observable = "SDK clientのtools/list応答に含まれるreadOnlyHint、destructiveHint、openWorldHint"
// observation_boundary = "public-boundary"
// scope = "Session MCP運用設定7操作の公開注釈"
// lifecycle = "permanent"
// impact = "MCP clientが既存設定を失い得る操作を追加のみと誤認する"
// distinction = "入力・結果のparityや型検査では、SDKを介したtools/listの操作属性を検出できない"
// @end-test-value
/** 照会や方針の更新だけでなく、予約からも生じ得るホストコマンドの作用を示す。 */
test("MCP tools list distinguishes read-only queries, policy replacement, and host command effects", async () => {
  const server = createWithMateSessionMcpServer({ env, connection });
  const client = new Client({
    name: "operating-policy-annotations",
    version: "1",
  });
  const [a, b] = InMemoryTransport.createLinkedPair();
  try {
    await server.connect(b);
    await client.connect(a);
    const { tools } = await client.listTools();
    for (const operation of [
      "set_selection_policy",
      "set_worktree_root",
      "set_worktree_repository",
    ]) {
      const tool = tools.find((entry) => entry.name === `session.${operation}`);
      assert.ok(tool, operation);
      assert.equal(tool.annotations?.readOnlyHint, false, operation);
      assert.equal(tool.annotations?.destructiveHint, true, operation);
    }
    for (const operation of [
      "get_selection_policy",
      "get_provider_quota",
      "get_worktree_policy",
      "resolve_worktree",
    ]) {
      const tool = tools.find((entry) => entry.name === `session.${operation}`);
      assert.ok(tool, operation);
      assert.equal(tool.annotations?.readOnlyHint, true, operation);
    }
    for (const operation of [
      "command_run",
      "schedule_create",
      "schedule_update",
      "schedule_resume",
    ]) {
      const tool = tools.find((entry) => entry.name === `session.${operation}`);
      assert.ok(tool, operation);
      assert.equal(tool.annotations?.readOnlyHint, false, operation);
      assert.equal(tool.annotations?.destructiveHint, true, operation);
      assert.equal(tool.annotations?.openWorldHint, true, operation);
    }
  } finally {
    await client.close();
    await server.close();
  }
});

// @test-value v2
// kind = "contract"
// claim = "CLIとMCPは全操作で同じ公開入力スキーマを示し、子作成・通常送信ではModel・Depthを受け付ける閉じた入力契約を示す"
// oracle = { type = "contract", ref = "docs/design/session-run-lifecycle.md#bound-session-api" }
// fault = "一方の入口だけで入力項目が増減する、Model・Depthの指定を公開しなくなる、または未宣言項目を許容すると通知する"
// observable = "SDK MCPのtools/listとCLI schemaの入力項目・必須項目、およびadditionalProperties"
// observation_boundary = "public-boundary"
// scope = "SDK MCPのtools/listとbound CLIのschema"
// lifecycle = "permanent"
// impact = "入口によって送信・作成の入力が変わるか、未対応の指定を有効な入力と誤認する"
// distinction = "実Storageの受付テストは実行結果を確認するが、利用者へ公開される入力の一致と閉じた境界までは確認しない"
// @end-test-value
/** 全操作の公開入力スキーマを揃え、子作成と通常送信には Model・Depth を示しつつ未宣言フィールドを許容しない。 */
test("CLI and MCP publish the same input schemas for all Session operations", async () => {
  /** スキーマを調べただけで Session 操作へ進む回帰を検出する。 */
  const runtimeCall: typeof callAgentRuntime = async () => {
    throw new Error("Schema discovery must not dispatch");
  };
  const server = createWithMateSessionMcpServer({
    env,
    connection,
    runtimeCall,
  });
  const client = new Client({ name: "session-input-parity", version: "1" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  try {
    await server.connect(b);
    await client.connect(a);
    const { tools } = await client.listTools();
    const schema = await cli("schema", {}, runtimeCall);
    assert.equal(schema.exit, 0);
    const cliOperations = schema.value.operations as Record<
      string,
      {
        input: (typeof tools)[number]["inputSchema"];
        success: Record<string, unknown>;
      }
    >;
    assert.deepEqual(
      tools.map(({ name }) => name).sort(),
      Object.keys(cliOperations)
        .map((operation) => `session.${operation}`)
        .sort(),
    );
    for (const { name, inputSchema } of tools) {
      assert.deepEqual(
        inputSchema,
        cliOperations[name.slice("session.".length)].input,
        name,
      );
    }
    for (const operation of [
      "create_child",
      "enqueue",
      "start_subagent",
      "list_subagents",
    ]) {
      const cliInput = cliOperations[operation].input;
      const fields = Object.keys(cliInput.properties ?? {});
      if (operation !== "list_subagents")
        assert.ok(
          fields.includes("model") &&
            fields.includes("reasoningEffort") &&
            fields.includes("codexSpeed"),
          operation,
        );
      assert.equal(cliInput.additionalProperties, false, operation);
    }
    // 通常 Turn 専用の commandCheckIn は get_execution 出力に含め、Steer 専用の list_sent_steers 出力からは両入口で除外する。
    const mcpSteers = tools.find(
      (tool) => tool.name === "session.list_sent_steers",
    );
    const mcpExecution = tools.find(
      (tool) => tool.name === "session.get_execution",
    );
    assert.ok(mcpSteers?.outputSchema);
    assert.ok(mcpExecution?.outputSchema);
    assert.doesNotMatch(
      JSON.stringify(cliOperations.list_sent_steers.success),
      /"commandCheckIn"/,
    );
    assert.doesNotMatch(
      JSON.stringify(mcpSteers.outputSchema),
      /"commandCheckIn"/,
    );
    assert.match(
      JSON.stringify(cliOperations.get_execution.success),
      /"commandCheckIn"/,
    );
    assert.match(JSON.stringify(mcpExecution.outputSchema), /"commandCheckIn"/);
  } finally {
    await client.close();
    await server.close();
  }
});

// @test-value v2
// kind = "contract"
// claim = "Session MCPとbound CLIは保存実行設定・Coordination自然文投影・送信全文を含む同一binding/turn付き操作と結果・拒否を共有し、queue requestIdはUUIDのみ受け付け、送信応答喪失を未適用と偽らない"
// oracle = { type = "contract", ref = "GitHub #835 MCPとbound CLIの入力・結果・拒否の同一契約" }
// fault = "CLIが別actorで実行する、保存実行設定や送信本文を落とす、非UUIDをdispatchするかenqueue通信失敗をeffect noneとして返す"
// observable = "SDK MCPとCLIのstructured結果と保存実行設定・Coordination自然文投影・送信全文、dispatch identity、非UUIDの拒否とdispatch未実行、enqueue effect unknown"
// observation_boundary = "public-boundary"
// scope = "session-cli-mcp"
// lifecycle = "permanent"
// distinction = "schemaやapplication単体では実CLIとSDK MCPの接続契約と応答喪失を検出できない"
// @end-test-value
/** CLI と MCP が全操作の binding・Turn・結果を揃え、非 UUID を送信前に拒み、更新応答の喪失を未適用と取り違えないことを確認する。 */
test("bound CLI and MCP share dispatch, denial and unknown mutation outcome", async () => {
  const calls: unknown[] = [];
  let lose = false;
  let reject = true;
  let successValues: Record<string, Record<string, unknown>> = {};
  /** 両入口が runtime へ渡した要求と binding を記録し、成功・認可拒否・応答喪失を切り替えられるようにする。 */
  const runtimeCall: typeof callAgentRuntime = async (
    _connection,
    request,
    options,
  ) => {
    calls.push({
      request,
      binding: options.bindingReference,
      turn: options.turnCapability,
    });
    if (lose) throw new Error("reply lost");
    return reject
      ? {
          ok: false,
          status: 403,
          value: { ok: false, code: "SESSION_FORBIDDEN", effect: "none" },
        }
      : { ok: true, status: 200, value: successValues[request.path] };
  };
  const server = createWithMateSessionMcpServer({
    env,
    connection,
    runtimeCall,
  });
  const client = new Client({ name: "session-parity", version: "1" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  try {
    await server.connect(b);
    await client.connect(a);
    const target = {
      kind: "main",
      sessionId: "child",
      incarnationId: "child-v1",
    };
    const requestId = "11111111-1111-4111-8111-111111111111";
    const body = {
      target,
      requestId,
      message: "work",
      model: "model",
      reasoningEffort: "high",
    };
    const exact = { target, turnId: "1" };
    const operationId = "11111111-1111-4111-8111-111111111111";
    const coordination = { operationId, id: "consultation" };
    const prId = requestId;
    const pr = { prId, version: 1 };
    const headCommit = "a".repeat(40),
      targetCommit = "b".repeat(40);
    const targetBranch = "refs/heads/main";
    /** 予約とコマンドの入出力は実 Worker を使う結合テストで検証する。 */
    type FixtureOperation = Exclude<
      SessionOperation,
      SessionScheduleAgentOperation | SessionCommandOperation
    >;
    const inputs: Record<FixtureOperation, Record<string, unknown>> = {
      pr_repository_conditions_list: { repositoryId: "repo-id" },
      pr_repository_condition_update: {
        repositoryId: "repo-id",
        change: { action: "put", text: "Review boundaries" },
      },
      pr_conditions_list: pr,
      pr_condition_update: {
        ...pr,
        change: {
          action: "judge",
          id: operationId,
          expectedText: "Review boundaries",
          judgment: { status: "OK", evidence: "Verified" },
        },
      },
      pr_list: {},
      pr_branches: {},
      pr_get: { prId },
      pr_create: { headCommit, targetBranch, title: "Review" },
      pr_submit: { prId, headCommit, expectedVersion: 1 },
      pr_request_approval: { ...pr, expectedTargetCommit: targetCommit },
      pr_set_review_contact: { prId, contact: target },
      pr_update_description: {
        prId,
        expectedVersion: 1,
        description: "Evidence",
      },
      pr_close: pr,
      pr_reopen: pr,
      pr_diff: { ...pr, mode: "full" },
      pr_comment: { ...pr, body: "Review" },
      pr_merge: pr,
      pr_ci_status: pr,
      pr_ci_run: pr,
      pr_ci_cancel: { ...pr, runId: requestId },
      pr_ci_log: { ...pr, runId: requestId, offset: 0 },
      get_selection_policy: {},
      set_selection_policy: { policy: null },
      get_provider_quota: {},
      get_worktree_policy: {},
      set_worktree_root: { rootPath: null },
      set_worktree_repository: { rule: null },
      repository_list: { limit: 1 },
      repository_register: { workspacePath: "C:/repo" },
      repository_move: { repositoryId: "repo-id", workspacePath: "C:/repo" },
      resolve_worktree: { branch: "feat/task" },
      self: {},
      get_instructions: {},
      get_turn_context: {},
      set_user_mention: { enabled: true },
      list_live_requests: { target },
      answer_live_request: {
        target,
        turnId: "21",
        requestId: "question",
        response: { action: "cancel" },
      },
      collect_turn_input: { turnId: "1", receiptId: requestId },
      set_instructions: { body: " Fixed instructions.\n" },
      list: { allCrews: true, limit: 2 },
      get: { target },
      list_directories: { target },
      add_directory: { target, directoryPath: "C:/shared" },
      remove_directory: { target, directoryPath: "C:/shared" },
      update_metadata: { title: "updated" },
      enqueue: body,
      get_receipt: { target, requestId },
      cancel_receipt: { target, receiptId: "receipt" },
      stop_turn: { target, turnId: "1" },
      steer: { target, turnId: "1", message: "check loading first" },
      list_sent_deliveries: { target, messageSeqs: [0, 1] },
      list_issued_coordinations: { target, messageSeqs: [0, 1] },
      list_sent_steers: {
        target: {
          kind: "main",
          sessionId: "parent",
          incarnationId: "parent-v1",
        },
        messageSeqs: [0, 1],
      },
      list_executions: { target },
      list_logs: { scope: "crew" },
      get_execution: exact,
      list_execution_inputs: exact,
      get_execution_input: exact,
      list_execution_outputs: exact,
      get_execution_output: { ...exact, index: 0 },
      list_execution_operations: exact,
      get_execution_operation_detail: { ...exact, kind: "operation", index: 0 },
      coordination_list: { offset: 0, limit: 50 },
      coordination_get: { id: "consultation" },
      coordination_create: {
        operationId,
        kind: "decision",
        body: "question",
        choices: [],
        deliver: false,
      },
      coordination_deliver: coordination,
      coordination_escalate: { ...coordination, body: "need user" },
      coordination_answer: {
        ...coordination,
        body: "answer",
        selectedChoices: [],
        expectedAnswerRevision: 0,
        send: true,
      },
      coordination_withdraw: { ...coordination, reason: "" },
      coordination_resolve: coordination,
      coordination_consume: {
        ...coordination,
        answerId: "answer",
        answerRevision: 1,
      },
      coordination_correct: { ...coordination, body: "correction" },
      create_child: {
        requestId: "child-create",
        role: "executor",
        provider: "codex",
        model: "model",
        reasoningEffort: "medium",
        workspacePath: "workspace",
        approvalMode: "on-request",
        codexSandboxMode: "workspace-write",
        codexReviewer: "auto-review",
      },
      start_subagent: {
        requestId: "de9df29d-0a99-43e6-8b33-c6e2d361f704",
        provider: "codex",
        model: "model",
        reasoningEffort: "medium",
        message: "Read the example.",
        approvalMode: "on-request",
        codexSandboxMode: "read-only",
      },
      list_subagents: {},
      list_crew_subagents: {},
      get_catalog: {},
      list_messages: { target },
      get_message: { target, seq: 1 },
      list_operations: { target, seq: 1 },
      get_operation_detail: { target, seq: 1, kind: "operation", index: 0 },
    };
    const session = {
      id: "child",
      incarnationId: "child-v1",
      kind: "main",
      role: "executor",
      sessionRole: "executor",
      rootSessionId: "parent",
      parentSessionId: "parent",
      createdBySessionId: "parent",
      mainSessionId: "child",
      mainIncarnationId: "child-v1",
      title: "task",
      description: "full",
      runState: "running",
      provider: "codex",
      workspacePath: "C:/workspace",
      character: {
        id: "character",
        name: "Character",
        description: "公開紹介",
      },
    };
    const receipt = {
      id: "receipt",
      requestId,
      sessionId: "child",
      incarnationId: "child-v1",
      state: "running",
      turnId: "1",
    };
    const description = {
      origin: null,
      receiptId: "receipt",
      receiptState: "running",
      turnId: "1",
      turnState: "running",
      resultState: "running",
      userMessageSeq: 1,
      assistantMessageSeq: null,
      inputs: {
        entry: null,
        startChanged: null,
        additional: {
          confirmedCount: 0,
          references: [],
          referencesNextOffset: null,
          unresolved: [],
          unresolvedCount: 0,
          unresolvedNextOffset: null,
          notSent: [],
          notSentCount: 0,
          notSentNextOffset: null,
          coverage: "recorded",
        },
      },
    };
    const page = { items: [], total: 0, offset: 0, nextOffset: null };
    const textPiece = {
      text: "saved",
      offset: 0,
      nextOffset: null,
      totalChars: 5,
    };
    const output = {
      finality: "unknown",
      unitCount: 1,
      textChars: 5,
      artifactSaved: false,
    };
    const executionSettings = {
      source: "input",
      provider: "codex",
      model: "captured-model",
      reasoningEffort: "high",
      approvalMode: "on-request",
      codexSandboxMode: "workspace-write",
      codexReviewer: "auto-review",
      codexSpeed: "fast",
      customAgentName: "",
    };
    const record = {
      id: "consultation",
      crewRootSessionId: "parent",
      state: "open",
      answerRevision: 0,
    };
    const submission = {
      id: prId,
      repositoryId: "repo-id",
      repositoryPath: "C:/fixture/repo/.git",
      targetBranch,
      sourceBranch: null,
      title: "Review",
      markdownLink: `[Review](withmate://open/local-pr/${prId})`,
      description: "",
      createdBy: target,
      createdAt: "t",
      updatedAt: "t",
      state: "open",
      latestVersion: 1,
      approvalRequest: "preparing",
      mergedCommit: null,
    };
    const comment = {
      id: prId,
      version: 1,
      anchor: null,
      replyTo: null,
      body: "Review",
      author: target,
      draft: false,
      createdAt: "t",
      updatedAt: "t",
    };
    const detail = {
      ...submission,
      versions: [
        {
          version: 1,
          headCommit,
          targetCommit,
          mergeBaseCommit: targetCommit,
          submittedAt: "t",
          submittedBy: target,
        },
      ],
      comments: [comment],
      approval: null,
      currentTargetCommit: targetCommit,
    };
    const ciRun = {
      id: requestId,
      headCommit,
      state: "running",
      startedAt: "t",
      endedAt: null,
      source: "commands:\n  - npm test",
      shell: "cmd",
      timeoutSeconds: 600,
      exitCode: null,
      error: null,
    };
    const values: Record<FixtureOperation, Record<string, unknown>> = {
      pr_repository_conditions_list: {
        data: { repositoryId: "repo-id", entries: [] },
      },
      pr_repository_condition_update: {
        data: {
          repositoryId: "repo-id",
          entries: [{ id: operationId, text: "Review boundaries", tags: [] }],
        },
      },
      pr_conditions_list: { data: { ...pr, editable: true, entries: [] } },
      pr_condition_update: {
        data: {
          ...pr,
          editable: true,
          entries: [
            {
              id: operationId,
              text: "Review boundaries",
              tags: [],
              origin: { kind: "pr" },
              judgment: {
                status: "OK",
                evidence: "Verified",
                actor: target,
                actorTitle: "Reviewer",
                judgedAt: "t",
              },
            },
          ],
        },
      },
      pr_list: { data: { entries: [submission], hasMore: false } },
      pr_branches: {
        data: {
          repositoryId: submission.repositoryId,
          repositoryPath: submission.repositoryPath,
          branches: [{ ref: targetBranch, commit: targetCommit }],
          head: headCommit,
          headBranch: null,
        },
      },
      pr_get: { data: detail },
      pr_create: { data: detail },
      pr_submit: { data: detail },
      pr_request_approval: { data: pr },
      pr_set_review_contact: { data: { prId, contact: target } },
      pr_update_description: { data: detail },
      pr_close: { data: { ...detail, state: "closed", approvalRequest: null } },
      pr_reopen: { data: detail },
      pr_diff: {
        data: {
          repositoryId: submission.repositoryId,
          beforeCommit: targetCommit,
          afterCommit: headCommit,
          files: [],
          patch: null,
        },
      },
      pr_comment: { data: comment },
      pr_merge: {
        data: { ...detail, state: "merged", mergedCommit: headCommit },
      },
      pr_ci_status: {
        data: {
          allowed: true,
          headCommit,
          definition: { state: "valid", source: ciRun.source, error: null },
          runs: [ciRun],
          hasMore: false,
        },
      },
      pr_ci_run: { data: ciRun },
      pr_ci_cancel: { data: { ...ciRun, state: "stopping" } },
      pr_ci_log: { data: { text: "passed", nextOffset: 6, hasMore: false } },
      get_selection_policy: { policy: null },
      set_selection_policy: { policy: null },
      get_provider_quota: { providers: [] },
      get_worktree_policy: {
        repositoryId: null,
        rootPath: null,
        rule: null,
      },
      set_worktree_root: { rootPath: null },
      set_worktree_repository: {
        repositoryId: submission.repositoryId,
        rootPath: null,
        rule: null,
      },
      repository_list: {
        items: [{ repositoryId: "repo-id", repositoryPath: "C:/repo/.git" }],
        nextOffset: null,
      },
      repository_register: {
        repositoryId: "repo-id",
        repositoryPath: "C:/repo/.git",
      },
      repository_move: {
        repositoryId: "repo-id",
        repositoryPath: "C:/repo/.git",
      },
      resolve_worktree: {
        repositoryId: submission.repositoryId,
        branch: "feat/task",
        status: "unconfigured",
        source: null,
        destinationPath: null,
        missing: ["rootPath", "repositoryRule"],
      },
      self: {
        session,
        currentTurn: { turnId: "1", receipt: null, origin: null },
        crewFolder: { rootSessionId: "parent", path: "crew-files/parent" },
      },
      list: { entries: [session], total: 1, hasMore: false },
      get: {
        session,
        currentTurn: { turnId: "1", receipt: null, origin: null },
        crewFolder: { rootSessionId: "parent", path: "crew-files/parent" },
      },
      list_directories: {
        directories: {
          workspacePath: "workspace",
          sessionFolderPath: "session-folder",
          crewFolder: { rootSessionId: "parent", path: "crew-folder" },
          additionalDirectories: ["C:/shared"],
        },
      },
      add_directory: {
        directories: {
          workspacePath: "workspace",
          sessionFolderPath: "session-folder",
          crewFolder: { rootSessionId: "parent", path: "crew-folder" },
          additionalDirectories: ["C:/shared"],
        },
      },
      remove_directory: {
        directories: {
          workspacePath: "workspace",
          sessionFolderPath: "session-folder",
          crewFolder: { rootSessionId: "parent", path: "crew-folder" },
          additionalDirectories: [],
        },
      },
      get_instructions: { body: " Fixed instructions.\n" },
      list_live_requests: { target, turnId: "21", requests: [] },
      answer_live_request: {
        turnId: "21",
        requestId: "question",
        accepted: true,
        delivery: "unconfirmed",
      },
      get_turn_context: {
        turnId: "1",
        context: { queuedMessages: [], unresolvedCoordination: [] },
      },
      set_user_mention: { turnId: "1", enabled: true },
      collect_turn_input: {
        input: {
          receiptId: requestId,
          turnId: "1",
          messageSeq: 1,
          text: "queued message",
          changedSinceAcceptance: false,
          sender: { kind: "user" },
          replyTo: null,
          mainConversationFrame: null,
          availability: "ready",
          coordinationId: null,
          coordination: null,
          attachments: [],
        },
      },
      set_instructions: { byteLength: 21 },
      update_metadata: {
        metadata: { id: "child", taskTitle: "updated", description: "full" },
      },
      enqueue: { receipt },
      get_receipt: { receipt },
      cancel_receipt: { result: { outcome: "not-applied", receipt } },
      stop_turn: { result: { outcome: "applied", turnId: "1" } },
      steer: { result: { outcome: "applied", turnId: "1", messageSeq: 1 } },
      list_issued_coordinations: {
        items: [
          {
            id: "consultation",
            sourceTurnId: "1",
            sourceMessageSeq: 1,
            consultation: "Saved consultation",
          },
        ],
        nextCursor: null,
      },
      list_sent_deliveries: {
        items: [
          {
            receiptId: "receipt",
            sequence: 1,
            sourceTurnId: "1",
            sourceMessageSeq: 1,
            target,
            state: "completed",
            origin: {
              kind: "session",
              actorKind: "main",
              actorSessionId: "parent",
              actorIncarnationId: "parent-v1",
              actorTurnId: "1",
              operation: "send",
              targetSessionId: target.sessionId,
              targetIncarnationId: target.incarnationId,
            },
            text: "Original input ".repeat(40),
            coordination: {
              id: "consultation",
              text: "Saved answer ".repeat(40),
            },
          },
        ],
        nextCursor: null,
      },
      list_sent_steers: {
        items: [
          {
            sequence: 1,
            sourceTurnId: "1",
            sourceMessageSeq: 1,
            target,
            messageSeq: 2,
            state: "unknown",
            origin: {
              kind: "session",
              actorKind: "main",
              actorSessionId: "parent",
              actorIncarnationId: "parent-v1",
              actorTurnId: "1",
              operation: "steer",
              targetSessionId: target.sessionId,
              targetIncarnationId: target.incarnationId,
            },
            text: "Saved direct input",
          },
        ],
        nextCursor: null,
      },
      list_executions: {
        ...page,
        kind: "receipts",
        items: [description],
        total: 1,
      },
      list_logs: { items: [], hasMore: false, nextAfter: null },
      get_execution: {
        ...description,
        executionSettings,
        output,
        coordination: { id: "consultation", text: "Saved authored answer" },
      },
      list_execution_inputs: { ...description, ...page },
      get_execution_input: {
        ...description,
        ...textPiece,
        attachments: [],
        expectedInput: "snapshot",
        originalKnown: true,
      },
      list_execution_outputs: { ...description, ...page, finality: "unknown" },
      get_execution_output: {
        ...description,
        ...textPiece,
        unit: {
          id: "unit",
          start: 0,
          end: 5,
          final: false,
          role: "unclassified",
          completion: "complete",
          phase: null,
          evidence: null,
        },
        finality: "unknown",
      },
      list_execution_operations: {
        ...description,
        ...page,
        seq: 2,
        section: "operations",
        artifactDetailSaved: false,
      },
      get_execution_operation_detail: {
        ...description,
        seq: 2,
        kind: "operation",
        index: 0,
      },
      coordination_list: { items: [record], total: 1, nextOffset: null },
      coordination_get: {
        record: {
          ...record,
          markdownLink:
            "[Consultation](withmate://open/coordination/663ea880-6f29-4a2a-8eaa-0d3f93f904a8/main/parent?incarnation=parent-incarnation)",
        },
        initiatorTarget: target,
      },
      coordination_create: { record },
      coordination_deliver: { record },
      coordination_escalate: { record },
      coordination_answer: { record },
      coordination_withdraw: { record },
      coordination_resolve: { record },
      coordination_consume: { record },
      coordination_correct: { record },
      create_child: {
        session,
        character: {
          id: "character",
          name: "Character",
          description: "公開紹介",
        },
        provider: "codex",
        workspacePath: "workspace",
        executionOptions: {
          model: "model",
          reasoningEffort: "medium",
          approvalMode: "on-request",
          codexSandboxMode: "workspace-write",
          codexReviewer: "auto-review",
        },
      },
      start_subagent: {
        child: {
          target,
          title: "Example",
          provider: "codex",
          runState: "idle",
        },
        receipt: {
          id: "receipt",
          requestId: "request",
          sessionId: "child",
          incarnationId: "child-v1",
          state: "queued",
          turnId: null,
        },
      },
      list_subagents: { children: [] },
      list_crew_subagents: { children: [] },
      get_catalog: {
        catalog: {
          providers: [
            {
              id: "codex",
              models: [{ id: "model", reasoningEfforts: ["medium"] }],
            },
          ],
        },
        options: [
          {
            provider: "codex",
            approvalModes: [{ value: "untrusted", label: "Safety Focused" }],
            sandboxModes: [{ value: "workspace-write", label: "Workspace" }],
            reviewers: [
              { value: "user", label: "User" },
              { value: "auto-review", label: "Auto Review" },
            ],
          },
        ],
      },
      list_messages: { ...page, window: { fromSeq: 0, toSeq: 2 } },
      get_message: { ...textPiece, seq: 1, role: "user", turn: null },
      list_operations: {
        ...page,
        seq: 1,
        section: "operations",
        artifactDetailSaved: false,
      },
      get_operation_detail: {
        ...textPiece,
        seq: 1,
        kind: "operation",
        index: 0,
      },
    };
    values.get_execution_input.inputPair = {
      original: { ok: true, ...textPiece, attachments: [] },
      comparison: { ok: true, ...textPiece, attachments: [] },
    };
    Object.assign(values.get_execution_operation_detail, textPiece);
    successValues = Object.fromEntries(
      Object.entries(values).map(([operation, value]) => [
        SESSION_RUNTIME_OPERATION_PATHS[operation as SessionOperation],
        { ok: true, ...value },
      ]),
    );
    assert.deepEqual(
      (await client.listTools()).tools.map((tool) => tool.name).sort(),
      [
        ...Object.keys(inputs),
        ...Object.keys(sessionScheduleAgentRequestSchemas),
        ...Object.keys(sessionCommandRequestSchemas),
      ]
        .map((operation) => `session.${operation}`)
        .sort(),
    );
    for (const rejected of [true, false]) {
      reject = rejected;
      for (const [operation, input] of Object.entries(inputs) as [
        SessionOperation,
        Record<string, unknown>,
      ][]) {
        const command = await cli(
          operation.replaceAll("_", "-"),
          input,
          runtimeCall,
        );
        const tool = await client.callTool({
          name: `session.${operation}`,
          arguments: input,
        });
        assert.deepEqual(command.value, tool.structuredContent);
        assert.equal(tool.isError, rejected ? true : undefined, operation);
        assert.equal(command.exit, rejected ? 1 : 0);
        if (!rejected && operation === "get_execution") {
          assert.deepEqual(command.value.executionSettings, executionSettings);
          assert.deepEqual(
            command.value.coordination,
            values.get_execution.coordination,
          );
        }
        if (!rejected && operation === "list_sent_deliveries")
          assert.deepEqual(
            command.value.items,
            values.list_sent_deliveries.items,
          );
        if (!rejected && operation === "list_sent_steers")
          assert.deepEqual(command.value.items, values.list_sent_steers.items);
        if (rejected) assert.equal(command.value.effect, "none");
        assert.deepEqual(calls.at(-1), calls.at(-2));
        assert.deepEqual(calls.at(-1), {
          request: {
            method: "POST",
            path: SESSION_RUNTIME_OPERATION_PATHS[operation],
            body: input,
          },
          binding: "binding",
          turn: "turn",
        });
      }
    }
    for (const [operation, input] of [
      ["enqueue", { ...inputs.enqueue, requestId: "request-1" }],
      ["get_receipt", { ...inputs.get_receipt, requestId: "request-1" }],
      [
        "coordination_create",
        { ...inputs.coordination_create, operationId: "not-a-uuid" },
      ],
    ] as const) {
      const before = calls.length;
      const invalidId = await cli(
        operation.replaceAll("_", "-"),
        input,
        runtimeCall,
      );
      assert.equal(invalidId.exit, 2);
      assert.equal(invalidId.value.code, "SESSION_INVALID_REQUEST");
      assert.equal(invalidId.value.effect, "none");
      const invalidTool = await client.callTool({
        name: `session.${operation}`,
        arguments: input,
      });
      assert.equal(invalidTool.isError, true);
      assert.deepEqual(invalidTool.structuredContent, invalidId.value);
      assert.equal(calls.length, before);
    }
    const bundle = (await import(
      new URL("../../resources/cli/withmate-session.mjs", import.meta.url).href
    )) as { runWithMateSessionCli: typeof runWithMateSessionCli };
    for (const [operation, input] of [
      ["create_child", { ...inputs.create_child, codexSandboxMode: undefined }],
      ["start_subagent", { ...inputs.start_subagent, message: undefined }],
      [
        "start_subagent",
        { ...inputs.start_subagent, codexSandboxMode: undefined },
      ],
      ["list_subagents", { extra: true }],
    ] as const) {
      const before = calls.length;
      const command = await cli(
        operation.replaceAll("_", "-"),
        input,
        runtimeCall,
        env,
        bundle.runWithMateSessionCli,
      );
      const tool = await client.callTool({
        name: `session.${operation}`,
        arguments: input,
      });
      assert.equal(command.exit, 2);
      assert.equal(command.value.code, "SESSION_INVALID_REQUEST");
      assert.equal(command.value.effect, "none");
      assert.equal(tool.isError, true);
      assert.deepEqual(tool.structuredContent, command.value);
      assert.equal(calls.length, before);
    }
    lose = true;
    const lost = await cli("enqueue", body, runtimeCall);
    assert.equal(lost.exit, 3);
    assert.equal(lost.value.effect, "unknown");
    assert.deepEqual(lost.value.recovery, {
      operation: "get_receipt",
      target,
      requestId,
    });
    assert.deepEqual(
      (await client.callTool({ name: "session.enqueue", arguments: body }))
        .structuredContent,
      lost.value,
    );
    const invalid = await cli(
      "enqueue",
      { actorSessionId: "spoofed" },
      runtimeCall,
    );
    assert.equal(invalid.exit, 2);
    assert.equal(calls.length, Object.keys(inputs).length * 4 + 2);
    // 置換の応答が失われても反映済みの場合があり、本文の専用読み取りでしか確かめられない。
    const lostInstructions = await cli(
      "set-instructions",
      inputs.set_instructions,
      runtimeCall,
    );
    assert.equal(lostInstructions.exit, 3);
    assert.equal(lostInstructions.value.effect, "unknown");
    assert.match(String(lostInstructions.value.message), /get_instructions/);
    assert.deepEqual(
      (
        await client.callTool({
          name: "session.set_instructions",
          arguments: inputs.set_instructions,
        })
      ).structuredContent,
      lostInstructions.value,
    );
    for (const [operation, effect] of [
      ["pr_diff", "none"],
      ["pr_merge", "unknown"],
    ] as const) {
      const command = await cli(
        operation.replaceAll("_", "-"),
        inputs[operation],
        runtimeCall,
      );
      const tool = await client.callTool({
        name: `session.${operation}`,
        arguments: inputs[operation],
      });
      assert.equal(command.exit, 3);
      assert.equal(command.value.effect, effect);
      assert.match(String(command.value.message), /Read the PR or CI state/);
      assert.deepEqual(tool.structuredContent, command.value);
    }
    for (const [operation, input, effect, guidance] of [
      [
        "schedule_list",
        { offset: 1 },
        "none",
        /Retry schedule_list with the same arguments/,
      ],
      [
        "schedule_list_runs",
        { id: requestId, offset: 1 },
        "none",
        /Retry schedule_list_runs with the same arguments/,
      ],
      [
        "schedule_cancel",
        { id: requestId },
        "unknown",
        /Use schedule_get with the same ID/,
      ],
      [
        "command_get",
        { executionId: requestId, statusOnly: true },
        "none",
        new RegExp(
          `Retry command_get with executionId ${requestId} and statusOnly: true`,
        ),
      ],
      [
        "command_get",
        { executionId: requestId },
        "none",
        new RegExp(
          `Check command_get with executionId ${requestId}\\. Do not automatically resend`,
        ),
      ],
      [
        "command_run",
        {
          requestId,
          command: "echo status",
          cwd: process.cwd(),
          checkInMinutes: 15,
        },
        "unknown",
        new RegExp(
          `Check command_get with executionId ${requestId}\\. Do not automatically resend`,
        ),
      ],
    ] as const) {
      const command = await cli(
        operation.replaceAll("_", "-"),
        input,
        runtimeCall,
        env,
        bundle.runWithMateSessionCli,
      );
      const tool = await client.callTool({
        name: `session.${operation}`,
        arguments: input,
      });
      assert.equal(command.exit, 3);
      assert.equal(command.value.effect, effect);
      assert.match(String(command.value.message), guidance);
      assert.deepEqual(tool.structuredContent, command.value);
    }
  } finally {
    await client.close();
    await server.close();
  }
});

// @test-value v2
// kind = "contract"
// claim = "MCPと配布CLIはenqueueの明示配送タイミングと本文の正規化を維持し、不正値は共通エラーで送信前に拒否し、遅延receiptの送信元状態を返す"
// oracle = { type = "contract", ref = "docs/design/session-run-lifecycle.md#bound-session-api" }
// fault = "片側入口がdeliveryTimingを削除または不正値をdispatchし、sourceTurnPhaseを欠落させる"
// observable = "両入口のdispatch body、receipt.sourceTurnPhase、不正値の構造化エラーとdispatch件数不変、公開schemaとhelp"
// observation_boundary = "public-boundary"
// scope = "SDK MCPとbound CLIのenqueue/get_receipt入力・結果・利用説明"
// lifecycle = "permanent"
// distinction = "型検査だけでは外部JSONの不正値や実入口によるfield欠落を検出できない"
// @end-test-value
/** 両入口で明示の配信タイミングと送信元 Turn の状態を保持し、未定義の値を runtime に渡さない。スキーマと CLI ヘルプにも有効な候補が載ることを確認する。 */
test("CLI and MCP preserve explicit enqueue timing and reject invalid timing", async () => {
  const { runWithMateSessionCli: runBundled } = (await import(
    new URL("../../resources/cli/withmate-session.mjs", import.meta.url).href
  )) as { runWithMateSessionCli: typeof runWithMateSessionCli };
  const calls: unknown[] = [];
  const target = {
    kind: "main",
    sessionId: "child",
    incarnationId: "child-v1",
  };
  const requestId = randomUUID();
  let phase = "running";
  /** 受付要求の本文を記録し、変化させた送信元 Turn の状態を受付結果に載せる。 */
  const runtimeCall: typeof callAgentRuntime = async (_connection, request) => {
    calls.push(request.body);
    return {
      ok: true,
      status: 200,
      value: {
        ok: true,
        receipt: {
          id: "receipt",
          requestId,
          sessionId: "child",
          incarnationId: "child-v1",
          state: "queued",
          turnId: null,
          sourceTurnPhase: phase,
        },
      },
    };
  };
  const server = createWithMateSessionMcpServer({
    env,
    connection,
    runtimeCall,
  });
  const client = new Client({ name: "delivery-timing-parity", version: "1" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  try {
    await server.connect(b);
    await client.connect(a);
    const tools = await client.listTools();
    const schema = await cli("schema", {}, runtimeCall, env, runBundled);
    const cliInput = (
      schema.value.operations as Record<
        string,
        { input: { properties: Record<string, unknown>; required: string[] } }
      >
    ).enqueue.input;
    const mcpInput = tools.tools.find(
      (tool) => tool.name === "session.enqueue",
    )!.inputSchema;
    assert.deepEqual(cliInput.properties.deliveryTiming, {
      type: "string",
      enum: ["immediate", "after_source_turn"],
    });
    assert.deepEqual(
      mcpInput.properties?.deliveryTiming,
      cliInput.properties.deliveryTiming,
    );
    assert.equal(cliInput.required.includes("deliveryTiming"), false);
    assert.equal(mcpInput.required?.includes("deliveryTiming"), false);
    let help = "";
    assert.equal(
      await runBundled(["help"], {
        stdout: {
          /** 配信タイミングの案内を照合するため、CLI ヘルプの出力を取り込む。 */
          write: (value) => {
            help += String(value);
            return true;
          },
        },
      }),
      0,
    );
    assert.match(help, /deliveryTiming.*immediate.*after_source_turn/);
    for (const deliveryTiming of [
      undefined,
      "immediate",
      "after_source_turn",
    ]) {
      const input = {
        target,
        requestId,
        message: "  report  ",
        ...(deliveryTiming ? { deliveryTiming } : {}),
      };
      const command = await cli("enqueue", input, runtimeCall, env, runBundled);
      const tool = await client.callTool({
        name: "session.enqueue",
        arguments: input,
      });
      assert.equal(command.exit, 0);
      assert.equal(tool.isError, undefined);
      assert.deepEqual(command.value, tool.structuredContent);
      const normalized = { ...input, message: "report" };
      assert.deepEqual(calls.slice(-2), [normalized, normalized]);
      assert.equal(
        (command.value.receipt as { sourceTurnPhase: string }).sourceTurnPhase,
        "running",
      );
    }
    for (phase of ["completed", "failed", "canceled", "unknown"]) {
      const input = { target, requestId };
      const command = await cli(
        "get-receipt",
        input,
        runtimeCall,
        env,
        runBundled,
      );
      const tool = await client.callTool({
        name: "session.get_receipt",
        arguments: input,
      });
      assert.equal(command.exit, 0);
      assert.deepEqual(command.value, tool.structuredContent);
      assert.equal(
        (command.value.receipt as { sourceTurnPhase: string }).sourceTurnPhase,
        phase,
      );
    }
    for (const deliveryTiming of ["later", null, 1]) {
      const before = calls.length;
      const input = { target, requestId, message: "report", deliveryTiming };
      const command = await cli("enqueue", input, runtimeCall, env, runBundled);
      const tool = await client.callTool({
        name: "session.enqueue",
        arguments: input,
      });
      assert.equal(command.exit, 2);
      assert.equal(command.value.code, "SESSION_INVALID_REQUEST");
      assert.equal(command.value.effect, "none");
      assert.equal(tool.isError, true);
      assert.deepEqual(tool.structuredContent, command.value);
      assert.equal(calls.length, before);
    }
  } finally {
    await client.close();
    await server.close();
  }
});

// @test-value v2
// kind = "contract"
// claim = "bound CLIとMCPは実保存の自己・直属子Directoryを同じ契約で追加・読取・解除し、無効pathと無関係Sessionを拒否する"
// oracle = { type = "contract", ref = "docs/design/session-run-lifecycle.md#bound-session-api; docs/runbooks/development-workflow.md MCPとCLIの機能・操作契約" }
// fault = "片入口が別Sessionを操作する、追加・解除がDBへ届かない、無効pathを受け入れる、または実ファイルを削除する"
// observable = "両入口の結果と拒否、DBから再読込したMain別一覧、解除後の実ファイル"
// observation_boundary = "public-boundary"
// scope = "SessionStorageV6 → directory management → Session runtime → SDK MCP/bound CLI"
// lifecycle = "permanent"
// risk_tags = ["authorization", "privacy"]
// distinction = "手製の全操作parity fixtureやservice単体では実保存と両入口の結合を確認できない"
// @end-test-value
/** 両入口で自分と直属の子の追加ディレクトリを保存・参照・解除し、無関係な Session と相対パスを拒否する。解除後も実ファイルは残る。 */
test("directory management crosses persisted Session runtime, MCP and CLI", async () => {
  const directory = await mkdtemp(join(tmpdir(), "withmate-directory-api-"));
  const workspace = join(directory, "workspace"),
    extra = join(directory, "extra");
  await mkdir(workspace);
  await mkdir(extra);
  const retained = join(extra, "retained.txt");
  await writeFile(retained, "keep");
  const storage = new SessionStorageV6(join(directory, "sessions.db"));
  /** 共通ワークスペースを使いつつ、親子と無関係な Session を別々に保存する。 */
  const create = (id: string, parentSessionId?: string) =>
    storage.insertSession(
      buildNewSession({
        id,
        taskTitle: id,
        workspaceLabel: "Workspace",
        workspacePath: workspace,
        branch: "main",
        characterId: "unknown",
        character: "Unknown",
        characterIconPath: "",
        characterThemeColors: { main: "#123456", sub: "#234567" },
        approvalMode: "untrusted",
        sessionRole: parentSessionId ? "executor" : "overall-coordinator",
        rootSessionId: parentSessionId ?? id,
        parentSessionId: parentSessionId ?? null,
        createdBySessionId: parentSessionId ?? null,
      }),
    );
  const parent = create("dir-parent"),
    child = create("dir-child", parent.id),
    other = create("other");
  let cached = [parent, child, other];
  const persistence = new SessionPersistenceService({
    /** 保存サービスへ現在の Session 一覧を渡す。 */
    getSessions: () => cached,
    /** 保存後の Session 一覧をキャッシュに反映する。 */
    setSessions: (next) => {
      cached = next;
    },
    /** Session のキャッシュから ID に一致する項目を返す。 */
    getSession: (id) => cached.find((entry) => entry.id === id) ?? null,
    /** ディレクトリ管理が参照する保存済み Session を SQLite から読む。 */
    getStoredSession: (id) => storage.getSession(id),
    /** テスト対象が実行中の Turn に依存しないよう未実行とする。 */
    isSessionRunInFlight: () => false,
    /** 既存 Session の保存状態を実 DB へ反映する。 */
    upsertStoredSession: (session) => storage.updateSession(session),
    /** Session の世代を指定して追加ディレクトリ設定を DB に書き込む。 */
    setStoredSessionAdditionalDirectories: (id, incarnation, directories) =>
      storage.setSessionAdditionalDirectories(id, incarnation, directories),
    /** 保存する Session の集合を SQLite 側で置き換える。 */
    replaceStoredSessions: (sessions) => {
      storage.replaceSessions(sessions);
    },
    /** 実 DB から保存済み Session の一覧を返す。 */
    listStoredSessions: () => storage.listSessions(),
    /** 個別の設定を持ち込まず正規化した共通設定を渡す。 */
    getAppSettings: () => normalizeAppSettings({}),
    /** ディレクトリ操作は対象モデル候補なしで検証する。 */
    getModelCatalogSnapshot: () => ({ providers: [] }),
    /** テレメトリーを永続化の副作用に含めない。 */
    clearSessionContextTelemetry: () => undefined,
    /** 実プロバイダーへ無効化を通知しない。 */
    invalidateProviderSessionThread: () => undefined,
    /** 起動していない画面の終了処理を省く。 */
    closeSessionWindow: () => undefined,
    /** Session 一覧の変更を外部の画面へ通知しない。 */
    broadcastSessions: () => undefined,
  });
  const bindings = new AgentRuntimeBindingRegistry();
  const turns = new ProviderAgentRuntimeTurnCoordinator();
  /** ディレクトリ管理の宛先を Main の ID と世代で固定する。 */
  const target = (session: typeof parent) => ({
    kind: "main" as const,
    sessionId: session.id,
    incarnationId: getSessionIncarnationId(session),
  });
  const binding = bindings.issueOrReuse({
    actorSessionId: parent.id,
    providerId: parent.provider,
    authoritySnapshot: { sessionIdentity: target(parent) },
    operationGrants: getSessionAgentRuntimeOperations(),
  });
  const turn = turns.begin({
    actorSessionId: parent.id,
    providerId: parent.provider,
  });
  const boundEnv = {
    WITHMATE_AGENT_RUNTIME_BINDING_REFERENCE: binding.bindingReference,
    WITHMATE_AGENT_RUNTIME_TURN_CAPABILITY: turn.capability,
  };
  /** ディレクトリ管理と無関係な依存が実行されたら失敗させる。 */
  const unused = async () => {
    throw new Error("Unexpected operation");
  };
  const application = new SessionManagementApplication({
    /** 実 DB の Crew 関係から操作対象の可視範囲を解決する。 */
    readSessionScope: async (actor, selection) =>
      storage.readSessionManagementScope(actor, selection),
    getInstructions: unused,
    setInstructions: unused,
    operatingPolicy: unused,
    /** テスト用のデータルートと認可の再確認を、本番のディレクトリ調整と保存処理へ渡す。 */
    directories: (session, change, assertCurrent) =>
      manageSessionDirectories(
        persistence,
        directory,
        session,
        change,
        assertCurrent,
      ),
    /** bound 操作に必要な送信元の Turn をテスト用に供給する。 */
    currentTurn: async () => ({ turnId: "1", receipt: null, origin: null }),
    crewFolder: unused,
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
  const runtime = new SessionManagementRuntimeService({
    application,
    bindingRegistry: bindings,
    providerAgentRuntimeTurns: turns,
  });
  /** directory 操作を HTTP 越しにせず、binding と Turn capability を保ったまま実 runtime へ渡す。 */
  const runtimeCall: typeof callAgentRuntime = async (
    _connection,
    operation,
    options,
  ) => {
    const response = await runtime.route({
      method: operation.method,
      path: operation.path,
      body: operation.body,
      transport: "mcp",
      bindingReference: options.bindingReference,
      turnCapability: options.turnCapability,
    });
    assert.ok(response);
    return {
      ok: response.status >= 200 && response.status < 300,
      status: response.status,
      value: response.value,
    };
  };
  const server = createWithMateSessionMcpServer({
    env: boundEnv,
    connection,
    runtimeCall,
  });
  const client = new Client({ name: "directory-parity", version: "1" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  try {
    await server.connect(b);
    await client.connect(a);
    assert.equal(
      (
        await cli(
          "add-directory",
          { target: target(child), directoryPath: extra },
          runtimeCall,
          boundEnv,
        )
      ).exit,
      0,
    );
    const listed = await client.callTool({
      name: "session.list_directories",
      arguments: { target: target(child) },
    });
    assert.deepEqual(
      (
        listed.structuredContent as {
          directories: { additionalDirectories: string[] };
        }
      ).directories.additionalDirectories,
      [extra],
    );
    assert.equal(
      (
        await client.callTool({
          name: "session.add_directory",
          arguments: { target: target(parent), directoryPath: extra },
        })
      ).isError,
      undefined,
    );
    const own = await cli(
      "list-directories",
      { target: target(parent) },
      runtimeCall,
      boundEnv,
    );
    assert.deepEqual(
      (own.value.directories as { additionalDirectories: string[] })
        .additionalDirectories,
      [extra],
    );
    assert.equal(
      (
        await client.callTool({
          name: "session.remove_directory",
          arguments: { target: target(child), directoryPath: extra },
        })
      ).isError,
      undefined,
    );
    assert.deepEqual(
      storage.getSession(child.id)?.allowedAdditionalDirectories,
      [],
    );
    assert.deepEqual(
      storage.getSession(parent.id)?.allowedAdditionalDirectories,
      [extra],
    );
    await access(retained);
    const forbidden = await cli(
      "add-directory",
      { target: target(other), directoryPath: extra },
      runtimeCall,
      boundEnv,
    );
    assert.equal(forbidden.value.code, "SESSION_FORBIDDEN");
    assert.equal(forbidden.value.effect, "none");
    const invalid = await cli(
      "add-directory",
      { target: target(child), directoryPath: "relative" },
      runtimeCall,
      boundEnv,
    );
    assert.equal(invalid.value.code, "SESSION_REJECTED");
    assert.equal(invalid.value.effect, "none");
    assert.deepEqual(
      storage.getSession(other.id)?.allowedAdditionalDirectories,
      [],
    );
  } finally {
    await client.close();
    await server.close();
    turns.end(turn);
    storage.close();
    await rm(directory, { recursive: true, force: true });
  }
});

// @test-value v2
// kind = "contract"
// claim = "実保存のCoordination詳細はMCPとbound CLIで同じtargetと回答を返し、起票元だけの取得で回答を確定する"
// oracle = { type = "contract", ref = "src-electron/coordination/coordination-dispatch.ts; docs/runbooks/development-workflow.md MCPとCLIの機能・操作契約" }
// fault = "片方の入口で取得を確定しない、他Sessionの取得で確定する、またはAuxiliary所属Main identityを失う"
// observable = "両入口の成功結果・record ID・initiatorTarget・取得済み状態、MCPの操作属性"
// observation_boundary = "public-boundary"
// scope = "CoordinationStorageV7 → CoordinationApplicationService → SessionManagementRuntimeService → SDK MCP/bound CLI（HTTP exchangeのみin-process adapter）"
// lifecycle = "permanent"
// distinction = "全操作parityの手製成功fixtureでは実保存projectionと公開success schemaの不一致を検出できない"
// @end-test-value
/** 実保存された相談を CLI と MCP で同じ形で読み、Auxiliary の所属 Main を失わず、起票元自身の取得だけが回答を取得済みにすることを確認する。 */
test("saved Coordination details cross the real application and both public schemas", async () => {
  const directory = await mkdtemp(join(tmpdir(), "withmate-coordination-api-"));
  const dbPath = join(directory, "withmate-v6.db");
  const sessions = new SessionStorageV6(dbPath);
  const source = sessions.insertSession(
    buildNewSession({
      id: "main",
      taskTitle: "Main",
      workspaceLabel: "Workspace",
      workspacePath: directory,
      branch: "main",
      characterId: "unknown",
      character: "Unknown",
      characterIconPath: "",
      characterThemeColors: { main: "#123456", sub: "#234567" },
      approvalMode: "untrusted",
      model: "test-model",
      reasoningEffort: "medium",
    }),
  );
  const incarnationId = getSessionIncarnationId(source);
  const db = new DatabaseSync(dbPath);
  db.prepare(
    "INSERT INTO session_turns_v6(id,session_id,phase,started_at,updated_at) VALUES(1,?,'completed','now','now')",
  ).run(source.id);
  db.prepare(
    "INSERT INTO auxiliary_sessions(id,parent_session_id,created_at,updated_at,character_id) VALUES ('aux',?,'aux-created','now','unknown')",
  ).run(source.id);
  db.prepare(
    "INSERT INTO session_turns_v6(id,auxiliary_session_id,phase,started_at,updated_at) VALUES(2,'aux','completed','now','now')",
  ).run();
  const store = new CoordinationStorageV7(dbPath);
  const bindings = new AgentRuntimeBindingRegistry();
  const turns = new ProviderAgentRuntimeTurnCoordinator();
  const identity = {
    kind: "main" as const,
    sessionId: source.id,
    incarnationId,
  };
  const binding = bindings.issueOrReuse({
    actorSessionId: source.id,
    providerId: source.provider,
    authoritySnapshot: { sessionIdentity: identity },
    operationGrants: getSessionAgentRuntimeOperations(),
  });
  const turn = turns.begin({
    actorSessionId: source.id,
    providerId: source.provider,
  });
  const boundEnv = {
    WITHMATE_AGENT_RUNTIME_BINDING_REFERENCE: binding.bindingReference,
    WITHMATE_AGENT_RUNTIME_TURN_CAPABILITY: turn.capability,
  };
  const coordinationStore = {
    /** 相談操作の読み書きを SQLite の実ストアに委譲する。 */
    execute: async (input) => store.execute(input),
    /** 相談の配送先を実ストア側で解決する。 */
    deliveryTarget: async (input) => store.deliveryTarget(input),
  } satisfies import("../../src-shared/coordination/coordination-contract.js").CoordinationStore;
  const coordination = new CoordinationApplicationService({
    /** 相談のアプリケーション処理が同じ SQLite を参照するようにする。 */
    getStore: () => coordinationStore,
    /** 相談詳細の取得が新規配送を引き起こしたら失敗させる。 */
    prepareDelivery: async () => {
      throw new Error("Read must not deliver");
    },
  });
  /** 相談の読取に関係しない操作が呼ばれたら失敗させる。 */
  const unused = async () => {
    throw new Error("Unexpected operation");
  };
  const application = new SessionManagementApplication({
    readSessionScope: fixtureSessionManagementScope(() =>
      resolveRelatedSessions([source], []),
    ),
    getInstructions: unused,
    setInstructions: unused,
    operatingPolicy: unused,
    /** Main の bound 操作へテスト用の現在 Turn を渡す。 */
    currentTurn: async () => ({ turnId: "1", receipt: null, origin: null }),
    /** 同じ Main をルートとする隔離 Crew Folder を返す。 */
    crewFolder: async () => ({ rootSessionId: source.id, path: directory }),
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
    /** 呼出元の世代を保持し、実行権限の再確認付きで相談の読取を実行する。 */
    coordinate: (actor, _turnId, request, assertCurrent) =>
      coordination.read(
        {
          kind: actor.kind,
          sessionId: actor.id,
          incarnationId: actor.incarnationId,
        },
        request,
        () => {
          assertCurrent();
          return true;
        },
      ),
  });
  const runtime = new SessionManagementRuntimeService({
    application,
    bindingRegistry: bindings,
    providerAgentRuntimeTurns: turns,
  });
  /** 公開入口の runtime 要求と実行権限を、外部 HTTP なしで実 Coordinator 側へ渡す。 */
  const runtimeCall: typeof callAgentRuntime = async (
    _connection,
    operation,
    options,
  ) => {
    const response = await runtime.route({
      method: operation.method,
      path: operation.path,
      body: operation.body,
      transport: "mcp",
      bindingReference: options.bindingReference,
      turnCapability: options.turnCapability,
    });
    assert.ok(response);
    return {
      ok: response.status >= 200 && response.status < 300,
      status: response.status,
      value: response.value,
    };
  };
  const server = createWithMateSessionMcpServer({
    env: boundEnv,
    connection,
    runtimeCall,
  });
  const client = new Client({
    name: "coordination-real-storage",
    version: "1",
  });
  const [a, b] = InMemoryTransport.createLinkedPair();
  try {
    await server.connect(b);
    await client.connect(a);
    const listed = await client.listTools();
    const getTool = listed.tools.find(
      (entry) => entry.name === "session.coordination_get",
    )!;
    const bundle = (await import(
      new URL("../../resources/cli/withmate-session.mjs", import.meta.url).href
    )) as { runWithMateSessionCli: typeof runWithMateSessionCli };
    assert.equal(getTool.annotations?.readOnlyHint, false);
    assert.equal(getTool.annotations?.idempotentHint, true);
    const actors = [
      { ...identity, turnId: "1" },
      {
        kind: "auxiliary" as const,
        sessionId: "aux",
        incarnationId: "aux-created",
        turnId: "2",
      },
    ];
    for (const [actor, first] of [
      [actors[0], "cli"],
      [actors[0], "mcp"],
      [actors[1], "cli"],
    ] as const) {
      const saved = store.execute({
        actor,
        request: {
          operation: "create",
          operationId: randomUUID(),
          kind: "decision",
          body: "Saved [consultation]\nChoose blue.",
          choices: [],
          respondent: { kind: "user" },
          deliver: false,
        },
      });
      assert.ok("record" in saved);
      store.execute({
        actor: { kind: "user" },
        request: {
          operation: "answer",
          id: saved.record.id,
          operationId: randomUUID(),
          body: "Use this",
          selectedChoices: [],
          expectedAnswerRevision: 0,
          send: false,
        },
      });
      const input = { id: saved.record.id };
      const expected = `[Saved \\[consultation\\] Choose blue.](withmate://open/coordination/${input.id}/${actor.kind}/${actor.sessionId}?incarnation=${encodeURIComponent(actor.incarnationId)})`;
      const listInput = { offset: 0, limit: 50 };
      const listCli = await cli(
        "coordination-list",
        listInput,
        runtimeCall,
        boundEnv,
        bundle.runWithMateSessionCli,
      );
      const listMcp = await client.callTool({
        name: "session.coordination_list",
        arguments: listInput,
      });
      assert.equal(listCli.exit, 0);
      assert.deepEqual(listCli.value, listMcp.structuredContent);
      const items = listCli.value.items as Array<{ id: string }>;
      const summary = items.find((item) => item.id === input.id);
      assert.ok(summary);
      assert.equal("markdownLink" in summary, false);
      const before = store.execute({
        actor: { kind: "user" },
        request: { operation: "get", id: input.id },
      });
      assert.ok("record" in before);
      assert.equal(before.record.answers[0]?.acquiredAt, undefined);
      let command: Awaited<ReturnType<typeof cli>>;
      let tool: Awaited<ReturnType<typeof client.callTool>>;
      /** 同じ保存済み相談を bound CLI から取得する。 */
      const callCli = () =>
        cli(
          "coordination-get",
          input,
          runtimeCall,
          boundEnv,
          bundle.runWithMateSessionCli,
        );
      /** 同じ保存済み相談を SDK MCP から取得する。 */
      const callMcp = () =>
        client.callTool({ name: "session.coordination_get", arguments: input });
      if (first === "cli") {
        command = await callCli();
        tool = await callMcp();
      } else {
        tool = await callMcp();
        command = await callCli();
      }
      assert.equal(command.exit, 0);
      assert.equal(tool.isError, undefined);
      assert.deepEqual(command.value, tool.structuredContent);
      assert.equal(
        (command.value.record as { markdownLink: string }).markdownLink,
        expected,
      );
      const answer = (
        command.value.record as { answers: Array<{ acquiredAt?: string }> }
      ).answers[0];
      assert.equal(Boolean(answer?.acquiredAt), actor.kind === "main");
      assert.deepEqual(
        command.value.initiatorTarget,
        actor.kind === "main"
          ? identity
          : {
              kind: "auxiliary",
              sessionId: "aux",
              incarnationId: "aux-created",
              mainSessionId: source.id,
              mainIncarnationId: incarnationId,
            },
      );
    }
    const missing = { id: randomUUID() };
    const missingCli = await cli(
      "coordination-get",
      missing,
      runtimeCall,
      boundEnv,
      bundle.runWithMateSessionCli,
    );
    const missingMcp = await client.callTool({
      name: "session.coordination_get",
      arguments: missing,
    });
    assert.notEqual(missingCli.exit, 0);
    assert.equal(missingMcp.isError, true);
    assert.deepEqual(missingCli.value, missingMcp.structuredContent);
  } finally {
    await client.close();
    await server.close();
    turns.end(turn);
    bindings.revokeAll();
    store.close();
    db.close();
    sessions.close();
    await rm(directory, { recursive: true, force: true });
  }
});

// @test-value v2
// kind = "regression"
// claim = "配布Session CLIのバンドルと公開schema出力にGUI固有の実行読取・会話スレッド操作やフィールドが混入しない"
// oracle = { type = "contract", ref = "src-shared/session/session-execution-window-contract.ts; src-shared/session/session-execution-read.ts; src-shared/session/conversation-threads.ts" }
// fault = "GUI専用の実行読取・会話スレッドスキーマが公開契約側へ戻り、GUI項目変更が配布CLIに波及する"
// observable = "resources/cli/withmate-session.mjsの本文と配布CLIのschemaコマンド出力"
// observation_boundary = "public-boundary"
// scope = "session-cli-window-contract-separation"
// lifecycle = "permanent"
// @end-test-value
/** GUI固有の操作名と結果フィールドが配布CLIバンドルや公開操作一覧へ漏れ込まないことを検査する。 */
test("bundled Session CLI excludes GUI-only execution read definitions", async () => {
  const bundlePath = new URL(
    "../../resources/cli/withmate-session.mjs",
    import.meta.url,
  );
  const bundleSource = await readFile(bundlePath, "utf8");
  const guiOnlyOperations = [
    "read_turn_input_display",
    "read_conversation_threads",
    "list_sent_instruction_cards",
    "read_sent_instruction_bodies",
  ];
  for (const leaked of [
    ...guiOnlyOperations,
    "managedResultSenders",
    "retryInputUnchanged",
    "isFixedStart",
    "initialMessageIndexes",
    "inboundTurnIds",
    "sentMessageIndexes",
  ]) {
    assert.equal(
      bundleSource.includes(leaked),
      false,
      `GUI-only field or operation leaked into bundled CLI: ${leaked}`,
    );
  }
  const bundle = (await import(bundlePath.href)) as {
    runWithMateSessionCli: typeof runWithMateSessionCli;
  };
  let schemaOutput = "";
  assert.equal(
    await bundle.runWithMateSessionCli(["schema"], {
      stdout: {
        /** 公開schema出力をJSONとして検証できるように保存する。 */
        write: (value) => {
          schemaOutput += String(value);
          return true;
        },
      },
    }),
    0,
  );
  const parsed = JSON.parse(schemaOutput) as {
    operations: Record<string, unknown>;
  };
  for (const operation of guiOnlyOperations) {
    assert.equal(Object.hasOwn(parsed.operations, operation), false, operation);
  }
});
