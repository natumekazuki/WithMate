import { z } from "zod";
import { sessionTargetSchema, type SessionTarget } from "./session-target.js";

/** Home が未読メンション一覧を取得する IPC チャンネル。 */
export const SESSION_USER_MENTIONS_LIST_CHANNEL =
  "withmate:session-user-mentions:list";
/** Session ウィンドウが対象会話の未読メンション一覧を取得する IPC チャンネル。 */
export const SESSION_USER_MENTIONS_LIST_FOR_SESSION_CHANNEL =
  "withmate:session-user-mentions:list-for-session";
/** Session ウィンドウが可視確認済みのメンション回答を既読にする IPC チャンネル。 */
export const SESSION_USER_MENTIONS_MARK_READ_CHANNEL =
  "withmate:session-user-mentions:mark-read";
/** Home の Mentions 一覧から対象の会話ウィンドウと返信位置を開く IPC チャンネル。 */
export const SESSION_USER_MENTIONS_OPEN_CHANNEL =
  "withmate:session-user-mentions:open";
/** Session ウィンドウが未処理のメンション遷移要求を回収する IPC チャンネル。 */
export const SESSION_USER_MENTIONS_PENDING_NAVIGATION_CHANNEL =
  "withmate:session-user-mentions:pending-navigation";
/** Session ウィンドウが受理したメンション遷移要求を確認応答する IPC チャンネル。 */
export const SESSION_USER_MENTIONS_ACK_NAVIGATION_CHANNEL =
  "withmate:session-user-mentions:ack-navigation";
/** 未読メンションの増減を各ウィンドウへ伝える通知イベント。 */
export const SESSION_USER_MENTIONS_CHANGED_EVENT =
  "withmate:session-user-mentions:changed";
/** 対象の Session ウィンドウへメンション返信への移動を伝える通知イベント。 */
export const SESSION_USER_MENTIONS_NAVIGATE_EVENT =
  "withmate:session-user-mentions:navigate";

const positiveSafeIntSchema = z.number().int().positive();
const nonNegativeSafeIntSchema = z.number().int().nonnegative();

/** Home の Mentions から特定の未読返信へ移動するための要求スキーマ。 */
export const openUserMentionRequestSchema = z
  .object({
    target: sessionTargetSchema,
    turnId: positiveSafeIntSchema,
    assistantMessageSeq: nonNegativeSafeIntSchema,
  })
  .strict();

/** Home の Mentions から特定の未読返信へ移動するための要求。 */
export type OpenUserMentionRequest = z.infer<
  typeof openUserMentionRequestSchema
>;

/** 未読メンションの変化を通知するイベント。sessionIds が空または省略なら全体更新を示す。 */
export type UserMentionsChangedEvent = {
  sessionIds?: string[];
};

/** Session ウィンドウの可視監視で使う、単一会話内の未読メンション情報。 */
export type UnreadSessionUserMention = {
  sessionId: string;
  incarnationId: string;
  turnId: number;
  assistantMessageSeq: number;
};

/** Home の Mentions タブと Monitor 強調で使う、表示メタデータ付きの未読メンション情報。 */
export type HomeUnreadUserMentionItem = {
  mainRole?: import("./session-role.js").SessionRole;
  target: SessionTarget;
  turnId: number;
  assistantMessageSeq: number;
  completedAt: string;
  preview: string;
  chatTitle: string;
  characterName: string;
  characterIconPath: string;
  parentSessionTitle?: string;
  parentCharacterName?: string;
  parentCharacterIconPath?: string;
};

/** Home と Session ウィンドウが未読メンションの参照・既読・遷移に使う API 契約。 */
export type SessionUserMentionWindowApi = {
  /** 現在の未読メンション一覧を表示メタデータ付きで取得する。 */
  listUnreadUserMentions(): Promise<HomeUnreadUserMentionItem[]>;
  /** 指定した会話の未読メンション一覧を取得する。 */
  getSessionUnreadUserMentions(
    sessionId: string,
  ): Promise<UnreadSessionUserMention[]>;
  /** フォーカス中の画面で確定本文が見えたメンション回答を 1 件既読にする。 */
  markSessionUserMentionRead(
    sessionId: string,
    incarnationId: string,
    turnId: number,
  ): Promise<boolean>;
  /** Home の Mentions から対象会話を開き、該当する返信への移動を予約する。 */
  openUserMention(request: OpenUserMentionRequest): Promise<void>;
  /** 未読メンション一覧の変化通知を購読する。 */
  subscribeUserMentionsChanged(
    listener: (event?: UserMentionsChangedEvent) => void,
  ): () => void;
  /** Session ウィンドウが Mentions からの返信移動要求を受け取る。 */
  subscribeOpenUserMention(
    listener: (request: OpenUserMentionRequest) => void,
  ): () => void;
};

/** SessionTarget の世代を含めた一意キーを作る。 */
export function userMentionTargetKey(target: SessionTarget): string {
  return target.kind === "main"
    ? `main:${target.sessionId}:${target.incarnationId}`
    : `auxiliary:${target.mainSessionId}:${target.mainIncarnationId}:${target.sessionId}:${target.incarnationId}`;
}

/** 同一チャット内の個別メンション回答を識別する一意キーを作る。 */
export function userMentionItemKey(
  target: SessionTarget,
  turnId: number,
): string {
  return `${userMentionTargetKey(target)}:${turnId}`;
}

/** 回答本文から一覧表示用の短い 1 行抜粋を作る。 */
export function formatUserMentionPreview(
  text: string,
  maxLength = 180,
): string {
  const collapsed = text.replace(/\s+/g, " ").trim();
  if (!collapsed) return "";
  if (collapsed.length <= maxLength) return collapsed;
  return `${collapsed.slice(0, Math.max(1, maxLength - 1)).trimEnd()}…`;
}
