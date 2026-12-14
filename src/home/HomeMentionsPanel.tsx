import { useMemo } from "react";
import {
  userMentionItemKey,
  type HomeUnreadUserMentionItem,
} from "../../src-shared/session/session-user-mention.js";
import { formatLocalDateTime } from "../schedules/schedule-time.js";
import { ButtonContent } from "../ui/button-content.js";
import { LoadError } from "../ui/load-error.js";
import { LoadingIndicator } from "../ui/loading-indicator.js";
import { CharacterAvatar } from "../ui/ui-utils.js";
import { buildHomeMentionGroups } from "./home-mentions-projection.js";
import type { HomeUserMentionsState } from "./use-home-user-mentions.js";

/** Home の Mentions パネルが受け取る検索語と未読メンションの状態・遷移操作。 */
export type HomeMentionsPanelProps = {
  searchText: string;
  mentions: HomeUserMentionsState;
};

/** チャット別に未読メンション回答を並べて表示し、押した回答へ遷移する。 */
export function HomeMentionsPanel({
  searchText,
  mentions,
}: HomeMentionsPanelProps) {
  const groups = useMemo(
    () => buildHomeMentionGroups(mentions.items, searchText),
    [mentions.items, searchText],
  );
  const isInitialLoading =
    mentions.status === "loading" && mentions.items.length === 0;

  return (
    <section
      id="home-panel-mentions"
      className="home-monitor-panel home-mentions-panel"
      role="tabpanel"
      aria-label="Mentions"
    >
      <div
        className="home-mentions-body"
        aria-busy={mentions.status === "loading" || mentions.refreshing}
      >
        {isInitialLoading ? (
          <LoadingIndicator
            label="Loading Mentions"
            className="home-session-list-load-status"
          />
        ) : null}
        {mentions.readError ? (
          <LoadError
            message={mentions.readError}
            onRetry={mentions.retry}
            retryBusy={mentions.refreshing}
          />
        ) : null}
        {mentions.openError ? <LoadError message={mentions.openError} /> : null}
        <div className="home-mentions-list" aria-label="Unread Mentions">
          {groups.map((group) => {
            const countText = group.items.length.toLocaleString("en-US");
            const isAuxiliary = group.target.kind === "auxiliary";
            const groupAriaLabel = isAuxiliary
              ? `${group.chatTitle} (Auxiliary in ${group.parentSessionTitle ?? "Main"}), ${countText} unread`
              : `${group.chatTitle}, ${countText} unread`;
            return (
              <section
                key={group.key}
                className="home-monitor-card home-mentions-group"
                aria-label={groupAriaLabel}
              >
                <div className="home-mentions-group-head">
                  <CharacterAvatar
                    character={{
                      name: group.characterName,
                      iconPath: group.characterIconPath,
                    }}
                    size="tiny"
                    className="home-monitor-avatar"
                  />
                  <div className="home-mentions-group-identity">
                    <strong className="home-mentions-group-title">
                      {group.chatTitle}
                    </strong>
                    {isAuxiliary && group.parentSessionTitle ? (
                      <span className="home-mentions-group-parent">
                        {group.parentSessionTitle}
                      </span>
                    ) : null}
                  </div>
                  {isAuxiliary ? (
                    <span className="session-mode-badge auxiliary home-mentions-kind-badge">
                      Auxiliary
                    </span>
                  ) : null}
                  <span
                    className="home-mentions-group-count"
                    aria-label={`${countText} unread`}
                  >
                    {countText}
                  </span>
                </div>
                <ul className="home-mentions-items">
                  {group.items.map((item: HomeUnreadUserMentionItem) => {
                    const key = userMentionItemKey(item.target, item.turnId);
                    const opening = mentions.openingKey === key;
                    const preview = item.preview || `Turn #${item.turnId}`;
                    const timestamp = formatLocalDateTime(item.completedAt);
                    return (
                      <li key={key} className="home-mentions-item-row">
                        <button
                          type="button"
                          className="home-mentions-item"
                          disabled={opening}
                          aria-busy={opening || undefined}
                          aria-label={`Open Mention in ${group.chatTitle}: ${preview}${timestamp ? ` (${timestamp})` : ""}`}
                          onClick={() => void mentions.openMention(item)}
                        >
                          <ButtonContent busy={opening} busyLabel="Opening">
                            <span className="home-mentions-item-preview">
                              {preview}
                            </span>
                            {timestamp ? (
                              <time
                                className="home-mentions-item-time"
                                dateTime={item.completedAt}
                              >
                                {timestamp}
                              </time>
                            ) : null}
                          </ButtonContent>
                        </button>
                      </li>
                    );
                  })}
                </ul>
              </section>
            );
          })}
        </div>
      </div>
    </section>
  );
}
