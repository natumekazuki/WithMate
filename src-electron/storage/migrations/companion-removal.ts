import { lstat, readdir, realpath, rename } from "node:fs/promises";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";

import {
  APP_DATABASE_V6_FILENAME,
  LEGACY_V6_DATABASE_FILENAME,
} from "../database-schema-v6.js";
import {
  openAppDatabase,
  openAppDatabaseReadOnly,
} from "../sqlite-connection.js";
import {
  applyCompanionRemovalDatabaseTarget,
  collectCompanionRemovalDatabaseTarget,
} from "./companion-removal-database.js";

const COMPLETED_KEY = "companion_removal_completed_at";
const PENDING_KEY = "companion_removal_pending";
const DATABASE_NAME =
  /^withmate-v6\.db(?:\.migration-backup-\d+-\d+|\.migration-\d+-\d+\.tmp)$/;

/** デバイス番号・inode・生成時刻で、再開前後の対象ファイルを照合するための値。 */
type FileIdentity = { device: number; inode: number; born: number };
/** 調査した V6 DB の実体と退役処理の状態。 */
type DatabaseTarget = {
  path: string;
  identity: FileIdentity;
  completed: boolean;
  pending: boolean;
};

/** V6 DB の整理準備と適用を分けて通知する。 */
export type CompanionRemovalPhase = "prepare" | "database";

/** 例外のコードが想定したファイルシステムの結果と一致するか確認する。 */
function hasCode(error: unknown, code: string): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    error.code === code
  );
}

/** リンク先を辿らずパスの情報を取得する。対象がない場合だけnullとする。 */
async function statIfPresent(filePath: string) {
  try {
    return await lstat(filePath);
  } catch (error) {
    if (hasCode(error, "ENOENT")) return null;
    throw error;
  }
}

/** 二つのパスを絶対パスに揃え、Windowsでは大文字と小文字を区別せず比較する。 */
function samePath(left: string, right: string): boolean {
  /** 比較用に絶対化し、Windowsのときだけ英字の大小差を取り除く。 */
  const normalize = (value: string) =>
    process.platform === "win32"
      ? path.resolve(value).toLowerCase()
      : path.resolve(value);
  return normalize(left) === normalize(right);
}

/** 指定先が管理ルートそのものではなく、その配下のパスか判定する。 */
function isWithin(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate);
  return (
    relative !== "" &&
    relative !== ".." &&
    !relative.startsWith(`..${path.sep}`) &&
    !path.isAbsolute(relative)
  );
}

/** 管理対象のデータを開くか削除する前に、祖先をすべて調べ、リンクがあれば拒否する。 */
async function assertManagedPath(
  root: string,
  candidate: string,
): Promise<void> {
  if (!path.isAbsolute(candidate) || !isWithin(root, candidate)) {
    throw new Error(
      "Companion removal target is outside the managed data directory.",
    );
  }
  let current = path.resolve(root);
  const rootStats = await statIfPresent(current);
  if (!rootStats?.isDirectory() || rootStats.isSymbolicLink()) {
    throw new Error(
      "Companion removal requires a real managed data directory.",
    );
  }
  if (!samePath(await realpath(current), current)) {
    throw new Error("Companion removal data directory has a linked ancestor.");
  }
  for (const segment of path.relative(root, candidate).split(path.sep)) {
    current = path.join(current, segment);
    const stats = await statIfPresent(current);
    if (stats?.isSymbolicLink())
      throw new Error("Companion removal target contains a symbolic link.");
    if (!stats) break;
  }
}

/** 照合対象の V6 DB を読み取り、その実体と保存状態を記録する。 */
async function captureDatabase(
  root: string,
  dbPath: string,
): Promise<DatabaseTarget> {
  await assertManagedPath(root, dbPath);
  const stats = await statIfPresent(dbPath);
  if (!stats?.isFile())
    throw new Error("A V6 database needed for Companion removal is missing.");
  const db = openAppDatabaseReadOnly(dbPath);
  try {
    return {
      path: dbPath,
      identity: {
        device: stats.dev,
        inode: stats.ino,
        born: stats.birthtimeMs,
      },
      completed: Boolean(readSetting(db, COMPLETED_KEY)),
      pending: readSetting(db, PENDING_KEY) !== null,
    };
  } finally {
    db.close();
  }
}

/** 調査後に V6 DB が置き換わった場合は保存を変更しない。 */
async function assertSameDatabase(
  root: string,
  target: DatabaseTarget,
): Promise<void> {
  await assertManagedPath(root, target.path);
  const stats = await statIfPresent(target.path);
  if (
    !stats?.isFile() ||
    stats.dev !== target.identity.device ||
    stats.ino !== target.identity.inode ||
    stats.birthtimeMs !== target.identity.born
  ) {
    throw new Error(
      "A V6 database needed for Companion removal changed during startup.",
    );
  }
}

/** 対象DBを開いて処理を行い、成功・失敗のどちらでも接続を閉じる。 */
function withDatabase<T>(
  databasePath: string,
  action: (db: DatabaseSync) => T,
): T {
  const db = openAppDatabase(databasePath);
  try {
    return action(db);
  } finally {
    db.close();
  }
}

/** 進捗設定を取得する。設定表または指定キーがなければnullを返す。 */
function readSetting(db: DatabaseSync, key: string): string | null {
  if (
    !db
      .prepare(
        "SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'app_settings'",
      )
      .get()
  )
    return null;
  const row = db
    .prepare("SELECT setting_value FROM app_settings WHERE setting_key = ?")
    .get(key) as { setting_value: string } | undefined;
  return row?.setting_value ?? null;
}

