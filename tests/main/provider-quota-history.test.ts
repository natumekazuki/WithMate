import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import type { OpenCodeClient } from "@opencode/client";

import { MainObservabilityFacade } from "../../src-electron/app/main-observability-facade.js";
import { parseAntigravityQuota } from "../../src-electron/providers/antigravity/antigravity-quota.js";
import { projectClaudeQuotaObservation } from "../../src-electron/providers/claude/claude-quota-telemetry.js";
import { projectCodexQuotaObservation } from "../../src-electron/providers/codex/codex-quota-telemetry.js";
import {
  buildCopilotProviderQuotaTelemetry,
  readCopilotQuotaSnapshots,
} from "../../src-electron/providers/copilot/copilot-quota-telemetry.js";
import { OpenCodeAdapter } from "../../src-electron/providers/opencode/opencode-adapter.js";
import type { ProviderCodingAdapter } from "../../src-electron/providers/provider-runtime.js";
import { SessionObservabilityService } from "../../src-electron/session/session-observability-service.js";
import {
  APP_DATABASE_V6_FILENAME,
  CREATE_V6_SCHEMA_SQL,
} from "../../src-electron/storage/database-schema-v6.js";
import { createV6StorageWorkerBundle } from "../../src-electron/storage/storage-worker-bundle.js";
import { sessionOperatingPolicySuccessSchemas } from "../../src-shared/session/session-operating-policy.js";
import { createDefaultAppSettings } from "../../src-shared/settings/provider-settings-state.js";

/** 利用枠取得だけを担当するテスト用の ProviderCodingAdapter を組み立てる。 */
function createQuotaOnlyAdapter(
  implementation: Partial<
    Pick<
      ProviderCodingAdapter,
      "getProviderQuotaTelemetry" | "getProviderQuotaObservation"
    >
  >,
): ProviderCodingAdapter {
  return {
    /** 利用枠履歴テストではプロンプト合成を行わない。 */
    composePrompt() {
      throw new Error("not used");
    },
    /** 利用枠履歴テストでは個別スレッドを無効化しない。 */
    async invalidateSessionThread() {},
    /** 利用枠履歴テストでは全スレッドを無効化しない。 */
    async invalidateAllSessionThreads() {},
    /** 利用枠履歴テストではターンを実行しない。 */
    async runSessionTurn() {
      throw new Error("not used");
    },
    /** 指定がなければ getProviderQuotaObservation の公開投影を返す。 */
    getProviderQuotaTelemetry:
      implementation.getProviderQuotaTelemetry ??
      (async (input) =>
        (await implementation.getProviderQuotaObservation?.(input))
          ?.telemetry ?? null),
    ...(implementation.getProviderQuotaObservation
      ? {
          getProviderQuotaObservation:
            implementation.getProviderQuotaObservation,
        }
      : {}),
  };
}

/** 隔離された一時ディレクトリに V6 DB パスを用意し、終了時に削除する。 */
function createIsolatedDbPaths(t: test.TestContext): {
  userDataPath: string;
  dbPath: string;
} {
  const userDataPath = mkdtempSync(
    join(tmpdir(), "withmate-quota-history-test-"),
  );
  /** テスト完了後に隔離ディレクトリを削除する。 */
  t.after(() => {
    rmSync(userDataPath, { recursive: true, force: true });
  });
  return {
    userDataPath,
    dbPath: join(userDataPath, APP_DATABASE_V6_FILENAME),
  };
}

/** SQLite の null-prototype 行を通常のプレーンオブジェクト配列へ変換する。 */
function plainRows<T extends Record<string, unknown>>(rows: unknown[]): T[] {
  return rows.map((row) => ({ ...(row as T) }));
}

