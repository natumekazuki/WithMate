import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import type { CopilotClient, SessionEvent } from "@github/copilot-sdk";
import type { OpenCodeClient } from "@opencode/client";

import { MainObservabilityFacade } from "../../src-electron/app/main-observability-facade.js";
import { buildRateLimitObservationResult } from "../../src-electron/provider-usage/provider-quota-observation.js";
import { parseAntigravityQuota } from "../../src-electron/providers/antigravity/antigravity-quota.js";
import { projectClaudeQuotaObservation } from "../../src-electron/providers/claude/claude-quota-telemetry.js";
import { projectCodexQuotaObservation } from "../../src-electron/providers/codex/codex-quota-telemetry.js";
import { CopilotAdapter } from "../../src-electron/providers/copilot/copilot-adapter.js";
import type { CopilotSessionQuotaObservationEvent } from "../../src-electron/providers/copilot/copilot-quota-telemetry.js";
import { OpenCodeAdapter } from "../../src-electron/providers/opencode/opencode-adapter.js";
import type { ProviderCodingAdapter } from "../../src-electron/providers/provider-runtime.js";
import { SessionObservabilityService } from "../../src-electron/session/session-observability-service.js";
import {
  APP_DATABASE_V6_FILENAME,
  CREATE_V6_SCHEMA_SQL,
} from "../../src-electron/storage/database-schema-v6.js";
import { StorageWorkerGenerationError } from "../../src-electron/storage/storage-worker-client.js";
import { createV6StorageWorkerBundle } from "../../src-electron/storage/storage-worker-bundle.js";
import { sessionOperatingPolicySuccessSchemas } from "../../src-shared/session/session-operating-policy.js";
import { buildNewSession } from "../../src-shared/session/session-state.js";
import { DEFAULT_APPROVAL_MODE } from "../../src-shared/settings/approval-mode.js";
import { createDefaultAppSettings } from "../../src-shared/settings/provider-settings-state.js";

/** SQLite の null-prototype 行を通常のオブジェクト配列へ揃える。 */
function plainRows<T extends Record<string, unknown>>(rows: unknown[]): T[] {
  return rows.map((row) => ({ ...(row as T) }));
}

/** 隔離された一時ディレクトリに V6 DB パスを用意し、終了時に片付ける。 */
function createIsolatedDb(t: test.TestContext): {
  userDataPath: string;
  dbPath: string;
} {
  const userDataPath = mkdtempSync(
    join(tmpdir(), "withmate-quota-history-test-"),
  );
  /** テスト終了後に隔離ディレクトリを削除する。 */
  t.after(() => rmSync(userDataPath, { recursive: true, force: true }));
  return { userDataPath, dbPath: join(userDataPath, APP_DATABASE_V6_FILENAME) };
}

/** 利用枠取得だけを行う最小の ProviderCodingAdapter を作る。 */
function createQuotaAdapter(
  getProviderQuotaTelemetry: ProviderCodingAdapter["getProviderQuotaTelemetry"],
): ProviderCodingAdapter {
  return {
    /** 利用枠テストではプロンプト合成を使わない。 */
    composePrompt() {
      throw new Error("not used");
    },
    /** 利用枠テストではスレッド無効化を行わない。 */
    async invalidateSessionThread() {},
    /** 利用枠テストでは一括無効化を行わない。 */
    async invalidateAllSessionThreads() {},
    /** 利用枠テストではターンを実行しない。 */
    async runSessionTurn() {
      throw new Error("not used");
    },
    getProviderQuotaTelemetry,
  };
}

/** 固定 Copilot SDK 1.0.34 の session.quota_observation イベントを簡潔に組み立てる。 */
function copilotQuotaEvent(
  observation: CopilotSessionQuotaObservationEvent["data"]["observation"],
): CopilotSessionQuotaObservationEvent {
  return {
    id: `evt-${observation.quotaId}`,
    parentId: null,
    ephemeral: true,
    timestamp: "2026-12-09T00:02:00.000Z",
    type: "session.quota_observation",
    data: { observation },
  };
}

