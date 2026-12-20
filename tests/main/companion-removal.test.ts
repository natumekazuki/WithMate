import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import {
  copyFile,
  mkdir,
  mkdtemp,
  readFile,
  rename,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { promisify } from "node:util";
import { ensureV6Schema } from "../../src-electron/storage/database-schema-v6.js";
import { RELEASED_V6_SCHEMA_SQL } from "./fixtures/released-v6-schema.js";
import { removeCompanionData } from "../../src-electron/storage/migrations/companion-removal.js";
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
async function fixture(t: TestContext, sharedAttachment = false) {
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
  const dbPath = path.join(userData, "withmate.sqlite");
  const db = new DatabaseSync(dbPath);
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
        VALUES ('aux-owned', '${sessionId}', 'active', 'now', 'now', '{}'), ('aux-keep', 'main-729', 'active', 'now', 'now', '{}');
      INSERT INTO app_settings VALUES ('ordinary-preference', 'keep-setting', 'now');
    `);
    db.prepare(
      "INSERT INTO companion_sessions VALUES (?, 'group-729', ?, 'main', ?, ?, ?, ?)",
    ).run(sessionId, repo, ref, base, branch, worktree);
    if (sharedAttachment) {
      const sharedPath = path
        .join(userData, "session-files", sessionId, "shared.txt")
        .replaceAll("\\", "/");
      db.prepare(
        "INSERT INTO session_messages_v6 (session_id, seq, role, body, created_at) VALUES ('main-729', 1, 'user', ?, 'now')",
      ).run(
        JSON.stringify({
          text: "Shared attachment [file](<" + sharedPath + ">)",
        }),
      );
    }
  } finally {
    db.close();
  }
  for (const id of [
    sessionId,
    "aux-owned",
    "main-729",
    "aux-keep",
    "unrelated-companion-name",
  ]) {
    const directory = path.join(userData, "session-files", id);
    await mkdir(directory, { recursive: true });
    await writeFile(path.join(directory, "file.txt"), id);
  }
  if (sharedAttachment)
    await writeFile(
      path.join(userData, "session-files", sessionId, "shared.txt"),
      "live attachment",
    );
  return {
    root,
    userData,
    repo,
    worktree,
    dbPath,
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

// @test-value v2
// kind = "invariant"
// claim = "起動前migrationは複数のV6 DBと保存領域から専有物を削除し、通常会話・設定を維持する"
// oracle = { type = "contract", ref = "https://github.com/natumekazuki/WithMate/issues/729" }
// fault = "単一V6だけを整理してV6バックアップに専有物を残す、または共有保存物を巻き込む"
// observable = "実DBのschema/行、SessionFolderの存在、Git refとWorkspace内容、更新後の再起動結果"
// observation_boundary = "public-boundary"
// scope = "bootstrap data removal"
// lifecycle = "permanent"
// impact = "リリース更新時の実データ誤削除と専有データ取り残しを防ぐ"
// distinction = "型・buildでは保証できない複数実SQLiteとfilesystem/Gitの更新境界を確認する"
// risk_tags = ["irreversible-data-loss", "privacy"]
// @end-test-value
/** 起動時の削除は管理下の DB コピーを横断するが、現役 Session・他設定・普通の workspace は維持し、完了後の起動では繰り返さない。 */
test("bootstrap removes owned data across managed database copies and preserves live owners", async (t) => {
  const f = await fixture(t);
  const backup = path.join(
    f.userData,
    "withmate-v6.db.migration-backup-123-456",
  );
  await copyFile(f.dbPath, backup);
  const previousPath = path.join(f.userData, "withmate-v6.db");
  await rename(f.dbPath, previousPath);
  const previous = await readFile(previousPath);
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
        ...query<Record<string, unknown>>(
          dbPath,
          "SELECT thread_id FROM sessions_v6 WHERE id='main-729'",
        ),
      },
      { thread_id: "keep-thread" },
    );
    assert.equal(
      query<{ n: number }>(dbPath, "SELECT count(*) n FROM auxiliary_sessions")
        .n,
      1,
    );
    assert.equal(
      query<{ setting_value: string }>(
        dbPath,
        "SELECT setting_value FROM app_settings WHERE setting_key='ordinary-preference'",
      ).setting_value,
      "keep-setting",
    );
  }
  assert.equal(
    existsSync(path.join(f.userData, "session-files", sessionId)),
    false,
  );
  assert.equal(
    existsSync(path.join(f.userData, "session-files", "aux-owned")),
    false,
  );
  for (const id of ["main-729", "aux-keep", "unrelated-companion-name"])
    assert.equal(
      await readFile(
        path.join(f.userData, "session-files", id, "file.txt"),
        "utf8",
      ),
      id,
    );
  assert.equal(existsSync(f.worktree), false);
  assert.equal(
    await readFile(path.join(f.repo, "keep.txt"), "utf8"),
    "normal workspace",
  );
  assert.equal(
    await git(
      f.repo,
      "for-each-ref",
      "--format=%(refname)",
      "refs/withmate",
      "refs/heads/withmate",
    ),
    "",
  );
  assert.equal(
    query(
      f.dbPath,
      "SELECT setting_value FROM app_settings WHERE setting_key='companion_removal_pending'",
    ),
    undefined,
  );
  assert.equal(await prepareAppDatabase(f.userData), f.dbPath);
  assert.deepEqual(await readFile(previousPath), previous);
});

// @test-value v2
// kind = "invariant"
// claim = "過去のrepositoryとworktreeが既にない記録も撤去し、通常Sessionを保持してDB起動を継続する"
// oracle = { type = "contract", ref = "https://github.com/natumekazuki/WithMate/issues/729" }
// fault = "退役済みCompanionの古い参照先を必須にして通常Sessionの起動を止める"
// observable = "bootstrapのDB path、専用schema/pendingの不在、通常会話・移動済みWorkspaceの本文"
// observation_boundary = "public-boundary"
// scope = "bootstrap removal with obsolete repository paths"
// lifecycle = "permanent"
// impact = "過去の作業directoryを削除・移動した利用者の更新後の起動不能を防ぐ"
// distinction = "実SQLiteとfilesystemを用いて過去path不在のままbootstrapを通し、型検査では判定できない更新時の契約を検証する"
// @end-test-value
/** 廃止済みのリポジトリが元の場所になくても旧 DB と SessionFolder を整理でき、移動済みの Git 作業物には触れない。 */
test("bootstrap clears obsolete Companion paths without requiring the retired repository", async (t) => {
  const f = await fixture(t);
  const retainedRepo = path.join(f.root, "moved-repository");
  const retainedWorktree = path.join(f.root, "moved-worktree");
  await rename(f.repo, retainedRepo);
  await rename(f.worktree, retainedWorktree);
  const db = new DatabaseSync(f.dbPath);
  try {
    // コピーしたデータベースは、元の `userData` ディレクトリを参照している場合がある。
    db.prepare("UPDATE companion_sessions SET worktree_path = ?").run(
      path.join(f.root, "old-userdata", "cw", "cs-729"),
    );
  } finally {
    db.close();
  }
  const backup = path.join(
    f.userData,
    "withmate-v6.db.migration-backup-456-789",
  );
  await copyFile(f.dbPath, backup);

  assert.equal(await prepareAppDatabase(f.userData), f.dbPath);

  for (const dbPath of [f.dbPath, backup]) {
    assert.equal(
      query(
        dbPath,
        "SELECT name FROM sqlite_schema WHERE name='companion_sessions'",
      ),
      undefined,
    );
    assert.equal(
      query(
        dbPath,
        "SELECT setting_value FROM app_settings WHERE setting_key='companion_removal_pending'",
      ),
      undefined,
    );
    assert.equal(
      query<{ thread_id: string }>(
        dbPath,
        "SELECT thread_id FROM sessions_v6 WHERE id='main-729'",
      ).thread_id,
      "keep-thread",
    );
    assert.equal(
      query<{ n: number }>(
        dbPath,
        "SELECT count(*) n FROM auxiliary_sessions WHERE id='aux-keep'",
      ).n,
      1,
    );
  }
  assert.equal(
    existsSync(path.join(f.userData, "session-files", sessionId)),
    false,
  );
  assert.equal(
    await readFile(
      path.join(f.userData, "session-files", "main-729", "file.txt"),
      "utf8",
    ),
    "main-729",
  );
  assert.equal(
    await readFile(path.join(retainedRepo, "keep.txt"), "utf8"),
    "normal workspace",
  );
  assert.equal(
    await readFile(path.join(retainedWorktree, "uncommitted.txt"), "utf8"),
    "owned unmerged work",
  );
  assert.equal(await prepareAppDatabase(f.userData), f.dbPath);
});

// @test-value v2
// kind = "invariant"
// claim = "ファイル削除とDB適用の中断後に対象情報を保持し未完了段階を再開する"
// oracle = { type = "contract", ref = "https://github.com/natumekazuki/WithMate/issues/729" }
// fault = "失敗を完了扱いし、ファイル位置や専有IDを失って残件を再開できない"
// observable = "中断時の例外/pendingと専用schema、再実行後の物理削除/進捗消去"
// observation_boundary = "public-boundary"
// scope = "bootstrap removal interruption"
// lifecycle = "permanent"
// impact = "更新途中の中断で専有データが永久に残ることを防ぐ"
// distinction = "実処理の段階間で停止し永続化された進捗を次の呼出しで利用する"
// @end-test-value
/** ファイル処理と DB 処理の両方で中断した場合、pending の記録を使ってやり直し、専有ファイル・参照・テーブルを最後まで除去する。 */
test("resumes after file and database phase interruptions", async (t) => {
  const f = await fixture(t);
  let files = 0;
  await assert.rejects(
    removeCompanionData(f.userData, {
      /** 指定のフェーズで中断し、再開時の動作を確かめる。 */
      onProgress(phase) {
        if (phase === "files" && ++files === 2)
          throw new Error("interrupt files");
      },
    }),
    /incomplete.*interrupt files/,
  );
  assert.ok(
    query(
      f.dbPath,
      "SELECT name FROM sqlite_schema WHERE name='companion_sessions'",
    ),
  );
  assert.ok(
    query(
      f.dbPath,
      "SELECT setting_value FROM app_settings WHERE setting_key='companion_removal_pending'",
    ),
  );
  const oldBlobId = "a".repeat(64);
  const oldBlob = path.join(
    f.userData,
    "blobs",
    "v3",
    "aa",
    "aa",
    oldBlobId + ".br",
  );
  await mkdir(path.dirname(oldBlob), { recursive: true });
  await writeFile(oldBlob, "archived blob");
  const { dev, ino, birthtimeMs } = await stat(oldBlob);
  const pendingDb = new DatabaseSync(f.dbPath);
  try {
    // v10.0.0 が保存した計画には旧 Blob の物理削除先も含まれた。
    pendingDb
      .prepare(
        "UPDATE app_settings SET setting_value = json_insert(setting_value, '$.files[#]', json(?), '$.databases[0].data.ownedBlobIds[#]', ?) WHERE setting_key = 'companion_removal_pending'",
      )
      .run(
        JSON.stringify({
          path: oldBlob,
          identity: { device: dev, inode: ino, born: birthtimeMs },
          done: false,
        }),
        oldBlobId,
      );
  } finally {
    pendingDb.close();
  }
  await assert.rejects(
    removeCompanionData(f.userData, {
      /** 指定のフェーズで中断し、再開時の動作を確かめる。 */
      onProgress(phase) {
        if (phase === "database") throw new Error("interrupt database");
      },
    }),
    /incomplete.*interrupt database/,
  );
  assert.equal(existsSync(f.worktree), false);
  await removeCompanionData(f.userData);
  assert.equal(await readFile(oldBlob, "utf8"), "archived blob");
  assert.equal(
    existsSync(path.join(f.userData, "session-files", sessionId)),
    false,
  );
  assert.equal(
    await git(
      f.repo,
      "for-each-ref",
      "--format=%(refname)",
      `refs/heads/${f.branch}`,
      f.ref,
    ),
    "",
  );
  assert.equal(
    query(
      f.dbPath,
      "SELECT name FROM sqlite_schema WHERE name='companion_sessions'",
    ),
    undefined,
  );
  assert.equal(
    query(
      f.dbPath,
      "SELECT setting_value FROM app_settings WHERE setting_key='companion_removal_pending'",
    ),
    undefined,
  );
});

// @test-value v2
// kind = "invariant"
// claim = "中断後に同名で作られた別directoryへ古い削除要求を適用しない"
// oracle = { type = "contract", ref = "https://github.com/natumekazuki/WithMate/issues/729" }
// fault = "保存済みpathだけで再削除し置き換え後の無関係な内容を消す"
// observable = "再実行の拒否、置換directory内ファイルの保全、未完了進捗"
// observation_boundary = "public-boundary"
// scope = "removal replay ownership"
// lifecycle = "permanent"
// impact = "再開処理による利用者データの不可逆な誤削除を防ぐ"
// distinction = "一時filesystemの実directory identity変化を用いる"
// risk_tags = ["irreversible-data-loss"]
// @end-test-value
/** 保存済み計画上の SessionFolder が別のディレクトリになっていれば、再開時に拒否して置換先のファイルを残す。 */
test("refuses replacement directories when replaying a pending removal", async (t) => {
  const f = await fixture(t);
  await assert.rejects(
    removeCompanionData(f.userData, {
      /** 指定のフェーズで中断し、再開時の動作を確かめる。 */
      onProgress(phase) {
        if (phase === "files") throw new Error("interrupt");
      },
    }),
    /incomplete/,
  );
  const directory = path.join(f.userData, "session-files", sessionId);
  await rename(directory, path.join(f.root, "retained-original"));
  await mkdir(directory);
  await writeFile(path.join(directory, "keep.txt"), "unrelated replacement");
  await assert.rejects(removeCompanionData(f.userData), /replaced/);
  assert.equal(
    await readFile(path.join(directory, "keep.txt"), "utf8"),
    "unrelated replacement",
  );
});

// @test-value v2
// kind = "invariant"
// claim = "SessionFolderが共有先へのlinkならmigrationは削除せず明示的に停止する"
// oracle = { type = "contract", ref = "https://github.com/natumekazuki/WithMate/issues/729" }
// fault = "リンクを辿り通常WorkspaceやuserData外を再帰削除する"
// observable = "migrationエラーとリンク先の通常ファイル保全"
// observation_boundary = "public-boundary"
// scope = "removal filesystem boundary"
// lifecycle = "permanent"
// impact = "共有directoryと任意パスの誤削除を防ぐ"
// distinction = "OS上のsymlink/junctionで実境界を確認する"
// risk_tags = ["irreversible-data-loss"]
// @end-test-value
/** 旧 SessionFolder がリンクなら削除を止め、リンク先の通常 workspace と旧 DB を保持する。 */
test("rejects a linked SessionFolder before deleting its target", async (t) => {
  const f = await fixture(t);
  const directory = path.join(f.userData, "session-files", sessionId);
  await rm(directory, { recursive: true });
  await symlink(
    f.repo,
    directory,
    process.platform === "win32" ? "junction" : "dir",
  );
  await assert.rejects(removeCompanionData(f.userData), /symbolic link/);
  assert.equal(
    await readFile(path.join(f.repo, "keep.txt"), "utf8"),
    "normal workspace",
  );
  assert.ok(
    query(
      f.dbPath,
      "SELECT name FROM sqlite_schema WHERE name='companion_sessions'",
    ),
  );
});

/** 現用 V6 の共有添付を残し、旧Blobルートに触れず起動できる。 */
test("V6 bootstrap keeps live attachments without inspecting archived blobs", async (t) => {
  const f = await fixture(t, true);
  const retiredBlobPath = path.join(f.userData, "blobs", "v3");
  await mkdir(path.dirname(retiredBlobPath));
  await writeFile(retiredBlobPath, "old blob files are not inspected");

  assert.equal(await prepareAppDatabase(f.userData), f.dbPath);
  assert.equal(
    await readFile(
      path.join(f.userData, "session-files", sessionId, "shared.txt"),
      "utf8",
    ),
    "live attachment",
  );
  assert.equal(
    existsSync(path.join(f.userData, "session-files", sessionId, "file.txt")),
    false,
  );
  assert.equal(
    await readFile(retiredBlobPath, "utf8"),
    "old blob files are not inspected",
  );
});

/** 旧DBの参照を照合しないため、通常起動・計画の再開の両方で共有され得る物理ファイルを保全する。 */
test("retired databases prevent physical Companion cleanup even when resuming a V6 plan", async (t) => {
  for (const resume of [false, true]) {
    const f = await fixture(t);
    if (resume) {
      await assert.rejects(
        removeCompanionData(f.userData, {
          /** V6のみの状態で削除計画を保存し、物理削除の直前で中断する。 */
          onProgress(phase) {
            if (phase === "files")
              throw new Error("interrupted before deletion");
          },
        }),
        /interrupted before deletion/,
      );
    }
    const attachment = path.join(
      f.userData,
      "session-files",
      sessionId,
      "file.txt",
    );
    const oldPath = path.join(f.userData, "withmate-v3.db");
    const archive = new DatabaseSync(oldPath);
    try {
      archive.exec(
        "PRAGMA user_version = 3; CREATE TABLE sessions (id TEXT, payload_json TEXT);",
      );
      archive
        .prepare("INSERT INTO sessions VALUES (?, ?)")
        .run("archived-session", JSON.stringify({ attachment }));
    } finally {
      archive.close();
    }
    const archivedBytes = await readFile(oldPath);
    const previous = path.join(f.userData, "withmate-v6.db");
    if (!resume) await rename(f.dbPath, previous);

    assert.equal(await prepareAppDatabase(f.userData), f.dbPath);
    assert.equal(await readFile(attachment, "utf8"), sessionId);
    assert.equal(
      await readFile(path.join(f.worktree, "uncommitted.txt"), "utf8"),
      "owned unmerged work",
    );
    assert.ok(await git(f.repo, "rev-parse", f.ref));
    assert.deepEqual(await readFile(oldPath), archivedBytes);
    if (!resume) {
      assert.ok(query(previous, "SELECT id FROM companion_sessions"));
      assert.equal(await prepareAppDatabase(f.userData), f.dbPath);
      assert.equal(await readFile(attachment, "utf8"), sessionId);
    }
    assert.equal(
      query(
        f.dbPath,
        "SELECT name FROM sqlite_schema WHERE name = 'companion_sessions'",
      ),
      undefined,
    );
  }
});

// @test-value v2
// kind = "invariant"
// claim = "backupと現DBのbase commitが異なっても退役済みGit資産を撤去し、ref削除の各中断点からmigrationを再開する"
// oracle = { type = "contract", ref = "https://github.com/natumekazuki/WithMate/issues/729" }
// fault = "backupの古いbase値で拒否する、またはworktree/branch削除後に削除対象情報を失う"
// observable = "2段階のlock失敗とpending/schema保持、解除後のref/schema削除"
// observation_boundary = "public-boundary"
// scope = "multi-generation Git removal recovery"
// lifecycle = "permanent"
// impact = "更新時の部分削除でアプリが恒久的に起動不能になることを防ぐ"
// distinction = "保存済みDBとGit lockを使用しhelper単体ではなくbootstrapの進捗引継ぎを通す"
// @end-test-value
/** DB コピーの状態が違っても、ブランチと base ref の削除に順番に失敗した処理を再開し、両方の DB を整理する。 */
test("resumes branch and base ref failures across differing database snapshots", async (t) => {
  const f = await fixture(t);
  const backup = path.join(
    f.userData,
    "withmate-v6.db.migration-backup-789-123",
  );
  await copyFile(f.dbPath, backup);
  await git(f.worktree, "add", ".");
  await git(f.worktree, "commit", "-m", "updated base snapshot");
  const currentBase = await git(f.worktree, "rev-parse", "HEAD");
  await git(f.repo, "update-ref", f.ref, currentBase);
  const db = new DatabaseSync(f.dbPath);
  db.prepare("UPDATE companion_sessions SET base_snapshot_commit = ?").run(
    currentBase,
  );
  db.close();
  const branchLock = path.join(
    f.repo,
    ".git",
    "refs",
    "heads",
    `${f.branch}.lock`,
  );
  const baseLock = path.join(f.repo, ".git", `${f.ref}.lock`);
  await writeFile(branchLock, "fixture lock");
  await assert.rejects(removeCompanionData(f.userData), /incomplete/);
  assert.equal(existsSync(f.worktree), false);
  assert.ok(
    query(
      f.dbPath,
      "SELECT name FROM sqlite_schema WHERE name='companion_sessions'",
    ),
  );
  await rm(branchLock);
  await writeFile(baseLock, "fixture lock");
  await assert.rejects(removeCompanionData(f.userData), /incomplete/);
  assert.equal(
    await git(
      f.repo,
      "for-each-ref",
      "--format=%(refname)",
      `refs/heads/${f.branch}`,
    ),
    "",
  );
  assert.ok(
    query(
      f.dbPath,
      "SELECT setting_value FROM app_settings WHERE setting_key='companion_removal_pending'",
    ),
  );
  await rm(baseLock);
  await removeCompanionData(f.userData);
  assert.equal(
    await git(f.repo, "for-each-ref", "--format=%(refname)", f.ref),
    "",
  );
  for (const dbPath of [f.dbPath, backup])
    assert.equal(
      query(
        dbPath,
        "SELECT name FROM sqlite_schema WHERE name='companion_sessions'",
      ),
      undefined,
    );
});

/** 再開時に再作成された worktree と branch の実体を保全する。 */
test("keeps recreated worktree paths and branches when resuming a base ref failure", async (t) => {
  const f = await fixture(t);
  const mainOid = await git(f.repo, "rev-parse", "main");
  const baseLock = path.join(f.repo, ".git", `${f.ref}.lock`);
  await writeFile(baseLock, "fixture lock");
  await assert.rejects(removeCompanionData(f.userData), /incomplete/);
  assert.equal(existsSync(f.worktree), false);
  assert.equal(
    await git(
      f.repo,
      "for-each-ref",
      "--format=%(refname)",
      `refs/heads/${f.branch}`,
    ),
    "",
  );

  await mkdir(f.worktree);
  await writeFile(path.join(f.worktree, "keep.txt"), "new unrelated work");
  const replacementOid = await git(
    f.repo,
    "commit-tree",
    `${mainOid}^{tree}`,
    "-m",
    "new unrelated branch",
  );
  await git(f.repo, "update-ref", `refs/heads/${f.branch}`, replacementOid);
  await rm(baseLock);
  await removeCompanionData(f.userData);

  assert.equal(
    await readFile(path.join(f.worktree, "keep.txt"), "utf8"),
    "new unrelated work",
  );
  assert.equal(
    await git(f.repo, "rev-parse", `refs/heads/${f.branch}`),
    replacementOid,
  );
  assert.equal(await git(f.repo, "rev-parse", "main"), mainOid);
  assert.equal(
    await git(f.repo, "for-each-ref", "--format=%(refname)", f.ref),
    "",
  );
  assert.equal(
    query(
      f.dbPath,
      "SELECT name FROM sqlite_schema WHERE name='companion_sessions'",
    ),
    undefined,
  );
  assert.equal(
    query(
      f.dbPath,
      "SELECT setting_value FROM app_settings WHERE setting_key='companion_removal_pending'",
    ),
    undefined,
  );
});

// @test-value v2
// kind = "invariant"
// claim = "削除計画後に置換された未処理worktreeは元のdirectoryと区別して削除を拒否する"
// oracle = { type = "contract", ref = "https://github.com/natumekazuki/WithMate/issues/729" }
// fault = "保存した専用pathに新しく置かれたdirectoryを元のworktreeとして削除する"
// observable = "replacement拒否、置換directoryと退避した元worktreeの本文保持、pending保持"
// observation_boundary = "public-boundary"
// scope = "bootstrap worktree identity"
// lifecycle = "permanent"
// impact = "未処理worktreeを再開するときの無関係ファイル損失を防ぐ"
// distinction = "Git登録のpathを残したまま実directoryを置換し、SessionFolderのidentity testとは別のGit経路を検証する"
// risk_tags = ["irreversible-data-loss"]
// @end-test-value
/** 計画後に worktree 本体が入れ替わった場合は処理を続けず、旧作業と置換先の双方を残したまま pending を保持する。 */
test("refuses a worktree replaced after the removal plan was saved", async (t) => {
  const f = await fixture(t);
  await assert.rejects(
    removeCompanionData(f.userData, {
      /** 指定のフェーズで中断し、再開時の動作を確かめる。 */
      onProgress(phase) {
        if (phase === "git") throw new Error("interrupt before Git");
      },
    }),
    /interrupt before Git/,
  );
  const original = path.join(f.root, "retained-worktree");
  await rename(f.worktree, original);
  await mkdir(f.worktree);
  await writeFile(path.join(f.worktree, "keep.txt"), "replacement directory");

  await assert.rejects(removeCompanionData(f.userData), /replaced/);
  assert.equal(
    await readFile(path.join(f.worktree, "keep.txt"), "utf8"),
    "replacement directory",
  );
  assert.equal(
    await readFile(path.join(original, "uncommitted.txt"), "utf8"),
    "owned unmerged work",
  );
  assert.ok(
    query(
      f.dbPath,
      "SELECT setting_value FROM app_settings WHERE setting_key='companion_removal_pending'",
    ),
  );
});

// @test-value v2
// kind = "invariant"
// claim = "未処理refの現在OIDを削除計画時点と照合し、置換されたbranchまたはbase refを削除しない"
// oracle = { type = "contract", ref = "https://github.com/natumekazuki/WithMate/issues/729" }
// fault = "古いpendingから同名の新しいrefを削除する、または拒否前にworktreeを消す"
// observable = "branch/base refの各置換での拒否とOID・worktree本文保持、元対象復帰後の撤去完了"
// observation_boundary = "public-boundary"
// scope = "bootstrap Git ref replacement"
// lifecycle = "permanent"
// impact = "中断中に作り直したrefと未コミット作業の消失を防ぐ"
// distinction = "過去DBのbase commitではなく今回の削除計画からの置換を実Gitと永続pendingで検証する"
// risk_tags = ["irreversible-data-loss"]
// @end-test-value
/** 旧ブランチまたは base ref の OID が計画後に書き換わっていれば削除を拒み、元に戻したときだけ本来の処理を完了できる。 */
test("refuses replaced branch and base refs before continuing pending deletion", async (t) => {
  const f = await fixture(t);
  const originalOid = await git(f.repo, "rev-parse", "main");
  await assert.rejects(
    removeCompanionData(f.userData, {
      /** 指定のフェーズで中断し、再開時の動作を確かめる。 */
      onProgress(phase) {
        if (phase === "git") throw new Error("interrupt before Git");
      },
    }),
    /interrupt before Git/,
  );
  const replacementOid = await git(
    f.repo,
    "commit-tree",
    `${originalOid}^{tree}`,
    "-m",
    "replacement ref",
  );
  for (const ref of [`refs/heads/${f.branch}`, f.ref]) {
    await git(f.repo, "update-ref", ref, replacementOid);
    await assert.rejects(removeCompanionData(f.userData), /ref was replaced/);
    assert.equal(await git(f.repo, "rev-parse", ref), replacementOid);
    assert.equal(
      await readFile(path.join(f.worktree, "uncommitted.txt"), "utf8"),
      "owned unmerged work",
    );
    assert.ok(
      query(
        f.dbPath,
        "SELECT setting_value FROM app_settings WHERE setting_key='companion_removal_pending'",
      ),
    );
    await git(f.repo, "update-ref", ref, originalOid);
  }
  await removeCompanionData(f.userData);
  assert.equal(existsSync(f.worktree), false);
  assert.equal(
    await git(
      f.repo,
      "for-each-ref",
      "--format=%(refname)",
      `refs/heads/${f.branch}`,
      f.ref,
    ),
    "",
  );
  assert.equal(await git(f.repo, "rev-parse", "main"), originalOid);
  assert.equal(
    query(
      f.dbPath,
      "SELECT setting_value FROM app_settings WHERE setting_key='companion_removal_pending'",
    ),
    undefined,
  );
});

// @test-value v2
// kind = "contract"
// claim = "管理DBに物理削除対象がない場合は通常Sessionの不正な参照JSONを変更せずDB起動を継続する"
// oracle = { type = "contract", ref = "src-electron/session-storage-v6.ts#parseJsonArray" }
// fault = "撤去対象と無関係な追加directoryやAuxiliary payloadのJSONで起動が失敗する"
// observable = "bootstrapが返すDB path、保存された不正JSON・通常Sessionの保持、pendingの不在"
// observation_boundary = "public-boundary"
// scope = "bootstrap without physical removal targets"
// lifecycle = "permanent"
// impact = "旧データの任意参照列だけで正常な会話すべてを起動不能にしない"
// distinction = "collector単体だけでなく実V6 DBの初回bootstrapから再起動までを小規模fixtureで検証する"
// @end-test-value
/** 削除対象がなければ現役行の添付情報や Auxiliary payload が不正 JSON でも起動し、値を変更したり pending を作ったりしない。 */
test("boots without parsing live reference JSON when there are no removal targets", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "withmate-removal-empty-"));
  /** 削除対象なしを再現する一時 DB をテスト終了時に片付ける。 */
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 3 }));
  const dbPath = path.join(root, "withmate.sqlite");
  const db = new DatabaseSync(dbPath);
  try {
    ensureV6Schema(db);
    installReleasedLegacyAuxiliarySessionsTable(db);
    db.exec(`INSERT INTO sessions_v6 (id, title, state, provider_id, catalog_revision, model_id, approval_mode, created_at, updated_at, last_active_at, allowed_additional_directories_json)
      VALUES ('normal', 'Normal task', 'active', 'codex', 1, 'fixture', 'never', 'now', 'now', 'now', 'invalid-json');
      INSERT INTO auxiliary_sessions (id, parent_session_id, status, created_at, updated_at, payload_json)
      VALUES ('normal-aux', 'normal', 'active', 'now', 'now', 'invalid-payload');`);
  } finally {
    db.close();
  }

  assert.equal(await prepareAppDatabase(root), dbPath);
  assert.equal(
    query<{ allowed_additional_directories_json: string }>(
      dbPath,
      "SELECT allowed_additional_directories_json FROM sessions_v6 WHERE id='normal'",
    ).allowed_additional_directories_json,
    "invalid-json",
  );
  assert.equal(
    query<{ payload_json: string }>(
      dbPath,
      "SELECT payload_json FROM auxiliary_sessions WHERE id='normal-aux'",
    ).payload_json,
    "invalid-payload",
  );
  assert.equal(
    query(
      dbPath,
      "SELECT setting_value FROM app_settings WHERE setting_key='companion_removal_pending'",
    ),
    undefined,
  );
  assert.equal(await prepareAppDatabase(root), dbPath);
});

// @test-value v2
// kind = "invariant"
// claim = "別の管理DBに削除候補がある場合は通常会話の共有参照確認を省略せず、解決不能または共有worktreeを削除しない"
// oracle = { type = "contract", ref = "https://github.com/natumekazuki/WithMate/issues/729" }
// fault = "専用tableがないDBの参照を省き他DBが所有する共有ファイルを消す"
// observable = "不正JSONと共有参照それぞれでの拒否、worktree・SessionFolderの本文保持、pending未作成"
// observation_boundary = "public-boundary"
// scope = "cross-database shared reference safety"
// lifecycle = "permanent"
// impact = "起動継続の修正が共有ファイル保護を迂回して通常データを失うことを防ぐ"
// distinction = "所有DBと共有参照DBを分離した実SQLite fixtureは単一DBのcollector testでは代替できない"
// risk_tags = ["irreversible-data-loss"]
// @end-test-value
/** すべての DB の現役参照を確認してからファイルを消し始め、コピー側の読み取り不能な行または有効な参照が見つかれば未変更で中断する。 */
test("checks live references across databases before deleting any owned files", async (t) => {
  const f = await fixture(t);
  const backup = path.join(
    f.userData,
    "withmate-v6.db.migration-backup-321-654",
  );
  const db = new DatabaseSync(backup);
  try {
    ensureV6Schema(db);
    db.exec(`INSERT INTO sessions_v6 (id, title, state, provider_id, catalog_revision, model_id, approval_mode, created_at, updated_at, last_active_at, allowed_additional_directories_json)
      VALUES ('shared-owner', 'Shared owner', 'active', 'codex', 1, 'fixture', 'never', 'now', 'now', 'now', 'invalid-json')`);
  } finally {
    db.close();
  }
  await assert.rejects(removeCompanionData(f.userData), /incomplete.*JSON/);
  assert.equal(
    await readFile(path.join(f.worktree, "uncommitted.txt"), "utf8"),
    "owned unmerged work",
  );
  assert.equal(
    await readFile(
      path.join(f.userData, "session-files", sessionId, "file.txt"),
      "utf8",
    ),
    sessionId,
  );
  assert.equal(
    query(
      f.dbPath,
      "SELECT setting_value FROM app_settings WHERE setting_key='companion_removal_pending'",
    ),
    undefined,
  );

  const repaired = new DatabaseSync(backup);
  try {
    repaired
      .prepare("UPDATE sessions_v6 SET allowed_additional_directories_json = ?")
      .run(JSON.stringify([f.worktree]));
  } finally {
    repaired.close();
  }
  await assert.rejects(
    removeCompanionData(f.userData),
    /live owner references/,
  );
  assert.equal(
    await readFile(path.join(f.worktree, "uncommitted.txt"), "utf8"),
    "owned unmerged work",
  );
});
