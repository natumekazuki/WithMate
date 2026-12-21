import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import {
  copyFile,
  mkdir,
  mkdtemp,
  readFile,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { promisify } from "node:util";
import { RELEASED_V6_SCHEMA_SQL } from "./fixtures/released-v6-schema.js";
import { prepareAppDatabase } from "../../src-electron/storage/app-database-path.js";

const execFileAsync = promisify(execFile);
const sessionId = "companion-session-729";

/** 一時リポジトリで Git を実行し、参照名や OID の比較に使う標準出力を返す。 */
async function git(cwd: string, ...args: string[]): Promise<string> {
  const result = await execFileAsync("git", ["-C", cwd, ...args], {
    windowsHide: true,
  });
  return result.stdout.trim();
}

/** 現役 Main・Auxiliary と廃止 Companion の所有物を、管理 worktree とともに一時環境へ配置する。 */
async function fixture(t: TestContext) {
  const root = await mkdtemp(path.join(os.tmpdir(), "withmate-removal-"));
  /** テスト後に一時 DB とリポジトリ一式を取り除く。 */
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 3 }));
  const userData = path.join(root, "data");
  const repo = path.join(root, "repo");
  await mkdir(repo);
  await mkdir(userData);
  await git(repo, "init", "-b", "main");
  await git(repo, "config", "user.name", "Fixture");
  await git(repo, "config", "user.email", "fixture@example.invalid");
  await writeFile(path.join(repo, "keep.txt"), "normal workspace");
  await git(repo, "add", ".");
  await git(repo, "commit", "-m", "base");
  const base = await git(repo, "rev-parse", "HEAD");
  const ref = `refs/withmate/companion/${sessionId}/base`;
  const branch = `withmate/companion/${sessionId}`;
  const worktree = path.join(userData, "cw", "cs-729");
  await git(repo, "update-ref", ref, base);
  await mkdir(path.dirname(worktree));
  await git(repo, "worktree", "add", "-b", branch, worktree, base);
  await writeFile(
    path.join(worktree, "uncommitted.txt"),
    "owned unmerged work",
  );
  const previousPath = path.join(userData, "withmate-v6.db");
  const db = new DatabaseSync(previousPath);
  try {
    db.exec("PRAGMA foreign_keys = ON");
    db.exec(RELEASED_V6_SCHEMA_SQL);
    installReleasedLegacyAuxiliarySessionsTable(db);
    db.exec(`
      CREATE TABLE companion_groups (id TEXT PRIMARY KEY);
      CREATE TABLE companion_sessions (id TEXT PRIMARY KEY, group_id TEXT REFERENCES companion_groups(id), repo_root TEXT, target_branch TEXT, base_snapshot_ref TEXT, base_snapshot_commit TEXT, companion_branch TEXT, worktree_path TEXT);
      INSERT INTO companion_groups VALUES ('group-729');
      INSERT INTO sessions_v6 (id, title, state, provider_id, catalog_revision, model_id, approval_mode, created_at, updated_at, last_active_at, thread_id)
        VALUES ('main-729', 'Main task', 'active', 'codex', 1, 'fixture', 'never', 'now', 'now', 'now', 'keep-thread');
      INSERT INTO auxiliary_sessions (id, parent_session_id, status, created_at, updated_at, payload_json)
        VALUES
          ('aux-owned', '${sessionId}', 'active', 'now', 'now', json_object('id','aux-owned','parentSessionId','${sessionId}','messages',json_array())),
          ('aux-keep', 'main-729', 'active', 'now', 'now', json_object('id','aux-keep','parentSessionId','main-729','title','Kept Auxiliary','messages',json_array()));
      INSERT INTO app_settings VALUES ('ordinary-preference', 'keep-setting', 'now');
    `);
    db.prepare(
      "INSERT INTO companion_sessions VALUES (?, 'group-729', ?, 'main', ?, ?, ?, ?)",
    ).run(sessionId, repo, ref, base, branch, worktree);
  } finally {
    db.close();
  }
  const sessionFolder = path.join(userData, "session-files", sessionId);
  await mkdir(sessionFolder, { recursive: true });
  await writeFile(path.join(sessionFolder, "file.txt"), sessionId);
  return {
    root,
    userData,
    repo,
    worktree,
    previousPath,
    dbPath: path.join(userData, "withmate.sqlite"),
    ref,
    branch,
  };
}

