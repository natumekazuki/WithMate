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

/** 3桁ゼロ埋め文字列を返す。 */
function pad3(value: number): string {
  return String(value).padStart(3, "0");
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

/** ISO 日時を表示用ローカル TZ の時刻に整形する。秒・ミリ秒が 0 なら `HH:mm`、非 0 の桁は保持する。 */
export function formatLocalTime(iso: string): string {
  const date = new Date(iso);
  if (!Number.isFinite(date.getTime())) return iso;
  const seconds = date.getSeconds();
  const milliseconds = date.getMilliseconds();
  const base = `${pad2(date.getHours())}:${pad2(date.getMinutes())}`;
  if (milliseconds !== 0) {
    return `${base}:${pad2(seconds)}.${pad3(milliseconds)}`;
  }
  if (seconds !== 0) {
    return `${base}:${pad2(seconds)}`;
  }
  return base;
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

/** ISO 日時を保存・評価基準である UTC に整形する。秒・ミリ秒が 0 なら `YYYY-MM-DD HH:mm UTC`、非 0 の桁は保持する。 */
export function formatUtcDateTime(iso: string): string {
  const date = new Date(iso);
  if (!Number.isFinite(date.getTime())) return iso;
  const normalized = date.toISOString();
  if (date.getUTCMilliseconds() !== 0) {
    return `${normalized.slice(0, 23).replace("T", " ")} UTC`;
  }
  if (date.getUTCSeconds() !== 0) {
    return `${normalized.slice(0, 19).replace("T", " ")} UTC`;
  }
  return `${normalized.slice(0, 16).replace("T", " ")} UTC`;
}

/** UTC の ISO 日時を `<input type="datetime-local">` 用のローカル時刻文字列に変換する。秒・ミリ秒が非 0 なら桁を保持する。 */
export function toLocalDateTimeInputValue(iso: string): string {
  const date = new Date(iso);
  if (!Number.isFinite(date.getTime())) return "";
  const base = `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}T${pad2(date.getHours())}:${pad2(date.getMinutes())}`;
  const seconds = date.getSeconds();
  const milliseconds = date.getMilliseconds();
  if (milliseconds !== 0) {
    return `${base}:${pad2(seconds)}.${pad3(milliseconds)}`;
  }
  if (seconds !== 0) {
    return `${base}:${pad2(seconds)}`;
  }
  return base;
}

/** `<input type="datetime-local">` の入力値（必要時のみ秒・ミリ秒）に合わせた step 属性を返す。 */
export function getLocalDateTimeInputStep(
  ...values: ReadonlyArray<string | null | undefined>
): "1" | "0.001" | undefined {
  let hasSeconds = false;
  for (const value of values) {
    if (!value) continue;
    const trimmed = value.trim();
    if (/T\d{2}:\d{2}:\d{2}\.\d{1,3}$/.test(trimmed)) return "0.001";
    if (/T\d{2}:\d{2}:\d{2}$/.test(trimmed)) hasSeconds = true;
  }
  return hasSeconds ? "1" : undefined;
}

/** `<input type="datetime-local">` のローカル日時文字列パターン。 */
const LOCAL_DATE_TIME_INPUT_PATTERN =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,3}))?)?$/;

/** `<input type="datetime-local">` の壁時計表記を末尾ゼロ差を吸収した正準形式へ揃える。 */
export function normalizeLocalDateTimeInputValue(value: string): string | null {
  const match = LOCAL_DATE_TIME_INPUT_PATTERN.exec(value.trim());
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = match[6] ? Number(match[6]) : 0;
  const millisecond = match[7] ? Number(match[7].padEnd(3, "0")) : 0;
  // 夏時間の影響を避けるため UTC の暦検証だけで存在しない日付・時刻を弾く。
  const utcDate = new Date(
    Date.UTC(year, month - 1, day, hour, minute, second, millisecond),
  );
  if (
    !Number.isFinite(utcDate.getTime()) ||
    utcDate.getUTCFullYear() !== year ||
    utcDate.getUTCMonth() !== month - 1 ||
    utcDate.getUTCDate() !== day ||
    utcDate.getUTCHours() !== hour ||
    utcDate.getUTCMinutes() !== minute ||
    utcDate.getUTCSeconds() !== second ||
    utcDate.getUTCMilliseconds() !== millisecond
  ) {
    return null;
  }
  const base = `${String(year).padStart(4, "0")}-${pad2(month)}-${pad2(day)}T${pad2(hour)}:${pad2(minute)}`;
  if (millisecond !== 0) {
    return `${base}:${pad2(second)}.${pad3(millisecond)}`;
  }
  if (second !== 0) {
    return `${base}:${pad2(second)}`;
  }
  return base;
}

