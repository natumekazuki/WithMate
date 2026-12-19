import {
  useId,
  type KeyboardEvent,
  type MouseEvent,
  type ReactNode,
} from "react";

import type { AuxiliarySessionSummary } from "../../src-shared/auxiliary/auxiliary-session-state.js";
import type { HomeSessionSummary } from "../../src-shared/session/session-state.js";
import type {
  SessionMonitorContextMenuPoint,
  SessionMonitorManagedSubagent,
} from "../../src-shared/window/withmate-window-types.js";
import { ManagedSubagentIcon } from "../chat/managed-subagent-icon.js";
import { ComposerIcon } from "../chat/composer/composer-icon.js";
import { CharacterAvatar } from "../ui/ui-utils.js";
import { SessionMarkdownLinkCopy } from "../ui/SessionMarkdownLinkCopy.js";
import {
  getHomeAuxiliarySessionState,
  HOME_SESSION_FAILURE_STATE,
  type HomeSessionState,
} from "./home-session-projection.js";

/** 状態をアイコンで示し、件数や内訳があれば同じ意味を読み上げ名とツールチップに付ける。 */
export function MonitorStatusIcon({
  kind,
  label,
  count,
  description,
}: {
  kind: HomeSessionState["kind"];
  label: string;
  count?: number;
  description?: string;
}) {
  const accessibleText =
    description ?? (count === undefined ? label : `${label}: ${count}`);
  return (
    <span
      className={`home-monitor-status-icon ${kind}`}
      role="img"
      aria-label={accessibleText}
      title={accessibleText}
    >
      <span className="home-monitor-status-icon-mark" aria-hidden="true" />
      {count === undefined ? null : (
        <span className="home-monitor-status-icon-count">: {count}</span>
      )}
    </span>
  );
}

/** 一つの Main と関連 Auxiliary の表示状態、および Main・Auxiliary を別々に開く操作。 */
type HomeSessionCardProps = {
  session: HomeSessionSummary;
  mainState: HomeSessionState;
  auxiliarySessions: readonly AuxiliarySessionSummary[];
  auxiliaryExpanded: boolean;
  onToggleAuxiliary: () => void;
  onOpenMain: () => void;
  onOpenAuxiliary: (auxiliarySessionId: string) => void;
  onShowContextMenu: (point: SessionMonitorContextMenuPoint) => void;
  managedSubagents?: readonly SessionMonitorManagedSubagent[];
  managedExpanded?: boolean;
  onToggleManaged?: () => void;
  onOpenManaged?: (child: SessionMonitorManagedSubagent) => void;
  coordinationPrimary?: boolean;
  isWindowOpen?: boolean;
  mainDisclosure?: ReactNode;
  hasUnreadMention?: boolean;
  unreadMentionAuxiliaryIds?: ReadonlySet<string>;
};

