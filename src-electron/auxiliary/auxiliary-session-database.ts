import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import {
  buildAuxiliaryPreview,
  normalizeAuxiliarySession,
  type AuxiliarySession,
} from "../../src-shared/auxiliary/auxiliary-session-state.js";
import { withMessageRunFailure } from "../../src-shared/session/message-run-failure.js";
import {
  normalizeMessage,
  summarizeMessageArtifact,
  type MessageArtifact,
} from "../../src-shared/session/session-state.js";
import {
  assertFullConversation,
  conversationMessageColumns,
} from "../storage/conversation-query.js";
import { writeSandboxSelection } from "../storage/provider-sandbox-selection.js";

const AUXILIARY_RUN_STATE_CHECK =
  "CHECK (run_state IN ('idle', 'running', 'error'))";

const AUXILIARY_METADATA_COLUMNS = {
  title: "TEXT NOT NULL DEFAULT ''",
  description: "TEXT NOT NULL DEFAULT ''",
  run_state: `TEXT NOT NULL DEFAULT 'idle' ${AUXILIARY_RUN_STATE_CHECK}`,
  preview: "TEXT NOT NULL DEFAULT ''",
  provider_id: "TEXT NOT NULL DEFAULT 'codex'",
  catalog_revision: "INTEGER NOT NULL DEFAULT 1",
  model_id: "TEXT NOT NULL DEFAULT ''",
  reasoning_effort: "TEXT NOT NULL DEFAULT 'medium'",
  approval_mode: "TEXT NOT NULL DEFAULT ''",
  codex_sandbox_mode: "TEXT NOT NULL DEFAULT ''",
  codex_speed: "TEXT NOT NULL DEFAULT ''",
  codex_reviewer: "TEXT NOT NULL DEFAULT ''",
  custom_agent_name: "TEXT NOT NULL DEFAULT ''",
  thread_id: "TEXT NOT NULL DEFAULT ''",
  display_after_message_index: "INTEGER",
  character_id: "TEXT",
  character_snapshot_json: "TEXT",
  character_snapshot_invalid: "INTEGER NOT NULL DEFAULT 0",
  character_icon_path: "TEXT",
  client_request_id: "TEXT",
  creation_context_json: "TEXT",
  creation_request_json: "TEXT",
  instructions_json: `TEXT NOT NULL DEFAULT '""'`,
};

/** Auxiliaryのメタデータと順序付き会話を別テーブルに保存するV6のDDL。 */
export const CREATE_V6_AUXILIARY_SESSIONS_TABLE_SQL = `
  CREATE TABLE IF NOT EXISTS auxiliary_sessions (
    id TEXT PRIMARY KEY,
    parent_session_id TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    ${Object.entries(AUXILIARY_METADATA_COLUMNS)
      .map(([name, definition]) => `${name} ${definition}`)
      .join(",\n    ")}
  );

  CREATE INDEX IF NOT EXISTS idx_auxiliary_sessions_parent_updated
    ON auxiliary_sessions(parent_session_id, updated_at DESC);

  CREATE TABLE IF NOT EXISTS auxiliary_session_messages (
    auxiliary_session_id TEXT NOT NULL,
    seq INTEGER NOT NULL,
    role TEXT NOT NULL CHECK (role IN ('user', 'assistant')),
    body TEXT NOT NULL CHECK (json_valid(body)),
    artifact_body TEXT,
    created_at TEXT NOT NULL,
    PRIMARY KEY (auxiliary_session_id, seq),
    FOREIGN KEY (auxiliary_session_id) REFERENCES auxiliary_sessions(id) ON DELETE CASCADE
  );
  CREATE TABLE IF NOT EXISTS auxiliary_session_drafts (
    auxiliary_session_id TEXT PRIMARY KEY,
    parent_session_id TEXT NOT NULL,
    incarnation TEXT NOT NULL,
    durable_revision INTEGER NOT NULL DEFAULT 0,
    draft_text TEXT NOT NULL DEFAULT '',
    updated_at TEXT NOT NULL
  );
`;

