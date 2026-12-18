import assert from "node:assert/strict";
import test from "node:test";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { runWithMateSessionCli } from "../../src-cli/session/withmate-session.js";
import {
  startAgentRuntimeApi,
  type AgentRuntimeApiHandle,
} from "../../src-electron/platform/agent-runtime/runtime-api.js";
import { resolveAgentRuntimeApi } from "../../src-electron/platform/agent-runtime/runtime-client.js";
import { WITHMATE_MANAGED_MCP_TOKEN_HEADER } from "../../src-electron/providers/managed-http-mcp.js";
import { SessionManagementApplication } from "../../src-electron/session/session-management-application.js";
import { SessionManagementRuntimeService } from "../../src-electron/session/session-management-runtime-service.js";
import {
  SessionRuntimeService,
  type SessionRuntimeServiceDeps,
} from "../../src-electron/session/session-runtime-service.js";
import { createAuxiliarySessionRuntime } from "../../src-electron/auxiliary/auxiliary-session-runtime-assembly.js";
import { createAuxiliaryRuntimeFixture } from "../main/fixtures/auxiliary-runtime.js";
import { SessionElicitationService } from "../../src-electron/session/session-elicitation-service.js";
import { SessionApprovalService } from "../../src-electron/session/session-approval-service.js";
import { SessionLiveRequestManagement } from "../../src-electron/session/session-live-request-management.js";
import { buildOpenCodeElicitation } from "../../src-electron/providers/opencode/opencode-interactions.js";
import { buildCodexAsyncQuestionRequest } from "../../src-electron/providers/codex/codex-app-server-interactions.js";
import { SessionPersistenceService } from "../../src-electron/session/session-persistence-service.js";
import {
  matchesRelatedSession,
  resolveRelatedSessions,
  type RelatedSession,
} from "../../src-electron/session/session-relationship-resolver.js";
import { MainSessionTurnQueueFacade } from "../../src-electron/app/main-session-turn-queue-facade.js";
import { SessionTurnQueueService } from "../../src-electron/session/session-turn-queue-service.js";
import { createV6StorageWorkerBundle } from "../../src-electron/storage/storage-worker-bundle.js";
import { AgentRuntimeBindingRegistry } from "../../src-electron/providers/agent-runtime-binding.js";
import { ProviderAgentRuntimeTurnCoordinator } from "../../src-electron/providers/provider-agent-runtime-turn-coordinator.js";
import type {
  ProviderCodingAdapter,
  RunSessionTurnInput,
} from "../../src-electron/providers/provider-runtime.js";
import {
  getSessionAgentRuntimeOperations,
  type SessionTarget,
} from "../../src-shared/session/session-management-contract.js";
import {
  buildNewSession,
  getSessionIncarnationId,
  type Session,
  type TurnInputDeliveryState,
} from "../../src-shared/session/session-state.js";
import { captureSessionExecutionOptions } from "../../src-shared/session/session-execution-options.js";
import { executionOperationResultSchemas } from "../../src-shared/session/session-execution-read.js";
import type {
  LiveElicitationRequest,
  LiveSessionRunState,
} from "../../src-shared/session/runtime-state.js";
import { createDefaultAppSettings } from "../../src-shared/settings/provider-settings-state.js";

/** 送信先の Main を ID と世代で指定する。 */
const target = (session: Session): SessionTarget => ({
  kind: "main",
  sessionId: session.id,
  incarnationId: getSessionIncarnationId(session),
});
/** 操作対象の Session を所有者として世代まで特定する。 */
const owner = (session: Session) => ({
  sessionId: session.id,
  incarnationId: getSessionIncarnationId(session),
});
/** 非同期の開始や中断をテストから明示的に解除できる待機点を作る。 */
const deferred = () => {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
};

