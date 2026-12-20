import {
  userMentionTargetKey,
  type HomeUnreadUserMentionItem,
} from "../../src-shared/session/session-user-mention.js";

/** 親 Main Session カード内で、同一 Auxiliary 会話の未読回答をまとめるセクション。 */
export type HomeMentionAuxiliaryGroup = {
  key: string;
  sessionId: string;
  incarnationId: string;
  chatTitle: string;
  latestCompletedAt: string;
  latestTurnId: number;
  items: HomeUnreadUserMentionItem[];
};

/** Mentions タブで親 Main Session ごとにまとめた未読メンションのカード。 */
export type HomeMentionParentGroup = {
  mainRole?: HomeUnreadUserMentionItem["mainRole"];
  key: string;
  mainSessionId: string;
  mainIncarnationId: string;
  parentTitle: string;
  characterName: string;
  characterIconPath: string;
  totalCount: number;
  latestCompletedAt: string;
  latestTurnId: number;
  mainItems: HomeUnreadUserMentionItem[];
  auxiliaryGroups: HomeMentionAuxiliaryGroup[];
};

/** 完了時刻降順（同着は turnId 降順）で 2 件の優先順を比較する。 */
function compareMentionRecency(
  left: { completedAt: string; turnId: number },
  right: { completedAt: string; turnId: number },
): number {
  return (
    right.completedAt.localeCompare(left.completedAt) ||
    right.turnId - left.turnId
  );
}

/** 未読メンション一覧を親 Main Session ごとに 1 カードへまとめ、完了時刻順で並べる。 */
export function buildHomeMentionGroups(
  items: readonly HomeUnreadUserMentionItem[],
  searchText = "",
): HomeMentionParentGroup[] {
  const query = searchText.trim().toLocaleLowerCase();
  const byParent = new Map<
    string,
    HomeMentionParentGroup & {
      hasMainMetadata: boolean;
      auxMap: Map<string, HomeMentionAuxiliaryGroup>;
    }
  >();

  const sorted = [...items].sort(compareMentionRecency);

  for (const item of sorted) {
    if (query) {
      const chatMatches = [
        item.chatTitle,
        item.parentSessionTitle ?? "",
        item.characterName,
        item.parentCharacterName ?? "",
        item.target.kind === "auxiliary" ? "auxiliary" : "main",
      ].some((value) => value.toLocaleLowerCase().includes(query));
      const itemMatches = item.preview.toLocaleLowerCase().includes(query);
      if (!chatMatches && !itemMatches) continue;
    }

    const mainSessionId =
      item.target.kind === "main"
        ? item.target.sessionId
        : item.target.mainSessionId;
    const mainIncarnationId =
      item.target.kind === "main"
        ? item.target.incarnationId
        : item.target.mainIncarnationId;
    const parentKey = `main:${mainSessionId}:${mainIncarnationId}`;

    let group = byParent.get(parentKey);
    if (!group) {
      const isMain = item.target.kind === "main";
      group = {
        mainRole: item.mainRole,
        key: parentKey,
        mainSessionId,
        mainIncarnationId,
        parentTitle: isMain
          ? item.chatTitle
          : item.parentSessionTitle || mainSessionId,
        characterName: isMain
          ? item.characterName
          : (item.parentCharacterName ?? item.characterName),
        characterIconPath: isMain
          ? item.characterIconPath
          : (item.parentCharacterIconPath ?? item.characterIconPath),
        totalCount: 0,
        latestCompletedAt: item.completedAt,
        latestTurnId: item.turnId,
        mainItems: [],
        auxiliaryGroups: [],
        hasMainMetadata: isMain,
        auxMap: new Map(),
      };
      byParent.set(parentKey, group);
    }

    if (item.target.kind === "main") {
      if (!group.hasMainMetadata) {
        group.parentTitle = item.chatTitle;
        group.mainRole = item.mainRole;
        group.characterName = item.characterName;
        group.characterIconPath = item.characterIconPath;
        group.hasMainMetadata = true;
      }
      group.mainItems.push(item);
    } else {
      const auxKey = userMentionTargetKey(item.target);
      let auxGroup = group.auxMap.get(auxKey);
      if (!auxGroup) {
        auxGroup = {
          key: auxKey,
          sessionId: item.target.sessionId,
          incarnationId: item.target.incarnationId,
          chatTitle: item.chatTitle,
          latestCompletedAt: item.completedAt,
          latestTurnId: item.turnId,
          items: [],
        };
        group.auxMap.set(auxKey, auxGroup);
        group.auxiliaryGroups.push(auxGroup);
      }
      auxGroup.items.push(item);
    }
    group.totalCount += 1;
  }

  return [...byParent.values()]
    .map(({ hasMainMetadata: _hasMain, auxMap: _auxMap, ...group }) => ({
      ...group,
      auxiliaryGroups: [...group.auxiliaryGroups].sort((left, right) =>
        compareMentionRecency(
          { completedAt: left.latestCompletedAt, turnId: left.latestTurnId },
          { completedAt: right.latestCompletedAt, turnId: right.latestTurnId },
        ),
      ),
    }))
    .sort((left, right) =>
      compareMentionRecency(
        { completedAt: left.latestCompletedAt, turnId: left.latestTurnId },
        { completedAt: right.latestCompletedAt, turnId: right.latestTurnId },
      ),
    );
}

/** Monitor の Session 名強調に使うため、未読メンションがある会話 ID の集合を取り出す。 */
export function collectUnreadMentionSessionIds(
  items: readonly HomeUnreadUserMentionItem[],
): ReadonlySet<string> {
  return new Set(items.map((item) => item.target.sessionId));
}
