import { SelectionActionOverlayBoundary } from "../conversation/selection-action-overlay-context.js";
import { ButtonContent } from "../../ui/button-content.js";
import { sessionContextMenuTrigger } from "../../ui/session-context-menu-trigger.js";
import {
  createContext,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEventHandler,
  type ReactNode,
  type RefObject,
} from "react";

import type { LiveBackgroundTask } from "../../../src-shared/session/runtime-state.js";
import type { SessionMonitorContextMenuPoint } from "../../../src-shared/window/withmate-window-types.js";

import type { ChatWindowModeKind } from "../../chat/chat-window-mode.js";
import { SessionHeaderIcon } from "./session-header-icon.js";
import {
  SESSION_ACTION_DOCK_ID,
  SESSION_HEADER_DOCK_ID,
  SESSION_LEFT_PANE_ID,
  SESSION_RIGHT_PANE_ID,
} from "./chat-dock-splitter.js";
import type { SessionRole } from "../../../src-shared/session/session-role.js";

const SESSION_ROLE_LABELS: Record<SessionRole, string> = {
  standalone: "Standalone",
  "overall-coordinator": "Overall Coordinator",
  "task-coordinator": "Task Coordinator",
  executor: "Worker",
};

/** タイトル編集の状態と、Workspace・Session Folder・管理メニューの操作を受け取る。 */
export type SessionHeaderProps = {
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
  showRenameButton?: boolean;
  showTerminalButton?: boolean;
  isTerminalDisabled?: boolean;
  showDeleteButton?: boolean;
  deleteActionLabel?: string;
  workspaceActions?: ReactNode;
  sessionFilesActions?: ReactNode;
  actions?: ReactNode;
  onTogglePin?: () => void;
  onTitleContextMenu?: (point: SessionMonitorContextMenuPoint) => void;
  onOpenTerminal: () => void;
  onOpenExternalTerminal?: () => void;
  onTitleDraftChange: (value: string) => void;
  onTitleInputKeyDown: KeyboardEventHandler<HTMLInputElement>;
  onSaveTitle: () => void;
  onCancelTitleEdit: () => void;
  onStartTitleEdit: () => void;
  onDeleteSession: () => void;
};

