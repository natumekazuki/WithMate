import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, it } from "node:test";

import { CREATE_V2_SCHEMA_SQL } from "../../src-electron/storage/database-schema-v2.js";
import { SessionStorageV2 } from "../../src-electron/session/session-storage-v2.js";

/** 旧世代ヘッダーのうち、互換読み込みのケースごとに差し替える値。 */
type V2SessionHeaderInput = {
  id?: string;
  taskTitle?: string;
  provider?: string;
  approvalMode?: string;
  codexSandboxMode?: string;
  model?: string;
  reasoningEffort?: string;
  customAgentName?: string;
  allowedAdditionalDirectoriesJson?: string;
  messageCount?: number;
  lastActiveAt?: number;
};

/** ディスク上へ V2 の初期スキーマを作り、読み書きの検証後に試験用データを片付ける。 */
async function withTempV2Database<T>(
  fn: (dbPath: string) => T | Promise<T>,
): Promise<T> {
  const dir = await mkdtemp(path.join(tmpdir(), "withmate-session-v2-read-"));
  const dbPath = path.join(dir, "withmate-v2.db");
  const db = new DatabaseSync(dbPath);
  try {
    db.exec("PRAGMA foreign_keys = ON;");
    for (const statement of CREATE_V2_SCHEMA_SQL) {
      db.exec(statement);
    }
  } finally {
    db.close();
  }

  try {
    return await fn(dbPath);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/** ストレージを通さず旧形式の会話ヘッダーを挿入し、後続の履歴に使う ID を返す。 */
function insertSessionHeader(
  db: DatabaseSync,
  input: V2SessionHeaderInput = {},
): string {
  const id = input.id ?? "session-1";
  db.prepare(
    `
    INSERT INTO sessions (
      id,
      task_title,
      status,
      updated_at,
      provider,
      catalog_revision,
      workspace_label,
      workspace_path,
      branch,
      session_kind,
      character_id,
      character_name,
      character_icon_path,
      character_theme_main,
      character_theme_sub,
      run_state,
      approval_mode,
      codex_sandbox_mode,
      model,
      reasoning_effort,
      custom_agent_name,
      allowed_additional_directories_json,
      thread_id,
      message_count,
      last_active_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `,
  ).run(
    id,
    input.taskTitle ?? "Runtime task",
    "idle",
    "2026-04-27T00:00:00.000Z",
    input.provider ?? "codex",
    1,
    "workspace-a",
    "workspace-a",
    "main",
    "default",
    "char-a",
    "A",
    "",
    "#6f8cff",
    "#6fb8c7",
    "idle",
    input.approvalMode ?? "never",
    input.codexSandboxMode ?? "workspace-write",
    input.model ?? "gpt-5.4-mini",
    input.reasoningEffort ?? "medium",
    input.customAgentName ?? "",
    input.allowedAdditionalDirectoriesJson ??
      JSON.stringify(["shared/reference"]),
    "thread-1",
    input.messageCount ?? 0,
    input.lastActiveAt ?? 1,
  );
  return id;
}

/** 指定順序と表示属性で旧履歴の行を挿入し、添付情報をひも付ける行 ID を返す。 */
function insertMessage(
  db: DatabaseSync,
  input: {
    sessionId: string;
    seq: number;
    role: "user" | "assistant";
    text: string;
    accent?: number;
    isBookmarked?: number;
    artifactAvailable?: number;
  },
): number {
  const result = db
    .prepare(
      `
    INSERT INTO session_messages (
      session_id,
      seq,
      role,
      text,
      accent,
      is_bookmarked,
      artifact_available,
      created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `,
    )
    .run(
      input.sessionId,
      input.seq,
      input.role,
      input.text,
      input.accent ?? 0,
      input.isBookmarked ?? 0,
      input.artifactAvailable ?? 0,
      "2026-04-27T00:00:00.000Z",
    );
  return Number(result.lastInsertRowid);
}

/** メッセージ行に V2 の JSON アーティファクトを付ける。 */
function insertArtifact(
  db: DatabaseSync,
  messageId: number,
  artifact: object,
): void {
  db.prepare(
    "INSERT INTO session_message_artifacts (message_id, artifact_json) VALUES (?, ?)",
  ).run(messageId, JSON.stringify(artifact));
}

/** 保存済みV2の会話やヘッダーを実DBから読み出す。 */
describe("SessionStorageV2", () => {
  /** 本文を挿入せず、ヘッダーだけでタイトル、作業領域、追加ディレクトリを取得する。 */
  it("listSessionSummaries は V2 sessions header から summary を復元する", async () => {
    await withTempV2Database((dbPath) => {
      const db = new DatabaseSync(dbPath);
      try {
        insertSessionHeader(db, {
          id: "session-summary",
          taskTitle: "Task title",
          allowedAdditionalDirectoriesJson: JSON.stringify([
            "shared/reference",
          ]),
        });
      } finally {
        db.close();
      }

      const storage = new SessionStorageV2(dbPath);
      try {
        const summaries = storage.listSessionSummaries();
        assert.equal(summaries.length, 1);
        assert.equal(summaries[0].id, "session-summary");
        assert.equal(summaries[0].taskTitle, "Task title");
        assert.deepEqual(summaries[0].allowedAdditionalDirectories, [
          "shared/reference",
        ]);
        assert.equal(summaries[0].workspacePath, "workspace-a");
      } finally {
        storage.close();
      }
    });
  });

  /** 旧表記を同じ provider とみなし、その候補の中から最終利用が最新の会話だけを選ぶ。 */
  it("getLatestSessionSummaryForProvider は legacy provider 表記を正規化して最新一件だけを返す", async () => {
    await withTempV2Database((dbPath) => {
      const db = new DatabaseSync(dbPath);
      try {
        insertSessionHeader(db, {
          id: "codex-old",
          provider: "codex",
          model: "gpt-old",
          lastActiveAt: 100,
        });
        insertSessionHeader(db, {
          id: "copilot-newest",
          provider: "copilot",
          model: "copilot-model",
          lastActiveAt: 300,
        });
        insertSessionHeader(db, {
          id: "codex-before",
          provider: "\tcodex\t",
          model: "gpt-before",
          lastActiveAt: 200,
        });
        insertSessionHeader(db, {
          id: "codex-latest",
          provider: "\nCodex\u00a0",
          model: "gpt-latest",
          reasoningEffort: "xhigh",
          approvalMode: "never",
          codexSandboxMode: "danger-full-access",
          customAgentName: "reviewer",
          lastActiveAt: 200,
        });
      } finally {
        db.close();
      }

      const storage = new SessionStorageV2(dbPath);
      try {
        const latest = storage.getLatestSessionSummaryForProvider("codex");
        assert.equal(latest?.id, "codex-latest");
        assert.equal(latest?.provider, "codex");
        assert.equal(latest?.model, "gpt-latest");
        assert.equal(latest?.reasoningEffort, "xhigh");
        assert.equal(latest?.approvalMode, "never");
        assert.equal(latest?.codexSandboxMode, "danger-full-access");
        assert.equal(latest?.customAgentName, "reviewer");
        assert.equal(
          storage.getLatestSessionSummaryForProvider("missing"),
          null,
        );
      } finally {
        storage.close();
      }
    });
  });

  // @test-value v2
  // kind = "invariant"
  // claim = "V2 session message はseq/artifactの復元とbookmark stateを同時に保持する"
  // oracle = { type = "contract", ref = "src-electron/session/session-storage-v6.ts: 永続化" }
  // fault = "V2 rowのis_bookmarkedを読み落とし、再構成したMessageからbookmark stateが消える"
  // observable = "SessionStorageV2.getSessionが返すmessageのisBookmarked"
  // observation_boundary = "public-boundary"
  // scope = "session-storage-v2 message bookmark read"
  // lifecycle = "permanent"
  // impact = "旧形式sessionを開いた時にbookmark filterの対象が欠落する"
  // distinction = "schema列確認とは別に、artifact joinとseq orderを通した実read projectionを確認する"
  // @end-test-value
  /** 挿入順でなく保存順を使い、履歴に関連するアーティファクトと空のストリームを復元する。 */
  it("getSession は messages を seq 順で復元し artifact と stream: [] を返す", async () => {
    await withTempV2Database((dbPath) => {
      const db = new DatabaseSync(dbPath);
      try {
        const sessionId = insertSessionHeader(db, {
          id: "session-with-messages",
          messageCount: 2,
        });
        insertMessage(db, {
          sessionId,
          seq: 2,
          role: "assistant",
          text: "second",
        });
        const userMessageId = insertMessage(db, {
          sessionId,
          seq: 0,
          role: "user",
          text: "first",
          accent: 1,
          isBookmarked: 1,
          artifactAvailable: 1,
        });
        insertArtifact(db, userMessageId, {
          title: "Result artifact",
          activitySummary: ["done"],
          changedFiles: [],
          runChecks: [],
        });
      } finally {
        db.close();
      }

      const storage = new SessionStorageV2(dbPath);
      try {
        const session = storage.getSession("session-with-messages");
        assert.ok(session);
        assert.deepEqual(session.stream, []);
        assert.deepEqual(
          session.messages.map((message) => message.text),
          ["first", "second"],
        );
        assert.equal(session.messages[0].role, "user");
        assert.equal(session.messages[0].accent, true);
        assert.equal(session.messages[0].isBookmarked, true);
        assert.deepEqual(session.messages[0].artifact, {
          title: "Result artifact",
          activitySummary: ["done"],
          changedFiles: [],
          runChecks: [],
        });
        assert.equal(session.messages[1].role, "assistant");
        assert.equal(session.messages[1].artifact, undefined);
      } finally {
        storage.close();
      }
    });
  });

  /** 破損した行を一覧へ混ぜず、個別読み込みでは破損を黙って既定値へ直さない。 */
  it("壊れた allowed_additional_directories_json は summary で skip し detail で throw する", async () => {
    await withTempV2Database((dbPath) => {
      const db = new DatabaseSync(dbPath);
      try {
        insertSessionHeader(db, {
          id: "session-valid",
          taskTitle: "Good session",
          allowedAdditionalDirectoriesJson: JSON.stringify(["shared/valid"]),
        });
        insertSessionHeader(db, {
          id: "session-bad-directories",
          taskTitle: "Bad session",
          allowedAdditionalDirectoriesJson: "{invalid",
        });
      } finally {
        db.close();
      }

      const storage = new SessionStorageV2(dbPath);
      try {
        assert.deepEqual(
          storage.listSessionSummaries().map((session) => session.id),
          ["session-valid"],
        );
        const pageIds = storage
          .listSessionSummaryPage({ scope: "recent", limit: 10 })
          .entries.map((session) => session.id);
        assert.deepEqual(
          new Set(pageIds),
          new Set(["session-valid", "session-bad-directories"]),
        );
        const openPage = storage.listSessionSummaryPage({
          scope: "open",
          sessionIds: [
            "session-valid",
            "session-bad-directories",
            "missing",
            "session-valid",
          ],
          searchText: "",
        });
        assert.deepEqual(openPage.entries.map((session) => session.id).sort(), [
          "session-bad-directories",
          "session-valid",
        ]);
        assert.equal(openPage.entries.length, 2);
        assert.equal(openPage.hasMore, false);
        assert.equal(openPage.nextCursor, null);
        assert.equal("provider" in openPage.entries[0]!, false);
        assert.throws(() => {
          storage.getSession("session-bad-directories");
        });
      } finally {
        storage.close();
      }
    });
  });
});
