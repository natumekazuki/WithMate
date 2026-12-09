import { CronExpressionParser, type CronExpression } from "cron-parser";

/** 予約の起動条件。単発はUTCのISO日時、繰り返しはUTCで評価する5-field Cronで表す。 */
export type SessionScheduleTrigger =
  { kind: "once"; at: string } | { kind: "cron"; expression: string };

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

/** `after` より後の最初の発火時刻。単発の時刻が `after` 以前なら次回はない。 */
export function nextSessionScheduleOccurrence(
  trigger: SessionScheduleTrigger,
  after: Date,
): Date | null {
  if (trigger.kind === "once") {
    const at = new Date(trigger.at);
    return at > after ? at : null;
  }
  return parseCron(trigger.expression, after).next().toDate();
}

/** `after` より後かつ `now` 以前の発火時刻のうち最新の一回。休止中の取り逃しはこの一回にまとめる。 */
export function latestDueSessionScheduleOccurrence(
  trigger: SessionScheduleTrigger,
  after: Date,
  now: Date,
): Date | null {
  if (trigger.kind === "once") {
    const at = new Date(trigger.at);
    return at > after && at <= now ? at : null;
  }
  // prev() は起点ちょうどの発火を含まないため、`now` ちょうどを含めるよう1ms後から戻る。
  const latest = parseCron(trigger.expression, new Date(now.getTime() + 1))
    .prev()
    .toDate();
  return latest > after ? latest : null;
}
