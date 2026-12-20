import { resolve } from "node:path";

/** Windows では表記の大小文字を識別に使わず、表示用の実パスは別に保持する。 */
export function repositoryPathKey(commonDirectory: string): string {
  const normalized = resolve(commonDirectory);
  return process.platform === "win32" ? normalized.toLowerCase() : normalized;
}