/** Main の状態と未読を示し、配下の Auxiliary は集計表示から個別の行へ展開できるようにする。 */
export function HomeSessionCard({
  session,
  mainState,
  auxiliarySessions,
  auxiliaryExpanded,
  onToggleAuxiliary,
  onOpenMain,
  onOpenAuxiliary,
  onShowContextMenu,
  managedSubagents = [],
  managedExpanded = false,
  onToggleManaged,
  onOpenManaged,
  coordinationPrimary,
  isWindowOpen,
  mainDisclosure,
  hasUnreadMention = false,
  unreadMentionAuxiliaryIds,
}: HomeSessionCardProps) {
  const auxiliaryId = useId();
  const managedId = useId();
  const title = session.taskTitle || session.id;
  const mainUnread = session.hasUnreadResult === true;
  const auxiliaryUnread = auxiliarySessions.some(
    (summary) => summary.hasUnreadResult,
  );
  const discloseAuxiliary = `${auxiliaryExpanded ? "Hide" : "Show"} Auxiliary sessions for ${title}`;
  const windowState =
    isWindowOpen === undefined
      ? ""
      : `Window ${isWindowOpen ? "Open" : "Closed"}`;
  const mainLabel = coordinationPrimary
    ? `Open Coordination for ${title}`
    : `${isWindowOpen ? "Focus Session" : isWindowOpen === false ? "Open Session" : "Open session"}: ${title}` +
      (windowState ? `; ${windowState}; Main ${mainState.label}` : "") +
      (mainUnread ? "; Unread Result" : "") +
      (hasUnreadMention ? "; Unread Mention" : "");
  /** 手動 Auxiliary と管理子は別に数えるが、状態の並びとアイコンは共通にする。 */
  const statusCounts = (sessions: readonly AuxiliarySessionSummary[]) =>
    [
      { kind: "approval" as const, label: "Attention" },
      { kind: "running" as const, label: "Running" },
      { kind: "running" as const, label: "Canceling" },
      { kind: "running" as const, label: "Waiting For Stop" },
      HOME_SESSION_FAILURE_STATE,
      { kind: "neutral" as const, label: "Idle" },
    ]
      .map((group) => ({
        ...group,
        count: sessions.filter(
          (summary) =>
            getHomeAuxiliarySessionState(summary).label === group.label,
        ).length,
      }))
      .filter((group) => group.count > 0);
  /** 状態の読み上げを持たなかった既存の手動 Auxiliary 入口の操作名を保つ。 */
  const renderDisclosure = (
    id: string,
    disclosure: string,
    label: string,
    sessions: readonly AuxiliarySessionSummary[],
    expanded: boolean,
    icon: ReactNode,
    toggle: (() => void) | undefined,
    showCounts: boolean,
    unread = false,
  ) => {
    const counts = statusCounts(sessions);
    const details = showCounts
      ? `; ${counts.map(({ label, count }) => `${label}: ${count}`).join(", ")}`
      : "";
    return (
      <button
        className={`home-monitor-disclosure${unread ? " has-unread-result" : ""}`}
        type="button"
        aria-label={`${disclosure}${details}${unread ? "; Unread Result" : ""}`}
        title={disclosure + details}
        aria-expanded={expanded}
        aria-controls={expanded ? id : undefined}
        onClick={toggle}
      >
        {icon}
        <span
          className="home-monitor-status-cluster home-monitor-auxiliary-status"
          aria-label={`${label} status`}
        >
          {counts.map((group) => (
            <MonitorStatusIcon
              key={group.label}
              kind={group.kind}
              label={`${label} ${group.label}`}
              count={group.count}
            />
          ))}
        </span>
        <span aria-hidden="true">{expanded ? "▾" : "▸"}</span>
      </button>
    );
  };

  /** 受け付けたメニュー操作を、ポインター座標またはキー操作元の行の位置とともに通知する。 */
  const showMenu = (
    event: MouseEvent<HTMLElement> | KeyboardEvent<HTMLElement>,
  ) => {
    if ("key" in event) {
      // Chromium はコンテキストメニューキーで contextmenu を発火する。Crew はそのイベントを一度だけ処理する。
      const contextMenuKey = event.key === "ContextMenu" && !windowState;
      if (!contextMenuKey && !(event.key === "F10" && event.shiftKey)) return;
    }
    event.preventDefault();
    const rect = (
      "key" in event ? (event.target as HTMLElement) : event.currentTarget
    ).getBoundingClientRect();
    onShowContextMenu({
      x: Math.max(
        0,
        Math.round("clientX" in event ? event.clientX : rect.left),
      ),
      y: Math.max(
        0,
        Math.round("clientY" in event ? event.clientY : rect.bottom),
      ),
    });
  };

  const auxiliaryDisclosure = auxiliarySessions.length
    ? renderDisclosure(
        auxiliaryId,
        discloseAuxiliary,
        "Auxiliary",
        auxiliarySessions,
        auxiliaryExpanded,
        <ComposerIcon name="auxiliary" />,
        onToggleAuxiliary,
        !!windowState,
        auxiliaryUnread,
      )
    : null;
  const managedDisclosure = managedSubagents.length
    ? renderDisclosure(
        managedId,
        `${managedExpanded ? "Hide" : "Show"} managed Subagents for ${title}`,
        "Subagent",
        managedSubagents.map(({ summary }) => summary),
        managedExpanded,
        <ManagedSubagentIcon />,
        onToggleManaged,
        true,
      )
    : null;
  const groups = new Map<string, SessionMonitorManagedSubagent[]>();
  if (managedExpanded)
    for (const child of managedSubagents) {
      const id = child.caller.sessionId;
      const children = groups.get(id) ?? [];
      children.push(child);
      groups.set(id, children);
    }

  return (
    <div className="home-monitor-card">
      <div
        className="home-monitor-parent-row"
        onContextMenu={showMenu}
        onKeyDown={windowState ? showMenu : undefined}
      >
        <div
          className="home-monitor-parent-identity"
          role="group"
          aria-label={`Main session: ${title}`}
        >
          <span
            className="home-monitor-status-cluster"
            aria-label={`Main status: ${mainState.label}`}
          >
            <MonitorStatusIcon
              kind={mainState.kind}
              label={`Main ${mainState.label}`}
            />
          </span>
          <button
            className={`home-monitor-parent-button${mainUnread ? " has-unread-result" : ""}${hasUnreadMention ? " has-unread-mention" : ""}`}
            type="button"
            onClick={onOpenMain}
            onKeyDown={windowState ? undefined : showMenu}
            aria-label={mainLabel}
            title={windowState ? `${title} — ${windowState}` : title}
          >
            <CharacterAvatar
              character={{
                name: session.character,
                iconPath: session.characterIconPath,
              }}
              size="tiny"
              className="home-monitor-avatar"
            />
            <strong className="home-monitor-parent-title">{title}</strong>
          </button>
        </div>
        {managedDisclosure ? (
          <div className="home-monitor-related-disclosures">
            {auxiliaryDisclosure}
            {managedDisclosure}
          </div>
        ) : mainDisclosure && auxiliaryDisclosure ? (
          <div className="home-crew-disclosures">
            {mainDisclosure}
            {auxiliaryDisclosure}
          </div>
        ) : (
          (mainDisclosure ?? auxiliaryDisclosure)
        )}
      </div>
      {auxiliaryExpanded ? (
        <div
          className="home-monitor-auxiliary-list"
          id={auxiliaryId}
          aria-label={`Auxiliary sessions for ${title}`}
        >
          {auxiliarySessions.map((summary, index) => {
            const status = getHomeAuxiliarySessionState(summary);
            const preview = summary.preview?.trim() ?? "";
            const hasAuxiliaryMention =
              unreadMentionAuxiliaryIds?.has(summary.id) === true;
            return (
              <div key={summary.id} className="home-monitor-related-row">
                <button
                  className={`home-monitor-auxiliary-row${summary.hasUnreadResult ? " has-unread-result" : ""}${hasAuxiliaryMention ? " has-unread-mention" : ""}`}
                  type="button"
                  onClick={() => onOpenAuxiliary(summary.id)}
                  aria-label={`${preview ? `Open Auxiliary: ${preview}` : `Open Auxiliary ${index + 1}`}${summary.hasUnreadResult ? "; Unread Result" : ""}${hasAuxiliaryMention ? "; Unread Mention" : ""}${windowState ? `; ${status.label}` : ""}`}
                >
                  <CharacterAvatar
                    character={{
                      name: "",
                      iconPath: summary.characterIconPath ?? "",
                    }}
                    size="tiny"
                    className="home-monitor-auxiliary-avatar"
                  />
                  <span className="home-monitor-auxiliary-preview">
                    {preview}
                  </span>
                  <MonitorStatusIcon
                    kind={status.kind}
                    label={`Auxiliary ${status.label}`}
                  />
                </button>
                <SessionMarkdownLinkCopy
                  title={summary.title}
                  kind="auxiliary"
                  id={summary.id}
                  incarnationId={summary.createdAt}
                />
              </div>
            );
          })}
        </div>
      ) : null}
      {managedExpanded && managedDisclosure ? (
        <div
          className="home-monitor-auxiliary-list"
          id={managedId}
          aria-label={`Managed Subagents for ${title}`}
        >
          {[...groups].map(([id, children]) => {
            const caller = children[0]!.caller;
            const callerLabel =
              caller.kind === "main"
                ? "Main"
                : `Auxiliary · ${auxiliarySessions.find((entry) => entry.id === id)?.title || "Auxiliary"}`;
            return (
              <div key={id} role="group" aria-label={callerLabel}>
                <div className="home-monitor-managed-caller">{callerLabel}</div>
                {children.map((child) => {
                  const { summary } = child;
                  const status = getHomeAuxiliarySessionState(summary);
                  return (
                    <div key={summary.id} className="home-monitor-related-row">
                      <button
                        className="home-monitor-auxiliary-row"
                        type="button"
                        onClick={() => onOpenManaged?.(child)}
                        aria-label={`Open Subagent: ${summary.title}; ${status.label}`}
                      >
                        <CharacterAvatar
                          character={{
                            name: summary.character ?? "",
                            iconPath: summary.characterIconPath ?? "",
                          }}
                          size="tiny"
                          className="home-monitor-auxiliary-avatar"
                        />
                        <span className="home-monitor-auxiliary-preview">
                          {summary.title}
                        </span>
                        <MonitorStatusIcon {...status} />
                      </button>
                      <SessionMarkdownLinkCopy
                        title={summary.title}
                        kind="managed"
                        id={summary.id}
                        incarnationId={summary.createdAt}
                      />
                    </div>
                  );
                })}
              </div>
            );
          })}
        </div>
      ) : null}
    </div>
  );
}
