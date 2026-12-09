import type { DeleteSessionsLastActiveBeforeCutoff } from "../window/withmate-window-types.js";

/** Storage Maintenance で指定日より前の Crew に適用する操作。 */
export type DatedSessionStorageMaintenanceRequest = {
  action: "clean" | "delete";
  cutoffDate: string;
};

/** Settings から明示的に実行するストレージ保守操作。 */
export type SessionStorageMaintenanceRequest =
  DatedSessionStorageMaintenanceRequest | { action: "delete-orphaned-folders" };

/** Crew 単位で完了・見送り・失敗を区別した実行結果。 */
export type SessionStorageMaintenanceResult = {
  completedCrewCount: number;
  skippedCrewCount: number;
  failures: { rootSessionId: string; message: string }[];
};

/** 削除した管理フォルダーの件数と、完了しなかった処理の内容。 */
export type OrphanedFolderDeletionResult = {
  deletedFolderCount: number;
  failures: string[];
};

/** YYYY-MM-DD で実在する日付だけを受け付け、現地時刻でその日が始まる時刻を返す。 */
export function resolveStorageMaintenanceCutoff(
  date: string,
): DeleteSessionsLastActiveBeforeCutoff {
  const cutoffDate = date.trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(cutoffDate)) {
    throw new Error("The cutoff date must use YYYY-MM-DD format.");
  }

  const [yearText, monthText, dayText] = cutoffDate.split("-");
  const year = Number(yearText);
  const month = Number(monthText);
  const day = Number(dayText);
  const cutoff = new Date(year, month - 1, day);
  if (
    Number.isNaN(cutoff.getTime()) ||
    cutoff.getFullYear() !== year ||
    cutoff.getMonth() !== month - 1 ||
    cutoff.getDate() !== day
  ) {
    throw new Error("The cutoff date could not be parsed.");
  }

  return {
    cutoffDate,
    cutoffTimestampMs: cutoff.getTime(),
    cutoffIso: cutoff.toISOString(),
  };
}
