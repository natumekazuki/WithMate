import { existsSync } from "node:fs";

import type { AppDatabaseDiagnostics } from "../../src-shared/window/app-database-diagnostics-state.js";
import {
  APP_DATABASE_FILENAME,
  APP_DATABASE_SCHEMA_VERSION,
  isValidAppDatabaseShallow,
  readDatabaseUserVersion,
  resolveAppDatabasePath,
} from "./database-schema.js";

/** 稼働用 DB を読み取り専用で診断する。旧世代は起動候補に含めない。 */
export function inspectAppDatabase(
  userDataPath: string,
  userDataPathOverrideApplied: boolean,
): AppDatabaseDiagnostics {
  const activeDatabasePath = resolveAppDatabasePath(userDataPath);
  const exists = existsSync(activeDatabasePath);
  const schemaValid = exists && isValidAppDatabaseShallow(activeDatabasePath);
  const userVersion = exists
    ? readDatabaseUserVersion(activeDatabasePath)
    : null;
  return {
    userDataPath,
    userDataPathOverrideApplied,
    activeDatabasePath,
    activeFileName: APP_DATABASE_FILENAME,
    compatibilityMode: !exists || schemaValid ? "current" : "unsupported",
    schemaVersion: !exists || schemaValid ? APP_DATABASE_SCHEMA_VERSION : null,
    userVersion,
    schemaValid,
    runtimeCompatible: schemaValid,
    exists,
    valid: schemaValid,
    files: [
      {
        fileName: APP_DATABASE_FILENAME,
        path: activeDatabasePath,
        exists,
        role: "runtime",
        expectedSchemaVersion: APP_DATABASE_SCHEMA_VERSION,
        userVersion,
        schemaValid,
        runtimeEligible: schemaValid,
        valid: schemaValid,
        status: !exists ? "pending-create" : schemaValid ? "ready" : "invalid",
      },
    ],
    warnings:
      exists && !schemaValid
        ? [
            `${APP_DATABASE_FILENAME} exists but does not match the current schema.`,
          ]
        : [],
  };
}
