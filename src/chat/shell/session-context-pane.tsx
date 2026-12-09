import {
  Component,
  Fragment,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ErrorInfo,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
  type RefObject,
} from "react";
import { useVirtualizer } from "@tanstack/react-virtual";

import type {
  LiveBackgroundTask,
  SessionContextTelemetry,
} from "../../../src-shared/session/runtime-state.js";
import type { CharacterProfile } from "../../../src-shared/character/character-state.js";

import {
  CharacterAvatar,
  liveRunStepDetailsLabel,
  liveRunStepStatusLabel,
  operationTypeLabel,
} from "../../ui/ui-utils.js";

import {
  contextPaneTabLabel,
  liveRunStepToneClassName,
  sessionBackgroundActivityStatusLabel,
  type ContextPaneProjection,
  type ContextPaneTabKey,
  type LatestCommandView,
  type RunningDetailsEntry,
  type SessionContextTelemetryProjection,
} from "../runtime/session-ui-projection.js";
import { getWithMateApi } from "../../app/renderer-withmate-api.js";
import { LoadingIndicator } from "../../ui/loading-indicator.js";
import { CoordinationPane } from "../../coordination/CoordinationPane.js";
import type { OpenCoordinationRequest } from "../../../src-shared/coordination/coordination-window-contract.js";

import {
  SessionSwitcher,
  type SessionSwitcherOption,
} from "../../chat/session-switcher.js";

import type { MessageNavigatorEntry } from "../conversation/session-message-collapse.js";
import {
  SessionGlossaryPane,
  type SessionGlossaryPaneProps,
} from "../../glossary/SessionGlossaryPane.js";

/** バックグラウンドタスクの実行状態を、右ペインの状態色に対応付ける。 */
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

/** 仮想一覧が必要な範囲だけ取得できるように、現在のページ範囲と読み込み操作を渡す。 */
export type MessageNavigatorPage = {
  items: readonly MessageNavigatorEntry[];
  offset: number;
  totalCount: number;
  filter: "all" | "bookmarks";
  loading: boolean;
  error: string;
  onFilterChange: (filter: "all" | "bookmarks") => void;
  onRequestRange: (offset: number) => void;
  onRetry: () => void;
};

/** 右ペインの選択タブと、履歴・会話ナビゲーション・実行状態などの表示入力。 */
export type SessionContextPaneProps = {
  visible?: boolean;
  coordinationSessionId?: string;
  coordinationNavigation?: OpenCoordinationRequest | null;
  activeContextPaneTab: ContextPaneTabKey;
  availableContextPaneTabs: ContextPaneTabKey[];
  contextPaneProjection: ContextPaneProjection;
  latestCommandView: LatestCommandView | null;
  commandHistoryLoading?: boolean;
  commandHistoryError?: string | null;
  commandHistoryUnrecorded?: boolean;
  onRetryCommandHistory?: () => void;
  runningDetailsEntries: RunningDetailsEntry[];
  liveRunReasoningText: string;
  backgroundTasks: LiveBackgroundTask[];
  selectedSessionLiveRunErrorMessage: string;
  isSelectedSessionRunning: boolean;
  isCopilotSession: boolean;
  selectedCopilotRemainingPercentLabel: string;
  selectedCopilotRemainingRequestsLabel: string;
  selectedCopilotQuotaResetLabel: string;
  selectedSessionContextTelemetry: SessionContextTelemetry | null;
  selectedSessionContextTelemetryProjection: SessionContextTelemetryProjection;
  messageNavigatorEntries?: readonly MessageNavigatorEntry[];
  messageNavigatorPage?: MessageNavigatorPage;
  messageNavigatorSessionId?: string;
  messageNavigatorCharacter?: CharacterProfile;
  glossaryPaneProps?: SessionGlossaryPaneProps;
  onCycleContextPaneTab: (direction: -1 | 1) => void;
  onSelectContextPaneTab?: (tab: ContextPaneTabKey) => void;
  onJumpToMessage?: (key: string) => void;
  onMessageNavigatorActiveChange?: (active: boolean) => void;
};