/** 通常表示とタイトル編集を切り替え、低頻度のセッション操作をメニューにまとめる。 */
export function SessionHeader({
  sessionRole,
  isRoleChangePending = false,
  roleChangeBlockedByOrchestration = false,
  onPromoteToOverallCoordinator,
  taskTitle,
  isEditingTitle,
  titleDraft,
  isRunning,
  isReadOnly = false,
  isPinned = false,
  isPinPending = false,
  showRenameButton = true,
  showTerminalButton = true,
  isTerminalDisabled = false,
  showDeleteButton = true,
  deleteActionLabel = "Delete",
  workspaceActions,
  sessionFilesActions,
  actions,
  onTogglePin,
  onTitleContextMenu,
  onOpenTerminal,
  onOpenExternalTerminal,
  onTitleDraftChange,
  onTitleInputKeyDown,
  onSaveTitle,
  onCancelTitleEdit,
  onStartTitleEdit,
  onDeleteSession,
}: SessionHeaderProps) {
  const sessionActionsRef = useRef<HTMLDetailsElement | null>(null);
  const sessionActionsTriggerRef = useRef<HTMLElement | null>(null);
  const [isSessionActionsOpen, setIsSessionActionsOpen] = useState(false);

  useEffect(() => {
    if (!isSessionActionsOpen) {
      return;
    }

    /** メニュー内部の操作は残し、外側でポインターを押したら閉じる。 */
    const closeOnOutsidePointerDown = (event: PointerEvent) => {
      if (
        event.target &&
        !sessionActionsRef.current?.contains(event.target as Node)
      ) {
        setIsSessionActionsOpen(false);
      }
    };

    document.addEventListener("pointerdown", closeOnOutsidePointerDown);
    return () =>
      document.removeEventListener("pointerdown", closeOnOutsidePointerDown);
  }, [isSessionActionsOpen]);

  /** メニューを閉じた状態で選んだ管理操作を開始する。 */
  const runSessionAction = (action: () => void) => {
    setIsSessionActionsOpen(false);
    action();
  };

  return (
    <header className="session-window-bar session-top-bar rise-1">
      <div
        className={`session-top-bar-row${isEditingTitle ? " is-editing-title" : ""}`}
      >
        {!isEditingTitle ? (
          <div className="session-title-shell">
            <span
              className="session-window-title session-title-accent"
              {...(onTitleContextMenu
                ? {
                    tabIndex: 0,
                    "aria-haspopup": "menu" as const,
                    "aria-keyshortcuts": "Shift+F10",
                    ...sessionContextMenuTrigger(onTitleContextMenu),
                  }
                : undefined)}
            >
              {taskTitle}
            </span>
            {sessionRole ? (
              <span
                className="session-window-control-group-label"
                aria-label={`Role: ${SESSION_ROLE_LABELS[sessionRole]}`}
              >
                {SESSION_ROLE_LABELS[sessionRole]}
              </span>
            ) : null}
          </div>
        ) : (
          <>
            <label className="session-title-editor">
              <input
                aria-label="Session title"
                value={titleDraft}
                onChange={(event) => onTitleDraftChange(event.target.value)}
                onKeyDown={onTitleInputKeyDown}
              />
            </label>
            <div className="session-title-actions">
              <button
                className="drawer-toggle compact"
                type="button"
                onClick={onSaveTitle}
              >
                Save
              </button>
              <button
                className="drawer-toggle compact secondary"
                type="button"
                onClick={onCancelTitleEdit}
              >
                Cancel
              </button>
            </div>
          </>
        )}
        {!isEditingTitle ? (
          <div className="session-window-controls">
            {workspaceActions || showTerminalButton ? (
              <div
                className="session-window-control-group"
                role="group"
                aria-label="Workspace actions"
              >
                <span className="session-window-control-group-label">
                  Workspace
                </span>
                {workspaceActions}
                {showTerminalButton ? (
                  <button
                    className="drawer-toggle compact secondary session-header-icon-button"
                    type="button"
                    onClick={onOpenTerminal}
                    disabled={isTerminalDisabled}
                    aria-label="Open Workspace Terminal"
                    title="Open Workspace Terminal"
                  >
                    <SessionHeaderIcon name="terminal" />
                  </button>
                ) : null}
                {showTerminalButton && onOpenExternalTerminal ? (
                  <button
                    className="drawer-toggle compact secondary session-header-icon-button"
                    type="button"
                    onClick={onOpenExternalTerminal}
                    disabled={isTerminalDisabled}
                    aria-label="Open External Terminal In Workspace"
                    title="Open External Terminal In Workspace"
                  >
                    <SessionHeaderIcon name="external-terminal" />
                  </button>
                ) : null}
              </div>
            ) : null}
            {sessionFilesActions ? (
              <div
                className="session-window-control-group"
                role="group"
                aria-label="Session files actions"
              >
                <span className="session-window-control-group-label">
                  Session
                </span>
                {sessionFilesActions}
              </div>
            ) : null}
            {actions}
            {onTogglePin ||
            showRenameButton ||
            showDeleteButton ||
            onPromoteToOverallCoordinator ||
            roleChangeBlockedByOrchestration ? (
              <details
                ref={sessionActionsRef}
                className="session-header-more"
                open={isSessionActionsOpen}
                onKeyDown={(event) => {
                  if (event.key !== "Escape" || !isSessionActionsOpen) {
                    return;
                  }
                  event.preventDefault();
                  event.stopPropagation();
                  setIsSessionActionsOpen(false);
                  sessionActionsTriggerRef.current?.focus();
                }}
              >
                <summary
                  ref={sessionActionsTriggerRef}
                  aria-label="Session actions"
                  aria-haspopup="menu"
                  aria-expanded={isSessionActionsOpen}
                  title="Session actions"
                  onClick={(event) => {
                    event.preventDefault();
                    setIsSessionActionsOpen((open) => !open);
                  }}
                >
                  ⋯
                </summary>
                <div className="session-header-more-menu" role="menu">
                  {onTogglePin ? (
                    <button
                      className={`session-pin-toggle${isPinned ? " is-active" : ""}`}
                      type="button"
                      role="menuitem"
                      aria-pressed={isPinned}
                      aria-busy={isPinPending || undefined}
                      aria-label={
                        isPinPending
                          ? "Updating pin"
                          : isPinned
                            ? "Unpin"
                            : "Pin"
                      }
                      onClick={() => runSessionAction(onTogglePin)}
                      disabled={isPinPending}
                    >
                      <ButtonContent
                        busy={isPinPending}
                        busyLabel="Updating pin."
                      >
                        {isPinned ? "Unpin" : "Pin"}
                      </ButtonContent>
                    </button>
                  ) : null}
                  {showRenameButton ? (
                    <button
                      type="button"
                      role="menuitem"
                      onClick={() => runSessionAction(onStartTitleEdit)}
                      disabled={isRunning || isReadOnly}
                    >
                      Rename
                    </button>
                  ) : null}
                  {onPromoteToOverallCoordinator ||
                  roleChangeBlockedByOrchestration ? (
                    <button
                      className="session-role-change-action"
                      type="button"
                      role="menuitem"
                      onClick={() => {
                        if (
                          !onPromoteToOverallCoordinator ||
                          roleChangeBlockedByOrchestration
                        )
                          return;
                        sessionActionsTriggerRef.current?.focus();
                        runSessionAction(onPromoteToOverallCoordinator);
                      }}
                      disabled={
                        isRunning ||
                        isReadOnly ||
                        isRoleChangePending ||
                        roleChangeBlockedByOrchestration
                      }
                      aria-busy={isRoleChangePending || undefined}
                    >
                      <ButtonContent
                        busy={isRoleChangePending}
                        busyLabel="Changing session role."
                      >
                        {roleChangeBlockedByOrchestration
                          ? "Change Role… (Orchestration Off)"
                          : "Change Role…"}
                      </ButtonContent>
                    </button>
                  ) : null}
                  {showDeleteButton ? (
                    <button
                      className="danger"
                      type="button"
                      role="menuitem"
                      onClick={() => {
                        sessionActionsTriggerRef.current?.focus();
                        runSessionAction(onDeleteSession);
                      }}
                      disabled={isRunning}
                    >
                      {deleteActionLabel}
                    </button>
                  ) : null}
                </div>
              </details>
            ) : null}
          </div>
        ) : null}
      </div>
    </header>
  );
}

