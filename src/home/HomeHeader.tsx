import { useRef, type ReactNode } from "react";
import { getWithMateApi } from "../app/renderer-withmate-api.js";
import { useScheduleErrorIndicator } from "../schedules/use-schedule-error-indicator.js";

import { ButtonContent } from "../ui/button-content.js";
import { LoadingIndicator } from "../ui/loading-indicator.js";
import { LoadError } from "../ui/load-error.js";
import {
  renderHomeCharactersTabIcon,
  renderHomeCrewTabIcon,
  renderHomeMentionsTabIcon,
  renderHomeMonitorTabIcon,
  renderHomePlusIcon,
  renderHomePreviewsTabIcon,
  renderHomePullRequestsTabIcon,
  renderHomeRecentSessionsTabIcon,
  renderHomeRestoreIcon,
  renderHomeSchedulesTabIcon,
  renderHomeSearchIcon,
  renderHomeSettingsIcon,
} from "./home-icons.js";
import type { HomeLocalPrOpenState } from "./use-home-local-pr.js";

/** Home のタブの表示名と順序。 */
export const homeRightPaneLabels = {
  monitor: "Monitor",
  mentions: "Mentions",
  recentSessions: "Recent Sessions",
  crew: "Crew",
  schedules: "Schedules",
  characters: "Characters",
  previews: "Previews",
  localPr: "Pull Requests",
} as const;
/** ヘッダーと右ペインが共通で使う、選択中のタブの識別子。 */
export type HomeRightPaneView = keyof typeof homeRightPaneLabels;
const homeRightPaneViews = Object.keys(
  homeRightPaneLabels,
) as HomeRightPaneView[];

/** 各右ペインタブに対応するナビゲーションアイコンを返す。 */
function renderHomeRightPaneIcon(view: HomeRightPaneView): ReactNode {
  switch (view) {
    case "monitor":
      return renderHomeMonitorTabIcon();
    case "mentions":
      return renderHomeMentionsTabIcon();
    case "recentSessions":
      return renderHomeRecentSessionsTabIcon();
    case "crew":
      return renderHomeCrewTabIcon();
    case "schedules":
      return renderHomeSchedulesTabIcon();
    case "characters":
      return renderHomeCharactersTabIcon();
    case "previews":
      return renderHomePreviewsTabIcon();
    case "localPr":
      return renderHomePullRequestsTabIcon();
  }
}

/** 検索入力とタブ、起動・ウィンドウ操作、復元や準備状態のフィードバックを受け取る。 */
export type HomeHeaderProps = {
  searchInputText: string;
  onChangeSearchText: (value: string) => void;
  onSearchCompositionStart?: () => void;
  onSearchCompositionEnd?: (value: string) => void;
  onOpenLaunchDialog: () => void;
  canCreateSession: boolean;
  rightPaneView: HomeRightPaneView;
  onChangeRightPaneView: (view: HomeRightPaneView) => void;
  unreadMentionCount?: number;
  monitorWindowIcon: ReactNode;
  onOpenSessionMonitorWindow: () => void;
  localPrWindowOpen: HomeLocalPrOpenState;
  onOpenSettingsWindow: () => void;
  onRestoreSessionWindows: () => void;
  sessionWindowRestoreIds?: readonly string[];
  sessionWindowRestorePending?: boolean;
  sessionWindowRestoreFeedback?: string;
  mateLoadStatus?: "loading" | "loaded" | "error";
  mateLoadError?: string;
  onRetryMateStatus?: () => void;
};