/** 親子関係と実 Worker を用意し、子の実行・追加入力を CLI と MCP から観測できるようにする。 */
async function fixture(provider = "codex") {
  const directory = await mkdtemp(join(tmpdir(), "withmate-parent-steer-"));
  const options = {
    dbPath: join(directory, "withmate-v6.db"),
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
  };
  const bundle = createV6StorageWorkerBundle(options);
  let api: AgentRuntimeApiHandle | undefined;
  try {
    await bundle.initialize();
    /** 同じ Crew に親や子孫を作成し、関係に応じた Role と実行環境を保存する。 */
    const create = (
      id: string,
      parentSessionId: string | null,
      childProvider = provider,
    ) =>
      bundle.stores.session.insertSession(
        buildNewSession({
          id,
          taskTitle: id,
          workspaceLabel: id,
          workspacePath: directory,
          branch: "main",
          characterId: id,
          character: id,
          characterIconPath: "",
          characterThemeColors: { main: "#123456", sub: "#abcdef" },
          provider: childProvider,
          model: "model",
          reasoningEffort: "high",
          approvalMode: "on-request",
          codexSandboxMode: "workspace-write",
          sessionRole:
            parentSessionId === "child"
              ? "executor"
              : parentSessionId
                ? "task-coordinator"
                : "overall-coordinator",
          rootSessionId: "parent",
          parentSessionId,
          createdBySessionId: parentSessionId,
        }),
      );
    const parent = await create("parent", null, "copilot"),
      child = await create("child", parent.id);
    const sibling = await create("sibling", parent.id),
      grandchild = await create("grandchild", child.id);
    let cached = [parent, child, sibling, grandchild];
    const settings = createDefaultAppSettings();
    settings.codingProviderSettings[provider] = {
      enabled: true,
      apiKey: "",
      skillRootPath: "",
    };
    const catalog = {
      id: provider,
      label: provider,
      defaultModelId: "model",
      defaultReasoningEffort: "high",
      models: [{ id: "model", label: "Model", reasoningEfforts: ["high"] }],
    };
    /** 追加入力の検証に含めない操作が呼ばれたら失敗させる。 */
    const unused = async (): Promise<never> => {
      throw new Error("Unexpected operation");
    };
    const hooks = {
      /** プレビュー処理の進行をテストで止められる差し替え点を設ける。 */
      preview: async () => {},
      /** 追加入力の pending 保存直後に動作を差し込めるようにする。 */
      afterBegin: async () => {},
      /** プロバイダーに渡った追加入力の応答を差し替えられるようにする。 */
      dispatch: async () => {},
      /** 追加入力の結果が DB に保存された時点で状態を観測できるようにする。 */
      afterSettle: (_state: Exclude<TurnInputDeliveryState, "pending">) => {},
      /** 確定した追加入力の保存応答に障害を差し込めるようにする。 */
      afterConfirm: async () => {},
    };
    const sentInputChanges: import("../../src-shared/session/session-turn-queue.js").SessionSteerOrigin[] =
      [];
    const persistence = new SessionPersistenceService({
      /** 永続化サービスに現在の Session キャッシュを返す。 */
      getSessions: () => cached,
      /** 保存後に Session のキャッシュを置き換える。 */
      setSessions: (next) => {
        cached = next;
      },
      /** メモリー上の Session を ID で探す。 */
      getSession: (id) => cached.find((session) => session.id === id) ?? null,
      /** キャッシュでなく実 DB の Session を調べる。 */
      getStoredSession: (id) => bundle.stores.session.getSession(id),
      /** 永続化側では実行中の Session として扱う。 */
      isSessionRunInFlight: () => true,
      upsertStoredSession: unused,
      replaceStoredSessions: unused,
      /** 永続化済みの Crew 一覧を Worker から取得する。 */
      listStoredSessions: () => bundle.stores.session.listSessions(),
      /** 実行開始時の Session 更新を DB へ渡す。 */
      appendStoredRunningTurnStart: (input) =>
        bundle.stores.session.appendRunningTurnStart(input),
      /** Steer を pending で保存し、保存直後の割り込み位置を開く。 */
      beginStoredSessionSteer: async (input) => {
        const result = await bundle.stores.session.beginSessionSteer(input);
        await hooks.afterBegin();
        return result;
      },
      /** 結果を DB に確定してから観測 hook を呼び、confirmed では保存応答の障害も再現できるようにする。 */
      settleStoredSessionSteer: async (input) => {
        const result = await bundle.stores.session.settleSessionSteer(input);
        hooks.afterSettle(input.state);
        if (input.state === "confirmed") await hooks.afterConfirm();
        return result;
      },
      /** Session の終了状態を実際の DB へ反映する。 */
      appendStoredSessionTerminal: (input) =>
        bundle.stores.session.appendSessionTerminal(input),
      /** 進行中 Turn のメタデータを Worker に記録する。 */
      checkpointStoredSessionRunMetadata: (input) =>
        bundle.stores.session.checkpointSessionRunMetadata(input),
      /** 永続化サービスへフィクスチャの共通設定を渡す。 */
      getAppSettings: () => settings,
      /** 対象 Provider の固定モデル候補を永続化サービスへ渡す。 */
      getModelCatalogSnapshot: () => ({ providers: [catalog] }),
      /** 画面を使わないためコンテキスト計測の消去を省く。 */
      clearSessionContextTelemetry() {},
      /** 実プロバイダーのスレッド無効化は送信しない。 */
      invalidateProviderSessionThread() {},
      /** 開いていない Session ウィンドウの終了を省略する。 */
      closeSessionWindow() {},
      /** Session キャッシュの更新は画面へ通知しない。 */
      broadcastSessions() {},
    });
    const live = new Map<string, LiveSessionRunState | null>();
    /** GUI と Agent が参照する同じライブ要求を、実際のレスポンス待機サービスで更新する。 */
    const updateLiveSessionRun = (
      id: string,
      recipe: (state: LiveSessionRunState) => LiveSessionRunState,
    ) => {
      const state = live.get(id);
      if (!state) return null;
      const next = recipe(state);
      live.set(id, next);
      return next;
    };
    const approvals = new SessionApprovalService({ updateLiveSessionRun });
    const elicitations = new SessionElicitationService({
      updateLiveSessionRun,
      /** GUI の非同期回答も同じ runtime の質問入力として送る。 */
      sendUserMessage: async (...args) => {
        await runtime.answerSessionQuestion(...args);
      },
    });
    const runs: RunSessionTurnInput[] = [],
      sent: Parameters<
        NonNullable<ProviderCodingAdapter["steerSessionTurn"]>
      >[0][] = [];
    let started = deferred(),
      finish = deferred();
    const adapter: ProviderCodingAdapter = {
      /** プロンプト生成の違いを除外し、追加入力を検証するための初回入力を固定する。 */
      composePrompt: () => ({
        systemBodyText: "system",
        inputBodyText: "input",
        logicalPrompt: {
          systemText: "system",
          inputText: "input",
          composedText: "system\ninput",
        },
        imagePaths: [],
        additionalDirectories: [],
      }),
      /** スタブは利用枠の観測値を返さない。 */
      getProviderQuotaTelemetry: async () => null,
      /** スタブは外部の個別スレッドを切断しない。 */
      invalidateSessionThread: async () => {},
      /** スタブは外部の全スレッドを切断しない。 */
      invalidateAllSessionThreads: async () => {},
      /** 実行の入力を記録し、native Turn が追加入力を受けられる状態を通知して、明示解除まで実行を継続する。 */
      runSessionTurn: async (input, progress) => {
        runs.push(input);
        await progress?.(
          {
            sessionId: input.session.id,
            threadId: "thread",
            turnId: "native-turn",
            inputAvailable: true,
            assistantText: "",
            reasoningText: "",
            steps: [],
            backgroundTasks: [],
            usage: null,
            errorMessage: "",
            approvalRequest: null,
            elicitationRequest: null,
          },
          {
            steps: { upserts: [], removes: [] },
            backgroundTasks: { upserts: [], removes: [] },
          },
        );
        started.resolve();
        await finish.promise;
        return { threadId: "thread", assistantText: "done", usage: null };
      },
      /** 来歴つき pending 入力が先に保存済みであることを検査してから、指定された native Turn の応答を模擬する。 */
      steerSessionTurn: async (input) => {
        sent.push(input);
        if (input.sessionId !== child.id) {
          const saved = await bundle.stores.auxiliary.getAuxiliarySession(
            input.sessionId,
          );
          const pending = saved!.messages.at(-1)!.turnInput!;
          assert.equal(pending.state, "pending");
          assert.equal(pending.nativeTurnId, input.expectedTurnId);
          await hooks.dispatch();
          return { turnId: input.expectedTurnId };
        }
        const saved = await bundle.stores.session.getSession(child.id);
        assert.equal(saved!.messages.at(-1)!.turnInput!.state, "pending");
        // Agent Steer の起点は親。本人の直接入力には Agent 来歴を付けない。
        assert.equal(
          saved!.messages.at(-1)!.turnInput!.origin?.actorSessionId,
          input.userMessage === "User input" ||
            input.userMessage === "【質問】\nWhich format?\n【回答】\nGUI"
            ? undefined
            : parent.id,
        );
        await hooks.dispatch();
        return { turnId: input.expectedTurnId };
      },
    };
    const runtimeDeps: SessionRuntimeServiceDeps = {
      /** 実行サービスが参照する Session を Worker から取得する。 */
      getSession: (id) => bundle.stores.session.getSession(id),
      /** 初回入力で実行開始する Session を永続化サービスに渡す。 */
      persistRunningTurnStart: (...args) =>
        persistence.persistRunningTurnStart(...args),
      /** 実行中に追加された入力を実際に保存する経路へ渡す。 */
      appendRunningInput: (...args) => persistence.appendRunningInput(...args),
      /** 追加入力の pending 保存を永続化サービスに委ねる。 */
      beginRunningInput: (...args) => persistence.beginRunningInput(...args),
      /** 送信結果に応じた追加入力の確定を永続化サービスに渡す。 */
      settleRunningInput: (...args) => persistence.settleRunningInput(...args),
      /** 実行途中のメタデータを永続化サービスへ渡す。 */
      checkpointRuntimeMetadata: (...args) =>
        persistence.checkpointRuntimeMetadata(...args),
      /** 実行終了時の状態と確定内容を実際の保存処理へ渡す。 */
      appendTerminalSession: (session, commit) =>
        persistence.appendTerminalSession(session, commit),
      /** 初回入力は待機させず、追加入力のプレビューだけに障害や実行競合を差し込めるようにする。 */
      resolveComposerPreview: async (_session, text) => {
        if (text !== "A") await hooks.preview();
        return { attachments: [], errors: [] };
      },
      /** 実行サービスが読む共通設定を固定する。 */
      getAppSettings: () => settings,
      /** 外部問い合わせを行わず対象 Provider のモデルカタログを返す。 */
      resolveProviderCatalog: () => ({
        snapshot: { providers: [catalog] },
        provider: catalog,
      }),
      /** 実際のモデル実行を、入力を記録できる adapter に差し替える。 */
      getProviderCodingAdapter: () => adapter,
      /** 公開履歴に使う Turn を実際に作成する。 */
      createSessionTurn: (input) => bundle.stores.turn.createSessionTurn(input),
      /** Turn の進行に伴う変化を Worker のストアに書き込む。 */
      updateSessionTurn: (id, input) =>
        bundle.stores.turn.updateSessionTurn(id, input),
      /** 進行中 Turn の更新を Session ID ごとにメモリーへ反映する。 */
      setLiveSessionRun: (id, value) => {
        live.set(id, value);
      },
      /** 実行中の Turn があれば ID から状態を取得する。 */
      getLiveSessionRun: (id) => live.get(id) ?? null,
      /** GUI の手動承認を実サービスへ登録する。 */
      waitForApprovalDecision: (...args) =>
        approvals.waitForLiveApprovalDecision(...args),
      /** Provider の質問を実サービスへ登録し、元の要求と Turn の紐づきを保つ。 */
      waitForElicitationResponse: (...args) =>
        elicitations.waitForLiveElicitationResponse(...args),
      /** 外部計測を伴わないため利用枠を記録しない。 */
      setProviderQuotaTelemetry() {},
      /** 画面向けコンテキスト使用量は保持しない。 */
      setSessionContextTelemetry() {},
      /** 実行終了に伴う実プロバイダーの無効化を省略する。 */
      invalidateProviderSessionThread() {},
      /** 外部サービスへの利用枠更新を予約しない。 */
      scheduleProviderQuotaTelemetryRefresh() {},
      /** 進行状態はメモリーだけで観測し、画面へ配信しない。 */
      broadcastLiveSessionRun() {},
      /** 送信履歴更新の通知を来歴付きで記録し、pending と終端の別を追跡できるようにする。 */
      onSentInputChanged(origin) {
        sentInputChanges.push(origin);
      },
      /** Turn の終了とともに GUI と Agent の承認待ちを失効させる。 */
      resolvePendingApprovalRequest: (id) => approvals.cancelSession(id),
      /** Turn の終了とともに元の質問を失効させる。 */
      resolvePendingElicitationRequest: (id) => elicitations.cancelSession(id),
    };
    const runtime = new SessionRuntimeService(runtimeDeps);
    const store = bundle.stores.auxiliary;
    const auxiliary = createAuxiliaryRuntimeFixture({
      /** 分離した Storage Worker の Auxiliary ストアを使用する。 */
      getStorage: () => store,
      getParentSession: runtimeDeps.getSession,
      /** 固定カタログで、Provider の外部問い合わせを行わない。 */
      getModelCatalogSnapshot: () => ({ providers: [catalog] }),
    });
    /** Character 更新など、回答に無関係な実行用の変換は行わない。 */
    const keepSession = (session: Session) => session;
    const auxiliaryRuntime = createAuxiliarySessionRuntime({
      owner: {
        /** このフィクスチャではストア所有者の切り替えを行わない。 */
        assertActive() {},
      },
      admission: {
        /** 起動する対象は一つなので、受付処理を直接実行する。 */
        runSessionAdmissionExclusive: async (_id, operation) => operation(),
      },
      auxiliary: {
        getRuntimeSession: auxiliary.getAuxiliaryRuntimeSession.bind(auxiliary),
        getSession: auxiliary.getAuxiliarySessionMetadata.bind(auxiliary),
        getManagedSubagentCaller: store.getManagedSubagentCaller.bind(store),
        appendRunningInput: auxiliary.appendRunningInput.bind(auxiliary),
        beginRunningInput: auxiliary.beginRunningInput.bind(auxiliary),
        settleRunningInput: auxiliary.settleRunningInput.bind(auxiliary),
        appendTerminalSession: auxiliary.appendTerminalSession.bind(auxiliary),
        checkpointRuntimeMetadata:
          auxiliary.checkpointRuntimeMetadata.bind(auxiliary),
        persistRunningTurnStart:
          auxiliary.persistRunningTurnStart.bind(auxiliary),
        /** Auxiliary の所有者は固定値でなく保存済みの種別から判断する。 */
        isAuxiliarySession: async (id) =>
          Boolean(await auxiliary.getAuxiliarySessionMetadata(id)),
      },
      parent: {
        getSession: bundle.stores.session.getSession.bind(
          bundle.stores.session,
        ),
      },
      resolution: {
        resolveRuntimeSessionForTurn: keepSession,
        resolveComposerPreview: runtimeDeps.resolveComposerPreview,
        resolveProviderCatalog: runtimeDeps.resolveProviderCatalog,
      },
      provider: {
        getProviderCodingAdapter: runtimeDeps.getProviderCodingAdapter,
        /** 旧スレッドを含め、実 Provider には接続しない。 */
        resetProviderSessionThread: async () => {},
        resolveProviderSession: keepSession,
        /** セッションのファイル作成先を隔離領域に閉じる。 */
        resolveSessionFolderPath: () => directory,
        /** Provider double 自体には公開操作の権限を与えない。 */
        issueRuntimeBinding: async (session, provider) =>
          new AgentRuntimeBindingRegistry().issueOrReuse({
            actorSessionId: session.id,
            providerId: provider.id,
            operationGrants: [],
          }),
      },
      context: {
        getAppSettings: runtimeDeps.getAppSettings,
        /** 保存済み Instructions はこのフィクスチャで作成しない。 */
        readSessionInstructions: async () => "",
      },
      turn: runtimeDeps,
      live: runtimeDeps,
      interaction: {
        waitForApprovalDecision: runtimeDeps.waitForApprovalDecision,
        waitForElicitationResponse: runtimeDeps.waitForElicitationResponse,
        cancelApprovals: approvals.cancelSession.bind(approvals),
        cancelElicitations: elicitations.cancelSession.bind(elicitations),
        /** 終了時の旧スレッド無効化も外部へ送らない。 */
        invalidateProviderSessionThread: async () => {},
      },
      /** 終端通知は配信せず、受信した回答の保存までを検証する。 */
      notification() {},
    });
    const source = await bundle.stores.turn.createSessionTurn({
      sessionId: parent.id,
      phase: "running",
      createdAt: new Date().toISOString(),
      provider: parent.provider,
      model: parent.model,
      reasoningEffort: parent.reasoningEffort,
      approvalMode: parent.approvalMode,
      threadId: "",
      errorMessage: "",
    });
    const queue = new SessionTurnQueueService({
      store: bundle.stores.queue,
      /** 通常メッセージを受付済みのキューに留め、Steer の即時呼出と区別する。 */
      isRunInFlight: () => true,
      dispatch: unused,
    });
    const facade = new MainSessionTurnQueueFacade({
      /** テスト中の受付用 facade を常に稼働中とみなす。 */
      assertActive() {},
      /** 通常メッセージの受付停止はこのフィクスチャでは再現しない。 */
      assertAccepting() {},
      /** キューも同じ Worker の Session を参照する。 */
      getSession: (id) => bundle.stores.session.getSession(id),
      /** 受付時点の共通設定をキューへ返す。 */
      getAppSettings: async () => settings,
      /** キュー検証を実環境のワークスペース条件から分離する。 */
      validateWorkspace: async () => {},
      /** 実プロバイダーの問い合わせなしで受付用モデル候補を返す。 */
      validateProvider: async () => ({ provider: catalog }),
      /** 受け付けたテキストは添付もエラーもないものとして扱う。 */
      preview: async () => ({ attachments: [], errors: [] }),
      store: bundle.stores.queue,
      service: queue,
    });
    const extra: RelatedSession[] = [];
    const application = new SessionManagementApplication({
      operatingPolicy: unused,
      getInstructions: unused,
      setInstructions: unused,
      /** 実ストアの Crew 範囲を解決し、テストで差し込んだ補助 Session は所属 Main の範囲に結び付ける。 */
      readSessionScope: async (actor, selection) => {
        const fixtureAuxiliary =
          actor.kind === "auxiliary" &&
          extra.find((entry) => entry.id === actor.sessionId);
        if (!fixtureAuxiliary || actor.kind !== "auxiliary")
          return bundle.stores.session.readSessionManagementScope(
            actor,
            selection,
          );
        const scope = await bundle.stores.session.readSessionManagementScope(
          {
            kind: "main",
            sessionId: actor.mainSessionId,
            incarnationId: actor.mainIncarnationId,
          },
          selection,
        );
        return { ...scope, actor: scope.actor ? fixtureAuxiliary : null };
      },
      /** 親には保存済みの送信元 Turn、他の Session には稼働中の Turn を割り当てる。 */
      currentTurn: async (actor) => ({
        turnId:
          actor.id === parent.id
            ? String(source.id)
            : (live.get(actor.id)?.sessionTurnId ?? null),
        receipt: null,
        origin: null,
      }),
      liveRequests: new SessionLiveRequestManagement({
        approvals,
        elicitations,
        /** 宛先の種別に対応する実 runtime から現在の要求を読む。 */
        getLiveRun: (destination) =>
          destination.kind === "auxiliary"
            ? auxiliaryRuntime.getLiveRequestRun(destination.id)
            : runtime.getLiveRequestRun(destination.id),
        /** Agent の既存の Provider 参加設定を渡す。 */
        getSettings: async () => settings,
        /** 非同期回答には既存の追加入力の条件を適用する。 */
        canAcceptInput: (id, turnId, destination) =>
          (destination?.kind === "auxiliary"
            ? auxiliaryRuntime
            : runtime
          ).canAnswerSessionQuestion(id, turnId),
        /** 実ストアと同じ子 Turn への追加入力を使う。 */
        steerChild: (...args) => runtime.steerChildSessionTurn(...args),
        /** Electron の所有者だけを差し替え、保存済み呼出元を実 Auxiliary runtime に渡す。 */
        steerManagedQuestion: async (
          child,
          actor,
          target,
          turnId,
          message,
          source,
          assertCurrent,
          question,
        ) => {
          const saved = await store.getManagedSubagentCaller(child.id);
          const sender =
            (await bundle.stores.session.getSession(actor.id)) ??
            (await auxiliary.getAuxiliaryRuntimeSession(actor.id));
          assertCurrent();
          if (
            !saved ||
            !matchesRelatedSession(actor, saved) ||
            !sender ||
            getSessionIncarnationId(sender) !== actor.incarnationId
          )
            return {
              outcome: "not-applied",
              turnId,
              messageSeq: null,
              reason: "The saved Subagent caller changed.",
            };
          return auxiliaryRuntime.steerChildSessionTurn(
            target,
            turnId,
            message,
            source,
            assertCurrent,
            question,
            {
              session: sender,
              kind: actor.kind,
              mainSessionId: actor.mainSessionId,
            },
          );
        },
      }),
      /** 隔離したテストルートを Crew Folder として返す。 */
      crewFolder: async () => ({ rootSessionId: parent.id, path: directory }),
      /** 呼出元と宛先の世代、および双方の Turn を保持して実 Steer 処理へ渡す。 */
      steer: (destination, input, actor, turnId, guard) =>
        runtime.steerChildSessionTurn(
          {
            sessionId: destination.id,
            incarnationId: destination.incarnationId,
          },
          input.turnId,
          input.message,
          { sessionId: actor.id, incarnationId: actor.incarnationId, turnId },
          guard,
        ),
      /** 同じ Worker を経て保存された実行履歴を公開操作へ返す。 */
      readExecution: async (_destination, operation, request) =>
        bundle.stores.execution.execute({
          target: request.target,
          operation,
          request,
        }),
      /** 通常送信は送信者の来歴を付け、実行中 Turn への Steer とは別のキューへ渡す。 */
      enqueue: (destination, input, actor, turnId, guard) =>
        facade.enqueueSessionMessage(
          input,
          {
            kind: "session",
            operation: "send",
            actorKind: actor.kind,
            actorSessionId: actor.id,
            actorIncarnationId: actor.incarnationId,
            actorTurnId: turnId,
            targetSessionId: destination.id,
            targetIncarnationId: destination.incarnationId,
          },
          guard,
        ),
      getReceipt: unused,
      directories: unused,
      updateMetadata: unused,
      cancelReceipt: unused,
      stopTurn: unused,
      createChild: unused,
      coordinate: unused,
      catalog: unused,
    });
    const bindings = new AgentRuntimeBindingRegistry(),
      turns = new ProviderAgentRuntimeTurnCoordinator();
    const routing = new SessionManagementRuntimeService({
      application,
      bindingRegistry: bindings,
      providerAgentRuntimeTurns: turns,
    });
    const registryRootDirectoryPath = join(directory, "runtime");
    const apiServer = await startAgentRuntimeApi({
      applicationInstanceId: randomUUID(),
      buildChannel: "development",
      registryDirectoryPath: registryRootDirectoryPath,
      /** 一時フォルダーの ACL を変更せず、アプリと同じ loopback 認証を使う。 */
      runtimePathSecurity: async () => {},
      agentRuntimeBindingRegistry: bindings,
      providerAgentRuntimeTurns: turns,
      /** MCP と CLI の受信を本番と同じルーターへ渡す。 */
      routeAgentRuntimeExtension: (request) => routing.route(request),
    });
    api = apiServer;
    const runtimeOwner = {
      applicationInstanceId: apiServer.applicationInstanceId,
      runtimeGenerationId: apiServer.runtimeGenerationId,
    };
    const resolved = await resolveAgentRuntimeApi({
      adapter: "mcp",
      env: {},
      registryRootDirectoryPath,
      ...runtimeOwner,
    });
    assert.equal(resolved.kind, "selected");
    const { connection } = resolved;
    const cleanups: (() => Promise<void>)[] = [];
    /** Session の世代にバインドした実行権限を用意し、CLI と SDK MCP の両方で使えるようにする。 */
    async function endpoint(session: Session, identity = target(session)) {
      const binding = bindings.issueOrReuse({
        actorSessionId: identity.sessionId,
        providerId: session.provider,
        authoritySnapshot: { sessionIdentity: identity },
        operationGrants: getSessionAgentRuntimeOperations(),
      });
      const active = turns.begin({
        actorSessionId: identity.sessionId,
        providerId: session.provider,
      });
      const env = {
        WITHMATE_AGENT_RUNTIME_BINDING_REFERENCE: binding.bindingReference,
        WITHMATE_AGENT_RUNTIME_TURN_CAPABILITY: active.capability,
      };
      const mcp = apiServer.managedMcp.issue(
        { ...binding, runtimeOwner, turnCapability: active.capability },
        active,
      );
      assert.ok(mcp.sessionUrl);
      const client = new Client({ name: "parent-steer", version: "1" });
      await client.connect(
        new StreamableHTTPClientTransport(new URL(mcp.sessionUrl), {
          requestInit: {
            headers: { [WITHMATE_MANAGED_MCP_TOKEN_HEADER]: mcp.token },
          },
        }),
      );
      cleanups.push(async () => {
        await client.close();
        turns.end(active);
      });
      return {
        /** 接続を閉じず送信元 Turn の capability だけを失効させる。 */
        revoke: () => turns.end(active),
        /** 同じテスト入力を選んだ公開入口へ送り、構造化結果として取り出す。 */
        call: async (
          transport: "cli" | "mcp" | "bundled-cli",
          operation: string,
          body: Record<string, unknown>,
        ): Promise<Record<string, any>> => {
          if (transport === "mcp") {
            const result = await client.callTool({
              name: `session.${operation}`,
              arguments: body,
            });
            return result.structuredContent ?? result;
          }
          if (transport === "bundled-cli") {
            const result = await promisify(execFile)(
              process.execPath,
              [
                fileURLToPath(
                  new URL(
                    "../../resources/cli/withmate-session.mjs",
                    import.meta.url,
                  ),
                ),
                operation.replaceAll("_", "-"),
                "--json",
                JSON.stringify(body),
              ],
              {
                env: {
                  ...env,
                  WITHMATE_AGENT_RUNTIME_BINDING_REQUIRED: "1",
                  WITHMATE_AGENT_RUNTIME_API_URL: connection.api.baseUrl,
                  WITHMATE_AGENT_RUNTIME_API_SECRET: connection.api.apiSecret,
                  WITHMATE_AGENT_RUNTIME_MCP_API_SECRET:
                    connection.credential.adapterSecret,
                  WITHMATE_AGENT_RUNTIME_APPLICATION_INSTANCE_ID:
                    connection.api.applicationInstanceId,
                  WITHMATE_AGENT_RUNTIME_GENERATION_ID:
                    connection.api.runtimeGenerationId,
                },
              },
            ).catch((error) => {
              if (error.code !== 1) throw error;
              return { stdout: error.stdout };
            });
            return JSON.parse(result.stdout);
          }
          let output = "";
          await runWithMateSessionCli(
            [operation.replaceAll("_", "-"), "--json", JSON.stringify(body)],
            {
              env,
              connection,
              stdout: {
                /** CLI の JSON 出力を解析できるよう標準出力を連結する。 */
                write: (text) => {
                  output += String(text);
                  return true;
                },
              },
              stderr: {
                /** テストプロセスの標準エラーへ CLI 出力を流さない。 */
                write: () => true,
              },
            },
          );
          return JSON.parse(output);
        },
      };
    }
    let running: Promise<Session> | undefined;
    return {
      parent,
      child,
      sibling,
      grandchild,
      source,
      extra,
      runtime,
      bundle,
      hooks,
      sentInputChanges,
      live,
      sent,
      runs,
      settings,
      approvals,
      elicitations,
      endpoint,
      /** 子を起動し、adapter が追加入力可能になってから公開 Turn ID を返す。 */
      async start(id = child.id) {
        started = deferred();
        finish = deferred();
        const session =
          id === child.id
            ? child
            : (await auxiliary.getAuxiliaryRuntimeSession(id))!;
        running = (id === child.id ? runtime : auxiliaryRuntime).runSessionTurn(
          id,
          {
            userMessage: "A",
            executionOptions: captureSessionExecutionOptions(session),
          },
        );
        await Promise.race([
          started.promise,
          running.then(() => {
            throw new Error("Turn ended before starting");
          }),
        ]);
        return live.get(id)!.sessionTurnId!;
      },
      /** adapter の待機を解除し、現在の実行が実際に終わるまで待つ。 */
      async finish() {
        finish.resolve();
        await running;
      },
      /** 子の実行待機を解除し、SDK 接続・キュー・Worker を閉じて隔離データを片付ける。 */
      async close() {
        finish.resolve();
        await running?.catch(() => {});
        for (const cleanup of cleanups) await cleanup();
        await apiServer.stop();
        await queue.close();
        await bundle.client.close();
        await rm(directory, { recursive: true, force: true });
      },
    };
  } catch (error) {
    await api?.stop();
    await bundle.client.close();
    await rm(directory, { recursive: true, force: true });
    throw error;
  }
}

