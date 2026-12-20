import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ComponentProps,
  type PointerEventHandler,
  type ReactNode,
  type RefObject,
} from "react";

import { clampAuxiliaryWidthRatio } from "./use-auxiliary-workspace.js";
import {
  ManagedSubagentSwitcher,
  readManagedSubagentForView,
} from "./managed-subagent-switcher.js";
import type { AuxiliarySessionSummary } from "../../src-shared/auxiliary/auxiliary-session-state.js";
import type { OpenSessionShareMenu } from "../ui/session-context-menu-trigger.js";
import type { SessionTarget } from "../../src-shared/session/session-target.js";
import type { WithMateWindowApi } from "../../src-shared/ipc/withmate-window-api.js";
import { useMessageViewTransition } from "./use-message-view-transition.js";
import { ChatDockSplitter } from "./shell/chat-dock-splitter.js";
export {
  ChatDockSplitter,
  type ChatDockSplitterProps,
} from "./shell/chat-dock-splitter.js";

import type { AdditionalDirectoryItem } from "./composer/session-composer-paths.js";
import { isImeKeyboardEvent } from "../ui/ime.js";
import { CloseButton } from "../ui/close-button.js";
import { LoadingIndicator } from "../ui/loading-indicator.js";
import { CharacterAvatar } from "../ui/ui-utils.js";
import { ComposerIcon } from "./composer/composer-icon.js";
import {
  SessionRecoveryActions,
  SessionRecoveryAnnouncement,
  type SessionRecoveryActionsProps,
} from "./runtime/session-recovery-actions.js";
import {
  ConversationAttentionAnnouncement,
  ConversationAttentionButton,
  type ConversationAttention,
} from "./conversation-attention.js";

import {
  SessionActionDockCompactRow,
  SessionActionDockModeSwitch,
  type SessionActionDockMode,
  type SessionActionDockCompactRowProps,
} from "./approval/session-action-dock.js";
import {
  SessionHeader,
  SessionHeaderHandle,
  type SessionHeaderProps,
} from "./shell/session-header.js";
import { SessionChatScreen } from "./shell/session-header.js";
import {
  SessionContextPane,
  SessionPaneErrorBoundary,
  type SessionContextPaneProps,
} from "./shell/session-context-pane.js";
import {
  SessionComposerExpanded,
  type SessionComposerExpandedProps,
} from "./composer/session-composer.js";
import type {
  SessionSelectOption,
  SessionSkillItem,
} from "./composer/session-composer.js";
import type { SessionMessageColumnProps } from "./conversation/session-message-column.js";
import type { TurnInputReadContext } from "./conversation/turn-input-details.js";
import {
  SessionSwitcher,
  type SessionSwitcherOption,
} from "./session-switcher.js";
import {
  ALL_MAIN_THREADS_ID,
  useMainConversationThreads,
} from "./conversation/use-main-conversation-threads.js";
import { resolveMainMentionJumpFrame } from "./conversation/user-mention-navigation.js";
import { getWithMateApi } from "../app/renderer-withmate-api.js";
import {
  ReplyQuoteNavigationContext,
  type ResolvedReply,
} from "./conversation/reply-quote.js";
import {
  locateReply,
  locateSentInstruction,
  replyLocationIsProjected,
  type ReplyLocation,
} from "./conversation/reply-location.js";
import { conversationPeerKey } from "../../src-shared/session/conversation-threads.js";
import {
  ConversationMessageColumn,
  type ConversationColumnSession,
  type ConversationMessageColumnApi,
  type ConversationReadNavigation,
  type ConversationColumnCache,
  type ConversationColumnControls,
} from "./conversation-message-column.js";
import { StableSessionMessageColumn } from "./stable-session-message-column.js";
export { StableSessionMessageColumn } from "./stable-session-message-column.js";
import { createMessageCollapseHeaderAction } from "./chat-header-actions.js";
import { focusRovingItemByKey } from "../ui/a11y.js";
import {
  SHORTCUT_COMMAND_IDS,
  useShortcutCommandHandler,
  useShortcutScope,
} from "../settings/shortcut-registry.js";

/** 会話やドックの組み立て結果を受け取る共通レイアウトの契約。 */
type ChatScreenProps = ComponentProps<typeof SessionChatScreen>;

/** 追加ディレクトリ一覧の開閉と、各パスを削除できる状態を渡す。 */
export type ChatAdditionalDirectoryListProps = {
  isOpen: boolean;
  items: AdditionalDirectoryItem[];
  isInteractionDisabled: boolean;
  onRemove: (path: string) => void;
};

/** 共通のエラー領域に出す通知と、詳細・解除・回復操作の任意指定。 */
export type ChatErrorNotice = {
  id: string;
  message: string;
  details?: readonly string[];
  relatedControl?: "composer";
  dismissLabel?: string;
  onDismiss?: () => void;
  actionLabel?: string;
  onAction?: () => void;
  isActionDisabled?: boolean;
};

/** 画面配置に加え、会話・入力欄・通知・各ペインの実際の内容を組み立てる入力。 */
export type ChatWindowProps = Omit<
  ChatScreenProps,
  | "header"
  | "mainHeader"
  | "messageColumn"
  | "actionDock"
  | "isHeaderVisible"
  | "supportingSurface"
  | "errorSurface"
  | "auxiliaryHeader"
  | "auxiliaryMessageColumn"
  | "auxiliarySplitter"
  | "isAuxiliaryVisible"
  | "auxiliaryWidthRatio"
  | "concurrentTarget"
  | "onCentralCollapsedChange"
> & {
  isHeaderExpanded: boolean;
  headerProps: SessionHeaderProps;
  messageColumnProps: SessionMessageColumnProps;
  errorNotices?: readonly ChatErrorNotice[];
  recoveryActions?: SessionRecoveryActionsProps;
  isActionDockExpanded: boolean;
  onCollapseActionDock?: () => void;
  terminalContent?: ReactNode;
  actionDockModeControl?: {
    mode: SessionActionDockMode;
    /** 下部ドックの表示先を入力欄またはターミナルへ切り替える。 */
    onChange(mode: SessionActionDockMode): void;
  };
  composerProps: SessionComposerExpandedProps;
  providerQuota?: ReactNode;
  additionalDirectoryListProps?: ChatAdditionalDirectoryListProps;
  skillPickerProps?: ChatSkillPickerPanelProps;
  compactActionDockProps: SessionActionDockCompactRowProps;
  rightPaneProps?: SessionContextPaneProps;
  renderRightPane?: (
    navigator: Pick<
      SessionContextPaneProps,
      | "messageNavigatorEntries"
      | "messageNavigatorPage"
      | "messageNavigatorSessionId"
      | "onJumpToMessage"
      | "onMessageNavigatorActiveChange"
    >,
    visible: boolean,
  ) => ReactNode;
  mainContent?: ChatScreenProps["mainContent"];
  concurrentChats?: ConcurrentChatWindowProps;
  suppressConversationRead?: boolean;
  onShareSessionMenu?: OpenSessionShareMenu;
  readNavigation?: ConversationReadNavigation & {
    column: "main" | "auxiliary";
  };
  onReadNavigationVisible?: () => void;
  managedSubagents?: {
    api: WithMateWindowApi;
    mainCaller: SessionTarget;
    auxiliaryCaller: SessionTarget | null;
    callerKey?: string;
    child: AuxiliarySessionSummary | null;
    /** 子を選択するか呼出元へ戻る。 */
    onSelect(
      caller: SessionTarget,
      child: AuxiliarySessionSummary | null,
    ): void;
  };
  conversationAttention?: ConversationAttention;
  scheduleRunJump?: {
    column: "main" | "auxiliary";
    sessionId: string;
    seq: number;
    token: number;
  } | null;
  userMentionJump?: {
    column: "main" | "auxiliary";
    sessionId: string;
    incarnationId: string;
    seq: number;
    token: number;
  } | null;
};

/** Main と Auxiliary の表示・操作対象・幅を個別に扱うための併設チャット入力。 */
export type ConcurrentChatWindowProps = {
  main: SessionMessageColumnProps;
  mainContentReady?: boolean;
  mainReadFeedback?: ReactNode;
  auxiliary: SessionMessageColumnProps | null;
  mainSession?: ConversationColumnSession | null;
  auxiliarySession?: ConversationColumnSession | null;
  api?: ConversationMessageColumnApi;
  mainLiveRun?:
    | import("../../src-shared/session/runtime-state.js").LiveSessionRunState
    | null;
  auxiliaryLiveRun?:
    | import("../../src-shared/session/runtime-state.js").LiveSessionRunState
    | null;
  selectedAuxiliaryId: string | null;
  auxiliaryItems: readonly SessionSwitcherOption[];
  target: "main" | "auxiliary";
  widthRatio: number;
  scrollToLatestOnSend?: boolean;
  captureMessageListSendRef?: RefObject<
    ((sessionId: string) => () => void) | null
  >;
  onMainConversationView?: (
    view: import("./conversation/use-main-conversation-threads.js").MainConversationView,
  ) => void;
  onSelectAuxiliary: (id: string) => void;
  onAddAuxiliary?: () => void;
  isAddAuxiliaryDisabled?: boolean;
  onTargetChange: (target: "main" | "auxiliary") => void;
  onWidthRatioChange: (ratio: number) => void;
  onWidthRatioCommit?: () => void;
  loading?: boolean;
  error?: string | null;
};

