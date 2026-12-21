import { lstatSync } from "node:fs";

import { createOrVerifyV6FreshDatabase } from "./app-database-v6-bootstrap.js";
import {
  APP_DATABASE_V6_SCHEMA_VERSION,
  readV6DatabaseUserVersion,
  resolveV6FreshDatabasePath,
} from "./database-schema-v6.js";
import { removeCompanionData } from "./migrations/companion-removal.js";
import { removeRetiredMemoryAffectFiles } from "./migrations/memory-affect-removal.js";

/** 壊れたリンクを DB の不在とみなして初期化しない。 */
function pathEntryExists(filePath: string): boolean {
  return lstatSync(filePath, { throwIfNoEntry: false }) !== undefined;
}

/** DB の準備中に表示する進捗。 */
export type AppDatabaseBootstrapProgress = {
  title: string;
  detail?: string;
};

/** 既存の V6 DB を準備する。なければ V6 を新規作成する。 */
export async function prepareAppDatabase(
  userDataPath: string,
  onProgress?: (progress: AppDatabaseBootstrapProgress) => void,
): Promise<string> {
  const v6Path = resolveV6FreshDatabasePath(userDataPath);
  const hasV6 = pathEntryExists(v6Path);
  if (
    hasV6 &&
    readV6DatabaseUserVersion(v6Path) !== APP_DATABASE_V6_SCHEMA_VERSION
  ) {
    throw new Error("withmate-v6.db does not have a supported V6 schema.");
  }
  // 現用 V6 の公開前に中断しても、残った V6 バックアップは初回から同じ条件で整理する。
  await removeCompanionData(userDataPath, {
    /** 廃止データの整理が長引くときも、起動 Window に進捗を出す。 */
    onProgress: (phase) =>
      onProgress?.({
        title: "Updating saved data",
        detail: `Removing retired feature data (${phase}).`,
      }),
  });
  if (hasV6) {
    await removeRetiredMemoryAffectFiles(userDataPath);
  }

  onProgress?.({ title: "Checking saved data" });
  return (await createOrVerifyV6FreshDatabase(userDataPath)).dbPath;
}
