import type {
  ProviderQuotaTelemetry,
  ProviderRateLimitWindow,
} from "../../../src-shared/session/runtime-state.js";
import {
  buildRateLimitObservationResult,
  normalizeOptionalText,
  type ProviderQuotaObservationResult,
} from "../../provider-usage/provider-quota-observation.js";

const WINDOWS = [
  ["five_hour", "5 hours", 300],
  ["seven_day", "7 days", 10_080],
  ["seven_day_oauth_apps", "OAuth apps · 7 days", 10_080],
  ["seven_day_opus", "Opus · 7 days", 10_080],
  ["seven_day_sonnet", "Sonnet · 7 days", 10_080],
] as const;

/** 利用枠の項目を読むため、配列や null を含むオブジェクト以外の値を拒否する。 */
function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error("Invalid Claude quota response");
  return value as Record<string, unknown>;
}

/** プランとモデルの利用枠を投影し、同じ応答に含まれる subscription_type を履歴用観測データへ載せる。 */
export function projectClaudeQuotaObservation(
  value: unknown,
): ProviderQuotaObservationResult | null {
  const response = record(value);
  if (response.rate_limits_available === false) return null;
  if (response.rate_limits_available !== true)
    throw new Error("Invalid Claude quota availability");
  // 履歴専用の subscription_type は不明な型や空文字でも実測 quota 自体を落とさず null にする。
  const planType = normalizeOptionalText(response.subscription_type);
  const limits = record(response.rate_limits);
  const rateLimits: ProviderRateLimitWindow[] = [];
  /** 欠測の枠は省き、有効な使用率と任意のリセット日時を重複のないキーで登録する。 */
  const add = (
    value: unknown,
    quotaKey: string,
    label: string,
    windowDurationMinutes: number,
  ) => {
    if (value === undefined || value === null) return;
    const window = record(value);
    if (window.utilization === null) return;
    if (
      typeof window.utilization !== "number" ||
      !Number.isFinite(window.utilization) ||
      window.utilization < 0 ||
      window.utilization > 100
    ) {
      throw new Error("Invalid Claude quota utilization");
    }
    const reset = window.resets_at;
    if (
      reset !== null &&
      (typeof reset !== "string" || !Number.isFinite(Date.parse(reset)))
    )
      throw new Error("Invalid Claude quota reset");
    if (rateLimits.some((entry) => entry.quotaKey === quotaKey))
      throw new Error("Duplicate Claude quota window");
    rateLimits.push({
      quotaKey,
      label,
      usedPercentage: window.utilization,
      windowDurationMinutes,
      ...(typeof reset === "string" ? { resetDate: reset } : {}),
    });
  };
  for (const [key, label, minutes] of WINDOWS)
    add(limits[key], key, label, minutes);
  if (limits.model_scoped !== undefined) {
    if (!Array.isArray(limits.model_scoped))
      throw new Error("Invalid Claude model quota windows");
    for (const value of limits.model_scoped) {
      const window = record(value);
      if (
        typeof window.display_name !== "string" ||
        !window.display_name.trim()
      )
        throw new Error("Invalid Claude model quota label");
      add(
        window,
        `model_scoped:${window.display_name}`,
        `${window.display_name} · 7 days`,
        10_080,
      );
    }
  }
  if (!rateLimits.length)
    throw new Error("Claude quota response contains no usable windows");
  const telemetry: ProviderQuotaTelemetry = {
    provider: "claude",
    updatedAt: new Date().toISOString(),
    snapshots: [],
    rateLimits,
    status: "ready",
  };
  return buildRateLimitObservationResult(telemetry, {
    providerId: "claude",
    planType,
  });
}

/** プランとモデルの利用枠を投影する。利用不可と明示された場合だけ null を返し、取得可能とされた応答の不備は例外にする。 */
export function projectClaudeQuotaTelemetry(
  value: unknown,
): ProviderQuotaTelemetry | null {
  return projectClaudeQuotaObservation(value)?.telemetry ?? null;
}
