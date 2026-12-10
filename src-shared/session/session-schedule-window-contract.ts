import { z } from "zod";
import {
  sessionScheduleRequestSchemas,
  type SessionScheduleChangeEvent,
  type SessionScheduleOperation,
  type SessionScheduleRequest,
  type SessionScheduleResponse,
} from "./session-schedule.js";
import { sessionTargetSchema, type SessionTarget } from "./session-target.js";

/** 予約管理の共通操作を Home メインフレームから実行する IPC チャンネル。 */
export const SESSION_SCHEDULE_EXECUTE_CHANNEL =
  "withmate:session-schedule:execute";
/** 予約対象にできる通常 Main / Auxiliary 候補一覧を取得する IPC チャンネル。 */
export const SESSION_SCHEDULE_LIST_TARGETS_CHANNEL =
  "withmate:session-schedule:list-targets";
/** 予約が参照する対象・登録元の表示メタデータを解決する IPC チャンネル。 */
export const SESSION_SCHEDULE_RESOLVE_TARGETS_CHANNEL =
  "withmate:session-schedule:resolve-targets";
/** 予約定義や試行状態の変更を Home へ伝える通知イベント。 */
export const SESSION_SCHEDULE_CHANGED_EVENT =
  "withmate:session-schedule:changed";
/** Session ウィンドウから Home の Schedules 画面を開く IPC チャンネル。 */
export const SESSION_SCHEDULE_OPEN_HOME_CHANNEL =
  "withmate:session-schedule:open-home";
/** Home へ Schedules タブ切替と対象絞り込みを伝える通知イベント。 */
export const SESSION_SCHEDULE_NAVIGATE_HOME_EVENT =
  "withmate:session-schedule:navigate-home";
/** Home の未処理 Schedules 遷移要求を回収する IPC チャンネル。 */
export const SESSION_SCHEDULE_PENDING_HOME_NAVIGATION_CHANNEL =
  "withmate:session-schedule:pending-home-navigation";
/** Home が受け取った Schedules 遷移要求を確認応答する IPC チャンネル。 */
export const SESSION_SCHEDULE_ACK_HOME_NAVIGATION_CHANNEL =
  "withmate:session-schedule:ack-home-navigation";
/** 予約履歴から対象 Session ウィンドウと Turn を開く IPC チャンネル。 */
export const SESSION_SCHEDULE_OPEN_RUN_CONVERSATION_CHANNEL =
  "withmate:session-schedule:open-run-conversation";
/** Session ウィンドウへ対応 Turn への移動を伝える通知イベント。 */
export const SESSION_SCHEDULE_NAVIGATE_RUN_CONVERSATION_EVENT =
  "withmate:session-schedule:navigate-run-conversation";
/** Session ウィンドウの未処理 Turn 移動要求を回収する IPC チャンネル。 */
export const SESSION_SCHEDULE_PENDING_RUN_NAVIGATION_CHANNEL =
  "withmate:session-schedule:pending-run-navigation";
/** Session ウィンドウが受け取った Turn 移動要求を確認応答する IPC チャンネル。 */
export const SESSION_SCHEDULE_ACK_RUN_NAVIGATION_CHANNEL =
  "withmate:session-schedule:ack-run-navigation";

const turnIdSchema = z.string().regex(/^[1-9]\d*$/);

/** 予約操作の実行要求。IPC 層で操作名ごとの共有スキーマを適用する。 */
export const sessionScheduleWindowExecuteSchema = z
  .object({
    operation: z.enum(
      Object.keys(sessionScheduleRequestSchemas) as [
        SessionScheduleOperation,
        ...SessionScheduleOperation[],
      ],
    ),
    request: z.unknown(),
  })
  .strict();

/** Home の Schedules タブを開く要求。Session からは正確な対象個体を渡す。 */
export const openHomeSchedulesRequestSchema = z
  .object({
    target: sessionTargetSchema.optional(),
  })
  .strict();

