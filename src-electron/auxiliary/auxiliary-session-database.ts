import type { DatabaseSync } from "node:sqlite";
import {
  buildAuxiliaryPreview,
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

/** Auxiliaryのメタデータと順序付き会話を別テーブルに保存するDDL。 */
export const CREATE_AUXILIARY_SESSIONS_TABLE_SQL = `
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
          `SELECT ${conversationMessageColumns("auxiliary_session_messages")}, artifact_body FROM auxiliary_session_messages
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
