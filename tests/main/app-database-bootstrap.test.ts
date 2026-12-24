import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, it } from "node:test";

import { createOrVerifyAppDatabase } from "../../src-electron/storage/app-database-bootstrap.js";
import {
  APP_DATABASE_FILENAME,
  APP_DATABASE_SCHEMA_VERSION,
  isValidAppDatabase,
  readDatabaseUserVersion,
} from "../../src-electron/storage/database-schema.js";

/** データベースの初回作成、既存ファイルの再利用、失敗時の公開防止を検証する。 */
describe("createOrVerifyAppDatabase", () => {
  /** 稼働名で初期化し、版番号を設定する。 */
  it("userData 配下に稼働名で DB を作成する", async () => {
    const userDataPath = await mkdtemp(
      path.join(tmpdir(), "withmate-bootstrap-"),
    );
    try {
      const result = await createOrVerifyAppDatabase(userDataPath);
      const databasePath = path.join(userDataPath, APP_DATABASE_FILENAME);

      assert.deepEqual(result, { dbPath: databasePath, created: true });
      assert.equal(isValidAppDatabase(databasePath), true);
      assert.equal(
        readDatabaseUserVersion(databasePath),
        APP_DATABASE_SCHEMA_VERSION,
      );
    } finally {
      await rm(userDataPath, { recursive: true, force: true });
    }
  });

  /** 二回目は同じ有効なパスを返し、新規作成の扱いにしない。 */
  it("既存の valid DB は再作成せず検証だけ行う", async () => {
    const userDataPath = await mkdtemp(
      path.join(tmpdir(), "withmate-bootstrap-"),
    );
    try {
      const created = await createOrVerifyAppDatabase(userDataPath);
      const verified = await createOrVerifyAppDatabase(userDataPath);

      assert.equal(created.created, true);
      assert.deepEqual(verified, { dbPath: created.dbPath, created: false });
      assert.equal(isValidAppDatabase(created.dbPath), true);
    } finally {
      await rm(userDataPath, { recursive: true, force: true });
    }
  });

  /** 本体を失った未反映の更新や、版番号だけの不完全なDBを新規DBで上書きしない。 */
  it("現用DBの孤立したWALと未初期化の既存ファイルを拒否する", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "withmate-incomplete-"));
    try {
      const file = path.join(root, APP_DATABASE_FILENAME);
      await writeFile(file + "-wal", "uncommitted");
      await assert.rejects(createOrVerifyAppDatabase(root), /sidecar/);
      assert.deepEqual(await readdir(root), [APP_DATABASE_FILENAME + "-wal"]);
      await rm(file + "-wal");
      const db = new DatabaseSync(file);
      db.exec(`PRAGMA user_version = ${APP_DATABASE_SCHEMA_VERSION}`);
      db.close();
      await assert.rejects(createOrVerifyAppDatabase(root), /does not match/);
      assert.equal(isValidAppDatabase(file), false);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  /** SQLiteでない既存ファイルを発見した場合に、初期化で置き換えず例外を返す。 */
  it("既存の invalid DB は上書きしない", async () => {
    const userDataPath = await mkdtemp(
      path.join(tmpdir(), "withmate-bootstrap-"),
    );
    try {
      const databasePath = path.join(userDataPath, APP_DATABASE_FILENAME);
      await writeFile(databasePath, "not sqlite");

      await assert.rejects(
        () => createOrVerifyAppDatabase(userDataPath),
        /does not match the current schema/,
      );
      assert.equal(isValidAppDatabase(databasePath), false);
    } finally {
      await rm(userDataPath, { recursive: true, force: true });
    }
  });

  /** 途中のDDL構文エラーでは正式パスを残さず、正常なSQLで再試行できることを確認する。 */
  it("schema 途中失敗後に final DB を残さず、再実行で正常作成できる", async () => {
    const userDataPath = await mkdtemp(
      path.join(tmpdir(), "withmate-bootstrap-"),
    );
    try {
      const databasePath = path.join(userDataPath, APP_DATABASE_FILENAME);

      await assert.rejects(
        () =>
          createOrVerifyAppDatabase(userDataPath, {
            schemaSql: [
              "CREATE TABLE app_settings (setting_key TEXT PRIMARY KEY);",
              "CREATE TABLE broken (",
            ],
          }),
        /incomplete input|syntax error/,
      );
      assert.equal(existsSync(databasePath), false);

      const result = await createOrVerifyAppDatabase(userDataPath);
      assert.deepEqual(result, { dbPath: databasePath, created: true });
      assert.equal(isValidAppDatabase(databasePath), true);
    } finally {
      await rm(userDataPath, { recursive: true, force: true });
    }
  });

  /** SQL自体が成功してもスキーマ不足なら公開せず、一時ファイルやSQLiteの付随ファイルも残さない。 */
  it("validation failure 時に final DB と sidecar を残さない", async () => {
    const userDataPath = await mkdtemp(
      path.join(tmpdir(), "withmate-bootstrap-"),
    );
    try {
      const databasePath = path.join(userDataPath, APP_DATABASE_FILENAME);

      await assert.rejects(
        () =>
          createOrVerifyAppDatabase(userDataPath, {
            schemaSql: [
              "CREATE TABLE app_settings (setting_key TEXT PRIMARY KEY);",
              `PRAGMA user_version = ${APP_DATABASE_SCHEMA_VERSION};`,
            ],
          }),
        /Failed to create a valid/,
      );

      const files = await readdir(userDataPath);
      assert.equal(existsSync(databasePath), false);
      assert.equal(existsSync(`${databasePath}-wal`), false);
      assert.equal(existsSync(`${databasePath}-shm`), false);
      assert.deepEqual(files, []);
    } finally {
      await rm(userDataPath, { recursive: true, force: true });
    }
  });

  /** 同一路径への並行作成は一方だけが作成者となり、両方が同じ有効なDBを得る。 */
  it("concurrent bootstrap では final DB を1つだけ作成する", async () => {
    const userDataPath = await mkdtemp(
      path.join(tmpdir(), "withmate-bootstrap-"),
    );
    try {
      const databasePath = path.join(userDataPath, APP_DATABASE_FILENAME);

      const results = await Promise.all([
        createOrVerifyAppDatabase(userDataPath),
        createOrVerifyAppDatabase(userDataPath),
      ]);

      assert.equal(results.filter((result) => result.created).length, 1);
      assert.deepEqual(
        results.map((result) => result.dbPath),
        [databasePath, databasePath],
      );
      assert.equal(isValidAppDatabase(databasePath), true);
    } finally {
      await rm(userDataPath, { recursive: true, force: true });
    }
  });
});
