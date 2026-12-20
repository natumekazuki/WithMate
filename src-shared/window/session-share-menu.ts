import { z } from "zod";
import { coordinationIdentitySchema } from "../coordination/coordination-contract.js";
import { scheduleOpenLinkTargetSchema } from "./withmate-open-link.js";
import type { SessionMonitorContextMenuResult } from "./withmate-window-types.js";

const menuPoint = z.strictObject({
  x: z.number().int().nonnegative(),
  y: z.number().int().nonnegative(),
});

/** 会話名や行を操作したとき、保存世代とメニューを出す座標だけを伝える。 */
export const sessionShareMenuRequestSchema = z.strictObject({
  target: z.strictObject({
    kind: z.literal("session"),
    sessionKind: z.enum(["main", "auxiliary", "managed"]),
    sessionId: z.string().min(1),
    incarnationId: z.string().min(1),
  }),
  point: menuPoint,
});

/** Session のコピー用メニューの要求。 */
export type SessionShareMenuRequest = z.infer<
  typeof sessionShareMenuRequestSchema
>;

/** コピーを確定するまで、名前や行で選んだ保存世代を照合する。 */
export type SessionShareMenuTarget = SessionShareMenuRequest["target"];

/** 新規起動に渡せる作業場所だけを、複製元の識別情報から切り離す。 */
export type SessionWorkLocation = {
  workspace: { kind: "directory"; path: string } | { kind: "session-folder" };
  additionalDirectories: string[];
};

/** Home の作業場所の選択と、既存の共有操作の結果を区別する。 */
export type SessionShareMenuResult =
  | SessionMonitorContextMenuResult
  | { status: "use-work-location"; location: SessionWorkLocation };

/** 保存済み Session の共有メニューを、操作したアプリ文書から要求する。 */
export const WITHMATE_SHOW_SESSION_SHARE_MENU_CHANNEL =
  "withmate:show-session-share-menu";

/** 相談名や行を操作したときに、保存された相談IDと起票元を伝える。 */
export const coordinationShareMenuRequestSchema = z.strictObject({
  target: z.strictObject({
    kind: z.literal("coordination"),
    id: z.string().uuid(),
    initiator: coordinationIdentitySchema,
  }),
  point: menuPoint,
});

/** 相談のコピー用メニューの要求。 */
export type CoordinationShareMenuRequest = z.infer<
  typeof coordinationShareMenuRequestSchema
>;

/** 保存済み相談の共有メニューを要求する。 */
export const WITHMATE_SHOW_COORDINATION_SHARE_MENU_CHANNEL =
  "withmate:show-coordination-share-menu";

/** 予約の保存IDとその対象に紐づく共有操作。 */
export const scheduleShareMenuRequestSchema = z.strictObject({
  target: scheduleOpenLinkTargetSchema,
  point: menuPoint,
});

/** Home の予約のコピー用メニュー要求。 */
export type ScheduleShareMenuRequest = z.infer<
  typeof scheduleShareMenuRequestSchema
>;

/** 保存済み予約の共有メニューを要求する。 */
export const WITHMATE_SHOW_SCHEDULE_SHARE_MENU_CHANNEL =
  "withmate:show-schedule-share-menu";