/** 実行中に参加設定を OFF にしても Turn は止めず、親 Steer だけを拒み、同じ Turn への本人 Steer は維持する。 */
test("orchestration off rejects parent Steer but preserves manual input to the running Turn", async () => {
  const f = await fixture();
  try {
    const turnId = await f.start();
    const parent = await f.endpoint(f.parent);
    f.settings.codingProviderSettings.codex.orchestrationAllowed = false;
    for (const transport of ["mcp", "cli"] as const) {
      const result = await parent.call(transport, "steer", {
        target: target(f.child),
        turnId,
        message: "Agent input",
      });
      assert.match(JSON.stringify(result), /Orchestration is off for codex/);
    }
    assert.equal(f.sent.length, 0);
    await f.runtime.steerSessionTurn(f.child.id, {
      expectedTurnId: f.live.get(f.child.id)!.turnId!,
      userMessage: "User input",
    });
    assert.equal(f.sent.length, 1);
    await f.finish();
  } finally {
    await f.close();
  }
});

// @test-value v2
// kind = "contract"
// claim = "MCPとCLIで親だけが別方式の質問へ回答し、承認・URL・secretは同じGUI要求に残す"
// oracle = { type = "contract", ref = "https://github.com/natumekazuki/WithMate/issues/990" }
// fault = "Steer非対応でRPCを拒否する、無効な回答で要求を消費する、またはGUIに委ねるデータ・操作をAgentへ渡す"
// observable = "MCPとCLIの取得・拒否と受付結果、元のProvider待機結果、GUIから同じ要求を処理した結果"
// observation_boundary = "public-boundary"
// scope = "MCPとCLIの実HTTPから認証済みruntime、実Workerの関係照合、OpenCode変換と共通待機サービスまで。Provider外部接続はfixture"
// lifecycle = "permanent"
// impact = "正当な親が応答できない、別主体がユーザーの判断や秘密入力を横取りする"
// distinction = "schemaやBuilder単体では認証・失効・GUIと共有する待機を同時に検証しない"
// @end-test-value
/** 非 Steer Provider の普通の質問には元の待機へ返し、ユーザーが処理する要求には接触できない。 */
test("live requests share RPC resolution across MCP, CLI and the GUI without granting user decisions", async () => {
  const f = await fixture("opencode");
  try {
    const turnId = await f.start();
    const parent = await f.endpoint(f.parent);
    const child = await f.endpoint(f.child);
    const sibling = await f.endpoint(f.sibling);
    const auxTarget = {
      kind: "auxiliary",
      sessionId: "live-requests-aux",
      incarnationId: "2026-12-01T00:00:00.000Z",
      mainSessionId: f.parent.id,
      mainIncarnationId: getSessionIncarnationId(f.parent),
    } as const;
    await f.bundle.stores.auxiliary.upsertAuxiliarySession({
      ...f.parent,
      id: auxTarget.sessionId,
      parentSessionId: f.parent.id,
      title: "Auxiliary",
      runState: "idle",
      composerDraft: "",
      createdAt: auxTarget.incarnationId,
      displayAfterMessageIndex: null,
    });
    const auxiliary = await f.endpoint(f.parent, auxTarget);
    const requestTarget = target(f.child);
    const input = f.runs.at(-1)!;
    const form = buildOpenCodeElicitation(
      {
        id: "form-1",
        sessionID: "thread",
        title: "Choose a format",
        fields: [
          {
            key: "format",
            title: "Format",
            type: "string",
            required: true,
            options: [{ label: "Text", value: "text" }],
          },
          {
            key: "tags",
            type: "multiselect",
            required: false,
            minItems: 1,
            options: [{ label: "Draft", value: "draft" }],
          },
        ],
        metadata: { kind: "question" },
      },
      "rpc-form",
    );
    const rpc = input.onElicitationRequest!(form, input.signal);
    const secret = input.onElicitationRequest!(
      {
        ...form,
        requestId: "secret-form",
        kind: undefined,
        fields: [
          {
            name: "token",
            title: "Token",
            type: "text",
            secret: true,
            defaultValue: "private-default",
            required: true,
          },
        ],
      },
      input.signal,
    );
    const url = input.onElicitationRequest!(
      {
        ...form,
        requestId: "url-form",
        kind: undefined,
        mode: "url",
        fields: [],
        url: "https://example.test/token",
        message: "Visit https://example.test/token",
        source: "Source https://example.test/token",
      },
      input.signal,
    );
    const approval = input.onApprovalRequest!(
      {
        requestId: "manual-approval",
        provider: "opencode",
        kind: "command",
        title: "Example",
        summary: "Run a command?",
        decisionMode: "direct-decision",
      },
      input.signal,
    );
    const listed = await parent.call("cli", "list_live_requests", {
      target: requestTarget,
    });
    assert.deepEqual(
      await parent.call("mcp", "list_live_requests", { target: requestTarget }),
      listed,
    );
    assert.doesNotMatch(JSON.stringify(listed), /private-default/);
    const listedUrl = listed.requests.find(
      (request: { kind: string }) => request.kind === "url",
    );
    assert.equal(listedUrl.message, "Visit https://example.test/token");
    assert.equal(listedUrl.source, "Source https://example.test/token");
    assert.equal(Object.hasOwn(listedUrl, "url"), false);
    assert.deepEqual(
      listed.requests.map(
        ({
          requestId,
          responder,
          agentActions,
        }: {
          requestId: string;
          responder: string;
          agentActions: string[];
        }) => [requestId, responder, agentActions],
      ),
      [
        ["manual-approval", "user", []],
        ["rpc-form", "agent-or-user", ["accept", "cancel"]],
        ["secret-form", "user", []],
        ["url-form", "user", []],
      ],
    );
    assert.equal(listed.turnId, turnId);
    const answer = {
      target: requestTarget,
      turnId,
      requestId: form.requestId,
      response: { action: "accept", content: { format: "text" } },
    };
    assert.equal(
      (await child.call("mcp", "answer_live_request", answer)).code,
      "SESSION_FORBIDDEN",
    );
    assert.deepEqual(
      await auxiliary.call("mcp", "list_live_requests", { target: auxTarget }),
      { ok: true, target: auxTarget, turnId: null, requests: [] },
    );
    assert.equal(
      (await auxiliary.call("mcp", "answer_live_request", answer)).code,
      "SESSION_FORBIDDEN",
    );
    assert.equal(
      (await child.call("cli", "list_live_requests", { target: requestTarget }))
        .requests[1].responder,
      "user",
    );
    assert.equal(
      (
        await sibling.call("cli", "list_live_requests", {
          target: requestTarget,
        })
      ).code,
      "SESSION_FORBIDDEN",
    );
    assert.equal(
      (
        await parent.call("mcp", "answer_live_request", {
          ...answer,
          response: { action: "accept", content: { format: "unsupported" } },
        })
      ).code,
      "SESSION_INVALID_REQUEST",
    );
    assert.equal(
      (
        await parent.call("cli", "answer_live_request", {
          ...answer,
          response: { action: "accept", content: { format: "text", tags: [] } },
        })
      ).code,
      "SESSION_INVALID_REQUEST",
    );
    for (const requestId of ["manual-approval", "secret-form", "url-form"]) {
      assert.equal(
        (
          await parent.call("cli", "answer_live_request", {
            ...answer,
            requestId,
            response: { action: "cancel" },
          })
        ).code,
        "SESSION_LIVE_REQUEST_REQUIRES_USER",
      );
    }
    assert.deepEqual(
      await parent.call("bundled-cli", "answer_live_request", answer),
      {
        ok: true,
        accepted: true,
        turnId,
        requestId: form.requestId,
        delivery: "unconfirmed",
      },
    );
    assert.equal(
      (await parent.call("mcp", "answer_live_request", answer)).code,
      "SESSION_LIVE_REQUEST_UNAVAILABLE",
    );
    assert.throws(
      () =>
        f.elicitations.resolveLiveElicitation(f.child.id, form.requestId, {
          action: "cancel",
        }),
      /no longer exists/,
    );
    assert.deepEqual((await rpc).content, { format: "text" });
    f.elicitations.resolveLiveElicitation(f.child.id, "secret-form", {
      action: "accept",
      content: { token: "gui-secret" },
    });
    f.elicitations.resolveLiveElicitation(f.child.id, "url-form", {
      action: "accept",
    });
    f.approvals.resolveLiveApproval(f.child.id, "manual-approval", "deny");
    assert.equal((await secret).content?.token, "gui-secret");
    assert.deepEqual(await url, { action: "accept" });
    assert.equal(await approval, "deny");
    assert.equal(f.sent.length, 0);
  } finally {
    await f.close();
  }
});

