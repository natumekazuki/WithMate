import {
  projectAuxiliarySessionSummary,
  type AuxiliarySession,
} from "../../src-shared/auxiliary/auxiliary-session-state.js";
import type { ConversationPage } from "../../src-shared/session/conversation-page.js";
import {
  getSessionIncarnationId,
  type Message,
  type Session,
  type SessionSummary,
} from "../../src-shared/session/session-state.js";
import type { SessionTarget } from "../../src-shared/session/session-target.js";
import type { SessionTurnTerminalCommit } from "./session-turn-terminal-commit.js";
import {
  formatUserMentionPreview,
  userMentionItemKey,
  type HomeUnreadUserMentionItem,
  type OpenUserMentionRequest,
  type UnreadSessionUserMention,
  type UserMentionsChangedEvent,
} from "../../src-shared/session/session-user-mention.js";

/** 成功確定したユーザーメンションを未読集合へ登録するための入力。 */
export type RecordUnreadUserMentionInput = {
  target: SessionTarget;
  turnId: number;
  assistantMessageSeq: number;
  completedAt: string;
  assistantText: string;
};

/** Main プロセスのメモリ上に保持する、未読メンション 1 件分の状態。 */
export type StoredUnreadUserMention = {
  target: SessionTarget;
  turnId: number;
  assistantMessageSeq: number;
  completedAt: string;
  preview: string;
};

/** 削除または整理する対象。incarnationId を指定するとその世代だけを対象にする。 */
export type UserMentionPurgeTarget = {
  kind?: "main" | "auxiliary";
  sessionId: string;
  incarnationId?: string;
};

/** 成功確定したユーザーメンション付き最終回答を、Main プロセスのメモリだけで未読管理する。 */
export class SessionUserMentionService {
  private readonly mentions = new Map<string, StoredUnreadUserMention>();

  /** 未読集合の変化をウィンドウへ配信するための通知処理を受け取る。 */
  constructor(
    private readonly onChanged: (event: UserMentionsChangedEvent) => void,
  ) {}

  /** 成功確定したメンション付き最終回答を未読として登録し、空・空白本文や重複を除いて新規追加時のみ変化を通知する。 */
  recordMention(input: RecordUnreadUserMentionInput): boolean {
    const preview = formatUserMentionPreview(input.assistantText);
    if (!preview) return false;
    const key = userMentionItemKey(input.target, input.turnId);
    if (this.mentions.has(key)) return false;
    this.mentions.set(key, {
      target: { ...input.target },
      turnId: input.turnId,
      assistantMessageSeq: input.assistantMessageSeq,
      completedAt: input.completedAt,
      preview,
    });
    this.onChanged({ sessionIds: [input.target.sessionId] });
    return true;
  }

  /** 現在メモリ上にある全未読メンションを新しい順のコピーで返す。 */
  listAll(): StoredUnreadUserMention[] {
    return [...this.mentions.values()]
      .sort(
        (left, right) =>
          right.completedAt.localeCompare(left.completedAt) ||
          right.turnId - left.turnId,
      )
      .map((entry) => ({
        ...entry,
        target: { ...entry.target },
      }));
  }

  /** 指定した会話の未読メンションだけを返す。incarnationId があればその世代に限定する。 */
  listForSession(
    sessionId: string,
    incarnationId?: string,
  ): UnreadSessionUserMention[] {
    const items: UnreadSessionUserMention[] = [];
    for (const entry of this.mentions.values()) {
      if (entry.target.sessionId !== sessionId) continue;
      if (
        incarnationId !== undefined &&
        entry.target.incarnationId !== incarnationId
      )
        continue;
      items.push({
        sessionId: entry.target.sessionId,
        incarnationId: entry.target.incarnationId,
        turnId: entry.turnId,
        assistantMessageSeq: entry.assistantMessageSeq,
      });
    }
    return items.sort((left, right) => left.turnId - right.turnId);
  }

