import assert from "node:assert/strict";
import { closeSync, mkdirSync, mkdtempSync, openSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, it } from "node:test";

import {
  APP_DATABASE_V3_FILENAME,
  CREATE_V3_SCHEMA_SQL,
  isValidV3Database,
} from "../../src-electron/storage/database-schema-v3.js";

/** 外部キーを有効化した DB に V3 の定義を適用する。 */
function createV3Schema(dbPath = ":memory:"): DatabaseSync {
  const db = new DatabaseSync(dbPath);
  db.exec("PRAGMA foreign_keys = ON;");
  for (const statement of CREATE_V3_SCHEMA_SQL) {
    db.exec(statement);
  }
  return db;
}

/** 旧V3を移行元として選ぶ際のファイル識別を検証する。 */
describe("database-schema-v3", () => {
  // @test-value v2
  // kind = "contract"
  // claim = "isValidV3Databaseは指定filenameのversion 3 DBを受け入れ、version 2・別filename・空DBを拒否する"
  // oracle = { type = "contract", ref = "src-electron/storage/database-schema-v3.ts" }
  // fault = "異なるfilenameまたは空DBを有効DBとして受け入れる"
  // observable = "isValidV3Database result for valid(version 3), wrong-name, wrong-version, and empty databases"
  // observation_boundary = "public-boundary"
  // scope = "database schema v3 validation"
  // lifecycle = "permanent"
  // @end-test-value
  /** 名前違い、版違い、空ファイルのどれも有効な V3 DB と判定しない。 */
  it("isValidV3Database は filename と schema version を検証する", () => {
    const dirPath = mkdtempSync(join(tmpdir(), "withmate-v3-schema-"));
    try {
      const validDbPath = join(dirPath, APP_DATABASE_V3_FILENAME);
      const validDb = createV3Schema(validDbPath);
      validDb.close();

      const wrongVersionDirPath = join(dirPath, "wrong-version");
      mkdirSync(wrongVersionDirPath);
      const wrongVersionDbPath = join(
        wrongVersionDirPath,
        APP_DATABASE_V3_FILENAME,
      );
      const wrongVersionDb = createV3Schema(wrongVersionDbPath);
      try {
        wrongVersionDb.exec("PRAGMA user_version = 2;");
      } finally {
        wrongVersionDb.close();
      }

      const wrongNameDbPath = join(dirPath, "withmate-v2.db");
      const wrongNameDb = createV3Schema(wrongNameDbPath);
      wrongNameDb.close();

      const emptyDirPath = join(dirPath, "empty");
      const emptyV3DbPath = join(emptyDirPath, APP_DATABASE_V3_FILENAME);
      mkdirSync(emptyDirPath);
      closeSync(openSync(emptyV3DbPath, "w"));

      assert.equal(isValidV3Database(validDbPath), true);
      assert.equal(isValidV3Database(wrongVersionDbPath), false);
      assert.equal(isValidV3Database(wrongNameDbPath), false);
      assert.equal(isValidV3Database(emptyV3DbPath), false);
    } finally {
      rmSync(dirPath, { recursive: true, force: true });
    }
  });
});
