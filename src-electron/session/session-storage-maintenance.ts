import type * as FsPromises from "node:fs/promises";
import path from "node:path";
import type { AuxiliarySessionSummary } from "../../src-shared/auxiliary/auxiliary-session-state.js";
import { normalizeSessionRelationship } from "../../src-shared/session/session-role.js";
import type { SessionSummary } from "../../src-shared/session/session-state.js";
import {
  resolveStorageMaintenanceCutoff,
  type SessionStorageMaintenanceRequest,
  type SessionStorageMaintenanceResult,
} from "../../src-shared/session/session-storage-maintenance.js";
import {
  resolveCrewFilesDirectory,
  resolveSessionFilesDirectory,
} from "../files/session-files.js";
import type {
  AuxiliarySessionStorageAsyncAccess,
  SessionStorageRead,
} from "../storage/persistent-store-lifecycle-service.js";

/** 両方の保守操作で参照する保存済み Crew と Main の稼働状態。 */
type MaintenanceDeps = {
  fs: Pick<typeof FsPromises, "lstat" | "readdir" | "unlink" | "rmdir">;
  userDataPath: string;
  storage: Pick<
    SessionStorageRead,
    "listSessionIdsLastActiveBefore" | "listSessionSummaries"
  >;
  auxiliaryStorage: Pick<
    AuxiliarySessionStorageAsyncAccess,
    "listAuxiliarySessionSummaries"
  >;
  /** 現在登録されている Session Window の所有 Session ID を返す。 */
  listOpenSessionIds(): readonly string[];
  /** 現在稼働している Main または Auxiliary を判定する。 */
  isRunning(sessionId: string): boolean;
  /** 管理ファイルの掃除が完了した Crew の会話と保存レコードを消す。 */
  deleteCrew(
    members: readonly SessionSummary[],
    auxiliaries: readonly AuxiliarySessionSummary[],
  ): Promise<void>;
};

/** 対象 Crew を同じ条件で選び、管理フォルダーの掃除後に必要なら会話を削除する。 */
export async function maintainSessionStorage(
  request: SessionStorageMaintenanceRequest,
  deps: MaintenanceDeps,
): Promise<SessionStorageMaintenanceResult> {
  const cutoff = resolveStorageMaintenanceCutoff(request.cutoffDate);
  const roots = await deps.storage.listSessionIdsLastActiveBefore(cutoff);
  const result: SessionStorageMaintenanceResult = {
    completedCrewCount: 0,
    skippedCrewCount: 0,
    failures: [],
  };
  if (!roots.length) return result;

  const crews = new Map(roots.map((id) => [id, [] as SessionSummary[]]));
  for (const session of await deps.storage.listSessionSummaries()) {
    crews
      .get(normalizeSessionRelationship(session).rootSessionId)
      ?.push(session);
  }
  const auxiliariesByParent = new Map<string, AuxiliarySessionSummary[]>();
  for (const auxiliary of await deps.auxiliaryStorage.listAuxiliarySessionSummaries(
    [...crews.values()].flatMap((members) =>
      members.map((member) => member.id),
    ),
  )) {
    const group = auxiliariesByParent.get(auxiliary.parentSessionId) ?? [];
    group.push(auxiliary);
    auxiliariesByParent.set(auxiliary.parentSessionId, group);
  }

  for (const [rootId, members] of crews) {
    const auxiliaries = members.flatMap(
      (member) => auxiliariesByParent.get(member.id) ?? [],
    );
    const sessions = [...members, ...auxiliaries];
    /** 判定のたびにその時点のウィンドウ一覧と稼働中の Session を参照する。 */
    const isOpenOrRunning = () => {
      const openIds = new Set(deps.listOpenSessionIds());
      return sessions.some(
        (session) =>
          openIds.has(session.id) ||
          session.runState === "running" ||
          ("status" in session && session.status === "running") ||
          deps.isRunning(session.id),
      );
    };
    if (isOpenOrRunning()) {
      result.skippedCrewCount++;
      continue;
    }
    try {
      for (const folder of [
        ...sessions.map((session) =>
          resolveSessionFilesDirectory(deps.userDataPath, session.id),
        ),
        resolveCrewFilesDirectory(deps.userDataPath, rootId),
      ]) {
        await clearManagedFolder(folder, deps.fs);
      }
      if (request.action === "delete") {
        if (isOpenOrRunning()) {
          result.skippedCrewCount++;
          continue;
        }
        await deps.deleteCrew(members, auxiliaries);
      }
      result.completedCrewCount++;
    } catch (error) {
      result.failures.push({
        rootSessionId: rootId,
        message: error instanceof Error ? error.message : String(error),
      });
    }
  }
  return result;
}

/** 管理フォルダーの中身を掃除し、リンクはリンク先をたどらず取り除く。 */
async function clearManagedFolder(
  folder: string,
  fs: MaintenanceDeps["fs"],
): Promise<void> {
  const managedRoot = path.dirname(folder);
  /** 存在しない管理フォルダーは既に空として扱い、読み取りエラーはそのまま返す。 */
  const statRoot = async (directory: string) => {
    try {
      return await fs.lstat(directory);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  };
  const managedStat = await statRoot(managedRoot);
  if (!managedStat) return;
  if (!managedStat.isDirectory() || managedStat.isSymbolicLink())
    throw new Error(`Not a managed directory: ${managedRoot}`);
  const folderStat = await statRoot(folder);
  if (!folderStat || folderStat.isSymbolicLink()) return;
  if (!folderStat.isDirectory())
    throw new Error(`Not a managed directory: ${folder}`);

  /** 削除対象外の項目が残るかを返し、残ったディレクトリには rmdir を呼ばない。 */
  const clear = async (directory: string): Promise<boolean> => {
    let empty = true;
    for (const name of await fs.readdir(directory)) {
      const child = path.join(directory, name);
      const stat = await fs.lstat(child);
      if (stat.isSymbolicLink() || stat.isFile()) await fs.unlink(child);
      else if (stat.isDirectory() && (await clear(child)))
        await fs.rmdir(child);
      else empty = false;
    }
    return empty;
  };
  await clear(folder);
}
