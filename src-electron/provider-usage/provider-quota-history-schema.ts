/** 各プロバイダーの成功した利用枠観測を枠単位で時系列保存する追加テーブルの DDL。 */
export const CREATE_PROVIDER_QUOTA_HISTORY_SCHEMA_SQL = `
  CREATE TABLE IF NOT EXISTS provider_quota_history (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    observation_id TEXT NOT NULL CHECK (observation_id <> ''),
    observed_at TEXT NOT NULL CHECK (observed_at <> ''),
    provider_id TEXT NOT NULL CHECK (provider_id <> ''),
    quota_key TEXT NOT NULL CHECK (quota_key <> ''),
    quota_label TEXT CHECK (quota_label IS NULL OR quota_label <> ''),
    plan_type TEXT CHECK (plan_type IS NULL OR plan_type <> ''),
    used_percentage REAL NOT NULL CHECK (used_percentage BETWEEN 0 AND 100),
    window_duration_minutes INTEGER CHECK (window_duration_minutes IS NULL OR window_duration_minutes > 0),
    reset_at TEXT CHECK (reset_at IS NULL OR reset_at <> '')
  ) STRICT;

  CREATE INDEX IF NOT EXISTS idx_provider_quota_history_provider_quota_time
    ON provider_quota_history(provider_id, quota_key, observed_at, id);

  CREATE INDEX IF NOT EXISTS idx_provider_quota_history_observed_at
    ON provider_quota_history(observed_at, id);

  CREATE INDEX IF NOT EXISTS idx_provider_quota_history_observation_id
    ON provider_quota_history(observation_id);
`;
