import { useMemo } from "react";
import {
  userMentionItemKey,
  type HomeUnreadUserMentionItem,
} from "../../src-shared/session/session-user-mention.js";
import { ComposerIcon } from "../chat/composer/composer-icon.js";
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

/** 親 Main Session ごとに未読メンション回答を 1 カードへまとめ、押した回答へ遷移する。 */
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

  /** 個別の未読返信 1 件を、既定幅で 1 行省略されるボタン行として描画する。 */
  const renderMentionRow = (
    item: HomeUnreadUserMentionItem,
    locationLabel: string,
  ) => {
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
          aria-label={`Open Mention in ${locationLabel}: ${preview}${timestamp ? ` (${timestamp})` : ""}`}
          onClick={() => void mentions.openMention(item)}
        >
          <ButtonContent busy={opening} busyLabel="Opening">
            <span className="home-mentions-item-preview">{preview}</span>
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
  };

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
            const countText = group.totalCount.toLocaleString("en-US");
            const groupAriaLabel = `${group.parentTitle}, ${countText} unread`;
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
                  <strong className="home-mentions-group-title">
                    {group.parentTitle}
                  </strong>
                  <span
                    className="home-mentions-group-count"
                    aria-label={`${countText} unread`}
                  >
                    {countText}
                  </span>
                </div>
                {group.mainItems.length > 0 ? (
                  <ul className="home-mentions-items">
                    {group.mainItems.map((item) =>
                      renderMentionRow(item, group.parentTitle),
                    )}
                  </ul>
                ) : null}
                {group.auxiliaryGroups.map((auxGroup) => (
                  <div
                    key={auxGroup.key}
                    className="home-mentions-aux-section"
                    role="group"
                    aria-label={`Auxiliary: ${auxGroup.chatTitle}`}
                  >
                    <div className="home-mentions-aux-head">
                      <span
                        className="home-mentions-aux-icon"
                        role="img"
                        aria-label="Auxiliary"
                        title="Auxiliary"
                      >
                        <ComposerIcon name="auxiliary" />
                      </span>
                      <span className="home-mentions-aux-title">
                        {auxGroup.chatTitle}
                      </span>
                    </div>
                    <ul className="home-mentions-items home-mentions-aux-items">
                      {auxGroup.items.map((item) =>
                        renderMentionRow(
                          item,
                          `Auxiliary ${auxGroup.chatTitle} (${group.parentTitle})`,
                        ),
                      )}
                    </ul>
                  </div>
                ))}
              </section>
            );
          })}
        </div>
      </div>
    </section>
  );
}
