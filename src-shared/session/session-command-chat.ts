import { z } from "zod";
import { sessionCommandSourceSchema } from "./session-command.js";
import { sessionTargetSchema } from "./session-target.js";

/** 表示中の会話範囲と、まだ本文がない実行中の Turn を指定する。 */
export const commandAcceptanceReadSchema = z.strictObject({
  target: sessionTargetSchema,
  messageSeqs: z.array(z.number().int().nonnegative()),
  liveTurnId: sessionCommandSourceSchema.shape.turnId.optional(),
});

/** チャットで受付表示を読む範囲。 */
export type CommandAcceptanceRead = z.infer<typeof commandAcceptanceReadSchema>;

/** 実行ごとの受付位置と、引数を含まない表示名。 */
export type CommandAcceptanceAnchor = {
  turnId: string;
  userMessageSeq: number | null;
  assistantMessageSeq: number | null;
  executionId: string;
  commandLabel: string | null;
};

/** Session Window が表示範囲の受付の有無を読む IPC。 */
export const SESSION_COMMAND_ACCEPTANCES_READ =
  "withmate:session:command-acceptances-read";
/** 対象会話でコマンドの受付結果を確認できるようになったことを伝える。 */
export const SESSION_COMMAND_ACCEPTANCES_CHANGED =
  "withmate:session:command-acceptances-changed";

/** コマンドの実行管理とは独立した、受付表示の読み取りと購読。 */
export type SessionCommandChatApi = {
  /** 表示範囲に含まれ、実際の受付記録がある Turn だけを返す。 */
  readSessionCommandAcceptances(
    request: CommandAcceptanceRead,
  ): Promise<CommandAcceptanceAnchor[]>;
  /** 現在の Window が表示できる会話の受付通知を購読する。 */
  onSessionCommandAcceptancesChanged(
    listener: (sessionId: string) => void,
  ): () => void;
};
