import type { CharacterCatalogEntry } from "../../src-shared/character/character-catalog.js";
import type {
  MateProfile,
  MateStorageState,
} from "../../src-shared/mate/mate-state.js";
import type {
  CreateSessionRequest,
  HomeSessionSummary,
  Session,
  SessionCharacterUsage,
  SessionSummary,
} from "../../src-shared/session/session-state.js";
import type { SessionSummariesLoadStatus } from "../chat/runtime/session-summary-subscription.js";
import type { OpenSessionWindowIdsLoadStatus } from "../app/open-session-window-subscription.js";
import { projectHomeSessionSummary } from "../../src-shared/session/session-state.js";
import {
  buildCreateSessionRequestFromLaunchDraft,
  resolveLaunchValidationMessage,
  type HomeLaunchDraft,
  type LaunchCharacterSelectionMode,
} from "./home-launch-state.js";

/** 作成を要求し、確認できた保存済み Session または要約を返す。結果未確認の場合は null。 */
export type HomeLaunchSessionCreator = (
  input: CreateSessionRequest,
) => Promise<Session | SessionSummary | null>;
/** 通常の起動通知、前提データの準備状態、作成結果に関する失敗を区別する。 */
export type HomeLaunchFeedbackSource =
  "launch" | "readiness" | "creation-error";
/** 作成の確定有無で、開く対象または作成確認の案内を区別する。 */
export type HomeLaunchResult = { requestId: string; title: string } & (
  | { kind: "created"; sessionId: string }
  | { kind: "window-failed"; sessionId: string; detail: string }
  | { kind: "unconfirmed"; detail: string }
);
/** 結果不明からの同じ試行の再実行に使う、ID を含む確定済みの作成入力。 */
export type HomeLaunchCreationAttempt = { request?: CreateSessionRequest };

/** 新たに抽選する場合だけ、利用履歴とウィンドウ一覧の取得を待つ。 */
export function resolveRandomHomeLaunchReadiness({
  selectionMode,
  retryRequest,
  selectedProviderId,
  characterUsageStatus,
  openSessionsStatus,
}: {
  selectionMode: LaunchCharacterSelectionMode;
  retryRequest?: CreateSessionRequest;
  selectedProviderId: string | null;
  characterUsageStatus: SessionSummariesLoadStatus;
  openSessionsStatus: OpenSessionWindowIdsLoadStatus;
}): { kind: "loading" | "error"; message: string } | null {
  if (
    selectionMode !== "random" ||
    (retryRequest?.clientRequestId &&
      retryRequest.provider === selectedProviderId)
  ) {
    return null;
  }
  if (characterUsageStatus !== "loaded") {
    return characterUsageStatus === "loading"
      ? {
          kind: "loading",
          message: "Loading session history for random character selection",
        }
      : {
          kind: "error",
          message:
            "Session history is unavailable, so random selection cannot start.",
        };
  }
  if (openSessionsStatus !== "loaded") {
    return openSessionsStatus === "loading"
      ? {
          kind: "loading",
          message:
            "Loading open session windows for random character selection",
        }
      : {
          kind: "error",
          message:
            "Open session windows are unavailable, so random selection cannot start.",
        };
  }
  return null;
}

/** 起動時の下書きと Character 選択材料、作成 API、および現在の試行に結果を返す操作。 */
export type StartHomeLaunchInput = {
  creationAttempt?: HomeLaunchCreationAttempt;
  unconfirmedRequest?: CreateSessionRequest;
  draft: HomeLaunchDraft;
  launchStarting: boolean;
  mateState: MateStorageState | null;
  mateProfile: MateProfile | null;
  characterEntries: readonly CharacterCatalogEntry[];
  selectedProviderId: string | null;
  sessions: readonly HomeSessionSummary[];
  sessionCharacterUsage: readonly SessionCharacterUsage[];
  openSessionWindowIds: readonly string[];
  openSessionWindowIdsLoadStatus: OpenSessionWindowIdsLoadStatus;
  sessionCharacterUsageLoadStatus: SessionSummariesLoadStatus;
  createSession: HomeLaunchSessionCreator;
  openSessionWindow: (sessionId: string) => Promise<void>;
  closeLaunchDialog: () => void;
  setLaunchFeedback: (
    message: string,
    source?: HomeLaunchFeedbackSource,
  ) => void;
  setLaunchStarting: (launchStarting: boolean) => void;
  isCurrentAttempt: () => boolean;
  onDetachedResult: (result: HomeLaunchResult) => void;
  upsertSessionSummary: (summary: HomeSessionSummary) => void;
  random?: () => number;
};

