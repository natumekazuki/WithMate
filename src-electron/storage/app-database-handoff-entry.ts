import path from "node:path";

import { handoffV6Database } from "./app-database-handoff.js";

try {
  const userDataPath = process.argv[2];
  if (
    process.argv.length !== 3 ||
    !userDataPath ||
    !path.isAbsolute(userDataPath)
  ) {
    throw new Error("Expected the absolute path to the WithMate profile.");
  }
  await handoffV6Database(userDataPath);
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