  /** 会話 ID・世代・Turn ID がすべて一致する未読メンションを 1 件だけ既読にして消す。 */
  markRead(sessionId: string, incarnationId: string, turnId: number): boolean {
    for (const [key, entry] of this.mentions) {
      if (
        entry.target.sessionId === sessionId &&
        entry.target.incarnationId === incarnationId &&
        entry.turnId === turnId
      ) {
        this.mentions.delete(key);
        this.onChanged({ sessionIds: [sessionId] });
        return true;
      }
    }
    return false;
  }

  /** 同一世代の履歴照合で保存応答の欠落が確定した未読 1 件だけを孤児として整理する（既読とは区別）。 */
  purgeOrphanMention(input: {
    target: SessionTarget;
    turnId: number;
    assistantMessageSeq: number;
  }): boolean {
    const key = userMentionItemKey(input.target, input.turnId);
    const entry = this.mentions.get(key);
    if (!entry) return false;
    if (
      entry.turnId !== input.turnId ||
      entry.assistantMessageSeq !== input.assistantMessageSeq ||
      entry.target.kind !== input.target.kind ||
      entry.target.sessionId !== input.target.sessionId ||
      entry.target.incarnationId !== input.target.incarnationId
    ) {
      return false;
    }
    if (
      entry.target.kind === "auxiliary" &&
      input.target.kind === "auxiliary" &&
      (entry.target.mainSessionId !== input.target.mainSessionId ||
        entry.target.mainIncarnationId !== input.target.mainIncarnationId)
    ) {
      return false;
    }
    this.mentions.delete(key);
    this.onChanged({ sessionIds: [entry.target.sessionId] });
    return true;
  }

  /** 削除された Main または Auxiliary の該当世代に属する未読メンションだけを整理する。 */
  purgeTargets(targets: readonly UserMentionPurgeTarget[]): boolean {
    if (targets.length === 0 || this.mentions.size === 0) return false;
    const removedSessionIds = new Set<string>();
    for (const [key, entry] of this.mentions) {
      const matched = targets.some((target) => {
        if (entry.target.kind === "main") {
          if (target.kind === "auxiliary") return false;
          if (entry.target.sessionId !== target.sessionId) return false;
          return (
            target.incarnationId === undefined ||
            entry.target.incarnationId === target.incarnationId
          );
        }
        if (
          target.kind !== "main" &&
          entry.target.sessionId === target.sessionId
        ) {
          return (
            target.incarnationId === undefined ||
            entry.target.incarnationId === target.incarnationId
          );
        }
        if (
          target.kind !== "auxiliary" &&
          entry.target.mainSessionId === target.sessionId
        ) {
          return (
            target.incarnationId === undefined ||
            entry.target.mainIncarnationId === target.incarnationId
          );
        }
        return false;
      });
      if (matched) {
        this.mentions.delete(key);
        removedSessionIds.add(entry.target.sessionId);
      }
    }
    if (removedSessionIds.size === 0) return false;
    this.onChanged({ sessionIds: [...removedSessionIds] });
    return true;
  }

  /** 同一 ID の別世代が作成・置換されたときに、古い世代の未読メンションだけを整理する。 */
  purgeStaleIncarnation(target: {
    kind: "main" | "auxiliary";
    sessionId: string;
    incarnationId: string;
  }): boolean {
    if (this.mentions.size === 0) return false;
    const removedSessionIds = new Set<string>();
    for (const [key, entry] of this.mentions) {
      let stale = false;
      if (target.kind === "main") {
        if (
          entry.target.kind === "main" &&
          entry.target.sessionId === target.sessionId &&
          entry.target.incarnationId !== target.incarnationId
        ) {
          stale = true;
        } else if (
          entry.target.kind === "auxiliary" &&
          entry.target.mainSessionId === target.sessionId &&
          entry.target.mainIncarnationId !== target.incarnationId
        ) {
          stale = true;
        }
      } else if (
        entry.target.kind === "auxiliary" &&
        entry.target.sessionId === target.sessionId &&
        entry.target.incarnationId !== target.incarnationId
      ) {
        stale = true;
      }
      if (stale) {
        this.mentions.delete(key);
        removedSessionIds.add(entry.target.sessionId);
      }
    }
    if (removedSessionIds.size === 0) return false;
    this.onChanged({ sessionIds: [...removedSessionIds] });
    return true;
  }

