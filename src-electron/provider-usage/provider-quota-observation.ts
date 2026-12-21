import type { ProviderQuotaTelemetry } from "../../src-shared/session/runtime-state.js";

/** 時間枠ベースの利用率として履歴保存する1枠分の実測値。 */
export type ProviderQuotaHistoryEntry = {
  quotaKey: string;
  quotaLabel: string | null;
  planType: string | null;
  usedPercentage: number;
  windowDurationMinutes: number | null;
  resetAt: string | null;
};

/** 1回の取得で得られた契約枠の観測データ。 */
export type ProviderQuotaObservation = {
  providerId: string;
  observedAt: string;
  entries: ProviderQuotaHistoryEntry[];
};

/** 全プロバイダー共通の成功観測結果。公開キャッシュ用投影と履歴用観測データを組で保持する。 */
export type ProviderQuotaObservationResult = {
  telemetry: ProviderQuotaTelemetry | null;
  observation: ProviderQuotaObservation | null;
};

/** 日時文字列を UTC の ISO-8601 文字列へ揃える。欠損または解釈できない値は null とする。 */
export function normalizeUtcTimestamp(
  value: string | null | undefined,
): string | null {
  if (typeof value !== "string" || value.trim().length === 0) return null;
  const parsed = Date.parse(value);
  if (!Number.isFinite(parsed)) return null;
  return new Date(parsed).toISOString();
}

/** 履歴専用の文字列項目を正規化する。非文字列・空文字は例外にせず null とし、実測値を落とさない。 */
export function normalizeOptionalText(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

/** 時間枠ベースの公開テレメトリーから、単一の成功観測結果（公開投影＋履歴観測）を組み立てる。 */
export function buildRateLimitObservationResult(
  telemetry: ProviderQuotaTelemetry,
  options?: {
    providerId?: string;
    planType?: unknown;
    planTypesByQuotaKey?: ReadonlyMap<string, string | null>;
  },
): ProviderQuotaObservationResult {
  if (
    telemetry.status === "loading" ||
    telemetry.status === "error" ||
    telemetry.status === "unsupported"
  ) {
    return { telemetry, observation: null };
  }
  const providerId = normalizeOptionalText(
    options?.providerId ?? telemetry.provider,
  );
  const observedAt = normalizeUtcTimestamp(telemetry.updatedAt);
  if (!providerId || !observedAt) {
    return { telemetry, observation: null };
  }

  const fallbackPlanType = normalizeOptionalText(options?.planType);
  /** 枠キー個別のプラン指定があれば優先し、なければ観測共通のプラン指定を使う。 */
  const resolvePlanType = (quotaKey: string): string | null => {
    if (options?.planTypesByQuotaKey?.has(quotaKey)) {
      return normalizeOptionalText(options.planTypesByQuotaKey.get(quotaKey));
    }
    return fallbackPlanType;
  };

  const entries: ProviderQuotaHistoryEntry[] = [];
  for (const window of telemetry.rateLimits ?? []) {
    const quotaKey = normalizeOptionalText(window.quotaKey);
    if (
      !quotaKey ||
      !Number.isFinite(window.usedPercentage) ||
      window.usedPercentage < 0 ||
      window.usedPercentage > 100
    ) {
      continue;
    }
    const windowDurationMinutes =
      typeof window.windowDurationMinutes === "number" &&
      Number.isInteger(window.windowDurationMinutes) &&
      window.windowDurationMinutes > 0
        ? window.windowDurationMinutes
        : null;
    entries.push({
      quotaKey,
      quotaLabel: normalizeOptionalText(window.label),
      planType: resolvePlanType(quotaKey),
      usedPercentage: window.usedPercentage,
      windowDurationMinutes,
      resetAt: normalizeUtcTimestamp(window.resetDate),
    });
  }

  return {
    telemetry,
    observation:
      entries.length > 0 ? { providerId, observedAt, entries } : null,
  };
}