/** 二つの会話列の最小幅を守って区切りを移動し、端では一方だけを表示する。 */
export function ConcurrentChatSplitter({
  widthRatio,
  onWidthRatioChange,
  onWidthRatioCommit,
  mainPane = {
    selector: ".session-concurrent-chat-main",
    id: "session-main-chat-pane",
    label: "Main",
  },
  auxiliaryPane = {
    selector: ".session-concurrent-chat-auxiliary",
    id: "session-auxiliary-chat-pane",
    label: "Auxiliary",
  },
}: Pick<
  ConcurrentChatWindowProps,
  "widthRatio" | "onWidthRatioChange" | "onWidthRatioCommit"
> & {
  mainPane?: { selector: string; id: string; label: string };
  auxiliaryPane?: { selector: string; id: string; label: string };
}) {
  const dragRef = useRef<{
    width: number;
    minRatio: number;
    maxRatio: number;
    startingRatio: number;
  } | null>(null);
  const pendingRatioRef = useRef<number | null>(null);
  /** 区切り自身の幅を除いた領域から、両方を表示できる幅比の範囲を求める。 */
  const getRatioBounds = (splitter: HTMLButtonElement) => {
    const parent = splitter.parentElement;
    if (!parent) return null;
    const width =
      parent.getBoundingClientRect().width -
      splitter.getBoundingClientRect().width;
    if (width <= 0) return null;
    const main = parent.querySelector<HTMLElement>(mainPane.selector);
    const auxiliary = parent.querySelector<HTMLElement>(auxiliaryPane.selector);
    /** CSS に有効な最小幅がなければ、その列の下限をゼロとして扱う。 */
    const readMinimum = (element: HTMLElement | null) => {
      const value = element
        ? Number.parseFloat(
            window
              .getComputedStyle(element)
              .getPropertyValue("--session-region-min-width"),
          )
        : Number.NaN;
      return Number.isFinite(value) ? Math.max(0, value) : 0;
    };
    const minRatio = readMinimum(auxiliary) / width;
    const maxRatio = 1 - readMinimum(main) / width;
    if (minRatio > maxRatio) return null;
    return { width, minRatio, maxRatio };
  };
  /** 両列が展開されている場合に限り、ドラッグ開始時の幅比と許容範囲を捕捉する。 */
  const handlePointerDown: PointerEventHandler<HTMLButtonElement> = (event) => {
    dragRef.current = null;
    pendingRatioRef.current = null;
    if (widthRatio <= 0 || widthRatio >= 1) return;
    const bounds = getRatioBounds(event.currentTarget);
    if (!bounds) return;
    dragRef.current = {
      ...bounds,
      startingRatio: Math.min(
        bounds.maxRatio,
        Math.max(bounds.minRatio, widthRatio),
      ),
    };
  };

  return (
    <ChatDockSplitter
      edge={widthRatio >= 1 ? "left" : "right"}
      className="concurrent-chat-splitter"
      isPanelExpanded={widthRatio > 0 && widthRatio < 1}
      onPointerDown={handlePointerDown}
      onPointerEnd={() => {
        if (pendingRatioRef.current !== null)
          onWidthRatioChange(pendingRatioRef.current);
        pendingRatioRef.current = null;
        dragRef.current = null;
        onWidthRatioCommit?.();
      }}
      onDrag={(event, delta) => {
        const bounds = dragRef.current;
        if (!bounds) return;
        const next = bounds.startingRatio - delta.x / bounds.width;
        const ratio =
          next < bounds.minRatio / 2
            ? 0
            : next > (1 + bounds.maxRatio) / 2
              ? 1
              : Math.min(bounds.maxRatio, Math.max(bounds.minRatio, next));
        pendingRatioRef.current = ratio;
        const columns = event.currentTarget.parentElement;
        if (columns)
          columns.style.gridTemplateColumns = `minmax(0, ${1 - ratio}fr) var(--session-dock-splitter-size) minmax(0, ${ratio}fr)`;
      }}
      onTogglePanel={() => {
        onWidthRatioChange(widthRatio > 0 && widthRatio < 1 ? 0 : 0.5);
        onWidthRatioCommit?.();
      }}
      onKeyDown={(event) => {
        if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
        if (widthRatio <= 0 || widthRatio >= 1) return;
        event.preventDefault();
        const bounds = getRatioBounds(event.currentTarget);
        if (!bounds) return;
        const current = Math.min(
          bounds.maxRatio,
          Math.max(bounds.minRatio, widthRatio),
        );
        const next = current + (event.key === "ArrowLeft" ? 0.02 : -0.02);
        onWidthRatioChange(
          next < bounds.minRatio ? 0 : next > bounds.maxRatio ? 1 : next,
        );
        onWidthRatioCommit?.();
      }}
      ariaLabel={
        widthRatio >= 1
          ? `Open ${mainPane.label}`
          : widthRatio > 0
            ? `Collapse ${auxiliaryPane.label}`
            : `Open ${auxiliaryPane.label}`
      }
      ariaControls={widthRatio >= 1 ? mainPane.id : auxiliaryPane.id}
      title="Click to toggle. Drag or use arrow keys to resize. Move to an edge to show one side at full width."
    />
  );
}

/** 入力や共通操作の対象を Main と Auxiliary のどちらにするか切り替える。 */
function ConcurrentChatTargetDock({
  chats,
  disabled,
}: {
  chats: ConcurrentChatWindowProps;
  disabled: boolean;
}) {
  const targets = [
    {
      id: "main" as const,
      label: "Main",
    },
    {
      id: "auxiliary" as const,
      label: "Auxiliary",
    },
  ];

  return (
    <div
      className="concurrent-chat-target-dock"
      role="group"
      aria-label="Chat target"
    >
      {targets.map((target) => {
        const isActive = chats.target === target.id;
        return (
          <button
            key={target.id}
            type="button"
            className={isActive ? "is-active" : ""}
            aria-pressed={isActive}
            disabled={disabled}
            title={target.label}
            onClick={() => chats.onTargetChange(target.id)}
          >
            <ComposerIcon name={target.id} />
            <span className="visually-hidden">{target.label}</span>
          </button>
        );
      })}
    </div>
  );
}

/** Skill 一覧の取得状態と、候補を選ぶ・一覧を閉じる操作。 */
export type ChatSkillPickerPanelProps = {
  isOpen: boolean;
  isInteractionDisabled?: boolean;
  isLoading: boolean;
  errorMessage?: string | null;
  items: SessionSkillItem[];
  onSelectSkill: (skillId: string) => void;
  onDismiss: () => void;
};
/** 共通入力欄で表示する選択肢の契約を再公開する。 */
export type ChatSelectOption = SessionSelectOption;
/** 折りたたんだヘッダーのタイトルと展開操作を共通コンポーネントへ渡す。 */
export type ChatHeaderHandleProps = ComponentProps<typeof SessionHeaderHandle>;

/** チャットを表示できない段階で、案内文または専用の内容を表示する。 */
export type ChatWindowStatusScreenProps = {
  message: string;
  className?: string;
  children?: ReactNode;
};

/** 空の右ペインにも識別名と任意の表示クラスを与える。 */
export type ChatRightPaneShellProps = {
  ariaLabel: string;
  className?: string;
};

/** 検索用の文面を優先して大小文字を区別せず絞り込み、空の検索では全件を返す。 */
export function filterChatSkillItems(
  items: SessionSkillItem[],
  searchQuery: string,
): SessionSkillItem[] {
  const normalizedQuery = searchQuery.trim().toLocaleLowerCase();
  if (!normalizedQuery) {
    return items;
  }

  return items.filter((item) =>
    (item.searchText ?? `${item.primaryLabel}\n${item.secondaryLabel}`)
      .toLocaleLowerCase()
      .includes(normalizedQuery),
  );
}

