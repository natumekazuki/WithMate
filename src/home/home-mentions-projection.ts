import {
  userMentionTargetKey,
  type HomeUnreadUserMentionItem,
} from "../../src-shared/session/session-user-mention.js";
import type { SessionTarget } from "../../src-shared/session/session-target.js";

/** Mentions タブでチャット別にまとめた未読メンションのグループ。 */
export type HomeMentionChatGroup = {
  key: string;
  target: SessionTarget;
  chatTitle: string;
  parentSessionTitle?: string;
  characterName: string;
  characterIconPath: string;
  latestCompletedAt: string;
  latestTurnId: number;
  items: HomeUnreadUserMentionItem[];
};

/** 未読メンション一覧を新しい順に揃え、チャット別にグループ化する。検索語があればチャット名・抜粋で絞り込む。 */
export function buildHomeMentionGroups(
  items: readonly HomeUnreadUserMentionItem[],
  searchText = "",
): HomeMentionChatGroup[] {
  const query = searchText.trim().toLocaleLowerCase();
  const byChat = new Map<string, HomeMentionChatGroup>();

  const sorted = [...items].sort(
    (left, right) =>
      right.completedAt.localeCompare(left.completedAt) ||
      right.turnId - left.turnId,
  );

  for (const item of sorted) {
    if (query) {
      const chatMatches = [
        item.chatTitle,
        item.parentSessionTitle ?? "",
        item.characterName,
        item.target.kind === "auxiliary" ? "auxiliary" : "main",
      ].some((value) => value.toLocaleLowerCase().includes(query));
      const itemMatches = item.preview.toLocaleLowerCase().includes(query);
      if (!chatMatches && !itemMatches) continue;
    }

    const key = userMentionTargetKey(item.target);
    const existing = byChat.get(key);
    if (existing) {
      existing.items.push(item);
      continue;
    }
    byChat.set(key, {
      key,
      target: item.target,
      chatTitle: item.chatTitle,
      ...(item.parentSessionTitle
        ? { parentSessionTitle: item.parentSessionTitle }
        : {}),
      characterName: item.characterName,
      characterIconPath: item.characterIconPath,
      latestCompletedAt: item.completedAt,
      latestTurnId: item.turnId,
      items: [item],
    });
  }

  return [...byChat.values()].sort(
    (left, right) =>
      right.latestCompletedAt.localeCompare(left.latestCompletedAt) ||
      right.latestTurnId - left.latestTurnId,
  );
}

/** Monitor の Session 名強調に使うため、未読メンションがある会話 ID の集合を取り出す。 */
export function collectUnreadMentionSessionIds(
  items: readonly HomeUnreadUserMentionItem[],
): ReadonlySet<string> {
  return new Set(items.map((item) => item.target.sessionId));
}
