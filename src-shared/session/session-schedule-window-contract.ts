import { z } from "zod";
import {
  sessionScheduleRequestSchemas,
  sessionScheduleSchema,
  type SessionScheduleChangeEvent,
  type SessionScheduleOperation,
  type SessionScheduleRequest,
  type SessionScheduleResponse,
} from "./session-schedule.js";
import { sessionTargetSchema, type SessionTarget } from "./session-target.js";
import {
  sessionCommandExecutionIdSchema,
  sessionCommandRequestSchemas,
  type SessionCommandResponse,
  type SessionCommandResult,
} from "./session-command.js";
import type { ScheduleShareMenuRequest } from "../window/session-share-menu.js";
import type { SessionMonitorContextMenuResult } from "../window/withmate-window-types.js";

/** 予約管理の共通操作を Home メインフレームから実行する IPC チャンネル。 */
export const SESSION_SCHEDULE_EXECUTE_CHANNEL =
  "withmate:session-schedule:execute";
/** 同じ Home の管理面で、即時分も含む実行を参照・操作する。 */
export const SESSION_SCHEDULE_COMMAND_CHANNEL =
  "withmate:session-schedule:command";
const commandControl = {
  target: sessionTargetSchema,
  executionId: sessionCommandExecutionIdSchema,
};
/** GUI は操作対象を示す。起点 Turn やファイルパスは受け取らない。 */
export const sessionScheduleWindowCommandSchema = z.discriminatedUnion(
  "operation",
  [
    sessionCommandRequestSchemas.command_run.extend({
      operation: z.literal("run"),
      target: sessionTargetSchema,
    }),
    z.strictObject({ operation: z.literal("get"), ...commandControl }),
    z.strictObject({ operation: z.literal("cancel"), ...commandControl }),
    z.strictObject({ operation: z.literal("stop"), ...commandControl }),
    z.strictObject({ operation: z.literal("reveal"), ...commandControl }),
    z.strictObject({ operation: z.literal("acknowledge"), ...commandControl }),
    z.strictObject({ operation: z.literal("delete"), ...commandControl }),
    sessionCommandRequestSchemas.command_retry.extend({
      operation: z.literal("retry"),
      target: sessionTargetSchema,
    }),
    z.strictObject({
      operation: z.literal("list"),
      target: sessionTargetSchema.optional(),
      search: z.string().optional(),
      offset: z.number().int().nonnegative().optional(),
      unconfirmedOnly: z.boolean().optional(),
      deletedOnly: z.boolean().optional(),
    }),
  ],
);
/** Home の実行一覧と詳細で共用する、待機順位付きのコマンド実行情報。 */
export type SessionCommandWindowItem = {
  result: SessionCommandResult;
  /** 絞り込みやページ分割の前に、同じ実行元の待機分だけで数える。 */
  waitingPosition: number | null;
};
/** Home の実行一覧ページ。待機順位は実行管理側で算出した値を保持する。 */
export type SessionCommandWindowPage = {
  items: SessionCommandWindowItem[];
  nextOffset: number | null;
};
/** 再実行の受付は元と異なる実行 ID を返す。 */
export type SessionCommandWindowAcceptance =
  SessionCommandResponse<"command_retry">;
/** 受付の未変更と応答不明を Home 側でも区別する。 */
export type SessionCommandWindowResponse =
  | {
      ok: true;
      data:
        | SessionCommandWindowPage
        | SessionCommandWindowItem
        | SessionCommandWindowAcceptance
        | void;
    }
  | { ok: false; effect: "none" | "unknown"; message: string };
/** preload から使う GUI コマンド操作。 */
export type SessionScheduleWindowCommand = z.input<
  typeof sessionScheduleWindowCommandSchema
>;
/** 共有スキーマを通過した GUI コマンド操作。 */
export type ParsedSessionScheduleWindowCommand = z.output<
  typeof sessionScheduleWindowCommandSchema
>;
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

/** 実行結果へ直接移動する場合は、実行 ID と所有する Session 個体を両方指定する。 */
export const openHomeSchedulesRequestSchema = z.union([
  z.strictObject({ target: sessionTargetSchema.optional() }),
  z.strictObject(commandControl),
]);

/** 検証済みの予約定義は Main からの通知でだけ渡し、renderer の起動要求には受け付けない。 */
export const homeSchedulesNavigationSchema = z.union([
  openHomeSchedulesRequestSchema,
  z.strictObject({ schedule: sessionScheduleSchema }),
]);

/** Home が受け取る Schedules 遷移。 */
export type HomeSchedulesNavigation = z.infer<
  typeof homeSchedulesNavigationSchema
>;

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
  /** 実行先の OS が使う非対話シェルの表示名。 */
  sessionCommandShell?: "cmd.exe" | "/bin/sh";
  /** 同じ Home メインフレームのコマンド実行・結果参照。 */
  executeScheduledCommand?(
    request: SessionScheduleWindowCommand,
  ): Promise<SessionCommandWindowResponse>;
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
  /** 操作した予約定義の共有メニューを Home から要求する。 */
  showScheduleShareMenu?(
    request: ScheduleShareMenuRequest,
  ): Promise<SessionMonitorContextMenuResult>;
  /** Home が他ウィンドウからの Schedules 画面遷移要求を受け取る。 */
  subscribeOpenHomeSchedules(
    listener: (request: HomeSchedulesNavigation) => void,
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
