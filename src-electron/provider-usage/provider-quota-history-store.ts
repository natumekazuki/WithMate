import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { ProviderQuotaTelemetry } from "../../src-shared/session/runtime-state.js";
import { openAppDatabase } from "../storage/sqlite-connection.js";

/** 時間枠ベースの利用率として履歴保存する1枠分の観測値。 */
export type ProviderQuotaHistoryRateLimitEntry = {
  metricKind: "rate_limit";
  quotaKey: string;
  quotaLabel: string | null;
  planType: string | null;
  usedPercentage: number;
  windowDurationMinutes: number | null;
  resetAt: string | null;
};

/** リクエスト件数と残率として履歴保存する1枠分の観測値。 */
export type ProviderQuotaHistoryRequestSnapshotEntry = {
  metricKind: "request_snapshot";
  quotaKey: string;
  quotaLabel: string | null;
  planType: string | null;
  entitlementRequests: number;
  usedRequests: number;
  remainingPercentage: number | null;
  overage: number;
  overageAllowedWithExhaustedQuota: boolean;
  resetAt: string | null;
};

/** 履歴テーブルへ保存する1枠分の成功観測値。 */
export type ProviderQuotaHistoryEntry =
  ProviderQuotaHistoryRateLimitEntry | ProviderQuotaHistoryRequestSnapshotEntry;

/** 1回の成功取得または push 受信で得られた契約枠の観測データ。 */
export type ProviderQuotaObservation = {
  providerId: string;
  observedAt: string;
  entries: ProviderQuotaHistoryEntry[];
};

/** 公開キャッシュ用の投影と、履歴保存用の内部観測データを対にした取得結果。 */
export type ProviderQuotaObservationResult = {
  telemetry: ProviderQuotaTelemetry;
  observation: ProviderQuotaObservation | null;
};

/** Storage Worker 越しに利用枠履歴を永続化するストア契約。 */
export type ProviderQuotaHistoryStore = {
  /** 1回の成功観測に含まれる全枠を同じ observation_id で原子的に保存する。 */
  recordObservation(observation: ProviderQuotaObservation): Promise<void>;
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

/** 空白を除いて空になる文字列を null に正規化する。 */
function normalizeOptionalText(
  value: string | null | undefined,
): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

/** 公開用の成功テレメトリーから履歴保存用の観測データを組み立てる。loading・error・unsupported や枠なしは null。 */
export function buildProviderQuotaObservation(
  telemetry: ProviderQuotaTelemetry,
  options?: {
    providerId?: string;
    planType?: string | null;
    planTypesByQuotaKey?: ReadonlyMap<string, string | null>;
  },
): ProviderQuotaObservation | null {
  if (
    telemetry.status === "loading" ||
    telemetry.status === "error" ||
    telemetry.status === "unsupported"
  ) {
    return null;
  }
  const providerId = normalizeOptionalText(
    options?.providerId ?? telemetry.provider,
  );
  const observedAt = normalizeUtcTimestamp(telemetry.updatedAt);
  if (!providerId || !observedAt) return null;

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
      metricKind: "rate_limit",
      quotaKey,
      quotaLabel: normalizeOptionalText(window.label),
      planType: resolvePlanType(quotaKey),
      usedPercentage: window.usedPercentage,
      windowDurationMinutes,
      resetAt: normalizeUtcTimestamp(window.resetDate),
    });
  }

  for (const snapshot of telemetry.snapshots) {
    const quotaKey = normalizeOptionalText(snapshot.quotaKey);
    if (
      !quotaKey ||
      !Number.isFinite(snapshot.entitlementRequests) ||
      !Number.isFinite(snapshot.usedRequests) ||
      !Number.isFinite(snapshot.overage)
    ) {
      continue;
    }
    entries.push({
      metricKind: "request_snapshot",
      quotaKey,
      quotaLabel: null,
      planType: resolvePlanType(quotaKey),
      entitlementRequests: snapshot.entitlementRequests,
      usedRequests: snapshot.usedRequests,
      // 非有限の残率を 0% に化けさせず NULL として記録する。
      remainingPercentage: Number.isFinite(snapshot.remainingPercentage)
        ? snapshot.remainingPercentage
        : null,
      overage: snapshot.overage,
      overageAllowedWithExhaustedQuota:
        snapshot.overageAllowedWithExhaustedQuota,
      resetAt: normalizeUtcTimestamp(snapshot.resetDate),
    });
  }

  if (entries.length === 0) return null;
  return { providerId, observedAt, entries };
}

/** 値が公開投影と内部観測の対かを判定する。 */
export function isProviderQuotaObservationResult(
  value: unknown,
): value is ProviderQuotaObservationResult {
  return Boolean(
    value &&
    typeof value === "object" &&
    "telemetry" in value &&
    "observation" in value,
  );
}

/** 永続ストア Worker 内で利用枠履歴テーブルへの書き込みを担う。 */
export class ProviderQuotaHistoryStorage {
  private readonly db: DatabaseSync;

  /** Worker がスキーマを適用済みの DB を開く。 */
  constructor(dbPath: string) {
    this.db = openAppDatabase(dbPath);
  }

  /** 1回の成功観測を同一 observation_id で原子的に保存する。枠が空なら書き込まない。 */
  recordObservation(observation: ProviderQuotaObservation): void {
    const providerId = normalizeOptionalText(observation.providerId);
    const observedAt = normalizeUtcTimestamp(observation.observedAt);
    if (!providerId || !observedAt || observation.entries.length === 0) {
      return;
    }

    const observationId = randomUUID();
    const insert = this.db.prepare(`
      INSERT INTO provider_quota_history (
        observation_id,
        observed_at,
        provider_id,
        quota_key,
        quota_label,
        metric_kind,
        plan_type,
        used_percentage,
        window_duration_minutes,
        entitlement_requests,
        used_requests,
        remaining_percentage,
        overage,
        overage_allowed_with_exhausted_quota,
        reset_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);

    this.db.exec("BEGIN IMMEDIATE TRANSACTION;");
    try {
      for (const entry of observation.entries) {
        const quotaKey = normalizeOptionalText(entry.quotaKey);
        if (!quotaKey) {
          throw new Error("Quota history entry requires a non-empty quotaKey.");
        }
        const quotaLabel = normalizeOptionalText(entry.quotaLabel);
        const planType = normalizeOptionalText(entry.planType);
        const resetAt = normalizeUtcTimestamp(entry.resetAt);

        if (entry.metricKind === "rate_limit") {
          insert.run(
            observationId,
            observedAt,
            providerId,
            quotaKey,
            quotaLabel,
            "rate_limit",
            planType,
            entry.usedPercentage,
            entry.windowDurationMinutes,
            null,
            null,
            null,
            null,
            null,
            resetAt,
          );
        } else {
          insert.run(
            observationId,
            observedAt,
            providerId,
            quotaKey,
            quotaLabel,
            "request_snapshot",
            planType,
            null,
            null,
            entry.entitlementRequests,
            entry.usedRequests,
            entry.remainingPercentage,
            entry.overage,
            entry.overageAllowedWithExhaustedQuota ? 1 : 0,
            resetAt,
          );
        }
      }
      this.db.exec("COMMIT;");
    } catch (error) {
      try {
        this.db.exec("ROLLBACK;");
      } catch {
        // 既にロールバック済みの場合は元の例外をそのまま送出する。
      }
      throw error;
    }
  }

  /** 所有する SQLite 接続を閉じる。 */
  close(): void {
    this.db.close();
  }
}