/** 2つのローカル日時入力が同じ壁時計日時を表すかを、ミリ秒末尾ゼロ差（`.12` と `.120` 等）を吸収して比較する。 */
export function isSameLocalDateTimeInputValue(
  left: string,
  right: string,
): boolean {
  const leftTrimmed = left.trim();
  const rightTrimmed = right.trim();
  if (leftTrimmed === rightTrimmed) return true;
  const normalizedLeft = normalizeLocalDateTimeInputValue(leftTrimmed);
  const normalizedRight = normalizeLocalDateTimeInputValue(rightTrimmed);
  return normalizedLeft !== null && normalizedLeft === normalizedRight;
}

/** `<input type="datetime-local">` のローカル時刻文字列（分・秒・ミリ秒）を UTC の ISO 文字列へ変換する。 */
export function parseLocalDateTimeInputValue(value: string): string | null {
  const match = LOCAL_DATE_TIME_INPUT_PATTERN.exec(value.trim());
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = match[6] ? Number(match[6]) : 0;
  const millisecond = match[7] ? Number(match[7].padEnd(3, "0")) : 0;
  const date = new Date(
    year,
    month - 1,
    day,
    hour,
    minute,
    second,
    millisecond,
  );
  // 存在しない日付（例: 2月30日）の繰り上がりを検出して拒否する。
  if (
    !Number.isFinite(date.getTime()) ||
    date.getFullYear() !== year ||
    date.getMonth() !== month - 1 ||
    date.getDate() !== day ||
    date.getHours() !== hour ||
    date.getMinutes() !== minute ||
    date.getSeconds() !== second ||
    date.getMilliseconds() !== millisecond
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
  badInput?: {
    startsAt?: boolean;
    endsAt?: boolean;
  },
): ScheduleWindowPreview {
  let startsAt: string | null;
  if (badInput?.startsAt) {
    return {
      status: "invalid",
      message: "Enter a valid start date and time.",
    };
  }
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
  if (badInput?.endsAt) {
    return {
      status: "invalid",
      message: "Enter a valid end date and time.",
    };
  }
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

/** トリガープレビューへ渡せる有効期間。プレビューの無効状態もそのまま受け取り次回計算を抑止する。 */
export type ScheduleTriggerWindowInput =
  SessionScheduleWindow | ScheduleWindowPreview | null | undefined;

/** トリガープレビュー用の有効期間を妥当性と境界へ解決する。 */
function resolveTriggerWindow(window: ScheduleTriggerWindowInput): {
  valid: boolean;
  bounds: SessionScheduleWindow | undefined;
} {
  if (!window) return { valid: true, bounds: undefined };
  if ("status" in window) {
    return window.status === "ok"
      ? {
          valid: true,
          bounds: { startsAt: window.startsAt, endsAt: window.endsAt },
        }
      : { valid: false, bounds: undefined };
  }
  return isValidSessionScheduleWindow(window)
    ? { valid: true, bounds: window }
    : { valid: false, bounds: undefined };
}

/** フォームの単発／Cron 入力を共有の trigger 評価で検証し、次回日時と UTC 対応を返す。 */
export function previewScheduleTrigger(
  kind: "once" | "cron",
  onceLocalInput: string,
  cronExpression: string,
  now: Date = new Date(),
  window?: ScheduleTriggerWindowInput,
): ScheduleTriggerPreview {
  const { valid: validWindow, bounds } = resolveTriggerWindow(window);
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
    const next = validWindow
      ? nextSessionScheduleOccurrence(trigger, now, bounds)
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
    const next = validWindow
      ? nextSessionScheduleOccurrence(trigger, now, bounds)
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