/** 実呼出元だけが管理子へ回答でき、確認済みの追加入力を受信側の履歴から実呼出元までたどれる。 */
test("the exact Auxiliary caller can answer its managed Subagent through MCP and the bundled CLI", async () => {
  const f = await fixture();
  const lifetime = new AbortController();
  try {
    const main = await f.endpoint(f.parent);
    const manual = {
      ...f.child,
      id: "manual-aux",
      characterId: undefined,
      characterRuntimeSnapshot: undefined,
      characterRuntimeSnapshotInvalid: false,
      parentSessionId: f.parent.id,
      createdAt: "2026-12-01T00:00:00.000Z",
      runState: "idle" as const,
      title: "Manual",
      composerDraft: "",
      displayAfterMessageIndex: null,
    };
    await f.bundle.stores.auxiliary.upsertAuxiliarySession(manual);
    const callerTarget = {
      kind: "auxiliary",
      sessionId: manual.id,
      incarnationId: manual.createdAt,
      mainSessionId: f.parent.id,
      mainIncarnationId: getSessionIncarnationId(f.parent),
    } as const;
    const managed = { ...manual, id: "managed-aux", title: "Managed" };
    await f.bundle.stores.auxiliary.startManagedSubagent(
      callerTarget,
      managed,
      {
        provider: manual.provider,
        workspacePath: manual.workspacePath,
        attachments: [],
        request: {
          clientRequestId: randomUUID(),
          userMessage: "First task",
          executionOptions: captureSessionExecutionOptions(f.child),
        },
      },
    );
    const managedTarget = { ...callerTarget, sessionId: managed.id };
    const { id: _id, ...turnInput } = f.source;
    const source = await f.bundle.stores.turn.createSessionTurn({
      ...turnInput,
      sessionId: manual.id,
      provider: manual.provider,
    });
    f.live.set(manual.id, {
      sessionId: manual.id,
      sessionTurnId: String(source.id),
      threadId: "",
      assistantText: "",
      reasoningText: "",
      steps: [],
      backgroundTasks: [],
      usage: null,
      errorMessage: "",
      approvalRequest: null,
      elicitationRequest: null,
    });
    const caller = await f.endpoint(f.child, callerTarget);
    const turn = {
      turnId: await f.start(managed.id),
      incarnationId: managed.createdAt,
    };
    /** 元の Provider 待機を保持し、誤った宛先や回答で消費されないことを確かめる。 */
    const ask = (request: LiveElicitationRequest) =>
      f.elicitations.waitForLiveElicitationResponse(
        managed.id,
        request,
        lifetime.signal,
        turn,
      );
    const form = {
      requestId: "rpc-form",
      provider: managed.provider,
      mode: "form",
      message: "Which format?",
      fields: [
        { name: "format", title: "Format", type: "text", required: true },
      ],
    } satisfies LiveElicitationRequest;
    void ask({
      ...form,
      requestId: "secret-form",
      fields: [
        { ...form.fields[0], secret: true, defaultValue: "private-default" },
      ],
    });
    void ask({ ...form, requestId: "url-form", mode: "url", fields: [] });
    void f.approvals.waitForLiveApprovalDecision(
      managed.id,
      {
        requestId: "manual-approval",
        provider: managed.provider,
        kind: "command",
        title: "Example",
        summary: "Run a command?",
        decisionMode: "direct-decision",
      },
      lifetime.signal,
      undefined,
      turn,
    );
    for (const transport of ["mcp", "bundled-cli"] as const) {
      const rpc = ask(form);
      const listed = await caller.call(transport, "list_live_requests", {
        target: managedTarget,
      });
      assert.deepEqual(listed.target, managedTarget);
      assert.equal(listed.turnId, turn.turnId);
      assert.doesNotMatch(JSON.stringify(listed), /private-default/);
      const answer = {
        target: listed.target,
        turnId: listed.turnId,
        requestId: listed.requests.find(
          (entry: { responder: string }) => entry.responder === "agent-or-user",
        ).requestId,
        response: { action: "accept", content: { format: "text" } },
      };
      assert.equal(
        (await main.call(transport, "answer_live_request", answer)).code,
        "SESSION_FORBIDDEN",
      );
      for (const [body, code] of [
        [{ target: callerTarget }, "SESSION_FORBIDDEN"],
        [
          { target: { ...managedTarget, incarnationId: "old-aux" } },
          "SESSION_REPLACED",
        ],
        [
          { target: { ...managedTarget, mainIncarnationId: "old-main" } },
          "SESSION_REPLACED",
        ],
        [{ turnId: String(f.source.id) }, "SESSION_TURN_UNAVAILABLE"],
        ...["manual-approval", "secret-form", "url-form"].map(
          (requestId) =>
            [
              { requestId, response: { action: "cancel" } },
              "SESSION_LIVE_REQUEST_REQUIRES_USER",
            ] as const,
        ),
      ] as const) {
        const denied = await caller.call(transport, "answer_live_request", {
          ...answer,
          ...body,
        });
        assert.equal(denied.code, code);
        assert.equal(denied.effect, "none");
      }
      assert.deepEqual(
        await caller.call(transport, "answer_live_request", answer),
        {
          ok: true,
          accepted: true,
          turnId: turn.turnId,
          requestId: form.requestId,
          delivery: "unconfirmed",
        },
      );
      assert.deepEqual(await rpc, answer.response);
    }
    const question = buildCodexAsyncQuestionRequest(
      {
        id: "nonblocking",
        type: "agentMessage",
        delivery: "async",
        questions: [{ title: "Which format?" }],
      },
      "native-turn",
      (text) => text,
    )!;
    const canceled = ask(question);
    assert.deepEqual(
      await caller.call("bundled-cli", "answer_live_request", {
        target: managedTarget,
        turnId: turn.turnId,
        requestId: question.requestId,
        response: { action: "cancel" },
      }),
      {
        ok: true,
        accepted: true,
        turnId: turn.turnId,
        requestId: question.requestId,
        delivery: "not-required",
      },
    );
    assert.deepEqual(await canceled, { action: "cancel" });
    const providerInput = f.runs.at(-1)!;
    assert.equal(providerInput.auxiliaryRole, "subagent");
    const sourceTurnId = String(source.id);
    const expectedOrigin = {
      kind: "session",
      operation: "steer",
      actorSessionId: callerTarget.sessionId,
      actorIncarnationId: callerTarget.incarnationId,
      actorKind: callerTarget.kind,
      actorMainSessionId: callerTarget.mainSessionId,
      actorTurnId: sourceTurnId,
      targetSessionId: managedTarget.sessionId,
      targetIncarnationId: managedTarget.incarnationId,
    };
    for (const transport of ["mcp", "bundled-cli"] as const) {
      const request = buildCodexAsyncQuestionRequest(
        {
          id: "accept-" + transport,
          type: "agentMessage",
          delivery: "async",
          questions: [{ title: "Which format?" }],
        },
        "native-turn",
        (text) => text,
      )!;
      const wait = providerInput.onElicitationRequest!(
        request,
        providerInput.signal,
      );
      const listed = await caller.call(transport, "list_live_requests", {
        target: managedTarget,
      });
      const listedRequest = listed.requests.find(
        (entry: { requestId: string }) => entry.requestId === request.requestId,
      );
      assert.ok(listedRequest.agentActions.includes("accept"));
      assert.equal(listedRequest.delivery, "turn-input");
      const content = { "question-1": "Text " + transport };
      const result = await caller.call(transport, "answer_live_request", {
        target: listed.target,
        turnId: listed.turnId,
        requestId: listedRequest.requestId,
        response: { action: "accept", content },
      });
      assert.deepEqual(result, {
        ok: true,
        accepted: true,
        turnId: turn.turnId,
        requestId: request.requestId,
        delivery: "confirmed",
      });
      assert.deepEqual((await wait).content, content);
      const sent = f.sent.at(-1)!;
      assert.equal(sent.sessionId, managed.id);
      assert.equal(sent.expectedTurnId, "native-turn");
      assert.ok(sent.userMessage.includes(content["question-1"]));
      const stored = (await f.bundle.stores.auxiliary.getAuxiliarySession(
        managed.id,
      ))!.messages.at(-1)!.turnInput!;
      assert.equal(stored.state, "confirmed");
      assert.equal(stored.turnId, turn.turnId);
      assert.equal(stored.nativeTurnId, sent.expectedTurnId);
      assert.equal(stored.questionRequestId, request.requestId);
      const savedInputs = await caller.call(
        transport,
        "list_execution_inputs",
        {
          target: listed.target,
          turnId: listed.turnId,
        },
      );
      assert.equal(savedInputs.ok, true);
      assert.partialDeepStrictEqual(savedInputs.items.at(-1), {
        kind: "additional",
        state: "confirmed",
        inputOrigin: expectedOrigin,
      });
    }
    const replacedCaller = await f.endpoint(f.child, {
      ...callerTarget,
      incarnationId: "old-caller",
    });
    const stale = await replacedCaller.call("mcp", "answer_live_request", {
      target: managedTarget,
      turnId: turn.turnId,
      requestId: "secret-form",
      response: { action: "cancel" },
    });
    assert.equal(stale.code, "SESSION_ACTOR_UNAVAILABLE");
    assert.equal(stale.effect, "none");
  } finally {
    lifetime.abort();
    await f.close();
  }
});

