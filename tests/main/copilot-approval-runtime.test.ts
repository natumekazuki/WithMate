import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import { it } from "node:test";
import {
  CopilotSession,
  type CopilotClient,
  type PermissionRequestedData,
  type SessionConfig,
  type SessionEvent,
} from "@github/copilot-sdk";
import { CopilotAdapter } from "../../src-electron/providers/copilot/copilot-adapter.js";
import { SessionApprovalService } from "../../src-electron/session/session-approval-service.js";
import { buildNewSession } from "../../src-shared/session/session-state.js";
import { captureSessionExecutionOptions } from "../../src-shared/session/session-execution-options.js";
import type { LiveSessionRunState } from "../../src-shared/session/runtime-state.js";
import type { ModelCatalogProvider } from "../../src-shared/settings/model-catalog.js";
import { normalizeAppSettings } from "../../src-shared/settings/provider-settings-state.js";
import { SessionRuntimeFixture } from "./session-runtime-fixture.js";

/** SDKの保留中権限要求への応答を、送信先Session ID付きで捕捉するための型。 */
type PermissionWire = Parameters<
  CopilotSession["rpc"]["permissions"]["handlePendingPermissionRequest"]
>[0] & { sessionId: string };
/** 実SDKに合成RPCを接続し、承認の表示・判断・SDK応答を観測する。 */
function createCopilotReadRuntime(workspacePath: string) {
  const catalog: ModelCatalogProvider = {
    id: "copilot",
    label: "Copilot",
    defaultModelId: "gpt-4.1",
    defaultReasoningEffort: "high",
    models: [{ id: "gpt-4.1", label: "GPT-4.1", reasoningEfforts: ["high"] }],
  };
  let stored = buildNewSession({
    provider: "copilot",
    model: "gpt-4.1",
    reasoningEffort: "high",
    approvalMode: "on-request",
    taskTitle: "Copilot read fixture",
    workspaceLabel: "fixture",
    workspacePath,
    branch: "fixture",
    characterId: "fixture",
    character: "Fixture",
    characterIconPath: "",
    characterThemeColors: { main: "#000000", sub: "#ffffff" },
  });
  let live: LiveSessionRunState | null = null;
  let turn = 0;
  let eventId = 0;
  let session: CopilotSession;
  const published = Promise.withResolvers<string>();
  const publishedIds: string[] = [];
  const notifications: string[] = [];
  const outbound = Promise.withResolvers<PermissionWire>();
  const sent = Promise.withResolvers<void>();
  /** 連番IDを割り振った合成通知を、実SDK Sessionのイベントディスパッチャーへ渡す。 */
  const emit = <E extends SessionEvent["type"]>(
    type: E,
    data: Extract<SessionEvent, { type: E }>["data"],
  ) => {
    // バージョンを固定した SDK の実際のイベントディスパッチャーを通じて、サーバー通知を配信する。
    Reflect.get(session, "_dispatchEvent").call(session, {
      type,
      data,
      id: `event-${++eventId}`,
      parentId: null,
      timestamp: "2026-01-01T00:00:00Z",
    });
  };
  const wire = {
    /** 送信の開始と保留権限への応答を捕捉し、想定外のSDKリクエストをテスト失敗にする。 */
    async sendRequest(method: string, payload: unknown) {
      switch (method) {
        case "session.send":
          sent.resolve();
          return { messageId: "synthetic-input" };
        case "session.eventLog.registerInterest":
          return { handle: "synthetic-interest" };
        case "session.eventLog.releaseInterest":
          return {};
        case "session.detach":
          return { success: true };
        case "session.abort":
          emit("session.idle", {});
          return {};
        case "session.permissions.handlePendingPermissionRequest":
          outbound.resolve(payload as PermissionWire);
          return { success: true };
        default:
          throw new Error(`Unexpected synthetic native request: ${method}`);
      }
    },
  };
  /** 接続せずに実SDK Sessionを構築し、アダプターが渡した権限ハンドラーを登録する。 */
  const createSession = async (config: SessionConfig) => {
    // パッケージのコンストラクターと設定登録は、通常 `CopilotClient` が呼ぶ内部メソッドである。
    // ここでは通信経路もプロセスも初期化しない。
    session = Reflect.construct(CopilotSession, [
      "synthetic-native-session",
      wire,
    ]);
    Reflect.get(session, "registerPermissionHandler").call(
      session,
      config.onPermissionRequest,
    );
    return session;
  };
  const adapter = new CopilotAdapter({
    /** 合成通信を使うSDK Sessionを返すスタブクライアントを供給する。 */
    createClient: () =>
      ({
        createSession,
        /** スタブクライアントの停止では実プロセスを扱わず、エラーを返さない。 */
        stop: async () => [],
      }) as unknown as CopilotClient,
  });
  const approvals = new SessionApprovalService({
    /** 進行中の状態を更新し、新たに公開された承認要求IDだけを記録する。 */
    updateLiveSessionRun: (_sessionId, update) => {
      if (!live) return null;
      const previousId = live.approvalRequest?.requestId;
      live = update(live);
      const id = live.approvalRequest?.requestId;
      if (id && id !== previousId) publishedIds.push(id);
      return live;
    },
    /** 承認通知のIDを記録し、手動判断可能な時点を待機側へ伝える。 */
    notifyApproval: (_sessionId, requestId) => {
      notifications.push(requestId);
      published.resolve(requestId);
    },
  });
  const runtime = new SessionRuntimeFixture({
    /** Fixtureに保持しているSessionをランタイムから読み出せるようにする。 */
    getSession: () => stored,
    /** 更新されたSessionを次の読込に使えるようメモリに保持する。 */
    upsertSession: (next) => (stored = next),
    /** 合成ターンに連番IDを付けて入力フィールドを保持する。 */
    createSessionTurn: (data) => ({ id: ++turn, ...data }),
    /** 承認経路の検証ではターン更新を外部へ永続化しない。 */
    updateSessionTurn() {},
    /** Copilotを有効化する。 */
    getAppSettings: () =>
      normalizeAppSettings({
        codingProviderSettings: { copilot: { enabled: true } },
      }),
    /** 合成通知を受ける実Copilotアダプターをランタイムへ渡す。 */
    getProviderCodingAdapter: () => adapter,
    /** 固定モデルを含むカタログと、その中のCopilot定義を返す。 */
    resolveProviderCatalog: () => ({
      snapshot: { revision: 1, providers: [catalog] },
      provider: catalog,
    }),
    /** 添付のない合成メッセージ向けに空のプレビュー結果を返す。 */
    resolveComposerPreview: async () => ({ attachments: [], errors: [] }),
    /** 実外部資格情報を使わず、合成ターン専用のランタイム結び付けを返す。 */
    beginProviderAgentRuntimeTurn: () => ({
      handle: "synthetic-handle",
      binding: {
        bindingId: "synthetic-binding",
        bindingReference: "synthetic-capability",
        providerId: "copilot",
        executionGeneration: "synthetic-generation",
        transport: "env",
        expiresAt: null,
      },
    }),
    /** ランタイムから通知された進行状態をFixtureへ反映する。 */
    setLiveSessionRun: (_id, next) => {
      live = next;
    },
    /** 承認要求が公開中か確認できるよう、現在保持する進行状態を返す。 */
    getLiveSessionRun: () => live,
    /** ランタイムを実承認サービスの決着待ちへつなぐ。 */
    waitForApprovalDecision: (...args) =>
      approvals.waitForLiveApprovalDecision(...args),
    /** 承認経路と無関係な追加質問にはキャンセルを返す。 */
    waitForElicitationResponse: () => ({ action: "cancel" }),
    /** このフィクスチャでは利用枠の測定値を保存しない。 */
    setProviderQuotaTelemetry() {},
    /** コンテキストの測定値は合成権限通知の結果に使わないため保存しない。 */
    setSessionContextTelemetry() {},
    /** 利用枠のバックグラウンド更新は起動しない。 */
    scheduleProviderQuotaTelemetryRefresh() {},
    /** スレッド無効化を実Copilotアダプターへ委譲する。 */
    invalidateProviderSessionThread: (_provider, id) =>
      adapter.invalidateSessionThread(id),
    /** 外部Windowへの進行状態配信は行わず、Fixtureの状態を直接観測する。 */
    broadcastLiveSessionRun() {},
    /** 汎用の承認解決通知では状態を変えず、手動判断を実承認サービスに任せる。 */
    resolvePendingApprovalRequest() {},
    /** 追加入力が発生しない経路なので質問の解決通知は記録しない。 */
    resolvePendingElicitationRequest() {},
  });

  return {
    /** テスト側に現在の承認欄を含む進行状態を公開する。 */
    live: () => live,
    publishedIds,
    notifications,
    pending: published.promise,
    outbound: outbound.promise,
    /** 公開された要求IDを使い、同じSessionの保留承認を手動で確定する。 */
    manual: (requestId: string, decision: "approve" | "deny") =>
      approvals.resolveLiveApproval(stored.id, requestId, decision),
    /** 保存した実行オプションを使って、合成Readの依頼でターンを開始する。 */
    start: () =>
      runtime.runSessionTurn(stored.id, {
        userMessage: "Read the synthetic fixture",
        executionOptions: captureSessionExecutionOptions(stored),
      }),
    /** SDKへの入力送信まで待ってから、権限要求を実SDK Sessionへ配信する。 */
    async request(data: PermissionRequestedData) {
      await sent.promise;
      emit("permission.requested", data);
    },
    /** SDK Sessionをidleにし、ランタイムのターンを完了させる。 */
    finish: () => emit("session.idle", {}),
    /** 承認待ちを解消し、SDK Sessionとキャッシュ済みスレッドを片付ける。 */
    async cleanup() {
      approvals.reset();
      if (session) emit("session.idle", {});
      await adapter.invalidateAllSessionThreads();
    },
  };
}

