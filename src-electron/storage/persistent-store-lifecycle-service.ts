import { basename, dirname, join } from "node:path";
import { rm } from "node:fs/promises";

import type { ModelCatalogSnapshot } from "../../src-shared/settings/model-catalog.js";
import type {
  Session,
  SessionCharacterUsage,
  SessionSummary,
  SessionSummaryPageRequest,
  HomeSessionSummaryPageResult,
} from "../../src-shared/session/session-state.js";
import { APP_DATABASE_V6_FILENAME } from "./database-schema-v6.js";
import { createAppDatabaseBootstrapWorker } from "./app-database-bootstrap-worker.js";
import type { AppSettingsStorage } from "../app/app-settings-storage.js";
import type { AuxiliarySessionStorage } from "../auxiliary/auxiliary-session-storage.js";
import type { CharacterStorage } from "../character/character-storage.js";
import type { ModelCatalogStorage } from "../settings/model-catalog-storage.js";
import type { SessionStorageV6 } from "../session/session-storage-v6.js";
import {
  createV6StorageWorkerBundle,
  type V6StorageWorkerBundle,
  type ConversationQueryStore,
} from "./storage-worker-bundle.js";
import type { SessionTurnStorageV6 } from "../session/session-turn-storage-v6.js";
import type { SessionTurnTerminalCommit } from "../session/session-turn-terminal-commit.js";
import type {
  SessionCharacterAuthoringRuntimeClearInput,
  SessionCharacterAuthoringRuntimeClearResult,
  SessionRunningTurnStartInput,
  SessionRunningTurnStartResult,
} from "../session/session-running-turn-start.js";

/** 同期実装と Worker 経由の非同期実装を、同じ呼び出し側で扱うための戻り値。 */
export type Awaitable<T> = T | Promise<T>;

/** 選んだストアメソッドの引数を保ち、戻り値を同期・非同期どちらでも扱えるようにする。 */
type AwaitableStorageMethods<TStorage, TKeys extends keyof TStorage> = {
  [TKey in TKeys]: TStorage[TKey] extends (
    ...args: infer TArgs
  ) => infer TReturn
    ? (...args: TArgs) => Awaitable<Awaited<TReturn>>
    : never;
};

/** セッションの読取と、呼出側が追加で使う照会の契約。 */
export type SessionStorageRead = AwaitableStorageMethods<
  SessionStorageV6,
  | "listSessions"
  | "listSessionSummaries"
  | "getLatestSessionSummaryForProvider"
  | "getSession"
  | "getSessionMessageArtifact"
> &
  AwaitableStorageMethods<SessionStorageV6, "listSessionIdsLastActiveBefore"> &
  Pick<SessionStorageV6, "close"> & {
    getSessionView?: AwaitableStorageMethods<
      SessionStorageV6,
      "getSessionView"
    >["getSessionView"];
    getConversationPage?: AwaitableStorageMethods<
      SessionStorageV6,
      "getConversationPage"
    >["getConversationPage"];
    searchConversation?: ConversationQueryStore["searchConversation"];
    listConversationNavigator?: ConversationQueryStore["listConversationNavigator"];
    cancelConversationQuery?: ConversationQueryStore["cancelConversationQuery"];
    /** Home に表示するセッション要約のページを取得する。 */
    listSessionSummaryPage?(
      request?: SessionSummaryPageRequest | null,
    ): Awaitable<HomeSessionSummaryPageResult>;
    listHomeCrewMembersPage?: AwaitableStorageMethods<
      SessionStorageV6,
      "listHomeCrewMembersPage"
    >["listHomeCrewMembersPage"];
    /** ID に対応する保存済みのセッション要約を取得し、存在しなければ null を返す。 */
    getSessionSummary?(
      sessionId: string,
    ): Awaitable<
      import("../../src-shared/session/session-state.js").SessionSummary | null
    >;
    getSessionMetadata?: AwaitableStorageMethods<
      SessionStorageV6,
      "getSessionMetadata"
    >["getSessionMetadata"];
    getSessionMessageIdentity?: AwaitableStorageMethods<
      SessionStorageV6,
      "getSessionMessageIdentity"
    >["getSessionMessageIdentity"];
    /** セッションごとの Character 利用情報を取得する。 */
    listSessionCharacterUsage?(): Awaitable<SessionCharacterUsage[]>;
    /** 認証情報に関係する、保存済みのセッションスレッド情報を列挙する。 */
    listSessionCredentialThreads?(): Awaitable<
      import("../session/session-storage-v6.js").SessionCredentialThreadInfo[]
    >;
    getSessionLifecycleOperation?: AwaitableStorageMethods<
      SessionStorageV6,
      "getSessionLifecycleOperation"
    >["getSessionLifecycleOperation"];
    listPendingSessionLifecycleOperations?: AwaitableStorageMethods<
      SessionStorageV6,
      "listPendingSessionLifecycleOperations"
    >["listPendingSessionLifecycleOperations"];
    getCrewDeletionStatus?: AwaitableStorageMethods<
      SessionStorageV6,
      "getCrewDeletionStatus"
    >["getCrewDeletionStatus"];
  };
