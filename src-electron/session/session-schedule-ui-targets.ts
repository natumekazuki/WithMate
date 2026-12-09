import type {
  AuxiliarySession,
  AuxiliarySessionSummary,
} from "../../src-shared/auxiliary/auxiliary-session-state.js";
import {
  getSessionIncarnationId,
  isReadOnlySession,
  type HomeSessionSummary,
  type HomeSessionSummaryPageResult,
  type SessionSummary,
  type SessionSummaryPageRequest,
} from "../../src-shared/session/session-state.js";
import type { SessionTarget } from "../../src-shared/session/session-target.js";
import type {
  SessionScheduleTargetDisplay,
  SessionScheduleTargetOption,
} from "../../src-shared/session/session-schedule-window-contract.js";
import type { CharacterRuntimeSnapshot } from "../../src-shared/character/character-catalog.js";

/** 予約 UI の対象候補・表示解決に必要な Main 側ストレージ照会ポート。 */
export type SessionScheduleUiTargetDeps = {
  /** Home 用の Main Session 要約ページを取得する。 */
  listSessionSummaryPage(
    request?: SessionSummaryPageRequest | null,
  ): Promise<HomeSessionSummaryPageResult>;
  /** 指定 Main Session のメタデータ（世代と Character snapshot を含む）を読む。 */
  getSessionMetadata(sessionId: string): Promise<{
    summary: SessionSummary;
    characterRuntimeSnapshot: CharacterRuntimeSnapshot | null;
  } | null>;
  /** 指定親 Session 群に属する通常の Auxiliary（Managed Subagent を除く）を列挙する。 */
  listAuxiliarySessionSummaries(
    parentSessionIds: readonly string[],
  ): Promise<AuxiliarySessionSummary[]>;
  /** 指定 Auxiliary のメタデータを読む。 */
  getAuxiliarySessionMetadata(
    auxiliarySessionId: string,
  ): Promise<AuxiliarySession | null>;
  /** 現在ウィンドウが開いている Main Session ID の集合を返す。 */
  listOpenSessionWindowIds(): readonly string[];
};

const SUMMARY_PAGE_LIMIT = 50;
const AUXILIARY_PARENT_CHUNK_SIZE = 100;

/** 指定 scope（recent / pinned）の全 Main 要約を重複排除しながら収集する。 */
async function collectMainSummaries(
  deps: Pick<SessionScheduleUiTargetDeps, "listSessionSummaryPage">,
  scope: "recent" | "pinned",
  into: Map<string, HomeSessionSummary>,
): Promise<void> {
  let cursor: string | null = null;
  for (;;) {
    const page = await deps.listSessionSummaryPage({
      scope,
      cursor,
      limit: SUMMARY_PAGE_LIMIT,
    });
    for (const entry of page.entries) {
      if (!into.has(entry.id)) {
        into.set(entry.id, entry);
      }
    }
    if (!page.hasMore || !page.nextCursor || page.nextCursor === cursor) {
      break;
    }
    cursor = page.nextCursor;
  }
}

/** 閉じた Session を含め、予約対象にできる通常の Main / Auxiliary 候補一覧を組み立てる。 */
export async function listSessionScheduleTargetOptions(
  deps: SessionScheduleUiTargetDeps,
): Promise<SessionScheduleTargetOption[]> {
  const summaries = new Map<string, HomeSessionSummary>();
  await collectMainSummaries(deps, "pinned", summaries);
  await collectMainSummaries(deps, "recent", summaries);

  const openIds = new Set(deps.listOpenSessionWindowIds());
  const eligibleMainIds: string[] = [];
  for (const summary of summaries.values()) {
    if (summary.sessionKind !== "default") continue;
    eligibleMainIds.push(summary.id);
  }

  const mainMetaById = new Map<
    string,
    {
      summary: SessionSummary;
      incarnationId: string;
      characterName: string;
      characterIconPath: string;
    }
  >();
  const options: SessionScheduleTargetOption[] = [];

  await Promise.all(
    eligibleMainIds.map(async (sessionId) => {
      const metadata = await deps.getSessionMetadata(sessionId);
      if (!metadata) return;
      if (
        metadata.summary.sessionKind !== "default" ||
        isReadOnlySession(metadata.summary)
      ) {
        return;
      }
      const incarnationId = getSessionIncarnationId(metadata.summary);
      const snapshot = metadata.characterRuntimeSnapshot;
      const characterName = snapshot?.name ?? metadata.summary.character;
      const characterIconPath =
        snapshot?.iconFilePath ?? metadata.summary.characterIconPath;
      mainMetaById.set(sessionId, {
        summary: metadata.summary,
        incarnationId,
        characterName,
        characterIconPath,
      });
      options.push({
        target: {
          kind: "main",
          sessionId: metadata.summary.id,
          incarnationId,
        },
        title: metadata.summary.taskTitle,
        parentTitle: null,
        characterName,
        characterIconPath,
        isOpen: openIds.has(metadata.summary.id),
        updatedAt: metadata.summary.updatedAt,
      });
    }),
  );

  const validParentIds = [...mainMetaById.keys()];
  for (let i = 0; i < validParentIds.length; i += AUXILIARY_PARENT_CHUNK_SIZE) {
    const chunk = validParentIds.slice(i, i + AUXILIARY_PARENT_CHUNK_SIZE);
    const auxSummaries = await deps.listAuxiliarySessionSummaries(chunk);
    for (const aux of auxSummaries) {
      const parent = mainMetaById.get(aux.parentSessionId);
      if (!parent) continue;
      options.push({
        target: {
          kind: "auxiliary",
          sessionId: aux.id,
          incarnationId: aux.createdAt,
          mainSessionId: parent.summary.id,
          mainIncarnationId: parent.incarnationId,
        },
        title: aux.title.trim() || "Auxiliary",
        parentTitle: parent.summary.taskTitle,
        characterName: aux.character?.trim() || parent.characterName,
        characterIconPath: aux.characterIconPath || parent.characterIconPath,
        isOpen: openIds.has(parent.summary.id),
        updatedAt: aux.updatedAt,
      });
    }
  }

  options.sort((left, right) => {
    const diff = Date.parse(right.updatedAt) - Date.parse(left.updatedAt);
    if (Number.isFinite(diff) && diff !== 0) return diff;
    return left.title.localeCompare(right.title);
  });
  return options;
}

