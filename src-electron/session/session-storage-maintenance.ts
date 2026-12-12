import type { Stats } from "node:fs";
import path from "node:path";
import type { AuxiliarySessionSummary } from "../../src-shared/auxiliary/auxiliary-session-state.js";
import { normalizeSessionRelationship } from "../../src-shared/session/session-role.js";
import type { SessionSummary } from "../../src-shared/session/session-state.js";
import {
  resolveStorageMaintenanceCutoff,
  type DatedSessionStorageMaintenanceRequest,
  type OrphanedFolderDeletionResult,
  type SessionStorageMaintenanceResult,
} from "../../src-shared/session/session-storage-maintenance.js";
import type { DeleteSessionsLastActiveBeforeCutoff } from "../../src-shared/window/withmate-window-types.js";
import type { CrewMaintenanceCoordinator } from "./crew-maintenance-coordinator.js";
import {
  CREW_FILES_ROOT,
  SESSION_FILES_ROOT,
  resolveCrewFilesDirectory,
  resolveSessionFilesDirectory,
} from "../files/session-files.js";
import { sessionCreationStagingPrefix } from "./session-lifecycle-files.js";
import type { SessionLifecycleOperation } from "./session-lifecycle-operation.js";
import type {
  AuxiliarySessionStorageAsyncAccess,
  SessionStorageRead,
} from "../storage/persistent-store-lifecycle-service.js";

/** 両方の保守操作で参照する保存済み Crew と Main の稼働状態。 */
type MaintenanceDeps = {
  coordinator: CrewMaintenanceCoordinator;
  fs: {
    /** リンクをたどらず対象の実体を取得する。 */
    lstat(target: string): Promise<Stats>;
    /** ディレクトリの直下にある名前を取得する。 */
    readdir(target: string): Promise<string[]>;
    /** ディレクトリ以外の項目を取り除く。 */
    unlink(target: string): Promise<void>;
    /** 空になった子ディレクトリを取り除く。 */
    rmdir(target: string): Promise<void>;
  };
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
  isRunning(actor: { kind: "main" | "auxiliary"; id: string }): boolean;
  /** 保守と排他する Crew の受付確定後に、書き込みを続ける実行がないか照会する。 */
  hasActiveCommands?(mainIds: readonly string[]): Promise<boolean>;
  /** 管理ファイルの掃除が完了した Crew の会話と保存レコードを消す。 */
  deleteCrew(
    rootId: string,
    members: readonly SessionSummary[],
    auxiliaries: readonly AuxiliarySessionSummary[],
    cutoff: DeleteSessionsLastActiveBeforeCutoff,
  ): Promise<boolean>;
};

/** 対象 Crew を同じ条件で選び、管理フォルダーの掃除後に必要なら会話を削除する。 */
export async function maintainSessionStorage(
  request: DatedSessionStorageMaintenanceRequest,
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
    const actors = [
      ...members.map(({ id }) => ({ id, kind: "main" as const })),
      ...auxiliaries.map(({ id }) => ({ id, kind: "auxiliary" as const })),
    ];
    /** 判定のたびにその時点のウィンドウ一覧と稼働中の Session を参照する。 */
    const isOpenOrRunning = () => {
      const openIds = new Set(deps.listOpenSessionIds());
      return (
        members.some((member) => openIds.has(member.id)) ||
        sessions.some(
          (session) =>
            session.runState === "running" ||
            ("status" in session && session.status === "running"),
        ) ||
        actors.some(deps.isRunning)
      );
    };
    try {
      const completed = await deps.coordinator.tryMaintenance(
        rootId,
        async () => {
          if (
            !members.some(
              (member) => member.id === rootId && !member.parentSessionId,
            ) ||
            !(await deps.storage.listSessionIdsLastActiveBefore(cutoff, rootId))
              .length ||
            isOpenOrRunning() ||
            (await deps.hasActiveCommands?.(members.map(({ id }) => id)))
          )
            return false;
          for (const folder of [
            ...members.map((session) =>
              resolveSessionFilesDirectory(deps.userDataPath, session.id),
            ),
            resolveCrewFilesDirectory(deps.userDataPath, rootId),
          ]) {
            await clearManagedFolder(folder, deps.fs);
          }
          return (
            request.action === "clean" ||
            (!isOpenOrRunning() &&
              (await deps.deleteCrew(rootId, members, auxiliaries, cutoff)))
          );
        },
      );
      if (completed) result.completedCrewCount++;
      else result.skippedCrewCount++;
    } catch (error) {
      result.failures.push({
        rootSessionId: rootId,
        message: error instanceof Error ? error.message : String(error),
      });
    }
  }
  return result;
}