/** 履歴テーブル追加前の既存 V6 DB を再現し、既存の app_settings 行を残して起動更新を確認する。 */
test("既存 V6 DB への追加更新で既存設定を保ったまま provider_quota_history を追加できる", async (t) => {
  const { userDataPath, dbPath } = createIsolatedDbPaths(t);
  const setupDb = new DatabaseSync(dbPath);
  try {
    setupDb.exec("PRAGMA foreign_keys = ON;");
    for (const statement of CREATE_V6_SCHEMA_SQL) {
      if (statement.includes("provider_quota_history")) continue;
      setupDb.exec(statement);
    }
    setupDb
      .prepare(
        "INSERT INTO app_settings (setting_key, setting_value, updated_at) VALUES (?, ?, ?)",
      )
      .run("existing_key", "preserved_value", "2026-12-01T00:00:00.000Z");
  } finally {
    setupDb.close();
  }

  const worker = createV6StorageWorkerBundle({ dbPath, userDataPath });
  try {
    await worker.initialize();

    await worker.stores.providerQuotaHistory.recordObservation({
      providerId: "codex",
      observedAt: "2026-12-09T01:00:00.000Z",
      entries: [
        {
          metricKind: "rate_limit",
          quotaKey: "codex:primary",
          quotaLabel: "Codex",
          planType: "pro",
          usedPercentage: 12,
          windowDurationMinutes: 300,
          resetAt: "2026-12-09T06:00:00.000Z",
        },
      ],
    });
  } finally {
    await worker.client.close();
  }

  const readDb = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const setting = readDb
      .prepare("SELECT setting_value FROM app_settings WHERE setting_key = ?")
      .get("existing_key") as { setting_value: string } | undefined;
    assert.equal(setting?.setting_value, "preserved_value");

    const rows = plainRows<{
      provider_id: string;
      quota_key: string;
      plan_type: string | null;
      used_percentage: number | null;
    }>(
      readDb
        .prepare(
          "SELECT provider_id, quota_key, plan_type, used_percentage FROM provider_quota_history",
        )
        .all(),
    );
    assert.deepEqual(rows, [
      {
        provider_id: "codex",
        quota_key: "codex:primary",
        plan_type: "pro",
        used_percentage: 12,
      },
    ]);
  } finally {
    readDb.close();
  }
});

