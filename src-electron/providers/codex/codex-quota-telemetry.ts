import type {
  ProviderQuotaTelemetry,
  ProviderRateLimitWindow,
} from "../../../src-shared/session/runtime-state.js";
import {
  buildProviderQuotaObservation,
  type ProviderQuotaObservationResult,
} from "../../provider-usage/provider-quota-history-store.js";

/** Codex の利用枠フィールドを参照する前に、応答や入れ子の値が配列ではないオブジェクトか確認する。 */
function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("Invalid Codex rate limits response");
  }
  return value as Record<string, unknown>;
}

/** ID 別の利用枠を優先し、なければ単一枠を使う。公開投影と、各 bucket の planType を含む履歴用観測データを分けて返す。 */
export function projectCodexQuotaObservation(
  value: unknown,
  provider: string,
): ProviderQuotaObservationResult {
  const response = record(value);
  const buckets =
    response.rateLimitsByLimitId == null
      ? [[undefined, record(response.rateLimits)] as const]
      : Object.entries(record(response.rateLimitsByLimitId)).map(
          ([id, bucket]) => [id, record(bucket)] as const,
        );
  const rateLimits: ProviderRateLimitWindow[] = [];
  const planTypesByQuotaKey = new Map<string, string | null>();
  for (const [key, bucket] of buckets) {
    const id = key ?? bucket.limitId ?? "codex";
    if (
      (!("primary" in bucket) && !("secondary" in bucket)) ||
      typeof id !== "string" ||
      !id.trim() ||
      (bucket.limitId != null && bucket.limitId !== id) ||
      (bucket.limitName != null && typeof bucket.limitName !== "string") ||
      (bucket.planType != null && typeof bucket.planType !== "string")
    ) {
      throw new Error("Invalid Codex rate limits response");
    }
    const planType =
      typeof bucket.planType === "string" && bucket.planType.trim().length > 0
        ? bucket.planType.trim()
        : null;
    for (const name of ["primary", "secondary"] as const) {
      if (bucket[name] == null) continue;
      const window = record(bucket[name]);
      if (
        typeof window.usedPercent !== "number" ||
        !Number.isFinite(window.usedPercent) ||
        window.usedPercent < 0 ||
        window.usedPercent > 100 ||
        (window.windowDurationMins != null &&
          (typeof window.windowDurationMins !== "number" ||
            !Number.isFinite(window.windowDurationMins) ||
            window.windowDurationMins <= 0)) ||
        (window.resetsAt != null &&
          (typeof window.resetsAt !== "number" ||
            !Number.isFinite(window.resetsAt) ||
            window.resetsAt < 0 ||
            !Number.isFinite(new Date(window.resetsAt * 1000).getTime())))
      ) {
        throw new Error("Invalid Codex rate limits response");
      }
      const quotaKey = `${id}:${name}`;
      planTypesByQuotaKey.set(quotaKey, planType);
      rateLimits.push({
        quotaKey,
        ...(typeof bucket.limitName === "string"
          ? { label: bucket.limitName }
          : {}),
        usedPercentage: window.usedPercent,
        ...(typeof window.windowDurationMins === "number"
          ? { windowDurationMinutes: window.windowDurationMins }
          : {}),
        ...(typeof window.resetsAt === "number"
          ? { resetDate: new Date(window.resetsAt * 1000).toISOString() }
          : {}),
      });
    }
  }
  const telemetry: ProviderQuotaTelemetry = {
    provider,
    updatedAt: new Date().toISOString(),
    snapshots: [],
    rateLimits,
    status: "ready",
  };
  return {
    telemetry,
    observation: buildProviderQuotaObservation(telemetry, {
      providerId: provider,
      planTypesByQuotaKey,
    }),
  };
}

/** ID 別の利用枠を優先し、なければ単一枠を使う。期間・リセット日時が欠けた場合は推定せず、異常な値は拒否する。 */
export function projectCodexQuotaTelemetry(
  value: unknown,
  provider: string,
): ProviderQuotaTelemetry {
  return projectCodexQuotaObservation(value, provider).telemetry;
}
