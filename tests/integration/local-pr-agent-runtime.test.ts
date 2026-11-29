import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { promisify } from "node:util";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { LocalPrAgentRuntimeDeps } from "../../src-electron/local-pr/local-pr-agent-runtime.js";
import { startAgentRuntimeApi } from "../../src-electron/platform/agent-runtime/runtime-api.js";
import { resolveAgentRuntimeApi } from "../../src-electron/platform/agent-runtime/runtime-client.js";
import { AgentRuntimeBindingRegistry } from "../../src-electron/providers/agent-runtime-binding.js";
import { WITHMATE_MANAGED_MCP_TOKEN_HEADER } from "../../src-electron/providers/managed-http-mcp.js";
import { ProviderAgentRuntimeTurnCoordinator } from "../../src-electron/providers/provider-agent-runtime-turn-coordinator.js";
import { SessionManagementApplication } from "../../src-electron/session/session-management-application.js";
import { SessionManagementRuntimeService } from "../../src-electron/session/session-management-runtime-service.js";
import type { RelatedSession } from "../../src-electron/session/session-relationship-resolver.js";
import {
  localPrAgentData,
  localPrAgentInput,
  type LocalPrData,
  type LocalPrResult,
} from "../../src-shared/local-pr/local-pr-contract.js";
import { getSessionAgentRuntimeOperations } from "../../src-shared/session/session-management-contract.js";
import type { SessionExecutionOptions } from "../../src-shared/session/session-execution-options.js";
import { fixtureSessionManagementScope } from "../main/fixtures/session-management-scope.js";
import { LocalPrApplication } from "../../src-electron/local-pr/local-pr-application.js";
import { LocalPrCiService } from "../../src-electron/local-pr/local-pr-ci-service.js";
import {
  LocalPrService,
  type LocalPrChangeEvent,
} from "../../src-electron/local-pr/local-pr-service.js";
import { createV6StorageWorkerBundle } from "../../src-electron/storage/storage-worker-bundle.js";
import { APP_DATABASE_V6_FILENAME } from "../../src-electron/storage/database-schema-v6.js";

const bundledCli = fileURLToPath(
  new URL("../../resources/cli/withmate-session.mjs", import.meta.url),
);
const prId = "11111111-1111-4111-8111-111111111111";
const runId = "22222222-2222-4222-8222-222222222222";
const headCommit = "a".repeat(40),
  targetCommit = "b".repeat(40);

/** CI や Session のない使い捨て Git fixture を作り、比較に使うローカルの commit を返す。 */
async function createRepository(directory: string) {
  await mkdir(directory);
  /** fixture 内だけに作業を限定し、利用者の署名と hook は実行しない。 */
  const git = async (...args: string[]) =>
    (
      await promisify(execFile)(
        "git",
        [
          "-c",
          "user.name=Local PR Test",
          "-c",
          "user.email=local-pr@test.invalid",
          "-c",
          "commit.gpgsign=false",
          "-c",
          `core.hooksPath=${process.platform === "win32" ? "NUL" : "/dev/null"}`,
          ...args,
        ],
        { cwd: directory },
      )
    ).stdout.trim();
  await git("init", "-q", "-b", "main");
  await writeFile(join(directory, "example.txt"), "before\n");
  await git("add", "--", "example.txt");
  await git("commit", "-qm", "Initial");
  await git("switch", "-qc", "topic");
  await writeFile(join(directory, "example.txt"), "after\n");
  await mkdir(join(directory, ".withmate"));
  await writeFile(
    join(directory, ".withmate", "ci.yml"),
    'version: 1\ncommands:\n  - "echo This is only a read fixture"\n',
  );
  await git("add", "--", ".withmate/ci.yml");
  await git("commit", "-qam", "Review");
  return git("rev-parse", "HEAD");
}

