import type { ComponentProps, ReactNode, RefObject } from "react";
import { ChatDockSplitter, type ChatWindowProps } from "./chat-window.js";
import type { SessionContextPaneProps } from "./shell/session-context-pane.js";

/** ライブ会話の各ペインとドックを接続する表示状態、参照、操作の集合。 */
type LiveSessionWindowShellPropsInput = {
  mode: ChatWindowProps["mode"];
  style?: ChatWindowProps["style"];
  isHeaderExpanded: boolean;
  isSidePaneBudgetCollapsed?: boolean;
  layoutRef?: ChatWindowProps["layoutRef"];
  headerDockRef?: ChatWindowProps["headerDockRef"];
  actionDockRef?: ChatWindowProps["actionDockRef"];
  workbenchRef: RefObject<HTMLDivElement | null>;
  workbenchStyle?: ChatWindowProps["workbenchStyle"];
  headerProps: ChatWindowProps["headerProps"];
  messageColumnProps: ChatWindowProps["messageColumnProps"];
  errorNotices?: ChatWindowProps["errorNotices"];
  recoveryActions?: ChatWindowProps["recoveryActions"];
  mainContent?: ReactNode;
  isActionDockExpanded: boolean;
  onCollapseActionDock?: () => void;
  terminalContent?: ReactNode;
  actionDockModeControl?: ChatWindowProps["actionDockModeControl"];
  composerProps: ChatWindowProps["composerProps"];
  additionalDirectoryListProps?: ChatWindowProps["additionalDirectoryListProps"];
  skillPickerProps: ChatWindowProps["skillPickerProps"];
  compactActionDockProps: ChatWindowProps["compactActionDockProps"];
  headerSplitterProps?: Omit<ComponentProps<typeof ChatDockSplitter>, "edge">;
  actionDockSplitterProps?: Omit<
    ComponentProps<typeof ChatDockSplitter>,
    "edge"
  >;
  splitterProps: Omit<ComponentProps<typeof ChatDockSplitter>, "edge">;
  leftPane?: ReactNode;
  leftSplitterProps?: Omit<ComponentProps<typeof ChatDockSplitter>, "edge">;
  isLeftPaneVisible?: boolean;
  isRightPaneVisible: boolean;
  rightPaneProps?: SessionContextPaneProps;
  modals: ChatWindowProps["modals"];
  baseClassName?: string;
  isAuxiliaryMode?: boolean;
  concurrentChats?: ChatWindowProps["concurrentChats"];
};

/** ライブ会話の枠を組み立て、中央に代替コンテンツがある間はメッセージ列を非アクティブにする。 */
export function buildLiveSessionWindowShellProps(
  input: LiveSessionWindowShellPropsInput,
): ChatWindowProps {
  return {
    mode: input.mode,
    className: `${input.baseClassName ?? ""}${input.isAuxiliaryMode ? " auxiliary-session-mode" : ""}`,
    style: input.style,
    layoutRef: input.layoutRef,
    headerDockRef: input.headerDockRef,
    actionDockRef: input.actionDockRef,
    workbenchRef: input.workbenchRef,
    workbenchStyle: input.workbenchStyle,
    isHeaderExpanded: input.isHeaderExpanded,
    isSidePaneBudgetCollapsed: input.isSidePaneBudgetCollapsed,
    headerProps: input.headerProps,
    messageColumnProps: {
      ...input.messageColumnProps,
      isContentActive: input.mainContent === undefined,
    },
    errorNotices: input.errorNotices,
    recoveryActions: input.recoveryActions,
    mainContent: input.mainContent,
    isActionDockExpanded: input.isActionDockExpanded,
    onCollapseActionDock: input.onCollapseActionDock,
    terminalContent: input.terminalContent,
    actionDockModeControl: input.actionDockModeControl,
    composerProps: input.composerProps,
    additionalDirectoryListProps: input.additionalDirectoryListProps,
    skillPickerProps: input.skillPickerProps,
    compactActionDockProps: input.compactActionDockProps,
    headerSplitter: (
      <ChatDockSplitter edge="top" {...input.headerSplitterProps} />
    ),
    actionDockSplitter: (
      <ChatDockSplitter edge="bottom" {...input.actionDockSplitterProps} />
    ),
    splitter: <ChatDockSplitter edge="right" {...input.splitterProps} />,
    leftPane: input.leftPane,
    leftSplitter: input.leftSplitterProps ? (
      <ChatDockSplitter edge="left" {...input.leftSplitterProps} />
    ) : null,
    isLeftPaneVisible: input.isLeftPaneVisible ?? false,
    isRightPaneVisible: input.isRightPaneVisible,
    rightPane: null,
    rightPaneProps: input.rightPaneProps,
    modals: input.modals,
    concurrentChats: input.concurrentChats,
  };
}