// @test-value v2
// kind = "contract"
// claim = "非同期質問は元Turnに親の来歴付きで一度だけ入り、GUIとの競合・送達不明・旧Turnでは重複しない"
// oracle = { type = "contract", ref = "https://github.com/natumekazuki/WithMate/issues/990" }
// fault = "Agent回答をユーザー入力の出所として保存する、同時にGUI回答を送る、結果不明を再送する"
// observable = "共通の受付結果と保存された親の来歴、Providerへの入力回数とTurn、GUIからの遅延回答拒否"
// observation_boundary = "public-boundary"
// scope = "SDK MCPとCLIから同じruntime、Codex質問の変換、実Storage Workerに到達。Provider送信応答はfixture"
// lifecycle = "permanent"
// impact = "回答が重複・消失するか、新しい作業のTurnに混入する"
// distinction = "元Turnと要求の両方を指定し、異なる入口で同じ応答待ちを奪い合う"
// @end-test-value
/** Codex の非同期質問を親の来歴付きの実入力で処理し、送達結果が不明でも再送しない。 */
test("live request answers retain the parent and original Codex Turn across GUI races and unknown delivery", async () => {
  const f = await fixture();
  const resume = deferred();
  const entered = deferred();
  try {
    const parent = await f.endpoint(f.parent);
    const turnId = await f.start();
    const nativeTurnId = f.live.get(f.child.id)!.turnId!;
    const input = f.runs.at(-1)!;
    /** Codex の実際の非同期質問の変換を通し、元の要求と待機結果を取得する。 */
    const ask = (id: string) => {
      const request = buildCodexAsyncQuestionRequest(
        {
          id,
          type: "agentMessage",
          delivery: "async",
          questions: [{ title: "Which format?" }],
        },
        nativeTurnId,
        (text) => text,
      )!;
      return {
        request,
        result: input.onElicitationRequest!(request, input.signal),
      };
    };
    const first = ask("first");
    const late = ask("late");
    const answer = {
      target: target(f.child),
      turnId,
      requestId: first.request.requestId,
      response: { action: "accept", content: { "question-1": "Text" } },
    };
    const guiResponse = {
      action: "accept" as const,
      content: { "question-1": "GUI" },
    };
    /** Provider の応答を止めたまま GUI が同じ入力待ちへ答える競合を発生させる。 */
    f.hooks.dispatch = async () => {
      entered.resolve();
      await resume.promise;
    };
    const answering = parent.call("mcp", "answer_live_request", answer);
    await Promise.race([
      entered.promise,
      answering.then((value) => {
        throw new Error(JSON.stringify(value));
      }),
    ]);
    assert.throws(
      () =>
        f.elicitations.resolveLiveElicitation(
          f.child.id,
          answer.requestId,
          guiResponse,
        ),
      /already being sent/,
    );
    const listing = await parent.call("cli", "list_live_requests", {
      target: answer.target,
    });
    assert.equal(listing.requests[0].state, "sending");
    assert.deepEqual(listing.requests[0].agentActions, []);
    assert.equal(listing.requests[1].requestId, late.request.requestId);
    assert.equal(listing.requests[1].state, "pending");
    assert.deepEqual(listing.requests[1].agentActions, ["cancel"]);
    resume.resolve();
    assert.equal((await answering).delivery, "confirmed");
    const after = await parent.call("mcp", "list_live_requests", {
      target: answer.target,
    });
    assert.equal(after.requests[0].requestId, late.request.requestId);
    assert.deepEqual(after.requests[0].agentActions, ["accept", "cancel"]);
    assert.deepEqual((await first.result).content, answer.response.content);
    assert.match(
      f.sent[0].userMessage,
      /【質問】\nWhich format\?\n【回答】\nText/,
    );
    assert.equal(f.sent[0].expectedTurnId, nativeTurnId);
    const stored = (await f.bundle.stores.session.getSession(
      f.child.id,
    ))!.messages.at(-1)!.turnInput!;
    assert.equal(stored.origin?.actorSessionId, f.parent.id);
    assert.equal(stored.turnId, turnId);
    assert.equal(stored.questionRequestId, answer.requestId);
    assert.equal(stored.state, "confirmed");

    const unknown = ask("unknown");
    /** 送出後の通信喪失を Provider の送信応答で再現する。 */
    f.hooks.dispatch = async () => {
      throw new Error("ACK lost");
    };
    const unknownInput = { ...answer, requestId: unknown.request.requestId };
    const failed = await parent.call(
      "cli",
      "answer_live_request",
      unknownInput,
    );
    assert.equal(failed.code, "SESSION_LIVE_REQUEST_DELIVERY_UNKNOWN");
    assert.equal(failed.effect, "unknown");
    assert.deepEqual(await unknown.result, { action: "cancel" });
    assert.throws(
      () =>
        f.elicitations.resolveLiveElicitation(
          f.child.id,
          unknownInput.requestId,
          guiResponse,
        ),
      /no longer exists/,
    );
    assert.equal(
      (await parent.call("mcp", "answer_live_request", unknownInput)).code,
      "SESSION_LIVE_REQUEST_UNAVAILABLE",
    );

    const guiUnknown = ask("gui-unknown");
    await assert.rejects(
      async () =>
        f.elicitations.resolveLiveElicitation(
          f.child.id,
          guiUnknown.request.requestId,
          guiResponse,
        ),
      { message: "ACK lost" },
    );
    assert.deepEqual(await guiUnknown.result, { action: "cancel" });
    assert.throws(
      () =>
        f.elicitations.resolveLiveElicitation(
          f.child.id,
          guiUnknown.request.requestId,
          guiResponse,
        ),
      /no longer exists/,
    );

    await f.finish();
    assert.deepEqual(await late.result, { action: "cancel" });
    assert.notEqual(await f.start(), turnId);
    assert.equal(
      (
        await parent.call("cli", "answer_live_request", {
          ...answer,
          requestId: late.request.requestId,
        })
      ).code,
      "SESSION_TURN_UNAVAILABLE",
    );
    assert.equal(f.sent.length, 3);
  } finally {
    resume.resolve();
    await setImmediate();
    await f.close();
  }
});

