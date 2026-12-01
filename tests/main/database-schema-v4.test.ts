import assert from "node:assert/strict";
import { closeSync, mkdirSync, mkdtempSync, openSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, it } from "node:test";

import {
  APP_DATABASE_V4_FILENAME,
  APP_DATABASE_V4_SCHEMA_VERSION,
  CREATE_V4_SCHEMA_SQL,
  isValidV4Database,
} from "../../src-electron/storage/database-schema-v4.js";

/** 製品定義どおりのV4を移行元候補のファイルに作成する。 */
function createV4Schema(dbPath = ":memory:"): DatabaseSync {
  const db = new DatabaseSync(dbPath);
  db.exec("PRAGMA foreign_keys = ON;");
  for (const statement of CREATE_V4_SCHEMA_SQL) {
    db.exec(statement);
  }
  return db;
}

/** 旧V4を移行元として選ぶ際のファイル識別を検証する。 */
describe("database-schema-v4", () => {
  /** 完全なV4だけを受け入れ、改名・空ファイル・版番号だけの不完全なDBを拒否する。 */
  it("isValidV4Database は filename、schema version、required tables を検証する", () => {
    const dirPath = mkdtempSync(join(tmpdir(), "withmate-v4-schema-"));
    try {
      const validDbPath = join(dirPath, APP_DATABASE_V4_FILENAME);
      const validDb = createV4Schema(validDbPath);
      validDb.close();

      const wrongNameDbPath = join(dirPath, "withmate-v3.db");
      const wrongNameDb = createV4Schema(wrongNameDbPath);
      wrongNameDb.close();

      const emptyDirPath = join(dirPath, "empty");
      const emptyV4DbPath = join(emptyDirPath, APP_DATABASE_V4_FILENAME);
      mkdirSync(emptyDirPath);
      closeSync(openSync(emptyV4DbPath, "w"));

      const partialV4DbPath = join(
        dirPath,
        "partial",
        APP_DATABASE_V4_FILENAME,
      );
      mkdirSync(join(dirPath, "partial"));
      const partialV4Db = new DatabaseSync(partialV4DbPath);
      partialV4Db.exec(
        `PRAGMA user_version = ${APP_DATABASE_V4_SCHEMA_VERSION};`,
      );
      partialV4Db.close();

      assert.equal(isValidV4Database(validDbPath), true);
      assert.equal(isValidV4Database(wrongNameDbPath), false);
      assert.equal(isValidV4Database(emptyV4DbPath), false);
      assert.equal(isValidV4Database(partialV4DbPath), false);
    } finally {
      rmSync(dirPath, { recursive: true, force: true });
    }
  });
});