/** 既存 V6 DB への非破壊追加と、閉じた Storage Worker 世代からの書き込み拒否を検証する。 */
test("既存 V6 DB へ非破壊で履歴テーブルを追加し、閉じた世代の書き込みを拒否する", async (t) => {
  const { userDataPath, dbPath } = createIsolatedDb(t);
  const setupDb = new DatabaseSync(dbPath);
  try {
    setupDb.exec("PRAGMA foreign_keys = ON;");
    for (const statement of CREATE_V6_SCHEMA_SQL) {
      if (!statement.includes("provider_quota_history")) {
        setupDb.exec(statement);
      }
    }
    setupDb
      .prepare(
        "INSERT INTO app_settings (setting_key, setting_value, updated_at) VALUES (?, ?, ?)",
      )
      .run("existing_key", "preserved", "2026-12-01T00:00:00.000Z");
  } finally {
    setupDb.close();
  }

  const worker = createV6StorageWorkerBundle({ dbPath, userDataPath });
  const sample = {
    providerId: "codex",
    observedAt: "2026-12-09T01:00:00.000Z",
    entries: [
      {
        metricKind: "rate_limit" as const,
        quotaKey: "codex:primary",
        quotaLabel: "Codex",
        unit: null,
        planType: "pro",
        usedPercentage: 12,
        windowDurationMinutes: 300,
        resetAt: "2026-12-09T06:00:00.000Z",
      },
    ],
  };
  try {
    await worker.initialize();
    await worker.stores.providerQuotaHistory.recordObservation(sample);
  } finally {
    await worker.client.close();
  }

  await assert.rejects(
    worker.stores.providerQuotaHistory.recordObservation(sample),
    StorageWorkerGenerationError,
  );

  const readDb = new DatabaseSync(dbPath, { readOnly: true });
  try {
    assert.equal(
      (
        readDb
          .prepare(
            "SELECT setting_value FROM app_settings WHERE setting_key = ?",
          )
          .get("existing_key") as { setting_value: string } | undefined
      )?.setting_value,
      "preserved",
    );
    assert.equal(
      (
        readDb
          .prepare("SELECT COUNT(*) AS count FROM provider_quota_history")
          .get() as { count: number }
      ).count,
      1,
    );
  } finally {
    readDb.close();
  }
});