/** 起動条件を検査し、同じ試行の作成入力を再利用する。確認済みの作成と Window 表示は別の結果として扱う。 */
export async function startHomeLaunch(
  input: StartHomeLaunchInput,
): Promise<void> {
  if (input.launchStarting) {
    return;
  }

  const validationMessage = resolveLaunchValidationMessage({
    draft: input.draft,
    mateState: input.mateState,
    mateProfile: input.mateProfile,
    selectedProviderId: input.selectedProviderId,
  });
  if (validationMessage) {
    input.setLaunchFeedback(validationMessage);
    return;
  }

  const retryRequest = input.creationAttempt?.request;
  if (retryRequest && retryRequest.provider !== input.selectedProviderId) {
    return;
  }
  const readiness = resolveRandomHomeLaunchReadiness({
    selectionMode: input.draft.characterSelectionMode,
    retryRequest:
      retryRequest === input.unconfirmedRequest ? retryRequest : undefined,
    selectedProviderId: input.selectedProviderId,
    characterUsageStatus: input.sessionCharacterUsageLoadStatus,
    openSessionsStatus: input.openSessionWindowIdsLoadStatus,
  });
  if (readiness) {
    input.setLaunchFeedback(readiness.message, "readiness");
    return;
  }

  input.setLaunchFeedback("");
  input.setLaunchStarting(true);

  /** 作成結果の確認だけを再試行できるよう、現在のダイアログでは同じ要求を維持する。 */
  const reportUnconfirmed = (
    requestId: string,
    title: string,
    detail: string,
  ) => {
    if (input.isCurrentAttempt()) {
      input.setLaunchFeedback(
        detail || "Could not confirm session creation.",
        "creation-error",
      );
    } else {
      input.onDetachedResult({ requestId, title, kind: "unconfirmed", detail });
    }
  };

  try {
    const openSessionWindowIdSet = new Set(input.openSessionWindowIds);
    const openSessionCharacterIds = input.sessions
      .filter((session) => openSessionWindowIdSet.has(session.id))
      .map((session) => session.characterId);

    const sessionInput =
      retryRequest ??
      buildCreateSessionRequestFromLaunchDraft({
        draft: input.draft,
        mateProfile: input.mateProfile,
        selectedProviderId: input.selectedProviderId,
        characterEntries: input.characterEntries,
        sessions: input.sessionCharacterUsage,
        openSessionCharacterIds,
        random: input.random,
      });
    if (!sessionInput) {
      input.setLaunchFeedback("Session requirements are incomplete.");
      return;
    }

    sessionInput.clientRequestId ??= crypto.randomUUID();
    if (input.creationAttempt) input.creationAttempt.request = sessionInput;

    const resultTarget = {
      requestId: sessionInput.clientRequestId,
      title: sessionInput.taskTitle,
    };
    let createdSession: Awaited<ReturnType<HomeLaunchSessionCreator>>;
    try {
      createdSession = await input.createSession(sessionInput);
    } catch (error) {
      reportUnconfirmed(
        resultTarget.requestId,
        resultTarget.title,
        error instanceof Error ? error.message : "Could not start session.",
      );
      return;
    }
    if (!createdSession) {
      reportUnconfirmed(resultTarget.requestId, resultTarget.title, "");
      return;
    }

    input.upsertSessionSummary(projectHomeSessionSummary(createdSession));
    if (!input.isCurrentAttempt()) {
      input.onDetachedResult({
        ...resultTarget,
        kind: "created",
        sessionId: createdSession.id,
      });
      return;
    }
    // 作成の確定で入力は完了する。Window を開けなくても作成の Retry には戻さない。
    input.closeLaunchDialog();
    try {
      await input.openSessionWindow(createdSession.id);
    } catch (error) {
      input.onDetachedResult({
        ...resultTarget,
        kind: "window-failed",
        sessionId: createdSession.id,
        detail: error instanceof Error ? error.message : "",
      });
    }
  } finally {
    if (input.isCurrentAttempt()) {
      input.setLaunchStarting(false);
    }
  }
}