/** 左の縦アイコンナビレールと上部の検索・作成・復元操作を構成する。 */
export function HomeHeader({
  searchInputText,
  onChangeSearchText,
  onSearchCompositionStart,
  onSearchCompositionEnd,
  onOpenLaunchDialog,
  canCreateSession,
  rightPaneView,
  onChangeRightPaneView,
  unreadMentionCount = 0,
  monitorWindowIcon,
  onOpenSessionMonitorWindow,
  localPrWindowOpen,
  onOpenSettingsWindow,
  onRestoreSessionWindows,
  sessionWindowRestoreIds = [],
  sessionWindowRestorePending = false,
  sessionWindowRestoreFeedback = "",
  mateLoadStatus = "loaded",
  mateLoadError = "",
  onRetryMateStatus,
}: HomeHeaderProps) {
  const searchInputRef = useRef<HTMLInputElement>(null);
  const hasScheduleErrors = useScheduleErrorIndicator(getWithMateApi());
  const {
    opening: localPrOpening,
    error: localPrError,
    open: openLocalPr,
  } = localPrWindowOpen;
  return (
    <>
      <aside className="home-nav-rail" aria-label="Home Navigation">
        <div
          className="home-pane-toggle"
          role="tablist"
          aria-label="Home Views"
          aria-orientation="vertical"
        >
          {homeRightPaneViews.map((view, index) => {
            const showError = view === "schedules" && hasScheduleErrors;
            const label = showError
              ? "Schedules: Unconfirmed Errors"
              : homeRightPaneLabels[view];
            const mentionBadgeCount =
              view === "mentions" && unreadMentionCount > 0
                ? unreadMentionCount
                : 0;
            const badgeText =
              mentionBadgeCount > 99
                ? "99+"
                : mentionBadgeCount > 0
                  ? mentionBadgeCount.toLocaleString("en-US")
                  : "";
            const accessibleLabel =
              mentionBadgeCount > 0
                ? `${label} (${mentionBadgeCount.toLocaleString("en-US")} unread)`
                : label;
            return (
              <button
                key={view}
                className={`home-pane-toggle-button${rightPaneView === view ? " active" : ""}`}
                type="button"
                role="tab"
                aria-label={accessibleLabel}
                title={accessibleLabel}
                aria-controls={
                  rightPaneView === view ? `home-panel-${view}` : undefined
                }
                aria-selected={rightPaneView === view}
                tabIndex={rightPaneView === view ? 0 : -1}
                onClick={() => onChangeRightPaneView(view)}
                onKeyDown={(event) => {
                  const count = homeRightPaneViews.length;
                  const next =
                    event.key === "ArrowUp" || event.key === "ArrowLeft"
                      ? (index - 1 + count) % count
                      : event.key === "ArrowDown" || event.key === "ArrowRight"
                        ? (index + 1) % count
                        : event.key === "Home"
                          ? 0
                          : event.key === "End"
                            ? count - 1
                            : null;
                  if (next === null) return;
                  event.preventDefault();
                  onChangeRightPaneView(homeRightPaneViews[next]!);
                  event.currentTarget.parentElement
                    ?.querySelectorAll("button")
                    [next]?.focus();
                }}
              >
                <span className="home-nav-icon" aria-hidden="true">
                  {renderHomeRightPaneIcon(view)}
                  {showError ? (
                    <span className="home-schedule-error-indicator">!</span>
                  ) : null}
                </span>
                {badgeText ? (
                  <span className="home-nav-badge" aria-hidden="true">
                    {badgeText}
                  </span>
                ) : null}
                <span className="sr-only">{accessibleLabel}</span>
              </button>
            );
          })}
        </div>

        <div className="home-nav-rail-actions">
          <button
            className="launch-toggle home-nav-icon-button home-monitor-window-button"
            type="button"
            aria-label="Open session monitor window"
            title="Open Session Monitor Window"
            onClick={onOpenSessionMonitorWindow}
          >
            {monitorWindowIcon}
          </button>
          <button
            className="launch-toggle home-nav-icon-button home-local-pr-window-button"
            type="button"
            aria-label="Open Pull Requests"
            title="Open Pull Requests"
            disabled={localPrOpening}
            aria-busy={localPrOpening}
            onClick={() => void openLocalPr()}
          >
            <ButtonContent
              busy={localPrOpening}
              busyLabel="Opening Pull Requests"
            >
              <span className="home-nav-icon" aria-hidden="true">
                {renderHomePullRequestsTabIcon()}
              </span>
              <span className="sr-only">Open Pull Requests</span>
            </ButtonContent>
          </button>
          <button
            className="launch-toggle home-nav-icon-button home-settings-button"
            type="button"
            aria-label="Settings"
            title="Settings"
            onClick={onOpenSettingsWindow}
          >
            <span className="home-nav-icon" aria-hidden="true">
              {renderHomeSettingsIcon()}
            </span>
            <span className="sr-only">Settings</span>
          </button>
        </div>
      </aside>

      <header className="home-settings-rail">
        <div className="home-header-search">
          <div className="toolbar-search-field home-header-search-field">
            <span className="toolbar-search-icon" aria-hidden="true">
              {renderHomeSearchIcon()}
            </span>
            <input
              ref={searchInputRef}
              className="toolbar-search-input"
              type="search"
              aria-label="Search Sessions And Characters"
              value={searchInputText}
              onChange={(event) => onChangeSearchText(event.target.value)}
              onCompositionStart={onSearchCompositionStart}
              onCompositionEnd={(event) =>
                onSearchCompositionEnd?.(event.currentTarget.value)
              }
            />
            {searchInputText ? (
              <button
                className="home-search-clear"
                type="button"
                aria-label="Clear Search"
                title="Clear Search"
                onClick={() => {
                  onChangeSearchText("");
                  searchInputRef.current?.focus();
                }}
              >
                <svg viewBox="0 0 20 20" aria-hidden="true" focusable="false">
                  <path
                    d="m5 5 10 10M15 5 5 15"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="1.8"
                    strokeLinecap="round"
                  />
                </svg>
              </button>
            ) : null}
          </div>
          <button
            className="start-session-button"
            type="button"
            onClick={onOpenLaunchDialog}
            disabled={!canCreateSession}
            aria-label="New session"
            title="New Session"
          >
            <span className="home-create-icon">{renderHomePlusIcon()}</span>
          </button>
          <button
            className="restore-session-windows-button"
            type="button"
            aria-label="Restore Sessions"
            title="Restore Sessions"
            onClick={onRestoreSessionWindows}
            disabled={
              sessionWindowRestorePending ||
              sessionWindowRestoreIds.length === 0
            }
            aria-busy={sessionWindowRestorePending}
          >
            <ButtonContent busy={sessionWindowRestorePending}>
              <span className="home-nav-icon" aria-hidden="true">
                {renderHomeRestoreIcon()}
              </span>
              <span className="sr-only">Restore Sessions</span>
            </ButtonContent>
          </button>
        </div>

        {mateLoadStatus !== "loaded" ? (
          <div className="home-header-feedback">
            {mateLoadStatus === "loading" ? (
              <LoadingIndicator label="Loading app state" inline />
            ) : (
              <LoadError
                message={mateLoadError || "Could not load app state."}
                onRetry={onRetryMateStatus}
              />
            )}
          </div>
        ) : null}
        {sessionWindowRestoreFeedback ? (
          <div
            className="home-header-feedback settings-feedback"
            role="status"
            aria-live="polite"
          >
            {sessionWindowRestoreFeedback}
          </div>
        ) : null}
        {localPrError ? (
          <div className="home-header-feedback">
            <LoadError
              message="Could not open Pull Requests."
              onRetry={() => void openLocalPr()}
              retryDisabled={localPrOpening}
              retryBusy={localPrOpening}
            />
          </div>
        ) : null}
      </header>
    </>
  );
}