/** 旧Auxiliaryの会話・メタデータ・下書きを同じDBで現行形式に移す。呼び出し側のトランザクション内で実行する。 */
export function ensureAuxiliarySessionSchema(db: DatabaseSync): void {
  db.exec(CREATE_V6_AUXILIARY_SESSIONS_TABLE_SQL);
  const columns = new Set(
    db
      .prepare("PRAGMA table_info(auxiliary_sessions)")
      .all()
      .map(({ name }) => String(name)),
  );
  if (!columns.has("created_at")) {
    db.exec(
      "ALTER TABLE auxiliary_sessions ADD COLUMN created_at TEXT NOT NULL DEFAULT ''",
    );
  }
  db.exec(
    "UPDATE auxiliary_sessions SET created_at = updated_at WHERE created_at IS NULL OR created_at = ''",
  );
  for (const [name, definition] of Object.entries(AUXILIARY_METADATA_COLUMNS)) {
    if (!columns.has(name))
      db.exec(
        `ALTER TABLE auxiliary_sessions ADD COLUMN ${name} ${definition}`,
      );
  }
  if (columns.has("run_state")) {
    const schema = db
      .prepare(
        "SELECT sql FROM sqlite_schema WHERE type = 'table' AND name = 'auxiliary_sessions'",
      )
      .get();
    if (!String(schema?.sql).includes(AUXILIARY_RUN_STATE_CHECK)) {
      // 旧版のpayload移行で追加された列だけがCHECKを持たない。子の履歴を保持するため親表は作り直さない。
      db.exec(`
        ALTER TABLE auxiliary_sessions RENAME COLUMN run_state TO previous_run_state;
        ALTER TABLE auxiliary_sessions ADD COLUMN run_state ${AUXILIARY_METADATA_COLUMNS.run_state};
        UPDATE auxiliary_sessions SET run_state = previous_run_state;
        ALTER TABLE auxiliary_sessions DROP COLUMN previous_run_state;
      `);
    }
  }
  db.exec("DROP INDEX IF EXISTS idx_auxiliary_sessions_parent_created");
  if (columns.has("payload_json")) migrateAuxiliaryPayloads(db, columns);
  for (const name of [
    "payload_json",
    "summary_json",
    "status",
    "closed_at",
    "allowed_additional_directories_json",
    "withmate_reviewer_explicit",
  ]) {
    if (columns.has(name))
      db.exec(`ALTER TABLE auxiliary_sessions DROP COLUMN ${name}`);
  }
}

/** 補助会話を正規化し、既に独立して保存された下書きを上書きせずに引き継ぐ。 */
function migrateAuxiliaryPayloads(
  db: DatabaseSync,
  columns: ReadonlySet<string>,
): void {
  const summaryExpression = columns.has("summary_json")
    ? "summary_json"
    : "'' AS summary_json";
  const rows = db
    .prepare(
      `SELECT id, parent_session_id, created_at, updated_at, payload_json, ${summaryExpression} FROM auxiliary_sessions`,
    )
    .all() as Array<{
    id: string;
    parent_session_id: string;
    created_at: string;
    updated_at: string;
    payload_json: string;
    summary_json: string;
  }>;
  const hasDraft = db.prepare(
    "SELECT 1 FROM auxiliary_session_drafts WHERE auxiliary_session_id = ?",
  );
  const insertDraft = db.prepare(`INSERT INTO auxiliary_session_drafts
    (auxiliary_session_id, parent_session_id, incarnation, draft_text, updated_at) VALUES (?, ?, ?, ?, ?)`);
  for (const row of rows) {
    const raw = JSON.parse(row.payload_json) as Record<string, unknown>;
    if (
      !raw ||
      typeof raw !== "object" ||
      Array.isArray(raw) ||
      !Array.isArray(raw.messages)
    ) {
      throw new Error(`Invalid Auxiliary migration payload: ${row.id}`);
    }
    const session = normalizeAuxiliarySession(raw);
    if (
      !session ||
      session.id !== row.id ||
      session.parentSessionId !== row.parent_session_id ||
      session.messages.length !== raw.messages.length
    ) {
      throw new Error(`Invalid Auxiliary migration payload: ${row.id}`);
    }
    if (!hasDraft.get(row.id)) {
      if ("composerDraft" in raw && typeof raw.composerDraft !== "string")
        throw new Error(
          `Auxiliary draft migration payload is invalid: ${row.id}`,
        );
      insertDraft.run(
        row.id,
        row.parent_session_id,
        randomUUID(),
        session.composerDraft,
        row.updated_at,
      );
    }
    const existingSummary = row.summary_json
      ? (JSON.parse(row.summary_json) as { preview?: unknown })
      : null;
    const preview =
      typeof existingSummary?.preview === "string"
        ? existingSummary.preview
        : buildAuxiliaryPreview(session.messages);
    const migrated = {
      ...session,
      createdAt: session.createdAt || row.created_at,
      updatedAt: session.updatedAt || row.updated_at,
      preview,
    };
    writeAuxiliaryMetadata(db, migrated, true);
    writeAuxiliaryMessages(db, migrated);
  }
}

/** Copilot の選択を、公開済み版で保存された無効な親の Fast 継承値から区別する。 */
export function storedAuxiliarySpeed(provider: string, speed: string): string {
  return provider === "copilot" && speed === "fast" ? "copilot-fast" : speed;
}

