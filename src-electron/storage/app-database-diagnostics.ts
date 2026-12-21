import { existsSync } from "node:fs";

import type { AppDatabaseDiagnostics } from "../../src-shared/window/app-database-diagnostics-state.js";
import {
  APP_DATABASE_V6_FILENAME,
  APP_DATABASE_V6_SCHEMA_VERSION,
  isValidV6DatabaseShallow,
  readV6DatabaseUserVersion,
  resolveV6FreshDatabasePath,
} from "./database-schema-v6.js";

/** 稼働用 V6 DB を読み取り専用で診断する。旧世代は起動候補に含めない。 */
export function inspectAppDatabase(
  userDataPath: string,
  userDataPathOverrideApplied: boolean,
): AppDatabaseDiagnostics {
  const activeDatabasePath = resolveV6FreshDatabasePath(userDataPath);
  const exists = existsSync(activeDatabasePath);
  const schemaValid = exists && isValidV6DatabaseShallow(activeDatabasePath);
  const userVersion = exists
    ? readV6DatabaseUserVersion(activeDatabasePath)
    : null;
  return {
    userDataPath,
    userDataPathOverrideApplied,
    activeDatabasePath,
    activeFileName: APP_DATABASE_V6_FILENAME,
    compatibilityMode: !exists || schemaValid ? "v6" : "unsupported",
    schemaVersion:
      !exists || schemaValid ? APP_DATABASE_V6_SCHEMA_VERSION : null,
    userVersion,
    schemaValid,
    runtimeCompatible: schemaValid,
    exists,
    valid: schemaValid,
    files: [
      {
        fileName: APP_DATABASE_V6_FILENAME,
        path: activeDatabasePath,
        exists,
        role: "runtime",
        expectedSchemaVersion: APP_DATABASE_V6_SCHEMA_VERSION,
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
            `${APP_DATABASE_V6_FILENAME} exists but does not match the V6 schema.`,
          ]
        : [],
  };
}
