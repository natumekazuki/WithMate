import type { DatabaseSync } from "node:sqlite";
import { assertRuntimeTurnAdmission } from "../platform/agent-runtime/runtime-turn-admission.js";
import { openAppDatabase } from "../storage/sqlite-connection.js";
import { repositoryPathKey } from "./repository-path.js";

/** リポジトリの不変 ID と、登録された現在の Git 共通ディレクトリ。 */
export type RegisteredRepository = {
  repositoryId: string;
  repositoryPath: string;
};

/** Workspace から確定したパス、または設定を残したまま参照できる固定 ID。 */
export type RepositorySelection =
  { repositoryPath: string } | { repositoryId: string };

/** Main からはストレージ Worker 経由で台帳を読み書きする。 */
export type RepositoryStore = {
  [K in Exclude<keyof RepositoryStorage, "close">]: (
    ...args: Parameters<RepositoryStorage[K]>
  ) => Promise<ReturnType<RepositoryStorage[K]>>;
};

/** 保存先の移動では ID を変えず、同じパスに二つの ID を割り当てない。 */
export const CREATE_REPOSITORIES_SQL = `
  CREATE TABLE IF NOT EXISTS repositories (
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

/** 現在地にアクセスできなくても固定 ID で登録を取得する。 */
export function readRepository(
  db: DatabaseSync,
  repositoryId: string,
): RegisteredRepository | null {
  return (
    (db
      .prepare(
        `
    SELECT id AS repositoryId, common_directory AS repositoryPath
    FROM repositories WHERE id = ?
  `,
      )
      .get(repositoryId) as RegisteredRepository | undefined) ?? null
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

  /** 通常のストアと同じデータベースを利用する。 */
  constructor(dbPath: string) {
    this.db = openAppDatabase(dbPath);
  }

  /** 実体パスの参照だけでは登録しない。 */
  findRepository(commonDirectory: string): RegisteredRepository | null {
    return findRepository(this.db, commonDirectory);
  }

  /** 現在地にアクセスできなくても保存された登録を取得する。 */
  readRepository(repositoryId: string): RegisteredRepository | null {
    return readRepository(this.db, repositoryId);
  }

  /** 旧パスが読めなくても、保存された場所から登録を探せる。 */
  listRepositories(
    query: string | undefined,
    offset: number,
    limit: number,
  ): RegisteredRepository[] {
    const term = query ?? "";
    const pathTerm =
      process.platform === "win32"
        ? term.replaceAll("/", "\\").toLowerCase()
        : term;
    return this.db
      .prepare(
        `
      SELECT id AS repositoryId, common_directory AS repositoryPath
      FROM repositories WHERE instr(path_key, ?) > 0 OR instr(id, ?) > 0
      ORDER BY path_key LIMIT ? OFFSET ?
    `,
      )
      .all(
        pathTerm,
        term.toLowerCase(),
        limit,
        offset,
      ) as RegisteredRepository[];
  }

  /** 照合済みの場所を登録し、同じ場所に発行済みならその ID を返す。 */
  registerRepository(repositoryPath: string): RegisteredRepository {
    assertRuntimeTurnAdmission();
    return registerRepository(this.db, repositoryPath);
  }

  /** 元の登録と移動先の空きを一度に照合し、場所だけを更新する。 */
  moveRepository(
    expected: RegisteredRepository,
    destination: string,
  ):
    | { state: "moved"; repository: RegisteredRepository }
    | { state: "changed" | "conflict" } {
    assertRuntimeTurnAdmission();
    const key = repositoryPathKey(destination);
    const moved = this.db
      .prepare(
        `
      UPDATE repositories SET common_directory = ?, path_key = ?
      WHERE id = ? AND common_directory = ?
      AND NOT EXISTS (SELECT 1 FROM repositories WHERE path_key = ? AND id <> ?)
      RETURNING id AS repositoryId, common_directory AS repositoryPath
    `,
      )
      .get(
        destination,
        key,
        expected.repositoryId,
        expected.repositoryPath,
        key,
        expected.repositoryId,
      ) as RegisteredRepository | undefined;
    if (moved) return { state: "moved", repository: moved };
    const occupied = findRepository(this.db, destination);
    return {
      state:
        occupied && occupied.repositoryId !== expected.repositoryId
          ? "conflict"
          : "changed",
    };
  }

  /** Worker の終了時に接続を解放する。 */
  close(): void {
    this.db.close();
  }
}