  /** 残存する Main 世代の集合に含まれない未読メンションを一括で整理する。 */
  retainMainIncarnations(
    activeMainIncarnations: ReadonlyMap<string, string>,
  ): boolean {
    if (this.mentions.size === 0) return false;
    const removedSessionIds = new Set<string>();
    for (const [key, entry] of this.mentions) {
      const mainId =
        entry.target.kind === "main"
          ? entry.target.sessionId
          : entry.target.mainSessionId;
      const mainIncarnation =
        entry.target.kind === "main"
          ? entry.target.incarnationId
          : entry.target.mainIncarnationId;
      if (activeMainIncarnations.get(mainId) !== mainIncarnation) {
        this.mentions.delete(key);
        removedSessionIds.add(entry.target.sessionId);
      }
    }
    if (removedSessionIds.size === 0) return false;
    this.onChanged({ sessionIds: [...removedSessionIds] });
    return true;
  }

  /** すべての未読メンションを破棄する。DB 再作成など開いた画面へ反映が必要な場合だけ通知する。 */
  clear(notify = false): void {
    const hadEntries = this.mentions.size > 0;
    this.mentions.clear();
    if (notify && hadEntries) this.onChanged({});
  }
}

/** 未読メンション一覧へ表示メタデータを付与し、削除や世代変化を照合するための読み取り口。 */
export type ResolveHomeUnreadUserMentionsDeps = {
  /** 指定 Main Session の保存済み要約を取得する。 */
  getSessionSummary(sessionId: string): Promise<SessionSummary | null>;
  /** 指定 Auxiliary Session の保存済みメタデータを取得する。 */
  getAuxiliarySessionMetadata(
    auxiliarySessionId: string,
  ): Promise<AuxiliarySession | null>;
  /** 指定 Auxiliary が管理 Subagent であれば呼出元を返す。通常 Auxiliary は null。 */
  getManagedSubagentCaller?(auxiliarySessionId: string): Promise<unknown>;
};

