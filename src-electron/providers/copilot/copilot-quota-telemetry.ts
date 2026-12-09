import type { SessionEvent } from "@github/copilot-sdk";
import type {
  ProviderQuotaSnapshot,
  ProviderQuotaTelemetry,
  SessionContextTelemetry,
} from "../../../src-shared/session/runtime-state.js";
import {
  normalizeOptionalText,
  normalizeUtcTimestamp,
  type ProviderQuotaHistoryRequestSnapshotEntry,
  type ProviderQuotaObservationResult,
} from "../../provider-usage/provider-quota-observation.js";

/** Copilot SDK の session.quota_observation イベント型。 */
export type CopilotSessionQuotaObservationEvent = Extract<
  SessionEvent,
  { type: "session.quota_observation" }
>;

/** Copilot の RPC getQuota から取得する利用枠。件数と残率（百分率）は必須で、超過・リセット情報は省略できる。 */
export type CopilotQuotaSnapshotLike = {
  entitlementRequests: number;
  usedRequests: number;
  remainingPercentage: number;
  overage?: number;
  overageAllowedWithExhaustedQuota?: boolean;
  resetDate?: string;
};

/** JSON-RPC 応答で一部項目が null または欠落し得る利用枠の入力形。 */
export type CopilotQuotaSnapshotInput = {
  entitlementRequests?: unknown;
  usedRequests?: unknown;
  remainingPercentage?: unknown;
  overage?: unknown;
  overageAllowedWithExhaustedQuota?: unknown;
  resetDate?: unknown;
};

/** 利用枠に必要な 3 項目が数値型かを確認する。任意項目や数値の範囲は検査しない。 */
export function isCopilotQuotaSnapshotLike(
  value: unknown,
): value is CopilotQuotaSnapshotLike {
  if (!value || typeof value !== "object") return false;
  const candidate = value as Partial<CopilotQuotaSnapshotLike>;
  return (
    typeof candidate.entitlementRequests === "number" &&
    typeof candidate.usedRequests === "number" &&
    typeof candidate.remainingPercentage === "number"
  );
}

