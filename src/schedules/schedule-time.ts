import {
  isValidSessionScheduleWindow,
  nextSessionScheduleOccurrence,
  SESSION_SCHEDULE_WINDOW_ORDER_ERROR,
  validateSessionScheduleCron,
  type SessionScheduleTrigger,
  type SessionScheduleWindow,
} from "../../src-shared/session/session-schedule-trigger.js";

/** 表示・入力に使う現在のローカルタイムゾーン情報。固定 TZ は使わない。 */
export type LocalTimeZoneInfo = {
  timeZone: string;
  offsetLabel: string;
  displayLabel: string;
};

/** 2桁ゼロ埋め文字列を返す。 */
function pad2(value: number): string {
  return String(value).padStart(2, "0");
}

/** 指定時刻のローカル UTC オフセットを `UTC+09:00` 形式で返す。 */
export function formatLocalUtcOffset(date: Date = new Date()): string {
  const offsetMinutes = -date.getTimezoneOffset();
  const sign = offsetMinutes >= 0 ? "+" : "-";
  const abs = Math.abs(offsetMinutes);
  const hours = Math.floor(abs / 60);
  const minutes = abs % 60;
  return `UTC${sign}${pad2(hours)}:${pad2(minutes)}`;
}

/** 実行環境の IANA タイムゾーン名を返す。取得できない場合は汎用表記を返す。 */
export function getLocalTimeZoneName(): string {
  return Intl.DateTimeFormat().resolvedOptions().timeZone || "Local Time";
}

/** 単一日時のローカル IANA タイムゾーン名とその日時時点の UTC オフセットを返す。 */
export function formatLocalTimeZoneForDate(
  date: Date | string | null | undefined,
): string {
  const timeZone = getLocalTimeZoneName();
  if (!date) return timeZone;
  const parsed = typeof date === "string" ? new Date(date) : date;
  if (!Number.isFinite(parsed.getTime())) return timeZone;
  return `${timeZone} (${formatLocalUtcOffset(parsed)})`;
}

/** 実行環境の指定時刻時点のタイムゾーン名とオフセットを英語表記で返す。 */
export function getLocalTimeZoneInfo(
  date: Date = new Date(),
): LocalTimeZoneInfo {
  const timeZone = getLocalTimeZoneName();
  const offsetLabel = formatLocalUtcOffset(date);
  return {
    timeZone,
    offsetLabel,
    displayLabel: `${timeZone} (${offsetLabel})`,
  };
}

