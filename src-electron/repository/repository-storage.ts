import type { DatabaseSync } from "node:sqlite";
import { openAppDatabase } from "../storage/sqlite-connection.js";
import { repositoryPathKey } from "./repository-path.js";

/** リポジトリの不変 ID と、登録された現在の Git 共通ディレクトリ。 */
export type RegisteredRepository = {
  repositoryId: string;
  repositoryPath: string;
};

/** Main からはストレージ Worker 経由で台帳を読み書きする。 */
export type RepositoryStore = {
  [K in Exclude<keyof RepositoryStorage, "close">]: (
    ...args: Parameters<RepositoryStorage[K]>
  ) => Promise<ReturnType<RepositoryStorage[K]>>;
};

/** 保存先の移動では ID を変えず、同じパスに二つの ID を割り当てない。 */
export const CREATE_REPOSITORIES_SQL = `
  CREATE TABLE repositories (
    id TEXT PRIMARY KEY DEFAULT (lower(hex(randomblob(16)))),
    common_directory TEXT NOT NULL,
    path_key TEXT NOT NULL UNIQUE
  ) STRICT;
`;

/** 実体パスで登録を参照する。読み取りだけでは登録しない。 */
export function findRepository(
  db: DatabaseSync,
  commonDirectory: string,
): RegisteredRepository | null {
  return (
    (db
      .prepare(
        `
    SELECT id AS repositoryId, common_directory AS repositoryPath
    FROM repositories WHERE path_key = ?
  `,
      )
      .get(repositoryPathKey(commonDirectory)) as
      RegisteredRepository | undefined) ?? null
  );
}

/** DB が発行した固定 ID を返す。同じ実体パスの再登録では既存 ID を使う。 */
export function registerRepository(
  db: DatabaseSync,
  commonDirectory: string,
): RegisteredRepository {
  const key = repositoryPathKey(commonDirectory);
  const inserted = db
    .prepare(
      `
    INSERT INTO repositories (common_directory, path_key) VALUES (?, ?)
    ON CONFLICT(path_key) DO NOTHING
    RETURNING id AS repositoryId, common_directory AS repositoryPath
  `,
    )
    .get(commonDirectory, key);
  return (
    (inserted as RegisteredRepository | undefined) ??
    findRepository(db, commonDirectory)!
  );
}

/** アプリの Worker で保管するリポジトリ台帳。 */
export class RepositoryStorage {
  private readonly db: DatabaseSync;

  /** 通常のストアと同じV6データベースを利用する。 */
  constructor(dbPath: string) {
    this.db = openAppDatabase(dbPath);
  }

  /** 実体パスの参照だけでは登録しない。 */
  findRepository(commonDirectory: string): RegisteredRepository | null {
    return findRepository(this.db, commonDirectory);
  }

  /** 現在地にアクセスできなくても保存された登録を取得する。 */
  readRepository(repositoryId: string): RegisteredRepository | null {
    return (
      (this.db
        .prepare(
          `
      SELECT id AS repositoryId, common_directory AS repositoryPath
      FROM repositories WHERE id = ?
    `,
        )
        .get(repositoryId) as RegisteredRepository | undefined) ?? null
    );
  }

  /** Worker の終了時に接続を解放する。 */
  close(): void {
    this.db.close();
  }
}
