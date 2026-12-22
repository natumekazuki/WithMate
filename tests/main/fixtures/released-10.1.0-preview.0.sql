-- v10.1.0-preview.0 (68a2d843d) の新規DBから取得した sqlite_schema。実データは含まない。
CREATE TABLE app_settings (
    setting_key TEXT PRIMARY KEY,
    setting_value TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );

CREATE TABLE prompt_templates (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL COLLATE NOCASE UNIQUE,
    prompt TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );

CREATE TABLE provider_model_cache (
    provider_id TEXT NOT NULL,
    provider_json TEXT NOT NULL,
    context_key TEXT NOT NULL,
    fetched_at TEXT NOT NULL,
    PRIMARY KEY (provider_id, context_key)
  );

CREATE TABLE characters (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    icon_file_path TEXT NOT NULL DEFAULT '',
    theme_main TEXT NOT NULL DEFAULT '#6f8cff',
    theme_sub TEXT NOT NULL DEFAULT '#6fb8c7',
    state TEXT NOT NULL DEFAULT 'active' CHECK (state IN ('active', 'archived')),
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    archived_at TEXT
  );

CREATE TABLE project_scopes_v6 (
    id TEXT PRIMARY KEY,
    project_type TEXT NOT NULL CHECK (project_type IN ('git', 'directory')),
    project_key TEXT NOT NULL,
    workspace_path TEXT NOT NULL,
    git_root TEXT NOT NULL DEFAULT '',
    git_remote_url TEXT NOT NULL DEFAULT '',
    display_name TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    UNIQUE (project_type, project_key)
  );

CREATE TABLE sessions_v6 (
    id TEXT PRIMARY KEY,
    incarnation_id TEXT NOT NULL DEFAULT '',
    title TEXT NOT NULL,
    state TEXT NOT NULL CHECK (state IN ('active', 'completed', 'failed', 'archived')),
    session_kind TEXT NOT NULL DEFAULT 'default',
    session_role TEXT NOT NULL DEFAULT 'standalone',
    root_session_id TEXT,
    parent_session_id TEXT,
    created_by_session_id TEXT,
    description TEXT NOT NULL DEFAULT '',
    provider_id TEXT NOT NULL,
    catalog_revision INTEGER NOT NULL,
    model_id TEXT NOT NULL,
    reasoning_effort TEXT NOT NULL DEFAULT '',
    custom_agent_name TEXT NOT NULL DEFAULT '',
    approval_mode TEXT NOT NULL,
    codex_sandbox_mode TEXT NOT NULL DEFAULT '',
    allowed_additional_directories_json TEXT NOT NULL DEFAULT '[]',
    runtime_policy_json TEXT NOT NULL DEFAULT '{}',
    thread_id TEXT NOT NULL DEFAULT '',
    character_id TEXT,
    character_snapshot_json TEXT DEFAULT NULL,
    project_scope_id TEXT,
    workspace_path TEXT NOT NULL DEFAULT '',
    is_pinned INTEGER NOT NULL DEFAULT 0 CHECK (is_pinned IN (0, 1)),
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    last_active_at TEXT NOT NULL,
    instructions_json TEXT NOT NULL DEFAULT '""',
    FOREIGN KEY (character_id) REFERENCES characters(id) ON DELETE SET NULL,
    FOREIGN KEY (project_scope_id) REFERENCES project_scopes_v6(id) ON DELETE SET NULL,
    CHECK (
      character_id IS NULL
      OR (
        character_snapshot_json IS NOT NULL
        AND character_snapshot_json <> ''
        AND json_valid(character_snapshot_json)
      )
    )
  );

CREATE TABLE session_lifecycle_operations_v6 (
    operation_id TEXT PRIMARY KEY,
    kind TEXT NOT NULL CHECK (kind IN ('create', 'delete')),
    input_json TEXT NOT NULL,
    targets_json TEXT NOT NULL,
    resources_json TEXT NOT NULL DEFAULT '[]',
    prepared_json TEXT,
    phase TEXT NOT NULL CHECK (phase IN ('preparing', 'applied', 'complete')),
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );

