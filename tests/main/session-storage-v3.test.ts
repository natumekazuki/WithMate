import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { describe, it } from "node:test";

import { DEFAULT_APPROVAL_MODE } from "../../src-shared/settings/approval-mode.js";
import { buildNewSession } from "../../src-shared/session/session-state.js";
import type {
  MessageArtifact,
  Session,
} from "../../src-shared/session/session-state.js";
import type { CharacterRuntimeSnapshot } from "../../src-shared/character/character-catalog.js";
import {
  CREATE_V3_SCHEMA_SQL,
  V3_SUMMARY_JSON_MAX_LENGTH,
  V3_TEXT_PREVIEW_MAX_LENGTH,
} from "../../src-electron/storage/database-schema-v3.js";
import { SessionStorageV3 } from "../../src-electron/session/session-storage-v3.js";
import { TextBlobStore } from "../../src-electron/storage/text-blob-store.js";

/** V3 の SQLite と外部 blob 用の一時領域を用意し、検証後にまとめて処分する。 */
async function withTempV3Database<T>(
  fn: (input: { dbPath: string; blobRootPath: string }) => T | Promise<T>,
): Promise<T> {
  const dir = await mkdtemp(path.join(tmpdir(), "withmate-session-v3-"));
  const dbPath = path.join(dir, "withmate-v3.db");
  const blobRootPath = path.join(dir, "blobs");
  const db = new DatabaseSync(dbPath);
  try {
    db.exec("PRAGMA foreign_keys = ON;");
    for (const statement of CREATE_V3_SCHEMA_SQL) {
      db.exec(statement);
    }
  } finally {
    db.close();
  }

  try {
    return await fn({ dbPath, blobRootPath });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/** タイトルとワークスペースが識別可能なセッションを、V3 の保存テスト用に組み立てる。 */
function createSession(input: {
  id: string;
  taskTitle: string;
  workspaceLabel: string;
}): Session {
  const session = buildNewSession({
    taskTitle: input.taskTitle,
    workspaceLabel: input.workspaceLabel,
    workspacePath: `/${input.workspaceLabel}`,
    branch: "main",
    characterId: "char-v3",
    character: "V3",
    characterIconPath: "",
    characterThemeColors: { main: "#6f8cff", sub: "#6fb8c7" },
    approvalMode: DEFAULT_APPROVAL_MODE,
  });

  return {
    ...session,
    id: input.id,
    threadId: `thread-${input.id}`,
  };
}

/** 通常一覧から除くべき Character のランタイム情報を固定値から作り、必要な項目を上書きできるようにする。 */
function createCharacterRuntimeSnapshot(
  overrides?: Partial<CharacterRuntimeSnapshot>,
): CharacterRuntimeSnapshot {
  return {
    characterId: "char-v3",
    name: "V3",
    description: "保存済み Character",
    iconFilePath: "",
    theme: { main: "#6f8cff", sub: "#6fb8c7" },
    definitionMarkdown: "# Character\nV3 session runtime snapshot",
    definitionSha256: "sha256-session-v3",
    definitionByteSize: 48,
    snapshotAt: "2026-06-14T00:00:00.000Z",
    ...overrides,
  };
}

/** 操作や変更差分を含む成果物を作り、追跡用の値で SQLite と blob の保存先を判別できるようにする。 */
function createArtifact(sentinel: string): MessageArtifact {
  return {
    title: "V3 artifact",
    activitySummary: ["implemented"],
    operationTimeline: [
      {
        type: "edit",
        summary: "updated storage",
        details: `${sentinel}:operation-details`,
      },
    ],
    changedFiles: [
      {
        kind: "edit",
        path: "src-electron/session/session-storage-v3.ts",
        summary: "blob-backed messages",
        diffRows: [
          {
            kind: "add",
            rightNumber: 10,
            rightText: `${sentinel}:diff-row`,
          },
        ],
      },
    ],
    runChecks: [
      {
        label: "test",
        value: "pass",
      },
    ],
  };
}

/** 概要のサイズ制限を超える成果物を作り、長い詳細に追跡用の値を埋め込む。 */
function createLargeArtifact(sentinel: string): MessageArtifact {
  return {
    title: "Large V3 artifact",
    activitySummary: Array.from(
      { length: 120 },
      (_, index) => `activity-${index}-${sentinel}`,
    ),
    changedFiles: Array.from({ length: 140 }, (_, index) => ({
      kind: "edit",
      path: `src/generated/file-${index}.ts`,
      summary: `large changed file ${index} ${sentinel}`,
      diffRows: [
        {
          kind: "add",
          rightNumber: index + 1,
          rightText: `${sentinel}:diff-${index}`,
        },
      ],
    })),
    runChecks: Array.from({ length: 120 }, (_, index) => ({
      label: `check-${index}`,
      value: `${sentinel}:check-${index}`,
    })),
  };
}

/** SQLite の照会に必要なレコードが存在することを確認してから返す。 */
function readRequiredRow<T>(
  db: DatabaseSync,
  sql: string,
  ...params: SQLInputValue[]
): T {
  const row = db.prepare(sql).get(...params) as T | undefined;
  assert.ok(row);
  return row;
}

/** SQLite の照会結果から集計件数を数値にして取り出す。 */
function readCount(
  db: DatabaseSync,
  sql: string,
  ...params: SQLInputValue[]
): number {
  const row = readRequiredRow<{ count: number }>(db, sql, ...params);
  return Number(row.count);
}

/** V3の移行で使う本文・成果物の読み書きと、失敗後のblob保全を検証する。 */
describe("SessionStorageV3", () => {
  // @test-value v2
  // kind = "invariant"
  // claim = "V3 session upsert/get はblob-backed messageとbookmark stateを同時に保持する"
  // oracle = { type = "contract", ref = "src-electron/session/session-storage-v6.ts: 永続化" }
  // fault = "V3 message insert/selectまたはrow mappingがis_bookmarkedを落とす"
  // observable = "SessionStorageV3.getSessionが返すmessageのisBookmarked"
  // observation_boundary = "public-boundary"
  // scope = "session-storage-v3 message bookmark"
  // lifecycle = "permanent"
  // impact = "V3 sessionのbookmark filterが再起動後に誤った対象を表示する"
  // distinction = "blob text/artifactの復元と同じ通常経路でbookmark stateを確認し、schema testだけに依存しない"
  // @end-test-value
  /** 保存した本文と成果物を blob から復元し、ブックマークと Character ランタイム情報を個別取得で保持しつつ一覧に詳細を含めない。 */
  it("upsert -> list summaries -> get で message text と artifact を blob から復元する", async () => {
    await withTempV3Database(async ({ dbPath, blobRootPath }) => {
      const storage = new SessionStorageV3(dbPath, blobRootPath);
      const sentinel = "SENTINEL_SESSION_V3_ROUNDTRIP";
      const longText = `${"x".repeat(V3_TEXT_PREVIEW_MAX_LENGTH + 20)}${sentinel}:message-text`;
      const session = createSession({
        id: "session-v3-roundtrip",
        taskTitle: "V3 roundtrip",
        workspaceLabel: "workspace-v3",
      });
      const characterRuntimeSnapshot = createCharacterRuntimeSnapshot();

      try {
        const saved = await storage.upsertSession({
          ...session,
          characterRuntimeSnapshot,
          messages: [
            {
              role: "user",
              text: longText,
              accent: true,
              isBookmarked: true,
              artifact: createArtifact(sentinel),
            },
            {
              role: "assistant",
              text: "short assistant reply",
            },
          ],
        });

        assert.equal(saved.messages[0]?.text, longText);
        assert.equal(
          (await storage.listSessions())[0]?.messages[0]?.text,
          longText,
        );

        const summaries = await storage.listSessionSummaries();
        assert.equal(summaries.length, 1);
        assert.equal(summaries[0]?.id, "session-v3-roundtrip");
        assert.equal(summaries[0]?.taskTitle, "V3 roundtrip");
        assert.equal("characterRuntimeSnapshot" in (summaries[0] ?? {}), false);

        const loaded = await storage.getSession("session-v3-roundtrip");
        assert.ok(loaded);
        assert.deepEqual(
          loaded.characterRuntimeSnapshot,
          characterRuntimeSnapshot,
        );
        assert.deepEqual(loaded.stream, []);
        assert.deepEqual(
          loaded.messages.map((message) => message.text),
          [longText, "short assistant reply"],
        );
        assert.equal(loaded.messages[0]?.accent, true);
        assert.equal(loaded.messages[0]?.isBookmarked, true);
        assert.equal(loaded.messages[0]?.artifact?.detailAvailable, true);
        assert.equal(
          loaded.messages[0]?.artifact?.changedFiles[0]?.diffRows.length,
          0,
        );
        assert.deepEqual(
          await storage.getSessionMessageArtifact("session-v3-roundtrip", 0),
          createArtifact(sentinel),
        );
      } finally {
        storage.close();
      }
    });
  });

  // @test-value v2
  // kind = "contract"
  // claim = "V3の大きなartifactはpreviewを制限しfull detailをblobに保持する"
  // oracle = { type = "contract", ref = "src-electron/session/session-storage-v3.ts: upsertSession" }
  // fault = "preview上限を超えるかfull detailを失う"
  // observable = "SQLite preview長と取得したfull artifact"
  // observation_boundary = "public-boundary"
  // scope = "legacy V3 artifact storage"
  // lifecycle = "characterization"
  // review_when = "V3移行元の読取りと旧Session store生成経路を廃止する時"
  // @end-test-value
  /** 大きな成果物の概要が DB の長さ制限内に収まっても、詳細の取得では元の成果物を復元できる。 */
  it("large artifact summary は DB 上限内に丸めつつ full artifact blob を保持する", async () => {
    await withTempV3Database(async ({ dbPath, blobRootPath }) => {
      const storage = new SessionStorageV3(dbPath, blobRootPath);
      const sentinel = "SENTINEL_LARGE_ARTIFACT";
      const artifact = createLargeArtifact(sentinel);
      const session = createSession({
        id: "session-v3-large-artifact",
        taskTitle: "V3 large artifact",
        workspaceLabel: "workspace-large-artifact",
      });

      try {
        await storage.upsertSession({
          ...session,
          messages: [{ role: "assistant", text: "large artifact", artifact }],
        });

        const loaded = await storage.getSession(session.id);
        assert.ok(loaded);
        assert.equal(loaded.messages[0]?.artifact?.detailAvailable, true);
        assert.equal(
          (loaded.messages[0]?.artifact?.changedFiles.length ?? 0) <
            artifact.changedFiles.length,
          true,
        );
        assert.equal(
          (
            await storage.getSessionMessageArtifact(session.id, 0)
          )?.changedFiles.at(-1)?.diffRows[0]?.rightText,
          `${sentinel}:diff-139`,
        );
      } finally {
        storage.close();
      }

      const db = new DatabaseSync(dbPath, { readOnly: true });
      try {
        const row = readRequiredRow<{ artifact_summary_json: string }>(
          db,
          `SELECT artifact_summary_json FROM session_message_artifacts`,
        );
        assert.equal(
          row.artifact_summary_json.length <= V3_SUMMARY_JSON_MAX_LENGTH,
          true,
        );
      } finally {
        db.close();
      }
    });
  });

  // @test-value v2
  // kind = "contract"
  // claim = "V3 Session保存のDB失敗時は未参照blob fileを残さない"
  // oracle = { type = "contract", ref = "src-electron/session/session-storage-v3.ts: upsertSession" }
  // fault = "transaction失敗後にorphan blob fileを残す"
  // observable = "失敗後のblob file一覧とDB row"
  // observation_boundary = "public-boundary"
  // scope = "legacy V3 failed write cleanup"
  // lifecycle = "characterization"
  // review_when = "V3移行元の読取りと旧Session store生成経路を廃止する時"
  // @end-test-value
  /** V3 の DB トランザクションに失敗した場合、コミットされなかった blob のファイルと参照行が残らない。 */
  it("DB transaction が失敗した場合は永続化されなかった blob file を cleanup する", async () => {
    await withTempV3Database(async ({ dbPath, blobRootPath }) => {
      const storage = new SessionStorageV3(dbPath, blobRootPath);
      const session = createSession({
        id: "session-v3-rollback",
        taskTitle: "V3 rollback",
        workspaceLabel: "workspace-rollback",
      });
      const db = new DatabaseSync(dbPath);
      try {
        db.exec(`
          CREATE TRIGGER fail_session_artifact_insert
          BEFORE INSERT ON session_message_artifacts
          BEGIN
            SELECT RAISE(FAIL, 'forced artifact insert failure');
          END;
        `);
      } finally {
        db.close();
      }

      try {
        await assert.rejects(() =>
          storage.upsertSession({
            ...session,
            messages: [
              {
                role: "assistant",
                text: "message that writes a blob before DB insert fails",
                artifact: createArtifact("SENTINEL_SESSION_V3_ROLLBACK"),
              },
            ],
          }),
        );

        const blobStore = new TextBlobStore(blobRootPath);
        const report = await blobStore.collectGarbage({
          referencedBlobIds: [],
          dryRun: true,
        });
        assert.deepEqual(report.orphanBlobIds, []);
        const db = new DatabaseSync(dbPath);
        try {
          assert.equal(
            readCount(db, "SELECT COUNT(*) AS count FROM blob_objects"),
            0,
          );
        } finally {
          db.close();
        }
      } finally {
        storage.close();
      }
    });
  });
});