/** 指定した DB の単一行を検査用に読み、後続の削除が接続に阻まれないよう直ちに閉じる。 */
function query<T>(dbPath: string, sql: string): T {
  const db = new DatabaseSync(dbPath);
  try {
    return db.prepare(sql).get() as T;
  } finally {
    db.close();
  }
}

/** 廃止済みの親 Session ID を持つ子を作れるよう、fixture の Auxiliary テーブルをリリース当時の形に戻す。 */
function installReleasedLegacyAuxiliarySessionsTable(db: DatabaseSync): void {
  db.exec(`
    PRAGMA foreign_keys = OFF;
    DROP TABLE auxiliary_sessions;
    CREATE TABLE auxiliary_sessions (
      id TEXT PRIMARY KEY,
      parent_session_id TEXT NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('active', 'closed')),
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      payload_json TEXT NOT NULL
    );
    CREATE INDEX idx_auxiliary_sessions_parent_updated
      ON auxiliary_sessions(parent_session_id, updated_at DESC);
    PRAGMA foreign_keys = ON;
  `);
}

/** 新しい稼働名に引き継いだ DB と管理コピーの行を整理し、元 DB と共有され得る資産を残す。 */
test("V6 handoff retires Companion rows without changing the source, attachments or Git", async (t) => {
  const f = await fixture(t);
  const backup = path.join(
    f.userData,
    "withmate-v6.db.migration-backup-123-456",
  );
  await copyFile(f.previousPath, backup);
  const source = await readFile(f.previousPath);
  const folder = path.join(f.userData, "session-files", sessionId);
  const blob = path.join(f.userData, "blobs", "payload.br");
  await mkdir(path.dirname(blob));
  await writeFile(blob, "archived blob");

  assert.equal(await prepareAppDatabase(f.userData), f.dbPath);
  for (const dbPath of [f.dbPath, backup]) {
    assert.equal(
      query(
        dbPath,
        "SELECT name FROM sqlite_schema WHERE tbl_name LIKE 'companion_%'",
      ),
      undefined,
    );
    assert.deepEqual(
      {
        ...query<{ thread_id: string }>(
          dbPath,
          "SELECT thread_id FROM sessions_v6 WHERE id = 'main-729'",
        ),
      },
      { thread_id: "keep-thread" },
    );
    assert.deepEqual(
      { ...query<{ id: string }>(dbPath, "SELECT id FROM auxiliary_sessions") },
      { id: "aux-keep" },
    );
  }
  assert.equal(
    await readFile(path.join(folder, "file.txt"), "utf8"),
    sessionId,
  );
  assert.equal(
    await readFile(path.join(f.worktree, "uncommitted.txt"), "utf8"),
    "owned unmerged work",
  );
  assert.equal(await readFile(blob, "utf8"), "archived blob");
  const main = await git(f.repo, "rev-parse", "main");
  assert.equal(await git(f.repo, "rev-parse", f.ref), main);
  assert.equal(await git(f.repo, "rev-parse", f.branch), main);
  assert.equal(
    query<{ title: string }>(
      f.dbPath,
      "SELECT title FROM auxiliary_sessions WHERE id = 'aux-keep'",
    ).title,
    "Kept Auxiliary",
  );
  assert.equal(
    query(
      f.dbPath,
      "SELECT name FROM pragma_table_info('auxiliary_sessions') WHERE name = 'payload_json'",
    ),
    undefined,
  );
  assert.equal(await prepareAppDatabase(f.userData), f.dbPath);
  assert.deepEqual(await readFile(f.previousPath), source);
});