/** Auxiliary の実行・表示用メタデータを更新し、呼び出し側が指定した場合だけ件名・説明も置き換える。 */
export function writeAuxiliaryMetadata(
  db: DatabaseSync,
  session: AuxiliarySession,
  initializeMetadata = false,
): void {
  db.prepare(
    `UPDATE auxiliary_sessions SET parent_session_id = ?, created_at = ?, updated_at = ?,
    title = CASE WHEN ? THEN ? ELSE title END, description = CASE WHEN ? THEN ? ELSE description END,
    run_state = ?, preview = ?, provider_id = ?, catalog_revision = ?, model_id = ?, reasoning_effort = ?,
    approval_mode = ?, codex_sandbox_mode = ?, codex_speed = ?, codex_reviewer = ?, custom_agent_name = ?,
    thread_id = ?, display_after_message_index = ?,
    character_id = ?, character_snapshot_json = ?, character_snapshot_invalid = ?, character_icon_path = ?,
    client_request_id = ?, creation_context_json = ?, creation_request_json = ? WHERE id = ?`,
  ).run(
    session.parentSessionId,
    session.createdAt,
    session.updatedAt,
    initializeMetadata ? 1 : 0,
    session.title,
    initializeMetadata ? 1 : 0,
    session.description ?? "",
    session.runState,
    session.preview ?? buildAuxiliaryPreview(session.messages),
    session.provider,
    session.catalogRevision,
    session.model,
    session.reasoningEffort,
    session.approvalMode,
    writeSandboxSelection(session),
    storedAuxiliarySpeed(session.provider, session.codexSpeed),
    session.codexReviewer,
    session.customAgentName,
    session.threadId,
    session.displayAfterMessageIndex,
    session.characterId ?? null,
    session.characterRuntimeSnapshot === undefined
      ? null
      : JSON.stringify(session.characterRuntimeSnapshot),
    session.characterRuntimeSnapshotInvalid ? 1 : 0,
    session.characterIconPath ?? null,
    session.clientRequestId ?? null,
    session.creationContext ? JSON.stringify(session.creationContext) : null,
    session.creationRequest ? JSON.stringify(session.creationRequest) : null,
    session.id,
  );
}

/** 完全な履歴を保存し、同じ内容の既存ブックマークと対応する成果物詳細を保持する。 */
export function writeAuxiliaryMessages(
  db: DatabaseSync,
  session: AuxiliarySession,
): boolean {
  assertFullConversation(session);
  const existing = new Map(
    (
      db
        .prepare(
          `SELECT ${conversationMessageColumns("auxiliary_session_messages", db)}, artifact_body FROM auxiliary_session_messages
    WHERE auxiliary_session_id = ?`,
        )
        .all(session.id) as Array<{
        seq: number;
        role: string;
        body: string;
        artifact_body: string | null;
        runFailure?: string | null;
      }>
    ).map((row) => [row.seq, row] as const),
  );
  const insert = db.prepare(`INSERT INTO auxiliary_session_messages
    (auxiliary_session_id, seq, role, body, artifact_body, created_at) VALUES (?, ?, ?, ?, ?, ?)`);
  const update =
    db.prepare(`UPDATE auxiliary_session_messages SET role = ?, body = ?, artifact_body = ?
    WHERE auxiliary_session_id = ? AND seq = ?`);
  let conversationChanged = existing.size !== session.messages.length;
  session.messages.forEach((message, seq) => {
    const summary = message.artifact
      ? summarizeMessageArtifact(message.artifact)
      : undefined;
    let artifactBody = message.artifact
      ? JSON.stringify(message.artifact)
      : null;
    const oldRow = existing.get(seq);
    const parsed = oldRow ? normalizeMessage(JSON.parse(oldRow.body)) : null;
    const oldMessage = parsed
      ? withMessageRunFailure(parsed, oldRow?.runFailure)
      : null;
    if (oldRow && !oldMessage) throw new Error("Invalid Auxiliary message.");
    const preservedBookmark =
      oldMessage?.role === message.role && oldMessage.text === message.text
        ? oldMessage.isBookmarked === true
        : message.isBookmarked === true;
    if (
      !oldMessage ||
      oldMessage.role !== message.role ||
      oldMessage.text !== message.text ||
      (oldMessage.accent === true) !== (message.accent === true) ||
      oldMessage.mentionsUser !== message.mentionsUser ||
      (oldMessage.isBookmarked === true) !== preservedBookmark
    )
      conversationChanged = true;
    if (message.artifact?.detailAvailable && oldRow?.artifact_body) {
      const old = JSON.parse(oldRow.artifact_body) as MessageArtifact;
      if (
        JSON.stringify(summarizeMessageArtifact(old)) ===
        JSON.stringify(summary)
      )
        artifactBody = oldRow.artifact_body;
    }
    const body = JSON.stringify({
      ...message,
      artifact: summary,
      isBookmarked: preservedBookmark ? true : undefined,
    });
    if (!oldRow) {
      insert.run(
        session.id,
        seq,
        message.role,
        body,
        artifactBody,
        session.updatedAt,
      );
    } else if (
      oldRow.role !== message.role ||
      oldRow.body !== body ||
      oldRow.artifact_body !== artifactBody
    ) {
      update.run(message.role, body, artifactBody, session.id, seq);
    }
  });
  if ([...existing.keys()].some((seq) => seq >= session.messages.length)) {
    db.prepare(
      "DELETE FROM auxiliary_session_messages WHERE auxiliary_session_id = ? AND seq >= ?",
    ).run(session.id, session.messages.length);
  }
  return conversationChanged;
}
