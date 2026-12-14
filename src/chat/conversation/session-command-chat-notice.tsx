import type { SessionCommandChatExecution } from "../../../src-shared/session/session-command-chat.js";
import { formatCommandRunStatus } from "../../schedules/schedule-projection.js";
import { ComposerIcon } from "../composer/composer-icon.js";

/** 実行管理の入口やコマンドの詳細を置かず、既存の状態名を伝える。 */
export function SessionCommandChatNotice({
  execution,
}: {
  execution: SessionCommandChatExecution;
}) {
  const { label, tone } = formatCommandRunStatus(execution);
  return (
    <span className="command-chat-notice" data-tone={tone} role="status">
      <ComposerIcon name="terminal" />
      <span>Command · {label}</span>
    </span>
  );
}