/** 孤立した管理フォルダーを見つけるためのファイル操作と、所有 Session の取得経路。 */
type OrphanedFolderDeletionDeps = Pick<
  MaintenanceDeps,
  "fs" | "userDataPath" | "auxiliaryStorage"
> & {
  storage: Pick<SessionStorageRead, "listSessionSummaries">;
  /** 作成操作の記録を作らない Character 制作用 Session の作成中 ID を返す。 */
  listCreatingSessionIds(): readonly string[];
  /** 作成の予約 ID と所属 Crew が分かるライフサイクル記録を返す。 */
  listPendingOperations(): Promise<SessionLifecycleOperation[]>;
};

/** 所有 Session のない管理ルート直下のフォルダーだけを削除する。 */
export async function deleteOrphanedSessionFolders(
  deps: OrphanedFolderDeletionDeps,
): Promise<OrphanedFolderDeletionResult> {
  const { fs, userDataPath } = deps;
  const result: OrphanedFolderDeletionResult = {
    deletedFolderCount: 0,
    failures: [],
  };
  const candidates: string[] = [];
  for (const name of [SESSION_FILES_ROOT, CREW_FILES_ROOT]) {
    const root = path.join(userDataPath, name);
    try {
      const stat = await lstatIfPresent(fs, root);
      if (!stat) continue;
      if (!stat.isDirectory() || stat.isSymbolicLink())
        throw new Error(`Not a managed directory: ${root}`);
      for (const entry of await fs.readdir(root)) {
        candidates.push(path.join(root, entry));
      }
    } catch (error) {
      result.failures.push(
        error instanceof Error ? error.message : String(error),
      );
    }
  }
  if (!candidates.length) return result;

  // 作成予約を先に読み、その後に完了した Session は保存済み一覧で拾う。
  const creating = deps.listCreatingSessionIds();
  const pending = (await deps.listPendingOperations())
    .filter((operation) => operation.kind === "create")
    .flatMap((operation) => operation.targets);
  const saved = await deps.storage.listSessionSummaries();
  const mainIds = [
    ...creating,
    ...pending.map(({ id }) => id),
    ...saved.map(({ id }) => id),
  ];
  // コマンドの SQLite 行は保存済み Main を所有者とし、実行中はその Main を削除できない。
  // 通常 Auxiliary のコマンドも、孤立候補にはならない親 Main のフォルダーに入る。
  const auxiliaries = await deps.auxiliaryStorage.listAuxiliarySessionSummaries(
    mainIds,
    true,
  );
  const crewIds = [
    ...creating,
    ...pending.map(({ id, rootSessionId }) => rootSessionId ?? id),
    ...saved.map(
      (session) => normalizeSessionRelationship(session).rootSessionId,
    ),
  ];
  const owned = new Map<string, string[]>();
  for (const folder of [
    ...[...mainIds, ...auxiliaries.map(({ id }) => id)].map((id) =>
      resolveSessionFilesDirectory(userDataPath, id),
    ),
    ...crewIds.map((id) => resolveCrewFilesDirectory(userDataPath, id)),
  ]) {
    const key = folder.toLowerCase();
    const matches = owned.get(key);
    if (matches) matches.push(folder);
    else owned.set(key, [folder]);
  }
  const stagingPrefixes = pending.map(({ id }) =>
    sessionCreationStagingPrefix(
      resolveSessionFilesDirectory(userDataPath, id),
    ),
  );

  for (const folder of candidates) {
    const key = folder.toLowerCase();
    const owners = owned.get(key) ?? [];
    if (
      owners.includes(folder) ||
      stagingPrefixes.some((prefix) => folder.startsWith(prefix))
    )
      continue;
    const aliases = [
      ...owners,
      ...stagingPrefixes
        .filter((prefix) => key.startsWith(prefix.toLowerCase()))
        .map((prefix) => prefix + folder.slice(prefix.length)),
    ];
    try {
      if (await clearManagedFolder(folder, fs, true, aliases))
        result.deletedFolderCount++;
    } catch (error) {
      result.failures.push(
        error instanceof Error ? error.message : String(error),
      );
    }
  }
  return result;
}