/** 全件数から表示行を仮想化し、未取得の範囲に移動するとデータを要求する。 */
function PagedMessageNavigator({
  page,
  scrollRef,
  speakerLabel,
  renderSpeaker,
  onJump,
}: {
  page: MessageNavigatorPage;
  scrollRef: RefObject<HTMLDivElement | null>;
  speakerLabel: (entry: MessageNavigatorEntry) => string;
  renderSpeaker: (entry: MessageNavigatorEntry) => ReactNode;
  onJump?: (key: string) => void;
}) {
  const listRef = useRef<HTMLDivElement | null>(null);
  const rowRefs = useRef(new Map<number, HTMLButtonElement>());
  const requestedFocus = useRef<number | null>(null);
  const [focusIndex, setFocusIndex] = useState(0);
  const [scrollMargin, setScrollMargin] = useState(0);
  const virtualizer = useVirtualizer({
    count: page.totalCount,
    /** 一覧を包む右ペインのスクロール位置を使う。 */
    getScrollElement: () => scrollRef.current,
    /** 実寸を計測する前は一行を 54 ピクセルと見込む。 */
    estimateSize: () => 54,
    overscan: 6,
    scrollMargin,
    initialRect: { width: 280, height: 600 },
    useFlushSync: false,
  });
  const virtualRows = virtualizer.getVirtualItems();
  const firstIndex = virtualRows[0]?.index ?? 0;
  const lastIndex = virtualRows.at(-1)?.index ?? firstIndex;
  useLayoutEffect(() => {
    const list = listRef.current;
    const scroll = scrollRef.current;
    if (list && scroll)
      setScrollMargin(
        list.getBoundingClientRect().top -
          scroll.getBoundingClientRect().top +
          scroll.scrollTop,
      );
  }, [page.error, page.loading, scrollRef]);
  useEffect(() => {
    if (!page.totalCount || page.loading || page.error) return;
    const offset = requestedFocus.current ?? firstIndex;
    const inPage =
      offset >= page.offset && offset < page.offset + page.items.length;
    const endInPage =
      lastIndex >= page.offset && lastIndex < page.offset + page.items.length;
    if (!inPage || !endInPage) page.onRequestRange(offset);
  }, [firstIndex, lastIndex, page]);
  useLayoutEffect(() => {
    const index = requestedFocus.current;
    if (index !== null) {
      const row = rowRefs.current.get(index);
      if (row) {
        row.focus({ preventScroll: true });
        requestedFocus.current = null;
      }
    } else if (
      !rowRefs.current.has(focusIndex) &&
      !listRef.current?.contains(document.activeElement)
    ) {
      setFocusIndex(firstIndex);
    }
  }, [firstIndex, focusIndex, page.items, virtualRows]);
  /** 対象行までスクロールし、未描画なら範囲取得後にフォーカスできるよう位置を保持する。 */
  const moveFocus = (index: number) => {
    setFocusIndex(index);
    requestedFocus.current = index;
    virtualizer.scrollToIndex(index, { align: "auto" });
    const row = rowRefs.current.get(index);
    if (row) {
      row.focus({ preventScroll: true });
      requestedFocus.current = null;
    } else page.onRequestRange(index);
  };
  /** 上下キーでは一覧内を循環し、Home・End で端に移動、Enter で会話本文へ飛ぶ。 */
  const onKeyDown = (
    event: ReactKeyboardEvent<HTMLButtonElement>,
    index: number,
    entry: MessageNavigatorEntry,
  ) => {
    let next: number | undefined;
    if (event.key === "ArrowDown") next = (index + 1) % page.totalCount;
    else if (event.key === "ArrowUp")
      next = (index - 1 + page.totalCount) % page.totalCount;
    else if (event.key === "Home") next = 0;
    else if (event.key === "End") next = page.totalCount - 1;
    else if (event.key === "Enter") {
      event.preventDefault();
      onJump?.(entry.key);
    }
    if (next !== undefined) {
      event.preventDefault();
      moveFocus(next);
    }
  };
  return (
    <div
      className="messages-navigator messages-navigator-paged"
      aria-busy={page.loading}
    >
      <div
        ref={listRef}
        className="messages-navigator-list messages-navigator-virtual-list"
        role="list"
        aria-label="Messages"
        style={{ height: virtualizer.getTotalSize() }}
      >
        {virtualRows.map((row) => {
          const entry = page.items[row.index - page.offset];
          const label = entry
            ? messageNavigatorRowLabel(speakerLabel(entry), entry)
            : undefined;
          return (
            <div
              key={row.key}
              data-index={row.index}
              ref={virtualizer.measureElement}
              className="messages-navigator-virtual-row"
              style={{ transform: `translateY(${row.start - scrollMargin}px)` }}
            >
              {entry ? (
                <button
                  type="button"
                  className={`messages-navigator-row${entry.isCollapsed ? " is-collapsed" : ""}`}
                  ref={(node) => {
                    if (node) rowRefs.current.set(row.index, node);
                    else rowRefs.current.delete(row.index);
                  }}
                  tabIndex={row.index === focusIndex ? 0 : -1}
                  aria-label={label}
                  title={label}
                  onFocus={() => setFocusIndex(row.index)}
                  onKeyDown={(event) => onKeyDown(event, row.index, entry)}
                  onClick={() => onJump?.(entry.key)}
                >
                  <span
                    className={`messages-navigator-speaker${entry.accent ? " accent" : ""}`}
                  >
                    {renderSpeaker(entry)}
                  </span>
                  <span className="messages-navigator-copy">
                    {entry.preview ? (
                      <span className="messages-navigator-preview">
                        {entry.preview}
                      </span>
                    ) : null}
                    {entry.isCollapsed ? (
                      <span
                        className="messages-navigator-state"
                        aria-label="Collapsed"
                      >
                        Collapsed
                      </span>
                    ) : null}
                  </span>
                </button>
              ) : (
                <div
                  className="messages-navigator-placeholder"
                  aria-hidden="true"
                />
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}

/** 話者にブックマーク状態と本文プレビューを加え、行の読み上げ名とする。 */
function messageNavigatorRowLabel(
  speaker: string,
  entry: MessageNavigatorEntry,
): string {
  return `${speaker}${entry.isBookmarked ? ", Bookmark saved" : ""}${entry.preview ? `: ${entry.preview}` : ""}`;
}

/** 会話を巻き込まず描画失敗を捕捉する、右ペインの内容。 */
type SessionPaneErrorBoundaryProps = {
  children: ReactNode;
};

/** 失敗時の表示文と、再試行で子を作り直すためのキー。 */
type SessionPaneErrorBoundaryState = {
  errorMessage: string | null;
  resetNonce: number;
};

/** 右ペインの描画失敗を隔離し、ペイン単体の再試行とウィンドウ再読み込みを提供する。 */
export class SessionPaneErrorBoundary extends Component<
  SessionPaneErrorBoundaryProps,
  SessionPaneErrorBoundaryState
> {
  state: SessionPaneErrorBoundaryState = {
    errorMessage: null,
    resetNonce: 0,
  };

  /** 描画失敗を利用者へ示し、エラーに本文がなければ右ペイン用の説明を補う。 */
  static getDerivedStateFromError(error: Error): SessionPaneErrorBoundaryState {
    return {
      errorMessage: error.message || "Could not render the right pane.",
      resetNonce: 0,
    };
  }

  /** 失敗したコンポーネントのスタックを renderer ログに関連付ける。 */
  componentDidCatch(error: Error, errorInfo: ErrorInfo): void {
    console.error("Session pane render failed", error, errorInfo);
    getWithMateApi()?.reportRendererLog({
      level: "error",
      kind: "renderer.render-failed",
      message: "Session pane render failed",
      url: window.location.href,
      data: {
        boundary: "session-pane",
        componentStack: errorInfo.componentStack,
      },
      error: {
        name: error.name,
        message: error.message || "Session pane render failed",
        stack: error.stack,
      },
    });
  }

  /** エラーを解除して子のキーを変え、右ペインを新規に描画し直す。 */
  private handleRetry = () => {
    this.setState((current) => ({
      errorMessage: null,
      resetNonce: current.resetNonce + 1,
    }));
  };

  /** 利用者が再読み込みを選んだことを記録し、ウィンドウ全体を読み直す。 */
  private handleReload = () => {
    getWithMateApi()?.reportRendererLog({
      level: "warn",
      kind: "renderer.reload-requested",
      message: "Session pane reload requested from error boundary",
      url: window.location.href,
      data: { boundary: "session-pane" },
    });
    window.location.reload();
  };

  /** 通常は子を表示し、描画に失敗した場合は復旧操作に差し替える。 */
  render(): ReactNode {
    if (this.state.errorMessage) {
      return (
        <aside className="session-context-pane">
          <section
            className="command-monitor-shell"
            aria-label="right pane error"
          >
            <div className="command-monitor-content">
              <div className="command-monitor-stack">
                <div className="command-monitor-card">
                  <div className="live-run-error-block" role="alert">
                    <strong>Right Pane Error</strong>
                    <p className="live-run-error">{this.state.errorMessage}</p>
                    <div className="window-error-actions pane-error-actions">
                      <button type="button" onClick={this.handleRetry}>
                        Retry Right Pane
                      </button>
                      <button
                        className="drawer-toggle secondary"
                        type="button"
                        onClick={this.handleReload}
                      >
                        Reload Window
                      </button>
                    </div>
                  </div>
                </div>
              </div>
            </div>
          </section>
        </aside>
      );
    }

    return (
      <Fragment key={this.state.resetNonce}>{this.props.children}</Fragment>
    );
  }
}

/** 選択されたコンテキスト情報を表示し、タブに応じたスクロール位置を適用する。 */
export function SessionContextPane({
  visible = true,
  coordinationSessionId,
  coordinationNavigation = null,
  activeContextPaneTab,
  availableContextPaneTabs,
  contextPaneProjection,
  latestCommandView,
  commandHistoryLoading = false,
  commandHistoryError = null,
  commandHistoryUnrecorded = false,
  onRetryCommandHistory,
  runningDetailsEntries,
  liveRunReasoningText,
  backgroundTasks,
  selectedSessionLiveRunErrorMessage,
  isSelectedSessionRunning,
  isCopilotSession,
  selectedCopilotRemainingPercentLabel,
  selectedCopilotRemainingRequestsLabel,
  selectedCopilotQuotaResetLabel,
  selectedSessionContextTelemetry,
  selectedSessionContextTelemetryProjection,
  messageNavigatorEntries = [],
  messageNavigatorPage,
  messageNavigatorSessionId,
  messageNavigatorCharacter,
  onMessageNavigatorActiveChange,
  glossaryPaneProps,
  onCycleContextPaneTab,
  onSelectContextPaneTab,
  onJumpToMessage,
}: SessionContextPaneProps) {
  const contentRef = useRef<HTMLDivElement | null>(null);
  const coordinationScrollTop = useRef(0);
  useLayoutEffect(() => {
    if (
      activeContextPaneTab === "coordination" &&
      visible &&
      contentRef.current
    )
      contentRef.current.scrollTop = coordinationScrollTop.current;
  }, [activeContextPaneTab, visible]);
  useEffect(() => {
    onMessageNavigatorActiveChange?.(activeContextPaneTab === "messages");
  }, [activeContextPaneTab, onMessageNavigatorActiveChange]);
  const messageNavigatorButtonRefs = useRef<
    Record<string, HTMLButtonElement | null>
  >({});
  const [messageNavigatorFocusIndex, setMessageNavigatorFocusIndex] =
    useState(0);
  const [localMessageNavigatorFilter, setLocalMessageNavigatorFilter] =
    useState<"all" | "bookmarks">("all");
  const messageNavigatorFilter =
    messageNavigatorPage?.filter ?? localMessageNavigatorFilter;
  const setMessageNavigatorFilter =
    messageNavigatorPage?.onFilterChange ?? setLocalMessageNavigatorFilter;
  const taskEntries = backgroundTasks ?? [];
  const messageNavigatorBookmarksEnabled =
    messageNavigatorSessionId !== undefined;
  const visibleMessageNavigatorEntries = useMemo(
    () =>
      messageNavigatorBookmarksEnabled && messageNavigatorFilter === "bookmarks"
        ? messageNavigatorEntries.filter((entry) => entry.isBookmarked)
        : messageNavigatorEntries,
    [
      messageNavigatorBookmarksEnabled,
      messageNavigatorEntries,
      messageNavigatorFilter,
    ],
  );
  const contentScrollKey = useMemo(() => {
    switch (activeContextPaneTab) {
      case "latest-command":
        return [
          latestCommandView?.status ?? "",
          latestCommandView?.summary ?? "",
          latestCommandView?.details?.length ?? 0,
          runningDetailsEntries
            .map(
              (entry) =>
                `${entry.id}:${entry.type}:${entry.status}:${entry.summary}:${entry.details?.length ?? 0}`,
            )
            .join("\u001f"),
          selectedSessionLiveRunErrorMessage,
        ].join("|");
      case "tasks":
        return taskEntries
          .map(
            (task) =>
              `${task.id}:${task.kind}:${task.status}:${task.title}:${task.details?.length ?? 0}:${task.updatedAt}`,
          )
          .join("|");
      case "reasoning":
        return `${isSelectedSessionRunning ? "running" : "idle"}:${liveRunReasoningText.length}`;
      case "messages":
        if (messageNavigatorPage)
          return `${messageNavigatorSessionId}:${messageNavigatorFilter}`;
        return visibleMessageNavigatorEntries
          .map(
            (entry) =>
              `${entry.key}:${entry.preview}:${entry.isCollapsed ? "collapsed" : "expanded"}:${entry.isBookmarked ? "bookmarked" : "unbookmarked"}`,
          )
          .join("|");
      case "glossary":
        return "glossary";
      default:
        return "";
    }
  }, [
    activeContextPaneTab,
    latestCommandView,
    liveRunReasoningText,
    runningDetailsEntries,
    isSelectedSessionRunning,
    messageNavigatorEntries,
    visibleMessageNavigatorEntries,
    messageNavigatorPage,
    messageNavigatorSessionId,
    messageNavigatorFilter,
    taskEntries,
    selectedSessionLiveRunErrorMessage,
  ]);

  useEffect(() => {
    setMessageNavigatorFocusIndex((current) =>
      visibleMessageNavigatorEntries.length === 0
        ? 0
        : Math.min(current, visibleMessageNavigatorEntries.length - 1),
    );
  }, [visibleMessageNavigatorEntries.length]);

  useEffect(() => {
    setLocalMessageNavigatorFilter("all");
    setMessageNavigatorFocusIndex(0);
  }, [messageNavigatorSessionId]);

  const handleMessageNavigatorKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLButtonElement>, index: number) => {
      if (visibleMessageNavigatorEntries.length === 0) {
        return;
      }

      if (event.key === "ArrowDown" || event.key === "ArrowUp") {
        event.preventDefault();
        const direction = event.key === "ArrowDown" ? 1 : -1;
        const nextIndex =
          (index + direction + visibleMessageNavigatorEntries.length) %
          visibleMessageNavigatorEntries.length;
        const nextEntry = visibleMessageNavigatorEntries[nextIndex];
        setMessageNavigatorFocusIndex(nextIndex);
        nextEntry && messageNavigatorButtonRefs.current[nextEntry.key]?.focus();
        return;
      }

      if (event.key === "Enter") {
        event.preventDefault();
        const entry = visibleMessageNavigatorEntries[index];
        if (entry) {
          onJumpToMessage?.(entry.key);
        }
      }
    },
    [onJumpToMessage, visibleMessageNavigatorEntries],
  );

  const messageNavigatorCharacterName =
    messageNavigatorCharacter?.name.trim() || "Character";
  /** 送信元が不明な場合も含め、ユーザー・他エージェント・Auxiliary を読み分ける。 */
  const messageNavigatorSpeakerLabel = (
    entry: MessageNavigatorEntry,
  ): string => {
    if (entry.role === "user") {
      return entry.speaker?.kind === "agent" || entry.speaker?.kind === "app"
        ? entry.speaker.name
        : entry.speaker?.kind === "unknown"
          ? "Unknown sender"
          : "Your message";
    }
    return entry.sourceKind === "auxiliary"
      ? `${messageNavigatorCharacterName}（Auxiliary）`
      : messageNavigatorCharacterName;
  };

  /** 話者をアバターで示せる場合はそれを使い、残りは送信元に対応する記号で示す。 */
  const renderMessageNavigatorSpeaker = (entry: MessageNavigatorEntry) => {
    if (entry.role === "user") {
      if (entry.speaker?.kind === "agent" || entry.speaker?.kind === "app")
        return <CharacterAvatar character={entry.speaker} size="tiny" />;
      if (entry.speaker?.kind === "unknown")
        return (
          <span className="messages-navigator-speaker-glyph" aria-hidden="true">
            ?
          </span>
        );
      return (
        <span
          className="messages-navigator-speaker-glyph user"
          aria-hidden="true"
        >
          ↗
        </span>
      );
    }
    if (entry.sourceKind === "session" && messageNavigatorCharacter) {
      return (
        <CharacterAvatar character={messageNavigatorCharacter} size="tiny" />
      );
    }
    return (
      <span
        className={`messages-navigator-speaker-glyph assistant${entry.accent ? " accent" : ""}`}
        aria-hidden="true"
      >
        ✦
      </span>
    );
  };

  useLayoutEffect(() => {
    const contentNode = contentRef.current;
    if (!contentNode) {
      return;
    }

    if (activeContextPaneTab === "coordination") return;
    contentNode.scrollTop =
      activeContextPaneTab === "messages" || activeContextPaneTab === "glossary"
        ? 0
        : contentNode.scrollHeight;
  }, [contentScrollKey]);

  return (
    <aside
      className="session-context-pane session-context-pane-header-expanded"
      style={visible ? undefined : { display: "none" }}
    >
      <section
        className={`command-monitor-shell ${activeContextPaneTab}${messageNavigatorBookmarksEnabled ? " has-message-filter-toolbar" : ""}`}
        aria-label="Right pane"
      >
        <div className="command-monitor-head">
          <SessionSwitcher
            ariaLabel="Right pane view"
            options={availableContextPaneTabs.map(
              (tab): SessionSwitcherOption => ({
                id: tab,
                label: contextPaneTabLabel(tab),
              }),
            )}
            selectedId={activeContextPaneTab}
            onMove={onCycleContextPaneTab}
            onSelect={(tab) =>
              onSelectContextPaneTab?.(tab as ContextPaneTabKey)
            }
          />
        </div>

        <div
          ref={contentRef}
          className="command-monitor-content"
          onScroll={(event) => {
            if (activeContextPaneTab === "coordination")
              coordinationScrollTop.current = event.currentTarget.scrollTop;
          }}
        >
          {activeContextPaneTab === "messages" &&
          messageNavigatorBookmarksEnabled ? (
            <div className="messages-navigator-toolbar">
              <div
                className="messages-navigator-filter-toolbar"
                role="group"
                aria-label="Messages filter"
              >
                <button
                  className={`messages-navigator-filter${messageNavigatorFilter === "all" ? " is-active" : ""}`}
                  type="button"
                  aria-pressed={messageNavigatorFilter === "all"}
                  onClick={() => setMessageNavigatorFilter("all")}
                >
                  All
                </button>
                <button
                  className={`messages-navigator-filter${messageNavigatorFilter === "bookmarks" ? " is-active" : ""}`}
                  type="button"
                  aria-pressed={messageNavigatorFilter === "bookmarks"}
                  onClick={() => setMessageNavigatorFilter("bookmarks")}
                >
                  Bookmark
                </button>
              </div>
              {messageNavigatorPage?.loading ? (
                <LoadingIndicator label="Loading Messages" />
              ) : null}
              {messageNavigatorPage?.error ? (
                <div role="alert" className="live-run-error-block">
                  <p className="live-run-error">{messageNavigatorPage.error}</p>
                  <button type="button" onClick={messageNavigatorPage.onRetry}>
                    Retry
                  </button>
                </div>
              ) : null}
            </div>
          ) : null}
          <div className={`command-monitor-stack ${activeContextPaneTab}`}>
            {coordinationSessionId ? (
              <CoordinationPane
                sessionId={coordinationSessionId}
                active={visible && activeContextPaneTab === "coordination"}
                navigation={coordinationNavigation}
                scrollContainerRef={contentRef}
              />
            ) : null}
            {activeContextPaneTab === "latest-command" &&
            runningDetailsEntries.length > 0 ? (
              <div className="command-monitor-card">
                <div className="command-monitor-card-head">
                  <div className="command-monitor-meta">
                    <span className="live-run-step-type">Details</span>
                    <span className="command-monitor-source">Confirmed</span>
                  </div>
                </div>

                <div className="command-monitor-confirmed-list">
                  {runningDetailsEntries.map((entry) => (
                    <article
                      key={entry.id}
                      className="command-monitor-confirmed-item"
                    >
                      <div className="command-monitor-card-head compact">
                        <div className="command-monitor-meta">
                          <span
                            className={`live-run-step-status ${liveRunStepToneClassName(entry.status)}`}
                          >
                            {liveRunStepStatusLabel(entry.status)}
                          </span>
                          <span className="live-run-step-type">
                            {operationTypeLabel(entry.type)}
                          </span>
                        </div>
                      </div>

                      {entry.type === "command_execution" ? (
                        <div
                          className="live-run-command-summary compact"
                          aria-label="Confirmed command"
                        >
                          <span
                            className="live-run-command-prefix"
                            aria-hidden="true"
                          >
                            $
                          </span>
                          <code className="live-run-command-text">
                            {entry.summary}
                          </code>
                        </div>
                      ) : (
                        <p className="command-monitor-confirmed-summary">
                          {entry.summary}
                        </p>
                      )}

                      {entry.details ? (
                        <details className="command-monitor-details live-run-step-details">
                          <summary>
                            {liveRunStepDetailsLabel(entry.type)}
                          </summary>
                          <pre>{entry.details}</pre>
                        </details>
                      ) : null}
                    </article>
                  ))}
                </div>
              </div>
            ) : null}

            {activeContextPaneTab === "latest-command" &&
            (commandHistoryLoading || commandHistoryError) ? (
              <div
                className="command-monitor-empty-shell"
                aria-busy={commandHistoryLoading || undefined}
              >
                {commandHistoryLoading ? (
                  <LoadingIndicator inline label="Loading command history" />
                ) : null}
                {commandHistoryError ? (
                  <p className="live-run-error" role="alert">
                    {commandHistoryError}
                  </p>
                ) : null}
                {commandHistoryError && onRetryCommandHistory ? (
                  <button
                    type="button"
                    className="drawer-toggle secondary"
                    onClick={onRetryCommandHistory}
                  >
                    Retry
                  </button>
                ) : null}
              </div>
            ) : null}

            {activeContextPaneTab === "latest-command" ? (
              latestCommandView ? (
                <div className="command-monitor-card">
                  <div className="command-monitor-card-head">
                    <div className="command-monitor-meta">
                      <span
                        className={`live-run-step-status ${contextPaneProjection.latestCommandToneClassName}`}
                      >
                        {contextPaneProjection.latestCommandStatusLabel}
                      </span>
                      <span className="live-run-step-type">Command</span>
                      <span className="command-monitor-source">
                        {contextPaneProjection.latestCommandSourceCopy}
                      </span>
                    </div>
                    {latestCommandView.riskLabels.length > 0 ? (
                      <div
                        className="command-monitor-risk-list"
                        aria-label="Command risk"
                      >
                        {latestCommandView.riskLabels.map((label) => (
                          <span
                            key={label}
                            className={`command-monitor-risk ${label.toLowerCase()}`}
                          >
                            {label}
                          </span>
                        ))}
                      </div>
                    ) : null}
                  </div>

                  <div
                    className="live-run-command-summary"
                    aria-label="Executed command"
                  >
                    <span
                      className="live-run-command-prefix"
                      aria-hidden="true"
                    >
                      $
                    </span>
                    <code className="live-run-command-text">
                      {latestCommandView.summary}
                    </code>
                  </div>

                  {latestCommandView.exitCode !== undefined ? (
                    <p>Exit Code: {latestCommandView.exitCode}</p>
                  ) : null}
                  {latestCommandView.errorMessage ? (
                    <p className="live-run-error" role="alert">
                      {latestCommandView.errorMessage}
                    </p>
                  ) : null}
                  {latestCommandView.truncated ? <p>Output Truncated</p> : null}
                  {latestCommandView.details ? (
                    <details className="command-monitor-details live-run-step-details">
                      <summary>Command Details</summary>
                      <pre>{latestCommandView.details}</pre>
                    </details>
                  ) : null}

                  {selectedSessionLiveRunErrorMessage &&
                  isSelectedSessionRunning ? (
                    <div className="live-run-error-block" role="alert">
                      <strong>Run Error</strong>
                      <p className="live-run-error">
                        {selectedSessionLiveRunErrorMessage}
                      </p>
                    </div>
                  ) : null}
                </div>
              ) : (
                <div className="command-monitor-empty-shell">
                  {commandHistoryUnrecorded ? (
                    <p role="status">Command history not recorded.</p>
                  ) : null}
                  {selectedSessionLiveRunErrorMessage ? (
                    <div className="live-run-error-block" role="alert">
                      <strong>Run Error</strong>
                      <p className="live-run-error">
                        {selectedSessionLiveRunErrorMessage}
                      </p>
                    </div>
                  ) : null}
                </div>
              )
            ) : null}

            {activeContextPaneTab === "tasks" ? (
              taskEntries.length > 0 ? (
                <div className="command-monitor-card">
                  <div className="command-monitor-card-head">
                    <div className="command-monitor-meta">
                      <span className="live-run-step-type">Tasks</span>
                      <span className="command-monitor-source">Copilot</span>
                    </div>
                  </div>

                  <div className="command-monitor-confirmed-list">
                    {taskEntries.map((task) => (
                      <article
                        key={task.id}
                        className="command-monitor-confirmed-item"
                      >
                        <div className="command-monitor-card-head compact">
                          <div className="command-monitor-meta">
                            <span
                              className={`live-run-step-status ${liveBackgroundTaskToneClassName(task.status)}`}
                            >
                              {sessionBackgroundActivityStatusLabel(
                                task.status,
                              )}
                            </span>
                            <span className="live-run-step-type">
                              {task.kind === "agent" ? "Agent" : "Shell"}
                            </span>
                          </div>
                        </div>
                        <p className="command-monitor-confirmed-summary">
                          {task.title}
                        </p>
                        {task.details ? (
                          <details className="command-monitor-details live-run-step-details">
                            <summary>Task Details</summary>
                            <pre>{task.details}</pre>
                          </details>
                        ) : null}
                      </article>
                    ))}
                  </div>
                </div>
              ) : (
                <div className="command-monitor-empty-shell" />
              )
            ) : null}

            {activeContextPaneTab === "reasoning" ? (
              liveRunReasoningText.trim().length > 0 ? (
                <div className="command-monitor-card">
                  <div className="command-monitor-card-head">
                    <div className="command-monitor-meta">
                      <span
                        className={`live-run-step-status ${contextPaneProjection.reasoningToneClassName}`}
                      >
                        {isSelectedSessionRunning ? "Running" : "Retained"}
                      </span>
                      <span className="live-run-step-type">Reasoning</span>
                      <span className="command-monitor-source">
                        {isSelectedSessionRunning ? "Live Run" : "Last Run"}
                      </span>
                    </div>
                  </div>
                  <div className="command-monitor-details live-run-step-details live-reasoning-details">
                    <pre>{liveRunReasoningText}</pre>
                  </div>
                </div>
              ) : (
                <div className="command-monitor-empty-shell" />
              )
            ) : null}

            {activeContextPaneTab === "messages" && messageNavigatorPage ? (
              <PagedMessageNavigator
                key={`${messageNavigatorSessionId}:${messageNavigatorFilter}`}
                page={messageNavigatorPage}
                scrollRef={contentRef}
                speakerLabel={messageNavigatorSpeakerLabel}
                renderSpeaker={renderMessageNavigatorSpeaker}
                onJump={onJumpToMessage}
              />
            ) : activeContextPaneTab === "messages" ? (
              <div className="messages-navigator">
                <div
                  className="messages-navigator-list"
                  role="list"
                  aria-label="Messages"
                >
                  {visibleMessageNavigatorEntries.length > 0 ? (
                    visibleMessageNavigatorEntries.map((entry, index) => {
                      const label = messageNavigatorRowLabel(
                        messageNavigatorSpeakerLabel(entry),
                        entry,
                      );
                      return (
                        <button
                          key={entry.key}
                          ref={(node) => {
                            messageNavigatorButtonRefs.current[entry.key] =
                              node;
                          }}
                          className={`messages-navigator-row${entry.isCollapsed ? " is-collapsed" : ""}`}
                          type="button"
                          tabIndex={
                            index === messageNavigatorFocusIndex ? 0 : -1
                          }
                          aria-label={label}
                          title={label}
                          onFocus={() => setMessageNavigatorFocusIndex(index)}
                          onKeyDown={(event) =>
                            handleMessageNavigatorKeyDown(event, index)
                          }
                          onClick={() => onJumpToMessage?.(entry.key)}
                        >
                          <span
                            className={`messages-navigator-speaker${entry.accent ? " accent" : ""}`}
                          >
                            {renderMessageNavigatorSpeaker(entry)}
                          </span>
                          <span className="messages-navigator-copy">
                            {entry.preview ? (
                              <span className="messages-navigator-preview">
                                {entry.preview}
                              </span>
                            ) : null}
                            {entry.isCollapsed ? (
                              <span
                                className="messages-navigator-state"
                                aria-label="Collapsed"
                              >
                                Collapsed
                              </span>
                            ) : null}
                          </span>
                        </button>
                      );
                    })
                  ) : messageNavigatorBookmarksEnabled &&
                    messageNavigatorFilter === "bookmarks" ? null : (
                    <div className="command-monitor-empty-shell" />
                  )}
                </div>
              </div>
            ) : null}

            {activeContextPaneTab === "glossary" && glossaryPaneProps ? (
              <SessionGlossaryPane
                {...glossaryPaneProps}
                scrollContainerRef={contentRef}
              />
            ) : null}
          </div>
        </div>
      </section>

      {isCopilotSession ? (
        <section className="provider-usage-shell" aria-label="Copilot usage">
          <div className="provider-usage-strip">
            <div className="provider-usage-strip-copy">
              <span className="provider-usage-label">Copilot Usage</span>
              <strong>{selectedCopilotRemainingPercentLabel}</strong>
            </div>
            <span className="provider-usage-pill">
              {selectedCopilotRemainingRequestsLabel}
            </span>
          </div>

          <details className="provider-context-details">
            <summary>
              <span>Context</span>
              <span className="provider-context-summary-value">
                {selectedSessionContextTelemetryProjection.summaryLabel}
              </span>
            </summary>
            {selectedSessionContextTelemetry ? (
              <div className="provider-context-grid">
                <div className="provider-context-item">
                  <span>Current</span>
                  <strong>
                    {
                      selectedSessionContextTelemetryProjection.currentTokensLabel
                    }
                  </strong>
                </div>
                <div className="provider-context-item">
                  <span>Limit</span>
                  <strong>
                    {selectedSessionContextTelemetryProjection.tokenLimitLabel}
                  </strong>
                </div>
                <div className="provider-context-item">
                  <span>Messages</span>
                  <strong>
                    {
                      selectedSessionContextTelemetryProjection.messagesLengthLabel
                    }
                  </strong>
                </div>
                <div className="provider-context-item">
                  <span>System</span>
                  <strong>
                    {
                      selectedSessionContextTelemetryProjection.systemTokensLabel
                    }
                  </strong>
                </div>
                <div className="provider-context-item wide">
                  <span>Conversation</span>
                  <strong>
                    {
                      selectedSessionContextTelemetryProjection.conversationTokensLabel
                    }
                  </strong>
                </div>
                <div className="provider-context-item wide">
                  <span>Reset</span>
                  <strong>{selectedCopilotQuotaResetLabel}</strong>
                </div>
              </div>
            ) : null}
          </details>
        </section>
      ) : null}
    </aside>
  );
}