/** Skill の候補を検索・選択できるようにし、初回取得と候補を維持した再取得を区別する。 */
export function ChatSkillPickerPanel({
  isOpen,
  isInteractionDisabled = false,
  isLoading,
  errorMessage,
  items,
  onSelectSkill,
  onDismiss,
}: ChatSkillPickerPanelProps) {
  const panelRef = useRef<HTMLDivElement | null>(null);
  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const [searchQuery, setSearchQuery] = useState("");

  useEffect(() => {
    if (!isOpen) {
      return;
    }

    setSearchQuery("");
    searchInputRef.current?.focus();
  }, [isOpen]);

  if (!isOpen) {
    return null;
  }

  const filteredItems = filterChatSkillItems(items, searchQuery);
  const hasItems = filteredItems.length > 0;
  const showInitialLoading = isLoading && items.length === 0;
  return (
    <div className="chat-skill-picker-layer">
      <div
        id="composer-skill-picker-list"
        ref={panelRef}
        className="chat-skill-picker-panel"
        role="dialog"
        aria-label="Skill options"
        tabIndex={-1}
        onKeyDown={(event) => {
          if (isImeKeyboardEvent(event.nativeEvent)) {
            event.stopPropagation();
            return;
          }
          if (event.key === "Escape") {
            event.preventDefault();
            onDismiss();
            return;
          }
          if (
            event.key === "Enter" &&
            document.activeElement?.getAttribute("role") === "option"
          ) {
            event.preventDefault();
            (document.activeElement as HTMLElement).click();
            return;
          }
          if (
            hasItems &&
            document.activeElement?.getAttribute("role") === "option"
          ) {
            focusRovingItemByKey(event, {
              orientation: "vertical",
              selector: '[role="option"]',
            });
          }
        }}
      >
        <div className="chat-skill-picker-header">
          <span>Skill</span>
          <input
            ref={searchInputRef}
            type="search"
            value={searchQuery}
            onChange={(event) => setSearchQuery(event.target.value)}
            onKeyDown={(event) => {
              if (
                isImeKeyboardEvent(event.nativeEvent) ||
                event.key !== "ArrowDown" ||
                !hasItems
              ) {
                return;
              }
              event.preventDefault();
              event.stopPropagation();
              panelRef.current
                ?.querySelector<HTMLElement>('[role="option"]')
                ?.focus();
            }}
            className="chat-skill-picker-search"
            aria-label="Search skills"
            autoComplete="off"
            disabled={isInteractionDisabled}
          />
          <CloseButton ariaLabel="Close skill picker" onClose={onDismiss} />
        </div>
        <div
          className="chat-skill-picker-content"
          role={hasItems ? "listbox" : errorMessage ? "status" : undefined}
          aria-label={hasItems ? "Skill options" : undefined}
          aria-orientation={hasItems ? "vertical" : undefined}
          aria-busy={isLoading || undefined}
        >
          {showInitialLoading ? (
            <LoadingIndicator
              className="chat-skill-picker-state"
              label="Loading skills"
            />
          ) : hasItems ? (
            filteredItems.map((item, index) => (
              <button
                key={item.key}
                type="button"
                role="option"
                aria-selected="false"
                tabIndex={index === 0 ? 0 : -1}
                className="composer-path-match"
                disabled={isInteractionDisabled}
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => onSelectSkill(item.skillId)}
                title={item.title}
              >
                <span className="composer-path-match-primary">
                  {item.primaryLabel}
                </span>
                <span className="composer-path-match-secondary">
                  {item.secondaryLabel}
                </span>
              </button>
            ))
          ) : errorMessage ? (
            <p className="chat-skill-picker-state error">{errorMessage}</p>
          ) : null}
        </div>
        {isLoading && !showInitialLoading ? (
          <span className="visually-hidden" role="status">
            Loading skills
          </span>
        ) : null}
        {hasItems && errorMessage ? (
          <p
            className="chat-skill-picker-state error chat-skill-picker-refresh-error"
            role="status"
          >
            {errorMessage}
          </p>
        ) : null}
      </div>
    </div>
  );
}

/** 追加ディレクトリがあるときだけ開き、削除できないパスは許可済みとして表示する。 */
export function ChatAdditionalDirectoryList({
  isOpen,
  items,
  isInteractionDisabled,
  onRemove,
}: ChatAdditionalDirectoryListProps) {
  if (!isOpen || items.length === 0) {
    return null;
  }

  return (
    <section
      className="chat-additional-directory-surface"
      aria-label="Additional directories"
    >
      <div className="chat-additional-directory-heading">
        <span>Additional Directories</span>
        <span className="chat-additional-directory-count">{items.length}</span>
      </div>
      <div className="chat-additional-directory-list">
        {items.map((item) => (
          <div
            key={item.key}
            className="chat-additional-directory-row"
            title={item.title}
          >
            <span className="chat-additional-directory-copy">
              <span className="chat-additional-directory-primary">
                {item.primaryLabel}
              </span>
              <span className="chat-additional-directory-secondary">
                {item.secondaryLabel}
              </span>
            </span>
            {item.canRemove ? (
              <button
                type="button"
                className="chat-additional-directory-remove"
                onClick={() => onRemove(item.path)}
                disabled={isInteractionDisabled}
                aria-label={`${item.primaryLabel}: Remove`}
              >
                ×
              </button>
            ) : (
              <span className="chat-additional-directory-readonly">
                Allowed
              </span>
            )}
          </div>
        ))}
      </div>
    </section>
  );
}