/** V6 DB の整理が完了したことを記録する。 */
function writeCompletion(db: DatabaseSync): void {
  db.exec(
    "CREATE TABLE IF NOT EXISTS app_settings (setting_key TEXT PRIMARY KEY, setting_value TEXT NOT NULL, updated_at TEXT NOT NULL)",
  );
  db.prepare(
    "INSERT INTO app_settings (setting_key, setting_value, updated_at) VALUES (?, ?, ?) ON CONFLICT(setting_key) DO UPDATE SET setting_value = excluded.setting_value, updated_at = excluded.updated_at",
  ).run(COMPLETED_KEY, new Date().toISOString(), new Date().toISOString());
}

/** 管理下のアプリDB・移行バックアップ等を列挙し、旧名のサイドカーを衝突がない場合だけ元の位置へ戻す。未対応の新版は拒否する。 */
async function listDatabasePaths(root: string): Promise<string[]> {
  const entries = await readdir(root, { withFileTypes: true });
  const result: string[] = [];
  for (const entry of entries) {
    if (
      entry.name === APP_DATABASE_V6_FILENAME ||
      DATABASE_NAME.test(entry.name)
    ) {
      const databasePath = path.join(root, entry.name);
      await assertManagedPath(root, databasePath);
      if (!entry.isFile())
        throw new Error("Managed database path is not a regular file.");
      result.push(databasePath);
    } else if (/^\.withmate-v6-bootstrap-[A-Za-z0-9_-]+$/.test(entry.name)) {
      const bootstrapPath = path.join(root, entry.name);
      await assertManagedPath(root, bootstrapPath);
      const databasePath = path.join(
        bootstrapPath,
        LEGACY_V6_DATABASE_FILENAME,
      );
      if (await statIfPresent(databasePath)) {
        await assertManagedPath(root, databasePath);
        result.push(databasePath);
      }
    }
  }
  // 中断された旧移行処理では、ベース名の変更より先にサイドカーファイルを移動していた。
  // SQLite の通常のサイドカー名にその場で戻す。別ファイルを上書きしない。
  for (const databasePath of result) {
    const match = /^(.*\.db)(\.migration-backup-\d+-\d+)$/.exec(databasePath);
    if (!match) continue;
    for (const suffix of ["-wal", "-shm"]) {
      const oldPath = `${match[1]}${suffix}${match[2]}`;
      const sqlitePath = `${databasePath}${suffix}`;
      await assertManagedPath(root, oldPath);
      await assertManagedPath(root, sqlitePath);
      if (await statIfPresent(oldPath)) {
        if (await statIfPresent(sqlitePath))
          throw new Error(
            "Companion removal found conflicting migration backup sidecars.",
          );
        await rename(oldPath, sqlitePath);
      }
    }
  }
  for (const entry of entries) {
    const sidecar =
      /^(withmate-v6\.db)-(?:wal|shm)(\.migration-backup-\d+-\d+)$/.exec(
        entry.name,
      );
    if (
      sidecar &&
      !result.some(
        (databasePath) =>
          path.basename(databasePath) === `${sidecar[1]}${sidecar[2]}`,
      )
    ) {
      throw new Error(
        "A managed migration backup sidecar has no database; ownership cannot be resolved.",
      );
    }
  }
  for (const databasePath of result) {
    const db = openAppDatabaseReadOnly(databasePath);
    try {
      const version = (
        db.prepare("PRAGMA user_version").get() as { user_version: number }
      ).user_version;
      if (version > 6)
        throw new Error(
          `Managed database has an unsupported newer version: user_version=${version}.`,
        );
    } finally {
      db.close();
    }
  }
  return result.sort(
    (left, right) =>
      Number(path.basename(right) === APP_DATABASE_V6_FILENAME) -
        Number(path.basename(left) === APP_DATABASE_V6_FILENAME) ||
      left.localeCompare(right),
  );
}

/** V6 の Companion 所有行だけを整理する。共有され得るファイルや Git 資産は扱わない。 */
export async function removeCompanionData(
  userDataPath: string,
  {
    onProgress,
  }: {
    onProgress?: (phase: CompanionRemovalPhase) => void;
  } = {},
): Promise<void> {
  const root = path.resolve(userDataPath);
  if (!(await statIfPresent(root))) return;

  try {
    const targets = await Promise.all(
      (await listDatabasePaths(root)).map((dbPath) =>
        captureDatabase(root, dbPath),
      ),
    );
    if (!targets.some((target) => !target.completed || target.pending)) return;
    onProgress?.("prepare");

    const inventories = targets.map(({ path: dbPath }) =>
      withDatabase(dbPath, collectCompanionRemovalDatabaseTarget),
    );
    const survivingBlobs = new Set(
      inventories.flatMap((inventory) => inventory.survivingBlobIds),
    );
    for (const [index, target] of targets.entries()) {
      if (target.completed && !target.pending) continue;
      onProgress?.("database");
      await assertSameDatabase(root, target);
      withDatabase(target.path, (db) => {
        if (!target.completed) {
          applyCompanionRemovalDatabaseTarget(
            db,
            inventories[index],
            survivingBlobs,
          );
          const checkpoint = db
            .prepare("PRAGMA wal_checkpoint(TRUNCATE)")
            .get() as { busy: number };
          if (checkpoint.busy)
            throw new Error("Companion removal database checkpoint is busy.");
          writeCompletion(db);
        }
        // 旧版の計画はファイルや Git を含むため再生しない。残っている V6 データを正本にする。
        if (target.pending)
          db.prepare("DELETE FROM app_settings WHERE setting_key = ?").run(
            PENDING_KEY,
          );
      });
    }
  } catch (error) {
    throw new Error(
      `Companion data removal is incomplete. Resolve the reported problem and restart to resume: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
  }
}
