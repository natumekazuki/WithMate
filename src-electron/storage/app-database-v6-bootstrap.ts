import { existsSync, linkSync, mkdirSync, rmSync } from "node:fs";
import { mkdtemp } from "node:fs/promises";
import { dirname, join } from "node:path";

import {
  APP_DATABASE_V6_FILENAME,
  ensureV6Schema,
  hasValidV6DatabaseSchema,
  isValidV6Database,
  readV6DatabaseUserVersion,
  resolveV6FreshDatabasePath,
} from "./database-schema-v6.js";
import {
  assertManagedDatabaseFile,
  openAppDatabase,
  replaceAppDatabaseContents,
} from "./sqlite-connection.js";

/** 確定した V6 DB のパスと、この呼び出しで新規作成したかどうかを示す。 */
export type V6FreshDatabaseBootstrapResult = {
  dbPath: string;
  created: boolean;
};

/** 一時 DB の作成時に、標準のスキーマに代えて適用する SQL を指定できる。 */
type V6FreshDatabaseBootstrapOptions = {
  schemaSql?: readonly string[];
};

/** 既存 V6 を必要に応じて補修・検証する。新規作成時は一時 DB の検証後にだけ公開し、並行作成で確定した有効な DB は再利用する。 */
export async function createOrVerifyV6FreshDatabase(
  userDataPath: string,
  options: V6FreshDatabaseBootstrapOptions = {},
): Promise<V6FreshDatabaseBootstrapResult> {
  const dbPath = resolveV6FreshDatabasePath(userDataPath);
  if (existsSync(dbPath)) {
    assertManagedDatabaseFile(dbPath);
    if (readV6DatabaseUserVersion(dbPath) === 6) {
      const db = openAppDatabase(dbPath);
      try {
        ensureV6Schema(db);
      } finally {
        db.close();
      }
    }
    if (!isValidV6Database(dbPath)) {
      throw new Error(
        `${APP_DATABASE_V6_FILENAME} exists but does not match the V6 foundation schema.`,
      );
    }
    return { dbPath, created: false };
  }

  mkdirSync(dirname(dbPath), { recursive: true });
  const tempDirectoryPath = await mkdtemp(
    join(dirname(dbPath), ".withmate-v6-bootstrap-"),
  );
  const tempDbPath = join(tempDirectoryPath, APP_DATABASE_V6_FILENAME);

  try {
    const db = openAppDatabase(tempDbPath);
    let committed = false;
    try {
      db.exec("BEGIN IMMEDIATE TRANSACTION;");
      if (options.schemaSql) {
        for (const statement of options.schemaSql) {
          db.exec(statement);
        }
      } else {
        ensureV6Schema(db);
      }
      db.exec("COMMIT;");
      committed = true;
      db.exec("PRAGMA wal_checkpoint(TRUNCATE);");
    } catch (error) {
      if (!committed) {
        try {
          db.exec("ROLLBACK;");
        } catch {
          // 一時データベースを閉じて削除する前に、可能な範囲でロールバックする。
        }
      }
      throw error;
    } finally {
      db.close();
    }

    if (!isValidV6Database(tempDbPath)) {
      throw new Error(
        `Failed to create a valid ${APP_DATABASE_V6_FILENAME} foundation database.`,
      );
    }

    try {
      linkSync(tempDbPath, dbPath);
    } catch (error) {
      if (existsSync(dbPath) && isValidV6Database(dbPath)) {
        return { dbPath, created: false };
      }
      throw error;
    }

    return { dbPath, created: true };
  } finally {
    rmSync(tempDirectoryPath, { recursive: true, force: true });
  }
}

/** 明示 Reset では検証済みの空スキーマを使い、稼働ファイルと旧名の引継ぎ状態を保つ。 */
export async function resetExistingV6Database(
  userDataPath: string,
): Promise<void> {
  const dbPath = resolveV6FreshDatabasePath(userDataPath);
  await replaceAppDatabaseContents(dbPath, (empty) => {
    ensureV6Schema(empty);
    if (!hasValidV6DatabaseSchema(empty)) {
      throw new Error(
        `Failed to create a valid ${APP_DATABASE_V6_FILENAME} foundation database.`,
      );
    }
  });
}