// @test-value v2
// kind = "contract"
// claim = "MCPとCLIの親Steerは同じ子Turnへ本文と実親来歴を保存し、pendingとconfirmed保存後それぞれ送信元無効化callbackを呼び、通常enqueueは次Turnを待ち保存設定を変えない"
// oracle = { type = "contract", ref = "https://github.com/natumekazuki/WithMate/issues/938; https://github.com/natumekazuki/WithMate/issues/966; docs/design/desktop-ui.md#turn-input-details; docs/design/session-run-lifecycle.md#bound-session-api" }
// fault = "pendingまたは確定後の通知を欠落させる、Steerを通常queueへ送る、来歴をGUI扱いする、確定追加入力を取得できない、進行中設定や保存設定を変更する"
// observable = "両入口の結果、実Workerの送信元・受信元読取と入力状態、Provider到達時および確定保存応答時からのruntime通知件数の増加と新規origin、Providerへのnative Turnと来歴、receipt状態とTurn設定"
// observation_boundary = "public-boundary"
// scope = "MCPとCLIの実HTTPからruntime・persistence・実Storage Workerまで。ProviderとcurrentTurn解決はfixture"
// lifecycle = "permanent"
// impact = "親の訂正が別作業へ届く、またはユーザーの発話と誤認される"
// distinction = "schema検査とruntime単体では両入口から永続化・履歴読取までの接続を検証できない"
// @end-test-value
/** CLI と MCP の親 Steer が指定 Turn へ来歴付きで届き、保留・確定の履歴更新を通知する一方、通常送信は実行設定を変えず次 Turn を待つ。 */
test("parent Steer preserves the exact Turn, attribution and settings through MCP and CLI", async () => {
  const f = await fixture();
  try {
    const parent = await f.endpoint(f.parent);
    const turnId = await f.start();
    const initial = captureSessionExecutionOptions(
      (await f.bundle.stores.session.getSession(f.child.id))!,
    );
    /** 送信元 Turn に属する Steer 履歴を MCP から取得し、状態変化を比較する。 */
    const outgoing = () =>
      parent.call("mcp", "list_sent_steers", {
        target: target(f.parent),
        messageSeqs: [],
        liveTurnIds: [String(f.source.id)],
      });
    const noticeCounts = { before: 0, pending: 0, settled: 0 };
    f.hooks.dispatch = async () => {
      const pending = await outgoing();
      assert.equal(pending.items.at(-1).state, "pending");
      assert.ok(
        f.sentInputChanges.length > noticeCounts.before,
        "This input must publish a pending notification before Provider dispatch.",
      );
      noticeCounts.pending = f.sentInputChanges.length;
      assert.equal(f.sentInputChanges.at(-1)?.actorSessionId, f.parent.id);
    };
    f.hooks.afterSettle = (state) => {
      assert.equal(state, "confirmed");
      noticeCounts.settled = f.sentInputChanges.length;
    };
    for (const transport of ["mcp", "cli"] as const) {
      assert.equal(
        (await parent.call(transport, "get", { target: target(f.child) }))
          .currentTurn.turnId,
        turnId,
      );
      const text = `B ${transport}: check loading before changing settings`;
      noticeCounts.before = f.sentInputChanges.length;
      noticeCounts.pending = noticeCounts.settled = 0;
      const response = await parent.call(transport, "steer", {
        target: target(f.child),
        turnId,
        message: text,
      });
      assert.equal(response.ok, true);
      assert.equal(response.result.outcome, "applied");
      assert.equal(response.result.turnId, turnId);
      const seq = response.result.messageSeq;
      const detail = await parent.call(transport, "get_execution_input", {
        target: target(f.child),
        turnId,
        seq,
      });
      assert.equal(detail.text, text);
      assert.equal(detail.turnId, turnId);
      assert.equal(detail.inputOrigin.operation, "steer");
      assert.equal(detail.inputOrigin.actorSessionId, f.parent.id);
      assert.equal(
        detail.inputOrigin.actorIncarnationId,
        f.parent.incarnationId,
      );
      assert.equal(detail.inputOrigin.actorTurnId, String(f.source.id));
      assert.equal(detail.inputOrigin.kind, "session");
      const sent = await outgoing();
      assert.deepEqual(
        [
          sent.items.at(-1).messageSeq,
          sent.items.at(-1).text,
          sent.items.at(-1).state,
        ],
        [seq, text, "confirmed"],
      );
      assert.deepEqual(sent.items.at(-1).target, target(f.child));
      assert.ok(
        noticeCounts.settled >= noticeCounts.pending &&
          noticeCounts.pending > noticeCounts.before,
      );
      const resultNotices = f.sentInputChanges.slice(noticeCounts.settled);
      assert.ok(
        resultNotices.length > 0,
        "Confirmed input must publish a new notification after its storage commit.",
      );
      for (const notice of resultNotices)
        assert.deepEqual(notice, detail.inputOrigin);
      const history = await parent.call(transport, "get_message", {
        target: target(f.child),
        seq,
      });
      assert.equal(history.speaker.kind, "agent");
      assert.equal(history.speaker.session.id, f.parent.id);
      assert.equal(f.sent.at(-1)!.expectedTurnId, "native-turn");
      const providerInputLines = f.sent.at(-1)!.userMessage.split("\n");
      for (const expectedLine of [
        "Sender: Session",
        `Session: ${JSON.stringify(f.parent.id)}`,
        `Incarnation: ${JSON.stringify(f.parent.incarnationId)}`,
        `Source Turn: ${JSON.stringify(String(f.source.id))}`,
        'Operation: "steer"',
      ]) {
        assert.ok(providerInputLines.includes(expectedLine), expectedLine);
      }
      assert.ok(f.sent.at(-1)!.userMessage.includes(text));
    }
    const inputs = await parent.call("cli", "list_execution_inputs", {
      target: target(f.child),
      turnId,
    });
    assert.deepEqual(
      inputs.items.map((item: { kind: string }) => item.kind),
      ["start", "additional", "additional"],
    );
    assert.equal(
      (
        await parent.call("mcp", "get_execution_input", {
          target: target(f.child),
          turnId,
          seq: inputs.items[0].seq,
        })
      ).text,
      "A",
    );
    const executions = await f.bundle.stores.execution.execute({
      target: target(f.child),
      operation: "list_executions",
      request: { target: target(f.child), kind: "turns" },
    });
    assert.ok(executions.ok);
    assert.equal(executions.total, 1);
    const queued = await parent.call("cli", "enqueue", {
      target: target(f.child),
      requestId: randomUUID(),
      message: "next Turn",
      model: "model",
      reasoningEffort: "high",
    });
    assert.equal(queued.receipt.state, "queued");
    assert.equal(f.sent.length, 2);
    assert.equal(f.runs.length, 1);
    assert.deepEqual(
      captureSessionExecutionOptions(
        (await f.bundle.stores.session.getSession(f.child.id))!,
      ),
      initial,
    );
    const execution = await parent.call("mcp", "get_execution", {
      target: target(f.child),
      turnId,
    });
    assert.deepEqual(
      [
        execution.executionSettings.model,
        execution.executionSettings.reasoningEffort,
        execution.executionSettings.approvalMode,
        execution.executionSettings.codexSandboxMode,
      ],
      ["model", "high", "on-request", "workspace-write"],
    );
    await f.finish();
    assert.equal((await outgoing()).items.length, 2);
    assert.equal(
      (
        await parent.call("cli", "list_execution_inputs", {
          target: target(f.child),
          turnId,
        })
      ).items.length,
      3,
    );
  } finally {
    await f.close();
  }
});

