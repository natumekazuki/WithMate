import assert from "node:assert/strict";
import { it } from "node:test";
import { projectCodexQuotaObservation } from "../../src-electron/providers/codex/codex-quota-telemetry.js";
import { projectQuotaRemaining } from "../../src/provider-usage/provider-quota-projection.js";
import { sessionOperatingPolicySuccessSchemas } from "../../src-shared/session/session-operating-policy.js";

/** ID 別の複数枠を旧単一枠より優先し、使用率ゼロや実リセット時刻は維持しつつ未提供の情報を補わない。 */
it("Codex quotaは複数bucketを優先して未知の値を生成しない", () => {
  const result = projectCodexQuotaObservation(
    {
      rateLimits: { primary: { usedPercent: 99 } },
      rateLimitsByLimitId: {
        codex: {
          limitId: "codex",
          limitName: "Codex",
          primary: {
            usedPercent: 0,
            windowDurationMins: 15,
            resetsAt: 1730947200,
          },
          secondary: { usedPercent: 100 },
        },
        other: {
          primary: { usedPercent: 42, windowDurationMins: 60 },
          secondary: null,
        },
      },
    },
    "codex",
  ).telemetry;
  assert.ok(result);
  assert.deepEqual(result.rateLimits, [
    {
      quotaKey: "codex:primary",
      label: "Codex",
      usedPercentage: 0,
      windowDurationMinutes: 15,
      resetDate: "2024-11-07T02:40:00.000Z",
    },
    { quotaKey: "codex:secondary", label: "Codex", usedPercentage: 100 },
    {
      quotaKey: "other:primary",
      usedPercentage: 42,
      windowDurationMinutes: 60,
    },
  ]);
  assert.deepEqual(result.snapshots, []);
  assert.equal(result.status, "ready");
  assert.deepEqual(
    projectCodexQuotaObservation(
      { rateLimits: { primary: null, secondary: null } },
      "codex",
    ).telemetry?.rateLimits,
    [],
  );
});

/** 利用枠のスキーマ、使用率・期間・時刻、枠のキーと ID の対応が不正な応答を拒否する。 */
it("Codex quotaの不正な応答と数値を拒否する", () => {
  for (const response of [
    null,
    {},
    { rateLimits: {} },
    { rateLimitsByLimitId: [] },
    ...[-1, 101, NaN, Infinity, "25", undefined].map((usedPercent) => ({
      rateLimits: { primary: { usedPercent } },
    })),
    { rateLimits: { primary: { usedPercent: 20, windowDurationMins: 0 } } },
    { rateLimits: { primary: { usedPercent: 20, resetsAt: Infinity } } },
    { rateLimitsByLimitId: { codex: { limitId: "other", primary: null } } },
  ])
    assert.throws(
      () => projectCodexQuotaObservation(response, "codex"),
      /Invalid Codex rate limits/,
    );
});

/** Codex の bucket 単位の planType を履歴観測へ抽出し、未知の型でも実測 quota を落とさず null にする。 */
it("Codex quota は bucket ごとの planType を履歴観測へ保ち、不明な型でも実測を落とさず公開投影へ漏らさない", () => {
  const result = projectCodexQuotaObservation(
    {
      rateLimitsByLimitId: {
        codex: {
          limitId: "codex",
          limitName: "Codex",
          planType: "pro",
          primary: {
            usedPercent: 18,
            windowDurationMins: 300,
            resetsAt: 1730947200,
          },
          secondary: {
            usedPercent: 45,
            windowDurationMins: 10080,
          },
        },
        extra: {
          limitId: "extra",
          planType: { unexpected: true },
          primary: { usedPercent: 10, windowDurationMins: 300 },
        },
      },
    },
    "codex",
  );
  assert.doesNotThrow(() =>
    sessionOperatingPolicySuccessSchemas.get_provider_quota.parse({
      ok: true,
      providers: [{ provider: "codex", telemetry: result.telemetry }],
    }),
  );
  assert.deepEqual(
    result.observation?.entries.map((entry) => ({
      quotaKey: entry.quotaKey,
      planType: entry.planType,
    })),
    [
      { quotaKey: "codex:primary", planType: "pro" },
      { quotaKey: "codex:secondary", planType: "pro" },
      { quotaKey: "extra:primary", planType: null },
    ],
  );
});

/** 追加枠を概要と区別し、期間が既知なら5時間・7日のラベル、未知なら窓 ID を使って、残率とともに表示する。 */
it("Codex追加枠の名前・期間・未知期間の窓IDを詳細に残す", () => {
  for (const limitName of ["Extra Model", undefined]) {
    for (const knownPeriod of [true, false]) {
      const telemetry = projectCodexQuotaObservation(
        {
          rateLimitsByLimitId: {
            model_extra: {
              limitName,
              primary: {
                usedPercent: 20,
                ...(knownPeriod ? { windowDurationMins: 300 } : {}),
              },
              secondary: {
                usedPercent: 40,
                ...(knownPeriod ? { windowDurationMins: 10080 } : {}),
              },
            },
          },
        },
        "codex",
      ).telemetry;
      assert.ok(telemetry);
      assert.deepEqual(projectQuotaRemaining(telemetry), [
        {
          key: "model_extra:primary",
          label: knownPeriod
            ? `${limitName ?? "model_extra:primary"} · 5h`
            : limitName
              ? "Extra Model · model_extra:primary"
              : "model_extra:primary",
          remaining: "80%",
          resetDate: undefined,
          summary: false,
        },
        {
          key: "model_extra:secondary",
          label: knownPeriod
            ? `${limitName ?? "model_extra:secondary"} · 7d`
            : limitName
              ? "Extra Model · model_extra:secondary"
              : "model_extra:secondary",
          remaining: "60%",
          resetDate: undefined,
          summary: false,
        },
      ]);
    }
  }
});
