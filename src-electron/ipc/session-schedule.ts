import type { BrowserWindow, IpcMainInvokeEvent } from "electron";
import {
  sessionScheduleRequestSchemas,
  sessionScheduleResponseSchemas,
  type SessionScheduleActor,
  type SessionScheduleChangeEvent,
  type SessionScheduleOperation,
  type SessionScheduleRequest,
  type SessionScheduleResponse,
} from "../../src-shared/session/session-schedule.js";
import type { SessionTarget } from "../../src-shared/session/session-target.js";
import {
  SESSION_COMMAND_ACCEPTANCES_CHANGED,
  SESSION_COMMAND_ACCEPTANCES_READ,
  commandAcceptanceReadSchema,
  type SessionCommandChatApi,
} from "../../src-shared/session/session-command-chat.js";
import {
  SESSION_SCHEDULE_ACK_HOME_NAVIGATION_CHANNEL,
  SESSION_SCHEDULE_ACK_RUN_NAVIGATION_CHANNEL,
  SESSION_SCHEDULE_CHANGED_EVENT,
  SESSION_SCHEDULE_EXECUTE_CHANNEL,
  SESSION_SCHEDULE_COMMAND_CHANNEL,
  sessionScheduleWindowCommandSchema,
  type ParsedSessionScheduleWindowCommand,
  type SessionCommandWindowItem,
  type SessionCommandWindowPage,
  type SessionCommandWindowAcceptance,
  SESSION_SCHEDULE_LIST_TARGETS_CHANNEL,
  SESSION_SCHEDULE_NAVIGATE_HOME_EVENT,
  SESSION_SCHEDULE_NAVIGATE_RUN_CONVERSATION_EVENT,
  SESSION_SCHEDULE_OPEN_HOME_CHANNEL,
  SESSION_SCHEDULE_OPEN_RUN_CONVERSATION_CHANNEL,
  SESSION_SCHEDULE_PENDING_HOME_NAVIGATION_CHANNEL,
  SESSION_SCHEDULE_PENDING_RUN_NAVIGATION_CHANNEL,
  SESSION_SCHEDULE_RESOLVE_TARGETS_CHANNEL,
  openHomeSchedulesRequestSchema,
  homeSchedulesNavigationSchema,
  openScheduleRunConversationRequestSchema,
  resolveSessionScheduleTargetsRequestSchema,
  type HomeSchedulesNavigation,
  type OpenScheduleRunConversationRequest,
  type SessionScheduleTargetDisplay,
  type SessionScheduleTargetOption,
} from "../../src-shared/session/session-schedule-window-contract.js";
import {
  SESSION_SCHEDULE_REJECTED_CODE,
  isSessionScheduleRejection,
} from "../session/session-schedule-errors.js";
import { isSessionCommandRejection } from "../session/session-command-errors.js";
import {
  StorageWorkerGenerationError,
  StorageWorkerRemoteError,
} from "../storage/storage-worker-client.js";
import type {
  IpcHandleRegistrar,
  MainIpcEventWindowDeps,
} from "./contracts.js";

const GUI_USER_ACTOR: SessionScheduleActor = { kind: "user" };