// @test-value v2
// kind = "contract"
// claim = "両入口のSteerは実直属親だけに許可し、旧世代・終了済Turn・非対応Providerを送信せず準備中の交代や失効も別Turnへ転送しない"
// oracle = { type = "contract", ref = "https://github.com/natumekazuki/WithMate/issues/938" }
// fault = "子・兄弟・祖父母・Auxiliaryを親扱いする、終了・交代・非対応や失効後にProviderへ送信する"
// observable = "両入口の拒否code/effectまたはnot-applied、Provider呼出数、子の保存入力件数"
// observation_boundary = "public-boundary"
// scope = "MCP/CLI→実認可・runtime、実Worker履歴、Provider/準備gateとAuxiliary metadataはfixture"
// lifecycle = "permanent"
// impact = "権限のないAgentや古い依頼が別作業の進行へ介入する"
// distinction = "正常系とschemaでは関係・世代・非同期Turn交代を検出できない"
// @end-test-value
/** 直属の Main 親以外、旧世代・旧 Turn、非対応プロバイダー、準備中に失効した要求を両入口で拒否し、プロバイダー送信や保存入力を残さない。 */
test("parent Steer rejects unrelated senders and never retargets stale or unsupported Turns", async () => {
  for (const provider of ["codex", "copilot", "claude", "opencode"]) {
    const f = await fixture(provider);
    try {
      const parent = await f.endpoint(f.parent),
        child = await f.endpoint(f.child),
        sibling = await f.endpoint(f.sibling);
      const turnId = await f.start();
      f.extra.push({
        ...resolveRelatedSessions([f.parent], [])[0],
        id: "aux",
        incarnationId: "aux-v1",
        kind: "auxiliary",
        role: "auxiliary",
        mainSessionId: f.parent.id,
        mainIncarnationId: f.parent.incarnationId!,
      });
      const aux = await f.endpoint(f.parent, {
        kind: "auxiliary",
        sessionId: "aux",
        incarnationId: "aux-v1",
        mainSessionId: f.parent.id,
        mainIncarnationId: f.parent.incarnationId!,
      });
      for (const transport of ["mcp", "cli"] as const) {
        for (const [sender, recipient] of [
          [child, f.parent],
          [sibling, f.child],
          [parent, f.grandchild],
          [aux, f.child],
        ] as const) {
          const response = await sender.call(transport, "steer", {
            target: target(recipient),
            turnId,
            message: "forbidden",
          });
          assert.equal(response.code, "SESSION_FORBIDDEN");
          assert.equal(response.effect, "none");
        }
        const replaced = await parent.call(transport, "steer", {
          target: { ...target(f.child), incarnationId: "old" },
          turnId,
          message: "old owner",
        });
        assert.equal(replaced.code, "SESSION_REPLACED");
        assert.equal(replaced.effect, "none");
        const notApplied = await parent.call(transport, "steer", {
          target: target(f.child),
          turnId: provider === "codex" ? "999999" : turnId,
          message: "not applicable",
        });
        assert.equal(notApplied.result.outcome, "not-applied");
      }
      if (provider === "codex") {
        const entered = deferred(),
          resume = deferred();
        f.hooks.preview = async () => {
          entered.resolve();
          await resume.promise;
        };
        const pending = parent.call("cli", "steer", {
          target: target(f.child),
          turnId,
          message: "race",
        });
        await entered.promise;
        await f.finish();
        resume.resolve();
        assert.equal((await pending).result.outcome, "not-applied");
        const nextId = await f.start();
        assert.notEqual(nextId, turnId);
        assert.equal(
          (
            await parent.call("cli", "steer", {
              target: target(f.child),
              turnId,
              message: "stale Turn",
            })
          ).result.outcome,
          "not-applied",
        );
        f.hooks.preview = async () => {
          parent.revoke();
        };
        assert.equal(
          (
            await parent.call("mcp", "steer", {
              target: target(f.child),
              turnId: nextId,
              message: "revoked",
            })
          ).result.outcome,
          "not-applied",
        );
      } else await f.finish();
      assert.equal(f.sent.length, 0);
      assert.ok(
        (await f.bundle.stores.session.getSession(f.child.id))!.messages.every(
          (message) => !message.turnInput,
        ),
      );
    } finally {
      await f.close();
    }
  }
});

