import { z } from "zod";
import { sessionTargetSchema } from "../session/session-target.js";

/** Session の会話に保存する Local PR 操作の種類。 */
export type LocalPrChatAction =
  | "created"
  | "resubmitted"
  | "description_updated"
  | "commented"
  | "replied"
  | "merged"
  | "closed";

/** 現在の PR 状態ではなく、実行元 Turn で確定した操作への入口。 */
export type LocalPrChatLink = {
  id: number;
  prId: string;
  title: string;
  action: LocalPrChatAction;
  turnId: string;
  userMessageSeq: number | null;
  assistantMessageSeq: number | null;
};

/** 表示する会話と、読み込んだメッセージまたは実行中の Turn を指定する。 */
export const localPrChatReadSchema = z
  .object({
    target: sessionTargetSchema,
    messageSeqs: z.array(z.number().int().nonnegative()),
    liveTurnId: z.string().optional(),
  })
  .strict();

/** Session の PR リンクを取得する IPC の入力。 */
export type LocalPrChatRead = z.infer<typeof localPrChatReadSchema>;

/** 会話の PR リンクを読む IPC チャンネル。 */
export const SESSION_LOCAL_PR_LINKS = "withmate:session:local-pr-links";
/** Session Window から指定 PR を開く IPC チャンネル。 */
export const SESSION_LOCAL_PR_OPEN = "withmate:session:local-pr-open";
/** その会話で新しい PR リンクが保存されたことを知らせる IPC チャンネル。 */
export const SESSION_LOCAL_PR_CHANGED = "withmate:session:local-pr-changed";

/** Session renderer が使う、会話の PR リンクの取得と遷移。 */
export type LocalPrChatApi = {
  /** 表示する範囲に結び付く保存済みの操作を取得する。 */
  readSessionLocalPrLinks(request: LocalPrChatRead): Promise<LocalPrChatLink[]>;
  /** 指定の PR を共通の PR Window で開く。 */
  openSessionLocalPr(ownerSessionId: string, prId: string): Promise<void>;
  /** 現在の Window が所有する会話の保存通知を購読する。 */
  onSessionLocalPrChanged(listener: (sessionId: string) => void): () => void;
};
