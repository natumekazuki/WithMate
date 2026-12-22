import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  mkdir,
  mkdtemp,
  readFile,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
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
import { SessionOperatingPolicyService } from "../../src-electron/session/session-operating-policy-service.js";
import { RepositoryOperationQueue } from "../../src-electron/repository/repository-operation-queue.js";
import { SessionManagementRuntimeService } from "../../src-electron/session/session-management-runtime-service.js";
import type { RelatedSession } from "../../src-electron/session/session-relationship-resolver.js";
import {
  localPrAgentData,
  localPrAgentInput,
  type LocalPrData,
  type LocalPrInput,
} from "../../src-shared/local-pr/local-pr-contract.js";
import {
  getSessionAgentRuntimeOperations,
  SESSION_RUNTIME_OPERATION_PATHS,
} from "../../src-shared/session/session-management-contract.js";
import type { SessionExecutionOptions } from "../../src-shared/session/session-execution-options.js";
import { fixtureSessionManagementScope } from "../main/fixtures/session-management-scope.js";
import { LocalPrApplication } from "../../src-electron/local-pr/local-pr-application.js";
import type { GitRepository } from "../../src-electron/repository/git-repository.js";
import {
  LocalPrService,
  type LocalPrChangeEvent,
} from "../../src-electron/local-pr/local-pr-service.js";
import { createV6StorageWorkerBundle } from "../../src-electron/storage/storage-worker-bundle.js";
import {
  StorageWorkerGenerationError,
  StorageWorkerUnknownOutcomeError,
} from "../../src-electron/storage/storage-worker-client.js";
import { APP_DATABASE_V6_FILENAME } from "../../src-electron/storage/database-schema-v6.js";

const bundledCli = fileURLToPath(
  new URL("../../resources/cli/withmate-session.mjs", import.meta.url),
);
const prId = "11111111-1111-4111-8111-111111111111";
const runId = "22222222-2222-4222-8222-222222222222";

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
          "commit.gpgsign=false",
          "-c",
          `core.hooksPath=${process.platform === "win32" ? "NUL" : "/dev/null"}`,
          // 読み取り専用の照合で、OS の改行変換なしに追跡ファイルと blob を比べる。
          "-c",
          "core.autocrlf=false",
          ...args,
        ],
        { cwd: directory },
      )
    ).stdout.trim();
  await git("init", "-q", "-b", "main");
  // 実アプリが別の Git プロセスでマージするときにも同じテスト用の名義を使う。
  await git("config", "--local", "user.name", "Local PR Test");
  await git("config", "--local", "user.email", "local-pr@test.invalid");
  await writeFile(join(directory, "example.txt"), "before\n");
  await git("add", "--", "example.txt");
  await git("commit", "-qm", "Initial");
  await git("switch", "-qc", "topic");
  await writeFile(join(directory, "example.txt"), "after\n");
  await git("commit", "-qam", "Review");
  const head = await git("rev-parse", "HEAD");
  await git("switch", "-q", "main");
  return { head, git };
}