/** バックグラウンドタスクの実行状態を配色用クラスへ変換する。 */
function liveBackgroundTaskToneClassName(
  status: LiveBackgroundTask["status"],
): string {
  switch (status) {
    case "running":
      return "in_progress";
    case "failed":
      return "failed";
    case "completed":
    default:
      return "completed";
  }
}

/** 折りたたんだヘッダーに見せるタイトルと展開操作。 */
type SessionHeaderHandleProps = {
  taskTitle: string;
  onClick: () => void;
};

/** 展開時と同じタイトルを表示し、押すとヘッダーを開ける取っ手にする。 */
export function SessionHeaderHandle({
  taskTitle,
  onClick,
}: SessionHeaderHandleProps) {
  return (
    <button className="session-header-handle" type="button" onClick={onClick}>
      <span className="session-window-title session-title-accent">
        {taskTitle}
      </span>
    </button>
  );
}

/** 会話列、差し替え用の作業領域、各ドックとペインを共通の配置に渡す契約。 */
export type SessionChatScreenProps = {
  mode: ChatWindowModeKind;
  className?: string;
  style?: CSSProperties;
  header: ReactNode;
  headerSplitter: ReactNode;
  isHeaderVisible: boolean;
  isSidePaneBudgetCollapsed?: boolean;
  mainHeader?: ReactNode;
  messageColumn: ReactNode;
  auxiliaryHeader?: ReactNode;
  auxiliaryMessageColumn?: ReactNode;
  auxiliarySplitter?: ReactNode;
  isAuxiliaryVisible?: boolean;
  auxiliaryWidthRatio?: number;
  concurrentTarget?: "main" | "auxiliary";
  onConcurrentLayoutModeChange?: (mode: "pending" | "split" | "single") => void;
  onCentralCollapsedChange?: (state: {
    collapsed: boolean;
    causedByActionDock: boolean;
  }) => void;
  mainContent?: ReactNode;
  workSurfaceOverlay?: ReactNode;
  supportingSurface?: ReactNode;
  errorSurface?: ReactNode;
  actionDock: ReactNode;
  actionDockSplitter: ReactNode;
  isActionDockExpanded: boolean;
  leftPane?: ReactNode;
  leftSplitter?: ReactNode;
  rightPane: ReactNode;
  splitter: ReactNode;
  isRightPaneVisible?: boolean;
  isLeftPaneVisible?: boolean;
  layoutRef?: RefObject<HTMLDivElement | null>;
  headerDockRef?: RefObject<HTMLDivElement | null>;
  actionDockRef?: RefObject<HTMLDivElement | null>;
  workbenchRef?: RefObject<HTMLDivElement | null>;
  workbenchStyle?: CSSProperties;
  modals?: ReactNode;
};

