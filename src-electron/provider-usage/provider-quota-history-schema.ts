/** 各プロバイダーの成功した利用枠観測を枠単位で時系列保存する追加テーブルの DDL。 */
export const CREATE_PROVIDER_QUOTA_HISTORY_SCHEMA_SQL = `
  CREATE TABLE IF NOT EXISTS provider_quota_history (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    observation_id TEXT NOT NULL CHECK (observation_id <> ''),
    observed_at TEXT NOT NULL CHECK (observed_at <> ''),
    provider_id TEXT NOT NULL CHECK (provider_id <> ''),
    quota_key TEXT NOT NULL CHECK (quota_key <> ''),
    source_quota_id TEXT CHECK (source_quota_id IS NULL OR source_quota_id <> ''),
    quota_label TEXT CHECK (quota_label IS NULL OR quota_label <> ''),
    metric_kind TEXT NOT NULL CHECK (metric_kind IN ('rate_limit', 'request_snapshot')),
    unit TEXT CHECK (unit IS NULL OR unit <> ''),
    plan_type TEXT CHECK (plan_type IS NULL OR plan_type <> ''),
    used_percentage REAL CHECK (used_percentage IS NULL OR (used_percentage >= 0 AND used_percentage <= 100)),
    window_duration_minutes INTEGER CHECK (window_duration_minutes IS NULL OR window_duration_minutes > 0),
    entitlement_requests REAL,
    used_requests REAL,
    remaining_percentage REAL,
    overage REAL,
    overage_allowed_with_exhausted_quota INTEGER CHECK (
      overage_allowed_with_exhausted_quota IS NULL
      OR overage_allowed_with_exhausted_quota IN (0, 1)
    ),
    reset_at TEXT CHECK (reset_at IS NULL OR reset_at <> ''),
    CHECK (
      (
        metric_kind = 'rate_limit'
        AND source_quota_id IS NULL
        AND unit IS NULL
        AND used_percentage IS NOT NULL
        AND entitlement_requests IS NULL
        AND used_requests IS NULL
        AND remaining_percentage IS NULL
        AND overage IS NULL
        AND overage_allowed_with_exhausted_quota IS NULL
      )
      OR (
        metric_kind = 'request_snapshot'
        AND used_percentage IS NULL
        AND window_duration_minutes IS NULL
        AND (
          entitlement_requests IS NOT NULL
          OR used_requests IS NOT NULL
          OR remaining_percentage IS NOT NULL
          OR overage IS NOT NULL
        )
      )
    )
  ) STRICT;

  CREATE INDEX IF NOT EXISTS idx_provider_quota_history_provider_quota_time
    ON provider_quota_history(provider_id, quota_key, observed_at, id);

  CREATE INDEX IF NOT EXISTS idx_provider_quota_history_observed_at
    ON provider_quota_history(observed_at, id);

  CREATE INDEX IF NOT EXISTS idx_provider_quota_history_observation_id
    ON provider_quota_history(observation_id);
`;