CREATE TABLE coordination_records_v7 (
    id TEXT PRIMARY KEY, crew_root_session_id TEXT NOT NULL REFERENCES sessions_v6(id) ON DELETE CASCADE,
    initiator_session_id TEXT NOT NULL, initiator_kind TEXT NOT NULL, initiator_incarnation_id TEXT NOT NULL,
    respondent_session_id TEXT, respondent_kind TEXT NOT NULL,
    state TEXT NOT NULL CHECK(state IN ('open','resolved','withdrawn','corrected')), payload_json TEXT NOT NULL CHECK(json_valid(payload_json))
  );

CREATE TABLE local_prs_v7 (
    repository_id TEXT NOT NULL,
    id TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    revision INTEGER NOT NULL,
    summary_json TEXT NOT NULL CHECK(json_valid(summary_json)),
    approval_json TEXT CHECK(json_valid(approval_json)),
    PRIMARY KEY (repository_id, id)
  ) STRICT;

CREATE TABLE local_pr_versions_v7 (
    repository_id TEXT NOT NULL,
    pr_id TEXT NOT NULL,
    version INTEGER NOT NULL,
    version_json TEXT NOT NULL CHECK(json_valid(version_json)),
    PRIMARY KEY (repository_id, pr_id, version),
    FOREIGN KEY (repository_id, pr_id) REFERENCES local_prs_v7(repository_id, id) ON DELETE CASCADE
  ) STRICT;

CREATE TABLE local_pr_comments_v7 (
    repository_id TEXT NOT NULL,
    pr_id TEXT NOT NULL,
    id TEXT NOT NULL,
    version INTEGER NOT NULL,
    draft INTEGER NOT NULL CHECK(draft IN (0,1)),
    created_at TEXT NOT NULL,
    comment_json TEXT NOT NULL CHECK(json_valid(comment_json)),
    PRIMARY KEY (repository_id, pr_id, id),
    FOREIGN KEY (repository_id, pr_id, version)
      REFERENCES local_pr_versions_v7(repository_id, pr_id, version) ON DELETE CASCADE
  ) STRICT;

CREATE TABLE local_pr_repository_conditions (
    repository_id TEXT PRIMARY KEY REFERENCES repositories(id),
    conditions_json TEXT NOT NULL CHECK(json_valid(conditions_json))
  ) STRICT;

CREATE TABLE local_pr_version_conditions (
    repository_id TEXT NOT NULL,
    pr_id TEXT NOT NULL,
    version INTEGER NOT NULL,
    conditions_json TEXT NOT NULL CHECK(json_valid(conditions_json)),
    PRIMARY KEY (repository_id, pr_id, version),
    FOREIGN KEY (repository_id, pr_id, version)
      REFERENCES local_pr_versions_v7(repository_id, pr_id, version) ON DELETE CASCADE
  ) STRICT;

CREATE TABLE local_pr_chat_links_v7 (
    id INTEGER PRIMARY KEY,
    repository_id TEXT NOT NULL,
    pr_id TEXT NOT NULL,
    session_id TEXT NOT NULL,
    incarnation_id TEXT NOT NULL,
    turn_id INTEGER NOT NULL,
    title TEXT NOT NULL,
    action TEXT NOT NULL CHECK(action IN ('created','resubmitted','description_updated','commented','replied','merged','closed')),
    FOREIGN KEY (repository_id, pr_id) REFERENCES local_prs_v7(repository_id, id) ON DELETE CASCADE,
    FOREIGN KEY (turn_id) REFERENCES session_turns_v6(id) ON DELETE CASCADE
  ) STRICT;

CREATE TABLE local_pr_ci_definition_permissions (
    grant_order INTEGER PRIMARY KEY,
    repository_id TEXT NOT NULL REFERENCES repositories(id),
    blob_id TEXT NOT NULL,
    source TEXT NOT NULL,
    UNIQUE (repository_id, blob_id)
  ) STRICT;

CREATE TABLE local_pr_ci_runs (
    repository_id TEXT NOT NULL,
    pr_id TEXT NOT NULL,
    version INTEGER NOT NULL,
    id TEXT NOT NULL,
    started_at TEXT NOT NULL,
    run_json TEXT NOT NULL CHECK(json_valid(run_json)),
    PRIMARY KEY (repository_id, pr_id, version, id),
    FOREIGN KEY (repository_id, pr_id, version)
      REFERENCES local_pr_versions_v7(repository_id, pr_id, version) ON DELETE CASCADE
  ) STRICT;