/** セッションの作成・更新・削除と個別更新を公開する契約。 */
export type SessionStorageWrite = AwaitableStorageMethods<
  SessionStorageV6,
  | "insertSession"
  | "upsertSession"
  | "replaceSessions"
  | "deleteSession"
  | "deleteSessions"
  | "clearSessions"
> &
  SessionStorageRead & {
    deleteSessionsForMaintenance?: AwaitableStorageMethods<
      SessionStorageV6,
      "deleteSessionsForMaintenance"
    >["deleteSessionsForMaintenance"];
    listSessionFilePins?: SessionFilePinStorage["listSessionFilePins"];
    pinSessionFile?: SessionFilePinStorage["pinSessionFile"];
    unpinSessionFile?: SessionFilePinStorage["unpinSessionFile"];
    /** 既存のセッションを更新し、保存結果を返す。 */
    updateSession?(session: Session): Awaitable<Session>;
    /** 対象世代などの更新条件が一致したセッションだけ、スレッド情報を差し替える。 */
    updateSessionThreadIfMatches?(
      input: import("../session/session-storage-v6.js").SessionThreadPatchInput,
    ): Awaitable<
      import("../session/session-storage-v6.js").SessionThreadPatchResult | null
    >;
    /** 保存済みの実行状態が入力の条件と一致する場合に、実行メタデータを更新する。 */
    updateSessionRuntimeMetadataIfMatches?(
      input: import("../session/session-storage-v6.js").SessionRuntimeMetadataPatchInput,
    ): Awaitable<
      | import("../session/session-storage-v6.js").SessionRuntimeMetadataPatchResult
      | null
    >;
    /** 指定したセッションの世代に対してタイトルを保存する。 */
    setSessionTitle?(
      sessionId: string,
      incarnationId: string,
      title: string,
    ): Awaitable<void>;
    /** 指定したセッション世代のメッセージのブックマーク状態を更新する。 */
    setSessionMessageBookmark?(
      sessionId: string,
      incarnationId: string,
      messageIndex: number,
      isBookmarked: boolean,
    ): Awaitable<void>;
    /** 指定したセッション世代に実行オプションを保存する。 */
    setSessionExecutionOptions?(
      sessionId: string,
      incarnationId: string,
      options: import("../../src-shared/session/session-execution-options.js").SessionExecutionOptions,
    ): Awaitable<void>;
    setSessionAdditionalDirectories?: AwaitableStorageMethods<
      SessionStorageV6,
      "setSessionAdditionalDirectories"
    >["setSessionAdditionalDirectories"];
    /** セッション更新とターンの終端確定をまとめて保存する。 */
    updateTerminalSession?(
      session: Session,
      terminalCommit: SessionTurnTerminalCommit,
    ): Awaitable<Session>;
    /** ターン終端を確定する際、セッションを挿入または更新する。 */
    upsertTerminalSession?(
      session: Session,
      terminalCommit: SessionTurnTerminalCommit,
    ): Awaitable<Session>;
    /** 実行開始に必要なターンと会話の変更を保存し、開始記録の結果を返す。 */
    appendRunningTurnStart?(
      input: SessionRunningTurnStartInput,
    ): Awaitable<SessionRunningTurnStartResult>;
    appendSessionSteer?: AwaitableStorageMethods<
      SessionStorageV6,
      "appendSessionSteer"
    >["appendSessionSteer"];
    beginSessionSteer?: AwaitableStorageMethods<
      SessionStorageV6,
      "beginSessionSteer"
    >["beginSessionSteer"];
    settleSessionSteer?: AwaitableStorageMethods<
      SessionStorageV6,
      "settleSessionSteer"
    >["settleSessionSteer"];
    patchSessionMetadata?: AwaitableStorageMethods<
      SessionStorageV6,
      "patchSessionMetadata"
    >["patchSessionMetadata"];
    promoteSessionToOverallCoordinator?: AwaitableStorageMethods<
      SessionStorageV6,
      "promoteSessionToOverallCoordinator"
    >["promoteSessionToOverallCoordinator"];
    beginSessionLifecycleOperation?: AwaitableStorageMethods<
      SessionStorageV6,
      "beginSessionLifecycleOperation"
    >["beginSessionLifecycleOperation"];
    prepareSessionLifecycleCreation?: AwaitableStorageMethods<
      SessionStorageV6,
      "prepareSessionLifecycleCreation"
    >["prepareSessionLifecycleCreation"];
    advanceSessionLifecycleOperation?: AwaitableStorageMethods<
      SessionStorageV6,
      "advanceSessionLifecycleOperation"
    >["advanceSessionLifecycleOperation"];
    deleteSessionCrewForLifecycle?: AwaitableStorageMethods<
      SessionStorageV6,
      "deleteSessionCrewForLifecycle"
    >["deleteSessionCrewForLifecycle"];
    appendSessionTerminal?: AwaitableStorageMethods<
      SessionStorageV6,
      "appendSessionTerminal"
    >["appendSessionTerminal"];
    checkpointSessionRunMetadata?: AwaitableStorageMethods<
      SessionStorageV6,
      "checkpointSessionRunMetadata"
    >["checkpointSessionRunMetadata"];
    /** Character 作成作業で使ったセッション実行状態を、入力に指定された条件に従って消去する。 */
    clearCharacterAuthoringRuntimeState?(
      input: SessionCharacterAuthoringRuntimeClearInput,
    ): Awaitable<SessionCharacterAuthoringRuntimeClearResult>;
  };
