import {
  handoffV6Database,
  hasRetiredDatabaseArchive,
} from "./app-database-handoff.js";
import { createOrVerifyV6FreshDatabase } from "./app-database-v6-bootstrap.js";
import { removeCompanionData } from "./migrations/companion-removal.js";
import { removeRetiredMemoryAffectFiles } from "./migrations/memory-affect-removal.js";

/** DB の準備中に表示する進捗。 */
export type AppDatabaseBootstrapProgress = {
  title: string;
  detail?: string;
};

/** 旧 DB だけのプロファイルでは、ファイルを開かず初期化を止める。 */
export async function prepareAppDatabase(
  userDataPath: string,
  onProgress?: (progress: AppDatabaseBootstrapProgress) => void,
): Promise<string> {
  onProgress?.({ title: "Checking saved data" });
  const dbPath = await handoffV6Database(userDataPath);
  if (dbPath) {
    await removeCompanionData(userDataPath, {
      preserveSharedFiles: hasRetiredDatabaseArchive(userDataPath),
      /** 廃止データの整理が長引くときも、起動 Window に進捗を出す。 */
      onProgress: (phase) =>
        onProgress?.({
          title: "Updating saved data",
          detail: `Removing retired feature data (${phase}).`,
        }),
    });
    await removeRetiredMemoryAffectFiles(userDataPath);
  }

  onProgress?.({ title: "Checking saved data" });
  return (await createOrVerifyV6FreshDatabase(userDataPath)).dbPath;
}
