import { z } from "zod";

/** 提出コミットの定義と、検証に失敗した場合の理由。 */
export const localPrCiDefinitionSchema = z.strictObject({
  state: z.enum(["unconfigured", "invalid", "unavailable", "valid"]),
  source: z.string().nullable(),
  error: z.string().nullable(),
});

/** 開始時に固定した定義と、Main が確認した実行結果。 */
export const localPrCiRunSchema = z.strictObject({
  id: z.uuid(),
  headCommit: z.string().regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u),
  state: z.enum([
    "running",
    "stopping",
    "succeeded",
    "failed",
    "canceled",
    "timed_out",
    "interrupted",
  ]),
  startedAt: z.string(),
  endedAt: z.string().nullable(),
  source: z.string(),
  shell: z.enum(["cmd", "sh"]),
  timeoutSeconds: z.number().int().positive(),
  exitCode: z.number().int().nullable(),
  error: z.string().nullable(),
});

/** 取得サイズの上限は GUI・CLI・MCP で共通。 */
export const localPrCiLogLimit = 16 * 1024;

/** 検証結果は Git の読み取り結果を示す。実行許可は別に扱う。 */
export type LocalPrCiDefinition = z.infer<typeof localPrCiDefinitionSchema>;
/** ログは実行 ID で別に参照する。 */
export type LocalPrCiRun = z.infer<typeof localPrCiRunSchema>;

/** 作成元 Session への完了入力に含める、保存済み実行の参照と結果。 */
export type LocalPrCiCompletion = {
  prId: string;
  version: number;
  runId: string;
  state: LocalPrCiRun["state"];
};
