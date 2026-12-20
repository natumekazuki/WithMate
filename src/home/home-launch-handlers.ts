import type { CharacterCatalogEntry } from "../../src-shared/character/character-catalog.js";
import type {
  CreateSessionRequest,
  HomeSessionSummary,
  Session,
  SessionCharacterUsage,
  SessionSummary,
} from "../../src-shared/session/session-state.js";
import type {
  MateProfile,
  MateStorageState,
} from "../../src-shared/mate/mate-state.js";
import type { ModelCatalogProvider } from "../../src-shared/settings/model-catalog.js";
import type { SessionWorkLocation } from "../../src-shared/window/session-share-menu.js";
import type { SessionSummariesLoadStatus } from "../chat/runtime/session-summary-subscription.js";
import type { OpenSessionWindowIdsLoadStatus } from "../app/open-session-window-subscription.js";
import type {
  HomeLaunchCharacterCatalog,
  HomeLaunchDraft,
} from "./home-launch-state.js";
import {
  closeLaunchDraft,
  matchesHomeLaunchRequest,
  openLaunchDraft,
  setLaunchWorkspaceToSessionFolder,
  updateLaunchDraftForCharacterSelection,
  updateLaunchDraftForProviderSelection,
  updateLaunchDraftForRandomCharacterSelection,
} from "./home-launch-state.js";
import {
  startHomeLaunch,
  type HomeLaunchCreationAttempt,
  type HomeLaunchFeedbackSource,
  type HomeLaunchIssue,
} from "./home-launch-actions.js";
import {
  isSessionFolderLaunchWorkspace,
  resolveLaunchDirectoryWorkspace,
} from "./home-launch-workspace.js";

/** 起動欄を開いている間の作成要求、二重開始を防ぐ状態、要求が対応する下書き。 */
export type HomeLaunchLifetime = HomeLaunchCreationAttempt & {
  starting: boolean;
  draft?: HomeLaunchDraft;
};

/** 起動欄の所有状態、候補の取得、ワークスペース検証、作成と Window 表示の依存先。 */
type HomeLaunchHandlersContext = {
  launchDraft: HomeLaunchDraft;
  launchDialogAttemptRef: { current: object | null };
  launchStarting: boolean;
  launchLifetimeRef: { current: HomeLaunchLifetime };
  onLaunchIssue: (failure: HomeLaunchIssue) => void;
  onLaunchIssueResolved: (requestId: string) => void;
  mateState: MateStorageState | null;
  mateProfile: MateProfile | null;
  enabledLaunchProviders: readonly ModelCatalogProvider[];
  characterEntries: readonly CharacterCatalogEntry[];
  selectedLaunchProviderId: string | null;
  sessions: readonly HomeSessionSummary[];
  sessionCharacterUsage: readonly SessionCharacterUsage[];
  openSessionWindowIds: readonly string[];
  openSessionWindowIdsLoadStatus: OpenSessionWindowIdsLoadStatus;
  sessionCharacterUsageLoadStatus: SessionSummariesLoadStatus;
  refreshCharacterEntries: () => Promise<readonly CharacterCatalogEntry[]>;
  setLaunchCharacterCatalog: (catalog: HomeLaunchCharacterCatalog) => void;
  setLaunchFeedback: (
    message: string,
    source?: HomeLaunchFeedbackSource,
  ) => void;
  clearLaunchFeedbackOnEdit: () => void;
  setLaunchStarting: (launchStarting: boolean) => void;
  setLaunchDraft: (
    updater: HomeLaunchDraft | ((draft: HomeLaunchDraft) => HomeLaunchDraft),
  ) => void;
  pickWorkspaceDirectory: () => Promise<string | null> | string | null;
  scheduleWorkspaceValidation: (targetPath: string) => void;
  cancelWorkspaceValidation: () => void;
  validateDirectory?: Parameters<
    typeof startHomeLaunch
  >[0]["validateDirectory"];
  openSessionWindow: (sessionId: string) => Promise<void>;
  createSession: (
    input: CreateSessionRequest,
  ) => Promise<Session | SessionSummary | null>;
  upsertSessionSummary: (summary: HomeSessionSummary) => void;
};

