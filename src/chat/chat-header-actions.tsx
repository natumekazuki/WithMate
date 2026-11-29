import type { KeyboardEventHandler, ReactNode } from "react";

import type { SessionHeaderProps } from "./shell/session-header.js";
import { SessionHeaderIcon } from "./shell/session-header-icon.js";
import type { KeyboardShortcutSettings } from "../../src-shared/settings/keyboard-shortcut-state.js";
import {
  appendShortcutLabel,
  SHORTCUT_COMMAND_IDS,
} from "../settings/shortcut-registry.js";
import { resolveChatHeaderVisibility } from "./chat-header-visibility.js";
import { createSessionFilesActions } from "./session-files-actions.js";
import type { SessionRole } from "../../src-shared/session/session-role.js";

/** ワークスペースを Explorer で開くボタンの操作可否と起動処理。 */
export type WorkspaceExplorerActionOptions = {
  disabled?: boolean;
  onOpenExplorer: () => void;
};

/** 稼働中のセッションから、ヘッダーに表示する状態と実行できる操作を供給する。 */
export type LiveSessionHeaderPropsInput = {
  sessionRole?: SessionRole;
  isRoleChangePending?: boolean;
  roleChangeBlockedByOrchestration?: boolean;
  onPromoteToOverallCoordinator?: () => void;
  taskTitle: string;
  isEditingTitle: boolean;
  titleDraft: string;
  isRunning: boolean;
  isReadOnly?: boolean;
  isPinned?: boolean;
  isPinPending?: boolean;
  isAuxiliaryMode?: boolean;
  canDeleteSession: boolean;
  showTerminalButton?: boolean;
  isTerminalDisabled?: boolean;
  onOpenTerminal: () => void;
  onOpenExternalTerminal?: () => void;
  onOpenSessionFilesExplorer: () => void;
  onOpenSessionFilesTerminal: () => void;
  onTitleDraftChange: (value: string) => void;
  onTitleInputKeyDown: KeyboardEventHandler<HTMLInputElement>;
  onSaveTitle: () => void;
  onCancelTitleEdit: () => void;
  onStartTitleEdit: () => void;
  onDeleteSession: () => void;
  onTogglePin?: () => void;
  onOpenWorkspaceExplorer: () => void;
  isWorkspaceExplorerDisabled?: boolean;
  actions?: ReactNode;
};

/** ワークスペースを Explorer で開く操作を、フォルダーのアイコンボタンにする。 */
export function createWorkspaceExplorerAction({
  disabled = false,
  onOpenExplorer,
}: WorkspaceExplorerActionOptions) {
  return (
    <button
      className="drawer-toggle compact secondary session-header-icon-button"
      type="button"
      disabled={disabled}
      onClick={onOpenExplorer}
      aria-label="Open Workspace In Explorer"
      title="Open Workspace In Explorer"
    >
      <SessionHeaderIcon name="folder" />
    </button>
  );
}

/** 完了メッセージの折りたたみ状態、切り替え操作とショートカットの設定。 */
export type MessageCollapseHeaderActionOptions = {
  allMessagesCollapsed: boolean;
  disabled?: boolean;
  onToggle: () => void;
  keyboardShortcuts?: KeyboardShortcutSettings;
};

/** 完了メッセージの現在の状態に応じて、次に行う一括操作とショートカットを示す。 */
export function createMessageCollapseHeaderAction({
  allMessagesCollapsed,
  disabled = false,
  onToggle,
  keyboardShortcuts,
}: MessageCollapseHeaderActionOptions) {
  const label = allMessagesCollapsed ? "Expand" : "Collapse";
  const accessibleLabel = allMessagesCollapsed
    ? "Expand all completed messages"
    : "Collapse all completed messages";

  return (
    <button
      className="drawer-toggle compact secondary"
      type="button"
      onClick={onToggle}
      disabled={disabled}
      aria-label={accessibleLabel}
      title={appendShortcutLabel(
        accessibleLabel,
        SHORTCUT_COMMAND_IDS.messageToggleCollapse,
        undefined,
        keyboardShortcuts,
      )}
    >
      {label}
    </button>
  );
}

/** セッション種別に応じた表示可否を解決し、Session Folder と Workspace の操作を分けて渡す。 */
export function buildLiveSessionHeaderProps(
  input: LiveSessionHeaderPropsInput,
): SessionHeaderProps {
  return {
    sessionRole: input.sessionRole,
    isRoleChangePending: input.isRoleChangePending,
    roleChangeBlockedByOrchestration: input.roleChangeBlockedByOrchestration,
    onPromoteToOverallCoordinator: input.onPromoteToOverallCoordinator,
    taskTitle: input.taskTitle,
    isEditingTitle: input.isEditingTitle,
    titleDraft: input.titleDraft,
    isRunning: input.isRunning,
    isReadOnly: input.isReadOnly,
    isPinned: input.isPinned,
    isPinPending: input.isPinPending,
    ...resolveChatHeaderVisibility({
      isAuxiliaryMode: input.isAuxiliaryMode,
      canDeleteSession: input.canDeleteSession,
    }),
    showTerminalButton: input.showTerminalButton ?? true,
    isTerminalDisabled: input.isTerminalDisabled,
    onOpenTerminal: input.onOpenTerminal,
    onOpenExternalTerminal: input.onOpenExternalTerminal,
    sessionFilesActions: createSessionFilesActions({
      onOpenExplorer: input.onOpenSessionFilesExplorer,
      onOpenTerminal: input.onOpenSessionFilesTerminal,
    }),
    onTitleDraftChange: input.onTitleDraftChange,
    onTitleInputKeyDown: input.onTitleInputKeyDown,
    onSaveTitle: input.onSaveTitle,
    onCancelTitleEdit: input.onCancelTitleEdit,
    onStartTitleEdit: input.onStartTitleEdit,
    onDeleteSession: input.onDeleteSession,
    onTogglePin: input.onTogglePin,
    actions: input.actions,
    workspaceActions: createWorkspaceExplorerAction({
      disabled: input.isWorkspaceExplorerDisabled,
      onOpenExplorer: input.onOpenWorkspaceExplorer,
    }),
  };
}
