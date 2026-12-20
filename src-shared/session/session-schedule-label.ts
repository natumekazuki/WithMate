import type {
  SessionScheduleAction,
  SessionSchedule,
  StoredSessionScheduleAction,
} from "./session-schedule.js";

/** 一覧と詳細に表示する予約の主文。 */
export function scheduleActionText(
  input: SessionScheduleAction | StoredSessionScheduleAction,
): string {
  return "command" in input ? input.command : input.userMessage;
}

const SCHEDULE_PROMPT_SUMMARY_MAX_CHARS = 200;

/** 一覧とリンクで、保存した主文を同じ表示名にする。 */
export function schedulePromptSummary(
  text: string,
  maxLength = SCHEDULE_PROMPT_SUMMARY_MAX_CHARS,
): string {
  const normalized = text.replace(/\s+/g, " ").trim();
  return normalized.length <= maxLength
    ? normalized
    : `${normalized.slice(0, Math.max(1, maxLength - 1)).trimEnd()}…`;
}

/** 予約に独立した名前欄はなく、保存した入力の一覧見出しを使う。 */
export function scheduleLinkTitle(
  schedule: Pick<SessionSchedule, "input">,
): string {
  return schedulePromptSummary(scheduleActionText(schedule.input));
}
