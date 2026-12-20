import { useEffect, useRef } from "react";

import { isReadOnlySession } from "../../src-shared/session/session-state.js";
import type { HomeSessionSummary } from "../../src-shared/session/session-state.js";
import type { SessionWorkLocation } from "../../src-shared/window/session-share-menu.js";
import { LoadingIndicator } from "../ui/loading-indicator.js";
import { LoadError } from "../ui/load-error.js";
import { ButtonContent } from "../ui/button-content.js";
import {
  openSessionShareMenu,
  sessionContextMenuTrigger,
} from "../ui/session-context-menu-trigger.js";
import type { SessionSummariesLoadStatus } from "../chat/runtime/session-summary-subscription.js";
import type { HomeSessionState } from "./home-session-projection.js";
import { buildCardThemeStyle, CharacterAvatar } from "../ui/ui-utils.js";
import { SessionRoleIcon } from "../ui/session-role-icon.js";

/** 最近の Session とピンの状態、ページ追加・再取得・Session を開く操作を受け取る。 */
export type HomeRecentSessionsPanelProps = {
  filteredSessionEntries: Array<{
    session: HomeSessionSummary;
    state: HomeSessionState;
  }>;
  onOpenSession: (sessionId: string) => void;
  onSetSessionPinned: (sessionId: string, isPinned: boolean) => void;
  onUseWorkLocation?: (location: SessionWorkLocation) => void;
  hasMore?: boolean;
  loadingMore?: boolean;
  onLoadMore?: () => void;
  pendingSessionPinIds?: readonly string[];
  sessionSummaryLoadStatus?: SessionSummariesLoadStatus;
  feedback?: string;
  onRetry?: () => void;
};

const HOME_SESSION_WEEKDAYS = [
  "Sun",
  "Mon",
  "Tue",
  "Wed",
  "Thu",
  "Fri",
  "Sat",
] as const;

/** 更新時刻を表示環境の日時と曜日で表し、解析できない値は元の表記を維持する。 */
export function formatHomeSessionUpdatedAt(value: string): string {
  const timestamp = new Date(value);
  if (Number.isNaN(timestamp.getTime())) {
    return value;
  }

  const year = String(timestamp.getFullYear()).padStart(4, "0");
  const month = String(timestamp.getMonth() + 1).padStart(2, "0");
  const day = String(timestamp.getDate()).padStart(2, "0");
  const weekday = HOME_SESSION_WEEKDAYS[timestamp.getDay()];
  const hours = String(timestamp.getHours()).padStart(2, "0");
  const minutes = String(timestamp.getMinutes()).padStart(2, "0");
  return `${year}-${month}-${day}(${weekday}) ${hours}:${minutes}`;
}

/** ピン留めの状態を塗りで区別する装飾。読み上げ用の操作名は親ボタンが持つ。 */
function PinIcon({ active }: { active: boolean }) {
  return (
    <svg
      className={`home-session-pin-icon${active ? " active" : ""}`}
      viewBox="0 0 20 20"
      aria-hidden="true"
      focusable="false"
    >
      <path
        d="m7.2 2.8 5.7 5.7 1.3-.3 1.2 1.2-3.6 1.9-1.9 3.6-1.2-1.2.3-1.3-5.7-5.7 1.3-1.3 1.3.3 1.3-1.3Zm-2.9 9.9 2.9 2.9-2.5 1.6-2-2 1.6-2.5Z"
        fill={active ? "currentColor" : "none"}
        stroke="currentColor"
        strokeWidth="1.3"
        strokeLinejoin="round"
      />
    </svg>
  );
}

