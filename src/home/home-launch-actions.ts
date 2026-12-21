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
  resolveWorkspaceDirectoryValidationMessage,
  type WorkspaceDirectoryValidationResult,
} from "../../src-shared/window/workspace-directory-validation.js";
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
/** 通常の起動通知と前提データの準備状態を区別する。 */
export type HomeLaunchFeedbackSource = "launch" | "readiness";
/** 保存結果が未確認の試行と、保存済み Session の窓起動失敗を区別する。 */
export type HomeLaunchIssue = {
  requestId: string;
  title: string;
  detail: string;
} & ({ kind: "window-failed"; sessionId: string } | { kind: "unconfirmed" });
/** 同一 ID の Retry を支える作成入力と、その要求に属する未確認結果。 */
export type HomeLaunchCreationAttempt = {
  request?: CreateSessionRequest;
  unconfirmedIssue?: Extract<HomeLaunchIssue, { kind: "unconfirmed" }>;
};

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
  validateDirectory?: (
    path: string,
  ) => Promise<WorkspaceDirectoryValidationResult>;
  openSessionWindow: (sessionId: string) => Promise<void>;
  closeLaunchDialog: () => void;
  setLaunchFeedback: (
    message: string,
    source?: HomeLaunchFeedbackSource,
  ) => void;
  setLaunchStarting: (launchStarting: boolean) => void;
  isCurrentAttempt: () => boolean;
  onLaunchIssue: (issue: HomeLaunchIssue) => void;
  onLaunchIssueResolved: (requestId: string) => void;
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
    retryRequest: input.creationAttempt?.unconfirmedIssue
      ? retryRequest
      : undefined,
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

    if (!retryRequest && sessionInput.allowedAdditionalDirectories?.length) {
      const results: WorkspaceDirectoryValidationResult[] = await Promise.all(
        sessionInput.allowedAdditionalDirectories.map(async (directory) => {
          try {
            return (
              (await input.validateDirectory?.(directory)) ?? {
                valid: false,
                reason: "unavailable",
              }
            );
          } catch {
            return { valid: false, reason: "unavailable" };
          }
        }),
      );
      if (!input.isCurrentAttempt()) return;
      const invalid = results.findIndex((result) => !result.valid);
      if (invalid !== -1) {
        input.setLaunchFeedback(
          `Additional Directory ${sessionInput.allowedAdditionalDirectories[invalid]}: ${resolveWorkspaceDirectoryValidationMessage(results[invalid])}`,
        );
        return;
      }
    }

    sessionInput.clientRequestId ??= crypto.randomUUID();
    if (input.creationAttempt) input.creationAttempt.request = sessionInput;

    const resultTarget = {
      requestId: sessionInput.clientRequestId,
      title: sessionInput.taskTitle,
    };
    /** IPC の例外は保存前とは限らないため、同じ要求を再利用できる状態を保つ。 */
    const reportUnconfirmedCreation = (detail: string) => {
      const issue = { ...resultTarget, kind: "unconfirmed" as const, detail };
      if (input.creationAttempt) input.creationAttempt.unconfirmedIssue = issue;
      if (!input.isCurrentAttempt()) {
        input.onLaunchIssue(issue);
      }
    };
    let createdSession: Awaited<ReturnType<HomeLaunchSessionCreator>>;
    try {
      createdSession = await input.createSession(sessionInput);
    } catch (error) {
      reportUnconfirmedCreation(error instanceof Error ? error.message : "");
      return;
    }
    if (!createdSession) {
      reportUnconfirmedCreation("");
      return;
    }

    const issue = input.creationAttempt?.unconfirmedIssue;
    if (input.creationAttempt) delete input.creationAttempt.unconfirmedIssue;
    input.upsertSessionSummary(projectHomeSessionSummary(createdSession));
    if (!input.isCurrentAttempt()) {
      if (issue) input.onLaunchIssueResolved(issue.requestId);
      return;
    }
    // 作成の確定で入力は完了する。Window を開けなくても作成の Retry には戻さない。
    input.closeLaunchDialog();
    try {
      await input.openSessionWindow(createdSession.id);
    } catch (error) {
      input.onLaunchIssue({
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