/** 現在のストレージと世代照合しながら表示用一覧を組み立て、失効した世代はメモリから整理する。 */
export async function resolveHomeUnreadUserMentions(
  service: SessionUserMentionService,
  deps: ResolveHomeUnreadUserMentionsDeps,
): Promise<HomeUnreadUserMentionItem[]> {
  const stored = service.listAll();
  if (stored.length === 0) return [];

  const mainCache = new Map<string, Promise<SessionSummary | null>>();
  const auxCache = new Map<string, Promise<AuxiliarySession | null>>();
  const managedCache = new Map<string, Promise<unknown>>();
  /** 同一 Main の要約読み取りを 1 回の解決内で共有する。 */
  const readMain = (sessionId: string) => {
    let pending = mainCache.get(sessionId);
    if (!pending) {
      pending = deps.getSessionSummary(sessionId);
      mainCache.set(sessionId, pending);
    }
    return pending;
  };
  /** 同一 Auxiliary のメタデータ読み取りを 1 回の解決内で共有する。 */
  const readAux = (auxiliarySessionId: string) => {
    let pending = auxCache.get(auxiliarySessionId);
    if (!pending) {
      pending = deps.getAuxiliarySessionMetadata(auxiliarySessionId);
      auxCache.set(auxiliarySessionId, pending);
    }
    return pending;
  };
  /** 同一 Auxiliary が管理 Subagent かどうかの照会を 1 回の解決内で共有する。 */
  const readManagedCaller = (auxiliarySessionId: string) => {
    if (!deps.getManagedSubagentCaller) return Promise.resolve(null);
    let pending = managedCache.get(auxiliarySessionId);
    if (!pending) {
      pending = deps.getManagedSubagentCaller(auxiliarySessionId);
      managedCache.set(auxiliarySessionId, pending);
    }
    return pending;
  };

  const staleTargets: UserMentionPurgeTarget[] = [];
  const resolved: HomeUnreadUserMentionItem[] = [];

  for (const entry of stored) {
    if (entry.target.kind === "main") {
      const summary = await readMain(entry.target.sessionId);
      if (
        !summary ||
        summary.sessionKind !== "default" ||
        getSessionIncarnationId(summary) !== entry.target.incarnationId
      ) {
        staleTargets.push({
          kind: "main",
          sessionId: entry.target.sessionId,
          incarnationId: entry.target.incarnationId,
        });
        continue;
      }
      resolved.push({
        mainRole: summary.sessionRole,
        target: entry.target,
        turnId: entry.turnId,
        assistantMessageSeq: entry.assistantMessageSeq,
        completedAt: entry.completedAt,
        preview: entry.preview,
        chatTitle: summary.taskTitle.trim() || summary.id,
        characterName: summary.character,
        characterIconPath: summary.characterIconPath,
      });
      continue;
    }

    const [auxiliary, parent, managedCaller] = await Promise.all([
      readAux(entry.target.sessionId),
      readMain(entry.target.mainSessionId),
      readManagedCaller(entry.target.sessionId),
    ]);
    if (
      !auxiliary ||
      !parent ||
      parent.sessionKind !== "default" ||
      managedCaller ||
      auxiliary.createdAt !== entry.target.incarnationId ||
      auxiliary.parentSessionId !== entry.target.mainSessionId ||
      getSessionIncarnationId(parent) !== entry.target.mainIncarnationId
    ) {
      staleTargets.push({
        kind: "auxiliary",
        sessionId: entry.target.sessionId,
        incarnationId: entry.target.incarnationId,
      });
      continue;
    }
    const characterName =
      auxiliary.characterRuntimeSnapshot?.name?.trim() || parent.character;
    const characterIconPath =
      auxiliary.characterIconPath ||
      auxiliary.characterRuntimeSnapshot?.iconFilePath ||
      parent.characterIconPath;
    const fallbackPreview =
      projectAuxiliarySessionSummary(auxiliary).preview?.trim() ?? "";
    resolved.push({
      mainRole: parent.sessionRole,
      target: entry.target,
      turnId: entry.turnId,
      assistantMessageSeq: entry.assistantMessageSeq,
      completedAt: entry.completedAt,
      preview: entry.preview,
      chatTitle: auxiliary.title.trim() || fallbackPreview || "Auxiliary",
      characterName,
      characterIconPath,
      parentSessionTitle: parent.taskTitle.trim() || parent.id,
      parentCharacterName: parent.character,
      parentCharacterIconPath: parent.characterIconPath,
    });
  }

  if (staleTargets.length > 0) {
    service.purgeTargets(staleTargets);
  }
  return resolved;
}

/** Main の成功確定したメンション付き最終回答を、既にある保存結果だけで未読登録する。 */
export function recordCompletedMainUserMention(
  service: SessionUserMentionService,
  persisted: Session,
  terminalCommit: SessionTurnTerminalCommit,
  finalMessage: Message | undefined,
): boolean {
  if (
    terminalCommit.phase !== "completed" ||
    persisted.sessionKind !== "default" ||
    finalMessage?.role !== "assistant" ||
    finalMessage.mentionsUser !== true ||
    !finalMessage.text.trim()
  ) {
    return false;
  }
  return service.recordMention({
    target: {
      kind: "main",
      sessionId: persisted.id,
      incarnationId: getSessionIncarnationId(persisted),
    },
    turnId: terminalCommit.turnId,
    assistantMessageSeq: terminalCommit.assistantMessageSeq,
    completedAt: terminalCommit.completedAt,
    assistantText: finalMessage.text,
  });
}