// 会話を表示する画面はすべて同じチャットレイアウトを使う。
// 機能固有の props と内容は、それぞれの投影を組み立てる処理が担う。
/** 会話と補助画面を共通レイアウトへ載せ、操作を選択中の会話とドックに振り分ける。 */
export function ChatWindow({
  isHeaderExpanded,
  headerProps,
  messageColumnProps,
  errorNotices = [],
  recoveryActions,
  isActionDockExpanded,
  onCollapseActionDock,
  terminalContent,
  actionDockModeControl,
  composerProps,
  providerQuota,
  additionalDirectoryListProps,
  skillPickerProps,
  compactActionDockProps,
  concurrentChats,
  suppressConversationRead,
  onShareSessionMenu,
  readNavigation,
  onReadNavigationVisible,
  managedSubagents,
  renderRightPane,
  conversationAttention,
  scheduleRunJump,
  userMentionJump,
  ...screenProps
}: ChatWindowProps) {
  const isConversationVisible = !screenProps.mainContent;
  const conversationStateCacheRef = useRef(
    new Map<string, ConversationColumnCache>(),
  );
  const mainColumnElementRef = useRef<HTMLDivElement | null>(null);
  const auxiliaryColumnElementRef = useRef<HTMLDivElement | null>(null);
  const [mainWarningSlot, setMainWarningSlot] = useState<HTMLDivElement | null>(
    null,
  );
  const [auxiliaryWarningSlot, setAuxiliaryWarningSlot] =
    useState<HTMLDivElement | null>(null);
  const mainWarningHeader = useMemo(
    () => ({ slot: mainWarningSlot, label: "Main Conversation Warnings" }),
    [mainWarningSlot],
  );
  const auxiliaryWarningHeader = useMemo(
    () => ({
      slot: auxiliaryWarningSlot,
      label: "Auxiliary Conversation Warnings",
    }),
    [auxiliaryWarningSlot],
  );
  const {
    selectedMode: messageViewMode,
    renderedMode: renderedMessageViewMode,
    changeMode: handleMessageViewModeChange,
  } = useMessageViewTransition(
    mainColumnElementRef,
    auxiliaryColumnElementRef,
    `${concurrentChats?.mainSession?.id ?? concurrentChats?.main.sessionId ?? messageColumnProps.sessionId}:${concurrentChats?.mainSession?.incarnationId ?? ""}:${concurrentChats?.auxiliarySession?.id ?? concurrentChats?.auxiliary?.sessionId ?? ""}:${concurrentChats?.auxiliarySession?.incarnationId ?? ""}:${concurrentChats?.widthRatio === 0}:${concurrentChats?.widthRatio === 1}`,
    isConversationVisible,
  );
  const mainColumnControlsRef = useRef<ConversationColumnControls | null>(null);
  const mainVisible =
    !!concurrentChats &&
    concurrentChats.mainContentReady !== false &&
    isConversationVisible &&
    concurrentChats.widthRatio < 1;
  const captureMainPosition = useCallback(
    () => mainColumnControlsRef.current?.captureReadingPosition?.(),
    [],
  );
  const mainThreads = useMainConversationThreads(
    concurrentChats?.main.inputReadContext,
    mainVisible,
    `${concurrentChats?.mainSession?.messageCount ?? 0}:${concurrentChats?.mainSession?.updatedAt ?? ""}`,
    captureMainPosition,
  );
  const mainViewTarget = concurrentChats?.main.inputReadContext?.target;
  const mainViewChild = mainThreads.frame?.child?.target;
  const onMainConversationView = concurrentChats?.onMainConversationView;
  useLayoutEffect(() => {
    if (mainViewTarget?.kind !== "main") return;
    onMainConversationView?.({
      main: mainViewTarget,
      id: mainThreads.selectedId,
      child: mainViewChild?.kind === "main" ? mainViewChild : null,
      projection: mainThreads.projection,
    });
  }, [
    onMainConversationView,
    mainViewTarget,
    mainViewChild,
    mainThreads.selectedId,
    mainThreads.projection,
  ]);
  const mainSession = concurrentChats?.mainSession;
  const mainControls = mainColumnControlsRef.current;
  const runningFrameId =
    mainVisible &&
    mainControls?.replyOwnerKey ===
      (mainViewTarget && conversationPeerKey(mainViewTarget))
      ? mainControls?.runningFrameId
      : undefined;
  const mainCharacter = {
    name: mainSession?.character ?? "",
    iconPath: mainSession?.characterIconPath ?? "",
  };
  const threadOptions: SessionSwitcherOption[] = [
    { id: ALL_MAIN_THREADS_ID, label: "ALL" },
    {
      id: "",
      label: headerProps.taskTitle,
      sessionRole: mainSession?.sessionRole,
      icon: (
        <CharacterAvatar
          key={mainCharacter.iconPath}
          character={mainCharacter}
          size="tiny"
        />
      ),
      isProcessing: runningFrameId === "",
    },
    ...mainThreads.children.map((thread) => ({
      id: conversationPeerKey(thread.target),
      label: thread.title,
      sessionRole: thread.sessionRole,
      icon: (
        <CharacterAvatar
          key={thread.character?.iconPath}
          character={thread.character ?? { name: "", iconPath: "" }}
          size="tiny"
        />
      ),
      isProcessing: runningFrameId === conversationPeerKey(thread.target),
      hasUnreadResult: thread.hasUnreadResult,
    })),
  ];
  const [messageNavigatorActive, setMessageNavigatorActive] = useState(false);
  const auxiliaryColumnControlsRef = useRef<ConversationColumnControls | null>(
    null,
  );
  const managedColumnControlsRef = useRef<ConversationColumnControls | null>(
    null,
  );
  const [columnControlsRevision, setColumnControlsRevision] = useState(0);
  const [concurrentLayoutMode, setConcurrentLayoutMode] = useState<
    "pending" | "split" | "single"
  >("pending");
  const isSingleChat = concurrentLayoutMode === "single";
  const handleMainColumnControls = useCallback(
    (controls: ConversationColumnControls) => {
      mainColumnControlsRef.current = controls;
      setColumnControlsRevision((revision) => revision + 1);
    },
    [],
  );
  const handleMainColumnControlsUnmount = useCallback(() => {
    mainColumnControlsRef.current = null;
    setColumnControlsRevision((revision) => revision + 1);
  }, []);
  const handleAuxiliaryColumnControls = useCallback(
    (controls: ConversationColumnControls) => {
      auxiliaryColumnControlsRef.current = controls;
      setColumnControlsRevision((revision) => revision + 1);
    },
    [],
  );
  const handleAuxiliaryColumnControlsUnmount = useCallback(() => {
    auxiliaryColumnControlsRef.current = null;
    setColumnControlsRevision((revision) => revision + 1);
  }, []);
  const handleManagedColumnControls = useCallback(
    (controls: ConversationColumnControls) => {
      managedColumnControlsRef.current = controls;
      setColumnControlsRevision((revision) => revision + 1);
    },
    [],
  );
  const handleManagedColumnControlsUnmount = useCallback(() => {
    managedColumnControlsRef.current = null;
    setColumnControlsRevision((revision) => revision + 1);
  }, []);
  const mainReplyTarget = mainVisible
    ? concurrentChats?.main.inputReadContext?.target
    : undefined;
  const auxiliaryReplyTarget =
    isConversationVisible && (concurrentChats?.widthRatio ?? 0) > 0
      ? concurrentChats?.auxiliary?.inputReadContext?.target
      : undefined;
  const mainReplyKey = mainReplyTarget && conversationPeerKey(mainReplyTarget);
  const auxiliaryReplyKey =
    auxiliaryReplyTarget && conversationPeerKey(auxiliaryReplyTarget);
  const replyScope = useMemo(
    () => ({
      main: mainReplyTarget,
      auxiliary: auxiliaryReplyTarget,
      threads: mainThreads.projection,
    }),
    [mainReplyKey, auxiliaryReplyKey, mainThreads.projection],
  );
  const replyScopeRef = useRef(replyScope);
  replyScopeRef.current = replyScope;
  const windowOwner = concurrentChats?.main.inputReadContext?.ownerSessionId;
  const locateQuote = useCallback(
    (quote: ResolvedReply) => {
      const api = getWithMateApi();
      return api?.readSessionExecution && windowOwner
        ? locateReply(api, windowOwner, replyScope, quote)
        : Promise.resolve(null);
    },
    [windowOwner, replyScope],
  );
  const replyJump = useRef<{
    location: ReplyLocation;
    started: boolean;
  } | null>(null);
  const [replyJumpRevision, requestReplyJump] = useState(0);
  const selectedReplyFrame = useRef(mainThreads.selectedId);
  selectedReplyFrame.current = mainThreads.selectedId;
  /** 現在の表示範囲にある引用先だけを予約し、必要な Main スレッドを先に選択する。 */
  const openQuote = (location: ReplyLocation) => {
    if (!replyLocationIsProjected(replyScope, location)) return;
    replyJump.current = { location, started: false };
    if (
      location.column === "main" &&
      location.frameId !== mainThreads.selectedId
    )
      mainThreads.select(location.frameId);
    requestReplyJump((revision) => revision + 1);
  };
  /** 別のスレッドを手動で選んだら、以前の引用ジャンプを破棄する。 */
  const selectConversation = (id: string) => {
    if (id !== mainThreads.selectedId) replyJump.current = null;
    mainThreads.select(id);
  };
  useEffect(() => {
    const request = replyJump.current;
    if (!request) return;
    const { location } = request;
    /** ジャンプの準備中に対象や表示が変わった場合、以前の移動を無効にする。 */
    const isCurrent = () =>
      replyJump.current === request &&
      replyLocationIsProjected(replyScopeRef.current, location) &&
      (location.column !== "main" ||
        selectedReplyFrame.current === location.frameId);
    if (!isCurrent()) {
      replyJump.current = null;
      return;
    }
    if (request.started) return;
    const controls =
      location.column === "main"
        ? mainColumnControlsRef.current
        : auxiliaryColumnControlsRef.current;
    if (
      !controls ||
      controls.replyOwnerKey !== location.ownerKey ||
      (controls.frameId ?? "") !== location.frameId
    )
      return;
    request.started = true;
    controls.onJumpToReply(location.seq, location.sentKey, isCurrent);
  }, [
    replyJumpRevision,
    replyScope,
    mainThreads.selectedId,
    mainColumnControlsRef.current,
    auxiliaryColumnControlsRef.current,
  ]);
  const errorSurfaceId = useId();
  const skillButtonRef = useRef<HTMLButtonElement | null>(null);
  const showMessageViewModeControls =
    messageColumnProps.onQuoteMessageText !== undefined;
  useShortcutCommandHandler(
    SHORTCUT_COMMAND_IDS.messageToggleViewMode,
    () => {
      handleMessageViewModeChange((currentMode) =>
        currentMode === "preview" ? "source" : "preview",
      );
      return true;
    },
    showMessageViewModeControls,
  );
  useShortcutScope(
    "session",
    Boolean(concurrentChats || actionDockModeControl),
  );
  useShortcutCommandHandler(
    SHORTCUT_COMMAND_IDS.actionDockToggleMode,
    () => {
      actionDockModeControl?.onChange(
        actionDockModeControl.mode === "terminal" ? "prompt" : "terminal",
      );
      return true;
    },
    Boolean(actionDockModeControl),
  );
  const isTerminalMode = actionDockModeControl?.mode === "terminal";
  const dockModeSwitch = actionDockModeControl ? (
    <SessionActionDockModeSwitch {...actionDockModeControl} />
  ) : null;
  const previousDockModeRef = useRef(actionDockModeControl?.mode);
  const previousDockExpandedRef = useRef(isActionDockExpanded);
  useEffect(() => {
    if (
      actionDockModeControl &&
      !isTerminalMode &&
      isActionDockExpanded &&
      (previousDockModeRef.current !== actionDockModeControl.mode ||
        !previousDockExpandedRef.current)
    ) {
      composerProps.composerTextareaRef.current?.focus();
    }
    previousDockModeRef.current = actionDockModeControl?.mode;
    previousDockExpandedRef.current = isActionDockExpanded;
  }, [
    actionDockModeControl?.mode,
    isTerminalMode,
    isActionDockExpanded,
    composerProps.composerTextareaRef,
  ]);
  useShortcutCommandHandler(
    SHORTCUT_COMMAND_IDS.conversationToggleTarget,
    () => {
      if (
        managedSubagents?.child ||
        !concurrentChats ||
        concurrentChats.auxiliaryItems.length === 0
      ) {
        return false;
      }
      concurrentChats.onTargetChange(
        concurrentChats.target === "main" ? "auxiliary" : "main",
      );
      return true;
    },
    Boolean(concurrentChats),
  );
  useShortcutCommandHandler(
    SHORTCUT_COMMAND_IDS.mainScrollToBottom,
    () => {
      const controls = mainColumnControlsRef.current;
      const sessionId =
        concurrentChats?.mainSession?.id ?? concurrentChats?.main.sessionId;
      if (
        !controls ||
        controls.sessionId !== sessionId ||
        mainColumnElementRef.current?.closest(
          '[inert], [hidden], [aria-hidden="true"]',
        )
      )
        return false;
      controls.followLatest();
      return true;
    },
    Boolean(
      concurrentChats &&
      concurrentChats.mainContentReady !== false &&
      isConversationVisible &&
      concurrentChats.widthRatio < 1,
    ),
  );
  useShortcutCommandHandler(
    SHORTCUT_COMMAND_IDS.auxiliaryScrollToBottom,
    () => {
      const controls = auxiliaryColumnControlsRef.current;
      const sessionId =
        concurrentChats?.auxiliarySession?.id ??
        concurrentChats?.auxiliary?.sessionId;
      if (
        !controls ||
        controls.sessionId !== sessionId ||
        auxiliaryColumnElementRef.current?.closest(
          '[inert], [hidden], [aria-hidden="true"]',
        )
      )
        return false;
      controls.followLatest();
      return true;
    },
    Boolean(
      concurrentChats?.auxiliary &&
      isConversationVisible &&
      concurrentChats.widthRatio > 0,
    ),
  );

  const visibleErrorNotices = errorNotices.filter((notice) =>
    notice.message.trim(),
  );
  const renderedErrorNotices = visibleErrorNotices.map((notice, index) => ({
    ...notice,
    domId: `${errorSurfaceId}-notice-${index}`,
  }));
  const composerErrorDescriptionIds = renderedErrorNotices
    .filter((notice) => notice.relatedControl === "composer")
    .map((notice) => notice.domId)
    .join(" ");
  const resolvedMessageColumnProps =
    concurrentChats?.main ?? messageColumnProps;
  const managedChild = managedSubagents?.child;
  const targetDock = concurrentChats ? (
    <ConcurrentChatTargetDock
      chats={concurrentChats}
      disabled={!!managedChild}
    />
  ) : null;
  const viewingMainChild = Boolean(
    managedChild &&
    managedSubagents &&
    managedSubagents.callerKey ===
      conversationPeerKey(managedSubagents.mainCaller),
  );
  const viewingAuxiliaryChild = Boolean(
    managedChild &&
    managedSubagents?.auxiliaryCaller &&
    managedSubagents.callerKey ===
      conversationPeerKey(managedSubagents.auxiliaryCaller),
  );
  const auxiliaryVisible = Boolean(
    concurrentChats && isConversationVisible && concurrentChats.widthRatio > 0,
  );
  const handledScheduleRunJumpTokenRef = useRef<number>(0);
  useEffect(() => {
    if (
      !scheduleRunJump ||
      handledScheduleRunJumpTokenRef.current === scheduleRunJump.token
    ) {
      return;
    }
    if (scheduleRunJump.column === "main") {
      if (!mainVisible || viewingMainChild) {
        return;
      }
      if (mainThreads.selectedId !== "") {
        mainThreads.select("");
        return;
      }
    } else if (!auxiliaryVisible || viewingAuxiliaryChild) {
      return;
    }
    const controls =
      scheduleRunJump.column === "main"
        ? mainColumnControlsRef.current
        : auxiliaryColumnControlsRef.current;
    if (!controls || controls.sessionId !== scheduleRunJump.sessionId) {
      return;
    }
    const targetToken = scheduleRunJump.token;
    handledScheduleRunJumpTokenRef.current = targetToken;
    controls.onJumpToReply(
      scheduleRunJump.seq,
      undefined,
      () => handledScheduleRunJumpTokenRef.current === targetToken,
    );
  }, [
    scheduleRunJump,
    mainThreads.selectedId,
    mainVisible,
    auxiliaryVisible,
    viewingMainChild,
    viewingAuxiliaryChild,
    columnControlsRevision,
  ]);
  const [centralCollapseState, setCentralCollapseState] = useState({
    collapsed: false,
    causedByActionDock: false,
  });
  const collapsedDockForUserMentionTokenRef = useRef<number>(0);
  const handledUserMentionJumpTokenRef = useRef<number>(0);
  useEffect(() => {
    if (
      !userMentionJump ||
      handledUserMentionJumpTokenRef.current === userMentionJump.token
    ) {
      return;
    }
    const targetColumnElement =
      userMentionJump.column === "main"
        ? mainColumnElementRef.current
        : auxiliaryColumnElementRef.current;
    if (userMentionJump.column === "main") {
      if (!concurrentChats || !mainVisible || viewingMainChild) {
        return;
      }
    } else if (
      !concurrentChats?.auxiliary ||
      !auxiliaryVisible ||
      viewingAuxiliaryChild ||
      (concurrentChats.auxiliarySession?.id ??
        concurrentChats.auxiliary.sessionId) !== userMentionJump.sessionId
    ) {
      return;
    }
    const controls =
      userMentionJump.column === "main"
        ? mainColumnControlsRef.current
        : auxiliaryColumnControlsRef.current;
    if (
      !controls ||
      controls.isMounted?.() === false ||
      controls.sessionId !== userMentionJump.sessionId ||
      controls.incarnationId !== userMentionJump.incarnationId
    ) {
      return;
    }
    const isCentralHidden =
      centralCollapseState.collapsed ||
      Boolean(
        targetColumnElement?.closest("section.session-work-surface[inert]"),
      );
    if (isCentralHidden) {
      if (
        centralCollapseState.causedByActionDock &&
        isActionDockExpanded &&
        onCollapseActionDock &&
        collapsedDockForUserMentionTokenRef.current !== userMentionJump.token
      ) {
        collapsedDockForUserMentionTokenRef.current = userMentionJump.token;
        onCollapseActionDock();
      }
      return;
    }
    if (
      concurrentChats &&
      concurrentChats.widthRatio > 0 &&
      concurrentChats.widthRatio < 1 &&
      concurrentLayoutMode === "pending"
    ) {
      return;
    }
    const isTargetColumnHidden = Boolean(
      targetColumnElement?.closest('[inert], [hidden], [aria-hidden="true"]'),
    );
    const isInSingleChat =
      isSingleChat ||
      Boolean(
        targetColumnElement?.closest(
          ".session-concurrent-chat-columns.is-single-chat",
        ),
      );
    if (userMentionJump.column === "main") {
      if (isInSingleChat && concurrentChats.target !== "main") {
        concurrentChats.onTargetChange("main");
        return;
      }
      if (!targetColumnElement || isTargetColumnHidden) {
        return;
      }
      if (mainThreads.canRead && !mainThreads.ready) {
        return;
      }
      const nextFrameId = resolveMainMentionJumpFrame({
        frameMessageIndexes: mainThreads.frame?.messageIndexes,
        projection: mainThreads.projection,
        seq: userMentionJump.seq,
      });
      if (nextFrameId !== null && nextFrameId !== mainThreads.selectedId) {
        mainThreads.select(nextFrameId);
        return;
      }
      if (
        mainThreads.canRead &&
        (controls.frameId ?? "") !== mainThreads.selectedId
      ) {
        return;
      }
    } else {
      if (isInSingleChat && concurrentChats.target !== "auxiliary") {
        concurrentChats.onTargetChange("auxiliary");
        return;
      }
      if (!targetColumnElement || isTargetColumnHidden) {
        return;
      }
    }
    const targetToken = userMentionJump.token;
    handledUserMentionJumpTokenRef.current = targetToken;
    void controls.onJumpToReply(
      userMentionJump.seq,
      undefined,
      () => handledUserMentionJumpTokenRef.current === targetToken,
      { expandCollapsed: true },
    );
  }, [
    userMentionJump,
    concurrentChats?.auxiliary,
    concurrentChats?.auxiliarySession?.id,
    concurrentChats?.onTargetChange,
    concurrentChats?.target,
    concurrentChats?.widthRatio,
    concurrentLayoutMode,
    isActionDockExpanded,
    centralCollapseState,
    isSingleChat,
    mainThreads.canRead,
    mainThreads.ready,
    mainThreads.frame,
    mainThreads.projection,
    mainThreads.selectedId,
    mainVisible,
    auxiliaryVisible,
    onCollapseActionDock,
    viewingMainChild,
    viewingAuxiliaryChild,
    columnControlsRevision,
  ]);
  const managedCaller = viewingMainChild
    ? managedSubagents?.mainCaller
    : viewingAuxiliaryChild
      ? managedSubagents?.auxiliaryCaller
      : null;
  const [childDetails, setChildDetails] = useState<
    | import("../../src-shared/auxiliary/auxiliary-session-state.js").AuxiliarySession
    | null
  >(null);
  const [childReadError, setChildReadError] = useState<{
    id: string;
    message: string;
  } | null>(null);
  const [childReadRevision, retryChildRead] = useState(0);
  const managedApi = managedSubagents?.api;
  /** 保存された呼出元の一覧に属する子だけを、同じ列の詳細として開く。 */
  const withManagedRecipient = (context?: TurnInputReadContext) =>
    context && managedSubagents
      ? {
          ...context,
          /** 呼出元と子の世代を照合してから閲覧する列を切り替える。 */
          openManagedChild: async (id: string, incarnationId: string) => {
            const child = await readManagedSubagentForView(
              managedSubagents.api,
              context.target,
              id,
              incarnationId,
            );
            if (!child) throw new Error("The Managed Subagent is unavailable.");
            managedSubagents.onSelect(context.target, child);
          },
        }
      : context;
  const childId = managedChild?.id;
  const childIncarnation = managedChild?.createdAt;
  useEffect(() => {
    if (!managedApi || !childId) return;
    let active = true;
    let revision = 0;
    /** 開いている子の履歴だけを読み直す。 */
    const reload = () => {
      const read = ++revision;
      setChildReadError(null);
      void managedApi
        .getAuxiliarySession(childId)
        .then((session) => {
          if (active && revision === read) {
            if (session?.createdAt === childIncarnation)
              setChildDetails(session);
            else
              setChildReadError({
                id: childId,
                message: "Could not load conversations.",
              });
          }
        })
        .catch((error: unknown) => {
          if (active && revision === read)
            setChildReadError({
              id: childId,
              message: error instanceof Error ? error.message : String(error),
            });
        });
    };
    reload();
    const unsubscribe = managedApi.subscribeSessionInvalidation(reload);
    return () => {
      active = false;
      unsubscribe();
    };
  }, [managedApi, childId, childIncarnation, childReadRevision]);
  const managedColumnApi = useMemo(
    () =>
      managedApi && {
        getConversationPage: managedApi.getConversationPage,
        getLiveSessionRun: managedApi.getLiveSessionRun,
        subscribeLiveSessionRun: managedApi.subscribeLiveSessionRun,
        listSessionTurnQueue: managedApi.listSessionTurnQueue,
        getSessionTurnQueueReceipt: managedApi.getSessionTurnQueueReceipt,
        onSessionTurnQueueChanged: managedApi.onSessionTurnQueueChanged,
        resolveLiveApproval: managedApi.resolveLiveApproval,
        resolveLiveElicitation: managedApi.resolveLiveElicitation,
        getSessionMessageArtifact: managedApi.getSessionMessageArtifact,
        searchConversation: managedApi.searchConversation,
        listConversationNavigator: managedApi.listConversationNavigator,
        cancelConversationQuery: managedApi.cancelConversationQuery,
      },
    [managedApi],
  );
  const detail =
    childDetails?.id === managedChild?.id &&
    childDetails?.createdAt === managedChild?.createdAt
      ? childDetails
      : null;
  const detailError =
    childReadError?.id === childId ? (childReadError?.message ?? "") : "";
  const managedChildColumn = useMemo(
    () =>
      managedChild && managedSubagents && managedCaller ? (
        <ConversationMessageColumn
          key={JSON.stringify([managedChild.id, managedChild.createdAt])}
          session={{
            id: managedChild.id,
            incarnationId: managedChild.createdAt,
            provider: managedChild.provider,
            runState: detail?.runState ?? managedChild.runState,
            updatedAt: detail?.updatedAt,
            messages: detail?.messages,
            messageCount: detail?.messageCount,
            characterId: managedChild.characterId,
            character: managedChild.character,
            characterIconPath: managedChild.characterIconPath,
            characterThemeColors: detail?.characterRuntimeSnapshot?.theme,
          }}
          messageSourceKind="auxiliary"
          enabled={isConversationVisible}
          suppressReadObservation={suppressConversationRead}
          navigatorActive={
            messageNavigatorActive && screenProps.isRightPaneVisible !== false
          }
          stateCache={conversationStateCacheRef.current}
          api={managedColumnApi}
          onColumnControls={handleManagedColumnControls}
          onColumnControlsUnmount={handleManagedColumnControlsUnmount}
          baseProps={{
            ...resolvedMessageColumnProps,
            sessionId: managedChild.id,
            provider: managedChild.provider,
            character: {
              ...resolvedMessageColumnProps.character,
              id: managedChild.characterId ?? managedChild.id,
              name: managedChild.character ?? managedChild.title,
              iconPath: managedChild.characterIconPath ?? "",
              description: managedChild.characterDescription ?? "",
            },
            messages: [],
            isContentActive: true,
            elicitationDisabled: false,
            messageViewMode: renderedMessageViewMode,
            onSelectReply: undefined,
            onQuoteMessageText: undefined,
            onToggleMessageBookmark: undefined,
            inputReadContext: {
              ownerSessionId: managedSubagents.mainCaller.sessionId,
              target: {
                kind: "auxiliary",
                sessionId: managedChild.id,
                incarnationId: managedChild.createdAt,
                mainSessionId: managedSubagents.mainCaller.sessionId,
                mainIncarnationId: managedSubagents.mainCaller.incarnationId,
              },
              readOnly: true,
              managedCaller,
              /** 送信先は保ったまま、この子を開いた列だけ元へ戻す。 */
              returnToManagedCaller: () =>
                managedSubagents.onSelect(managedCaller, null),
            },
            turnSubmissions: undefined,
            onTurnReceiptsObserved: undefined,
            conversationPaging:
              !detail || detailError
                ? {
                    loading: !detailError,
                    error: detailError,
                    /** 最初のページを同じ子から取得し直す。 */
                    onRetry: () => retryChildRead((revision) => revision + 1),
                  }
                : undefined,
          }}
        />
      ) : null,
    [
      managedChild,
      managedSubagents?.mainCaller,
      managedSubagents?.onSelect,
      managedCaller,
      detail,
      detailError,
      isConversationVisible,
      suppressConversationRead,
      messageNavigatorActive,
      screenProps.isRightPaneVisible,
      managedColumnApi,
      handleManagedColumnControls,
      resolvedMessageColumnProps,
      renderedMessageViewMode,
    ],
  );
  const activeConcurrentPane: "main" | "auxiliary" | null = concurrentChats
    ? viewingMainChild
      ? "main"
      : viewingAuxiliaryChild
        ? "auxiliary"
        : concurrentChats.target
    : null;
  const rawTargetColumnControls =
    concurrentChats?.target === "auxiliary"
      ? auxiliaryColumnControlsRef.current
      : mainColumnControlsRef.current;
  const targetSessionId =
    concurrentChats?.target === "auxiliary"
      ? (concurrentChats.auxiliarySession?.id ??
        concurrentChats.auxiliary?.sessionId)
      : (concurrentChats?.mainSession?.id ?? concurrentChats?.main?.sessionId);
  const targetColumnControls =
    rawTargetColumnControls?.sessionId === targetSessionId
      ? rawTargetColumnControls
      : null;
  const historyColumnControls = managedChild
    ? managedColumnControlsRef.current?.sessionId === managedChild.id
      ? managedColumnControlsRef.current
      : null
    : targetColumnControls;
  const captureMessageListSendRef = concurrentChats?.captureMessageListSendRef;
  useLayoutEffect(() => {
    if (!captureMessageListSendRef) return;
    captureMessageListSendRef.current = (sessionId) => {
      const controls = [
        mainColumnControlsRef.current,
        auxiliaryColumnControlsRef.current,
      ].find((candidate) => candidate?.sessionId === sessionId);
      return (
        controls?.captureMessageListSend(
          concurrentChats?.scrollToLatestOnSend ?? true,
        ) ?? (() => {})
      );
    };
    return () => {
      captureMessageListSendRef.current = null;
    };
  }, [captureMessageListSendRef, concurrentChats?.scrollToLatestOnSend]);
  const resolvedHeaderProps = concurrentChats
    ? {
        ...headerProps,
        actions: (
          <>
            {createMessageCollapseHeaderAction({
              allMessagesCollapsed:
                historyColumnControls?.allMessagesCollapsed ?? false,
              disabled:
                !historyColumnControls?.messageCollapseTargetKeys.length,
              /** 一括開閉は選択中の会話列の完了メッセージにだけ適用する。 */
              onToggle: () =>
                historyColumnControls?.onToggleAllMessageCollapse(),
            })}
            {headerProps.actions}
          </>
        ),
      }
    : headerProps;

  const resolvedRightPaneProps =
    concurrentChats && screenProps.rightPaneProps
      ? {
          ...screenProps.rightPaneProps,
          messageNavigatorEntries:
            historyColumnControls?.messageNavigatorEntries ??
            (managedChild
              ? []
              : screenProps.rightPaneProps.messageNavigatorEntries),
          messageNavigatorPage: historyColumnControls?.messageNavigatorPage,
          messageNavigatorSessionId:
            screenProps.rightPaneProps.messageNavigatorSessionId === undefined
              ? undefined
              : (managedChild?.id ??
                historyColumnControls?.sessionId ??
                screenProps.rightPaneProps.messageNavigatorSessionId),
          onJumpToMessage:
            historyColumnControls?.onJumpToMessage ??
            (managedChild
              ? undefined
              : screenProps.rightPaneProps.onJumpToMessage),
          onMessageNavigatorActiveChange: setMessageNavigatorActive,
        }
      : screenProps.rightPaneProps;

  // 通知の操作ではまず会話を表示し、その列が描画されてからリクエストの位置へ移動する。
  const followAfterRevealRef = useRef(false);
  const revealFrameRef = useRef<number | null>(null);
  const revealRequestRef = useRef<(() => boolean) | null>(null);
  revealRequestRef.current = targetColumnControls?.revealRequest ?? null;
  useEffect(() => {
    if (
      !followAfterRevealRef.current ||
      !isConversationVisible ||
      !targetColumnControls
    )
      return;
    if (concurrentChats?.target === "main" && mainThreads.canRead) {
      if (
        !mainThreads.ready ||
        (targetColumnControls.frameId ?? "") !== mainThreads.selectedId
      )
        return;
      const liveFrame = targetColumnControls.liveFrameId ?? "";
      if (liveFrame !== mainThreads.selectedId) {
        selectConversation(liveFrame);
        return;
      }
    }
    followAfterRevealRef.current = false;
    // 保留中のリクエストフォームを表示範囲に入れる。スクロールでフォーカスや回答は行わない。
    targetColumnControls.followLatest();
    // 再表示した列は実行中の状態に追いつき、以前の位置を非同期に復元するため、
    // 位置が落ち着くまでフォームを表示範囲内に保つ。
    let frames = 0;
    let settledFrames = 0;
    /** 再表示後の位置が安定するか上限に達するまで、保留フォームを画面内に収める。 */
    const poll = () => {
      revealFrameRef.current = null;
      settledFrames = revealRequestRef.current?.() ? settledFrames + 1 : 0;
      if (settledFrames >= 20 || ++frames >= 120) return;
      revealFrameRef.current = window.requestAnimationFrame(poll);
    };
    revealFrameRef.current = window.requestAnimationFrame(poll);
  }, [
    isConversationVisible,
    targetColumnControls,
    concurrentChats?.target,
    mainThreads.canRead,
    mainThreads.ready,
    mainThreads.selectedId,
    mainThreads.select,
  ]);
  useEffect(
    () => () => {
      if (revealFrameRef.current !== null)
        window.cancelAnimationFrame(revealFrameRef.current);
    },
    [],
  );
  const attentionControl = conversationAttention ? (
    <ConversationAttentionButton
      attention={{
        ...conversationAttention,
        /** 新着通知だけの場合は表示を切り替えるだけとし、保留操作があればその位置も表示する。 */
        onShowConversation: (kinds) => {
          followAfterRevealRef.current = kinds.some(
            (kind) => kind !== "new-messages",
          );
          conversationAttention.onShowConversation(kinds);
        },
      }}
    />
  ) : null;

  const recoveryControls =
    recoveryActions &&
    (recoveryActions.retryState ||
      recoveryActions.latestTurnLoading ||
      recoveryActions.latestTurnError) ? (
      <SessionRecoveryActions
        key={recoveryActions.requestKey}
        {...recoveryActions}
      />
    ) : null;

  return (
    <ReplyQuoteNavigationContext.Provider
      value={{
        locate: locateQuote,
        /** 送信済み指示の引用先を、現在の会話表示範囲に限定して探す。 */
        locateSent: (source, item) =>
          locateSentInstruction(replyScope, source, item),
        open: openQuote,
      }}
    >
      <SessionChatScreen
        {...screenProps}
        onConcurrentLayoutModeChange={setConcurrentLayoutMode}
        onCentralCollapsedChange={setCentralCollapseState}
        rightPane={
          renderRightPane ? (
            <SessionPaneErrorBoundary>
              {renderRightPane(
                {
                  messageNavigatorEntries:
                    historyColumnControls?.messageNavigatorEntries,
                  messageNavigatorPage:
                    historyColumnControls?.messageNavigatorPage,
                  messageNavigatorSessionId:
                    managedChild?.id ??
                    historyColumnControls?.sessionId ??
                    targetSessionId,
                  onJumpToMessage: historyColumnControls?.onJumpToMessage,
                  onMessageNavigatorActiveChange: setMessageNavigatorActive,
                },
                screenProps.isRightPaneVisible !== false &&
                  !screenProps.isSidePaneBudgetCollapsed,
              )}
            </SessionPaneErrorBoundary>
          ) : resolvedRightPaneProps ? (
            <SessionPaneErrorBoundary>
              <SessionContextPane {...resolvedRightPaneProps} />
            </SessionPaneErrorBoundary>
          ) : (
            screenProps.rightPane
          )
        }
        header={<SessionHeader {...resolvedHeaderProps} />}
        isHeaderVisible={isHeaderExpanded}
        isActionDockExpanded={isActionDockExpanded}
        errorSurface={
          renderedErrorNotices.length > 0 ? (
            <div
              className="chat-error-surface"
              role="region"
              aria-label="Chat error"
            >
              {renderedErrorNotices.map((notice) => (
                <div
                  key={notice.id}
                  id={notice.domId}
                  className="chat-error-notice"
                  role="alert"
                >
                  <div className="chat-error-copy">
                    <p>{notice.message}</p>
                    {notice.details && notice.details.length > 0 ? (
                      <ul>
                        {notice.details.map((detail, index) => (
                          <li key={`${notice.id}-detail-${index}`}>{detail}</li>
                        ))}
                      </ul>
                    ) : null}
                  </div>
                  {notice.actionLabel && notice.onAction ? (
                    <button
                      className="drawer-toggle compact secondary"
                      type="button"
                      onClick={notice.onAction}
                      disabled={notice.isActionDisabled}
                    >
                      {notice.actionLabel}
                    </button>
                  ) : null}
                  {notice.onDismiss ? (
                    <button
                      className="chat-error-dismiss"
                      type="button"
                      onClick={notice.onDismiss}
                      aria-label={notice.dismissLabel ?? "Dismiss error"}
                    >
                      ×
                    </button>
                  ) : null}
                </div>
              ))}
            </div>
          ) : null
        }
        supportingSurface={
          additionalDirectoryListProps ? (
            <ChatAdditionalDirectoryList {...additionalDirectoryListProps} />
          ) : null
        }
        workSurfaceOverlay={
          skillPickerProps ? (
            <ChatSkillPickerPanel
              {...skillPickerProps}
              onDismiss={() => {
                skillPickerProps.onDismiss();
                skillButtonRef.current?.focus();
              }}
            />
          ) : null
        }
        mainHeader={
          concurrentChats && mainThreads.canRead ? (
            <div className="main-thread-header">
              <div className="managed-subagent-header">
                {!viewingMainChild ? (
                  <SessionSwitcher
                    ariaLabel="Main conversation"
                    className="concurrent-chat-session-switcher"
                    options={threadOptions}
                    selectedId={mainThreads.selectedId}
                    searchable
                    onSelect={selectConversation}
                    onMove={(direction) => {
                      const index = threadOptions.findIndex(
                        ({ id }) => id === mainThreads.selectedId,
                      );
                      selectConversation(
                        threadOptions[
                          (index + direction + threadOptions.length) %
                            threadOptions.length
                        ].id,
                      );
                    }}
                  />
                ) : null}
                {managedSubagents ? (
                  <ManagedSubagentSwitcher
                    key={conversationPeerKey(managedSubagents.mainCaller)}
                    api={managedSubagents.api}
                    caller={managedSubagents.mainCaller}
                    onShareSessionMenu={onShareSessionMenu}
                    child={viewingMainChild ? managedSubagents.child : null}
                    onSelect={(child) =>
                      managedSubagents.onSelect(
                        managedSubagents.mainCaller,
                        child,
                      )
                    }
                  />
                ) : null}
                {!viewingMainChild ? (
                  <div
                    ref={setMainWarningSlot}
                    className="conversation-warning-slot"
                  />
                ) : null}
              </div>
              {!viewingMainChild && mainThreads.error ? (
                <div className="main-thread-feedback">
                  <span role="alert">{mainThreads.error}</span>
                  <button
                    type="button"
                    className="drawer-toggle compact secondary"
                    onClick={mainThreads.retry}
                  >
                    Retry Conversations
                  </button>
                </div>
              ) : null}
              {!viewingMainChild && concurrentChats.mainContentReady !== false
                ? concurrentChats.mainReadFeedback
                : null}
            </div>
          ) : null
        }
        messageColumn={
          <div
            ref={mainColumnElementRef}
            id="session-main-chat-pane"
            className="concurrent-chat-column-content"
          >
            {!viewingMainChild &&
            (!mainThreads.canRead ||
              concurrentChats?.mainContentReady === false)
              ? concurrentChats?.mainReadFeedback
              : null}
            {!viewingMainChild &&
            mainVisible &&
            mainThreads.loading &&
            !mainThreads.ready ? (
              <LoadingIndicator
                className="concurrent-chat-state"
                label="Loading conversations"
              />
            ) : null}
            {viewingMainChild ? (
              managedChildColumn
            ) : concurrentChats &&
              (concurrentChats.mainContentReady === false ||
                !mainThreads.ready) ? null : concurrentChats ? (
              <ConversationMessageColumn
                session={
                  concurrentChats.mainSession ?? {
                    id: resolvedMessageColumnProps.sessionId,
                  }
                }
                messageSourceKind="session"
                suppressReadObservation={suppressConversationRead}
                readNavigation={
                  readNavigation?.column === "main" ? readNavigation : undefined
                }
                onReadNavigationVisible={onReadNavigationVisible}
                warningHeader={mainWarningHeader}
                composerRegistry={composerProps.composerController?.registry}
                baseProps={{
                  ...resolvedMessageColumnProps,
                  inputReadContext: withManagedRecipient(
                    concurrentChats.main.inputReadContext,
                  ),
                  onQuoteMessageText: managedChild
                    ? undefined
                    : resolvedMessageColumnProps.onQuoteMessageText,
                  isContentActive:
                    !managedChild &&
                    (resolvedMessageColumnProps.isContentActive ?? true) &&
                    concurrentChats.target === "main",
                  isInactivePane: activeConcurrentPane === "auxiliary",
                  messageViewMode: renderedMessageViewMode,
                }}
                enabled={mainVisible}
                canObserveUserMentionRead={
                  mainVisible &&
                  !viewingMainChild &&
                  (!isSingleChat || concurrentChats.target === "main")
                }
                api={concurrentChats.api}
                liveRun={concurrentChats.mainLiveRun}
                stateCache={conversationStateCacheRef.current}
                frame={mainThreads.frame}
                mainThreads={mainThreads.projection}
                showAllThreads={mainThreads.showAllThreads}
                onColumnControls={handleMainColumnControls}
                onColumnControlsUnmount={handleMainColumnControlsUnmount}
                navigatorActive={
                  messageNavigatorActive &&
                  screenProps.isRightPaneVisible !== false &&
                  concurrentChats.target === "main"
                }
              />
            ) : (
              <StableSessionMessageColumn
                {...resolvedMessageColumnProps}
                messageViewMode={renderedMessageViewMode}
              />
            )}
          </div>
        }
        auxiliaryHeader={
          concurrentChats &&
          concurrentChats.widthRatio > 0 &&
          (concurrentChats.auxiliaryItems.length > 0 ||
            concurrentChats.onAddAuxiliary) ? (
            <div className="managed-subagent-header">
              {!viewingAuxiliaryChild ? (
                <SessionSwitcher
                  ariaLabel="Auxiliary conversation"
                  className="concurrent-chat-session-switcher"
                  options={concurrentChats.auxiliaryItems}
                  selectedId={concurrentChats.selectedAuxiliaryId ?? ""}
                  emptyLabel=""
                  currentAction={
                    concurrentChats.onAddAuxiliary ? (
                      <button
                        type="button"
                        className="session-switcher-add-button"
                        aria-label="Add Auxiliary"
                        title="Add Auxiliary"
                        onClick={concurrentChats.onAddAuxiliary}
                        disabled={concurrentChats.isAddAuxiliaryDisabled}
                      >
                        +
                      </button>
                    ) : null
                  }
                  searchable
                  onMove={(direction) => {
                    const items = concurrentChats.auxiliaryItems;
                    const current = items.findIndex(
                      (item) => item.id === concurrentChats.selectedAuxiliaryId,
                    );
                    if (current < 0 || items.length < 2) return;
                    concurrentChats.onSelectAuxiliary(
                      items[(current + direction + items.length) % items.length]
                        .id,
                    );
                  }}
                  onSelect={concurrentChats.onSelectAuxiliary}
                  onOptionContextMenu={onShareSessionMenu}
                />
              ) : null}
              {managedSubagents?.auxiliaryCaller ? (
                <ManagedSubagentSwitcher
                  key={conversationPeerKey(managedSubagents.auxiliaryCaller)}
                  api={managedSubagents.api}
                  caller={managedSubagents.auxiliaryCaller}
                  onShareSessionMenu={onShareSessionMenu}
                  child={viewingAuxiliaryChild ? managedSubagents.child : null}
                  onSelect={(child) =>
                    managedSubagents.onSelect(
                      managedSubagents.auxiliaryCaller!,
                      child,
                    )
                  }
                />
              ) : null}
              {!viewingAuxiliaryChild ? (
                <div
                  ref={setAuxiliaryWarningSlot}
                  className="conversation-warning-slot"
                />
              ) : null}
            </div>
          ) : null
        }
        auxiliaryMessageColumn={
          concurrentChats ? (
            <div
              ref={auxiliaryColumnElementRef}
              id="session-auxiliary-chat-pane"
              className="concurrent-chat-column-content"
            >
              {viewingAuxiliaryChild ? (
                managedChildColumn
              ) : concurrentChats.auxiliary ? (
                <>
                  <ConversationMessageColumn
                    suppressReadObservation={suppressConversationRead}
                    readNavigation={
                      readNavigation?.column === "auxiliary"
                        ? readNavigation
                        : undefined
                    }
                    onReadNavigationVisible={onReadNavigationVisible}
                    session={
                      concurrentChats.auxiliarySession ?? {
                        id: concurrentChats.auxiliary.sessionId,
                      }
                    }
                    messageSourceKind="auxiliary"
                    warningHeader={auxiliaryWarningHeader}
                    composerRegistry={
                      composerProps.composerController?.registry
                    }
                    baseProps={{
                      ...concurrentChats.auxiliary,
                      inputReadContext: withManagedRecipient(
                        concurrentChats.auxiliary.inputReadContext,
                      ),
                      onQuoteMessageText: managedChild
                        ? undefined
                        : concurrentChats.auxiliary.onQuoteMessageText,
                      isContentActive:
                        !managedChild &&
                        (concurrentChats.auxiliary.isContentActive ?? true) &&
                        concurrentChats.target === "auxiliary",
                      isInactivePane: activeConcurrentPane === "main",
                      messageViewMode: renderedMessageViewMode,
                    }}
                    enabled={
                      isConversationVisible && concurrentChats.widthRatio > 0
                    }
                    canObserveUserMentionRead={
                      auxiliaryVisible &&
                      !viewingAuxiliaryChild &&
                      (!isSingleChat || concurrentChats.target === "auxiliary")
                    }
                    api={concurrentChats.api}
                    liveRun={concurrentChats.auxiliaryLiveRun}
                    stateCache={conversationStateCacheRef.current}
                    onColumnControls={handleAuxiliaryColumnControls}
                    onColumnControlsUnmount={
                      handleAuxiliaryColumnControlsUnmount
                    }
                    navigatorActive={
                      messageNavigatorActive &&
                      screenProps.isRightPaneVisible !== false &&
                      concurrentChats.target === "auxiliary"
                    }
                  />
                  {concurrentChats.error ? (
                    <div className="auxiliary-chat-refresh-error" role="alert">
                      {concurrentChats.error}
                    </div>
                  ) : null}
                </>
              ) : concurrentChats.loading ? (
                <LoadingIndicator
                  label="Loading Auxiliary"
                  className="concurrent-chat-state"
                />
              ) : concurrentChats.error ? (
                <div className="concurrent-chat-state" role="alert">
                  {concurrentChats.error}
                </div>
              ) : null}
            </div>
          ) : null
        }
        auxiliarySplitter={
          concurrentChats ? (
            <ConcurrentChatSplitter
              widthRatio={concurrentChats.widthRatio}
              onWidthRatioChange={concurrentChats.onWidthRatioChange}
              onWidthRatioCommit={concurrentChats.onWidthRatioCommit}
            />
          ) : null
        }
        isAuxiliaryVisible={Boolean(concurrentChats)}
        auxiliaryWidthRatio={
          concurrentChats ? concurrentChats.widthRatio : undefined
        }
        concurrentTarget={activeConcurrentPane ?? undefined}
        actionDock={
          <div
            className={`session-action-dock${isActionDockExpanded ? "" : " compact"}`}
            onClick={
              isActionDockExpanded
                ? undefined
                : (event) => {
                    if (
                      event.defaultPrevented ||
                      (event.target as Element).closest("button")
                    ) {
                      return;
                    }
                    if (isTerminalMode)
                      actionDockModeControl?.onChange("terminal");
                    else compactActionDockProps.onExpand();
                  }
            }
          >
            <SessionRecoveryAnnouncement recovery={recoveryActions} />
            <ConversationAttentionAnnouncement
              attention={conversationAttention}
            />
            <div
              className={`session-action-dock-content session-action-dock-expanded-content${
                isActionDockExpanded && !isTerminalMode ? " is-active" : ""
              }`}
              aria-hidden={!isActionDockExpanded || isTerminalMode}
              inert={!isActionDockExpanded || isTerminalMode}
            >
              <SessionComposerExpanded
                {...composerProps}
                isActive={isActionDockExpanded && !isTerminalMode}
                recoveryActions={
                  isActionDockExpanded && !isTerminalMode
                    ? recoveryControls
                    : null
                }
                attentionControl={
                  isActionDockExpanded && !isTerminalMode
                    ? attentionControl
                    : null
                }
                providerQuota={
                  isActionDockExpanded && !isTerminalMode ? providerQuota : null
                }
                externalErrorDescriptionIds={
                  [
                    composerProps.externalErrorDescriptionIds,
                    composerErrorDescriptionIds,
                  ]
                    .filter(Boolean)
                    .join(" ") || undefined
                }
                showJumpToBottom={
                  concurrentChats
                    ? false
                    : targetColumnControls
                      ? !targetColumnControls.isMessageListFollowing
                      : composerProps.showJumpToBottom
                }
                onJumpToBottom={
                  targetColumnControls?.followLatest ??
                  composerProps.onJumpToBottom
                }
                onSendOrCancel={composerProps.onSendOrCancel}
                skillButtonRef={skillButtonRef}
                showMessageViewModeControls={showMessageViewModeControls}
                messageViewMode={messageViewMode}
                onMessageViewModeChange={handleMessageViewModeChange}
                targetDock={targetDock}
                dockModeSwitch={dockModeSwitch}
              />
            </div>
            <div
              className={`session-action-dock-content session-action-dock-compact-content${
                isActionDockExpanded ? "" : " is-active"
              }`}
              aria-hidden={isActionDockExpanded}
              inert={isActionDockExpanded}
            >
              <SessionActionDockCompactRow
                {...compactActionDockProps}
                recoveryActions={
                  !isActionDockExpanded ? recoveryControls : null
                }
                attentionControl={
                  !isActionDockExpanded ? attentionControl : null
                }
                providerQuota={!isActionDockExpanded ? providerQuota : null}
                onJumpToBottom={
                  targetColumnControls?.followLatest ??
                  compactActionDockProps.onJumpToBottom
                }
                showJumpToBottom={
                  concurrentChats
                    ? false
                    : targetColumnControls
                      ? !targetColumnControls.isMessageListFollowing
                      : compactActionDockProps.showJumpToBottom
                }
                showMessageViewModeControls={showMessageViewModeControls}
                messageViewMode={messageViewMode}
                onMessageViewModeChange={handleMessageViewModeChange}
                targetDock={targetDock}
                dockModeSwitch={dockModeSwitch}
              />
            </div>
            {terminalContent ? (
              <div
                className={`session-action-dock-content session-action-dock-terminal-content${isActionDockExpanded && isTerminalMode ? " is-active" : ""}`}
                aria-hidden={!isActionDockExpanded || !isTerminalMode}
                inert={!isActionDockExpanded || !isTerminalMode}
              >
                <SessionActionDockCompactRow
                  {...compactActionDockProps}
                  recoveryActions={
                    isActionDockExpanded && isTerminalMode
                      ? recoveryControls
                      : null
                  }
                  attentionControl={
                    isActionDockExpanded && isTerminalMode
                      ? attentionControl
                      : null
                  }
                  providerQuota={
                    isActionDockExpanded && isTerminalMode
                      ? providerQuota
                      : null
                  }
                  showExpandControl={false}
                  showJumpToBottom={
                    concurrentChats
                      ? false
                      : targetColumnControls
                        ? !targetColumnControls.isMessageListFollowing
                        : compactActionDockProps.showJumpToBottom
                  }
                  onJumpToBottom={
                    targetColumnControls?.followLatest ??
                    compactActionDockProps.onJumpToBottom
                  }
                  showMessageViewModeControls={showMessageViewModeControls}
                  messageViewMode={messageViewMode}
                  onMessageViewModeChange={handleMessageViewModeChange}
                  targetDock={targetDock}
                  dockModeSwitch={dockModeSwitch}
                />
                {terminalContent}
              </div>
            ) : null}
          </div>
        }
      />
    </ReplyQuoteNavigationContext.Provider>
  );
}

/** チャット用のヘッダー展開操作を共通の取っ手として描画する。 */
export function ChatHeaderHandle(props: ChatHeaderHandleProps) {
  return <SessionHeaderHandle {...props} />;
}

/** 共通の外枠で状態を案内し、専用の内容がなければ指定の文を表示する。 */
export function ChatWindowStatusScreen({
  message,
  className = "",
  children,
}: ChatWindowStatusScreenProps) {
  return (
    <main
      className={`page-shell session-page${className ? ` ${className}` : ""}`}
    >
      <section className="session-work-surface chat-panel" aria-live="polite">
        {children ?? <p className="session-message-empty">{message}</p>}
      </section>
    </main>
  );
}

/** 内容がない場合にも、共通レイアウトで右ペインの領域と読み上げ名を保つ。 */
export function ChatRightPaneShell({
  ariaLabel,
  className = "",
}: ChatRightPaneShellProps) {
  return (
    <aside
      className={`session-context-pane session-context-pane-header-expanded${
        className ? ` ${className}` : ""
      }`}
      aria-label={ariaLabel}
    />
  );
}