/** ドックと作業領域を配置し、併設チャットが最小幅を満たせない場合は選択中の会話を表示する。 */
export function SessionChatScreen({
  mode,
  className = "",
  style,
  header,
  headerSplitter,
  isHeaderVisible,
  isSidePaneBudgetCollapsed = false,
  mainHeader = null,
  messageColumn,
  auxiliaryHeader = null,
  auxiliaryMessageColumn = null,
  auxiliarySplitter = null,
  isAuxiliaryVisible = false,
  auxiliaryWidthRatio = 0.5,
  concurrentTarget = "main",
  onConcurrentLayoutModeChange,
  onCentralCollapsedChange,
  mainContent,
  workSurfaceOverlay = null,
  supportingSurface = null,
  errorSurface = null,
  actionDock,
  actionDockSplitter,
  isActionDockExpanded,
  leftPane = null,
  leftSplitter = null,
  rightPane,
  splitter,
  isRightPaneVisible = true,
  isLeftPaneVisible = false,
  layoutRef,
  headerDockRef,
  actionDockRef,
  workbenchRef,
  workbenchStyle,
  modals,
}: SessionChatScreenProps) {
  const ownLayoutRef = useRef<HTMLDivElement | null>(null);
  const centralRef = useRef<HTMLElement | null>(null);
  const previousSidePanesRef = useRef(
    `${isLeftPaneVisible}:${isRightPaneVisible}`,
  );
  const sidePaneAnimationRef = useRef<Animation | null>(null);
  const previousActionDockExpandedRef = useRef(isActionDockExpanded);
  const [isActionDockTransitioning, setIsActionDockTransitioning] =
    useState(false);
  const [centralCollapseState, setCentralCollapseState] = useState({
    collapsed: false,
    causedByActionDock: false,
  });
  const isCentralCollapsed = centralCollapseState.collapsed;
  const setLayoutElementRefs = useCallback(
    (node: HTMLDivElement | null) => {
      ownLayoutRef.current = node;
      if (layoutRef) {
        layoutRef.current = node;
      }
      if (workbenchRef) {
        workbenchRef.current = node;
      }
    },
    [layoutRef, workbenchRef],
  );
  const layoutStyle = useMemo(
    () => ({ ...style, ...workbenchStyle }),
    [style, workbenchStyle],
  );
  const actionDockHeight = (style as Record<string, unknown> | undefined)?.[
    "--session-action-dock-height"
  ];
  useLayoutEffect(() => {
    const sidePanes = `${isLeftPaneVisible}:${isRightPaneVisible}`;
    if (previousSidePanesRef.current === sidePanes) return;
    previousSidePanesRef.current = sidePanes;
    const layout = ownLayoutRef.current;
    const view = layout?.ownerDocument.defaultView;
    const content = centralRef.current?.querySelector<HTMLElement>(
      ".session-central-surface:not([hidden])",
    );
    const opacity =
      content && sidePaneAnimationRef.current
        ? view?.getComputedStyle(content).opacity
        : "0";
    sidePaneAnimationRef.current?.cancel();
    sidePaneAnimationRef.current = null;
    // テキストを再配置するのは、離散的な横方向のペイン変更だけ。ドラッグと縦方向のサイズ変更は直接反映する。
    if (!layout || !view || !content || view.innerWidth < 1400) return;
    const media = view.matchMedia("(prefers-reduced-motion: reduce)");
    if (media.matches) return;
    const duration = Number.parseFloat(
      view
        .getComputedStyle(layout)
        .getPropertyValue("--session-dock-motion-duration"),
    );
    if (duration > 0) {
      const animation = content.animate?.(
        [{ opacity: opacity ?? "0" }, { opacity: 1 }],
        { duration: duration * 0.6, easing: "ease-out" },
      );
      if (animation) {
        sidePaneAnimationRef.current = animation;
        /** アニメーションの実行中でも、動きの軽減が選ばれたら停止する。 */
        const reduceMotion = () => {
          if (media.matches) animation.cancel();
        };
        media.addEventListener("change", reduceMotion);
        animation.oncancel = animation.onfinish = () => {
          media.removeEventListener("change", reduceMotion);
          if (sidePaneAnimationRef.current === animation)
            sidePaneAnimationRef.current = null;
        };
      }
    }
  }, [isLeftPaneVisible, isRightPaneVisible]);
  useLayoutEffect(() => () => sidePaneAnimationRef.current?.cancel(), []);
  useLayoutEffect(() => {
    if (previousActionDockExpandedRef.current === isActionDockExpanded) {
      return;
    }

    previousActionDockExpandedRef.current = isActionDockExpanded;
    const layout = ownLayoutRef.current;
    const motionDuration =
      layout?.ownerDocument.defaultView
        ?.getComputedStyle(layout)
        .getPropertyValue("--session-dock-motion-duration")
        .trim() ?? "0ms";
    const motionDurationMs = motionDuration.endsWith("ms")
      ? Number.parseFloat(motionDuration)
      : motionDuration.endsWith("s")
        ? Number.parseFloat(motionDuration) * 1000
        : Number.parseFloat(motionDuration);
    setIsActionDockTransitioning(
      Number.isFinite(motionDurationMs) && motionDurationMs > 0,
    );
  }, [isActionDockExpanded]);
  const handleLayoutTransitionEnd = useCallback(
    (event: React.TransitionEvent<HTMLDivElement>) => {
      if (
        event.target !== event.currentTarget ||
        event.propertyName !== "grid-template-rows"
      ) {
        return;
      }
      setIsActionDockTransitioning(false);
    },
    [],
  );
  useLayoutEffect(() => {
    const layout = ownLayoutRef.current;
    const central = centralRef.current;
    if (!layout || !central) return;
    const view = layout.ownerDocument.defaultView!;
    /** ドックやペインが占める高さを引き、作業領域の最小高を下回るか判定する。 */
    const measure = () => {
      const css = view.getComputedStyle(layout);
      /** 計算済みの寸法を数値にし、空や数値でない指定を寸法なしとして扱う。 */
      const pixel = (value: string) => Number.parseFloat(value) || 0;
      const height =
        layout.clientHeight - pixel(css.paddingTop) - pixel(css.paddingBottom);
      const narrow = view.innerWidth < 1400;
      const sideHeight =
        narrow && !isSidePaneBudgetCollapsed
          ? pixel(css.getPropertyValue("--session-left-pane-track-width")) +
            pixel(css.getPropertyValue("--session-right-pane-track-width"))
          : 0;
      const actionDockExpandedHeight = pixel(
        css.getPropertyValue("--session-action-dock-height"),
      );
      const actionDockCompactHeight = pixel(
        css.getPropertyValue("--session-action-dock-compact-height"),
      );
      const baseRemaining =
        height -
        sideHeight -
        pixel(css.getPropertyValue("--session-header-dock-row-height")) -
        pixel(css.getPropertyValue("--session-dock-splitter-size")) *
          (narrow ? 4 : 2);
      const remaining =
        baseRemaining -
        (isActionDockExpanded
          ? actionDockExpandedHeight
          : actionDockCompactHeight);
      const minimum = pixel(
        view
          .getComputedStyle(central)
          .getPropertyValue("--session-region-min-height"),
      );
      const collapsed = remaining < minimum;
      const causedByActionDock =
        collapsed &&
        isActionDockExpanded &&
        baseRemaining - actionDockCompactHeight >= minimum;
      setCentralCollapseState((current) =>
        current.collapsed === collapsed &&
        current.causedByActionDock === causedByActionDock
          ? current
          : { collapsed, causedByActionDock },
      );
    };
    measure();
    const Observer = view.ResizeObserver;
    const observer = Observer ? new Observer(measure) : null;
    observer?.observe(layout);
    for (const dock of layout.querySelectorAll(".session-action-dock-slot")) {
      observer?.observe(dock);
    }
    const styleObserver = new view.MutationObserver(measure);
    styleObserver.observe(layout, {
      attributes: true,
      attributeFilter: ["style"],
    });
    window.addEventListener("resize", measure);
    return () => {
      observer?.disconnect();
      styleObserver.disconnect();
      window.removeEventListener("resize", measure);
    };
  }, [
    actionDockHeight,
    isActionDockExpanded,
    isHeaderVisible,
    isLeftPaneVisible,
    isRightPaneVisible,
    isSidePaneBudgetCollapsed,
  ]);
  useLayoutEffect(() => {
    onCentralCollapsedChange?.(centralCollapseState);
  }, [centralCollapseState, onCentralCollapsedChange]);
  const columnsRef = useRef<HTMLDivElement | null>(null);
  const [columnSizes, setColumnSizes] = useState({
    measured: false,
    width: 0,
    main: 0,
    auxiliary: 0,
    splitter: 0,
  });
  useLayoutEffect(() => {
    /** 会話面が非表示または幅0の間は未測定へ戻し、幅0のまま split と誤認させない。 */
    const resetColumnSizes = () => {
      setColumnSizes((current) =>
        !current.measured && current.width === 0
          ? current
          : {
              measured: false,
              width: 0,
              main: 0,
              auxiliary: 0,
              splitter: 0,
            },
      );
    };
    const columns = columnsRef.current;
    if (!columns || !isAuxiliaryVisible || mainContent !== undefined) {
      resetColumnSizes();
      return;
    }
    /** 二つの会話列と区切りの必要幅を測り、単独表示へ切り替える判定に使う。 */
    const measure = () => {
      const width = columns.getBoundingClientRect().width;
      if (width <= 0) {
        resetColumnSizes();
        return;
      }
      /** 会話列ごとの CSS 最小幅を読み、列や有効な値がなければ制約なしとする。 */
      const minimum = (selector: string) => {
        const element = columns.querySelector<HTMLElement>(selector);
        return element
          ? Number.parseFloat(
              element.ownerDocument
                .defaultView!.getComputedStyle(element)
                .getPropertyValue("--session-region-min-width"),
            ) || 0
          : 0;
      };
      const next = {
        measured: true,
        width,
        main: minimum(".session-concurrent-chat-main"),
        auxiliary: minimum(".session-concurrent-chat-auxiliary"),
        splitter:
          Number.parseFloat(
            columns.ownerDocument
              .defaultView!.getComputedStyle(columns)
              .getPropertyValue("--session-dock-splitter-size"),
          ) || 0,
      };
      setColumnSizes((current) =>
        Object.keys(next).every(
          (key) =>
            current[key as keyof typeof next] ===
            next[key as keyof typeof next],
        )
          ? current
          : next,
      );
    };
    measure();
    const Observer = columns.ownerDocument.defaultView?.ResizeObserver;
    const observer = Observer ? new Observer(measure) : null;
    observer?.observe(columns);
    return () => observer?.disconnect();
  }, [isAuxiliaryVisible, mainContent !== undefined]);
  const singleChat =
    auxiliaryWidthRatio > 0 &&
    auxiliaryWidthRatio < 1 &&
    columnSizes.width > 0 &&
    columnSizes.width <
      columnSizes.main + columnSizes.auxiliary + columnSizes.splitter;
  const concurrentLayoutMode: "pending" | "split" | "single" =
    isAuxiliaryVisible &&
    (mainContent !== undefined ||
      (auxiliaryWidthRatio > 0 &&
        auxiliaryWidthRatio < 1 &&
        (!columnSizes.measured || columnSizes.width <= 0)))
      ? "pending"
      : singleChat
        ? "single"
        : "split";
  useLayoutEffect(() => {
    onConcurrentLayoutModeChange?.(concurrentLayoutMode);
  }, [concurrentLayoutMode, onConcurrentLayoutModeChange]);
  const contentWidth = columnSizes.width - columnSizes.splitter;
  const effectiveRatio =
    auxiliaryWidthRatio <= 0
      ? 0
      : auxiliaryWidthRatio >= 1
        ? 1
        : contentWidth > 0 && !singleChat
          ? Math.max(
              columnSizes.auxiliary / contentWidth,
              Math.min(
                1 - columnSizes.main / contentWidth,
                auxiliaryWidthRatio,
              ),
            )
          : auxiliaryWidthRatio;
  const hasMainHeader = mainHeader != null;
  const hasAuxiliaryHeader = auxiliaryHeader != null;

  return (
    <div
      ref={setLayoutElementRefs}
      className={`page-shell session-page session-chat-layout${isHeaderVisible ? " is-header-visible" : ""}${
        isActionDockExpanded ? " is-action-dock-expanded" : ""
      }${isActionDockTransitioning ? " is-action-dock-transitioning" : ""}${
        isLeftPaneVisible ? " is-left-pane-visible" : ""
      }${
        isRightPaneVisible ? " is-right-pane-visible" : ""
      }${isCentralCollapsed ? " is-central-collapsed" : ""}${isSidePaneBudgetCollapsed ? " is-side-pane-budget-collapsed" : ""}${className ? ` ${className}` : ""}`}
      style={layoutStyle}
      data-session-mode={mode}
      onTransitionEnd={handleLayoutTransitionEnd}
      onTransitionCancel={handleLayoutTransitionEnd}
    >
      <SelectionActionOverlayBoundary>
        <div
          id={SESSION_HEADER_DOCK_ID}
          ref={headerDockRef}
          className={`session-header-dock-slot${isHeaderVisible ? "" : " is-hidden"}`}
          aria-hidden={!isHeaderVisible}
          inert={!isHeaderVisible}
        >
          {header}
        </div>

        {headerSplitter}

        <div
          id={SESSION_LEFT_PANE_ID}
          className={`session-left-pane-slot${isLeftPaneVisible ? "" : " is-hidden"}`}
          aria-hidden={!isLeftPaneVisible || isSidePaneBudgetCollapsed}
          inert={!isLeftPaneVisible || isSidePaneBudgetCollapsed}
        >
          {leftPane}
        </div>

        {leftSplitter}
        <section
          ref={centralRef}
          aria-hidden={isCentralCollapsed}
          inert={isCentralCollapsed}
          className="chat-panel session-work-surface session-message-stack rise-3"
          style={
            isAuxiliaryVisible &&
            mainContent === undefined &&
            columnSizes.main > 0
              ? ({
                  "--session-region-min-width": `${(auxiliaryWidthRatio <= 0 ? columnSizes.main : auxiliaryWidthRatio >= 1 ? columnSizes.auxiliary : columnSizes.main + columnSizes.auxiliary) + columnSizes.splitter}px`,
                } as CSSProperties)
              : undefined
          }
        >
          <div
            className={`session-central-surface${isAuxiliaryVisible ? ` has-concurrent-chats concurrent-target-${concurrentTarget}` : ""}`}
            style={
              {
                ...(isAuxiliaryVisible
                  ? { "--auxiliary-width-ratio": auxiliaryWidthRatio }
                  : {}),
              } as CSSProperties
            }
            hidden={mainContent !== undefined}
          >
            {isAuxiliaryVisible ? (
              <div
                ref={columnsRef}
                className={`session-concurrent-chat-columns${singleChat ? " is-single-chat" : ""}`}
                style={{
                  gridTemplateColumns: `minmax(0, ${Math.max(0, 1 - effectiveRatio)}fr) var(--session-dock-splitter-size) minmax(0, ${Math.max(0, effectiveRatio)}fr)`,
                }}
              >
                <div
                  className={`session-concurrent-chat-column session-concurrent-chat-main${auxiliaryWidthRatio >= 1 ? " is-zero-width" : ""}${hasMainHeader ? " has-header" : ""}`}
                  inert={
                    singleChat
                      ? concurrentTarget !== "main"
                      : auxiliaryWidthRatio >= 1
                  }
                  aria-hidden={
                    singleChat
                      ? concurrentTarget !== "main"
                      : auxiliaryWidthRatio >= 1
                  }
                >
                  {mainHeader}
                  <div className="session-concurrent-chat-message-content">
                    {messageColumn}
                  </div>
                </div>
                {auxiliarySplitter}
                <div
                  className={`session-concurrent-chat-column session-concurrent-chat-auxiliary${auxiliaryWidthRatio <= 0 ? " is-zero-width" : ""}${hasAuxiliaryHeader ? " has-header" : ""}`}
                  inert={
                    singleChat
                      ? concurrentTarget !== "auxiliary"
                      : auxiliaryWidthRatio <= 0 && !hasAuxiliaryHeader
                  }
                  aria-hidden={
                    singleChat
                      ? concurrentTarget !== "auxiliary"
                      : auxiliaryWidthRatio <= 0 && !hasAuxiliaryHeader
                  }
                >
                  {auxiliaryHeader}
                  <div
                    className="session-concurrent-chat-message-content"
                    inert={
                      !singleChat &&
                      auxiliaryWidthRatio <= 0 &&
                      hasAuxiliaryHeader
                    }
                    aria-hidden={
                      !singleChat &&
                      auxiliaryWidthRatio <= 0 &&
                      hasAuxiliaryHeader
                    }
                  >
                    {auxiliaryMessageColumn}
                  </div>
                </div>
              </div>
            ) : (
              messageColumn
            )}
          </div>
          <div
            className="session-central-surface"
            hidden={mainContent === undefined}
          >
            {mainContent}
          </div>
          {workSurfaceOverlay}
          {supportingSurface}
          {errorSurface}
        </section>

        {splitter}
        <div
          id={SESSION_RIGHT_PANE_ID}
          className={`session-right-pane-slot${isRightPaneVisible ? "" : " is-hidden"}`}
          aria-hidden={!isRightPaneVisible || isSidePaneBudgetCollapsed}
          inert={!isRightPaneVisible || isSidePaneBudgetCollapsed}
        >
          {rightPane}
        </div>

        {actionDockSplitter}
        <div
          id={SESSION_ACTION_DOCK_ID}
          ref={actionDockRef}
          className={`session-action-dock-slot${isActionDockExpanded ? " is-expanded" : " is-compact"}`}
        >
          {actionDock}
        </div>

        {modals}
      </SelectionActionOverlayBoundary>
    </div>
  );
}