/** 実際の公開通信経路は、コメントの対象を維持し、Workspace と Turn を厳密に照合する認証や共通のマージ判定を迂回しない。 */
async function verifyBoundLocalPr(providerId: "codex" | "antigravity") {
  const toolPrefix = providerId === "antigravity" ? "session_" : "session.";
  const directory = await mkdtemp(join(tmpdir(), "withmate-pr-transport-"));
  const workspacePath = join(directory, "session-workspace");
  await mkdir(workspacePath);
  const registryDirectoryPath = join(directory, "runtime-registry");
  const actor = {
    kind: "auxiliary",
    sessionId: "aux",
    incarnationId: "aux-v1",
    mainSessionId: "main",
    mainIncarnationId: "main-v1",
  } as const;
  let saved: RelatedSession = {
    id: actor.sessionId,
    incarnationId: actor.incarnationId,
    kind: "auxiliary",
    mainSessionId: actor.mainSessionId,
    mainIncarnationId: actor.mainIncarnationId,
    rootSessionId: actor.mainSessionId,
    parentSessionId: null,
    createdBySessionId: null,
    sessionRole: "standalone",
    role: "auxiliary",
    title: "Review",
    description: "",
    runState: "running",
    provider: providerId,
    workspacePath,
  };
  const executionOptions: SessionExecutionOptions = {
    model: "test",
    reasoningEffort: "",
    approvalMode: "never",
    codexSandboxMode: "read-only",
    codexReviewer: "user",
    codexSpeed: "standard",
    customAgentName: "",
  };
  const bindings = new AgentRuntimeBindingRegistry(),
    turns = new ProviderAgentRuntimeTurnCoordinator();
  const projection = bindings.issueOrReuse({
    actorSessionId: actor.sessionId,
    providerId,
    authoritySnapshot: {
      sessionIdentity: actor,
      sessionWorkspacePath: workspacePath,
    },
    operationGrants: getSessionAgentRuntimeOperations(),
  });
  const turn = turns.begin({
    actorSessionId: actor.sessionId,
    providerId,
    executionOptions,
  });
  /** PR と無関係な操作へ経路が漏れた場合は例外にし、fixture のアプリが処理を肩代わりしないようにする。 */
  const unused = async () => {
    throw new Error("Unexpected non-PR operation.");
  };
  const application = new SessionManagementApplication({
    readSessionScope: fixtureSessionManagementScope(() => [saved]),
    operatingPolicy: unused,
    directories: unused,
    currentTurn: unused,
    crewFolder: unused,
    updateMetadata: unused,
    getInstructions: unused,
    setInstructions: unused,
    enqueue: unused,
    getReceipt: unused,
    cancelReceipt: unused,
    stopTurn: unused,
    steer: unused,
    createChild: unused,
    catalog: unused,
    coordinate: unused,
    readExecution: unused,
  });
  const operations: string[] = [];
  const observedRecipients: Array<
    ReturnType<typeof localPrAgentInput.pr_comment.parse>["recipient"]
  > = [];
  const expectedRun = {
    id: runId,
    version: 1,
    headCommit,
    targetCommit,
    state: "running",
    startedAt: "t",
    finishedAt: null,
    exitCode: null,
    error: null,
  };
  let beforeEffect: (() => Promise<void>) | undefined;
  let globalApp: LocalPrApplication<{ repositoryId: string }> | undefined;
  let worker: ReturnType<typeof createV6StorageWorkerBundle> | undefined;
  const localPr: LocalPrAgentRuntimeDeps = {
    /** 実通信から受け取った Session・Workspace・実行設定を照合し、適用直前の有効性を確認してから PR 応答を返す。 */
    async execute(operation, input, context) {
      assert.deepEqual(context.actor, actor);
      assert.equal(context.workspacePath, workspacePath);
      assert.equal(context.providerId, providerId);
      assert.deepEqual(context.executionOptions, executionOptions);
      if (globalApp)
        return globalApp.execute(
          null,
          context.actor,
          "agent",
          operation,
          input,
          context.assertCurrent,
        );
      await beforeEffect?.();
      context.assertCurrent();
      operations.push(operation);
      // 承認と CI の効果は共通アプリケーションだけが担う。この fixture はその契約を再現し、シェルや Git は実行しない。
      if (operation === "pr_merge")
        return {
          ok: false,
          code: "LOCAL_PR_APPROVAL_REQUIRED",
          message: "GUI approval is required.",
          effect: "none",
        };
      if (operation === "pr_ci_start" || operation === "pr_ci_rerun")
        assert.equal((input as { prId: string }).prId, prId);
      let value: unknown = expectedRun;
      // アプリケーションと同様に送信されたアンカーを応答へ反映し、両クライアントが往復でアンカーを保持することを確認する。
      if (operation === "pr_comment") {
        const { anchor, version, body, replyTo, recipient } =
          localPrAgentInput.pr_comment.parse(input);
        observedRecipients.push(recipient);
        value = {
          id: runId,
          version,
          anchor: anchor ?? null,
          body,
          replyTo: replyTo ?? null,
          author: actor,
          draft: false,
          createdAt: "t",
          updatedAt: "t",
        };
      } else if (operation === "pr_list") {
        value = { entries: [], hasMore: false };
      }
      return {
        ok: true,
        data: localPrAgentData[operation].parse(value) as LocalPrData<
          typeof operation
        >,
      };
    },
  };
  const service = new SessionManagementRuntimeService({
    application,
    bindingRegistry: bindings,
    providerAgentRuntimeTurns: turns,
    localPr,
  });
  const runtime = await startAgentRuntimeApi({
    applicationInstanceId: "33333333-3333-4333-8333-333333333333",
    buildChannel: "development",
    registryDirectoryPath,
    /** 一時レジストリでは実 ACL を変更せず、通信と認証の経路を実行する。 */
    runtimePathSecurity: async () => {},
    agentRuntimeBindingRegistry: bindings,
    providerAgentRuntimeTurns: turns,
    /** CLI と管理対象 MCP の要求を、共通の Session ランタイムに渡す。 */
    routeAgentRuntimeExtension: (request) => service.route(request),
  });
  const client = new Client({ name: "local-pr-integration", version: "1" });
  try {
    const runtimeOwner = {
      applicationInstanceId: runtime.applicationInstanceId,
      runtimeGenerationId: runtime.runtimeGenerationId,
    };
    const injectedBinding = {
      ...projection,
      runtimeOwner,
      turnCapability: turn.capability,
    };
    const mcp = runtime.managedMcp.issue(injectedBinding, turn);
    assert.ok(mcp.sessionUrl);
    await client.connect(
      new StreamableHTTPClientTransport(new URL(mcp.sessionUrl), {
        requestInit: {
          headers: { [WITHMATE_MANAGED_MCP_TOKEN_HEADER]: mcp.token },
        },
      }),
    );
    const connection = await resolveAgentRuntimeApi({
      adapter: "mcp",
      env: {},
      registryRootDirectoryPath: registryDirectoryPath,
      ...runtimeOwner,
    });
    assert.equal(connection.kind, "selected");
    if (connection.kind !== "selected")
      throw new Error("Fixture runtime discovery failed.");
    const env = {
      ...process.env,
      WITHMATE_AGENT_RUNTIME_BINDING_REQUIRED: "1",
      WITHMATE_AGENT_RUNTIME_BINDING_REFERENCE: projection.bindingReference,
      WITHMATE_AGENT_RUNTIME_TURN_CAPABILITY: turn.capability,
      WITHMATE_AGENT_RUNTIME_APPLICATION_INSTANCE_ID:
        runtimeOwner.applicationInstanceId,
      WITHMATE_AGENT_RUNTIME_GENERATION_ID: runtimeOwner.runtimeGenerationId,
      WITHMATE_AGENT_RUNTIME_API_URL: connection.connection.api.baseUrl,
      WITHMATE_AGENT_RUNTIME_API_SECRET: connection.connection.api.apiSecret,
      WITHMATE_AGENT_RUNTIME_MCP_API_SECRET:
        connection.connection.credential.adapterSecret,
    };
    /** テスト側の通信アダプターを介さず、実際に同梱されるエントリーを別の作業ディレクトリから実行する。 */
    const cli = async (
      command: string,
      body: Record<string, unknown>,
      override: NodeJS.ProcessEnv = {},
    ) => {
      try {
        const result = await promisify(execFile)(
          process.execPath,
          [bundledCli, command, "--json", JSON.stringify(body)],
          { env: { ...env, ...override }, cwd: directory, windowsHide: true },
        );
        return { exit: 0, value: JSON.parse(result.stdout) };
      } catch (error) {
        const failure = error as { code: number; stdout: string };
        return { exit: failure.code, value: JSON.parse(failure.stdout) };
      }
    };
    const tools = (await client.listTools()).tools;
    const cliSchema = (await cli("schema", {})).value.operations;
    assert.deepEqual(
      tools
        .filter(({ name }) => name.startsWith(toolPrefix + "pr_"))
        .map(({ name }) => name.slice("session.".length))
        .sort(),
      Object.keys(cliSchema)
        .filter((key) => key.startsWith("pr_"))
        .sort(),
    );
    for (const internal of [
      "approve",
      "revoke",
      "save_draft",
      "discard_draft",
      "publish_drafts",
      "session_choices",
      "post_comment",
      "open_comment_session",
      "open_comment_editor",
      "get_comment_editor",
      "close_comment_editor",
    ]) {
      assert.equal(internal in cliSchema, false);
      assert.equal(
        tools.some(({ name }) => name === `${toolPrefix}${internal}`),
        false,
      );
    }
    for (const operation of [
      "pr_list",
      "pr_create",
      "pr_comment",
      "pr_merge",
      "pr_ci_rerun",
    ]) {
      const tool = tools.find(
        ({ name }) => name === `${toolPrefix}${operation}`,
      )!;
      assert.equal(tool.inputSchema.additionalProperties, false);
      assert.deepEqual(
        Object.keys(tool.inputSchema.properties ?? {}).sort(),
        Object.keys(cliSchema[operation].input.properties ?? {}).sort(),
      );
      assert.deepEqual(
        [...(tool.inputSchema.required ?? [])].sort(),
        [...(cliSchema[operation].input.required ?? [])].sort(),
      );
    }
    for (const [operation, body, expected] of [
      ["pr_list", {}, { ok: true, data: { entries: [], hasMore: false } }],
      [
        "pr_merge",
        { prId, version: 1, headCommit, targetCommit },
        {
          ok: false,
          code: "LOCAL_PR_APPROVAL_REQUIRED",
          message: "GUI approval is required.",
          effect: "none",
        },
      ],
      ["pr_ci_start", { prId, version: 1 }, { ok: true, data: expectedRun }],
      [
        "pr_ci_rerun",
        { prId, version: 1, runId },
        { ok: true, data: expectedRun },
      ],
    ] as const) {
      const command = await cli(operation.replaceAll("_", "-"), body);
      const tool = await client.callTool({
        name: `${toolPrefix}${operation}`,
        arguments: body,
      });
      assert.deepEqual(command, { exit: expected.ok ? 0 : 1, value: expected });
      assert.deepEqual(tool.structuredContent, expected);
      assert.equal(tool.isError, expected.ok ? undefined : true);
    }

    const file = { mode: "full", path: "src/file.ts", side: "after" };
    const comment = { prId, version: 1, body: "Review comment" };
    for (const anchor of [
      undefined,
      { ...file, startLine: null, endLine: null },
      { ...file, startLine: 2, endLine: 4 },
    ]) {
      const arguments_ = { ...comment, ...(anchor ? { anchor } : {}) };
      const command = await cli("pr-comment", arguments_);
      const tool = await client.callTool({
        name: `${toolPrefix}pr_comment`,
        arguments: arguments_,
      });
      assert.equal(command.exit, 0);
      assert.deepEqual(command.value.data.anchor, anchor ?? null);
      assert.deepEqual(tool.structuredContent, command.value);
    }
    // 両方の公開入口が旧コメントを維持しつつ、明示した宛先と再試行 ID を受け付ける。
    const explicitRecipients = [
      { kind: "user" },
      {
        kind: "session",
        target: {
          kind: "main",
          sessionId: "parent",
          incarnationId: "parent-v1",
        },
        model: "test",
        reasoningEffort: "",
      },
    ];
    for (const recipient of explicitRecipients) {
      const arguments_ = { ...comment, recipient, requestId: runId };
      const command = await cli("pr-comment", arguments_);
      const tool = await client.callTool({
        name: `${toolPrefix}pr_comment`,
        arguments: arguments_,
      });
      assert.equal(command.exit, 0);
      assert.deepEqual(tool.structuredContent, command.value);
      assert.equal(command.value.data.recipient, undefined);
    }
    assert.deepEqual(
      observedRecipients.slice(-4),
      explicitRecipients.flatMap((recipient) => [recipient, recipient]),
    );
    const ambiguous = {
      ...comment,
      recipient: {
        kind: "session",
        target: { kind: "main", sessionId: "parent" },
      },
      requestId: runId,
    };
    const badRecipient = await cli("pr-comment", ambiguous);
    assert.equal(badRecipient.exit, 2);
    assert.deepEqual(
      (
        await client.callTool({
          name: `${toolPrefix}pr_comment`,
          arguments: ambiguous,
        })
      ).structuredContent,
      badRecipient.value,
    );
    const invalidComment = {
      ...comment,
      anchor: { ...file, startLine: null, endLine: 2 },
    };
    const badComment = await cli("pr-comment", invalidComment);
    assert.equal(badComment.exit, 2);
    assert.equal(badComment.value.effect, "none");
    assert.deepEqual(
      (
        await client.callTool({
          name: `${toolPrefix}pr_comment`,
          arguments: invalidComment,
        })
      ).structuredContent,
      badComment.value,
    );

    const start = { prId, version: 1 };
    const override = {
      ...start,
      repoPath: directory,
      workspacePath: directory,
      actor,
    };
    const invalid = await cli("pr-ci-start", override);
    const invalidTool = await client.callTool({
      name: `${toolPrefix}pr_ci_start`,
      arguments: override,
    });
    assert.equal(invalid.exit, 2);
    assert.equal(invalid.value.code, "SESSION_INVALID_REQUEST");
    assert.equal(invalid.value.effect, "none");
    assert.equal(invalidTool.isError, true);
    assert.deepEqual(invalidTool.structuredContent, invalid.value);
    for (const token of [undefined, "forged"]) {
      const headers = token
        ? { [WITHMATE_MANAGED_MCP_TOKEN_HEADER]: token }
        : undefined;
      assert.equal(
        (await fetch(mcp.sessionUrl, { method: "POST", headers })).status,
        401,
      );
    }
    assert.equal(
      (
        await cli("pr-ci-start", start, {
          WITHMATE_AGENT_RUNTIME_BINDING_REFERENCE: "",
        })
      ).value.code,
      "SESSION_BINDING_REQUIRED",
    );
    assert.equal(
      (
        await cli("pr-ci-start", start, {
          WITHMATE_AGENT_RUNTIME_BINDING_REFERENCE: "forged",
        })
      ).value.code,
      "SESSION_BINDING_INVALID",
    );
    assert.equal(
      (
        await cli("pr-ci-start", start, {
          WITHMATE_AGENT_RUNTIME_TURN_CAPABILITY: "forged",
        })
      ).value.code,
      "SESSION_BINDING_INVALID",
    );
    for (const changed of [
      { workspacePath: directory },
      { incarnationId: "aux-replaced" },
      { mainIncarnationId: "main-replaced" },
    ]) {
      const original = saved;
      saved = { ...original, ...changed };
      const command = await cli("pr-ci-start", start);
      const tool = await client.callTool({
        name: `${toolPrefix}pr_ci_start`,
        arguments: start,
      });
      assert.equal(command.value.code, "SESSION_BINDING_INVALID");
      assert.equal(command.value.effect, "none");
      assert.deepEqual(tool.structuredContent, command.value);
      saved = original;
    }

    // 有効な公開経路と実ストレージをつなぐ。Session が保存側に存在しなくても PR の入力 repo を選べる。
    const repoA = join(directory, "repo-a");
    const repoB = join(directory, "repo-b");
    const [headA, headB] = await Promise.all([
      createRepository(repoA),
      createRepository(repoB),
    ]);
    worker = createV6StorageWorkerBundle({
      dbPath: join(directory, APP_DATABASE_V6_FILENAME),
      userDataPath: directory,
    });
    await worker.initialize();
    const changes: LocalPrChangeEvent["kind"][] = [];
    const core = new LocalPrService({
      /** テストで初期化した SQLite のみを使う。 */
      getStore: () => worker?.stores.localPr ?? null,
      /** テスト用 Worker を現行の保存先とする。 */
      getActiveOwner: () => worker ?? null,
      /** 作成が確定したときだけ新規イベントが出ることを確認する。 */
      onChanged: (_repositoryId, event) => {
        changes.push(event.kind);
      },
    });
    const ci = new LocalPrCiService({ userDataPath: directory });
    globalApp = new LocalPrApplication({
      /** PR 作成・一覧・差分は実際の主要サービスへ渡す。 */
      core: (_repository, originActor, origin, operation, input, dispatch) =>
        core.execute(null, originActor, origin, operation, input, dispatch),
      /** 実行せずに実 Git の定義と保存済み履歴・ログを取得する。 */
      ci: (...args) => ci.execute(...args),
      sessionChoices: unused,
      assertDiscussionTarget: unused,
      readDiscussionReceipt: unused,
      sendDiscussion: unused,
      openDiscussionTarget: unused,
    });
    const original = saved;
    saved = { ...saved, incarnationId: "no-current-session-for-binding" };
    const create = {
      targetBranch: "refs/heads/main",
      sourceBranch: "refs/heads/topic",
      title: "Global PR",
    };
    const rejectedCreate = await cli(
      "pr-create",
      { ...create, repositoryPath: repoA, headCommit: headA },
      {
        WITHMATE_AGENT_RUNTIME_BINDING_REFERENCE: "forged",
      },
    );
    assert.equal(rejectedCreate.value.code, "SESSION_BINDING_INVALID");
    const firstPr = await cli("pr-create", {
      ...create,
      repositoryPath: repoA,
      headCommit: headA,
    });
    assert.equal(firstPr.exit, 0, JSON.stringify(firstPr.value));
    const secondPr = (
      await client.callTool({
        name: `${toolPrefix}pr_create`,
        arguments: { ...create, repositoryPath: repoB, headCommit: headB },
      })
    ).structuredContent as { ok: true; data: LocalPrData<"pr_create"> };
    assert.equal(secondPr.ok, true, JSON.stringify(secondPr));
    const idA: string = firstPr.value.data.id;
    const repositoryId: string = firstPr.value.data.repositoryId;
    const versionA = firstPr.value.data.versions[0];
    const history = join(directory, "local-pr-ci", "runs", runId);
    await mkdir(history, { recursive: true });
    const fixtureLog = "Saved CI output. No command was invoked.\n";
    const runRecord = JSON.stringify({
      repositoryId,
      prId: idA,
      mergeBaseCommit: versionA.mergeBaseCommit,
      run: {
        ...expectedRun,
        id: runId,
        state: "running",
        headCommit: versionA.headCommit,
        targetCommit: versionA.targetCommit,
        finishedAt: null,
        exitCode: null,
      },
    });
    await writeFile(join(history, "run.json"), runRecord);
    await writeFile(join(history, "output.log"), fixtureLog);
    const checks = { prId: idA, version: 1 };
    for (const operation of [
      "pr_ci_validate",
      "pr_ci_list",
      "pr_ci_log",
    ] as const) {
      const input = operation === "pr_ci_log" ? { ...checks, runId } : checks;
      const command = await cli(operation.replaceAll("_", "-"), input);
      const tool = await client.callTool({
        name: `${toolPrefix}${operation}`,
        arguments: input,
      });
      const gui: LocalPrResult<typeof operation> = await globalApp.execute(
        null,
        { kind: "user" },
        "gui",
        operation,
        input,
        () => {},
      );
      assert.equal(command.exit, 0, JSON.stringify(command.value));
      assert.deepEqual(tool.structuredContent, command.value);
      assert.deepEqual(gui, command.value);
      if (operation === "pr_ci_validate")
        assert.match(command.value.data.source, /only a read fixture/);
      if (operation === "pr_ci_list") {
        assert.equal(command.value.data.runs[0].id, runId);
        assert.equal(command.value.data.runs[0].state, "interrupted");
      }
      if (operation === "pr_ci_log")
        assert.equal(command.value.data.log, fixtureLog);
    }
    assert.equal(await readFile(join(history, "run.json"), "utf8"), runRecord);
    assert.equal(
      await readFile(join(history, "output.log"), "utf8"),
      fixtureLog,
    );
    const wrongPrLog = await cli("pr-ci-log", {
      prId: secondPr.data.id,
      version: 1,
      runId,
    });
    assert.equal(wrongPrLog.value.code, "ci_run_not_found");
    for (const operation of [
      "pr_ci_start",
      "pr_ci_cancel",
      "pr_ci_rerun",
    ] as const) {
      const input = operation === "pr_ci_start" ? checks : { ...checks, runId };
      assert.equal(
        (await cli(operation.replaceAll("_", "-"), input)).value.code,
        "SESSION_BINDING_INVALID",
      );
      const gui: LocalPrResult<typeof operation> = await globalApp.execute(
        null,
        { kind: "user" },
        "gui",
        operation,
        input,
        () => {},
      );
      assert.ok(!gui.ok && gui.code === "PR_FORBIDDEN");
    }
    assert.notEqual(repositoryId, secondPr.data.repositoryId);
    const firstPage = await cli("pr-list", { limit: 1 });
    const secondPage = await cli("pr-list", { offset: 1, limit: 1 });
    assert.equal(firstPage.value.data.hasMore, true);
    assert.equal(secondPage.value.data.hasMore, false);
    assert.deepEqual(
      new Set([
        firstPage.value.data.entries[0].id,
        secondPage.value.data.entries[0].id,
      ]),
      new Set([idA, secondPr.data.id]),
    );
    const filtered = await cli("pr-list", { repositoryId });
    assert.deepEqual(
      filtered.value.data.entries.map((entry: { id: string }) => entry.id),
      [idA],
    );
    assert.equal(
      (await cli("pr-get", { prId: idA })).value.data.repositoryId,
      repositoryId,
    );
    const patch = await cli("pr-diff", {
      prId: idA,
      version: 1,
      mode: "full",
      path: "example.txt",
    });
    assert.equal(patch.value.data.repositoryId, repositoryId);
    assert.match(patch.value.data.patch, /\+after/);
    const mcpPatch = await client.callTool({
      name: `${toolPrefix}pr_diff`,
      arguments: { prId: idA, version: 1, mode: "full", path: "example.txt" },
    });
    assert.deepEqual(mcpPatch.structuredContent, patch.value);
    const guiPr = await globalApp.execute(
      null,
      { kind: "user" },
      "gui",
      "pr_create",
      {
        ...create,
        title: "Created without a Session",
        repositoryPath: repositoryId,
        headCommit: headA,
      },
      () => {},
    );
    assert.ok(guiPr.ok, JSON.stringify(guiPr));
    assert.deepEqual(guiPr.data.createdBy, { kind: "user" });
    const guiRead = await globalApp.execute(
      null,
      { kind: "user" },
      "gui",
      "pr_get",
      {
        prId: guiPr.data.id,
      },
      () => {},
    );
    assert.ok(guiRead.ok);
    assert.equal(guiRead.data.canManage, false);
    const forbidden = await globalApp.execute(
      null,
      { kind: "user" },
      "gui",
      "pr_ci_start",
      {
        prId: guiPr.data.id,
        version: 1,
      },
      () => {},
    );
    assert.ok(!forbidden.ok && forbidden.code === "PR_FORBIDDEN");
    assert.deepEqual(changes, ["created", "created", "created"]);
    globalApp = undefined;
    saved = original;

    // 失効前に受け付けた呼び出しも、アプリケーションが効果を適用する境界では拒否する必要がある。
    const started = Promise.withResolvers<void>(),
      release = Promise.withResolvers<void>();
    beforeEffect = () => {
      started.resolve();
      return release.promise;
    };
    const pending = cli("pr-ci-start", start);
    try {
      await Promise.race([
        started.promise,
        pending.then(() => {
          throw new Error("CI never reached the effect boundary.");
        }),
      ]);
      turns.end(turn);
    } finally {
      release.resolve();
    }
    const inactive = await pending;
    assert.equal(inactive.value.code, "SESSION_BINDING_INVALID");
    assert.equal(inactive.value.effect, "none");
    assert.deepEqual(operations, [
      "pr_list",
      "pr_list",
      "pr_merge",
      "pr_merge",
      "pr_ci_start",
      "pr_ci_start",
      "pr_ci_rerun",
      "pr_ci_rerun",
      ...Array<string>(10).fill("pr_comment"),
    ]);
  } finally {
    await client.close();
    turns.end(turn);
    await runtime.stop();
    await worker?.client.close();
    // このテストが作成した隔離ディレクトリだけを削除する。
    await rm(directory, { recursive: true, force: true });
  }
}

/** Codex の canonical tool 名と従来の CLI 認可を維持する。 */
test("bundled Local PR CLI and managed HTTP MCP keep the codex binding and GUI authority boundary", () =>
  verifyBoundLocalPr("codex"));

/** agy 向けの名前でも同じ Local PR 認可に接続し、GUI 承認を公開しない。 */
test("bundled Local PR CLI and managed HTTP MCP keep the antigravity binding and GUI authority boundary", () =>
  verifyBoundLocalPr("antigravity"));
