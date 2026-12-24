import { createOrVerifyAppDatabase } from "./app-database-bootstrap.js";

/** DB の準備中に表示する進捗。 */
export type AppDatabaseBootstrapProgress = {
  title: string;
  detail?: string;
};

/** 現用DBだけを検証し、存在しなければ初期化する。 */
export async function prepareAppDatabase(
  userDataPath: string,
  onProgress?: (progress: AppDatabaseBootstrapProgress) => void,
): Promise<string> {
  onProgress?.({ title: "Checking saved data" });
  return (await createOrVerifyAppDatabase(userDataPath)).dbPath;
}
