import { z } from "zod";
import {
  sessionCommandSourceSchema,
  type SessionCommandResult,
} from "./session-command.js";
import { sessionTargetSchema } from "./session-target.js";

/** 一つの会話から読み込み済みの位置または正確な Turn ID を指定する。 */
export const sessionCommandChatReadSchema = z.strictObject({
  target: sessionTargetSchema,
  messageSeqs: z.array(z.number().int().nonnegative()),
  turnIds: z.array(sessionCommandSourceSchema.shape.turnId),
});

/** 会話に読み込んだ範囲を超えて実行履歴を列挙しない読み取り要求。 */
export type SessionCommandChatRead = z.infer<
  typeof sessionCommandChatReadSchema
>;

/** チャットに必要な配置と状態に限り、コマンド本文・ログ・パスを含めない。 */
export type SessionCommandChatExecution = Pick<
  SessionCommandResult,
  "executionId" | "state" | "exitCode"
> & {
  turnId: string;
  userMessageSeq: number | null;
  assistantMessageSeq: number | null;
};

/** Session Window が表示範囲の実行記録を読む IPC。 */
export const SESSION_COMMAND_CHAT_READ = "withmate:session:command-chat-read";
/** 最新状態の再取得を促すためのイベント。状態や本文は配信しない。 */
export const SESSION_COMMAND_CHAT_CHANGED =
  "withmate:session:command-chat-changed";

/** チャット表示から使う読み取り専用の契約。 */
export type SessionCommandChatApi = {
  /** 起点が指定範囲の Turn と一致する実行だけを読む。 */
  readSessionCommandChat(
    request: SessionCommandChatRead,
  ): Promise<SessionCommandChatExecution[]>;
  /** Window を所有する Main と、その Auxiliary に宛てた更新を購読する。 */
  onSessionCommandChatChanged(
    listener: (sessionId: string) => void,
  ): () => void;
};