/** ISO 日時を表示用ローカル TZ の短い時刻 (`HH:mm`, 24時間表記) に整形する。 */
export function formatLocalTime(iso: string): string {
  const date = new Date(iso);
  if (!Number.isFinite(date.getTime())) return iso;
  return new Intl.DateTimeFormat("en-GB", {
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).format(date);
}

/** ISO 日時を表示用ローカル TZ の日付 (`Dec 9` または年違いで `Dec 9, 2027`) に整形する。 */
export function formatLocalDate(iso: string, now: Date = new Date()): string {
  const date = new Date(iso);
  if (!Number.isFinite(date.getTime())) return iso;
  const sameYear = date.getFullYear() === now.getFullYear();
  return new Intl.DateTimeFormat("en-US", {
    month: "short",
    day: "numeric",
    ...(sameYear ? {} : { year: "numeric" }),
  }).format(date);
}

/** ISO 日時を表示用ローカル TZ のフル日時 (`Dec 9, 2026, 21:30`) に整形する。 */
export function formatLocalDateTime(iso: string): string {
  const date = new Date(iso);
  if (!Number.isFinite(date.getTime())) return iso;
  const datePart = new Intl.DateTimeFormat("en-US", {
    month: "short",
    day: "numeric",
    year: "numeric",
  }).format(date);
  return `${datePart}, ${formatLocalTime(iso)}`;
}

/** ISO 日時を保存・評価基準である UTC (`YYYY-MM-DD HH:mm UTC`) に整形する。 */
export function formatUtcDateTime(iso: string): string {
  const date = new Date(iso);
  if (!Number.isFinite(date.getTime())) return iso;
  return `${date.toISOString().slice(0, 16).replace("T", " ")} UTC`;
}

/** UTC の ISO 日時を `<input type="datetime-local">` 用のローカル時刻文字列に変換する。 */
export function toLocalDateTimeInputValue(iso: string): string {
  const date = new Date(iso);
  if (!Number.isFinite(date.getTime())) return "";
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}T${pad2(date.getHours())}:${pad2(date.getMinutes())}`;
}

/** `<input type="datetime-local">` のローカル時刻文字列を UTC の ISO 文字列へ変換する。 */
export function parseLocalDateTimeInputValue(value: string): string | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2}))?$/.exec(
    value.trim(),
  );
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = match[6] ? Number(match[6]) : 0;
  const date = new Date(year, month - 1, day, hour, minute, second, 0);
  // 存在しない日付（例: 2月30日）の繰り上がりを検出して拒否する。
  if (
    !Number.isFinite(date.getTime()) ||
    date.getFullYear() !== year ||
    date.getMonth() !== month - 1 ||
    date.getDate() !== day ||
    date.getHours() !== hour ||
    date.getMinutes() !== minute
  ) {
    return null;
  }
  return date.toISOString();
}

/** 新規単発予約の初期入力値として、現在時刻から1時間後をローカル入力形式で返す。 */
export function defaultOnceLocalDateTimeInput(now: Date = new Date()): string {
  const nextHour = new Date(now.getTime() + 60 * 60_000);
  nextHour.setSeconds(0, 0);
  return toLocalDateTimeInputValue(nextHour.toISOString());
}

/** フォームの有効期間入力（開始日時・終了日時）の検証結果。 */
export type ScheduleWindowPreview =
  | {
      status: "ok";
      startsAt: string | null;
      endsAt: string | null;
    }
  | {
      status: "invalid";
      message: string;
    };

/** ローカル日時入力の開始・終了を UTC へ変換し、終了が開始以上であることを検証する。 */
export function previewScheduleWindow(
  startsAtLocalInput: string,
  endsAtLocalInput: string,
  preserved?: {
    startsAt?: string | null;
    endsAt?: string | null;
  },
): ScheduleWindowPreview {
  let startsAt: string | null;
  if (preserved && preserved.startsAt !== undefined) {
    startsAt = preserved.startsAt;
  } else if (!startsAtLocalInput.trim()) {
    startsAt = null;
  } else {
    const parsed = parseLocalDateTimeInputValue(startsAtLocalInput);
    if (!parsed) {
      return {
        status: "invalid",
        message: "Enter a valid start date and time.",
      };
    }
    startsAt = parsed;
  }

  let endsAt: string | null;
  if (preserved && preserved.endsAt !== undefined) {
    endsAt = preserved.endsAt;
  } else if (!endsAtLocalInput.trim()) {
    endsAt = null;
  } else {
    const parsed = parseLocalDateTimeInputValue(endsAtLocalInput);
    if (!parsed) {
      return {
        status: "invalid",
        message: "Enter a valid end date and time.",
      };
    }
    endsAt = parsed;
  }

  if (!isValidSessionScheduleWindow({ startsAt, endsAt })) {
    return {
      status: "invalid",
      message: SESSION_SCHEDULE_WINDOW_ORDER_ERROR,
    };
  }
  return { status: "ok", startsAt, endsAt };
}

/** フォーム入力の次回実行プレビュー結果。共有 trigger 評価だけを使う。 */
export type ScheduleTriggerPreview =
  | {
      status: "ok";
      trigger: SessionScheduleTrigger;
      nextAt: string | null;
      scheduledAt: string;
      isPastOnce: boolean;
      isOutsideWindow: boolean;
    }
  | {
      status: "invalid";
      message: string;
    };

/** フォームの単発／Cron 入力を共有の trigger 評価で検証し、次回日時と UTC 対応を返す。 */
export function previewScheduleTrigger(
  kind: "once" | "cron",
  onceLocalInput: string,
  cronExpression: string,
  now: Date = new Date(),
  window?: SessionScheduleWindow | null,
): ScheduleTriggerPreview {
  if (kind === "once") {
    const iso = parseLocalDateTimeInputValue(onceLocalInput);
    if (!iso) {
      return {
        status: "invalid",
        message: "Enter a valid date and time.",
      };
    }
    const trigger: SessionScheduleTrigger = { kind: "once", at: iso };
    const isPastOnce = Date.parse(iso) <= now.getTime();
    const validWindow = isValidSessionScheduleWindow(window);
    const next = validWindow
      ? nextSessionScheduleOccurrence(trigger, now, window)
      : null;
    return {
      status: "ok",
      trigger,
      nextAt: next ? next.toISOString() : null,
      scheduledAt: iso,
      isPastOnce,
      isOutsideWindow: validWindow && !isPastOnce && next === null,
    };
  }

  const trimmed = cronExpression.trim();
  if (!trimmed) {
    return {
      status: "invalid",
      message: "Enter a 5-field UTC Cron expression.",
    };
  }
  try {
    validateSessionScheduleCron(trimmed);
    const trigger: SessionScheduleTrigger = {
      kind: "cron",
      expression: trimmed,
    };
    const validWindow = isValidSessionScheduleWindow(window);
    const next = validWindow
      ? nextSessionScheduleOccurrence(trigger, now, window)
      : null;
    return {
      status: "ok",
      trigger,
      nextAt: next ? next.toISOString() : null,
      scheduledAt: next ? next.toISOString() : "",
      isPastOnce: false,
      isOutsideWindow: validWindow && next === null,
    };
  } catch (error) {
    return {
      status: "invalid",
      message:
        error instanceof Error ? error.message : "Invalid Cron expression.",
    };
  }
}
