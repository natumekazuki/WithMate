import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { openAppDatabase } from "../storage/sqlite-connection.js";
import {
  normalizeOptionalText,
  normalizeUtcTimestamp,
  type ProviderQuotaObservation,
} from "./provider-quota-observation.js";

/** Storage Worker 越しに利用枠履歴を永続化するストア契約。 */
export type ProviderQuotaHistoryStore = {
  /** 1回の成功観測に含まれる全枠を同じ observation_id で原子的に保存する。 */
  recordObservation(observation: ProviderQuotaObservation): Promise<void>;
};

/** 永続ストア Worker 内で利用枠履歴テーブルへの原子的書き込みだけを担う。 */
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
        source_quota_id,
        quota_label,
        metric_kind,
        unit,
        plan_type,
        used_percentage,
        window_duration_minutes,
        entitlement_requests,
        used_requests,
        remaining_percentage,
        overage,
        overage_allowed_with_exhausted_quota,
        reset_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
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
            null,
            quotaLabel,
            "rate_limit",
            null,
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
            normalizeOptionalText(entry.sourceQuotaId),
            quotaLabel,
            "request_snapshot",
            normalizeOptionalText(entry.unit),
            planType,
            null,
            null,
            entry.entitlementRequests,
            entry.usedRequests,
            entry.remainingPercentage,
            entry.overage,
            entry.overageAllowedWithExhaustedQuota === null
              ? null
              : entry.overageAllowedWithExhaustedQuota
                ? 1
                : 0,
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