/** 予約 GUI IPC が接続する Main 側のサービス・ウィンドウ依存。 */
export type MainIpcSessionScheduleDeps = MainIpcEventWindowDeps & {
  /** Session Window の表示範囲に含まれる受付の位置を読む。 */
  readCommandAcceptances: SessionCommandChatApi["readSessionCommandAcceptances"];
  /** 正規の Home からの実行管理。 */
  command?(
    request: ParsedSessionScheduleWindowCommand,
  ): Promise<
    | SessionCommandWindowPage
    | SessionCommandWindowItem
    | SessionCommandWindowAcceptance
    | void
  >;
  /** 現在の Home ウィンドウを取得する。 */
  homeWindow(): BrowserWindow | null;
  /** 指定 Main 個体を所有する Session ウィンドウだけを解決する。 */
  resolveOwningSessionWindow(
    sessionId: string,
    incarnationId: string,
  ): BrowserWindow | null;
  /** 指定ウィンドウが現在登録された Session ウィンドウか判定する。 */
  isSessionWindow(window: BrowserWindow): boolean;
  /** Home ウィンドウを開いて前面化し、送信先を返す。 */
  openHomeWindow(): Promise<BrowserWindow>;
  /** 予約実行履歴の対象 Session ウィンドウを開き、対象会話を選択して返す。 */
  openRunConversation(
    request: OpenScheduleRunConversationRequest,
  ): Promise<BrowserWindow>;
  /** コアの予約管理サービスへ user 主体で委譲する。 */
  execute<K extends SessionScheduleOperation>(
    actor: SessionScheduleActor,
    operation: K,
    request: SessionScheduleRequest<K>,
  ): Promise<SessionScheduleResponse<K>>;
  /** 閉じた Session を含め、予約対象にできる通常の Main / Auxiliary 候補を列挙する。 */
  listTargets(): Promise<SessionScheduleTargetOption[]>;
  /** 予約が参照する対象・登録元の表示メタデータと存在・世代状態を解決する。 */
  resolveTargets(
    targets: SessionTarget[],
  ): Promise<SessionScheduleTargetDisplay[]>;
};

/** Home に予約一覧・詳細の再取得を促す。ウィンドウが破棄済みなら何もしない。 */
export function notifyHomeSchedulesChanged(
  window: BrowserWindow | null,
  event?: SessionScheduleChangeEvent,
): void {
  if (!window || window.isDestroyed()) return;
  try {
    if (event) {
      window.webContents.send(SESSION_SCHEDULE_CHANGED_EVENT, event);
    } else {
      window.webContents.send(SESSION_SCHEDULE_CHANGED_EVENT);
    }
  } catch {
    // 次回表示時の再取得へ委ねる。
  }
}

/** 会話の所有 Window にだけ受付表示の再取得を促す。 */
export function notifySessionCommandAcceptancesChanged(
  window: BrowserWindow | null,
  sessionId: string,
): void {
  if (!window || window.isDestroyed()) return;
  try {
    window.webContents.send(SESSION_COMMAND_ACCEPTANCES_CHANGED, sessionId);
  } catch {
    // Window が閉じる場合は、次回表示時の読み取りで反映する。
  }
}

