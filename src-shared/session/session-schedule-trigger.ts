import { CronExpressionParser, type CronExpression } from "cron-parser";

/** 予約の起動条件。単発はUTCのISO日時、繰り返しはUTCで評価する5-field Cronで表す。 */
export type SessionScheduleTrigger =
  { kind: "once"; at: string } | { kind: "cron"; expression: string };

/** 予約の発火を有効にするUTC期間。両端とも任意で、境界時刻ちょうどの元の発火を含む。 */
export type SessionScheduleWindow = {
  startsAt?: string | null;
  endsAt?: string | null;
};

/** 終了日時が開始日時より前のときの共通拒否メッセージ。 */
export const SESSION_SCHEDULE_WINDOW_ORDER_ERROR =
  "Schedule end time must be on or after the start time.";

/** 公開 ISO 形式（4桁年）および SQLite の文字列順で表現・比較できる日時範囲。 */
const MIN_SESSION_SCHEDULE_TIMESTAMP_MS = Date.UTC(0, 0, 1, 0, 0, 0, 0);
const MAX_SESSION_SCHEDULE_TIMESTAMP_MS = Date.UTC(
  9999,
  11,
  31,
  23,
  59,
  59,
  999,
);

/** 公開 ISO 日時および SQLite 文字列比較で安全に扱える 4 桁年範囲内か判定する。 */
function isRepresentableScheduleTimestamp(timestampMs: number): boolean {
  return (
    Number.isFinite(timestampMs) &&
    timestampMs >= MIN_SESSION_SCHEDULE_TIMESTAMP_MS &&
    timestampMs <= MAX_SESSION_SCHEDULE_TIMESTAMP_MS
  );
}

/** 有効期間の境界時刻をミリ秒へ解釈する。片側未指定は null、不正値は NaN を返す。 */
function parseWindowBounds(window?: SessionScheduleWindow | null): {
  startsAtMs: number | null;
  endsAtMs: number | null;
} {
  const startsAtMs =
    window?.startsAt != null ? Date.parse(window.startsAt) : null;
  const endsAtMs = window?.endsAt != null ? Date.parse(window.endsAt) : null;
  return { startsAtMs, endsAtMs };
}

/** 有効期間の開始日時・終了日時が妥当か判定する。未指定・片側指定・開始＝終了は有効。 */
export function isValidSessionScheduleWindow(
  window?: SessionScheduleWindow | null,
): boolean {
  const { startsAtMs, endsAtMs } = parseWindowBounds(window);
  if (startsAtMs !== null && !Number.isFinite(startsAtMs)) return false;
  if (endsAtMs !== null && !Number.isFinite(endsAtMs)) return false;
  if (startsAtMs !== null && endsAtMs !== null && startsAtMs > endsAtMs) {
    return false;
  }
  return true;
}

/** 指定時刻が有効期間内（境界時刻を含む）にあるか判定する。 */
export function isWithinSessionScheduleWindow(
  at: Date | string,
  window?: SessionScheduleWindow | null,
): boolean {
  if (!isValidSessionScheduleWindow(window)) return false;
  const atMs = typeof at === "string" ? Date.parse(at) : at.getTime();
  if (!Number.isFinite(atMs)) return false;
  const { startsAtMs, endsAtMs } = parseWindowBounds(window);
  if (startsAtMs !== null && atMs < startsAtMs) return false;
  if (endsAtMs !== null && atMs > endsAtMs) return false;
  return true;
}

/** 2つの有効期間の共通範囲を返す。重なりがなければ開始＞終了となるため評価器で空範囲として扱われる。 */
export function intersectSessionScheduleWindows(
  left?: SessionScheduleWindow | null,
  right?: SessionScheduleWindow | null,
): SessionScheduleWindow {
  const leftBounds = parseWindowBounds(left);
  const rightBounds = parseWindowBounds(right);
  const startsAt =
    leftBounds.startsAtMs !== null && rightBounds.startsAtMs !== null
      ? leftBounds.startsAtMs >= rightBounds.startsAtMs
        ? left!.startsAt!
        : right!.startsAt!
      : (left?.startsAt ?? right?.startsAt ?? null);
  const endsAt =
    leftBounds.endsAtMs !== null && rightBounds.endsAtMs !== null
      ? leftBounds.endsAtMs <= rightBounds.endsAtMs
        ? left!.endsAt!
        : right!.endsAt!
      : (left?.endsAt ?? right?.endsAt ?? null);
  return { startsAt, endsAt };
}

