import { lstatSync } from "node:fs";
import path from "node:path";

import { createOrVerifyV6FreshDatabase } from "./app-database-v6-bootstrap.js";
import {
  APP_DATABASE_V6_SCHEMA_VERSION,
  readV6DatabaseUserVersion,
  resolveV6FreshDatabasePath,
} from "./database-schema-v6.js";
import { removeCompanionData } from "./migrations/companion-removal.js";
import { removeRetiredMemoryAffectFiles } from "./migrations/memory-affect-removal.js";

const RETIRED_DATABASE_FILENAMES = [
  "withmate.db",
  "withmate-v2.db",
  "withmate-v3.db",
  "withmate-v4.db",
  "withmate-v5.db",
];

/** 壊れたリンクを DB の不在とみなして初期化しない。 */
function pathEntryExists(filePath: string): boolean {
  return lstatSync(filePath, { throwIfNoEntry: false }) !== undefined;
}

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
  const v6Path = resolveV6FreshDatabasePath(userDataPath);
  if (!pathEntryExists(v6Path)) {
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
  } else {
    if (readV6DatabaseUserVersion(v6Path) !== APP_DATABASE_V6_SCHEMA_VERSION) {
      throw new Error("withmate-v6.db does not have a supported V6 schema.");
    }
    await removeCompanionData(userDataPath, (phase) =>
      onProgress?.({
        title: "Updating saved data",
        detail: `Removing retired feature data (${phase}).`,
      }),
    );
    await removeRetiredMemoryAffectFiles(userDataPath);
  }

  onProgress?.({ title: "Checking saved data" });
  return (await createOrVerifyV6FreshDatabase(userDataPath)).dbPath;
}