CREATE TABLE provider_quota_history (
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

CREATE TABLE session_file_pins_v6 (
    session_id TEXT NOT NULL,
    root_kind TEXT NOT NULL CHECK (root_kind IN ('workspace', 'session-folder', 'crew-folder', 'additional')),
    root_path TEXT NOT NULL CHECK (root_path <> ''),
    relative_path TEXT NOT NULL CHECK (relative_path <> ''),
    relative_path_key TEXT NOT NULL CHECK (relative_path_key <> ''),
    kind TEXT NOT NULL CHECK (kind IN ('file', 'directory')),
    root_label TEXT NOT NULL,
    PRIMARY KEY (session_id, root_kind, root_path, relative_path_key),
    FOREIGN KEY (session_id) REFERENCES sessions_v6(id) ON DELETE CASCADE
  );

CREATE TABLE session_messages_v6 (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    session_id TEXT NOT NULL,
    seq INTEGER NOT NULL,
    role TEXT NOT NULL CHECK (role IN ('user', 'assistant', 'tool', 'system')),
    body TEXT NOT NULL,
    artifact_body TEXT,
    created_at TEXT NOT NULL,
    FOREIGN KEY (session_id) REFERENCES sessions_v6(id) ON DELETE CASCADE,
    UNIQUE (session_id, seq),
    UNIQUE (id, session_id)
  );

CREATE TABLE managed_subagent_callers (
    child_session_id TEXT PRIMARY KEY REFERENCES auxiliary_sessions(id) ON DELETE CASCADE,
    caller_json TEXT NOT NULL,
    request_id TEXT NOT NULL,
    UNIQUE (caller_json, request_id)
  );

CREATE TABLE managed_subagent_returns (
    child_turn_id INTEGER PRIMARY KEY REFERENCES session_turns_v6(id) ON DELETE CASCADE,
    receipt_id TEXT NOT NULL
  );

CREATE TABLE session_schedules_v9 (
    id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL REFERENCES sessions_v6(id) ON DELETE CASCADE,
    auxiliary_session_id TEXT REFERENCES auxiliary_sessions(id) ON DELETE CASCADE,
    incarnation_id TEXT NOT NULL CHECK(incarnation_id <> ''),
    main_incarnation_id TEXT NOT NULL CHECK(main_incarnation_id <> ''),
    state TEXT NOT NULL CHECK(state IN ('active','paused','canceled')),
    revision INTEGER NOT NULL CHECK(revision >= 1),
    evaluated_through TEXT NOT NULL,
    next_at TEXT,
    pending_occurrence_at TEXT,
    definition_json TEXT NOT NULL CHECK(json_valid(definition_json)),
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  , deleted INTEGER NOT NULL DEFAULT 0) STRICT;

CREATE TABLE session_schedule_runs_v9 (
    schedule_id TEXT NOT NULL REFERENCES session_schedules_v9(id) ON DELETE CASCADE,
    occurrence_at TEXT NOT NULL,
    attempt INTEGER NOT NULL CHECK(attempt >= 1),
    fired_at TEXT NOT NULL,
    receipt_id TEXT UNIQUE,
    execution_id TEXT,
    confirmed_state TEXT CHECK(confirmed_state IS NULL OR confirmed_state IN ('completed','failed','canceled')),
    reason TEXT,
    retry_at TEXT, error_acknowledged INTEGER NOT NULL DEFAULT 0, command_rejected INTEGER NOT NULL DEFAULT 0, manual_request_id TEXT, manual_error_attempts_json TEXT,
    PRIMARY KEY (schedule_id, occurrence_at, attempt)
  ) STRICT;

CREATE TABLE session_commands (
    position INTEGER PRIMARY KEY,
    execution_id TEXT NOT NULL UNIQUE,
    main_id TEXT NOT NULL REFERENCES sessions_v6(id) ON DELETE CASCADE,
    state TEXT NOT NULL CHECK (state IN (
      'waiting', 'running', 'stopping', 'completed', 'canceled', 'stopped',
      'start_failed', 'interrupted', 'unknown', 'save_failed'
    )),
    result_json TEXT NOT NULL CHECK (json_valid(result_json)),
    recipient_json TEXT NOT NULL CHECK (json_valid(recipient_json)),
    receipt_id TEXT,
    resume_pending INTEGER NOT NULL DEFAULT 0,
    publish_pending INTEGER NOT NULL DEFAULT 0,
    process_group INTEGER
  , error_acknowledged INTEGER NOT NULL DEFAULT 0, deleted INTEGER NOT NULL DEFAULT 0, retry_of TEXT);

CREATE TABLE auxiliary_sessions (
    id TEXT PRIMARY KEY,
    parent_session_id TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    title TEXT NOT NULL DEFAULT '',
    description TEXT NOT NULL DEFAULT '',
    run_state TEXT NOT NULL DEFAULT 'idle' CHECK (run_state IN ('idle', 'running', 'error')),
    preview TEXT NOT NULL DEFAULT '',
    provider_id TEXT NOT NULL DEFAULT 'codex',
    catalog_revision INTEGER NOT NULL DEFAULT 1,
    model_id TEXT NOT NULL DEFAULT '',
    reasoning_effort TEXT NOT NULL DEFAULT 'medium',
    approval_mode TEXT NOT NULL DEFAULT '',
    codex_sandbox_mode TEXT NOT NULL DEFAULT '',
    codex_speed TEXT NOT NULL DEFAULT '',
    codex_reviewer TEXT NOT NULL DEFAULT '',
    custom_agent_name TEXT NOT NULL DEFAULT '',
    thread_id TEXT NOT NULL DEFAULT '',
    display_after_message_index INTEGER,
    character_id TEXT,
    character_snapshot_json TEXT,
    character_snapshot_invalid INTEGER NOT NULL DEFAULT 0,
    character_icon_path TEXT,
    client_request_id TEXT,
    creation_context_json TEXT,
    creation_request_json TEXT,
    instructions_json TEXT NOT NULL DEFAULT '""'
  );

CREATE TABLE auxiliary_session_messages (
    auxiliary_session_id TEXT NOT NULL,
    seq INTEGER NOT NULL,
    role TEXT NOT NULL CHECK (role IN ('user', 'assistant')),
    body TEXT NOT NULL CHECK (json_valid(body)),
    artifact_body TEXT,
    created_at TEXT NOT NULL,
    PRIMARY KEY (auxiliary_session_id, seq),
    FOREIGN KEY (auxiliary_session_id) REFERENCES auxiliary_sessions(id) ON DELETE CASCADE
  );

CREATE TABLE auxiliary_session_drafts (
    auxiliary_session_id TEXT PRIMARY KEY,
    parent_session_id TEXT NOT NULL,
    incarnation TEXT NOT NULL,
    durable_revision INTEGER NOT NULL DEFAULT 0,
    draft_text TEXT NOT NULL DEFAULT '',
    updated_at TEXT NOT NULL
  );

CREATE TABLE session_turns_v6 (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    session_id TEXT,
    auxiliary_session_id TEXT,
    phase TEXT NOT NULL CHECK (phase IN ('running', 'completed', 'failed', 'canceled')),
    provider_id TEXT NOT NULL DEFAULT '',
    model_id TEXT NOT NULL DEFAULT '',
    reasoning_effort TEXT NOT NULL DEFAULT '',
    approval_mode TEXT NOT NULL DEFAULT '',
    sandbox_mode TEXT NOT NULL DEFAULT '',
    user_message_seq INTEGER CHECK (user_message_seq IS NULL OR user_message_seq >= 0),
    assistant_message_seq INTEGER CHECK (assistant_message_seq IS NULL OR assistant_message_seq >= 0),
    thread_id TEXT NOT NULL DEFAULT '',
    error_summary TEXT NOT NULL DEFAULT '',
    started_at TEXT NOT NULL,
    completed_at TEXT,
    updated_at TEXT NOT NULL,
    FOREIGN KEY (session_id) REFERENCES sessions_v6(id) ON DELETE CASCADE,
    FOREIGN KEY (auxiliary_session_id) REFERENCES auxiliary_sessions(id) ON DELETE CASCADE,
    CHECK (session_id IS NOT NULL OR auxiliary_session_id IS NOT NULL),
    CHECK (NOT (session_id IS NOT NULL AND auxiliary_session_id IS NOT NULL))
  );

CREATE TABLE session_turn_queue_v6 (
    sequence INTEGER PRIMARY KEY AUTOINCREMENT,
    queue_position INTEGER NOT NULL DEFAULT 0 CHECK (queue_position >= 0),
    id TEXT NOT NULL UNIQUE,
    session_id TEXT NOT NULL,
    auxiliary_session_id TEXT,
    incarnation_id TEXT NOT NULL CHECK (incarnation_id <> ''),
    request_id TEXT NOT NULL CHECK (request_id <> ''),
    state TEXT NOT NULL CHECK (state IN ('queued', 'starting', 'running', 'completed', 'failed', 'canceled', 'interrupted')),
    captured_json TEXT NOT NULL CHECK (json_valid(captured_json)),
    accepted_json TEXT CHECK (accepted_json IS NULL OR json_valid(accepted_json)),
    dispatched_json TEXT CHECK (dispatched_json IS NULL OR json_valid(dispatched_json)),
    copilot_auxiliary_fast_explicit INTEGER NOT NULL DEFAULT 0 CHECK (copilot_auxiliary_fast_explicit IN (0, 1)),
    source_display_position INTEGER CHECK (source_display_position IS NULL OR source_display_position >= 0),
    source_display_verified INTEGER NOT NULL DEFAULT 0 CHECK (source_display_verified IN (0, 1)),
    turn_id TEXT,
    input_turn_id TEXT,
    user_message_seq INTEGER CHECK (user_message_seq IS NULL OR user_message_seq >= 0),
    reason TEXT,
    released_at TEXT CHECK (released_at IS NULL OR state = 'interrupted'),
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    FOREIGN KEY (session_id) REFERENCES sessions_v6(id) ON DELETE CASCADE,
    FOREIGN KEY (auxiliary_session_id) REFERENCES auxiliary_sessions(id) ON DELETE CASCADE
  );

CREATE TABLE repositories (
    id TEXT PRIMARY KEY DEFAULT (lower(hex(randomblob(16)))),
    common_directory TEXT NOT NULL,
    path_key TEXT NOT NULL UNIQUE
  ) STRICT;

CREATE UNIQUE INDEX idx_v6_prompt_templates_name
    ON prompt_templates(name COLLATE NOCASE);

CREATE INDEX idx_v6_characters_state_updated
    ON characters(state, updated_at DESC);

CREATE INDEX idx_v6_project_scopes_key
    ON project_scopes_v6(project_type, project_key);

CREATE INDEX idx_v6_project_scopes_workspace
    ON project_scopes_v6(workspace_path);

CREATE INDEX idx_v6_sessions_last_active
    ON sessions_v6(last_active_at DESC, id DESC);

CREATE INDEX idx_v6_sessions_project
    ON sessions_v6(project_scope_id, last_active_at DESC);

CREATE INDEX idx_v6_sessions_character
    ON sessions_v6(character_id, last_active_at DESC);

CREATE INDEX idx_v6_sessions_root ON sessions_v6(root_session_id);

CREATE INDEX idx_v6_sessions_parent ON sessions_v6(parent_session_id);

CREATE INDEX idx_v6_session_lifecycle_operations_kind_phase
    ON session_lifecycle_operations_v6(kind, phase);

CREATE INDEX idx_coordination_v7_crew ON coordination_records_v7(crew_root_session_id,state);

CREATE INDEX idx_coordination_v7_respondent ON coordination_records_v7(respondent_session_id,state);

CREATE INDEX idx_local_prs_v7_page
    ON local_prs_v7(repository_id, updated_at DESC, id);

CREATE INDEX idx_local_prs_v7_id ON local_prs_v7(id);

CREATE INDEX idx_local_pr_chat_links_v7_source
    ON local_pr_chat_links_v7(session_id, incarnation_id, turn_id);

CREATE INDEX idx_local_pr_ci_definition_permissions_latest
    ON local_pr_ci_definition_permissions(repository_id, grant_order DESC);

CREATE INDEX idx_local_pr_ci_runs_history
    ON local_pr_ci_runs(repository_id, pr_id, version, started_at DESC, id);

CREATE INDEX idx_provider_quota_history_provider_quota_time
    ON provider_quota_history(provider_id, quota_key, observed_at, id);

CREATE INDEX idx_provider_quota_history_observed_at
    ON provider_quota_history(observed_at, id);

CREATE INDEX idx_provider_quota_history_observation_id
    ON provider_quota_history(observation_id);

CREATE INDEX idx_v6_session_messages_session_seq
    ON session_messages_v6(session_id, seq);

CREATE INDEX idx_session_schedules_v9_due
    ON session_schedules_v9(state, next_at);

CREATE INDEX idx_session_schedules_v9_owner
    ON session_schedules_v9(session_id, auxiliary_session_id, incarnation_id, main_incarnation_id);

CREATE INDEX idx_session_schedule_runs_v9_retry
    ON session_schedule_runs_v9(retry_at) WHERE retry_at IS NOT NULL;

CREATE INDEX session_commands_active
    ON session_commands(state, position) WHERE state IN ('waiting', 'running', 'stopping');

CREATE INDEX session_commands_waiting
    ON session_commands(position) WHERE state = 'waiting';

CREATE INDEX session_commands_main ON session_commands(main_id);

CREATE INDEX session_commands_origin ON session_commands(
    main_id, json_extract(result_json, '$.source.turnId')
  ) WHERE json_extract(result_json, '$.source.turnId') IS NOT NULL;

CREATE INDEX session_commands_list ON session_commands(
    CASE WHEN state IN ('running','stopping') THEN 0 WHEN state = 'waiting' THEN 1 ELSE 2 END,
    CASE WHEN state = 'waiting' THEN position ELSE -position END
  );

CREATE INDEX idx_auxiliary_sessions_parent_updated
    ON auxiliary_sessions(parent_session_id, updated_at DESC);

CREATE INDEX idx_v6_session_turns_session_updated
    ON session_turns_v6(session_id, updated_at DESC, id DESC);

CREATE INDEX idx_v6_session_turns_auxiliary_updated
    ON session_turns_v6(auxiliary_session_id, updated_at DESC, id DESC);

CREATE INDEX idx_v6_session_turns_phase_updated
    ON session_turns_v6(phase, updated_at DESC);

CREATE INDEX idx_v6_session_turns_session_failed_message
    ON session_turns_v6(session_id, assistant_message_seq, id DESC)
    WHERE phase = 'failed' AND session_id IS NOT NULL;

CREATE INDEX idx_v6_session_turns_auxiliary_failed_message
    ON session_turns_v6(auxiliary_session_id, assistant_message_seq, id DESC)
    WHERE phase = 'failed' AND auxiliary_session_id IS NOT NULL;

CREATE INDEX idx_v6_session_turn_queue_owner_state
    ON session_turn_queue_v6(session_id, auxiliary_session_id, incarnation_id, state, sequence);

CREATE UNIQUE INDEX idx_v6_session_turn_queue_main_request
    ON session_turn_queue_v6(session_id, incarnation_id, request_id) WHERE auxiliary_session_id IS NULL;

CREATE UNIQUE INDEX idx_v6_session_turn_queue_auxiliary_request
    ON session_turn_queue_v6(auxiliary_session_id, incarnation_id, request_id) WHERE auxiliary_session_id IS NOT NULL;

CREATE INDEX idx_v6_session_turn_queue_main_message
    ON session_turn_queue_v6(session_id, incarnation_id, user_message_seq)
    WHERE auxiliary_session_id IS NULL AND user_message_seq IS NOT NULL;

CREATE INDEX idx_v6_session_turn_queue_auxiliary_message
    ON session_turn_queue_v6(auxiliary_session_id, incarnation_id, user_message_seq)
    WHERE auxiliary_session_id IS NOT NULL AND user_message_seq IS NOT NULL;

CREATE INDEX idx_v6_session_turn_queue_sender ON session_turn_queue_v6(
    json_extract(accepted_json, '$.origin.actorKind'),
    json_extract(accepted_json, '$.origin.actorSessionId'),
    json_extract(accepted_json, '$.origin.actorIncarnationId'),
    json_extract(accepted_json, '$.origin.actorTurnId'), sequence);

CREATE INDEX idx_v6_session_messages_steer_sender ON session_messages_v6(
    json_extract(body, '$.turnInput.origin.actorKind'),
    json_extract(body, '$.turnInput.origin.actorSessionId'),
    json_extract(body, '$.turnInput.origin.actorIncarnationId'),
    json_extract(body, '$.turnInput.origin.actorTurnId'), id)
    WHERE role='user' AND json_extract(body, '$.turnInput.origin.operation')='steer';

CREATE UNIQUE INDEX idx_session_schedule_manual_request
    ON session_schedule_runs_v9(schedule_id, manual_request_id) WHERE manual_request_id IS NOT NULL;

PRAGMA user_version = 6;