/** セッション一覧で使うピン留め状態の更新契約。 */
export type SessionPinStorage = {
  /** ピン留めの有無を保存し、更新後のセッション要約を返す。 */
  setSessionPinned(
    sessionId: string,
    isPinned: boolean,
  ): Awaitable<SessionSummary>;
};

/** セッションに紐づくファイルのピン留めを列挙・追加・解除する契約。 */
export type SessionFilePinStorage = AwaitableStorageMethods<
  SessionStorageV6,
  "listSessionFilePins" | "pinSessionFile" | "unpinSessionFile"
>;

/**
 * 公開するストレージ境界では、現在の同期 SQLite 実装をそのまま記述せず、
 * 意図的に await できるメソッドを定義する。
 * これにより、呼び出し側を具体的なデータベースクラスに依存させず、
 * ライフサイクルのバンドルを Worker で実装できる。
 */
export type AuxiliarySessionStorageAsyncAccess = AwaitableStorageMethods<
  AuxiliarySessionStorage,
  | "listAllAuxiliarySessions"
  | "listAuxiliarySessions"
  | "listAuxiliarySessionSummaries"
  | "listCrewCharacterUsage"
  | "listRunningAuxiliarySessions"
  | "getLatestAuxiliarySession"
  | "getAuxiliarySession"
  | "getAuxiliarySessionMetadata"
  | "appendAuxiliaryRunningTurnStart"
  | "appendAuxiliarySteer"
  | "beginAuxiliarySteer"
  | "settleAuxiliarySteer"
  | "patchAuxiliarySessionMetadata"
  | "appendAuxiliaryTerminal"
  | "checkpointAuxiliaryRuntimeMetadata"
  | "getAuxiliarySessionView"
  | "getLatestAuxiliarySessionView"
  | "getConversationPage"
  | "upsertAuxiliarySession"
  | "updateAuxiliarySessionIfMatches"
  | "updateTerminalAuxiliarySessionIfMatches"
  | "deleteAuxiliarySessionsForParent"
  | "deleteAuxiliarySessionsExceptParents"
  | "getAuxiliaryDraft"
  | "saveAuxiliaryDraft"
  | "consumeAuxiliaryDraft"
  | "getAuxiliarySessionStatus"
  | "getAuxiliarySessionSummary"
  | "listAuxiliaryCredentialThreads"
  | "getAuxiliaryMessageArtifactDetail"
  | "updateAuxiliaryTitleIfMatches"
  | "updateAuxiliaryMessageBookmarkIfMatches"
  | "updateAuxiliaryExecutionOptionsIfMatches"
  | "updateAuxiliaryDisplayAnchorIfMatches"
