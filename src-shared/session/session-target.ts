import { z } from "zod";

const id = z.string().trim().min(1).max(256);
/** Mainを指定するには、保存IDとその個体を識別するincarnation IDを両方要求する。 */
export const mainSessionTargetSchema = z
  .object({ kind: z.literal("main"), sessionId: id, incarnationId: id })
  .strict();
/** Auxiliary は自身と所属 Main の個体を指定する。 */
export const auxiliarySessionTargetSchema = z
  .object({
    kind: z.literal("auxiliary"),
    sessionId: id,
    incarnationId: id,
    mainSessionId: id,
    mainIncarnationId: id,
  })
  .strict();
/** MainとAuxiliaryを区別し、Auxiliaryには所属するMainの個体も要求する。 */
export const sessionTargetSchema = z.discriminatedUnion("kind", [
  mainSessionTargetSchema,
  auxiliarySessionTargetSchema,
]);
/** 保存IDだけでは区別できない再作成を考慮したSession操作の宛先。 */
export type SessionTarget = z.infer<typeof sessionTargetSchema>;
/** Auxiliaryを対象にできない操作が受け付けるMain専用の宛先。 */
export type MainSessionTarget = z.infer<typeof mainSessionTargetSchema>;
/** null は初期フレームを選び、Main の指定は特定の直接の相手を選ぶ。ALL はスレッドではない。 */
export const mainConversationThreadSchema = mainSessionTargetSchema.nullable();

/** ファイルと所属を所有する Main の ID。通常 Auxiliary は親 Main の領域を使う。 */
export function sessionTargetMainId(target: SessionTarget): string {
  return target.kind === "main" ? target.sessionId : target.mainSessionId;
}

/** Sessionと所属Mainの個体も区別できるよう、種別ごとの識別情報を配列で直列化する。 */
export function conversationPeerKey(target: SessionTarget): string {
  return JSON.stringify(
    target.kind === "main"
      ? [target.kind, target.sessionId, target.incarnationId]
      : [
          target.kind,
          target.sessionId,
          target.incarnationId,
          target.mainSessionId,
          target.mainIncarnationId,
        ],
  );
}