/** 有限数値だけをそのまま返し、未指定や非有限値は null とする。 */
function finiteNumberOrNull(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

/** 有効な枠だけを公開表示用の共通形式へ写す。remainingPercentage は SDK 仕様どおり百分率のまま保持する。 */
export function toProviderQuotaSnapshots(
  snapshots:
    | Record<string, CopilotQuotaSnapshotInput | null | undefined>
    | null
    | undefined,
): ProviderQuotaSnapshot[] {
  if (!snapshots) return [];
  return Object.entries(snapshots)
    .filter((entry): entry is [string, CopilotQuotaSnapshotLike] =>
      isCopilotQuotaSnapshotLike(entry[1]),
    )
    .map(([quotaKey, snapshot]) => ({
      quotaKey,
      entitlementRequests: snapshot.entitlementRequests,
      usedRequests: snapshot.usedRequests,
      remainingPercentage: snapshot.remainingPercentage,
      overage: snapshot.overage ?? 0,
      overageAllowedWithExhaustedQuota:
        snapshot.overageAllowedWithExhaustedQuota ?? false,
      resetDate: snapshot.resetDate,
    }))
    .sort((left, right) => left.quotaKey.localeCompare(right.quotaKey));
}

/** 取得時刻付きの公開用利用枠を組み立てる。表示できる枠が一つもなければ null を返す。 */
export function buildCopilotProviderQuotaTelemetry(
  providerId: string,
  snapshots:
    | Record<string, CopilotQuotaSnapshotInput | null | undefined>
    | null
    | undefined,
  updatedAt: string,
): ProviderQuotaTelemetry | null {
  const normalizedSnapshots = toProviderQuotaSnapshots(snapshots);
  return normalizedSnapshots.length === 0
    ? null
    : { provider: providerId, updatedAt, snapshots: normalizedSnapshots };
}

/**
 * RPC getQuota の応答から公開投影と履歴観測を組み立てる。
 * 履歴は表示可否と独立に各実測項目を読み、欠測した列（JSON null や欠落）だけを null として記録する。
 * 成功した空応答（0枠）も完全取得時刻を返し、未対応や設定クリアと区別する。
 */
export function projectCopilotRpcQuotaObservation(
  providerId: string,
  snapshots:
    | Record<string, CopilotQuotaSnapshotInput | null | undefined>
    | null
    | undefined,
  updatedAt: string,
): ProviderQuotaObservationResult | null {
  if (!snapshots || typeof snapshots !== "object") return null;

  const telemetry = buildCopilotProviderQuotaTelemetry(
    providerId,
    snapshots,
    updatedAt,
  );
  const observedAt = normalizeUtcTimestamp(updatedAt);
  const normalizedProviderId = normalizeOptionalText(providerId);
  if (!observedAt || !normalizedProviderId) {
    return telemetry ? { telemetry, observation: null } : null;
  }

  const entries: ProviderQuotaHistoryRequestSnapshotEntry[] = [];
  for (const [rawKey, rawSnapshot] of Object.entries(snapshots).sort(
    ([a], [b]) => a.localeCompare(b),
  )) {
    if (!rawSnapshot || typeof rawSnapshot !== "object") continue;
    const quotaKey = normalizeOptionalText(rawKey);
    if (!quotaKey) continue;
    const entitlementRequests = finiteNumberOrNull(
      rawSnapshot.entitlementRequests,
    );
    const usedRequests = finiteNumberOrNull(rawSnapshot.usedRequests);
    const remainingPercentage = finiteNumberOrNull(
      rawSnapshot.remainingPercentage,
    );
    const overage = finiteNumberOrNull(rawSnapshot.overage);
    if (
      entitlementRequests === null &&
      usedRequests === null &&
      remainingPercentage === null &&
      overage === null
    ) {
      continue;
    }
    entries.push({
      metricKind: "request_snapshot",
      quotaKey,
      sourceQuotaId: null,
      quotaLabel: null,
      // RPC AccountQuotaSnapshot は単位フィールドを持たないため推定しない。
      unit: null,
      planType: null,
      entitlementRequests,
      usedRequests,
      remainingPercentage,
      overage,
      overageAllowedWithExhaustedQuota:
        typeof rawSnapshot.overageAllowedWithExhaustedQuota === "boolean"
          ? rawSnapshot.overageAllowedWithExhaustedQuota
          : null,
      resetAt:
        typeof rawSnapshot.resetDate === "string"
          ? normalizeUtcTimestamp(rawSnapshot.resetDate)
          : null,
    });
  }

  return {
    telemetry,
    telemetryUpdateMode: "replace",
    telemetryObservedAt: observedAt,
    observation:
      entries.length > 0
        ? { providerId: normalizedProviderId, observedAt, entries }
        : null,
  };
}

/**
 * 固定 Copilot SDK 1.0.34 の session.quota_observation から、権威ある契約枠実測だけを抽出する。
 * admission-only（quantityKind: none）や advisory_balance、失敗・未取得、別提供元（loki 等）は残量へ換算しない。
 */
export function projectCopilotSessionQuotaObservation(
  event: CopilotSessionQuotaObservationEvent,
  providerId: string,
): ProviderQuotaObservationResult | null {
  const state = event.data.observation;
  if (
    state.acquisitionStatus !== undefined &&
    state.acquisitionStatus !== "succeeded"
  ) {
    return null;
  }
  if (
    state.accessState === "unavailable" ||
    state.capacityState === "unavailable"
  ) {
    return null;
  }
  if (state.provider.kind !== "copilot") {
    return null;
  }
  if (state.quantityKind !== "authoritative_budget" || !state.budgetMetadata) {
    return null;
  }

  const normalizedProviderId = normalizeOptionalText(providerId);
  const observedAt =
    normalizeUtcTimestamp(state.observedAt) ??
    normalizeUtcTimestamp(event.timestamp);
  const sourceQuotaId = normalizeOptionalText(state.quotaId);
  if (!normalizedProviderId || !observedAt || !sourceQuotaId) {
    return null;
  }

  const budget = state.budgetMetadata;
  const entitlementRequests = finiteNumberOrNull(budget.entitlement);
  const usedRequests = finiteNumberOrNull(budget.consumed);
  const remainingPercentage = finiteNumberOrNull(budget.remainingPercentage);
  const overage = finiteNumberOrNull(budget.overage);
  const overageAllowedWithExhaustedQuota =
    typeof budget.overageAllowedWhenExhausted === "boolean"
      ? budget.overageAllowedWhenExhausted
      : null;
  const resetAt =
    typeof budget.resetAtEpochMs === "number" &&
    Number.isFinite(budget.resetAtEpochMs) &&
    budget.resetAtEpochMs > 0
      ? new Date(budget.resetAtEpochMs).toISOString()
      : null;

  if (
    entitlementRequests === null &&
    usedRequests === null &&
    remainingPercentage === null &&
    overage === null
  ) {
    return null;
  }

  const unit =
    state.unit === "unknown" ? null : normalizeOptionalText(state.unit);
  const compatibilityKey = normalizeOptionalText(state.compatibilityKey);
  // 公開スキーマは有限な残率を必須とするため、残率が欠測した push は履歴だけに残し公開キャッシュへ NaN を入れない。
  const telemetry: ProviderQuotaTelemetry | null =
    compatibilityKey &&
    (unit === "requests" || unit === "ai_credits") &&
    entitlementRequests !== null &&
    usedRequests !== null &&
    remainingPercentage !== null
      ? {
          provider: normalizedProviderId,
          updatedAt: observedAt,
          snapshots: [
            {
              quotaKey: compatibilityKey,
              entitlementRequests,
              usedRequests,
              remainingPercentage,
              overage: overage ?? 0,
              overageAllowedWithExhaustedQuota:
                overageAllowedWithExhaustedQuota ?? false,
              ...(resetAt ? { resetDate: resetAt } : {}),
            },
          ],
        }
      : null;

  return {
    telemetry,
    telemetryUpdateMode: "merge",
    observation: {
      providerId: normalizedProviderId,
      observedAt,
      entries: [
        {
          metricKind: "request_snapshot",
          // SDK が compatibilityKey を明示した場合のみ RPC 枠と共通の系列キーで揃え、元の quotaId も併記する。
          quotaKey: compatibilityKey ?? sourceQuotaId,
          sourceQuotaId,
          quotaLabel: null,
          unit,
          planType: null,
          entitlementRequests,
          usedRequests,
          remainingPercentage,
          overage,
          overageAllowedWithExhaustedQuota,
          resetAt,
        },
      ],
    },
  };
}

/** SDK が報告するコンテキスト使用量を、プロバイダー・Session・取得時刻にひも付ける。 */
export function buildCopilotSessionContextTelemetry(
  providerId: string,
  sessionId: string,
  data: {
    tokenLimit: number;
    currentTokens: number;
    messagesLength: number;
    systemTokens?: number;
    conversationTokens?: number;
    toolDefinitionsTokens?: number;
  },
  updatedAt: string,
): SessionContextTelemetry {
  return { provider: providerId, sessionId, updatedAt, ...data };
}
