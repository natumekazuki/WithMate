import { z } from "zod";

/** 会話名や行を操作したとき、保存世代とメニューを出す座標だけを伝える。 */
export const sessionShareMenuRequestSchema = z.strictObject({
  target: z.strictObject({
    kind: z.literal("session"),
    sessionKind: z.enum(["main", "auxiliary", "managed"]),
    sessionId: z.string().min(1),
    incarnationId: z.string().min(1),
  }),
  point: z.strictObject({
    x: z.number().int().nonnegative(),
    y: z.number().int().nonnegative(),
  }),
});

/** Session のコピー用メニューの要求。 */
export type SessionShareMenuRequest = z.infer<
  typeof sessionShareMenuRequestSchema
>;

/** 保存済み Session の共有メニューを、操作したアプリ文書から要求する。 */
export const WITHMATE_SHOW_SESSION_SHARE_MENU_CHANNEL =
  "withmate:show-session-share-menu";