/** 予約が指す対象・登録元について、現在の表示メタデータと存在・世代一致状態を解決する。 */
export async function resolveSessionScheduleTargetDisplays(
  deps: Pick<
    SessionScheduleUiTargetDeps,
    "getSessionMetadata" | "getAuxiliarySessionMetadata"
  >,
  targets: readonly SessionTarget[],
): Promise<SessionScheduleTargetDisplay[]> {
  const mainCache = new Map<
    string,
    Awaited<ReturnType<SessionScheduleUiTargetDeps["getSessionMetadata"]>>
  >();
  /** 同一 Main Session のメタデータ読取を 1 回の解決内で再利用する。 */
  const readMain = async (sessionId: string) => {
    if (!mainCache.has(sessionId)) {
      mainCache.set(sessionId, await deps.getSessionMetadata(sessionId));
    }
    return mainCache.get(sessionId) ?? null;
  };

  return Promise.all(
    targets.map(async (target): Promise<SessionScheduleTargetDisplay> => {
      if (target.kind === "main") {
        const metadata = await readMain(target.sessionId);
        if (!metadata) {
          return {
            target,
            title: target.sessionId,
            parentTitle: null,
            characterName: "",
            characterIconPath: "",
            exists: false,
            currentIncarnation: false,
          };
        }
        const currentIncarnation =
          getSessionIncarnationId(metadata.summary) === target.incarnationId;
        const snapshot = metadata.characterRuntimeSnapshot;
        return {
          target,
          title: metadata.summary.taskTitle,
          parentTitle: null,
          characterName: snapshot?.name ?? metadata.summary.character,
          characterIconPath:
            snapshot?.iconFilePath ?? metadata.summary.characterIconPath,
          exists: true,
          currentIncarnation,
        };
      }

      const [auxiliary, parent] = await Promise.all([
        deps.getAuxiliarySessionMetadata(target.sessionId),
        readMain(target.mainSessionId),
      ]);
      if (!auxiliary || !parent) {
        return {
          target,
          title: auxiliary?.title?.trim() || target.sessionId,
          parentTitle: parent?.summary.taskTitle ?? null,
          characterName:
            auxiliary?.characterRuntimeSnapshot?.name ??
            parent?.characterRuntimeSnapshot?.name ??
            parent?.summary.character ??
            "",
          characterIconPath:
            auxiliary?.characterIconPath ??
            auxiliary?.characterRuntimeSnapshot?.iconFilePath ??
            parent?.characterRuntimeSnapshot?.iconFilePath ??
            parent?.summary.characterIconPath ??
            "",
          exists: false,
          currentIncarnation: false,
        };
      }
      const currentIncarnation =
        auxiliary.createdAt === target.incarnationId &&
        auxiliary.parentSessionId === target.mainSessionId &&
        getSessionIncarnationId(parent.summary) === target.mainIncarnationId;
      const snapshot =
        auxiliary.characterRuntimeSnapshot ?? parent.characterRuntimeSnapshot;
      return {
        target,
        title: auxiliary.title.trim() || "Auxiliary",
        parentTitle: parent.summary.taskTitle,
        characterName: snapshot?.name ?? parent.summary.character,
        characterIconPath:
          auxiliary.characterIconPath ??
          snapshot?.iconFilePath ??
          parent.summary.characterIconPath,
        exists: true,
        currentIncarnation,
      };
    }),
  );
}
