import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, it } from "node:test";

import { createOrVerifyV6FreshDatabase } from "../../src-electron/storage/app-database-v6-bootstrap.js";
import {
  APP_DATABASE_V6_FILENAME,
  APP_DATABASE_V6_SCHEMA_VERSION,
  isValidV6Database,
  readV6DatabaseUserVersion,
} from "../../src-electron/storage/database-schema-v6.js";

/** V6データベースの初回作成、既存ファイルの再利用、失敗時の公開防止を検証する。 */
describe("createOrVerifyV6FreshDatabase", () => {
  /** 稼働名で初期化し、版番号を設定する。 */
  it("userData 配下に稼働名で fresh V6 DB を作成する", async () => {
    const userDataPath = await mkdtemp(
      path.join(tmpdir(), "withmate-v6-bootstrap-"),
    );
    try {
      const result = await createOrVerifyV6FreshDatabase(userDataPath);
      const v6Path = path.join(userDataPath, APP_DATABASE_V6_FILENAME);

      assert.deepEqual(result, { dbPath: v6Path, created: true });
      assert.equal(isValidV6Database(v6Path), true);
      assert.equal(
        readV6DatabaseUserVersion(v6Path),
        APP_DATABASE_V6_SCHEMA_VERSION,
      );
    } finally {
      await rm(userDataPath, { recursive: true, force: true });
    }
  });

  /** 二回目は同じ有効なパスを返し、新規作成の扱いにしない。 */
  it("既存の valid V6 DB は再作成せず検証だけ行う", async () => {
    const userDataPath = await mkdtemp(
      path.join(tmpdir(), "withmate-v6-bootstrap-"),
    );
    try {
      const created = await createOrVerifyV6FreshDatabase(userDataPath);
      const verified = await createOrVerifyV6FreshDatabase(userDataPath);

      assert.equal(created.created, true);
      assert.deepEqual(verified, { dbPath: created.dbPath, created: false });
      assert.equal(isValidV6Database(created.dbPath), true);
    } finally {
      await rm(userDataPath, { recursive: true, force: true });
    }
  });

  /** 本体を失った未反映の更新や、版番号だけの不完全なDBを新規DBで上書きしない。 */
  it("現用DBの孤立したWALと未初期化の既存ファイルを拒否する", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "withmate-incomplete-"));
    try {
      const file = path.join(root, APP_DATABASE_V6_FILENAME);
      await writeFile(file + "-wal", "uncommitted");
      await assert.rejects(createOrVerifyV6FreshDatabase(root), /sidecar/);
      assert.deepEqual(await readdir(root), [
        APP_DATABASE_V6_FILENAME + "-wal",
      ]);
      await rm(file + "-wal");
      const db = new DatabaseSync(file);
      db.exec(`PRAGMA user_version = ${APP_DATABASE_V6_SCHEMA_VERSION}`);
      db.close();
      await assert.rejects(
        createOrVerifyV6FreshDatabase(root),
        /does not match/,
      );
      assert.equal(isValidV6Database(file), false);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  /** SQLiteでない既存ファイルを発見した場合に、初期化で置き換えず例外を返す。 */
  it("既存の invalid V6 DB は上書きしない", async () => {
    const userDataPath = await mkdtemp(
      path.join(tmpdir(), "withmate-v6-bootstrap-"),
    );
    try {
      const v6Path = path.join(userDataPath, APP_DATABASE_V6_FILENAME);
      await writeFile(v6Path, "not sqlite");

      await assert.rejects(
        () => createOrVerifyV6FreshDatabase(userDataPath),
        /does not match the V6 foundation schema/,
      );
      assert.equal(isValidV6Database(v6Path), false);
    } finally {
      await rm(userDataPath, { recursive: true, force: true });
    }
  });

  /** 途中のDDL構文エラーでは正式パスを残さず、正常なSQLで再試行できることを確認する。 */
  it("schema 途中失敗後に final DB を残さず、再実行で正常作成できる", async () => {
    const userDataPath = await mkdtemp(
      path.join(tmpdir(), "withmate-v6-bootstrap-"),
    );
    try {
      const v6Path = path.join(userDataPath, APP_DATABASE_V6_FILENAME);

      await assert.rejects(
        () =>
          createOrVerifyV6FreshDatabase(userDataPath, {
            schemaSql: [
              "CREATE TABLE app_settings (setting_key TEXT PRIMARY KEY);",
              "CREATE TABLE broken (",
            ],
          }),
        /incomplete input|syntax error/,
      );
      assert.equal(existsSync(v6Path), false);

      const result = await createOrVerifyV6FreshDatabase(userDataPath);
      assert.deepEqual(result, { dbPath: v6Path, created: true });
      assert.equal(isValidV6Database(v6Path), true);
    } finally {
      await rm(userDataPath, { recursive: true, force: true });
    }
  });

  /** SQL自体が成功してもスキーマ不足なら公開せず、一時ファイルやSQLiteの付随ファイルも残さない。 */
  it("validation failure 時に final DB と sidecar を残さない", async () => {
    const userDataPath = await mkdtemp(
      path.join(tmpdir(), "withmate-v6-bootstrap-"),
    );
    try {
      const v6Path = path.join(userDataPath, APP_DATABASE_V6_FILENAME);

      await assert.rejects(
        () =>
          createOrVerifyV6FreshDatabase(userDataPath, {
            schemaSql: [
              "CREATE TABLE app_settings (setting_key TEXT PRIMARY KEY);",
              `PRAGMA user_version = ${APP_DATABASE_V6_SCHEMA_VERSION};`,
            ],
          }),
        /Failed to create a valid/,
      );

      const files = await readdir(userDataPath);
      assert.equal(existsSync(v6Path), false);
      assert.equal(existsSync(`${v6Path}-wal`), false);
      assert.equal(existsSync(`${v6Path}-shm`), false);
      assert.deepEqual(
        files.filter((fileName) => fileName.includes("withmate-v6")),
        [],
      );
      assert.deepEqual(
        files.filter((fileName) =>
          fileName.startsWith(".withmate-v6-bootstrap-"),
        ),
        [],
      );
    } finally {
      await rm(userDataPath, { recursive: true, force: true });
    }
  });

  /** 同一路径への並行作成は一方だけが作成者となり、両方が同じ有効なDBを得る。 */
  it("concurrent bootstrap では final DB を1つだけ作成する", async () => {
    const userDataPath = await mkdtemp(
      path.join(tmpdir(), "withmate-v6-bootstrap-"),
    );
    try {
      const v6Path = path.join(userDataPath, APP_DATABASE_V6_FILENAME);

      const results = await Promise.all([
        createOrVerifyV6FreshDatabase(userDataPath),
        createOrVerifyV6FreshDatabase(userDataPath),
      ]);

      assert.equal(results.filter((result) => result.created).length, 1);
      assert.deepEqual(
        results.map((result) => result.dbPath),
        [v6Path, v6Path],
      );
      assert.equal(isValidV6Database(v6Path), true);
    } finally {
      await rm(userDataPath, { recursive: true, force: true });
    }
  });
});