> &
  Pick<AuxiliarySessionStorage, "close"> &
  Partial<ConversationQueryStore> & {
    /** 対象と一致条件を満たす補助セッションのスレッド情報を更新する。 */
    updateAuxiliarySessionThreadIfMatches?(
      input: import("../auxiliary/auxiliary-session-storage.js").AuxiliarySessionThreadPatchInput,
    ): Awaitable<
      Awaited<
        ReturnType<
          AuxiliarySessionStorage["updateAuxiliarySessionThreadIfMatches"]
        >
      >
    >;
    /** 保存済みの実行状態が条件に一致する補助セッションの実行メタデータを更新する。 */
    updateAuxiliarySessionRuntimeMetadataIfMatches?(
      input: import("../auxiliary/auxiliary-session-storage.js").AuxiliarySessionRuntimeMetadataPatchInput,
    ): Awaitable<
      Awaited<
        ReturnType<
          AuxiliarySessionStorage["updateAuxiliarySessionRuntimeMetadataIfMatches"]
        >
      >
    >;
  };
/** ローカル実装と Worker の双方で使える Character カタログと関連ファイルの操作契約。 */
export type CharacterStorageAsyncAccess = AwaitableStorageMethods<
  CharacterStorage,
  Exclude<keyof CharacterStorage, "close">
> &
  Pick<CharacterStorage, "close">;
/** ローカル実装と Worker の双方で使えるアプリ設定の保存・取得契約。 */
export type AppSettingsStorageAsyncAccess = AwaitableStorageMethods<
  AppSettingsStorage,
  Exclude<keyof AppSettingsStorage, "close">
> &
  Pick<AppSettingsStorage, "close">;
/** ローカル実装と Worker の双方で使える保存済みモデルカタログの操作契約。 */
export type ModelCatalogStorageAsyncAccess = AwaitableStorageMethods<
  ModelCatalogStorage,
  Exclude<keyof ModelCatalogStorage, "close">
> &
  Pick<ModelCatalogStorage, "close">;

/** セッションターンを作成・更新し、直近のターンを参照できるストアの契約。 */
export type SessionTurnStorageAccess = AwaitableStorageMethods<
  SessionTurnStorageV6,
  "createSessionTurn" | "updateSessionTurn" | "getLatestSessionTurn"
> &
  Pick<SessionTurnStorageV6, "close">;
/** 永続ストアが利用側へ公開する補助セッションの操作契約。 */
export type AuxiliarySessionStorageAccess = AuxiliarySessionStorageAsyncAccess;
/** 永続ストアが利用側へ公開する Character の操作契約。 */
export type CharacterStorageAccess = CharacterStorageAsyncAccess;

