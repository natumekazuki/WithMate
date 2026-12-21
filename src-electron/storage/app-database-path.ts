import { handoffV6Database } from "./app-database-handoff.js";
import { createOrVerifyV6FreshDatabase } from "./app-database-v6-bootstrap.js";
import { removeCompanionData } from "./migrations/companion-removal.js";
import { removeRetiredMemoryAffectFiles } from "./migrations/memory-affect-removal.js";

/** DB の準備中に表示する進捗。 */
export type AppDatabaseBootstrapProgress = {
  title: string;
  detail?: string;
};

/** 旧 V6 の引継ぎ可否を確定してから、現用DBを更新または初期化する。 */
export async function prepareAppDatabase(
  userDataPath: string,
  onProgress?: (progress: AppDatabaseBootstrapProgress) => void,
): Promise<string> {
  onProgress?.({ title: "Checking saved data" });
  const dbPath = await handoffV6Database(userDataPath);
  // 現用 V6 の公開前に中断しても、残った V6 バックアップは初回から同じ条件で整理する。
  await removeCompanionData(userDataPath, {
    /** 廃止データの整理が長引くときも、起動 Window に進捗を出す。 */
    onProgress: (phase) =>
      onProgress?.({
        title: "Updating saved data",
        detail: `Removing retired feature data (${phase}).`,
      }),
  });
  if (dbPath) {
    await removeRetiredMemoryAffectFiles(userDataPath);
  }

  onProgress?.({ title: "Checking saved data" });
  return (await createOrVerifyV6FreshDatabase(userDataPath)).dbPath;
}