/** ピン留めを先にして更新時刻順に表示し、一覧の末尾へ近づいたときに次ページを要求する。 */
export function HomeRecentSessionsPanel({
  filteredSessionEntries,
  onOpenSession,
  onSetSessionPinned,
  onUseWorkLocation,
  hasMore = false,
  loadingMore = false,
  onLoadMore,
  pendingSessionPinIds = [],
  sessionSummaryLoadStatus = "loaded",
  feedback = "",
  onRetry,
}: HomeRecentSessionsPanelProps) {
  const loadMoreSentinelRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    const sentinel = loadMoreSentinelRef.current;
    const scrollRoot = sentinel?.parentElement;
    if (
      !sentinel ||
      !scrollRoot ||
      !hasMore ||
      !onLoadMore ||
      typeof IntersectionObserver === "undefined"
    ) {
      return;
    }

    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) {
          onLoadMore();
        }
      },
      {
        root: scrollRoot,
        rootMargin: "0px 0px 96px",
      },
    );
    observer.observe(sentinel);
    return () => observer.disconnect();
  }, [hasMore, onLoadMore]);

  /** カードの ID を開く処理へ渡す。ピン操作とは別の入口にする。 */
  const openSession = (sessionId: string) => {
    onOpenSession(sessionId);
  };
  const visibleSessionEntries = filteredSessionEntries
    .map((entry) => ({
      kind: "agent" as const,
      updatedAt: entry.session.updatedAt,
      isPinned: entry.session.isPinned,
      entry,
    }))
    .sort((left, right) => {
      if (left.isPinned !== right.isPinned) {
        return left.isPinned ? -1 : 1;
      }
      const leftTime = Date.parse(left.updatedAt);
      const rightTime = Date.parse(right.updatedAt);
      return (
        (Number.isNaN(rightTime) ? 0 : rightTime) -
        (Number.isNaN(leftTime) ? 0 : leftTime)
      );
    });
  const hasVisibleEntries = visibleSessionEntries.length > 0;
  const isLoading = sessionSummaryLoadStatus === "loading";
  const loadErrorMessage =
    feedback ||
    (sessionSummaryLoadStatus === "error" ? "Could not load sessions." : "");

  return (
    <section
      id="home-panel-recentSessions"
      className="panel session-list-panel home-session-list-panel"
      role="tabpanel"
      aria-label="Recent Sessions"
    >
      {loadErrorMessage ? (
        <LoadError
          message={loadErrorMessage}
          onRetry={onRetry}
          retryDisabled={isLoading || loadingMore}
          className="home-session-list-feedback"
        />
      ) : null}
      <div
        className="session-card-list home-session-card-list"
        aria-busy={isLoading || loadingMore}
      >
        {visibleSessionEntries.map((item) => {
          const { session } = item.entry;
          const isReadOnly = isReadOnlySession(session);
          const isCharacterAuthoring =
            session.sessionKind === "character-authoring";
          const isPinPending = pendingSessionPinIds.includes(session.id);
          const { incarnationId } = session;
          const shareMenu =
            !isCharacterAuthoring && incarnationId
              ? sessionContextMenuTrigger((point) =>
                  openSessionShareMenu(
                    {
                      kind: "session",
                      sessionKind: "main",
                      sessionId: session.id,
                      incarnationId,
                    },
                    point,
                    onUseWorkLocation,
                  ),
                )
              : undefined;
          return (
            <div
              key={`agent-${session.id}`}
              className={`session-card home-session-card is-pinnable${session.isPinned ? " is-pinned" : ""}`}
              style={buildCardThemeStyle(session.characterThemeColors)}
              {...shareMenu}
            >
              <button
                className="home-session-card-open"
                type="button"
                aria-keyshortcuts={shareMenu ? "Shift+F10" : undefined}
                onClick={() => openSession(session.id)}
              >
                <CharacterAvatar
                  character={{
                    name: session.character,
                    iconPath: session.characterIconPath,
                  }}
                  size="tiny"
                  className="home-session-card-avatar"
                />
                <div className="session-card-copy">
                  <strong>
                    <SessionRoleIcon role={session.sessionRole} inline />
                    {session.taskTitle}
                  </strong>
                  <div className="session-card-subline home-session-card-meta">
                    <span>{`Workspace: ${session.workspacePath || session.workspaceLabel}`}</span>
                    <span>{`Updated ${formatHomeSessionUpdatedAt(session.updatedAt)}`}</span>
                  </div>
                </div>
              </button>
              <div className="home-session-card-actions">
                {isCharacterAuthoring || isReadOnly ? (
                  <div className="home-session-card-badges">
                    {isCharacterAuthoring ? (
                      <span className="session-mode-badge character">
                        Character
                      </span>
                    ) : null}
                    {isReadOnly ? (
                      <span className="session-status home-session-status neutral">
                        Read Only
                      </span>
                    ) : null}
                  </div>
                ) : null}
                <button
                  className={`home-session-pin-button${session.isPinned ? " is-active" : ""}`}
                  type="button"
                  aria-pressed={session.isPinned}
                  aria-label={
                    isPinPending
                      ? `Updating pin for ${session.taskTitle}`
                      : `${session.isPinned ? "Unpin" : "Pin"} ${session.taskTitle}`
                  }
                  title={
                    isPinPending
                      ? `Updating pin for ${session.taskTitle}`
                      : `${session.isPinned ? "Unpin" : "Pin"} ${session.taskTitle}`
                  }
                  aria-busy={isPinPending}
                  disabled={isPinPending}
                  onClick={() =>
                    onSetSessionPinned(session.id, !session.isPinned)
                  }
                >
                  <ButtonContent busy={isPinPending}>
                    <PinIcon active={session.isPinned} />
                  </ButtonContent>
                </button>
              </div>
            </div>
          );
        })}
        {!hasVisibleEntries && isLoading ? (
          <LoadingIndicator
            label="Loading sessions"
            className="home-session-list-load-status"
          />
        ) : null}
        {hasMore ? (
          <div
            ref={loadMoreSentinelRef}
            className="home-session-list-load-sentinel"
            aria-hidden="true"
          />
        ) : null}
        {loadingMore ? (
          <LoadingIndicator
            label="Loading more sessions"
            className="home-session-list-load-status"
          />
        ) : null}
      </div>
    </section>
  );
}