/** 実際の公開通信経路は、コメントの対象を維持し、Workspace と Turn を厳密に照合する認証や共通のマージ判定を迂回しない。 */
async function verifyBoundLocalPr(providerId: "codex" | "antigravity") {
  const toolPrefix = providerId === "antigravity" ? "session_" : "session.";
  const directory = await mkdtemp(join(tmpdir(), "withmate-pr-transport-"));
  const workspacePath = join(directory, "session-workspace");
  if (providerId === "antigravity") await createRepository(workspacePath);
  else await mkdir(workspacePath);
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
  let operatingPolicy: SessionOperatingPolicyService | undefined;
  const readSessionScope = fixtureSessionManagementScope(() => [saved]);
  const application = new SessionManagementApplication({
    readSessionScope,
    /** 配布CLIとHTTP MCPからPRと同じリポジトリの方針を照会する。 */
    operatingPolicy: (actor, operation, request, current) =>
      operatingPolicy?.execute(
        operation,
        request,
        actor.workspacePath,
        current,
      ) ?? unused(),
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
  let beforeEffect: (() => Promise<void>) | undefined;
  let globalApp: LocalPrApplication<GitRepository> | undefined;
  let globalCore: LocalPrService | undefined;
  let worker: ReturnType<typeof createV6StorageWorkerBundle> | undefined;
  const localPr: LocalPrAgentRuntimeDeps = {
    /** 実通信から受け取った Session・Workspace・実行設定を照合し、適用直前の有効性を確認してから PR 応答を返す。 */
    async execute(operation, input, context) {
      assert.deepEqual(context.actor, actor);
      assert.equal(context.workspacePath, workspacePath);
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
      // 承認の効果は共通アプリケーションだけが担う。この fixture はその契約を再現し、シェルや Git は実行しない。
      if (operation === "pr_merge")
        return {
          ok: false,
          code: "LOCAL_PR_APPROVAL_REQUIRED",
          message: "GUI approval is required.",
          effect: "none",
        };
      let value: unknown;
      // アプリケーションと同様に送信されたアンカーを応答へ反映し、両クライアントが往復でアンカーを保持することを確認する。
      if (operation === "pr_comment") {
        const { anchor, version, body, replyTo } =
          localPrAgentInput.pr_comment.parse(input.value);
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
    const worktreeDescription = tools.find(
      ({ name }) => name === `${toolPrefix}get_worktree_policy`,
    )?.description;
    assert.match(
      worktreeDescription ?? "",
      /fixed repositoryId.*null if unregistered/u,
    );
    assert.equal(
      worktreeDescription,
      cliSchema.get_worktree_policy.description,
    );
    for (const operation of [
      "repository_list",
      "repository_register",
      "repository_move",
    ]) {
      const tool = tools.find(
        ({ name }) => name === `${toolPrefix}${operation}`,
      );
      assert.equal(tool?.description, cliSchema[operation].description);
      assert.equal(
        tool?.annotations?.readOnlyHint,
        operation === "repository_list",
      );
    }
    const ciRunTool = tools.find(
      ({ name }) => name === `${toolPrefix}pr_ci_run`,
    );
    assert.equal(ciRunTool?.description, cliSchema.pr_ci_run.description);
    assert.match(
      cliSchema.pr_ci_run.description,
      /\.withmate\/ci\.yml[^\n]*:\ncommands:\n  - npm test/u,
    );
    const ciLogTool = tools.find(
      ({ name }) => name === `${toolPrefix}pr_ci_log`,
    );
    assert.equal(ciLogTool?.annotations?.readOnlyHint, true);
    assert.equal(ciLogTool?.description, cliSchema.pr_ci_log.description);
    for (const operation of [
      "pr_get",
      "pr_create",
      "pr_submit",
      "pr_request_approval",
      "pr_set_review_contact",
      "pr_reopen",
      "pr_update_description",
      "pr_diff",
    ] as const) {
      const tool = tools.find(
        ({ name }) => name === `${toolPrefix}${operation}`,
      );
      assert.equal(tool?.description, cliSchema[operation].description);
    }
    for (const pattern of [/full diff/u, /merge base/u, /submitted head/u]) {
      assert.match(cliSchema.pr_create.description, pattern);
    }
    assert.doesNotMatch(
      cliSchema.pr_submit.description,
      /compare and review the new version separately/i,
    );
    for (const pattern of [
      /expectedVersion/u,
      /pr_diff.*mode:"full"/u,
      /merg.*new GUI approval/iu,
      /full diff/u,
      /merge base/u,
      /latest submitted head/u,
      /pr_comment/u,
      /omit.*keep.*existing description/iu,
    ]) {
      assert.match(cliSchema.pr_submit.description, pattern);
    }
    for (const pattern of [
      /expectedVersion/u,
      /without changing the submitted commits or approval/u,
      /full diff/u,
      /merge base/u,
      /latest submitted head/u,
      /pr_comment/u,
    ]) {
      assert.match(cliSchema.pr_update_description.description, pattern);
    }
    for (const pattern of [
      /mode:"full"/u,
      /primary/u,
      /mode:"previous"/u,
      /supplement/u,
    ]) {
      assert.match(cliSchema.pr_diff.description, pattern);
    }
    const helpResult = await promisify(execFile)(
      process.execPath,
      [bundledCli, "help"],
      { env, cwd: directory, windowsHide: true },
    );
    assert.match(
      helpResult.stdout,
      /Paste the full markdownLink .* into Markdown in WithMate so a user can click it to view the latest PR submission/u,
    );
    const mcpInstructions = client.getInstructions() ?? "";
    for (const guidance of [helpResult.stdout, mcpInstructions]) {
      for (const pattern of [
        /full diff/u,
        /merge base/u,
        /latest submitted head/u,
        /pr_comment/u,
        /pr_diff.*mode:"full"/u,
        /"previous".*supplement/u,
        /call pr_request_approval/u,
      ]) {
        assert.match(guidance, pattern);
      }
    }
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
      "pr_ci_set_permission",
      "pr_ci_permission_review",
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
      "pr_request_approval",
      "pr_set_review_contact",
      "pr_reopen",
      "pr_comment",
      "pr_merge",
      "pr_ci_status",
      "pr_ci_run",
      "pr_ci_cancel",
      "pr_ci_log",
      "pr_repository_conditions_list",
      "pr_repository_condition_update",
      "pr_conditions_list",
      "pr_condition_update",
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
        { prId, version: 1 },
        {
          ok: false,
          code: "LOCAL_PR_APPROVAL_REQUIRED",
          message: "GUI approval is required.",
          effect: "none",
        },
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
    const ambiguous = {
      ...comment,
      recipient: {
        kind: "session",
        target: {
          kind: "main",
          sessionId: "parent",
          incarnationId: "parent-v1",
        },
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

    const start = comment;
    const override = {
      ...start,
      repoPath: directory,
      workspacePath: directory,
      actor,
    };
    const invalid = await cli("pr-comment", override);
    const invalidTool = await client.callTool({
      name: `${toolPrefix}pr_comment`,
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
        await cli("pr-comment", start, {
          WITHMATE_AGENT_RUNTIME_BINDING_REFERENCE: "",
        })
      ).value.code,
      "SESSION_BINDING_REQUIRED",
    );
    assert.equal(
      (
        await cli("pr-comment", start, {
          WITHMATE_AGENT_RUNTIME_BINDING_REFERENCE: "forged",
        })
      ).value.code,
      "SESSION_BINDING_INVALID",
    );
    assert.equal(
      (
        await cli("pr-comment", start, {
          WITHMATE_AGENT_RUNTIME_TURN_CAPABILITY: "forged",
        })
      ).value.code,
      "SESSION_BINDING_INVALID",
    );
    for (const changed of [
      { incarnationId: "aux-replaced" },
      { mainIncarnationId: "main-replaced" },
    ]) {
      const original = saved;
      saved = { ...original, ...changed };
      const command = await cli("pr-comment", start);
      const tool = await client.callTool({
        name: `${toolPrefix}pr_comment`,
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
    const [{ head: headA, git: gitA }, { head: headB, git: gitB }] =
      await Promise.all([createRepository(repoA), createRepository(repoB)]);
    worker = createV6StorageWorkerBundle({
      dbPath: join(directory, APP_DATABASE_V6_FILENAME),
      userDataPath: directory,
    });
    await worker.initialize();
    const repositoryOperations = new RepositoryOperationQueue();
    const changes: LocalPrChangeEvent["kind"][] = [];
    const core = new LocalPrService({
      repositoryOperations,
      readSessionScope,
      ciDirectory: join(directory, "ci"),
      mergeWorktreeDirectory: join(directory, "merge-worktrees"),
      /** テストで初期化した SQLite のみを使う。 */
      getStore: () => worker?.stores.localPr ?? null,
      /** PR と同じ一時 DB で固定 ID を解決する。 */
      getRepositoryStore: () => worker?.stores.repository ?? null,
      /** テスト用 Worker を現行の保存先とする。 */
      getActiveOwner: () => worker ?? null,
      /** 作成が確定したときだけ新規イベントが出ることを確認する。 */
      onChanged: (_repositoryId, event) => {
        changes.push(event.kind);
      },
    });
    let loseMoveResponse = false;
    const relocationNotifications: string[] = [];
    let failStore: "settings" | "registry" | undefined;
    let readsBeforeFailure = 0;
    operatingPolicy = new SessionOperatingPolicyService({
      repositoryOperations,
      /** PRと同じ一時DBに保存された方針を返す。 */
      getStore: () => {
        if (failStore === "settings") throw new Error("Settings unavailable");
        return worker!.stores.settings;
      },
      /** 実際に保存できた後でも、応答がなければ未知として照会から回復する。 */
      getRepositoryStore: () => {
        if (failStore === "registry")
          throw new Error("Repository registry unavailable");
        const store = worker!.stores.repository;
        if (!loseMoveResponse && readsBeforeFailure === 0) return store;
        return new Proxy(store, {
          /** 読取だけの失敗、または元の Worker が書き込んだ後の応答喪失を再現する。 */
          get(target, property, receiver) {
            if (property === "readRepository" && readsBeforeFailure > 0)
              return async (id: string) => {
                if (--readsBeforeFailure === 0)
                  throw new StorageWorkerGenerationError(
                    "Repository read failed",
                  );
                return store.readRepository(id);
              };
            if (property !== "moveRepository" || !loseMoveResponse)
              return Reflect.get(target, property, receiver);
            return async (...args: Parameters<typeof store.moveRepository>) => {
              assert.equal(
                (await store.moveRepository(...args)).state,
                "moved",
              );
              loseMoveResponse = false;
              throw new StorageWorkerUnknownOutcomeError();
            };
          },
        });
      },
      /** PRと同じ実行枠を管理側から参照する。 */
      usesRepositoryForCi: (id) => core.usesRepositoryForCi(id),
      /** 失敗時にも、既に書き込まれた場合だけ表示の再取得を確認する。 */
      onRepositoryMoved: (id) => {
        relocationNotifications.push(id);
      },
      /** この検証では利用枠を取得しない。 */
      getQuota: () => null,
    });
    globalCore = core;
    globalApp = new LocalPrApplication({
      readParticipant: unused,
      /** 公開通信の操作を実ストレージと Git につなぐ。 */
      core: (
        repository,
        originActor,
        origin,
        operation,
        input,
        turnId,
        assertCurrent,
      ) =>
        core.execute(
          repository,
          originActor,
          origin,
          operation,
          input,
          turnId,
          assertCurrent,
        ),
      openDiscussionTarget: unused,
    });
    const original = saved;
    const unset = await cli("get-worktree-policy", { workspacePath: repoA });
    assert.equal(unset.exit, 0, JSON.stringify(unset.value));
    assert.deepEqual(unset.value, {
      ok: true,
      repositoryId: null,
      rootPath: null,
      rule: null,
    });
    assert.deepEqual(
      (
        await client.callTool({
          name: `${toolPrefix}get_worktree_policy`,
          arguments: { workspacePath: repoA },
        })
      ).structuredContent,
      unset.value,
    );
    assert.equal(
      await worker.stores.repository.findRepository(join(repoA, ".git")),
      null,
    );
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
      notifyOnCiCompletion: true,
    });
    assert.equal(firstPr.exit, 0, JSON.stringify(firstPr.value));
    const secondPr = (
      await client.callTool({
        name: `${toolPrefix}pr_create`,
        arguments: {
          ...create,
          repositoryPath: repoB,
          headCommit: headB,
          notifyOnCiCompletion: true,
        },
      })
    ).structuredContent as { ok: true; data: LocalPrData<"pr_create"> };
    assert.equal(secondPr.ok, true, JSON.stringify(secondPr));
    const idA: string = firstPr.value.data.id;
    const markdownLink = `[Global PR](withmate://open/local-pr/${idA})`;
    assert.equal(firstPr.value.data.markdownLink, markdownLink);
    assert.equal(
      secondPr.data.markdownLink,
      `[Global PR](withmate://open/local-pr/${secondPr.data.id})`,
    );
    const mcpRead = (
      await client.callTool({
        name: `${toolPrefix}pr_get`,
        arguments: { prId: idA },
      })
    ).structuredContent as { ok: true; data: LocalPrData<"pr_get"> };
    assert.equal(mcpRead.data.markdownLink, markdownLink);
    const history = { prId: idA, reviewMode: "history" };
    // CLI・MCP のスキーマを通らない直接要求でも、GUI 専用のフィールドは Agent に開かない。
    const directAgent = await service.route({
      method: "POST",
      path: SESSION_RUNTIME_OPERATION_PATHS.pr_get,
      body: history,
      transport: "cli",
      bindingReference: projection.bindingReference,
      turnCapability: turn.capability,
    });
    assert.partialDeepStrictEqual(directAgent, {
      status: 400,
      value: { ok: false, code: "SESSION_INVALID_REQUEST", effect: "none" },
    });
    const directApplication = await globalApp.execute(
      null,
      actor,
      "agent",
      "pr_get",
      history,
      () => {},
    );
    assert.ok(
      !directApplication.ok && directApplication.code === "PR_INVALID_REQUEST",
    );
    const directService = await core.execute(
      null,
      actor,
      "agent",
      "pr_get",
      history,
    );
    assert.deepEqual(directService, {
      ok: false,
      code: "INVALID_REQUEST",
      message: "The Local PR request is invalid.",
      effect: "none",
    });
    const guiHistory = await globalApp.execute(
      null,
      { kind: "user" },
      "gui",
      "pr_get",
      history,
      () => {},
    );
    assert.ok(guiHistory.ok);
    assert.equal(guiHistory.data.id, idA);
    const repositoryId: string = firstPr.value.data.repositoryId;
    assert.notEqual(repositoryId, secondPr.data.repositoryId);
    for (const prId of [idA, secondPr.data.id]) {
      const record = await worker.stores.localPr.readLocalPr(
        undefined,
        prId,
        false,
      );
      assert.equal(record?.notifyOnCiCompletion, true);
    }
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
    /** 配布 CLI と HTTP MCP が同じ診断とレビュー情報を返すことを確認する。 */
    const readPr = async (input: LocalPrInput<"pr_get">) => {
      const command = await cli("pr-get", input);
      assert.equal(command.exit, 0, JSON.stringify(command.value));
      const tool = await client.callTool({
        name: `${toolPrefix}pr_get`,
        arguments: input,
      });
      assert.deepEqual(tool.structuredContent, command.value);
      return localPrAgentData.pr_get.parse(command.value.data);
    };
    if (providerId === "codex") {
      const request = { prId: idA, includeMergeAvailability: true };
      const savedBefore = await worker.stores.localPr.readLocalPr(
        repositoryId,
        idA,
        false,
      );
      const changesBefore = changes.length;
      const refs = await gitA("show-ref");
      const indexPath = join(repoA, ".git", "index");
      const index = await readFile(indexPath);
      const file = join(repoA, "example.txt");
      const cleanContent = await readFile(file);

      const clean = await readPr(request);
      assert.deepEqual(clean.mergeAvailability, { state: "ready" });
      assert.equal(clean.review?.state, "reviewable");
      assert.ok(clean.review.approvalTarget);
      assert.equal(clean.review.approved, false);
      assert.equal(clean.approval, null);

      await writeFile(file, "uncommitted target edit\n");
      const dirty = await readPr(request);
      assert.deepEqual(dirty.mergeAvailability, { state: "dirty" });
      assert.deepEqual(dirty.review, clean.review);
      const { mergeAvailability: _checkout, ...ordinary } = dirty;
      assert.deepEqual(await readPr({ prId: idA }), ordinary);

      const marker = join(repoA, ".git", "CHERRY_PICK_HEAD");
      await writeFile(marker, `${headA}\n`);
      assert.deepEqual((await readPr(request)).mergeAvailability, {
        state: "operation-in-progress",
      });
      assert.equal(await readFile(marker, "utf8"), `${headA}\n`);
      await rm(marker);

      const attributes = join(repoA, ".git", "info", "attributes");
      await writeFile(attributes, "example.txt filter=fixture\n");
      await gitA(
        "config",
        "filter.fixture.clean",
        "echo filter-ran > filter-ran; cat",
      );
      assert.deepEqual((await readPr(request)).mergeAvailability, {
        state: "unavailable",
      });
      await assert.rejects(readFile(join(repoA, "filter-ran")), {
        code: "ENOENT",
      });
      assert.equal(await readFile(file, "utf8"), "uncommitted target edit\n");
      assert.equal(await gitA("show-ref"), refs);
      assert.equal(await gitA("symbolic-ref", "HEAD"), "refs/heads/main");
      assert.deepEqual(await readFile(indexPath), index);
      assert.deepEqual(
        await worker.stores.localPr.readLocalPr(repositoryId, idA, false),
        savedBefore,
      );
      assert.equal(changes.length, changesBefore);

      await gitA("config", "--unset", "filter.fixture.clean");
      await rm(attributes);
      await writeFile(file, cleanContent);
    }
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
    const request = { prId: idA, version: 1 };
    /** 認証済みの HTTP MCP から CLI と同じ入力を送る。 */
    const requestTool = (arguments_: typeof request) =>
      client.callTool({
        name: `${toolPrefix}pr_request_approval`,
        arguments: arguments_,
      });
    const cliDenied = await cli("pr-request-approval", request);
    assert.equal(cliDenied.exit, 1);
    assert.equal(cliDenied.value.code, "SESSION_BINDING_INVALID");
    assert.equal(cliDenied.value.effect, "none");
    assert.deepEqual(
      (await requestTool(request)).structuredContent,
      cliDenied.value,
    );
    const deniedReopen = await cli("pr-reopen", request);
    assert.equal(deniedReopen.exit, 1);
    assert.equal(deniedReopen.value.code, "SESSION_BINDING_INVALID");
    assert.deepEqual(
      (
        await client.callTool({
          name: `${toolPrefix}pr_reopen`,
          arguments: request,
        })
      ).structuredContent,
      deniedReopen.value,
    );
    saved = original;
    const contactRequest = { prId: idA, contact: actor };
    /** 配布 CLI と同じ窓口操作を、認証済みの HTTP MCP から実行する。 */
    const setContactViaMcp = (
      arguments_: LocalPrInput<"pr_set_review_contact">,
    ) =>
      client.callTool({
        name: `${toolPrefix}pr_set_review_contact`,
        arguments: arguments_,
      });
    const staleContact = {
      ...contactRequest,
      contact: { ...actor, incarnationId: "replaced" },
    };
    const staleContactResult = await cli("pr-set-review-contact", staleContact);
    assert.equal(staleContactResult.exit, 1);
    assert.equal(staleContactResult.value.code, "SESSION_NOT_FOUND");
    assert.deepEqual(
      (await setContactViaMcp(staleContact)).structuredContent,
      staleContactResult.value,
    );
    const setContact = await cli("pr-set-review-contact", contactRequest);
    assert.equal(setContact.exit, 0);
    assert.deepEqual(
      (await setContactViaMcp(contactRequest)).structuredContent,
      setContact.value,
    );
    assert.deepEqual(
      (await cli("pr-get", { prId: idA })).value.data.reviewContact,
      actor,
    );
    const clearContact = { prId: idA, contact: null };
    assert.deepEqual((await setContactViaMcp(clearContact)).structuredContent, {
      ok: true,
      data: clearContact,
    });
    assert.equal(
      (await cli("pr-get", { prId: idA })).value.data.reviewContact,
      undefined,
    );
    const expectedRequest = { ok: true, data: request };
    assert.equal(firstPr.value.data.approvalRequest, "preparing");
    const staleRequest = { ...request, expectedTargetCommit: headA };
    const staleRequestResult = await cli("pr-request-approval", staleRequest);
    assert.equal(staleRequestResult.exit, 1);
    assert.equal(staleRequestResult.value.code, "TARGET_CHANGED");
    assert.deepEqual(
      (await requestTool(staleRequest)).structuredContent,
      staleRequestResult.value,
    );
    assert.deepEqual(
      (await cli("pr-request-approval", request)).value,
      expectedRequest,
    );
    assert.deepEqual(
      (await requestTool(request)).structuredContent,
      expectedRequest,
    );
    assert.equal(
      (await cli("pr-get", { prId: idA })).value.data.approvalRequest,
      "awaiting-approval",
    );
    assert.equal(
      (await cli("pr-list", { repositoryId })).value.data.entries[0]
        .approvalRequest,
      "awaiting-approval",
    );
    /** 条件を公開経路で読み、同じ入力の配布 CLI と MCP を比較する。 */
    const readConditions = async <
      K extends "pr_conditions_list" | "pr_repository_conditions_list",
    >(
      operation: K,
      input: LocalPrInput<K>,
    ) => {
      const command = await cli(operation.replaceAll("_", "-"), input);
      assert.equal(command.exit, 0, JSON.stringify(command.value));
      assert.deepEqual(
        (
          await client.callTool({
            name: `${toolPrefix}${operation}`,
            arguments: input,
          })
        ).structuredContent,
        command.value,
      );
      return localPrAgentData[operation].parse(
        command.value.data,
      ) as LocalPrData<K>;
    };
    const conditionText = "Check render boundaries";
    const repositoryAdded = await cli("pr-repository-condition-update", {
      repositoryId,
      change: {
        action: "put",
        text: conditionText,
        tags: ["Renderer", "Accessibility", "renderer"],
      },
    });
    assert.equal(
      repositoryAdded.exit,
      0,
      JSON.stringify(repositoryAdded.value),
    );
    const [common] = (
      await readConditions("pr_repository_conditions_list", {
        repositoryId,
        query: "rEnDer",
        tags: ["ACCESSIBILITY", "renderer"],
      })
    ).entries;
    assert.equal(common.text, conditionText);
    assert.deepEqual(common.tags, ["Renderer", "Accessibility"]);
    assert.deepEqual(
      (
        await readConditions("pr_repository_conditions_list", {
          repositoryId,
          tags: ["Renderer", "Not present"],
        })
      ).entries,
      [],
    );
    assert.deepEqual(
      (await readConditions("pr_conditions_list", { prId: idA, version: 1 }))
        .entries,
      [],
    );
    assert.deepEqual(
      (
        await readConditions("pr_repository_conditions_list", {
          repositoryId: secondPr.data.repositoryId,
        })
      ).entries,
      [],
    );
    const guiPr = await globalApp.execute(
      null,
      { kind: "user" },
      "gui",
      "pr_create",
      {
        ...create,
        title: "Created without a Session",
        repositoryPath: firstPr.value.data.repositoryPath,
        headCommit: headA,
      },
      () => {},
    );
    assert.ok(guiPr.ok, JSON.stringify(guiPr));
    assert.deepEqual(guiPr.data.createdBy, { kind: "user" });
    const guiVersion = { prId: guiPr.data.id, version: 1 };
    assert.deepEqual(
      (await readConditions("pr_conditions_list", guiVersion)).entries,
      [
        {
          ...common,
          origin: { kind: "repository", repositoryConditionId: common.id },
          judgment: null,
        },
      ],
    );
    const repositoryEdited = await client.callTool({
      name: `${toolPrefix}pr_repository_condition_update`,
      arguments: {
        repositoryId,
        change: {
          action: "put",
          id: common.id,
          expectedText: common.text,
          text: "Check the updated boundaries",
        },
      },
    });
    assert.equal(
      repositoryEdited.isError,
      undefined,
      JSON.stringify(repositoryEdited.structuredContent),
    );
    assert.equal(
      (await readConditions("pr_conditions_list", guiVersion)).entries[0].text,
      conditionText,
    );
    const includeCommon = {
      prId: idA,
      version: 1,
      change: {
        action: "include",
        repositoryConditionId: common.id,
        expectedText: common.text,
      },
    };
    const staleInclusion = await cli("pr-condition-update", includeCommon);
    assert.equal(staleInclusion.value.code, "CONDITION_CHANGED");
    assert.equal(staleInclusion.value.effect, "none");
    /** 公開経路の違いで、取り込みの拒否や重複の扱いが変わらないことを確かめる。 */
    const includeViaMcp = async (input: typeof includeCommon) =>
      (
        await client.callTool({
          name: `${toolPrefix}pr_condition_update`,
          arguments: input,
        })
      ).structuredContent;
    assert.deepEqual(await includeViaMcp(includeCommon), staleInclusion.value);
    assert.deepEqual(
      (await readConditions("pr_conditions_list", { prId: idA, version: 1 }))
        .entries,
      [],
    );
    includeCommon.change.expectedText = "Check the updated boundaries";
    const included = await cli("pr-condition-update", includeCommon);
    assert.equal(included.exit, 0, JSON.stringify(included.value));
    assert.equal(
      included.value.data.entries[0].text,
      "Check the updated boundaries",
    );
    const duplicateInclusion = await includeViaMcp(includeCommon);
    assert.ok(
      typeof duplicateInclusion === "object" &&
        duplicateInclusion !== null &&
        "code" in duplicateInclusion,
    );
    assert.equal(duplicateInclusion.code, "CONDITION_ALREADY_INCLUDED");
    assert.equal(
      (
        await cli("pr-repository-condition-update", {
          repositoryId,
          change: {
            action: "remove",
            id: common.id,
            expectedText: "Check the updated boundaries",
          },
        })
      ).exit,
      0,
    );
    assert.equal(
      (await readConditions("pr_conditions_list", guiVersion)).entries[0].text,
      conditionText,
    );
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
    const pair = {
      prId: guiPr.data.id,
      version: 1,
      headCommit: headA,
      targetCommit: guiRead.data.versions[0].targetCommit,
    };
    const mergeRequest = { prId: pair.prId, version: pair.version };
    saved = { ...original, workspacePath: directory };
    const linked = join(directory, "repo-a-linked");
    await gitA("worktree", "add", "--detach", linked);
    const registeredPolicy = await cli("get-worktree-policy", {
      workspacePath: repoA,
    });
    assert.equal(
      registeredPolicy.exit,
      0,
      JSON.stringify(registeredPolicy.value),
    );
    assert.equal(registeredPolicy.value.repositoryId, repositoryId);
    assert.deepEqual(
      (
        await client.callTool({
          name: `${toolPrefix}get_worktree_policy`,
          arguments: { workspacePath: linked },
        })
      ).structuredContent,
      registeredPolicy.value,
    );
    const ciStatus = await cli("pr-ci-status", mergeRequest);
    assert.equal(ciStatus.exit, 0, JSON.stringify(ciStatus.value));
    assert.equal(ciStatus.value.data.allowed, false);
    assert.equal(ciStatus.value.data.headCommit, headA);
    assert.deepEqual(
      (
        await client.callTool({
          name: `${toolPrefix}pr_ci_status`,
          arguments: mergeRequest,
        })
      ).structuredContent,
      ciStatus.value,
    );
    const ciDenied = await cli("pr-ci-run", mergeRequest);
    assert.equal(ciDenied.value.code, "CI_DEFINITION_UNCONFIGURED");
    assert.equal(ciDenied.value.effect, "none");
    assert.deepEqual(
      (
        await client.callTool({
          name: `${toolPrefix}pr_ci_run`,
          arguments: mergeRequest,
        })
      ).structuredContent,
      ciDenied.value,
    );
    /** PR 作成と同じ実ランタイムへ、MCP からマージを要求する。 */
    const callMergeTool = (arguments_: Record<string, unknown>) =>
      client.callTool({
        name: `${toolPrefix}pr_merge`,
        arguments: arguments_,
      });
    /** 拒否理由と副作用なしの応答が、両入口で一致することを確認する。 */
    const assertMergeRejected = async (
      request: Record<string, unknown>,
      code: string,
      exit = 1,
    ) => {
      const command = await cli("pr-merge", request);
      const tool = await callMergeTool(request);
      assert.equal(command.exit, exit, JSON.stringify(command.value));
      assert.equal(command.value.code, code);
      assert.equal(command.value.effect, "none");
      assert.equal(tool.isError, true);
      assert.deepEqual(tool.structuredContent, command.value);
    };
    await assertMergeRejected(pair, "SESSION_INVALID_REQUEST", 2);
    await assertMergeRejected(mergeRequest, "APPROVAL_REQUIRED");
    const forbidden = await globalApp.execute(
      null,
      actor,
      "agent",
      "approve",
      pair,
      () => {},
    );
    assert.ok(!forbidden.ok && forbidden.code === "PR_FORBIDDEN");
    const approved = await globalApp.execute(
      null,
      { kind: "user" },
      "gui",
      "approve",
      pair,
      () => {},
    );
    assert.ok(approved.ok, JSON.stringify(approved));
    assert.equal(approved.data.repositoryId, repositoryId);
    assert.equal(approved.data.approval?.headCommit, headA);
    assert.deepEqual(
      changes.filter((kind) => kind !== "reviewed"),
      [
        "created",
        "created",
        "updated",
        "updated",
        "approval-requested",
        "created",
        "updated",
        "updated",
      ],
    );
    assert.equal(changes.at(-1), "reviewed");
    await assertMergeRejected(
      { ...mergeRequest, version: 2 },
      "VERSION_CHANGED",
    );
    const revoked = await globalApp.execute(
      null,
      { kind: "user" },
      "gui",
      "revoke",
      pair,
      () => {},
    );
    assert.ok(revoked.ok && revoked.data.approval === null);
    await assertMergeRejected(mergeRequest, "APPROVAL_REQUIRED");
    assert.equal(await gitA("rev-parse", "HEAD"), pair.targetCommit);
    assert.ok(
      (
        await globalApp.execute(
          null,
          { kind: "user" },
          "gui",
          "approve",
          pair,
          () => {},
        )
      ).ok,
    );
    const reportedFailure = await cli("pr-condition-update", {
      ...guiVersion,
      change: {
        action: "judge",
        id: common.id,
        expectedText: common.text,
        judgment: { status: "NG", evidence: "An independent check failed." },
      },
    });
    assert.equal(
      reportedFailure.exit,
      0,
      JSON.stringify(reportedFailure.value),
    );
    const merged =
      providerId === "codex"
        ? (await cli("pr-merge", mergeRequest)).value
        : (await callMergeTool(mergeRequest)).structuredContent;
    assert.equal(merged.ok, true, JSON.stringify(merged));
    assert.equal(merged.data.state, "merged");
    assert.equal(await gitA("rev-parse", "HEAD"), merged.data.mergedCommit);
    assert.equal(await gitA("show", "HEAD:example.txt"), "after");

    if (providerId === "codex") {
      await gitA("branch", "release");
      const releaseHead = await gitA("rev-parse", "refs/heads/release");
      await gitA("switch", "-qc", "stack-parent");
      await gitA("commit", "--allow-empty", "-qm", "Stack parent");
      const stackHead = await gitA("rev-parse", "HEAD");
      await gitA("switch", "-qc", "stack-child");
      await writeFile(join(repoA, "stack.txt"), "Stacked change\n");
      await gitA("add", "stack.txt");
      await gitA("commit", "-qm", "Stack child");
      const childHead = await gitA("rev-parse", "HEAD");
      await gitA("switch", "-q", "main");
      const stack = await cli("pr-create", {
        repositoryPath: repoA,
        title: "Stack parent",
        sourceBranch: "refs/heads/stack-parent",
        targetBranch: "refs/heads/main",
        headCommit: stackHead,
      });
      assert.equal(stack.exit, 0, JSON.stringify(stack.value));
      const children = [];
      for (const title of ["Stack child via CLI", "Stack child via MCP"]) {
        const result = await cli("pr-create", {
          repositoryPath: repoA,
          title,
          description: "Keep evidence",
          sourceBranch: "refs/heads/stack-child",
          targetBranch: "refs/heads/stack-parent",
          headCommit: childHead,
        });
        assert.equal(result.exit, 0, JSON.stringify(result.value));
        assert.equal(result.value.data.review.state, "parent-pending");
        children.push({
          prId: result.value.data.id,
          expectedVersion: 1,
          headCommit: childHead,
          targetBranch: "refs/heads/main",
        });
      }
      const [cliChild, mcpChild] = children;
      const parentPending = await readPr({
        prId: cliChild.prId,
        includeMergeAvailability: true,
      });
      assert.deepEqual(parentPending.mergeAvailability, { state: "ready" });
      assert.equal(parentPending.review?.state, "parent-pending");
      assert.equal(parentPending.review.approvalTarget, null);
      assert.equal(parentPending.review.approved, false);
      for (const { prId } of children)
        assert.equal(
          (await cli("pr-request-approval", { prId, version: 1 })).exit,
          0,
        );

      // 親マージ前でも任意の実在ローカルブランチへ CLI / MCP 両入口から retarget でき、拒否条件も一致する。
      assert.equal(
        (
          await cli("pr-submit", {
            ...cliChild,
            targetBranch: "refs/heads/missing-target",
          })
        ).value.code,
        "BRANCH_NOT_FOUND",
      );
      const mcpMissing = await client.callTool({
        name: `${toolPrefix}pr_submit`,
        arguments: {
          ...mcpChild,
          targetBranch: "refs/heads/missing-target",
        },
      });
      assert.equal(
        (mcpMissing.structuredContent as { code?: string } | undefined)?.code,
        "BRANCH_NOT_FOUND",
      );
      assert.equal(
        (
          await cli("pr-submit", {
            ...cliChild,
            targetBranch: "refs/heads/release",
            expectedTargetCommit: "0".repeat(40),
          })
        ).value.code,
        "TARGET_CHANGED",
      );
      const cliEarlyRetarget = await cli("pr-submit", {
        ...cliChild,
        targetBranch: "refs/heads/release",
        expectedTargetCommit: releaseHead,
      });
      assert.equal(
        cliEarlyRetarget.exit,
        0,
        JSON.stringify(cliEarlyRetarget.value),
      );
      assert.equal(
        cliEarlyRetarget.value.data.targetBranch,
        "refs/heads/release",
      );
      assert.equal(cliEarlyRetarget.value.data.latestVersion, 2);
      assert.equal(cliEarlyRetarget.value.data.approvalRequest, "preparing");
      assert.equal(cliEarlyRetarget.value.data.review.state, "reviewable");
      assert.equal(cliEarlyRetarget.value.data.review.parent, undefined);
      assert.equal(
        cliEarlyRetarget.value.data.versions[1].headCommit,
        childHead,
      );
      const mcpEarlyRetarget = await client.callTool({
        name: `${toolPrefix}pr_submit`,
        arguments: {
          ...mcpChild,
          targetBranch: "refs/heads/release",
          expectedTargetCommit: releaseHead,
        },
      });
      assert.equal(
        (mcpEarlyRetarget.structuredContent as { ok?: boolean } | undefined)
          ?.ok,
        true,
        JSON.stringify(mcpEarlyRetarget.structuredContent),
      );
      const old = { prId: cliChild.prId, version: 1 };
      const stale = await cli("pr-request-approval", old);
      assert.equal(stale.exit, 1);
      assert.equal(stale.value.code, "VERSION_CHANGED");
      assert.equal(stale.value.effect, "none");
      assert.deepEqual((await requestTool(old)).structuredContent, stale.value);

      // 親マージ後の従来経路（parent-merged 状態）も CLI / MCP 両入口で retarget できることを確認する。
      const mergedChildren = [];
      for (const title of [
        "Parent-merged child via CLI",
        "Parent-merged child via MCP",
      ]) {
        const created = await cli("pr-create", {
          repositoryPath: repoA,
          title,
          description: "Keep evidence",
          sourceBranch: "refs/heads/stack-child",
          targetBranch: "refs/heads/stack-parent",
          headCommit: childHead,
        });
        assert.equal(created.exit, 0, JSON.stringify(created.value));
        assert.equal(created.value.data.review.state, "parent-pending");
        mergedChildren.push({
          prId: created.value.data.id,
          expectedVersion: 1,
          headCommit: childHead,
          targetBranch: "refs/heads/main",
        });
      }
      assert.ok(
        (
          await globalApp.execute(
            null,
            { kind: "user" },
            "gui",
            "approve",
            stack.value.data.review.approvalTarget,
            () => {},
          )
        ).ok,
      );
      const stackMerge = await cli("pr-merge", {
        prId: stack.value.data.id,
        version: 1,
      });
      assert.equal(stackMerge.exit, 0, JSON.stringify(stackMerge.value));
      for (const target of mergedChildren) {
        assert.equal(
          (await cli("pr-request-approval", { prId: target.prId, version: 1 }))
            .exit,
          0,
        );
        const before = (await cli("pr-get", { prId: target.prId })).value.data;
        assert.equal(before.review.state, "parent-merged");
        assert.equal(before.review.parent.targetBranch, "refs/heads/main");
      }
      const [cliMergedChild, mcpMergedChild] = mergedChildren;
      const cliRetarget = await cli("pr-submit", cliMergedChild);
      assert.equal(cliRetarget.exit, 0, JSON.stringify(cliRetarget.value));
      const mcpRetarget = await client.callTool({
        name: `${toolPrefix}pr_submit`,
        arguments: mcpMergedChild,
      });
      assert.equal(
        (mcpRetarget.structuredContent as { ok?: boolean } | undefined)?.ok,
        true,
        JSON.stringify(mcpRetarget.structuredContent),
      );
      for (const target of mergedChildren) {
        const retargeted = (await cli("pr-get", { prId: target.prId })).value
          .data;
        assert.equal(retargeted.id, target.prId);
        assert.equal(retargeted.targetBranch, target.targetBranch);
        assert.equal(retargeted.latestVersion, 2);
        assert.equal(retargeted.approvalRequest, "preparing");
        assert.equal(
          retargeted.versions[0].targetBranch,
          "refs/heads/stack-parent",
        );
        assert.equal(retargeted.description, "Keep evidence");
        assert.equal(retargeted.review.approved, false);
      }
      // 親マージ前に release へ付け替えた PR も、GUI 承認後に新宛先 release へ統合できることを確認する。
      assert.equal(
        (await cli("pr-merge", { prId: cliChild.prId, version: 2 })).value.code,
        "APPROVAL_REQUIRED",
      );
      assert.ok(
        (
          await globalApp.execute(
            null,
            { kind: "user" },
            "gui",
            "approve",
            cliEarlyRetarget.value.data.review.approvalTarget,
            () => {},
          )
        ).ok,
      );
      const mergedToRelease = await cli("pr-merge", {
        prId: cliChild.prId,
        version: 2,
        expectedTargetCommit: releaseHead,
      });
      assert.equal(
        mergedToRelease.exit,
        0,
        JSON.stringify(mergedToRelease.value),
      );
      assert.equal(
        await gitA("rev-parse", "refs/heads/release"),
        mergedToRelease.value.data.mergedCommit,
      );
      assert.equal(
        await gitA("show", "refs/heads/release:stack.txt"),
        "Stacked change",
      );
    }

    /** HTTP MCP は共有クライアント経由で同じ隔離ストアだけを操作する。 */
    const repositoryTool = async (
      operation: string,
      argumentsValue: Record<string, unknown>,
    ) =>
      (
        await client.callTool({
          name: `${toolPrefix}${operation}`,
          arguments: argumentsValue,
        })
      ).structuredContent as Record<string, unknown> | undefined;
    const otherClone = join(directory, "repo-a-clone");
    await gitA("clone", "--no-hardlinks", repoA, otherClone);
    const rule = {
      categoryPath: "",
      repositoryName: "fixture",
      layout: "{repository}/{branch}",
    };
    const before = await worker.stores.repository.readRepository(repositoryId);
    const initialPolicy = await worker.stores.settings.getWorktreePolicy();
    const registerRequest = { workspacePath: otherClone };
    const moveRequest = { repositoryId, workspacePath: otherClone };
    const policyRequest = { repositoryId, rule };
    for (const [operation, request, unavailable, reading] of [
      ["repository_register", registerRequest, "registry", 0],
      ["repository_move", moveRequest, "registry", 0],
      ["repository_move", moveRequest, undefined, 1],
      ["repository_move", moveRequest, undefined, 2],
      ["set_worktree_repository", policyRequest, "registry", 0],
      ["set_worktree_repository", policyRequest, "settings", 0],
      ["set_worktree_repository", policyRequest, undefined, 1],
    ] as const) {
      failStore = unavailable;
      readsBeforeFailure = reading;
      const command = await cli(operation.replaceAll("_", "-"), request);
      assert.equal(command.exit, 1);
      assert.equal(command.value.code, "SESSION_REPOSITORY_STORAGE_FAILED");
      assert.equal(command.value.effect, "none");
      readsBeforeFailure = reading;
      assert.deepEqual(await repositoryTool(operation, request), command.value);
      assert.equal(readsBeforeFailure, 0);
      assert.equal(
        await worker.stores.repository.findRepository(join(otherClone, ".git")),
        null,
      );
      assert.deepEqual(
        await worker.stores.repository.readRepository(repositoryId),
        before,
      );
      assert.deepEqual(
        await worker.stores.settings.getWorktreePolicy(),
        initialPolicy,
      );
      assert.deepEqual(relocationNotifications, []);
    }
    failStore = undefined;
    const deniedRegistration = await cli(
      "repository-register",
      { workspacePath: otherClone },
      {
        WITHMATE_AGENT_RUNTIME_TURN_CAPABILITY: "forged",
      },
    );
    assert.equal(deniedRegistration.value.code, "SESSION_BINDING_INVALID");
    assert.equal(deniedRegistration.value.effect, "none");
    // 登録・移動には方針の設定ストアが不要。
    failStore = "settings";
    const cloneRegistered = await repositoryTool("repository_register", {
      workspacePath: otherClone,
    });
    assert.equal(cloneRegistered?.ok, true);
    assert.notEqual(cloneRegistered?.repositoryId, repositoryId);
    assert.deepEqual(
      (await cli("repository-register", { workspacePath: otherClone })).value,
      cloneRegistered,
    );
    assert.deepEqual(
      (await cli("repository-register", { workspacePath: linked })).value,
      {
        ok: true,
        repositoryId,
        repositoryPath: firstPr.value.data.repositoryPath,
      },
    );
    failStore = undefined;
    const page = (await cli("repository-list", { limit: 1 })).value;
    assert.equal(page.nextOffset, 1);
    assert.deepEqual(
      await repositoryTool("repository_list", { limit: 1 }),
      page,
    );
    assert.notEqual(
      (await cli("repository-list", { offset: page.nextOffset, limit: 1 }))
        .value.items[0].repositoryId,
      page.items[0].repositoryId,
    );
    failStore = "settings";
    const conflictInput = { repositoryId, workspacePath: otherClone };
    const conflictMove = (await cli("repository-move", conflictInput)).value;
    assert.equal(conflictMove.code, "SESSION_REPOSITORY_LOCATION_IN_USE");
    assert.equal(conflictMove.effect, "none");
    assert.deepEqual(
      await repositoryTool("repository_move", conflictInput),
      conflictMove,
    );
    assert.deepEqual(relocationNotifications, []);
    failStore = undefined;
    const rootPath = join(directory, "planned-worktrees");
    assert.equal((await cli("set-worktree-root", { rootPath })).value.ok, true);
    assert.deepEqual(
      await repositoryTool("set_worktree_repository", { repositoryId, rule }),
      {
        ok: true,
        repositoryId,
        rootPath,
        rule,
      },
    );
    const invalidSelector = { repositoryId, workspacePath: repoA };
    const invalidPolicy = (await cli("get-worktree-policy", invalidSelector))
      .value;
    assert.equal(invalidPolicy.code, "SESSION_INVALID_REQUEST");
    assert.deepEqual(
      await repositoryTool("get_worktree_policy", invalidSelector),
      invalidPolicy,
    );

    const relocatedA = join(directory, "repo-a-relocated");
    await rename(repoA, relocatedA);
    const stored = {
      ok: true,
      items: [
        { repositoryId, repositoryPath: firstPr.value.data.repositoryPath },
      ],
      nextOffset: null,
    };
    assert.deepEqual(
      (
        await cli("repository-list", { query: repoA.replaceAll("\\", "/") })
      ).value.items.find(
        (entry: { repositoryId: string }) =>
          entry.repositoryId === repositoryId,
      ),
      stored.items[0],
    );
    assert.deepEqual(
      await repositoryTool("repository_list", { query: repositoryId }),
      stored,
    );
    assert.deepEqual(
      (await cli("get-worktree-policy", { repositoryId })).value,
      { ok: true, repositoryId, rootPath, rule },
    );
    const moved = await repositoryTool("repository_move", {
      repositoryId,
      workspacePath: relocatedA,
    });
    assert.deepEqual(moved, {
      ok: true,
      repositoryId,
      repositoryPath: join(relocatedA, ".git"),
    });
    const readMoved = (await cli("pr-get", { prId: pair.prId })).value.data;
    assert.equal(readMoved.repositoryPath, moved?.repositoryPath);
    assert.deepEqual(readMoved.approval, merged.data.approval);
    assert.deepEqual(readMoved.versions, merged.data.versions);
    assert.deepEqual(
      await repositoryTool("resolve_worktree", {
        workspacePath: relocatedA,
        branch: "upgrade",
      }),
      {
        ok: true,
        repositoryId,
        branch: "upgrade",
        status: "planned",
        source: "policy",
        destinationPath: join(rootPath, "fixture", "upgrade"),
        missing: [],
      },
    );
    const nextA = join(directory, "repo-a-relocated-again");
    await rename(relocatedA, nextA);
    loseMoveResponse = true;
    const uncertain = await cli("repository-move", {
      repositoryId,
      workspacePath: nextA,
    });
    assert.equal(uncertain.value.code, "SESSION_REPOSITORY_EFFECT_UNKNOWN");
    assert.equal(uncertain.value.effect, "unknown");
    assert.deepEqual(relocationNotifications, [repositoryId, repositoryId]);
    assert.deepEqual(
      await repositoryTool("repository_list", { query: repositoryId }),
      {
        ok: true,
        items: [{ repositoryId, repositoryPath: join(nextA, ".git") }],
        nextOffset: null,
      },
    );
    assert.deepEqual(
      (await cli("set-worktree-repository", { repositoryId, rule: null }))
        .value,
      {
        ok: true,
        repositoryId,
        rootPath,
        rule: null,
      },
    );

    const prIdB = secondPr.data.id;
    const conditionVersion = { prId: prIdB, version: 1 };
    const conditionAdded = await client.callTool({
      name: `${toolPrefix}pr_condition_update`,
      arguments: {
        ...conditionVersion,
        change: {
          action: "put",
          text: "Check saved review evidence",
          tags: ["Persistence", "Review"],
        },
      },
    });
    assert.equal(
      conditionAdded.isError,
      undefined,
      JSON.stringify(conditionAdded.structuredContent),
    );
    const [condition] = (
      await readConditions("pr_conditions_list", {
        ...conditionVersion,
        query: "persist",
        tags: ["review"],
      })
    ).entries;
    assert.deepEqual(condition.origin, { kind: "pr" });
    assert.equal(condition.judgment, null);
    const currentText = "Check how v1 review evidence is retained";
    const changedCondition = await client.callTool({
      name: `${toolPrefix}pr_condition_update`,
      arguments: {
        ...conditionVersion,
        change: {
          action: "put",
          id: condition.id,
          expectedText: condition.text,
          text: currentText,
          tags: condition.tags,
        },
      },
    });
    assert.equal(
      changedCondition.isError,
      undefined,
      JSON.stringify(changedCondition.structuredContent),
    );
    const judgment = {
      status: "OutOfScope",
      reason: "Persistence was excluded in v1.",
    };
    const judgeCondition = {
      ...conditionVersion,
      change: {
        action: "judge",
        id: condition.id,
        expectedText: currentText,
        judgment,
      },
    };
    for (const change of [
      { ...judgeCondition.change, expectedText: condition.text },
      {
        action: "put",
        id: condition.id,
        expectedText: condition.text,
        text: "Another stale rewrite",
      },
      { action: "remove", id: condition.id, expectedText: condition.text },
    ]) {
      const body = { ...conditionVersion, change };
      const command = await cli("pr-condition-update", body);
      assert.equal(command.value.code, "CONDITION_CHANGED");
      assert.equal(command.value.effect, "none");
      assert.deepEqual(
        (
          await client.callTool({
            name: `${toolPrefix}pr_condition_update`,
            arguments: body,
          })
        ).structuredContent,
        command.value,
      );
    }
    for (const invalid of [
      { status: "OutOfScope", evidence: "The reason is missing" },
      { status: "OK", evidence: "Checked", reason: "Only for OutOfScope" },
    ]) {
      const body = {
        ...judgeCondition,
        change: { ...judgeCondition.change, judgment: invalid },
      };
      assert.equal((await cli("pr-condition-update", body)).exit, 2);
      assert.equal(
        (
          await client.callTool({
            name: `${toolPrefix}pr_condition_update`,
            arguments: body,
          })
        ).isError,
        true,
      );
    }
    assert.deepEqual(
      (await readConditions("pr_conditions_list", conditionVersion)).entries,
      [{ ...condition, text: currentText }],
    );
    const judgedCondition = await cli("pr-condition-update", judgeCondition);
    assert.equal(
      judgedCondition.exit,
      0,
      JSON.stringify(judgedCondition.value),
    );
    const [judged] = (
      await readConditions("pr_conditions_list", conditionVersion)
    ).entries;
    assert.deepEqual(judged.judgment?.actor, actor);
    assert.equal(judged.judgment?.status, "OutOfScope");
    assert.equal(judged.judgment.reason, judgment.reason);
    const tagged = await cli("pr-condition-update", {
      ...conditionVersion,
      change: {
        action: "put",
        id: judged.id,
        expectedText: judged.text,
        text: judged.text,
        tags: [...judged.tags, "Release"],
      },
    });
    assert.equal(tagged.exit, 0, JSON.stringify(tagged.value));
    const taggedCondition = { ...judged, tags: [...judged.tags, "Release"] };
    assert.deepEqual(tagged.value.data.entries[0], taggedCondition);
    await gitB("switch", "-q", "topic");
    await mkdir(join(repoB, ".withmate"));
    await writeFile(
      join(repoB, ".withmate", "ci.yml"),
      `commands:\n  - node -e "setTimeout(() => console.log('bound CI finished'), 3000)"\n`,
    );
    await gitB("add", "--", ".withmate/ci.yml");
    await writeFile(join(repoB, "example.txt"), "updated\n");
    await gitB("commit", "-qam", "Update review");
    const v2Head = await gitB("rev-parse", "HEAD");
    await gitB("switch", "-q", "main");
    const submit = await cli("pr-submit", {
      prId: prIdB,
      expectedVersion: 1,
      headCommit: v2Head,
      description: "## Evidence\n\n![after.png](C:/fixture/after.png)",
    });
    assert.equal(submit.exit, 0, JSON.stringify(submit.value));
    assert.equal(submit.value.data.latestVersion, 2);
    assert.deepEqual(
      await readConditions("pr_conditions_list", conditionVersion),
      { ...conditionVersion, editable: false, entries: [taggedCondition] },
    );
    assert.deepEqual(
      (await readConditions("pr_conditions_list", { prId: prIdB, version: 2 }))
        .entries,
      [{ ...taggedCondition, judgment: null }],
    );
    const staleCondition = await cli("pr-condition-update", {
      ...conditionVersion,
      change: { action: "remove", id: judged.id, expectedText: judged.text },
    });
    assert.equal(staleCondition.value.code, "VERSION_CHANGED");
    assert.equal(staleCondition.value.effect, "none");
    // 実行や許可を増やさず、通常ページ外の未確定履歴と別リポジトリの同じ ID を用意する。
    const oldRun = {
      id: randomUUID(),
      headCommit: headB,
      state: "running",
      startedAt: "2026-01-01T00:00:00.000Z",
      endedAt: null,
      source: "commands: []",
      shell: process.platform === "win32" ? "cmd" : "sh",
      timeoutSeconds: 60,
      exitCode: null,
      error: null,
    } satisfies LocalPrData<"pr_ci_run">;
    const ciStore = worker.stores.localPr;
    const repoBId = secondPr.data.repositoryId;
    await ciStore.saveCiRun(repoBId, prIdB, 1, oldRun);
    await ciStore.saveCiRun(repositoryId, guiPr.data.id, 1, {
      ...oldRun,
      headCommit: headA,
    });
    for (let i = 1; i <= 20; i++) {
      const at = new Date(Date.UTC(2026, 0, 1, 0, 0, i)).toISOString();
      await ciStore.saveCiRun(repoBId, prIdB, 1, {
        ...oldRun,
        id: randomUUID(),
        state: "succeeded",
        startedAt: at,
        endedAt: at,
        exitCode: 0,
      });
    }
    const ciChangesBefore = changes.length;
    /** 一方の公開入口だけが照会結果を欠落させても検出する。 */
    const readStatus = async (request: LocalPrInput<"pr_ci_status">) => {
      const command = await cli("pr-ci-status", request);
      assert.equal(command.exit, 0, JSON.stringify(command.value));
      const tool = await client.callTool({
        name: `${toolPrefix}pr_ci_status`,
        arguments: request,
      });
      assert.deepEqual(tool.structuredContent, command.value);
      return localPrAgentData.pr_ci_status.parse(command.value.data);
    };
    const oldVersion = { prId: prIdB, version: 1 };
    const ciPage = await readStatus(oldVersion);
    assert.equal(ciPage.allowed, false);
    assert.equal(ciPage.headCommit, headB);
    assert.equal(ciPage.runs.length, 20);
    assert.equal(ciPage.hasMore, true);
    assert.ok(ciPage.runs.every(({ id }) => id !== oldRun.id));
    assert.equal(Object.hasOwn(ciPage, "selectedRun"), false);
    assert.deepEqual(await readStatus({ ...oldVersion, runId: oldRun.id }), {
      ...ciPage,
      selectedRun: {
        ...oldRun,
        state: "interrupted",
        error: "The final result was not recorded.",
      },
    });
    assert.equal(
      (await readStatus({ prId: guiPr.data.id, version: 1, runId: oldRun.id }))
        .selectedRun?.headCommit,
      headA,
    );
    for (const request of [
      { ...oldVersion, runId: randomUUID() },
      { prId: prIdB, version: 2, runId: oldRun.id },
      { prId: idA, version: 1, runId: oldRun.id },
    ]) {
      assert.equal((await readStatus(request)).selectedRun, null);
    }
    assert.equal(changes.length, ciChangesBefore);
    assert.equal(
      submit.value.data.description,
      "## Evidence\n\n![after.png](C:/fixture/after.png)",
    );
    await assertMergeRejected({ prId: prIdB, version: 1 }, "VERSION_CHANGED");
    assert.ok(
      (
        await globalApp.execute(
          null,
          { kind: "user" },
          "gui",
          "approve",
          {
            prId: prIdB,
            version: 2,
            headCommit: v2Head,
            targetCommit: submit.value.data.versions[1].targetCommit,
          },
          () => {},
        )
      ).ok,
    );
    const current = (await cli("pr-get", { prId: prIdB })).value.data;
    const rejectedEdit = await cli("pr-update-description", {
      prId: prIdB,
      expectedVersion: 1,
      description: "Stale evidence",
    });
    assert.equal(rejectedEdit.value.code, "VERSION_CHANGED");
    const update = await cli("pr-update-description", {
      prId: prIdB,
      expectedVersion: 2,
      description: "Updated via CLI",
    });
    assert.equal(update.exit, 0, JSON.stringify(update.value));
    assert.equal(update.value.data.description, "Updated via CLI");
    const edit = await client.callTool({
      name: `${toolPrefix}pr_update_description`,
      arguments: {
        prId: prIdB,
        expectedVersion: 2,
        description: "Updated via MCP",
      },
    });
    assert.equal(
      edit.isError,
      undefined,
      JSON.stringify(edit.structuredContent),
    );
    const edited = (await cli("pr-get", { prId: prIdB })).value.data;
    assert.equal(edited.description, "Updated via MCP");
    assert.equal(edited.latestVersion, current.latestVersion);
    assert.deepEqual(edited.versions, current.versions);
    assert.deepEqual(edited.approval, current.approval);
    const toolSubmit = await client.callTool({
      name: `${toolPrefix}pr_submit`,
      arguments: { prId: prIdB, expectedVersion: 2, headCommit: v2Head },
    });
    assert.deepEqual(
      (toolSubmit.structuredContent as { code?: string } | undefined)?.code,
      "VERSION_UNCHANGED",
    );
    await gitB("commit", "--allow-empty", "-qm", "Advance target");
    const advanced = await gitB("rev-parse", "HEAD");
    await assertMergeRejected({ prId: prIdB, version: 2 }, "TARGET_CHANGED");
    assert.equal(await gitB("rev-parse", "HEAD"), advanced);

    const commentInput = {
      prId: prIdB,
      version: 2,
      body: "Reviewed from another workspace.",
    };
    const keyed = { ...commentInput, requestId: randomUUID() };
    const [posted, commented] = await Promise.all([
      cli("pr-comment", keyed),
      client.callTool({ name: `${toolPrefix}pr_comment`, arguments: keyed }),
    ]);
    assert.equal(posted.exit, 0, JSON.stringify(posted.value));
    assert.equal(posted.value.data.id, keyed.requestId);
    assert.deepEqual(commented.structuredContent, posted.value);
    assert.deepEqual(await cli("pr-comment", keyed), posted);

    const changedBody = await cli("pr-comment", { ...keyed, body: "Changed" });
    assert.equal(changedBody.exit, 1);
    assert.equal(changedBody.value.code, "COMMENT_REQUEST_CONFLICT");
    assert.equal(changedBody.value.effect, "none");
    const changedPr = await client.callTool({
      name: `${toolPrefix}pr_comment`,
      arguments: { ...keyed, prId: idA, version: 1 },
    });
    assert.equal(changedPr.isError, true);
    assert.deepEqual(changedPr.structuredContent, changedBody.value);

    const firstUnkeyed = await cli("pr-comment", commentInput);
    const secondUnkeyed = await cli("pr-comment", commentInput);
    assert.equal(firstUnkeyed.exit, 0);
    assert.equal(secondUnkeyed.exit, 0);
    assert.notEqual(firstUnkeyed.value.data.id, secondUnkeyed.value.data.id);
    const closed = await client.callTool({
      name: `${toolPrefix}pr_close`,
      arguments: { prId: prIdB, version: 2 },
    });
    assert.equal(
      closed.isError,
      undefined,
      JSON.stringify(closed.structuredContent),
    );
    assert.equal(
      (await cli("pr-get", { prId: prIdB })).value.data.state,
      "closed",
    );
    const ciTarget = { prId: prIdB, version: 2 };
    const logDirectory = join(directory, "ci", "logs");
    await mkdir(logDirectory, { recursive: true });
    const syntheticRunId = randomUUID();
    const otherRunId = randomUUID();
    for (const [id, text] of [
      [syntheticRunId, "AAあ🙂Z"],
      [otherRunId, "other run"],
    ]) {
      await worker.stores.localPr.saveCiRun(
        secondPr.data.repositoryId,
        prIdB,
        2,
        {
          id,
          headCommit: v2Head,
          state: "succeeded",
          startedAt: "2026-01-01T00:00:00Z",
          endedAt: "2026-01-01T00:00:01Z",
          source: "fixture",
          shell: "sh",
          timeoutSeconds: 1,
          exitCode: 0,
          error: null,
        },
      );
      await writeFile(join(logDirectory, `${id}.log`), text);
    }
    /** CLI と認証済み HTTP MCP が保存済みの同じログ範囲を返すことを確かめる。 */
    const readLog = async (
      input: Record<string, unknown>,
      errorCode?: string,
    ) => {
      const args = { ...ciTarget, runId: syntheticRunId, ...input };
      const cliLog = await cli("pr-ci-log", args);
      const mcpLog = await client.callTool({
        name: `${toolPrefix}pr_ci_log`,
        arguments: args,
      });
      assert.deepEqual(mcpLog.structuredContent, cliLog.value);
      if (errorCode) {
        assert.equal(mcpLog.isError, true);
        assert.notEqual(cliLog.exit, 0);
        assert.equal(cliLog.value.code, errorCode);
        assert.equal(cliLog.value.effect, "none");
      } else {
        assert.equal(cliLog.exit, 0, JSON.stringify(cliLog.value));
        assert.equal(mcpLog.isError, undefined);
      }
      return cliLog.value.data;
    };
    const tail = await readLog({ beforeOffset: null, limit: 6 });
    assert.deepEqual(tail, {
      text: "🙂Z",
      startOffset: 5,
      nextOffset: 10,
      hasMore: false,
    });
    assert.deepEqual(
      await readLog({ beforeOffset: tail.startOffset, limit: 6 }),
      {
        text: "AAあ",
        startOffset: 0,
        nextOffset: 5,
        hasMore: true,
      },
    );
    const first = await readLog({ offset: 0, limit: 6 });
    assert.deepEqual(first, { text: "AAあ", nextOffset: 5, hasMore: true });
    assert.deepEqual(await readLog({ offset: first.nextOffset }), {
      text: "🙂Z",
      nextOffset: 10,
      hasMore: false,
    });
    assert.equal(
      (await readLog({ runId: otherRunId, beforeOffset: null })).text,
      "other run",
    );
    await readLog({ beforeOffset: null, version: 1 }, "CI_RUN_NOT_FOUND");
    await readLog(
      { beforeOffset: null, prId: idA, version: 1 },
      "CI_RUN_NOT_FOUND",
    );
    await readLog({}, "SESSION_INVALID_REQUEST");

    const staleReopen = { ...ciTarget, version: 1 };
    const outdated = await cli("pr-reopen", staleReopen);
    assert.equal(outdated.value.code, "VERSION_CHANGED");
    assert.deepEqual(
      (
        await client.callTool({
          name: `${toolPrefix}pr_reopen`,
          arguments: staleReopen,
        })
      ).structuredContent,
      outdated.value,
    );
    const reopened = (
      providerId === "codex"
        ? (await cli("pr-reopen", ciTarget)).value
        : (
            await client.callTool({
              name: `${toolPrefix}pr_reopen`,
              arguments: ciTarget,
            })
          ).structuredContent
    ) as { ok: true; data: LocalPrData<"pr_reopen"> };
    assert.equal(reopened.ok, true, JSON.stringify(reopened));
    assert.equal(reopened.data.id, prIdB);
    assert.equal(reopened.data.state, "open");
    assert.equal(reopened.data.approvalRequest, "preparing");
    assert.equal(reopened.data.approval, null);
    assert.deepEqual(reopened.data.versions, edited.versions);
    assert.deepEqual(
      new Set(reopened.data.comments.map(({ id }) => id)),
      new Set([
        keyed.requestId,
        firstUnkeyed.value.data.id,
        secondUnkeyed.value.data.id,
      ]),
    );
    const openIds: string[] = [];
    for (const title of ["Older open PR", "Newer open PR"]) {
      const result = await cli("pr-create", {
        ...create,
        title,
        repositoryPath: repoB,
        headCommit: v2Head,
      });
      assert.equal(result.exit, 0, JSON.stringify(result.value));
      openIds.unshift(result.value.data.id);
    }
    assert.equal((await cli("pr-close", ciTarget)).value.data.state, "closed");

    /** 両入口から隔離ストレージを読み、ページと Git のレビュー観測まで照合する。 */
    const listPage = async (input: LocalPrInput<"pr_list">) => {
      const result = await cli("pr-list", input);
      assert.equal(result.exit, 0, JSON.stringify(result.value));
      assert.deepEqual(await repositoryTool("pr_list", input), result.value);
      return localPrAgentData.pr_list.parse(result.value.data);
    };
    const repoFilter = { repositoryId: secondPr.data.repositoryId };
    const changesBeforeList = changes.length;
    const allRepoB = await listPage(repoFilter);
    assert.deepEqual(
      allRepoB.entries.map(({ id }) => id),
      [prIdB, ...openIds],
    );
    const closedPage = await listPage({ ...repoFilter, state: "closed" });
    assert.deepEqual(
      closedPage.entries.map(({ id }) => id),
      [prIdB],
    );
    const mergedPage = await listPage({ state: "merged" });
    assert.ok(mergedPage.entries.some(({ id }) => id === guiPr.data.id));
    assert.ok(mergedPage.entries.every(({ state }) => state === "merged"));
    assert.deepEqual(
      (await listPage({ ...repoFilter, state: "merged" })).entries,
      [],
    );

    for (const [offset, id] of openIds.entries()) {
      const page = await listPage({
        ...repoFilter,
        state: "open",
        limit: 1,
        offset,
      });
      assert.deepEqual(page.entries, [allRepoB.entries[offset + 1]]);
      assert.equal(page.entries[0].id, id);
      assert.ok(page.entries[0].review);
      assert.equal(page.hasMore, offset === 0);
    }
    const invalidState = { state: "reviewable" };
    const badList = await cli("pr-list", invalidState);
    assert.equal(badList.exit, 2);
    assert.equal(badList.value.code, "SESSION_INVALID_REQUEST");
    assert.deepEqual(
      await repositoryTool("pr_list", invalidState),
      badList.value,
    );
    assert.equal(changes.length, changesBeforeList);

    const pendingCi = await cli("pr-ci-run", ciTarget);
    assert.equal(pendingCi.value.code, "CI_NOT_ALLOWED");
    assert.match(
      pendingCi.value.message,
      /waiting for the user.*exact definition/u,
    );
    assert.deepEqual(
      (
        await client.callTool({
          name: `${toolPrefix}pr_ci_run`,
          arguments: ciTarget,
        })
      ).structuredContent,
      pendingCi.value,
    );
    const permissionReview = await globalApp.execute(
      null,
      { kind: "user" },
      "gui",
      "pr_ci_permission_review",
      ciTarget,
      () => {},
    );
    assert.ok(permissionReview.ok && permissionReview.data.permission);
    assert.ok(
      (
        await globalApp.execute(
          null,
          { kind: "user" },
          "gui",
          "pr_ci_set_permission",
          {
            ...ciTarget,
            headCommit: permissionReview.data.headCommit,
            blobId: permissionReview.data.permission.blobId,
            previousBlobId: null,
            allowed: true,
          },
          () => {},
        )
      ).ok,
    );
    const accepted =
      providerId === "codex"
        ? (await cli("pr-ci-run", ciTarget)).value
        : (
            await client.callTool({
              name: `${toolPrefix}pr_ci_run`,
              arguments: ciTarget,
            })
          ).structuredContent;
    assert.ok(accepted.ok, JSON.stringify(accepted));
    assert.equal(accepted.data.state, "running");
    const ciRunId = accepted.data.id;
    globalApp = undefined;
    saved = original;

    // 失効前に受け付けた呼び出しも、アプリケーションが効果を適用する境界では拒否する必要がある。
    const started = Promise.withResolvers<void>(),
      release = Promise.withResolvers<void>();
    beforeEffect = () => {
      started.resolve();
      return release.promise;
    };
    const pending = cli("pr-comment", start);
    try {
      await Promise.race([
        started.promise,
        pending.then(() => {
          throw new Error("The comment never reached the effect boundary.");
        }),
      ]);
      turns.end(turn);
    } finally {
      release.resolve();
    }
    const inactive = await pending;
    assert.equal(inactive.value.code, "SESSION_BINDING_INVALID");
    assert.equal(inactive.value.effect, "none");
    let finished: LocalPrData<"pr_ci_run"> | undefined;
    for (let attempt = 0; attempt < 100; attempt++) {
      const status = await core.execute(
        null,
        { kind: "user" },
        "gui",
        "pr_ci_status",
        ciTarget,
      );
      assert.ok(status.ok, JSON.stringify(status));
      const run = status.data.runs.find((item) => item.id === ciRunId);
      if (run && run.endedAt) {
        finished = run;
        break;
      }
      await delay(50);
    }
    assert.equal(
      finished?.state,
      "succeeded",
      finished?.error ?? "CI did not outlive the initiating Turn",
    );
    const log = await core.execute(null, { kind: "user" }, "gui", "pr_ci_log", {
      ...ciTarget,
      runId: ciRunId,
      offset: 0,
    });
    assert.ok(log.ok, JSON.stringify(log));
    assert.equal(log.data.text.trim(), "bound CI finished");

    const writeTurn = turns.begin({
      actorSessionId: actor.sessionId,
      providerId,
      executionOptions,
    });
    try {
      const destination = join(directory, "binding-fixture");
      await createRepository(destination);
      const cases = [
        [
          "repository-register",
          "repository.registerRepository",
          { workspacePath: destination },
        ],
        [
          "repository-move",
          "repository.moveRepository",
          { repositoryId, workspacePath: destination },
        ],
        [
          "set-worktree-repository",
          "settings.setWorktreeRepository",
          {
            repositoryId,
            rule: { ...rule, repositoryName: "must-not-be-saved" },
          },
        ],
      ] as const;
      const stored =
        await worker.stores.repository.readRepository(repositoryId);
      const policy = await worker.stores.settings.getWorktreePolicy();
      const call = worker.client.call.bind(worker.client);
      for (const [command, write, body] of cases) {
        const binding = bindings.issueOrReuse({
          actorSessionId: actor.sessionId,
          providerId,
          authoritySnapshot: {
            sessionIdentity: actor,
            sessionWorkspacePath: workspacePath,
          },
          operationGrants: getSessionAgentRuntimeOperations(),
        });
        let reachedWorker = false;
        const originalCall = worker.client.call;
        // Main の認可確認と Worker 用メッセージの組み立てが済んだところで binding だけを失効させる。
        worker.client.call = <T>(...args: Parameters<typeof call>) => {
          if (args[2]?.operation === write) {
            reachedWorker = true;
            bindings.revokeProviderExecution(actor.sessionId, providerId);
          }
          return call<T>(...args);
        };
        try {
          const result = await cli(command, body, {
            WITHMATE_AGENT_RUNTIME_BINDING_REFERENCE: binding.bindingReference,
            WITHMATE_AGENT_RUNTIME_TURN_CAPABILITY: writeTurn.capability,
          });
          assert.equal(reachedWorker, true, JSON.stringify(result));
          assert.equal(
            turns.admit({
              actorSessionId: actor.sessionId,
              providerId,
              turnCapability: writeTurn.capability,
            }).ok,
            true,
          );
          assert.equal(result.value.code, "SESSION_BINDING_INVALID");
          assert.equal(result.value.effect, "none");
          assert.equal(
            await worker.stores.repository.findRepository(
              join(destination, ".git"),
            ),
            null,
          );
          assert.deepEqual(
            await worker.stores.repository.readRepository(repositoryId),
            stored,
          );
          assert.deepEqual(
            await worker.stores.settings.getWorktreePolicy(),
            policy,
          );
        } finally {
          worker.client.call = originalCall;
        }
      }
    } finally {
      turns.end(writeTurn);
    }
    assert.deepEqual(operations, [
      "pr_list",
      "pr_list",
      "pr_merge",
      "pr_merge",
      ...Array<string>(6).fill("pr_comment"),
    ]);
  } finally {
    await client.close();
    turns.end(turn);
    await runtime.stop();
    await globalCore?.stopCiForQuit();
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