/** 存在しないパスだけを未検出として扱い、リンクはたどらない。 */
async function lstatIfPresent(fs: MaintenanceDeps["fs"], target: string) {
  try {
    return await fs.lstat(target);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

/** リンクを所有フォルダーの実体とみなさず、ディレクトリの識別情報を比較する。 */
function isSameDirectory(actual: Stats, expected: Stats): boolean {
  return (
    actual.isDirectory() &&
    !actual.isSymbolicLink() &&
    actual.dev === expected.dev &&
    actual.ino === expected.ino &&
    actual.birthtimeMs === expected.birthtimeMs
  );
}

/** 管理フォルダーの中身を掃除し、リンクはリンク先をたどらず取り除く。 */
async function clearManagedFolder(
  folder: string,
  fs: MaintenanceDeps["fs"],
  removeFolder = false,
  ownedAliases: readonly string[] = [],
): Promise<boolean> {
  const managedRoot = path.dirname(folder);
  const managedStat = await lstatIfPresent(fs, managedRoot);
  if (!managedStat) return false;
  if (!managedStat.isDirectory() || managedStat.isSymbolicLink())
    throw new Error(`Not a managed directory: ${managedRoot}`);
  const folderStat = await lstatIfPresent(fs, folder);
  if (!folderStat || folderStat.isSymbolicLink()) return false;
  if (!folderStat.isDirectory()) {
    if (removeFolder) return false;
    throw new Error(`Not a managed directory: ${folder}`);
  }
  for (const alias of ownedAliases) {
    const ownerStat = await lstatIfPresent(fs, alias);
    if (ownerStat && isSameDirectory(ownerStat, folderStat)) return false;
  }

  /** 巡回時点で確認した祖先ディレクトリの実体。 */
  type Directory = { path: string; stat: Stats };
  /** 管理ルートから順に照合し、別のディレクトリやリンクに差し替わっていたら中止する。 */
  const assertAncestors = async (
    ancestors: readonly Directory[],
  ): Promise<void> => {
    for (const { path: target, stat: expected } of ancestors) {
      const actual = await fs.lstat(target);
      if (!isSameDirectory(actual, expected)) {
        throw new Error(`Managed directory changed during cleanup: ${target}`);
      }
    }
  };
  /** 子のリンクは開かず、実ディレクトリだけを再帰的に掃除する。 */
  const clear = async (ancestors: readonly Directory[]): Promise<void> => {
    const directory = ancestors.at(-1)!.path;
    await assertAncestors(ancestors);
    for (const name of await fs.readdir(directory)) {
      const child = path.join(directory, name);
      await assertAncestors(ancestors);
      const stat = await fs.lstat(child);
      if (stat.isDirectory() && !stat.isSymbolicLink()) {
        const childAncestors = [...ancestors, { path: child, stat }];
        await clear(childAncestors);
        await assertAncestors(childAncestors);
        await fs.rmdir(child);
      } else {
        await assertAncestors(ancestors);
        await fs.unlink(child);
      }
    }
  };
  const ancestors = [
    { path: managedRoot, stat: managedStat },
    { path: folder, stat: folderStat },
  ];
  await clear(ancestors);
  if (removeFolder) {
    await assertAncestors(ancestors);
    await fs.rmdir(folder);
  }
  return true;
}