/** 起動した各ストア、所有する Worker、および起動時に読み出した初期値をまとめた結果。 */
export type PersistentStoreBundle = {
  modelCatalogStorage: ModelCatalogStorageAsyncAccess;
  characterStorage: CharacterStorageAccess;
  sessionStorage: SessionStorageRead;
  sessionTurnStorage: SessionTurnStorageAccess;
  auxiliarySessionStorage: AuxiliarySessionStorageAccess;
  appSettingsStorage: AppSettingsStorageAsyncAccess;
  activeModelCatalog: ModelCatalogSnapshot;
  sessions: Session[];
  storageWorker: V6StorageWorkerBundle;
};

/** ストアと実行サービスの終了順序を Main から指定できるようにする。 */
type PersistentStoreLifecycleDeps = {
  /** Worker が閉じる前に実行サービスの状態を解除する。 */
  onBeforeClose?(): void;
  createV6StorageWorker?: typeof createV6StorageWorkerBundle;
};

/** 稼働用 V6 DB は Worker が所有する。 */
export class PersistentStoreLifecycleService {
  /** 診断を受け取る Worker の生成経路と終了フックを受け取る。 */
  constructor(private readonly deps: PersistentStoreLifecycleDeps = {}) {}

  /** 初期化に失敗した Worker は、ストアを公開せずに閉じる。 */
  async initialize(
    dbPath: string,
    userDataPath = dirname(dbPath),
  ): Promise<PersistentStoreBundle> {
    assertV6Path(dbPath);
    const storageWorker = (
      this.deps.createV6StorageWorker ?? createV6StorageWorkerBundle
    )({ dbPath, userDataPath });
    const { stores } = storageWorker;
    try {
      const { activeModelCatalog, sessions } =
        (await storageWorker.initialize()) as {
          activeModelCatalog: ModelCatalogSnapshot;
          sessions: Session[];
        };
      return {
        modelCatalogStorage: stores.catalog,
        characterStorage: stores.character,
        sessionStorage: stores.session,
        sessionTurnStorage: stores.turn,
        auxiliarySessionStorage: stores.auxiliary,
        appSettingsStorage: stores.settings,
        activeModelCatalog,
        sessions,
        storageWorker,
      };
    } catch (error) {
      await storageWorker.client.close().catch(() => undefined);
      throw error;
    }
  }

  /** WAL 保守に失敗しても Worker は閉じる。 */
  async close(
    worker:
      | (Pick<V6StorageWorkerBundle, "truncateWal"> & {
          client: Pick<V6StorageWorkerBundle["client"], "close">;
        })
      | null,
  ): Promise<void> {
    this.deps.onBeforeClose?.();
    if (!worker) return;
    try {
      await worker.truncateWal();
    } catch (error) {
      console.warn("SQLite WAL truncate failed", error);
    }
    await worker.client.close();
  }

  /** Worker を閉じてから現用 DB と Character 保存先だけを初期化する。 */
  async recreate(
    dbPath: string,
    worker: V6StorageWorkerBundle | null,
    userDataPath = dirname(dbPath),
  ): Promise<PersistentStoreBundle> {
    assertV6Path(dbPath);
    await this.close(worker);

    const bootstrap = createAppDatabaseBootstrapWorker();
    try {
      await bootstrap.reset(dirname(dbPath));
    } finally {
      await bootstrap.close();
    }
    await rm(join(userDataPath, "characters"), {
      recursive: true,
      force: true,
    });
    return this.initialize(dbPath, userDataPath);
  }
}

/** 初期化と Reset が旧 DB を開いたり削除したりするのを防ぐ。 */
function assertV6Path(dbPath: string): void {
  if (basename(dbPath) !== APP_DATABASE_V6_FILENAME) {
    throw new Error(`Persistent storage requires ${APP_DATABASE_V6_FILENAME}.`);
  }
}