/** 予約の実行履歴から、対応する Session の会話・Turn を開く要求。 */
export const openScheduleRunConversationRequestSchema = z
  .object({
    target: sessionTargetSchema,
    turnId: turnIdSchema.nullable().optional(),
  })
  .strict();

/** 予約一覧・詳細に表示する対象 Session の表示情報解決要求。 */
export const resolveSessionScheduleTargetsRequestSchema = z
  .array(sessionTargetSchema)
  .max(200);

/** Home の Schedules 画面を開く要求。 */
export type OpenHomeSchedulesRequest = z.infer<
  typeof openHomeSchedulesRequestSchema
>;
/** 予約履歴から対応する会話・Turn を開く要求。 */
export type OpenScheduleRunConversationRequest = z.infer<
  typeof openScheduleRunConversationRequestSchema
>;

/** 新規予約や絞り込みで選択できる、現在の通常 Main / Auxiliary Session の表示メタデータ。 */
export type SessionScheduleTargetOption = {
  target: SessionTarget;
  title: string;
  parentTitle: string | null;
  characterName: string;
  characterIconPath: string;
  isOpen: boolean;
  updatedAt: string;
};

/** 予約の target や registrar の現在の表示メタデータ。削除済みや世代違いを区別する。 */
export type SessionScheduleTargetDisplay = {
  target: SessionTarget;
  title: string;
  parentTitle: string | null;
  characterName: string;
  characterIconPath: string;
  exists: boolean;
  currentIncarnation: boolean;
};

/** 対象予約が存在しない確定拒否コード。GUI 側で不存在とその他拒否を区別する。 */
export const SESSION_SCHEDULE_WINDOW_NOT_FOUND_CODE =
  "SESSION_SCHEDULE_NOT_FOUND";

/** GUI IPC 越しに予約操作の確定結果・確定未変更・結果不明を型付きで返す。 */
export type SessionScheduleWindowExecuteResult<
  K extends SessionScheduleOperation,
> =
  | { ok: true; data: SessionScheduleResponse<K> }
  | {
      ok: false;
      effect: "none" | "unknown";
      message: string;
      code?: string;
    };

/** Home と Session ウィンドウが予約管理・画面遷移に使う preload API 契約。 */
export type SessionScheduleWindowApi = {
  /** Home のメインフレームから、共有契約の予約管理操作を user 権限で実行する。 */
  executeSessionSchedule<K extends SessionScheduleOperation>(
    operation: K,
    request: SessionScheduleRequest<K>,
  ): Promise<SessionScheduleWindowExecuteResult<K>>;
  /** 閉じた Session を含め、予約対象にできる現在の通常 Main / Auxiliary 一覧を取得する。 */
  listSessionScheduleTargets(): Promise<SessionScheduleTargetOption[]>;
  /** 予約一覧・詳細の target や registrar を現在の表示名・存在状態へ解決する。 */
  resolveSessionScheduleTargets(
    targets: SessionTarget[],
  ): Promise<SessionScheduleTargetDisplay[]>;
  /** 予約定義や実行状態が変化した再取得契機を購読する。 */
  subscribeSessionSchedulesChanged(
    listener: (event?: SessionScheduleChangeEvent) => void,
  ): () => void;
  /** Session ウィンドウから Home の Schedules 画面を対象個体で絞って開く。 */
  openHomeSchedules(request?: OpenHomeSchedulesRequest): Promise<void>;
  /** Home が他ウィンドウからの Schedules 画面遷移要求を受け取る。 */
  subscribeOpenHomeSchedules(
    listener: (request: OpenHomeSchedulesRequest) => void,
  ): () => void;
  /** 予約の試行履歴から、対応する Session ウィンドウと Turn を開く。 */
  openScheduleRunConversation(
    request: OpenScheduleRunConversationRequest,
  ): Promise<void>;
  /** Session ウィンドウが予約履歴からの Turn 移動要求を受け取る。 */
  subscribeOpenScheduleRunConversation(
    listener: (request: OpenScheduleRunConversationRequest) => void,
  ): () => void;
};