/** 5-field Cronを、指定した瞬間から前後へたどれる形で解釈する。 */
function parseCron(expression: string, currentDate: Date): CronExpression {
  if (expression.trim().split(/\s+/).length !== 5) {
    throw new Error("Cron expression must have exactly 5 fields.");
  }
  // H は seed ごとに異なる値へ置き換わり、GUIの表示とMainの発火で時刻が一致しない。
  if (/(?<![a-z])h/i.test(expression)) {
    throw new Error("Cron expression must not use H.");
  }
  return CronExpressionParser.parse(expression, { currentDate, tz: "UTC" });
}

/** 保存前の検証。不正な式はparserの理由を付けて拒否する。 */
export function validateSessionScheduleCron(expression: string): void {
  parseCron(expression, new Date(0));
}

/** `after` より後かつ有効期間内の最初の発火時刻。該当がないか 4 桁年 ISO 範囲を超える場合は null。 */
export function nextSessionScheduleOccurrence(
  trigger: SessionScheduleTrigger,
  after: Date,
  window?: SessionScheduleWindow | null,
): Date | null {
  const afterMs = after.getTime();
  if (!Number.isFinite(afterMs) || !isValidSessionScheduleWindow(window)) {
    return null;
  }
  if (afterMs >= MAX_SESSION_SCHEDULE_TIMESTAMP_MS) return null;
  const { startsAtMs, endsAtMs } = parseWindowBounds(window);
  if (endsAtMs !== null && afterMs >= endsAtMs) return null;

  if (trigger.kind === "once") {
    const at = new Date(trigger.at);
    const atMs = at.getTime();
    if (!isRepresentableScheduleTimestamp(atMs) || atMs <= afterMs) return null;
    if (startsAtMs !== null && atMs < startsAtMs) return null;
    if (endsAtMs !== null && atMs > endsAtMs) return null;
    return at;
  }

  // startsAt ちょうどを含めるため、startsAt 指定時は 1ms 前と after の遅い方から次を探す。
  const searchAfterMs =
    startsAtMs !== null ? Math.max(afterMs, startsAtMs - 1) : afterMs;
  if (searchAfterMs >= MAX_SESSION_SCHEDULE_TIMESTAMP_MS) return null;
  const parsed = parseCron(trigger.expression, new Date(searchAfterMs));
  let candidate = parsed.next().toDate();
  while (
    candidate.getTime() <= afterMs ||
    (startsAtMs !== null && candidate.getTime() < startsAtMs)
  ) {
    if (candidate.getTime() > MAX_SESSION_SCHEDULE_TIMESTAMP_MS) return null;
    candidate = parsed.next().toDate();
  }
  const candidateMs = candidate.getTime();
  if (!isRepresentableScheduleTimestamp(candidateMs)) return null;
  if (endsAtMs !== null && candidateMs > endsAtMs) return null;
  return candidate;
}

/** `after` より後、`now` 以前かつ有効期間内の発火時刻のうち最新の一回。休止中の取り逃しはこの一回にまとめる。 */
export function latestDueSessionScheduleOccurrence(
  trigger: SessionScheduleTrigger,
  after: Date,
  now: Date,
  window?: SessionScheduleWindow | null,
): Date | null {
  const afterMs = after.getTime();
  const nowMs = now.getTime();
  if (
    !Number.isFinite(afterMs) ||
    !Number.isFinite(nowMs) ||
    !isValidSessionScheduleWindow(window)
  ) {
    return null;
  }
  const { startsAtMs, endsAtMs } = parseWindowBounds(window);
  const rawUpperMs = endsAtMs !== null ? Math.min(nowMs, endsAtMs) : nowMs;
  const upperMs = Math.min(rawUpperMs, MAX_SESSION_SCHEDULE_TIMESTAMP_MS);
  if (upperMs <= afterMs) return null;
  if (startsAtMs !== null && upperMs < startsAtMs) return null;

  if (trigger.kind === "once") {
    const at = new Date(trigger.at);
    const atMs = at.getTime();
    if (
      !isRepresentableScheduleTimestamp(atMs) ||
      atMs <= afterMs ||
      atMs > upperMs ||
      (startsAtMs !== null && atMs < startsAtMs)
    ) {
      return null;
    }
    return at;
  }

  // prev() は起点ちょうどの発火を含まないため、上限ちょうどを含めるよう1ms後から戻る。
  const parsed = parseCron(trigger.expression, new Date(upperMs + 1));
  let latest = parsed.prev().toDate();
  while (latest.getTime() > upperMs) {
    latest = parsed.prev().toDate();
  }
  const latestMs = latest.getTime();
  if (
    !isRepresentableScheduleTimestamp(latestMs) ||
    latestMs <= afterMs ||
    (startsAtMs !== null && latestMs < startsAtMs)
  ) {
    return null;
  }
  return latest;
}