/** メンション遷移先の実在・世代一致・保存応答本文を検証するための読み取り口。 */
export type VerifyOpenUserMentionTargetDeps =
  ResolveHomeUnreadUserMentionsDeps & {
    /** 指定 Main 会話の該当位置を含む履歴ページを取得する。 */
    getMainConversationPage(
      sessionId: string,
      messageIndex: number,
    ): Promise<ConversationPage | null | undefined>;
    /** 指定 Auxiliary 会話の該当位置を含む履歴ページを取得する。 */
    getAuxiliaryConversationPage(
      auxiliarySessionId: string,
      messageIndex: number,
    ): Promise<ConversationPage | null | undefined>;
  };

/** 遷移先の実在・現行世代・保存済み応答本文を検証し、開く親 Main Session ID を返す。 */
export async function verifyOpenUserMentionTarget(
  service: SessionUserMentionService,
  request: OpenUserMentionRequest,
  deps: VerifyOpenUserMentionTargetDeps,
): Promise<{ parentSessionId: string }> {
  if (request.target.kind === "main") {
    const summary = await deps.getSessionSummary(request.target.sessionId);
    if (
      !summary ||
      summary.sessionKind !== "default" ||
      getSessionIncarnationId(summary) !== request.target.incarnationId
    ) {
      throw new Error("The mentioned Main Session was replaced or deleted.");
    }
    const page = await deps.getMainConversationPage(
      request.target.sessionId,
      request.assistantMessageSeq,
    );
    if (!page || page.incarnationId !== request.target.incarnationId) {
      throw new Error(
        "The mentioned reply could not be verified in saved history.",
      );
    }
    const message = page.messages.find(
      (entry) => entry.historyIndex === request.assistantMessageSeq,
    );
    if (!message || message.role !== "assistant") {
      service.purgeOrphanMention({
        target: request.target,
        turnId: request.turnId,
        assistantMessageSeq: request.assistantMessageSeq,
      });
      throw new Error(
        "The mentioned reply could not be found in saved history.",
      );
    }
    if (!message.text.trim()) {
      throw new Error("The mentioned reply has no readable body.");
    }
    return { parentSessionId: summary.id };
  }

  const [auxiliary, parent, managedCaller] = await Promise.all([
    deps.getAuxiliarySessionMetadata(request.target.sessionId),
    deps.getSessionSummary(request.target.mainSessionId),
    deps.getManagedSubagentCaller
      ? deps.getManagedSubagentCaller(request.target.sessionId)
      : Promise.resolve(null),
  ]);
  if (
    !auxiliary ||
    !parent ||
    parent.sessionKind !== "default" ||
    managedCaller ||
    auxiliary.createdAt !== request.target.incarnationId ||
    auxiliary.parentSessionId !== request.target.mainSessionId ||
    getSessionIncarnationId(parent) !== request.target.mainIncarnationId
  ) {
    throw new Error("The mentioned Auxiliary Session was replaced or deleted.");
  }
  const page = await deps.getAuxiliaryConversationPage(
    request.target.sessionId,
    request.assistantMessageSeq,
  );
  if (!page || page.incarnationId !== request.target.incarnationId) {
    throw new Error(
      "The mentioned reply could not be verified in saved history.",
    );
  }
  const message = page.messages.find(
    (entry) => entry.historyIndex === request.assistantMessageSeq,
  );
  if (!message || message.role !== "assistant") {
    service.purgeOrphanMention({
      target: request.target,
      turnId: request.turnId,
      assistantMessageSeq: request.assistantMessageSeq,
    });
    throw new Error("The mentioned reply could not be found in saved history.");
  }
  if (!message.text.trim()) {
    throw new Error("The mentioned reply has no readable body.");
  }
  return { parentSessionId: parent.id };
}