// @test-value v2
// kind = "contract"
// claim = "親SteerのProvider結果不明は未送信と区別して受信元・送信元から取得でき、各結果の保存後に新しい無効化callbackを呼び、ACK喪失や終端競合でも自動再送しない"
// oracle = { type = "contract", ref = "https://github.com/natumekazuki/WithMate/issues/938; https://github.com/natumekazuki/WithMate/issues/966; docs/design/desktop-ui.md#turn-input-details" }
// fault = "pendingだけ通知して結果通知を欠落させる、送信後失敗をnot-appliedにする、確定保存を不明へ巻き戻す、未送信・不明を成功とする、終端が入力保存を追い越す"
// observable = "両入口のeffect/outcome、実Workerの保存stateとinputOrigin、結果保存応答時点以降のruntime通知件数の増加と新規origin、送信元projection、Provider回数、保存終端と入力本文"
// observation_boundary = "public-boundary"
// scope = "production runtime/persistenceと実Worker。Provider失敗、begin/confirm後ACKと終端のgateをfixture注入"
// lifecycle = "permanent"
// impact = "訂正の重複配送または適用済みと誤認したまま運用する"
// distinction = "通常Steer testは公開MCP/CLIの結果と保存された親来歴を照合しない"
// @end-test-value
/** 応答喪失と未送信を公開結果と送受信履歴で区別し、終端競合や確定応答の喪失でも確定入力を巻き戻さず自動再送しない。 */
test("parent Steer reports uncertain delivery and preserves confirmed input across terminal races", async () => {
  for (const mode of [
    "unknown",
    "not-sent",
    "confirm-lost",
    "terminal-race",
  ] as const) {
    const f = await fixture();
    try {
      const parent = await f.endpoint(f.parent);
      const turnId = await f.start();
      const noticeCounts = {
        before: f.sentInputChanges.length,
        settled: 0,
        state: "",
      };
      f.hooks.afterSettle = (state) => {
        noticeCounts.settled = f.sentInputChanges.length;
        noticeCounts.state = state;
      };
      if (mode === "unknown")
        f.hooks.dispatch = async () => {
          throw new Error("Provider response lost");
        };
      if (mode === "not-sent")
        f.hooks.afterBegin = async () => {
          parent.revoke();
        };
      if (mode === "confirm-lost")
        f.hooks.afterConfirm = async () => {
          throw new Error("Confirmation reply lost");
        };
      const dispatchEntered = deferred(),
        dispatchResume = deferred();
      if (mode === "terminal-race")
        f.hooks.dispatch = async () => {
          dispatchEntered.resolve();
          await dispatchResume.promise;
        };
      const pending = parent.call(
        mode === "unknown" || mode === "terminal-race" ? "cli" : "mcp",
        "steer",
        {
          target: target(f.child),
          turnId,
          message: "B",
        },
      );
      let finishing: Promise<void> | undefined;
      if (mode === "terminal-race") {
        await dispatchEntered.promise;
        finishing = f.finish();
        dispatchResume.resolve();
      }
      const response = await pending;
      const uncertain = mode === "unknown" || mode === "confirm-lost";
      assert.equal(response.ok, !uncertain);
      assert.equal(
        response.result.outcome,
        uncertain ? "unknown" : mode === "not-sent" ? "not-applied" : "applied",
      );
      if (uncertain) {
        assert.equal(response.code, "SESSION_STEER_UNKNOWN");
        assert.equal(response.effect, "unknown");
      }
      assert.equal(f.sent.length, mode === "not-sent" ? 0 : 1);
      await finishing;
      await f.finish();
      const reader = await f.endpoint(f.child);
      const inputState =
        mode === "unknown"
          ? "unresolved"
          : mode === "not-sent"
            ? "not-sent"
            : "confirmed";
      const inputs = await reader.call("cli", "list_execution_inputs", {
        target: target(f.child),
        turnId,
        state: inputState,
      });
      const additional = inputs.items.filter(
        (input: { kind: string }) => input.kind === "additional",
      );
      assert.equal(additional.length, 1);
      assert.equal(
        additional[0].state,
        mode === "unknown"
          ? "unknown"
          : mode === "not-sent"
            ? "not-sent"
            : "confirmed",
      );
      assert.equal(additional[0].inputOrigin.actorSessionId, f.parent.id);
      const outgoing = await f.bundle.stores.execution.execute({
        target: target(f.parent),
        operation: "list_sent_steers",
        request: {
          target: target(f.parent),
          messageSeqs: [],
          liveTurnIds: [String(f.source.id)],
        },
      });
      assert.ok(outgoing.ok);
      const projected =
        executionOperationResultSchemas.list_sent_steers.parse(outgoing);
      assert.deepEqual(
        projected.items.map((item) => [item.state, item.text, item.messageSeq]),
        [[additional[0].state, "B", additional[0].seq]],
      );
      assert.equal(
        noticeCounts.state,
        additional[0].state,
        "The baseline must follow the committed input state, including a lost confirmation reply.",
      );
      assert.ok(
        noticeCounts.settled > noticeCounts.before,
        "The pending notification must precede the result commit.",
      );
      const resultNotices = f.sentInputChanges.slice(noticeCounts.settled);
      assert.ok(
        resultNotices.length > 0,
        `${mode} must publish a new notification after the input state commit.`,
      );
      for (const notice of resultNotices)
        assert.deepEqual(notice, additional[0].inputOrigin);
      assert.equal(
        (
          await reader.call("mcp", "get_execution_input", {
            target: target(f.child),
            turnId,
            seq: additional[0].seq,
          })
        ).text,
        "B",
      );
      assert.deepEqual(
        (await f.bundle.stores.session.getSession(f.child.id))!.messages.map(
          (message) => message.text,
        ),
        ["A", "B", "done"],
      );
    } finally {
      await f.close();
    }
  }
});