/** 起動欄の入力、候補選択、検証、開閉と開始を操作する画面側の入口。 */
export type HomeLaunchHandlers = {
  onBrowseWorkspace: () => void;
  onSelectSessionFolder: () => void;
  onOpenLaunchDialog: () => Promise<void>;
  onUseWorkLocation: (location: SessionWorkLocation) => void;
  onRetryLaunchCharacters: () => Promise<void>;
  onCloseLaunchDialog: () => void;
  onSelectLaunchProvider: (providerId: string) => void;
  onSelectLaunchRole: (role: HomeLaunchDraft["sessionRole"]) => void;
  onSelectLaunchCharacter: (characterId: string) => void;
  onSelectRandomLaunchCharacter: () => void;
  onChangeTitle: (value: string) => void;
  onChangeWorkspacePath: (value: string) => void;
  onAddAdditionalDirectory: () => void;
  onBrowseAdditionalDirectory: () => Promise<void>;
  onEditAdditionalDirectory: (id: number, value: string | null) => void;
  onStartSession: () => void;
};

/** 起動欄のイベントを現在の下書きと試行へ接続し、閉じた欄の取得結果を次の欄に反映しない。 */
export function buildHomeLaunchHandlers({
  launchDraft,
  launchDialogAttemptRef,
  launchStarting,
  launchLifetimeRef,
  onLaunchIssue,
  onLaunchIssueResolved,
  mateState,
  mateProfile,
  enabledLaunchProviders,
  characterEntries,
  selectedLaunchProviderId,
  sessions,
  sessionCharacterUsage,
  openSessionWindowIds,
  openSessionWindowIdsLoadStatus,
  sessionCharacterUsageLoadStatus,
  refreshCharacterEntries,
  setLaunchCharacterCatalog,
  setLaunchFeedback,
  clearLaunchFeedbackOnEdit,
  setLaunchStarting,
  setLaunchDraft,
  pickWorkspaceDirectory,
  scheduleWorkspaceValidation,
  cancelWorkspaceValidation,
  validateDirectory,
  openSessionWindow,
  createSession,
  upsertSessionSummary,
}: HomeLaunchHandlersContext): HomeLaunchHandlers {
  /** ディレクトリ選択が確定した場合だけ、そのパスの検証を予約する。 */
  const onBrowseWorkspace = async () => {
    const lifetime = launchLifetimeRef.current;
    const selectedPath = await pickWorkspaceDirectory();
    if (
      !selectedPath ||
      launchLifetimeRef.current !== lifetime ||
      lifetime.starting ||
      resolveLaunchDirectoryWorkspace(launchDraft.workspace)?.path ===
        selectedPath
    ) {
      return;
    }

    clearLaunchFeedbackOnEdit();
    scheduleWorkspaceValidation(selectedPath);
  };

  /** 手入力と参照のどちらも同じ下書きに追加する。 */
  const appendAdditionalDirectory = (path: string) => {
    clearLaunchFeedbackOnEdit();
    setLaunchDraft((current) => ({
      ...current,
      additionalDirectories: [
        ...current.additionalDirectories,
        { id: (current.additionalDirectories.at(-1)?.id ?? -1) + 1, path },
      ],
    }));
  };

  /** OS の選択中に閉じた起動欄や、開始済みの試行へ結果を混ぜない。 */
  const onBrowseAdditionalDirectory = async () => {
    const lifetime = launchLifetimeRef.current;
    try {
      const path = await pickWorkspaceDirectory();
      if (path && lifetime === launchLifetimeRef.current && !lifetime.starting)
        appendAdditionalDirectory(path);
    } catch {
      if (lifetime === launchLifetimeRef.current && !lifetime.starting)
        setLaunchFeedback("Could not open the directory picker.");
    }
  };

  /** Character の再取得でフォームや作成要求を作り直さない。 */
  const loadCharacters = async (attempt: object) => {
    setLaunchCharacterCatalog({ entries: [], status: "loading" });
    try {
      const entries = await refreshCharacterEntries();
      if (launchDialogAttemptRef.current !== attempt) {
        return;
      }
      setLaunchCharacterCatalog({ entries, status: "loaded" });
    } catch (error) {
      if (launchDialogAttemptRef.current !== attempt) {
        return;
      }
      setLaunchCharacterCatalog({
        entries: [],
        status: "error",
        error:
          error instanceof Error
            ? error.message
            : "Could not refresh characters.",
      });
    }
  };

  /** 起動欄を初期化し、同じ欄が開いている間だけ候補の応答を反映する。 */
  const onOpenLaunchDialog = async (location?: SessionWorkLocation) => {
    if (launchDialogAttemptRef.current !== null) return;
    const attempt = {};
    launchDialogAttemptRef.current = attempt;
    launchLifetimeRef.current = { starting: false };
    cancelWorkspaceValidation();
    setLaunchStarting(false);
    setLaunchFeedback("");
    setLaunchDraft((current) =>
      openLaunchDraft(current, enabledLaunchProviders[0]?.id ?? "", location),
    );
    if (location?.workspace.kind === "directory") {
      scheduleWorkspaceValidation(location.workspace.path);
    }
    await loadCharacters(attempt);
  };

  /** 起動欄を閉じて検証と参照を無効化する。すでに送った作成要求そのものは取り消さない。 */
  const onCloseLaunchDialog = () => {
    const { unconfirmedIssue } = launchLifetimeRef.current;
    if (unconfirmedIssue) onLaunchIssue(unconfirmedIssue);
    launchDialogAttemptRef.current = null;
    launchLifetimeRef.current = { starting: false };
    cancelWorkspaceValidation();
    setLaunchFeedback("");
    setLaunchStarting(false);
    setLaunchCharacterCatalog({ entries: [], status: "loading" });
    setLaunchDraft((current) => closeLaunchDraft(current));
  };

  /** 選択した Provider を下書きに反映する。 */
  const onSelectLaunchProvider = (providerId: string) => {
    if (providerId === selectedLaunchProviderId) return;
    clearLaunchFeedbackOnEdit();
    setLaunchDraft((current) =>
      updateLaunchDraftForProviderSelection(current, providerId),
    );
  };

  /** 同じ欄の二重開始を防ぎ、同じ入力なら未確定の作成要求をそのまま再送する。 */
  const onStartSession = async () => {
    const previous = launchLifetimeRef.current;
    if (!launchDraft.open || launchStarting || previous.starting) {
      return;
    }
    if (
      !matchesHomeLaunchRequest(launchDraft, previous.draft, previous.request)
    ) {
      if (previous.unconfirmedIssue) onLaunchIssue(previous.unconfirmedIssue);
      launchLifetimeRef.current = { draft: launchDraft, starting: false };
    }
    const lifetime = launchLifetimeRef.current;
    lifetime.starting = true;
    try {
      await startHomeLaunch({
        creationAttempt: lifetime,
        draft: launchDraft,
        launchStarting,
        mateState,
        mateProfile,
        selectedProviderId: selectedLaunchProviderId,
        characterEntries,
        sessions,
        sessionCharacterUsage,
        openSessionWindowIds,
        openSessionWindowIdsLoadStatus,
        sessionCharacterUsageLoadStatus,
        createSession,
        validateDirectory,
        openSessionWindow,
        closeLaunchDialog: onCloseLaunchDialog,
        setLaunchFeedback,
        setLaunchStarting,
        upsertSessionSummary,
        /** 作成応答が、現在も表示している起動欄の試行に属しているか確かめる。 */
        isCurrentAttempt: () => launchLifetimeRef.current === lifetime,
        onLaunchIssue,
        onLaunchIssueResolved,
      });
    } finally {
      lifetime.starting = false;
    }
  };

  return {
    /** ディレクトリ選択を開く。選択と検証の処理は選択側のハンドラーに任せる。 */
    onBrowseWorkspace: () => void onBrowseWorkspace(),
    /** 手入力の検証を止め、ワークスペースを専用 Session Folder に切り替える。 */
    onSelectSessionFolder: () => {
      if (isSessionFolderLaunchWorkspace(launchDraft.workspace)) return;
      cancelWorkspaceValidation();
      clearLaunchFeedbackOnEdit();
      setLaunchDraft((current) => setLaunchWorkspaceToSessionFolder(current));
    },
    /** 通常の起動欄には作業場所を入れない。 */
    onOpenLaunchDialog: () => onOpenLaunchDialog(),
    /** 履歴から選んだ作業場所で同じ起動欄を開く。 */
    onUseWorkLocation: (location) => void onOpenLaunchDialog(location),
    /** 開いている同じ起動欄の候補だけを再取得する。 */
    onRetryLaunchCharacters: async () => {
      const attempt = launchDialogAttemptRef.current;
      if (attempt) await loadCharacters(attempt);
    },
    onCloseLaunchDialog,
    onSelectLaunchProvider,
    /** 新規 Session の役割を変更する。 */
    onSelectLaunchRole: (sessionRole) => {
      if (sessionRole === launchDraft.sessionRole) return;
      clearLaunchFeedbackOnEdit();
      setLaunchDraft((current) => ({ ...current, sessionRole }));
    },
    /** 選んだ Character の指定に切り替え、ランダム選択を解除する。 */
    onSelectLaunchCharacter: (characterId) => {
      if (
        launchDraft.characterSelectionMode === "specific" &&
        launchDraft.characterId === characterId
      )
        return;
      clearLaunchFeedbackOnEdit();
      setLaunchDraft((current) =>
        updateLaunchDraftForCharacterSelection(current, characterId),
      );
    },
    /** 今は対象を固定せず、起動時に Character を選ぶ方式へ切り替える。 */
    onSelectRandomLaunchCharacter: () => {
      if (launchDraft.characterSelectionMode === "random") return;
      clearLaunchFeedbackOnEdit();
      setLaunchDraft((current) =>
        updateLaunchDraftForRandomCharacterSelection(current),
      );
    },
    /** 送信値とは別に、タイトルの入力原文を保持する。 */
    onChangeTitle: (value) => {
      if (value === launchDraft.title) return;
      clearLaunchFeedbackOnEdit();
      setLaunchDraft((current) => ({ ...current, title: value }));
    },
    /** 入力したパスをすぐ採用せず、新しい値の検証に渡す。 */
    onChangeWorkspacePath: (value) => {
      if (value === launchDraft.workspacePathInput) return;
      clearLaunchFeedbackOnEdit();
      scheduleWorkspaceValidation(value);
    },
    /** パスを入力するための空行を追加する。 */
    onAddAdditionalDirectory: () => appendAdditionalDirectory(""),
    onBrowseAdditionalDirectory,
    /** パスを編集するか、削除操作で対象の登録を下書きから除外する。 */
    onEditAdditionalDirectory: (id, value) => {
      clearLaunchFeedbackOnEdit();
      setLaunchDraft((current) => ({
        ...current,
        additionalDirectories: current.additionalDirectories.flatMap((entry) =>
          entry.id !== id
            ? [entry]
            : value === null
              ? []
              : [{ id, path: value }],
        ),
      }));
    },
    /** 画面の開始操作から、その欄に紐付く非同期の作成を開始する。 */
    onStartSession: () => void onStartSession(),
  };
}