// @test-value v2
// kind = "contract"
// claim = "全Providerの成功観測だけがStorage Worker経由でSQLiteに記録され、失敗・未取得・状態変更と区別しつつSQLで推移を比較できる"
// oracle = { type = "contract", ref = "docs/design/provider-usage-telemetry.md" }
// fault = "loading/error/unsupported/clearを保存する、同一値の連続実測を間引く、planTypeを推定または公開schemaへ漏らす、push/pull経路を落とす"
// observable = "隔離V6 DBのprovider_quota_history行、公開telemetryのstrict schema検証、推移SQLの集計結果"
// observation_boundary = "public-boundary"
// scope = "全Providerの成功観測からSessionObservabilityService・MainObservabilityFacade・Storage Worker・SQLite履歴まで"
// lifecycle = "permanent"
// impact = "契約最適化の履歴欠落や偽データ混入、または既存公開APIの契約破壊を招く"
// distinction = "単体関数テストではObservabilityのpush/pull/error境界・Worker永続化・SQLite制約とSQL推移照会の一貫性を検証できない"
// @end-test-value
/** 隔離 DB と実 Storage Worker を使い、全 Provider の成功観測・失敗除外・公開契約・SQL 推移照会を検証する。 */
test("全 Provider の成功観測を隔離 DB へ記録し、失敗・未取得と区別して SQL で推移を比較できる", async (t) => {
  const { userDataPath, dbPath } = createIsolatedDbPaths(t);
  const worker = createV6StorageWorkerBundle({ dbPath, userDataPath });
  const changedEvents: Array<{ providerId: string; status: string | null }> =
    [];
  const service = new SessionObservabilityService({
    /** 公開通知の履歴を追い、状態変更と履歴保存が分離されていることを確認する。 */
    onProviderQuotaTelemetryChanged: (providerId, telemetry) => {
      changedEvents.push({
        providerId,
        status: telemetry ? (telemetry.status ?? "ready-implicit") : null,
      });
    },
    /** 成功した実測だけを実 Storage Worker の履歴ストアへ永続化する。 */
    onProviderQuotaObserved: (observation) =>
      worker.stores.providerQuotaHistory.recordObservation(observation),
    /** コンテキスト通知はこのテストでは扱わない。 */
    onSessionContextTelemetryChanged: () => {},
    /** ライブ実行通知はこのテストでは扱わない。 */
    onLiveSessionRunChanged: () => {},
  });

  try {
    await worker.initialize();
    t.mock.timers.enable({
      apis: ["Date"],
      now: Date.parse("2026-12-09T00:00:00.000Z"),
    });

    let codexStep = 0;
    const codexAdapter = createQuotaOnlyAdapter({
      /** 複数時刻の推移・同一値の連続実測・プラン変更・エラーを再現する。 */
      async getProviderQuotaObservation(input) {
        codexStep += 1;
        if (codexStep === 1) {
          return projectCodexQuotaObservation(
            {
              rateLimitsByLimitId: {
                codex: {
                  limitId: "codex",
                  limitName: "Codex",
                  planType: "plus",
                  primary: {
                    usedPercent: 15,
                    windowDurationMins: 300,
                    resetsAt: Date.parse("2026-12-09T05:00:00.000Z") / 1000,
                  },
                  secondary: {
                    usedPercent: 40,
                    windowDurationMins: 10080,
                    resetsAt: Date.parse("2026-12-14T00:00:00.000Z") / 1000,
                  },
                },
                extra: {
                  limitId: "extra",
                  planType: null,
                  primary: { usedPercent: 5, windowDurationMins: 300 },
                },
              },
            },
            input.providerId,
          );
        }
        if (codexStep === 2) {
          // 値が変化していない連続実測でも間引かずに履歴へ残ることを確認する。
          return projectCodexQuotaObservation(
            {
              rateLimitsByLimitId: {
                codex: {
                  limitId: "codex",
                  limitName: "Codex",
                  planType: "plus",
                  primary: {
                    usedPercent: 15,
                    windowDurationMins: 300,
                    resetsAt: Date.parse("2026-12-09T05:00:00.000Z") / 1000,
                  },
                  secondary: {
                    usedPercent: 40,
                    windowDurationMins: 10080,
                    resetsAt: Date.parse("2026-12-14T00:00:00.000Z") / 1000,
                  },
                },
              },
            },
            input.providerId,
          );
        }
        if (codexStep === 3) {
          throw new Error("Codex quota temporarily unavailable");
        }
        return projectCodexQuotaObservation(
          {
            rateLimitsByLimitId: {
              codex: {
                limitId: "codex",
                limitName: "Codex",
                planType: "pro",
                primary: {
                  usedPercent: 62.5,
                  windowDurationMins: 300,
                  resetsAt: Date.parse("2026-12-09T05:00:00.000Z") / 1000,
                },
                secondary: {
                  usedPercent: 58,
                  windowDurationMins: 10080,
                  resetsAt: Date.parse("2026-12-14T00:00:00.000Z") / 1000,
                },
              },
            },
          },
          input.providerId,
        );
      },
    });

    let claudeStep = 0;
    const claudeAdapter = createQuotaOnlyAdapter({
      /** 初回は subscription_type 付きの実測、2回目は rate_limits_available: false の未対応を返す。 */
      async getProviderQuotaObservation() {
        claudeStep += 1;
        if (claudeStep === 1) {
          return projectClaudeQuotaObservation({
            subscription_type: "max",
            rate_limits_available: true,
            rate_limits: {
              five_hour: {
                utilization: 28,
                resets_at: "2026-12-09T05:00:00Z",
              },
              seven_day: {
                utilization: 54,
                resets_at: "2026-12-15T00:00:00Z",
              },
            },
          });
        }
        return projectClaudeQuotaObservation({
          subscription_type: null,
          rate_limits_available: false,
          rate_limits: null,
        });
      },
    });

    let copilotPullCalls = 0;
    const copilotAdapter = createQuotaOnlyAdapter({
      /** Copilot の pull 経路でプレミアムリクエストと無制限枠を返す。 */
      async getProviderQuotaTelemetry(input) {
        copilotPullCalls += 1;
        return buildCopilotProviderQuotaTelemetry(
          input.providerId,
          {
            premium_interactions: {
              entitlementRequests: 300,
              usedRequests: copilotPullCalls === 1 ? 120.5 : 150,
              remainingPercentage: copilotPullCalls === 1 ? 0.598 : 50,
              overage: 0,
              overageAllowedWithExhaustedQuota: true,
              resetDate: "2027-01-01T00:00:00.000Z",
            },
            chat: {
              entitlementRequests: -1,
              usedRequests: 42,
              remainingPercentage: copilotPullCalls === 1 ? 100 : NaN,
              overage: 0,
              overageAllowedWithExhaustedQuota: false,
            },
          },
          new Date().toISOString(),
        );
      },
    });

    let openCodeHasGo = true;
    const openCodeAdapter = new OpenCodeAdapter({
      /** 実 OpenCodeAdapter の Go 枠投影と枠なし（null）を試験用 transport で切り替える。 */
      createTransport: () => ({
        /** Go 枠あり・なしを切り替えられる最小クライアントを返す。 */
        start: async () =>
          ({
            experimental: {
              usage: {
                /** 現在の試験フラグに応じて OpenCode Go 枠または枠なしを返す。 */
                limits: async () => ({
                  location: { directory: process.cwd() },
                  data: openCodeHasGo
                    ? {
                        workspace: {
                          id: "ws-private-ignored",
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
                        budgets: [
                          { id: "console-budget", spent: 10, limit: 50 },
                        ],
                      }
                    : null,
                }),
              },
            },
          }) as unknown as OpenCodeClient,
        /** 外部プロセスがないため終了処理は不要。 */
        close: async () => {},
        /** 終了待機は即時完了する。 */
        whenClosed: () => Promise.resolve(),
      }),
    });

    const antigravityAdapter = createQuotaOnlyAdapter({
      /** Antigravity の構造化 /usage 応答をそのまま投影して返す。 */
      async getProviderQuotaTelemetry() {
        return parseAntigravityQuota(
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
        );
      },
    });

    const adapters: Record<string, ProviderCodingAdapter> = {
      codex: codexAdapter,
      claude: claudeAdapter,
      copilot: copilotAdapter,
      opencode: openCodeAdapter,
      antigravity: antigravityAdapter,
    };
    const settings = createDefaultAppSettings();
    const facade = new MainObservabilityFacade({
      /** テスト用の実観測サービスを返す。 */
      getSessionObservabilityService: () => service,
      /** 既定のアプリ設定を返す。 */
      getAppSettings: () => settings,
      /** 対象プロバイダーに対応するアダプターを返す。 */
      getProviderCodingAdapter: (providerId) => adapters[providerId]!,
      providerQuotaStaleTtlMs: 60_000,
    });

    // t = 00:00Z: 全プロバイダーの初回成功観測（Codex, Claude, Copilot pull, OpenCode Go, Antigravity）
    await facade.refreshProviderQuotaTelemetry("codex");
    await facade.refreshProviderQuotaTelemetry("claude");
    await facade.getOrRefreshProviderQuotaTelemetry("copilot");
    await facade.refreshProviderQuotaTelemetry("opencode");
    await facade.refreshProviderQuotaTelemetry("antigravity");

    // キャッシュヒット時は新しい観測を追加しない。
    await facade.getOrRefreshProviderQuotaTelemetry("copilot");
    assert.equal(copilotPullCalls, 1);

    // 公開投影に内部フィールド（planType 等）が混ざっていないことを strict schema で検証する。
    const publicProviders = (
      ["codex", "copilot", "claude", "opencode", "antigravity"] as const
    ).map((provider) => ({
      provider,
      telemetry: facade.getProviderQuotaTelemetry(provider),
    }));
    assert.doesNotThrow(() =>
      sessionOperatingPolicySuccessSchemas.get_provider_quota.parse({
        ok: true,
        providers: publicProviders,
      }),
    );

    // t = 00:02Z: Codex 同一値の連続実測（間引かない）+ Copilot Main push（オフセット付き時刻 → UTC 正規化）
    t.mock.timers.tick(2 * 60 * 1000);
    await facade.refreshProviderQuotaTelemetry("codex");
    const mainPushTelemetry = buildCopilotProviderQuotaTelemetry(
      "copilot",
      readCopilotQuotaSnapshots({
        quotaSnapshots: {
          premium_interactions: {
            entitlementRequests: 300,
            usedRequests: 132.5,
            remainingPercentage: 55.83,
            overage: 0,
            overageAllowedWithExhaustedQuota: true,
            resetDate: "2027-01-01T09:00:00+09:00",
          },
        },
      }),
      "2026-12-09T09:02:00+09:00",
    );
    assert.ok(mainPushTelemetry);
    facade.setProviderQuotaTelemetry("copilot", mainPushTelemetry);

    // t = 00:04Z: Codex 失敗（前回値の error 再通知は保存しない）、Claude/OpenCode 未対応（保存しない）、
    // Copilot Auxiliary push と pull の両経路を記録する。
    t.mock.timers.tick(2 * 60 * 1000);
    await assert.rejects(
      facade.refreshProviderQuotaTelemetry("codex"),
      /temporarily unavailable/,
    );
    assert.equal(facade.getProviderQuotaTelemetry("codex")?.status, "error");
    await facade.refreshProviderQuotaTelemetry("claude");
    assert.equal(
      facade.getProviderQuotaTelemetry("claude")?.status,
      "unsupported",
    );
    openCodeHasGo = false;
    await facade.refreshProviderQuotaTelemetry("opencode");
    assert.equal(
      facade.getProviderQuotaTelemetry("opencode")?.status,
      "unsupported",
    );

    const auxPushTelemetry = buildCopilotProviderQuotaTelemetry(
      "copilot",
      readCopilotQuotaSnapshots({
        quotaSnapshots: {
          premium_interactions: {
            entitlementRequests: 300,
            usedRequests: 141,
            remainingPercentage: 53,
            overage: 0,
            overageAllowedWithExhaustedQuota: true,
            resetDate: "2027-01-01T00:00:00.000Z",
          },
        },
      }),
      "2026-12-09T00:04:00.000Z",
    );
    assert.ok(auxPushTelemetry);
    facade.setProviderQuotaTelemetry("copilot", auxPushTelemetry);

    // t = 00:10Z: Codex の再試行成功（planType が plus → pro へ変化）+ Copilot pull 2回目 + clear は履歴を増やさない
    t.mock.timers.tick(6 * 60 * 1000);
    await facade.refreshProviderQuotaTelemetry("codex");
    await facade.getOrRefreshProviderQuotaTelemetry("copilot");
    facade.clearProviderQuotaTelemetry("codex");
    assert.equal(facade.getProviderQuotaTelemetry("codex"), null);

    // clear 後に遅延解決した旧取得は履歴にもキャッシュにも反映しない。
    let resolveStale!: (value: typeof auxPushTelemetry) => void;
    const stalePromise = service.refreshProviderQuotaTelemetry(
      "copilot",
      () =>
        new Promise((resolve) => {
          resolveStale = resolve;
        }),
    );
    await Promise.resolve();
    service.clearProviderQuotaTelemetry("copilot");
    resolveStale(auxPushTelemetry);
    assert.equal(await stalePromise, null);

    await service.waitForProviderQuotaRefreshes();
  } finally {
    service.dispose();
    t.mock.timers.reset();
    await worker.client.close();
  }

  // 状態変更通知には loading/error/unsupported/null が流れているが、履歴には成功実測だけが入る。
  assert.ok(changedEvents.some((event) => event.status === "loading"));
  assert.ok(changedEvents.some((event) => event.status === "error"));
  assert.ok(changedEvents.some((event) => event.status === "unsupported"));
  assert.ok(changedEvents.some((event) => event.status === null));

  const readDb = new DatabaseSync(dbPath, { readOnly: true });
  try {
    // SQL 1: Codex 主要枠の時系列推移（間引きなしの同値連続と前回差分・プラン変化を直接比較）
    const codexTrend = plainRows<{
      observed_at: string;
      provider_id: string;
      quota_key: string;
      plan_type: string | null;
      used_percentage: number;
      delta_used_percentage: number | null;
      window_duration_minutes: number | null;
      reset_at: string | null;
    }>(
      readDb
        .prepare(
          `
        SELECT
          observed_at,
          provider_id,
          quota_key,
          plan_type,
          used_percentage,
          used_percentage - LAG(used_percentage) OVER (
            PARTITION BY provider_id, quota_key
            ORDER BY observed_at, id
          ) AS delta_used_percentage,
          window_duration_minutes,
          reset_at
        FROM provider_quota_history
        WHERE provider_id = 'codex' AND quota_key = 'codex:primary'
        ORDER BY observed_at, id
      `,
        )
        .all(),
    );
    assert.deepEqual(codexTrend, [
      {
        observed_at: "2026-12-09T00:00:00.000Z",
        provider_id: "codex",
        quota_key: "codex:primary",
        plan_type: "plus",
        used_percentage: 15,
        delta_used_percentage: null,
        window_duration_minutes: 300,
        reset_at: "2026-12-09T05:00:00.000Z",
      },
      {
        observed_at: "2026-12-09T00:02:00.000Z",
        provider_id: "codex",
        quota_key: "codex:primary",
        plan_type: "plus",
        used_percentage: 15,
        delta_used_percentage: 0,
        window_duration_minutes: 300,
        reset_at: "2026-12-09T05:00:00.000Z",
      },
      {
        observed_at: "2026-12-09T00:10:00.000Z",
        provider_id: "codex",
        quota_key: "codex:primary",
        plan_type: "pro",
        used_percentage: 62.5,
        delta_used_percentage: 47.5,
        window_duration_minutes: 300,
        reset_at: "2026-12-09T05:00:00.000Z",
      },
    ]);

    // SQL 2: Copilot の pull / Main push / Aux push / pull の推移（UTC 正規化・件数・残率）
    const copilotTrend = plainRows<{
      observed_at: string;
      quota_key: string;
      plan_type: string | null;
      entitlement_requests: number;
      used_requests: number;
      remaining_percentage: number | null;
      overage: number;
      overage_allowed_with_exhausted_quota: number;
      reset_at: string | null;
    }>(
      readDb
        .prepare(
          `
        SELECT
          observed_at,
          quota_key,
          plan_type,
          entitlement_requests,
          used_requests,
          remaining_percentage,
          overage,
          overage_allowed_with_exhausted_quota,
          reset_at
        FROM provider_quota_history
        WHERE provider_id = 'copilot' AND quota_key = 'premium_interactions'
        ORDER BY observed_at, id
      `,
        )
        .all(),
    );
    assert.deepEqual(copilotTrend, [
      {
        observed_at: "2026-12-09T00:00:00.000Z",
        quota_key: "premium_interactions",
        plan_type: null,
        entitlement_requests: 300,
        used_requests: 120.5,
        remaining_percentage: 59.8,
        overage: 0,
        overage_allowed_with_exhausted_quota: 1,
        reset_at: "2027-01-01T00:00:00.000Z",
      },
      {
        observed_at: "2026-12-09T00:02:00.000Z",
        quota_key: "premium_interactions",
        plan_type: null,
        entitlement_requests: 300,
        used_requests: 132.5,
        remaining_percentage: 55.83,
        overage: 0,
        overage_allowed_with_exhausted_quota: 1,
        reset_at: "2027-01-01T00:00:00.000Z",
      },
      {
        observed_at: "2026-12-09T00:04:00.000Z",
        quota_key: "premium_interactions",
        plan_type: null,
        entitlement_requests: 300,
        used_requests: 141,
        remaining_percentage: 53,
        overage: 0,
        overage_allowed_with_exhausted_quota: 1,
        reset_at: "2027-01-01T00:00:00.000Z",
      },
      {
        observed_at: "2026-12-09T00:10:00.000Z",
        quota_key: "premium_interactions",
        plan_type: null,
        entitlement_requests: 300,
        used_requests: 150,
        remaining_percentage: 50,
        overage: 0,
        overage_allowed_with_exhausted_quota: 1,
        reset_at: "2027-01-01T00:00:00.000Z",
      },
    ]);

    // 非有限の残率（NaN）が 0 ではなく NULL として記録され、無制限枠の -1 も保持される。
    const copilotChat = plainRows<{
      entitlement_requests: number;
      used_requests: number;
      remaining_percentage: number | null;
    }>(
      readDb
        .prepare(
          `
        SELECT entitlement_requests, used_requests, remaining_percentage
        FROM provider_quota_history
        WHERE provider_id = 'copilot' AND quota_key = 'chat'
        ORDER BY observed_at, id
      `,
        )
        .all(),
    );
    assert.deepEqual(copilotChat, [
      {
        entitlement_requests: -1,
        used_requests: 42,
        remaining_percentage: 100,
      },
      {
        entitlement_requests: -1,
        used_requests: 42,
        remaining_percentage: null,
      },
    ]);

    // SQL 3: 全 Provider の枠・プラン・reset サイクル別のピーク比較
    const summaryByCycle = plainRows<{
      provider_id: string;
      quota_key: string;
      metric_kind: string;
      plan_type: string | null;
      window_duration_minutes: number | null;
      reset_at: string | null;
      sample_count: number;
      peak_used_percentage: number | null;
      peak_used_requests: number | null;
      min_remaining_percentage: number | null;
    }>(
      readDb
        .prepare(
          `
        SELECT
          provider_id,
          quota_key,
          metric_kind,
          plan_type,
          window_duration_minutes,
          reset_at,
          COUNT(*) AS sample_count,
          MAX(used_percentage) AS peak_used_percentage,
          MAX(used_requests) AS peak_used_requests,
          MIN(remaining_percentage) AS min_remaining_percentage
        FROM provider_quota_history
        GROUP BY
          provider_id,
          quota_key,
          metric_kind,
          plan_type,
          window_duration_minutes,
          reset_at
        ORDER BY provider_id, quota_key, plan_type
      `,
        )
        .all(),
    );

    // 各 Provider の期待枠が漏れなく、未対応・失敗が混ざっていないことを確認する。
    assert.deepEqual(
      summaryByCycle.map((row) => ({
        provider: row.provider_id,
        quotaKey: row.quota_key,
        planType: row.plan_type,
        samples: row.sample_count,
        windowMins: row.window_duration_minutes,
        peakUsedPct: row.peak_used_percentage,
        peakUsedReq: row.peak_used_requests,
        resetAt: row.reset_at,
      })),
      [
        {
          provider: "antigravity",
          quotaKey: "gemini-5h",
          planType: null,
          samples: 1,
          windowMins: 300,
          peakUsedPct: 37.5,
          peakUsedReq: null,
          resetAt: "2026-12-09T05:00:00.000Z",
        },
        {
          provider: "antigravity",
          quotaKey: "gemini-weekly",
          planType: null,
          samples: 1,
          windowMins: 10080,
          peakUsedPct: 0,
          peakUsedReq: null,
          resetAt: null,
        },
        {
          provider: "claude",
          quotaKey: "five_hour",
          planType: "max",
          samples: 1,
          windowMins: 300,
          peakUsedPct: 28,
          peakUsedReq: null,
          resetAt: "2026-12-09T05:00:00.000Z",
        },
        {
          provider: "claude",
          quotaKey: "seven_day",
          planType: "max",
          samples: 1,
          windowMins: 10080,
          peakUsedPct: 54,
          peakUsedReq: null,
          resetAt: "2026-12-15T00:00:00.000Z",
        },
        {
          provider: "codex",
          quotaKey: "codex:primary",
          planType: "plus",
          samples: 2,
          windowMins: 300,
          peakUsedPct: 15,
          peakUsedReq: null,
          resetAt: "2026-12-09T05:00:00.000Z",
        },
        {
          provider: "codex",
          quotaKey: "codex:primary",
          planType: "pro",
          samples: 1,
          windowMins: 300,
          peakUsedPct: 62.5,
          peakUsedReq: null,
          resetAt: "2026-12-09T05:00:00.000Z",
        },
        {
          provider: "codex",
          quotaKey: "codex:secondary",
          planType: "plus",
          samples: 2,
          windowMins: 10080,
          peakUsedPct: 40,
          peakUsedReq: null,
          resetAt: "2026-12-14T00:00:00.000Z",
        },
        {
          provider: "codex",
          quotaKey: "codex:secondary",
          planType: "pro",
          samples: 1,
          windowMins: 10080,
          peakUsedPct: 58,
          peakUsedReq: null,
          resetAt: "2026-12-14T00:00:00.000Z",
        },
        {
          provider: "codex",
          quotaKey: "extra:primary",
          planType: null,
          samples: 1,
          windowMins: 300,
          peakUsedPct: 5,
          peakUsedReq: null,
          resetAt: null,
        },
        {
          provider: "copilot",
          quotaKey: "chat",
          planType: null,
          samples: 2,
          windowMins: null,
          peakUsedPct: null,
          peakUsedReq: 42,
          resetAt: null,
        },
        {
          provider: "copilot",
          quotaKey: "premium_interactions",
          planType: null,
          samples: 4,
          windowMins: null,
          peakUsedPct: null,
          peakUsedReq: 150,
          resetAt: "2027-01-01T00:00:00.000Z",
        },
        {
          provider: "opencode",
          quotaKey: "monthly",
          planType: null,
          samples: 1,
          windowMins: null,
          peakUsedPct: 70,
          peakUsedReq: null,
          resetAt: "2027-01-01T00:00:00.000Z",
        },
        {
          provider: "opencode",
          quotaKey: "rolling",
          planType: null,
          samples: 1,
          windowMins: 300,
          peakUsedPct: 20,
          peakUsedReq: null,
          resetAt: "2026-12-09T05:00:00.000Z",
        },
        {
          provider: "opencode",
          quotaKey: "weekly",
          planType: null,
          samples: 1,
          windowMins: 10080,
          peakUsedPct: 45,
          peakUsedReq: null,
          resetAt: "2026-12-14T00:00:00.000Z",
        },
      ],
    );
  } finally {
    readDb.close();
  }
});
