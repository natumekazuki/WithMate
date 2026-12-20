import { linkSync, lstatSync, readdirSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";

import {
  APP_DATABASE_V6_FILENAME,
  APP_DATABASE_V6_SCHEMA_VERSION,
  ensureV6Schema,
  hasValidV6DatabaseSchema,
  LEGACY_V6_DATABASE_FILENAME,
  resolveV6FreshDatabasePath,
} from "./database-schema-v6.js";
import {
  assertNoPendingCompanionRemoval,
  assertNoPendingCompanionBackupRemoval,
} from "./migrations/companion-removal.js";
import {
  assertManagedDatabaseFile,
  backupInactiveAppDatabase,
  openAppDatabaseReadOnly,
} from "./sqlite-connection.js";

const RETIRED_DATABASE_FILENAMES = [
  "withmate.db",
  "withmate-v2.db",
  "withmate-v3.db",
  "withmate-v4.db",
];
const UNRECOGNIZED_V5_FILENAME = "withmate-v5.db";
const RETIRED_DATABASE_ENTRY_NAMES = [
  ...RETIRED_DATABASE_FILENAMES,
  UNRECOGNIZED_V5_FILENAME,
];

/** V6 未満の参照先は照合しないため、共有され得る物理ファイルは残す。 */
export function hasRetiredDatabaseArchive(userDataPath: string): boolean {
  return readdirSync(userDataPath).some((entry) => {
    const name = entry.toLowerCase();
    return RETIRED_DATABASE_ENTRY_NAMES.some(
      (fileName) =>
        name === fileName ||
        name.startsWith(fileName + "-") ||
        name.startsWith(fileName + ".migration-"),
    );
  });
}

/** 壊れたリンクも既存の項目として扱い、不在と取り違えて新規作成しない。 */
function pathEntryExists(filePath: string): boolean {
  return lstatSync(filePath, { throwIfNoEntry: false }) !== undefined;
}

/** 更新前でも必ず存在する表で、版番号だけのファイルと旧 V6 を区別する。 */
function isRecognizedV6Database(db: DatabaseSync): boolean {
  return (
    db.prepare("PRAGMA user_version").get()?.user_version ===
      APP_DATABASE_V6_SCHEMA_VERSION &&
    db
      .prepare(
        `SELECT count(*) AS count FROM sqlite_schema
      WHERE type = 'table' AND name IN ('app_settings', 'characters', 'sessions_v6')`,
      )
      .get()?.count === 3
  );
}

/** 既存の稼働DBは未更新のV6も許容するが、別形式や読めないファイルを成功扱いしない。 */
function acceptExistingDatabase(dbPath: string): string {
  assertManagedDatabaseFile(dbPath);
  try {
    const db = openAppDatabaseReadOnly(dbPath);
    try {
      if (isRecognizedV6Database(db)) return dbPath;
    } finally {
      db.close();
    }
  } catch (cause) {
    throw new Error(
      `${APP_DATABASE_V6_FILENAME} does not have a supported V6 schema.`,
      { cause },
    );
  }
  throw new Error(
    `${APP_DATABASE_V6_FILENAME} does not have a supported V6 schema.`,
  );
}

/** 本体を失った WAL 等を残したまま同じ名前で新規作成しない。 */
function checkSidecars(dbPath: string, databaseExists: boolean): void {
  for (const suffix of ["-wal", "-shm", "-journal"]) {
    const sidecar = dbPath + suffix;
    if (!pathEntryExists(sidecar)) continue;
    if (!databaseExists) {
      throw new Error(
        `Database sidecar exists without ${path.basename(dbPath)}. No database was initialized.`,
      );
    }
    assertManagedDatabaseFile(sidecar);
  }
}

/** 旧 V6 のコピーが、起動時に必要なスキーマまで更新可能であることを確認する。 */
function verifySnapshot(db: DatabaseSync): void {
  if (
    !isRecognizedV6Database(db) ||
    db.prepare("PRAGMA quick_check(1)").get()?.quick_check !== "ok"
  ) {
    throw new Error(
      `${LEGACY_V6_DATABASE_FILENAME} does not have a supported, readable V6 schema.`,
    );
  }
  assertNoPendingCompanionRemoval(db);

  if (
    db.prepare("PRAGMA journal_mode = DELETE").get()?.journal_mode !== "delete"
  ) {
    throw new Error(
      "Could not make the database snapshot independent of its sidecars.",
    );
  }
  db.exec("PRAGMA foreign_keys = ON; BEGIN;");
  try {
    ensureV6Schema(db);
    if (!hasValidV6DatabaseSchema(db)) {
      throw new Error(
        "The previous database cannot be updated to the current V6 schema.",
      );
    }
  } finally {
    // 起動時の Companion 退役が旧テーブルの所有情報を使うため、検証更新は公開しない。
    if (db.isTransaction) db.exec("ROLLBACK;");
  }
}

/** 起動時とインストール時に同じ手順で V6 を引き継ぐ。新規プロファイルは通常起動まで作成しない。 */
export async function handoffV6Database(
  userDataPath: string,
): Promise<string | null> {
  const dbPath = resolveV6FreshDatabasePath(userDataPath);
  if (pathEntryExists(dbPath)) {
    return acceptExistingDatabase(dbPath);
  }
  checkSidecars(dbPath, false);

  const legacyPath = path.join(userDataPath, LEGACY_V6_DATABASE_FILENAME);
  const legacyExists = pathEntryExists(legacyPath);
  checkSidecars(legacyPath, legacyExists);
  if (!legacyExists) {
    if (
      RETIRED_DATABASE_FILENAMES.some((fileName) =>
        pathEntryExists(path.join(userDataPath, fileName)),
      )
    ) {
      throw new Error(
        [
          "Only older databases were found. No database was initialized.",
          "Open this profile in WithMate v10.0.0 before updating.",
          "It migrates supported settings and Characters, not Session history from V5 or earlier. Keep the old files.",
        ].join("\n\n"),
      );
    }
    if (pathEntryExists(path.join(userDataPath, UNRECOGNIZED_V5_FILENAME))) {
      throw new Error(
        [
          "withmate-v5.db is not a supported migration source. No database was initialized.",
          "Keep the old files. Restore a V1–V4 backup to use WithMate v10.0.0 as an intermediate version.",
          "Session history from V5 or earlier is not migrated.",
        ].join("\n\n"),
      );
    }
    return null;
  }
  assertManagedDatabaseFile(legacyPath);

  const staged = await mkdtemp(
    path.join(userDataPath, ".withmate-db-handoff-"),
  );
  const snapshotPath = path.join(staged, APP_DATABASE_V6_FILENAME);
  try {
    return await backupInactiveAppDatabase(
      legacyPath,
      snapshotPath,
      verifySnapshot,
      async () => {
        await assertNoPendingCompanionBackupRemoval(userDataPath);
        try {
          linkSync(snapshotPath, dbPath);
        } catch (error) {
          // 同時に移行先が作られた場合だけその DB を採用し、置換はしない。
          if (!(
            error instanceof Error &&
            "code" in error &&
            error.code === "EEXIST"
          ))
            throw error;
          return acceptExistingDatabase(dbPath);
        }
        return dbPath;
      },
    );
  } finally {
    await rm(staged, { recursive: true, force: true });
  }
}