/** 信頼された Home / Session ウィンドウのメインフレームに予約管理と遷移の IPC を登録する。 */
export function registerSessionScheduleHandlers(
  ipc: IpcHandleRegistrar,
  deps: MainIpcSessionScheduleDeps,
) {
  const homeNavigation = new Map<number, HomeSchedulesNavigation>();
  const runNavigation = new Map<number, OpenScheduleRunConversationRequest>();
  const homeCleanup = new WeakSet<BrowserWindow["webContents"]>();
  const runCleanup = new WeakSet<BrowserWindow["webContents"]>();

  /** 通常の遷移と Markdown からの定義表示は同じ保留・通知経路を使う。 */
  const navigateHomeSchedules = (
    home: BrowserWindow,
    request: HomeSchedulesNavigation,
  ) => {
    if (home.isDestroyed() || home !== deps.homeWindow())
      throw new Error("The Home window is no longer available.");
    const id = home.webContents.id;
    if (!homeCleanup.has(home.webContents)) {
      homeCleanup.add(home.webContents);
      home.webContents.once("destroyed", () => homeNavigation.delete(id));
    }
    const navigation = homeSchedulesNavigationSchema.parse(request);
    homeNavigation.set(id, navigation);
    home.webContents.send(SESSION_SCHEDULE_NAVIGATE_HOME_EVENT, navigation);
  };

  /** 現在の Home ウィンドウのメインフレームからの呼び出しだけを受け付ける。 */
  const requireHome = (event: IpcMainInvokeEvent): BrowserWindow => {
    const home = deps.homeWindow();
    if (
      !home ||
      home.isDestroyed() ||
      event.sender.isDestroyed() ||
      home.webContents !== event.sender ||
      !event.senderFrame ||
      event.senderFrame !== event.sender.mainFrame ||
      deps.resolveEventWindow(event) !== home
    ) {
      throw new Error(
        "Session Schedules IPC is only available from the Home main frame.",
      );
    }
    return home;
  };

  /** 指定個体を所有する Session ウィンドウのメインフレームであることを検証する。 */
  const requireOwningSession = (
    event: IpcMainInvokeEvent,
    target: SessionTarget,
  ): BrowserWindow => {
    const ownerId =
      target.kind === "main" ? target.sessionId : target.mainSessionId;
    const ownerIncarnation =
      target.kind === "main" ? target.incarnationId : target.mainIncarnationId;
    const owner = deps.resolveOwningSessionWindow(ownerId, ownerIncarnation);
    if (
      !owner ||
      owner.isDestroyed() ||
      event.sender.isDestroyed() ||
      owner.webContents !== event.sender ||
      !event.senderFrame ||
      event.senderFrame !== event.sender.mainFrame ||
      deps.resolveEventWindow(event) !== owner
    ) {
      throw new Error(
        "Opening Session Schedules requires the owning Session Window's main frame.",
      );
    }
    return owner;
  };

  /** 信頼された Session ウィンドウのメインフレームからの呼び出しだけを受け付ける。 */
  const requireSessionWindow = (event: IpcMainInvokeEvent): BrowserWindow => {
    const window = deps.resolveEventWindow(event);
    if (
      !window ||
      window.isDestroyed() ||
      event.sender.isDestroyed() ||
      window.webContents !== event.sender ||
      !event.senderFrame ||
      event.senderFrame !== event.sender.mainFrame ||
      !deps.isSessionWindow(window)
    ) {
      throw new Error(
        "Schedule run navigation requires a trusted Session Window's main frame.",
      );
    }
    return window;
  };

  ipc.handle(SESSION_COMMAND_ACCEPTANCES_READ, async (event, rawRequest) => {
    const request = commandAcceptanceReadSchema.parse(rawRequest);
    requireOwningSession(event, request.target);
    const result = await deps.readCommandAcceptances(request);
    requireOwningSession(event, request.target);
    return result;
  });

  ipc.handle(
    SESSION_SCHEDULE_EXECUTE_CHANNEL,
    async (event, operation: unknown, rawRequest: unknown) => {
      requireHome(event);
      if (
        typeof operation !== "string" ||
        !Object.hasOwn(sessionScheduleRequestSchemas, operation)
      ) {
        return {
          ok: false,
          effect: "none",
          code: SESSION_SCHEDULE_REJECTED_CODE,
          message: "Invalid schedule operation.",
        };
      }
      const op = operation as SessionScheduleOperation;
      const parsed = sessionScheduleRequestSchemas[op].safeParse(rawRequest);
      if (!parsed.success) {
        return {
          ok: false,
          effect: "none",
          code: SESSION_SCHEDULE_REJECTED_CODE,
          message: parsed.error.issues.map((issue) => issue.message).join(" "),
        };
      }
      try {
        const result = await deps.execute(
          GUI_USER_ACTOR,
          op,
          parsed.data as SessionScheduleRequest<typeof op>,
        );
        requireHome(event);
        const data = sessionScheduleResponseSchemas[op].parse(result);
        return { ok: true, data };
      } catch (error) {
        if (isSessionScheduleRejection(error)) {
          return {
            ok: false,
            effect: "none",
            code: error.code,
            message: error.message,
          };
        }
        return {
          ok: false,
          effect: "unknown",
          message:
            error instanceof Error
              ? error.message
              : "The schedule operation result could not be confirmed.",
        };
      }
    },
  );

  ipc.handle(SESSION_SCHEDULE_LIST_TARGETS_CHANNEL, async (event) => {
    requireHome(event);
    const result = await deps.listTargets();
    requireHome(event);
    return result;
  });

  ipc.handle(
    SESSION_SCHEDULE_COMMAND_CHANNEL,
    async (event, rawRequest: unknown) => {
      requireHome(event);
      const parsed = sessionScheduleWindowCommandSchema.safeParse(rawRequest);
      if (!parsed.success || !deps.command)
        return {
          ok: false,
          effect: "none",
          message: parsed.success
            ? "Command management is unavailable."
            : parsed.error.message,
        };
      try {
        const data = await deps.command(parsed.data);
        requireHome(event);
        return { ok: true, data };
      } catch (error) {
        return {
          ok: false,
          effect:
            parsed.data.operation === "list" ||
            parsed.data.operation === "get" ||
            parsed.data.operation === "reveal" ||
            isSessionCommandRejection(error) ||
            error instanceof StorageWorkerGenerationError ||
            (error instanceof StorageWorkerRemoteError &&
              error.outcome === "not-executed")
              ? "none"
              : "unknown",
          message:
            error instanceof Error
              ? error.message
              : "The command operation result could not be confirmed.",
        };
      }
    },
  );

  ipc.handle(
    SESSION_SCHEDULE_RESOLVE_TARGETS_CHANNEL,
    async (event, rawTargets: unknown) => {
      requireHome(event);
      const targets =
        resolveSessionScheduleTargetsRequestSchema.parse(rawTargets);
      const result = await deps.resolveTargets(targets);
      requireHome(event);
      return result;
    },
  );

  ipc.handle(
    SESSION_SCHEDULE_OPEN_HOME_CHANNEL,
    async (event, rawRequest: unknown) => {
      const request = openHomeSchedulesRequestSchema.parse(rawRequest ?? {});
      if (request.target) {
        requireOwningSession(event, request.target);
      } else {
        const senderWindow = deps.resolveEventWindow(event);
        const home = deps.homeWindow();
        const isAllowed =
          senderWindow &&
          !senderWindow.isDestroyed() &&
          !event.sender.isDestroyed() &&
          senderWindow.webContents === event.sender &&
          event.senderFrame === event.sender.mainFrame &&
          (senderWindow === home || deps.isSessionWindow(senderWindow));
        if (!isAllowed) {
          throw new Error(
            "Opening Home Schedules requires a trusted application window's main frame.",
          );
        }
      }
      const home = await deps.openHomeWindow();
      navigateHomeSchedules(home, request);
    },
  );

  ipc.handle(SESSION_SCHEDULE_PENDING_HOME_NAVIGATION_CHANNEL, (event) => {
    const id = requireHome(event).webContents.id;
    return homeNavigation.get(id) ?? null;
  });

  ipc.handle(
    SESSION_SCHEDULE_ACK_HOME_NAVIGATION_CHANNEL,
    (event, rawRequest: unknown) => {
      const id = requireHome(event).webContents.id;
      const request = homeSchedulesNavigationSchema.parse(rawRequest ?? {});
      if (JSON.stringify(homeNavigation.get(id)) === JSON.stringify(request)) {
        homeNavigation.delete(id);
      }
    },
  );

  ipc.handle(
    SESSION_SCHEDULE_OPEN_RUN_CONVERSATION_CHANNEL,
    async (event, rawRequest: unknown) => {
      requireHome(event);
      const request =
        openScheduleRunConversationRequestSchema.parse(rawRequest);
      const sessionWindow = await deps.openRunConversation(request);
      if (sessionWindow.isDestroyed()) {
        throw new Error("The target Session window is no longer available.");
      }
      const id = sessionWindow.webContents.id;
      if (!runCleanup.has(sessionWindow.webContents)) {
        runCleanup.add(sessionWindow.webContents);
        sessionWindow.webContents.once("destroyed", () =>
          runNavigation.delete(id),
        );
      }
      runNavigation.set(id, request);
      sessionWindow.webContents.send(
        SESSION_SCHEDULE_NAVIGATE_RUN_CONVERSATION_EVENT,
        request,
      );
    },
  );

  ipc.handle(SESSION_SCHEDULE_PENDING_RUN_NAVIGATION_CHANNEL, (event) => {
    const id = requireSessionWindow(event).webContents.id;
    return runNavigation.get(id) ?? null;
  });

  ipc.handle(
    SESSION_SCHEDULE_ACK_RUN_NAVIGATION_CHANNEL,
    (event, rawRequest: unknown) => {
      const id = requireSessionWindow(event).webContents.id;
      const request =
        openScheduleRunConversationRequestSchema.parse(rawRequest);
      if (JSON.stringify(runNavigation.get(id)) === JSON.stringify(request)) {
        runNavigation.delete(id);
      }
    },
  );
  return navigateHomeSchedules;
}
