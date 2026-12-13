import type {
  AuxiliarySession,
  AuxiliarySessionSummary,
} from "../../src-shared/auxiliary/auxiliary-session-state.js";
import {
  getSessionIncarnationId,
  isReadOnlySession,
  type SessionSummary,
} from "../../src-shared/session/session-state.js";
import type { SessionTarget } from "../../src-shared/session/session-target.js";
import type {
  SessionScheduleTargetDisplay,
  SessionScheduleTargetOption,
} from "../../src-shared/session/session-schedule-window-contract.js";

/** 予約 UI の対象候補・表示解決に必要な Main 側ストレージ照会ポート。 */
export type SessionScheduleUiTargetDeps = {
  /** 作成済みの全 Main Session 要約を会話件数クエリなしで取得する。 */
  listSessionSummaries(): Promise<SessionSummary[]>;
  /** 指定 Main Session の要約を会話件数クエリなしで取得する。 */
  getSessionSummary(sessionId: string): Promise<SessionSummary | null>;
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

const AUXILIARY_PARENT_CHUNK_SIZE = 100;

/** 閉じた Session を含め、予約対象にできる通常の Main / Auxiliary 候補一覧を組み立てる。 */
export async function listSessionScheduleTargetOptions(
  deps: SessionScheduleUiTargetDeps,
): Promise<SessionScheduleTargetOption[]> {
  const summaries = await deps.listSessionSummaries();
  const openIds = new Set(deps.listOpenSessionWindowIds());

  const mainById = new Map<
    string,
    {
      summary: SessionSummary;
      incarnationId: string;
    }
  >();
  const options: SessionScheduleTargetOption[] = [];

  for (const summary of summaries) {
    if (summary.sessionKind !== "default" || isReadOnlySession(summary)) {
      continue;
    }
    const incarnationId = getSessionIncarnationId(summary);
    mainById.set(summary.id, { summary, incarnationId });
    options.push({
      target: {
        kind: "main",
        sessionId: summary.id,
        incarnationId,
      },
      title: summary.taskTitle,
      parentTitle: null,
      characterName: summary.character,
      characterIconPath: summary.characterIconPath,
      isOpen: openIds.has(summary.id),
      updatedAt: summary.updatedAt,
    });
  }

  const validParentIds = [...mainById.keys()];
  for (let i = 0; i < validParentIds.length; i += AUXILIARY_PARENT_CHUNK_SIZE) {
    const chunk = validParentIds.slice(i, i + AUXILIARY_PARENT_CHUNK_SIZE);
    const auxSummaries = await deps.listAuxiliarySessionSummaries(chunk);
    for (const aux of auxSummaries) {
      const parent = mainById.get(aux.parentSessionId);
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
        characterName: aux.character?.trim() || parent.summary.character,
        characterIconPath:
          aux.characterIconPath || parent.summary.characterIconPath,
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
    "getSessionSummary" | "getAuxiliarySessionMetadata"
  >,
  targets: readonly SessionTarget[],
): Promise<SessionScheduleTargetDisplay[]> {
  const mainCache = new Map<string, Promise<SessionSummary | null>>();
  /** 同一 Main Session の要約読取を 1 回の解決内で共有し、同時に始まった読取も 1 回にまとめる。 */
  const readMain = (sessionId: string) => {
    let pending = mainCache.get(sessionId);
    if (!pending) {
      pending = deps.getSessionSummary(sessionId);
      mainCache.set(sessionId, pending);
    }
    return pending;
  };

  return Promise.all(
    targets.map(async (target): Promise<SessionScheduleTargetDisplay> => {
      if (target.kind === "main") {
        const summary = await readMain(target.sessionId);
        if (!summary) {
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
          getSessionIncarnationId(summary) === target.incarnationId;
        return {
          target,
          title: summary.taskTitle,
          parentTitle: null,
          characterName: summary.character,
          characterIconPath: summary.characterIconPath,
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
          parentTitle: parent?.taskTitle ?? null,
          characterName:
            auxiliary?.characterRuntimeSnapshot?.name ??
            parent?.character ??
            "",
          characterIconPath:
            auxiliary?.characterIconPath ??
            auxiliary?.characterRuntimeSnapshot?.iconFilePath ??
            parent?.characterIconPath ??
            "",
          exists: false,
          currentIncarnation: false,
        };
      }
      const currentIncarnation =
        auxiliary.createdAt === target.incarnationId &&
        auxiliary.parentSessionId === target.mainSessionId &&
        getSessionIncarnationId(parent) === target.mainIncarnationId;
      return {
        target,
        title: auxiliary.title.trim() || "Auxiliary",
        parentTitle: parent.taskTitle,
        characterName:
          auxiliary.characterRuntimeSnapshot?.name ?? parent.character,
        characterIconPath:
          auxiliary.characterIconPath ??
          auxiliary.characterRuntimeSnapshot?.iconFilePath ??
          parent.characterIconPath,
        exists: true,
        currentIncarnation,
      };
    }),
  );
}
