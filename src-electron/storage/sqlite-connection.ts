import fs from "node:fs";
import path from "node:path";
import { backup, DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";

/** SQLite が自動チェックポイントを試みる WAL のページ数。 */
export const SQLITE_WAL_AUTOCHECKPOINT_PAGES = 256;
/** SQLite のジャーナルサイズ制限と WAL 保守処理の既定しきい値（バイト）。 */
export const SQLITE_JOURNAL_SIZE_LIMIT_BYTES = 64 * 1024 * 1024;
const SQLITE_BUSY_TIMEOUT_MS = 5000;
/** 保守用接続がロック解除を待つ時間（ミリ秒）。 */
export const SQLITE_MAINTENANCE_BUSY_TIMEOUT_MS = 250;

/** 接続のロック待ち時間を既定値から変更するための設定。 */
type AppDatabaseConnectionOptions = {
  busyTimeoutMs?: number;
};

let mainThreadMarkedAsNonStorageOwner = false;

/** 現在のスレッドでは同期版のアプリデータベースを開けないことを記録する。 */
export function markMainThreadAsNonStorageOwner(): void {
  mainThreadMarkedAsNonStorageOwner = true;
}

/** 同期 SQLite の利用を禁止されたスレッドからのアクセスを拒否する。 */
function assertStorageOwner(): void {
  if (mainThreadMarkedAsNonStorageOwner) {
    throw new Error(
      "Synchronous SQLite app-database access is restricted to the storage worker.",
    );
  }
}

/** 必要なら親ディレクトリを作り、アプリ用の接続設定を適用してデータベースを開く。 */
export function openAppDatabase(dbPath: string): DatabaseSync {
  assertStorageOwner();
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = new DatabaseSync(dbPath);
  configureAppDatabaseConnection(db);
  return db;
}

/** 接続設定を変更せず、既存のデータベースを読み取り専用で開く。 */
export function openAppDatabaseReadOnly(dbPath: string): DatabaseSync {
  assertStorageOwner();
  return new DatabaseSync(dbPath, { readOnly: true });
}

/** 他の接続がなく、移行元が実在する場合だけ WAL を含むスナップショットを作る。 */
export async function backupInactiveAppDatabase<T>(
  sourcePath: string,
  snapshotPath: string,
  verify: (snapshot: DatabaseSync) => void,
  publish: () => T,
): Promise<T> {
  assertStorageOwner();
  const sourceUrl = pathToFileURL(sourcePath);
  sourceUrl.searchParams.set("mode", "rw");
  const source = new DatabaseSync(sourceUrl);
  try {
    // WAL へ最初にアクセスする前に排他モードを指定する。COMMIT 後も接続を閉じるまで排他ロックを保持する。
    try {
      source.exec("PRAGMA locking_mode=EXCLUSIVE; BEGIN EXCLUSIVE; COMMIT;");
    } catch (error) {
      if (
        error instanceof Error &&
        "errcode" in error &&
        (error.errcode === 5 || error.errcode === 6)
      ) {
        throw new Error(
          "The previous WithMate database is still in use. Close WithMate and retry.",
          { cause: error },
        );
      }
      throw error;
    }
    await backup(source, snapshotPath);
    const snapshot = new DatabaseSync(snapshotPath);
    try {
      verify(snapshot);
    } finally {
      snapshot.close();
    }
    return publish();
  } finally {
    source.close();
  }
}

/** Reset で検証済みの空DBを既存ファイルに書き込み、現用ファイルが不在になる隙間を作らない。 */
export async function replaceAppDatabaseContents(
  dbPath: string,
  prepare: (empty: DatabaseSync) => void,
): Promise<void> {
  assertManagedDatabaseFile(dbPath);
  const current = openAppDatabaseReadOnly(dbPath);
  try {
    const row = current.prepare("PRAGMA page_size").get();
    if (typeof row?.page_size !== "number")
      throw new Error("Cannot determine the current database page size.");
    const snapshot = new DatabaseSync(":memory:");
    try {
      // WAL の稼働DBを置換する際は、SQLite がコピー元と先に同じページサイズを要求する。
      snapshot.exec(
        `PRAGMA page_size = ${row.page_size}; PRAGMA foreign_keys = ON;`,
      );
      prepare(snapshot);
      // Node.js 22 の backup はファイルパスのみ受け付ける。Windows ではコピー完了まで既存ファイルを開いたままにする。
      if (process.versions.node.startsWith("22.")) {
        assertManagedDatabaseFile(dbPath);
        await backup(snapshot, dbPath);
      } else {
        const existing = pathToFileURL(dbPath);
        existing.searchParams.set("mode", "rw");
        await backup(snapshot, existing);
      }
    } finally {
      snapshot.close();
    }
  } finally {
    current.close();
  }
}

/** 書込み前に管理下の通常ファイルであることを確認し、DB 自体や祖先のリンクを拒否する。 */
export function assertManagedDatabaseFile(dbPath: string): void {
  const absolute = path.resolve(dbPath);
  /** Windows の表示上の大小文字差をリンクと誤認しない。 */
  const normalize = (value: string) =>
    process.platform === "win32" ? value.toLowerCase() : value;
  if (
    !fs.lstatSync(absolute).isFile() ||
    normalize(fs.realpathSync(absolute)) !== normalize(absolute)
  ) {
    throw new Error("Expected an unlinked managed database file.");
  }
}

/** ロック待ち時間、WAL とその管理設定、外部キー制約を接続に適用する。 */
export function configureAppDatabaseConnection(
  db: DatabaseSync,
  options: AppDatabaseConnectionOptions = {},
): void {
  const busyTimeoutMs = options.busyTimeoutMs ?? SQLITE_BUSY_TIMEOUT_MS;
  db.exec(`PRAGMA busy_timeout = ${busyTimeoutMs};`);
  db.exec("PRAGMA journal_mode = WAL;");
  db.exec(`PRAGMA wal_autocheckpoint = ${SQLITE_WAL_AUTOCHECKPOINT_PAGES};`);
  db.exec(`PRAGMA journal_size_limit = ${SQLITE_JOURNAL_SIZE_LIMIT_BYTES};`);
  db.exec("PRAGMA foreign_keys = ON;");
}

/** DB が存在する場合に WAL の切り詰めを試み、成功・失敗にかかわらず保守用接続を閉じる。 */
export function truncateAppDatabaseWal(
  dbPath: string,
  options: AppDatabaseConnectionOptions = {},
): void {
  assertStorageOwner();
  if (!fs.existsSync(dbPath)) {
    return;
  }

  const db = new DatabaseSync(dbPath);
  try {
    configureAppDatabaseConnection(db, options);
    db.exec("PRAGMA wal_checkpoint(TRUNCATE);");
  } finally {
    db.close();
  }
}

/** WAL が指定バイト数を超えた場合だけ切り詰め処理を呼び出し、その呼び出しの有無を返す。 */
export function truncateAppDatabaseWalIfLargerThan(
  dbPath: string,
  maxWalBytes = SQLITE_JOURNAL_SIZE_LIMIT_BYTES,
  options: AppDatabaseConnectionOptions = {},
): boolean {
  assertStorageOwner();
  const walPath = `${dbPath}-wal`;
  if (!fs.existsSync(walPath)) {
    return false;
  }

  const walStats = fs.statSync(walPath);
  if (walStats.size <= maxWalBytes) {
    return false;
  }

  truncateAppDatabaseWal(dbPath, options);
  return true;
}