// @test-value v2
// kind = "contract"
// claim = "全5 Provider の本番入口から隔離 SQLite へ成功観測だけを記録し、Copilot の百分率・欠測/0/false・実測なしイベント除外・失敗時の非再保存と SQL 推移比較を保証する"
// oracle = { type = "contract", ref = "docs/design/provider-usage-telemetry.md" }
// fault = "0.5%/1% を 50%/100% へ誤変換する、欠測を 0/false に埋める、admission-only や失敗前回値を保存する、公開 API へ内部欄を漏らす"
// observable = "隔離 V6 DB の provider_quota_history 行、strict 公開 schema 検証、推移 SQL の実行結果"
// observation_boundary = "public-boundary"
// scope = "5 Provider アダプタ・SessionObservabilityService・MainObservabilityFacade・Storage Worker・SQLite 履歴"
// lifecycle = "permanent"
// impact = "契約最適化の履歴歪み、偽の実測混入、または既存公開 API 破壊を招く"
// distinction = "単体関数テストでは実 Copilot イベント経路・Observability 状態境界・Storage Worker 永続化・SQL 制約の接続を検証できない"
// @end-test-value
/** 5 Provider の本番入口を通して隔離 SQLite へ記録し、境界値・非実測除外・公開契約・SQL 推移を検証する。 */
test("全 5 Provider の本番入口から成功実測だけを隔離 SQLite へ記録し SQL で推移を比較できる", async (t) => {
  const { userDataPath, dbPath } = createIsolatedDb(t);
  const worker = createV6StorageWorkerBundle({ dbPath, userDataPath });
  const service = new SessionObservabilityService({
    /** テスト内では Window 配信を行わない。 */
    onProviderQuotaTelemetryChanged: () => {},
    /** 成功観測だけを実 Storage Worker 経由で SQLite へ記録する。 */
    onProviderQuotaObserved: (observation) =>
      worker.stores.providerQuotaHistory.recordObservation(observation),
    /** コンテキスト通知は対象外。 */
    onSessionContextTelemetryChanged: () => {},
    /** ライブ状態通知は対象外。 */
    onLiveSessionRunChanged: () => {},
  });

  const copilotListeners = new Set<(event: SessionEvent) => void>();
  let emitOnSend: (() => void) | null = null;
  let copilotPullCall = 0;
  const copilotAdapter = new CopilotAdapter({
    /** 実 SDK の代わりに session.quota_observation 配信と rpc.account.getQuota を供給する。 */
    createClient: () =>
      ({
        /** クライアント起動は即時完了する。 */
        start: async () => {},
        /** クライアント停止は即時完了する。 */
        stop: async () => {},
        rpc: {
          account: {
            /** 1回目は小さい百分率 1% と実測 0/false、2回目は欠測 NULL と実測 0 を返す。 */
            getQuota: async () => ({
              quotaSnapshots:
                ++copilotPullCall === 1
                  ? {
                      premium_interactions: {
                        isUnlimitedEntitlement: false,
                        entitlementRequests: 300,
                        usedRequests: 297,
                        usageAllowedWithExhaustedQuota: false,
                        remainingPercentage: 1,
                        overage: 0,
                        overageAllowedWithExhaustedQuota: false,
                        resetDate: "2027-01-01T00:00:00.000Z",
                      },
                    }
                  : {
                      chat: {
                        isUnlimitedEntitlement: true,
                        entitlementRequests: -1,
                        usedRequests: 0,
                        usageAllowedWithExhaustedQuota: true,
                        remainingPercentage: Number.NaN,
                        overage: undefined as unknown as number,
                        overageAllowedWithExhaustedQuota:
                          undefined as unknown as boolean,
                      },
                    },
            }),
          },
        },
        /** Main/Aux 共通の session.on 経路へテストイベントを流せるセッションを返す。 */
        createSession: async () => ({
          sessionId: "copilot-session-1",
          rpc: {
            eventLog: {
              /** 購読登録を受け入れる。 */
              registerInterest: async ({
                eventType,
              }: {
                eventType: string;
              }) => ({ handle: eventType }),
              /** 購読解除を受け入れる。 */
              releaseInterest: async () => ({}),
            },
          },
          /** アダプターのイベント購読を登録する。 */
          on: (listener: (event: SessionEvent) => void) => {
            copilotListeners.add(listener);
            return () => copilotListeners.delete(listener);
          },
          /** Turn 送信時に登録済みイベント列を順番に emit する。 */
          send: async () => emitOnSend?.(),
        }),
      }) as unknown as CopilotClient,
  });

  let codexCall = 0;
  let claudeCall = 0;
  let openCodeHasGo = true;
  const openCodeAdapter = new OpenCodeAdapter({
    /** 実 OpenCodeAdapter で Go 枠あり・枠なしを切り替える。 */
    createTransport: () => ({
      /** Go 枠を返す最小クライアントを返す。 */
      start: async () =>
        ({
          experimental: {
            usage: {
              /** Go 枠あり・なしを返す。 */
              limits: async () => ({
                location: { directory: process.cwd() },
                data: openCodeHasGo
                  ? {
                      workspace: {
                        id: "ws-ignored",
                        usageURL: "https://example.invalid/usage",
                      },
                      go: {
                        rolling: {
                          percent: 20,
                          limited: false,
                          resetsAt: Date.parse("2026-12-09T05:00:00.000Z"),
                        },
                        weekly: {
                          percent: 45,
                          limited: false,
                          resetsAt: Date.parse("2026-12-14T00:00:00.000Z"),
                        },
                        monthly: {
                          percent: 70,
                          limited: false,
                          resetsAt: Date.parse("2027-01-01T00:00:00.000Z"),
                        },
                      },
                      budgets: [{ id: "ignored", spent: 10, limit: 50 }],
                    }
                  : null,
              }),
            },
          },
        }) as unknown as OpenCodeClient,
      /** 外部プロセスはないため何もしない。 */
      close: async () => {},
      /** 終了待機は即時完了する。 */
      whenClosed: () => Promise.resolve(),
    }),
  });

  const adapters: Record<string, ProviderCodingAdapter> = {
    codex: createQuotaAdapter(async ({ providerId }) => {
      if (++codexCall === 3) throw new Error("codex transient error");
      return projectCodexQuotaObservation(
        {
          rateLimitsByLimitId: {
            codex: {
              limitId: "codex",
              limitName: "Codex",
              planType: codexCall <= 2 ? "plus" : "pro",
              primary: {
                usedPercent: codexCall <= 2 ? 15 : 62.5,
                windowDurationMins: 300,
                resetsAt: Date.parse("2026-12-09T05:00:00.000Z") / 1000,
              },
            },
            ...(codexCall === 1
              ? {
                  extra: {
                    limitId: "extra",
                    planType: { unknown: true },
                    primary: { usedPercent: 0, windowDurationMins: 300 },
                  },
                }
              : {}),
          },
        },
        providerId,
      );
    }),
    claude: createQuotaAdapter(async () =>
      projectClaudeQuotaObservation(
        ++claudeCall === 1
          ? {
              subscription_type: "max",
              rate_limits_available: true,
              rate_limits: {
                five_hour: {
                  utilization: 28,
                  resets_at: "2026-12-09T05:00:00Z",
                },
              },
            }
          : {
              subscription_type: null,
              rate_limits_available: false,
              rate_limits: null,
            },
      ),
    ),
    copilot: copilotAdapter,
    opencode: openCodeAdapter,
    antigravity: createQuotaAdapter(async () =>
      buildRateLimitObservationResult(
        parseAntigravityQuota(
          {
            status: "SUCCESS",
            command: {
              name: "usage",
              data: {
                groups: [
                  {
                    name: "Gemini Models",
                    buckets: [
                      {
                        id: "gemini-5h",
                        name: "Five Hour Limit Remaining",
                        window: "5h",
                        remaining_fraction: 0.625,
                        reset_time: "2026-12-09T05:00:00+00:00",
                      },
                      {
                        id: "gemini-weekly",
                        name: "Weekly Limit Remaining",
                        window: "weekly",
                        remaining_fraction: 1,
                        reset_time: "1970-01-01T00:00:00Z",
                      },
                    ],
                  },
                ],
              },
            },
          },
          new Date().toISOString(),
        ),
        { providerId: "antigravity" },
      ),
    ),
  };

  const settings = createDefaultAppSettings();
  const facade = new MainObservabilityFacade({
    /** テスト用の実観測サービスを返す。 */
    getSessionObservabilityService: () => service,
    /** 既定設定を返す。 */
    getAppSettings: () => settings,
    /** 対象プロバイダーのアダプターを返す。 */
    getProviderCodingAdapter: (id) => adapters[id]!,
    providerQuotaStaleTtlMs: 60_000,
  });

  try {
    await worker.initialize();
    t.mock.timers.enable({
      apis: ["Date"],
      now: Date.parse("2026-12-09T00:00:00.000Z"),
    });

    // t = 00:00Z: 全 5 Provider の初回成功観測と strict 公開契約の確認
    await facade.refreshProviderQuotaTelemetry("codex");
    await facade.refreshProviderQuotaTelemetry("claude");
    await facade.getOrRefreshProviderQuotaTelemetry("copilot");
    await facade.refreshProviderQuotaTelemetry("opencode");
    await facade.refreshProviderQuotaTelemetry("antigravity");
    assert.doesNotThrow(() =>
      sessionOperatingPolicySuccessSchemas.get_provider_quota.parse({
        ok: true,
        providers: (
          ["codex", "copilot", "claude", "opencode", "antigravity"] as const
        ).map((provider) => ({
          provider,
          telemetry: facade.getProviderQuotaTelemetry(provider),
        })),
      }),
    );

    // t = 00:02Z: Codex 同値連続実測 ＋ Copilot 実 runSessionTurn の push イベント群
    t.mock.timers.tick(2 * 60 * 1000);
    await facade.refreshProviderQuotaTelemetry("codex");

    const copilotProvider = {
      id: "copilot",
      kind: "copilot" as const,
      label: "Copilot",
    };
    const sampleBudget = {
      entitlement: 300,
      consumed: 298.5,
      overage: 0,
      overageAllowedWhenExhausted: false,
      remainingPercentage: 0.5,
      resetAtEpochMs: Date.parse("2027-01-01T00:00:00.000Z"),
      unlimited: false,
      usageAllowedWhenExhausted: false,
    };
    /** 登録済み Copilot リスナーへテスト用セッションイベントを配信する。 */
    const emit = (event: SessionEvent) => {
      for (const listener of copilotListeners) listener(event);
    };
    emitOnSend = () => {
      // 実測なし・別経路・別提供元イベント（すべて 0 行で無視されるべき）
      for (const ignored of [
        {
          id: "evt-usage",
          parentId: null,
          timestamp: "2026-12-09T00:02:00.000Z",
          type: "assistant.usage",
          data: { model: "gpt-4.1", inputTokens: 100, outputTokens: 20 },
        } as SessionEvent,
        copilotQuotaEvent({
          provider: copilotProvider,
          quotaId: "admission_only",
          accessState: "allowed",
          capacityState: "available",
          acquisitionStatus: "succeeded",
          observationKind: "admission_state",
          quantityKind: "none",
          unit: "unknown",
          hasQuota: true,
        }),
        copilotQuotaEvent({
          provider: copilotProvider,
          quotaId: "advisory_only",
          accessState: "allowed",
          capacityState: "available",
          acquisitionStatus: "succeeded",
          quantityKind: "advisory_balance",
          entitledQuantity: 300,
          availableQuantity: 100,
          unit: "requests",
        }),
        copilotQuotaEvent({
          provider: copilotProvider,
          quotaId: "failed_reading",
          accessState: "unavailable",
          capacityState: "unavailable",
          acquisitionStatus: "failed",
          quantityKind: "authoritative_budget",
          unit: "requests",
          budgetMetadata: sampleBudget,
        }),
        copilotQuotaEvent({
          provider: { id: "m365-loki", kind: "loki", label: "M365" },
          quotaId: "loki_credits",
          accessState: "allowed",
          capacityState: "available",
          acquisitionStatus: "succeeded",
          quantityKind: "authoritative_budget",
          unit: "ai_credits",
          budgetMetadata: sampleBudget,
        }),
      ]) {
        emit(ignored);
      }
      // 権威ある契約枠実測（小さい百分率 0.5%、実測 0/false、オフセット付き observedAt）
      emit(
        copilotQuotaEvent({
          provider: copilotProvider,
          quotaId: "copilot_premium_requests",
          compatibilityKey: "premium_interactions",
          accessState: "allowed",
          capacityState: "available",
          acquisitionStatus: "succeeded",
          observationKind: "account_snapshot",
          quantityKind: "authoritative_budget",
          observedAt: "2026-12-09T09:02:00+09:00",
          unit: "requests",
          budgetMetadata: sampleBudget,
        }),
      );
      emit({
        id: "evt-idle",
        parentId: null,
        timestamp: "2026-12-09T00:02:01.000Z",
        type: "session.idle",
        data: {},
      } as SessionEvent);
    };
    await copilotAdapter.runSessionTurn({
      session: buildNewSession({
        provider: "copilot",
        taskTitle: "copilot-quota",
        workspaceLabel: "workspace",
        workspacePath: userDataPath,
        branch: "main",
        characterId: "char-a",
        character: "A",
        characterIconPath: "",
        characterThemeColors: { main: "#6f8cff", sub: "#6fb8c7" },
        model: "gpt-4.1",
        reasoningEffort: "",
        approvalMode: DEFAULT_APPROVAL_MODE,
      }),
      executionOptions: {
        model: "gpt-4.1",
        reasoningEffort: "",
        approvalMode: DEFAULT_APPROVAL_MODE,
        codexSandboxMode: "workspace-write",
        codexSpeed: "standard",
        codexReviewer: "user",
        customAgentName: "",
      },
      providerCatalog: {
        id: "copilot",
        label: "Copilot",
        defaultModelId: "gpt-4.1",
        defaultReasoningEffort: "",
        models: [{ id: "gpt-4.1", label: "GPT-4.1", reasoningEfforts: [] }],
      },
      userMessage: "check",
      appSettings: settings,
      attachments: [],
      agentRuntimeBinding: {
        bindingId: "quota-test-binding",
        bindingReference: "quota-test-ref",
        providerId: "copilot",
        executionGeneration: "quota-test-gen",
        transport: "env",
        expiresAt: null,
        runtimeOwner: {
          applicationInstanceId: "quota-test-app",
          runtimeGenerationId: "quota-test-runtime",
        },
      },
      /** 本番の Main/Aux ランタイムと同じく facade.setProviderQuotaTelemetry へ渡す。 */
      onProviderQuotaTelemetry: (result) => {
        const id = result.telemetry?.provider ?? result.observation?.providerId;
        if (id) facade.setProviderQuotaTelemetry(id, result);
      },
    });
    assert.equal(
      facade.getProviderQuotaTelemetry("copilot")?.snapshots[0]
        ?.remainingPercentage,
      0.5,
    );

    // t = 00:04Z: 失敗（前回値再通知）と unsupported は非保存、Copilot pull 2回目は欠測 NULL を記録
    t.mock.timers.tick(2 * 60 * 1000);
    await assert.rejects(
      facade.refreshProviderQuotaTelemetry("codex"),
      /transient error/,
    );
    assert.equal(facade.getProviderQuotaTelemetry("codex")?.status, "error");
    await facade.refreshProviderQuotaTelemetry("claude");
    openCodeHasGo = false;
    await facade.refreshProviderQuotaTelemetry("opencode");
    await facade.getOrRefreshProviderQuotaTelemetry("copilot");

    // t = 00:10Z: Codex 復帰（planType: pro）＋ clear は履歴を増やさない
    t.mock.timers.tick(6 * 60 * 1000);
    await facade.refreshProviderQuotaTelemetry("codex");
    facade.clearProviderQuotaTelemetry("codex");
    await service.waitForProviderQuotaRefreshes();
  } finally {
    service.dispose();
    t.mock.timers.reset();
    await worker.client.close();
  }

  const readDb = new DatabaseSync(dbPath, { readOnly: true });
  try {
    assert.deepEqual(
      plainRows(
        readDb
          .prepare(
            `SELECT observed_at, plan_type, used_percentage,
              used_percentage - LAG(used_percentage) OVER (ORDER BY observed_at, id) AS delta
             FROM provider_quota_history
             WHERE provider_id = 'codex' AND quota_key = 'codex:primary'
             ORDER BY observed_at, id`,
          )
          .all(),
      ),
      [
        {
          observed_at: "2026-12-09T00:00:00.000Z",
          plan_type: "plus",
          used_percentage: 15,
          delta: null,
        },
        {
          observed_at: "2026-12-09T00:02:00.000Z",
          plan_type: "plus",
          used_percentage: 15,
          delta: 0,
        },
        {
          observed_at: "2026-12-09T00:10:00.000Z",
          plan_type: "pro",
          used_percentage: 62.5,
          delta: 47.5,
        },
      ],
    );

    assert.deepEqual(
      plainRows(
        readDb
          .prepare(
            `SELECT observed_at, quota_key, unit, entitlement_requests, used_requests,
              remaining_percentage, overage, overage_allowed_with_exhausted_quota, reset_at
             FROM provider_quota_history
             WHERE provider_id = 'copilot'
             ORDER BY observed_at, id`,
          )
          .all(),
      ),
      [
        {
          observed_at: "2026-12-09T00:00:00.000Z",
          quota_key: "premium_interactions",
          unit: null,
          entitlement_requests: 300,
          used_requests: 297,
          remaining_percentage: 1,
          overage: 0,
          overage_allowed_with_exhausted_quota: 0,
          reset_at: "2027-01-01T00:00:00.000Z",
        },
        {
          observed_at: "2026-12-09T00:02:00.000Z",
          quota_key: "copilot_premium_requests",
          unit: "requests",
          entitlement_requests: 300,
          used_requests: 298.5,
          remaining_percentage: 0.5,
          overage: 0,
          overage_allowed_with_exhausted_quota: 0,
          reset_at: "2027-01-01T00:00:00.000Z",
        },
        {
          observed_at: "2026-12-09T00:04:00.000Z",
          quota_key: "chat",
          unit: null,
          entitlement_requests: -1,
          used_requests: 0,
          remaining_percentage: null,
          overage: null,
          overage_allowed_with_exhausted_quota: null,
          reset_at: null,
        },
      ],
    );

    assert.deepEqual(
      plainRows(
        readDb
          .prepare(
            `SELECT provider_id, quota_key, plan_type, COUNT(*) AS samples,
              MAX(used_percentage) AS peak_used_pct, MAX(used_requests) AS peak_used_req
             FROM provider_quota_history
             GROUP BY provider_id, quota_key, plan_type
             ORDER BY provider_id, quota_key, plan_type`,
          )
          .all(),
      ),
      [
        {
          provider_id: "antigravity",
          quota_key: "gemini-5h",
          plan_type: null,
          samples: 1,
          peak_used_pct: 37.5,
          peak_used_req: null,
        },
        {
          provider_id: "antigravity",
          quota_key: "gemini-weekly",
          plan_type: null,
          samples: 1,
          peak_used_pct: 0,
          peak_used_req: null,
        },
        {
          provider_id: "claude",
          quota_key: "five_hour",
          plan_type: "max",
          samples: 1,
          peak_used_pct: 28,
          peak_used_req: null,
        },
        {
          provider_id: "codex",
          quota_key: "codex:primary",
          plan_type: "plus",
          samples: 2,
          peak_used_pct: 15,
          peak_used_req: null,
        },
        {
          provider_id: "codex",
          quota_key: "codex:primary",
          plan_type: "pro",
          samples: 1,
          peak_used_pct: 62.5,
          peak_used_req: null,
        },
        {
          provider_id: "codex",
          quota_key: "extra:primary",
          plan_type: null,
          samples: 1,
          peak_used_pct: 0,
          peak_used_req: null,
        },
        {
          provider_id: "copilot",
          quota_key: "chat",
          plan_type: null,
          samples: 1,
          peak_used_pct: null,
          peak_used_req: 0,
        },
        {
          provider_id: "copilot",
          quota_key: "copilot_premium_requests",
          plan_type: null,
          samples: 1,
          peak_used_pct: null,
          peak_used_req: 298.5,
        },
        {
          provider_id: "copilot",
          quota_key: "premium_interactions",
          plan_type: null,
          samples: 1,
          peak_used_pct: null,
          peak_used_req: 297,
        },
        {
          provider_id: "opencode",
          quota_key: "monthly",
          plan_type: null,
          samples: 1,
          peak_used_pct: 70,
          peak_used_req: null,
        },
        {
          provider_id: "opencode",
          quota_key: "rolling",
          plan_type: null,
          samples: 1,
          peak_used_pct: 20,
          peak_used_req: null,
        },
        {
          provider_id: "opencode",
          quota_key: "weekly",
          plan_type: null,
          samples: 1,
          peak_used_pct: 45,
          peak_used_req: null,
        },
      ],
    );
  } finally {
    readDb.close();
  }
});
