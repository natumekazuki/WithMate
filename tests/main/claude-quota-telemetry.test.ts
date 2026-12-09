import assert from "node:assert/strict";
import { it } from "node:test";
import {
  projectClaudeQuotaObservation,
  projectClaudeQuotaTelemetry,
} from "../../src-electron/providers/claude/claude-quota-telemetry.js";
import { sessionOperatingPolicySuccessSchemas } from "../../src-shared/session/session-operating-policy.js";

// @test-value v2
// kind = "contract"
// claim = "Claudeの既知利用窓とモデル窓を0..100の使用率として投影し、null resetを捏造しない"
// oracle = { type = "contract", ref = "docs/design/provider-usage-telemetry.md" }
// fault = "窓を落とす、使用率を逆転する、または不明resetを補完する"
// observable = "projectClaudeQuotaTelemetryのrateLimitsとstatus"
// observation_boundary = "component-behavior"
// scope = "Claude control usage projection"
// lifecycle = "permanent"
// distinction = "SDK型検査ではruntime応答から共通型への値変換を保証できない"
// @end-test-value
/** プラン別・モデル別の利用枠の期間と使用率を投影し、未提供のリセット日時は補わない。 */
it("projects Claude plan and model windows without invented reset dates", () => {
  const keys = [
    "five_hour",
    "seven_day",
    "seven_day_oauth_apps",
    "seven_day_opus",
    "seven_day_sonnet",
  ];
  const telemetry = projectClaudeQuotaTelemetry({
    rate_limits_available: true,
    rate_limits: {
      ...Object.fromEntries(
        keys.map((key, index) => [
          key,
          { utilization: index * 25, resets_at: null },
        ]),
      ),
      model_scoped: [
        {
          display_name: "Fable",
          utilization: 32,
          resets_at: "2026-10-18T00:00:00Z",
        },
      ],
      extra_usage: { utilization: 50, used_credits: 12, monthly_limit: 20 },
    },
  });
  assert.equal(telemetry?.status, "ready");
  assert.deepEqual(telemetry?.snapshots, []);
  assert.deepEqual(
    telemetry?.rateLimits?.map(
      ({ quotaKey, usedPercentage, resetDate, windowDurationMinutes }) => ({
        quotaKey,
        usedPercentage,
        resetDate,
        windowDurationMinutes,
      }),
    ),
    [
      ...keys.map((quotaKey, index) => ({
        quotaKey,
        usedPercentage: index * 25,
        resetDate: undefined,
        windowDurationMinutes: index ? 10_080 : 300,
      })),
      {
        quotaKey: "model_scoped:Fable",
        usedPercentage: 32,
        resetDate: "2026-10-18T00:00:00Z",
        windowDurationMinutes: 10_080,
      },
    ],
  );
});

// @test-value v2
// kind = "contract"
// claim = "Claudeの未対応はnull、不正な利用可能応答は失敗として区別する"
// oracle = { type = "contract", ref = "docs/design/provider-usage-telemetry.md" }
// fault = "不正なusage応答を正常emptyや0%として公開する"
// observable = "projectionのnull戻り値またはthrow"
// observation_boundary = "component-behavior"
// scope = "Claude quota malformed response boundary"
// lifecycle = "permanent"
// distinction = "外部SDKのruntimeデータはTypeScriptの型だけでは検証できない"
// @end-test-value
/** 利用枠が非対応なら null を返し、利用可能とされた枠で欠損・範囲外・形式不正の値があれば拒否する。 */
it("distinguishes unsupported Claude accounts from malformed available limits", () => {
  assert.equal(
    projectClaudeQuotaTelemetry({
      rate_limits_available: false,
      rate_limits: null,
    }),
    null,
  );
  for (const rate_limits of [
    null,
    {},
    { five_hour: { utilization: null, resets_at: null } },
    ...[-1, 101, NaN, Infinity, "50"].map((utilization) => ({
      five_hour: { utilization, resets_at: null },
    })),
    { five_hour: { utilization: 50, resets_at: "invalid" } },
    { model_scoped: {} },
  ]) {
    assert.throws(() =>
      projectClaudeQuotaTelemetry({ rate_limits_available: true, rate_limits }),
    );
  }
  assert.throws(() =>
    projectClaudeQuotaObservation({
      rate_limits_available: true,
      subscription_type: 123,
      rate_limits: { five_hour: { utilization: 10, resets_at: null } },
    }),
  );
});

/** Claude の usage 応答に含まれる subscription_type を履歴観測へ保ちつつ、公開投影へ漏らさないことを確かめる。 */
it("preserves Claude subscription_type in history observation without changing public telemetry", () => {
  const withPlan = projectClaudeQuotaObservation({
    subscription_type: "max",
    rate_limits_available: true,
    rate_limits: {
      five_hour: { utilization: 22, resets_at: "2026-12-09T15:00:00Z" },
      seven_day: { utilization: 61, resets_at: null },
    },
  });
  assert.ok(withPlan);
  assert.doesNotThrow(() =>
    sessionOperatingPolicySuccessSchemas.get_provider_quota.parse({
      ok: true,
      providers: [{ provider: "claude", telemetry: withPlan.telemetry }],
    }),
  );
  assert.deepEqual(
    withPlan.observation?.entries.map((entry) => ({
      quotaKey: entry.quotaKey,
      planType: entry.planType,
    })),
    [
      { quotaKey: "five_hour", planType: "max" },
      { quotaKey: "seven_day", planType: "max" },
    ],
  );

  const withoutPlan = projectClaudeQuotaObservation({
    subscription_type: null,
    rate_limits_available: true,
    rate_limits: {
      five_hour: { utilization: 5, resets_at: null },
    },
  });
  assert.equal(withoutPlan?.observation?.entries[0]?.planType, null);
});