/** 古いファイル削除計画は再生せず、V6 DBの未完了分だけを失敗後に再試行する。 */
test("V6 bootstrap retries database-only retirement without replaying a saved file plan", async (t) => {
  const f = await fixture(t);
  const backup = path.join(
    f.userData,
    "withmate-v6.db.migration-backup-123-456",
  );
  await copyFile(f.previousPath, backup);

  const savedPlan = JSON.stringify({ files: [{ path: f.worktree }] });
  for (const dbPath of [f.previousPath, backup]) {
    const db = new DatabaseSync(dbPath);
    try {
      db.prepare(
        "INSERT INTO app_settings VALUES ('companion_removal_pending', ?, 'now')",
      ).run(savedPlan);
    } finally {
      db.close();
    }
  }

  const backupDb = new DatabaseSync(backup);
  try {
    backupDb.exec(`
      CREATE TRIGGER interrupt_retirement BEFORE DELETE ON auxiliary_sessions
        WHEN OLD.id = 'aux-owned' BEGIN SELECT RAISE(ABORT, 'retry retirement'); END;
    `);
  } finally {
    backupDb.close();
  }
  await assert.rejects(prepareAppDatabase(f.userData), /retry retirement/);
  assert.equal(
    query(
      f.dbPath,
      "SELECT name FROM sqlite_schema WHERE name = 'companion_sessions'",
    ),
    undefined,
  );
  assert.ok(
    query(
      backup,
      "SELECT name FROM sqlite_schema WHERE name = 'companion_sessions'",
    ),
  );

  const retryDb = new DatabaseSync(backup);
  try {
    retryDb.exec("DROP TRIGGER interrupt_retirement");
  } finally {
    retryDb.close();
  }
  assert.equal(await prepareAppDatabase(f.userData), f.dbPath);
  assert.equal(
    query(
      backup,
      "SELECT name FROM sqlite_schema WHERE name = 'companion_sessions'",
    ),
    undefined,
  );
  assert.equal(
    query(
      backup,
      "SELECT setting_value FROM app_settings WHERE setting_key = 'companion_removal_pending'",
    ),
    undefined,
  );
  assert.equal(
    query<{ setting_value: string }>(
      f.previousPath,
      "SELECT setting_value FROM app_settings WHERE setting_key = 'companion_removal_pending'",
    ).setting_value,
    savedPlan,
  );
  assert.equal(
    await readFile(path.join(f.worktree, "uncommitted.txt"), "utf8"),
    "owned unmerged work",
  );
});

/** 現用V6が公開される前に中断した場合も、バックアップの整理を再試行してから新規作成する。 */
test("V6 bootstrap finishes backup-only retirement before creating a fresh DB", async (t) => {
  const f = await fixture(t);
  const backup = path.join(
    f.userData,
    "withmate-v6.db.migration-backup-123-456",
  );
  await rename(f.previousPath, backup);
  const db = new DatabaseSync(backup);
  try {
    db.exec(`
      CREATE TRIGGER interrupt_retirement BEFORE DELETE ON auxiliary_sessions
        WHEN OLD.id = 'aux-owned' BEGIN SELECT RAISE(ABORT, 'retry retirement'); END;
    `);
  } finally {
    db.close();
  }
  await assert.rejects(prepareAppDatabase(f.userData), /retry retirement/);
  await assert.rejects(readFile(f.dbPath), { code: "ENOENT" });
  assert.ok(
    query(
      backup,
      "SELECT name FROM sqlite_schema WHERE name = 'companion_sessions'",
    ),
  );

  const retryDb = new DatabaseSync(backup);
  try {
    retryDb.exec("DROP TRIGGER interrupt_retirement");
  } finally {
    retryDb.close();
  }
  assert.equal(await prepareAppDatabase(f.userData), f.dbPath);
  assert.equal(
    query(
      backup,
      "SELECT name FROM sqlite_schema WHERE name = 'companion_sessions'",
    ),
    undefined,
  );
  assert.equal(
    query<{ n: number }>(backup, "SELECT count(*) AS n FROM sessions_v6").n,
    1,
  );
  assert.equal(
    query<{ n: number }>(f.dbPath, "SELECT count(*) AS n FROM sessions_v6").n,
    0,
  );
});