// @test-value v2
// kind = "contract"
// claim = "Copilotの通常ReadとGUIでの確認を区別し、実際のユーザー判断だけを人の応答としてSDKへ返す"
// oracle = { type = "contract", ref = "docs/design/provider-adapter.md: CopilotAdapterのon-requestとSDK応答" }
// fault = "通常ReadまでGUI確認に回す、またはユーザー判断をSDKの人の応答に写さない"
// observable = "live承認欄と公開通知hook、SDKのpending permission RPC本文"
// observation_boundary = "consumer"
// scope = "合成native通知から固定SDK、CopilotAdapter、SessionRuntime、実承認キューを経由してSDK応答まで"
// lifecycle = "permanent"
// distinction = "callback単体ではSDKによる出所転送や、実Turnでの手動公開を観測できない"
// @end-test-value
/** 確認が必要なReadだけをGUIへ公開し、手動判断をSDKへ返す。 */
it(
  "Copilotの合成Readは実SDKと共通runtimeを通り決着主体を維持する",
  { timeout: 10_000 },
  async (t) => {
    const root = path.resolve("synthetic-copilot-approval-workspace");
    t.mock.method(os, "homedir", () => root);
    const read = {
      kind: "read",
      path: path.join(root, "synthetic.txt"),
      intention: "Read one fixture",
    } as const;
    const explicit = {
      status: "completed",
      recommendation: "requireApproval",
    } as const;
    for (const scenario of [
      {
        label: "ordinary classification",
        native: { permissionRequest: read },
        expected: "approve-once",
      },
      {
        label: "explicit SDK approval",
        manual: "approve",
        expected: "approve-once",
        source: "human_response",
      },
      {
        label: "managed User",
        native: { promptRequest: { ...read, managedApprovalRequired: true } },
        manual: "deny",
        expected: "reject",
        source: "human_response",
      },
    ] as const) {
      const f = createCopilotReadRuntime(root);
      const run = f.start();
      try {
        const data: PermissionRequestedData = {
          requestId: "synthetic-read-request",
          permissionRequest: read,
          ...(scenario.label === "ordinary classification"
            ? {}
            : { promptRequest: read, assistedApprovalAssessment: explicit }),
          ...("native" in scenario ? scenario.native : {}),
        };
        await f.request(data);
        const manualDecision =
          "manual" in scenario ? scenario.manual : undefined;
        const expectedPublications: string[] = [];
        if (manualDecision !== undefined) {
          const requestId = await f.pending;
          expectedPublications.push(requestId);
          assert.equal(f.live()?.approvalRequest?.requestId, requestId);
          f.manual(requestId, manualDecision);
        }
        const response = await f.outbound;
        assert.equal(
          response.sessionId,
          "synthetic-native-session",
          scenario.label,
        );
        assert.equal(response.requestId, data.requestId, scenario.label);
        assert.deepEqual(
          response.result,
          { kind: scenario.expected },
          scenario.label,
        );
        assert.equal(
          response.decisionContext?.source,
          "source" in scenario ? scenario.source : undefined,
          scenario.label,
        );
        assert.deepEqual(f.publishedIds, expectedPublications, scenario.label);
        assert.deepEqual(f.notifications, expectedPublications, scenario.label);
        assert.equal(f.live()?.approvalRequest, null);
        f.finish();
        assert.equal((await run).runState, "idle");
      } finally {
        await f.cleanup();
      }
    }
  },
);
